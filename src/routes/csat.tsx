import { Hono } from 'hono';
import { auditStmt } from '../lib/audit';
import type { AppContext, HonoEnv, WorkspaceRow } from '../lib/context';
import { alertBadRating, findCsat, MAX_CSAT_COMMENT, type CsatRow } from '../lib/csat';
import { now, scoped } from '../lib/db';
import { str } from '../lib/http';
import { getTicketById } from '../lib/tickets';
import { emitWebhook } from '../lib/webhooks';
import { depsFrom } from '../lib/context';
import { Csrf, Flash, PublicLayout } from '../views/layout';
import { forVisitor, translator } from '../lib/i18n';

// Public CSAT pages reached from the survey email.

export const csat = new Hono<HonoEnv>();

async function load(c: AppContext): Promise<{ row: CsatRow; w: WorkspaceRow; number: number; subject: string } | null> {
  const row = await findCsat(c.env.DB, c.req.param('token') ?? '');
  if (!row) return null;
  const ws = scoped(c.env.DB, row.workspace_id);
  const [w, t] = await Promise.all([ws.first<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id = ?1'), getTicketById(ws, row.ticket_id)]);
  return w && t ? { row, w: forVisitor(w, c.req.header('Accept-Language')), number: t.number, subject: t.subject } : null;
}

function CsatPage({ c, w, number, subject, rating, error, comment }: { c: AppContext; w: WorkspaceRow; number: number; subject: string; rating: string; error?: string; comment?: string }) {
  const tr = translator(w.locale);
  return (
    <PublicLayout title={tr('csat.title')} csrf={c.get('csrf')} lang={w.locale} w={w}>
      <section class="card">
        <h1>{tr('csat.title')}</h1>
        <p class="muted">{tr('csat.request', { number, subject })}</p>
        <Flash error={error} />
        <form method="post" action={`/csat/${c.req.param('token')}`} class="stack">
          <Csrf token={c.get('csrf')} />
          <fieldset class="csat-choice">
            <legend class="sr-only">Your rating</legend>
            <label class="check csat-good">
              <input type="radio" name="rating" value="good" checked={rating === 'good'} required /> 👍 {tr('csat.good')}
            </label>
            <label class="check csat-bad">
              <input type="radio" name="rating" value="bad" checked={rating === 'bad'} /> 👎 {tr('csat.bad')}
            </label>
          </fieldset>
          <label>
            {tr('csat.comment')} <span class="muted small">{tr('csat.optional')}</span>
            <textarea name="comment" rows={4} maxlength={MAX_CSAT_COMMENT}>{comment ?? ''}</textarea>
          </label>
          <button type="submit">{tr('csat.send')}</button>
        </form>
      </section>
    </PublicLayout>
  );
}

function Thanks({ w, already }: { w: WorkspaceRow; already?: boolean }) {
  const tr = translator(w.locale);
  return (
    <PublicLayout title={tr('csat.thanks_title')} lang={w.locale} w={w}>
      <section class="card center">
        <h1>{tr('csat.thanks_title')}</h1>
        <p class="muted">{already ? tr('csat.already') : tr('csat.thanks', { workspace: w.name })}</p>
      </section>
    </PublicLayout>
  );
}

const gone = (c: AppContext) => c.html(<PublicLayout title="Link expired"><section class="card center"><h1>This link is not valid</h1><p class="muted">The survey link is unknown or was replaced by a newer one.</p></section></PublicLayout>, 404);

csat.get('/csat/:token', async (c) => {
  const x = await load(c);
  if (!x) return gone(c);
  c.header('Referrer-Policy', 'no-referrer');
  if (x.row.rated_at) return c.html(<Thanks w={x.w} already />);
  const r = c.req.query('r');
  return c.html(<CsatPage c={c} w={x.w} number={x.number} subject={x.subject} rating={r === 'good' || r === 'bad' ? r : ''} />);
});

csat.post('/csat/:token', async (c) => {
  const x = await load(c);
  if (!x) return gone(c);
  if (x.row.rated_at) return c.html(<Thanks w={x.w} already />);
  const b = await c.req.parseBody();
  const rating = str(b['rating']);
  const comment = str(b['comment']).slice(0, MAX_CSAT_COMMENT);
  if (rating !== 'good' && rating !== 'bad') {
    return c.html(<CsatPage c={c} w={x.w} number={x.number} subject={x.subject} rating="" error={translator(x.w.locale)('csat.choose')} comment={comment} />, 400);
  }
  const ws = scoped(c.env.DB, x.row.workspace_id);
  const res = await ws.run(
    'UPDATE csat_ratings SET rating = ?2, comment = ?3, rated_at = ?4 WHERE workspace_id = ?1 AND id = ?5 AND rated_at IS NULL',
    rating,
    comment || null,
    now(),
    x.row.id,
  );
  // Lost a race with another submit: the first rating stands, no second audit entry.
  if (!res.meta.changes) return c.html(<Thanks w={x.w} already />);
  await auditStmt(ws, x.row.ticket_id, { type: 'contact', name: 'Requester' }, 'csat', rating + (comment ? `: ${comment.slice(0, 200)}` : '')).run();
  await emitWebhook(depsFrom(c), ws, 'csat.rated', { ticket: { id: x.row.ticket_id, number: x.number }, rating, comment: comment || null });
  // A bad rating is worth a follow-up while it's fresh: tell the assignee (or the admins).
  if (rating === 'bad') await alertBadRating(depsFrom(c), ws, x.w, x.row.ticket_id, comment || null);
  return c.html(<Thanks w={x.w} />);
});
