import { Hono } from 'hono';
import { raw } from 'hono/html';
import { auditStmt } from '../lib/audit';
import { agentActor, type AppContext, type AuthInfo, type HonoEnv, type WorkspaceRow } from '../lib/context';
import { newId, now, scoped, type Scoped } from '../lib/db';
import { str } from '../lib/http';
import { excerpt, renderMarkdown } from '../lib/markdown';
import { requireAgent } from '../lib/session';
import { clientIp, rateLimit } from '../lib/ratelimit';
import { t, translator } from '../lib/i18n';
import { slugify } from '../lib/workspace';
import { workspaceBySlug } from '../lib/workspace';
import { forVisitor } from '../lib/i18n';
import { Csrf, Flash, Layout, PublicLayout, Time } from '../views/layout';

// Knowledge base: agents write articles at /kb; published ones are public at
// /w/<workspace>/kb and are suggested on the web form as people type.

/** Public pages speak the visitor's language when we ship it (else the workspace's). */
function visitorWorkspace<T extends { locale: string }>(c: { req: { header(name: string): string | undefined } }, w: T | null): T | null {
  return w ? forVisitor(w, c.req.header('Accept-Language')) : null;
}

export const kb = new Hono<HonoEnv>();
kb.use('/kb', requireAgent);
kb.use('/kb/*', requireAgent);

export interface ArticleRow {
  id: string;
  slug: string;
  title: string;
  body: string;
  category: string | null;
  published: number;
  views: number;
  updated_at: number;
  helpful_yes: number;
  helpful_no: number;
}

const COLS = 'id, slug, title, body, category, published, views, updated_at, helpful_yes, helpful_no';
export const MAX_ARTICLE = 50_000;

function likeTerm(s: string): string {
  return '%' + s.replace(/[\\%_]/g, (ch) => '\\' + ch) + '%';
}

export async function searchArticles(ws: Scoped, q: string, limit: number, publishedOnly: boolean): Promise<ArticleRow[]> {
  const pub = publishedOnly ? 'AND published = 1' : '';
  if (!q) return ws.all<ArticleRow>(`SELECT ${COLS} FROM articles WHERE workspace_id = ?1 ${pub} ORDER BY category, title LIMIT ?2`, limit);
  // Every word must appear in the title or body; title hits rank first.
  const words = q.split(/\s+/).filter((x) => x.length >= 2).slice(0, 5);
  if (!words.length) return [];
  const params = words.map(likeTerm);
  const conds = params.map((_, i) => `(title LIKE ?${i + 2} ESCAPE '\\' OR body LIKE ?${i + 2} ESCAPE '\\')`).join(' AND ');
  const limitParam = `?${params.length + 2}`;
  return ws.all<ArticleRow>(
    `SELECT ${COLS} FROM articles WHERE workspace_id = ?1 ${pub} AND ${conds}
     ORDER BY (title LIKE ?2 ESCAPE '\\') DESC, views DESC LIMIT ${limitParam}`,
    ...params,
    limit,
  );
}

export async function publishedCount(ws: Scoped): Promise<number> {
  return (await ws.first<{ n: number }>('SELECT COUNT(*) AS n FROM articles WHERE workspace_id = ?1 AND published = 1'))?.n ?? 0;
}

// ------------------------------------------------------------ agent side

function KbListPage({ auth, csrf, articles, notice }: { auth: AuthInfo; csrf: string; articles: ArticleRow[]; notice?: string | undefined }) {
  return (
    <Layout title="Knowledge base" csrf={csrf} auth={auth} nav="kb" notice={notice}>
      <div class="page-head">
        <h1>Knowledge base</h1>
        <div class="row-tight">
          <a href={`/w/${auth.workspace.slug}/kb`}>View public site</a>
          <a class="button" href="/kb/new">
            New article
          </a>
        </div>
      </div>
      {articles.length ? (
        <table class="list">
          <thead>
            <tr>
              <th>Title</th>
              <th class="hide-sm">Category</th>
              <th>State</th>
              <th class="hide-sm">Views</th>
              <th class="hide-sm">Helpful</th>
              <th class="hide-sm">Updated</th>
            </tr>
          </thead>
          <tbody>
            {articles.map((a) => (
              <tr>
                <td>
                  <a href={`/kb/${a.id}/edit`}>{a.title}</a>
                </td>
                <td class="hide-sm muted">{a.category ?? '—'}</td>
                <td>{a.published ? <span class="badge s-solved">Published</span> : <span class="badge">Draft</span>}</td>
                <td class="hide-sm muted">{a.views}</td>
                <td class="hide-sm muted" title={`${a.helpful_yes} yes / ${a.helpful_no} no`}>
                  {a.helpful_yes + a.helpful_no ? `${Math.round((a.helpful_yes / (a.helpful_yes + a.helpful_no)) * 100)}%` : '—'}
                </td>
                <td class="hide-sm muted">
                  <Time ms={a.updated_at} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div class="empty">
          <p>
            <strong>No articles yet.</strong>
          </p>
          <p class="muted">Answer common questions once; published articles appear on your public help page and are suggested on the web form.</p>
          <a class="button" href="/kb/new">
            Write the first article
          </a>
        </div>
      )}
    </Layout>
  );
}

function ArticleForm({ auth, csrf, a, error }: { auth: AuthInfo; csrf: string; a: Partial<ArticleRow> & { id?: string }; error?: string | undefined }) {
  const editing = !!a.id;
  return (
    <Layout title={editing ? `Edit ${a.title}` : 'New article'} csrf={csrf} auth={auth} nav="kb">
      <h1>{editing ? 'Edit article' : 'New article'}</h1>
      <Flash error={error} />
      <form method="post" action={editing ? `/kb/${a.id}/edit` : '/kb/new'} class="stack card">
        <Csrf token={csrf} />
        <div class="row">
          <label>
            Title <input name="title" required maxlength={200} value={a.title ?? ''} />
          </label>
          <label>
            Category <input name="category" maxlength={60} value={a.category ?? ''} placeholder="Billing" />
          </label>
        </div>
        <label>
          Body
          <textarea name="body" rows={16} required maxlength={MAX_ARTICLE}>
            {a.body ?? ''}
          </textarea>
          <span class="help">
            Formatting: <code># Heading</code>, <code>- list item</code>, <code>**bold**</code>, <code>`code`</code>, <code>[text](https://…)</code>, and ``` for code blocks.
          </span>
        </label>
        <label class="check">
          <input type="checkbox" name="published" value="1" checked={!!a.published} /> Published (visible on the public help page)
        </label>
        <div class="row-tight">
          <button type="submit">{editing ? 'Save article' : 'Create article'}</button>
          {editing && a.published ? <a href={`/w/${auth.workspace.slug}/kb/${a.slug}`}>View</a> : null}
        </div>
      </form>
      {editing ? (
        <form method="post" action={`/kb/${a.id}/delete`} data-confirm="Delete this article?">
          <Csrf token={csrf} />
          <button type="submit" class="danger">
            Delete article
          </button>
        </form>
      ) : null}
    </Layout>
  );
}

kb.get('/kb', async (c) => {
  const articles = await c.get('ws').all<ArticleRow>(`SELECT ${COLS} FROM articles WHERE workspace_id = ?1 ORDER BY updated_at DESC LIMIT 500`);
  const notice = c.req.query('saved') ? 'Article saved.' : c.req.query('deleted') ? 'Article deleted.' : undefined;
  return c.html(<KbListPage auth={c.get('auth')} csrf={c.get('csrf')} articles={articles} notice={notice} />);
});

kb.get('/kb/new', (c) => c.html(<ArticleForm auth={c.get('auth')} csrf={c.get('csrf')} a={{}} />));

async function readForm(c: AppContext) {
  const b = await c.req.parseBody();
  return {
    title: str(b['title']),
    category: str(b['category']) || null,
    body: (typeof b['body'] === 'string' ? b['body'] : '').replace(/\r\n/g, '\n').trim(),
    published: str(b['published']) === '1' ? 1 : 0,
  };
}

function validate(v: Awaited<ReturnType<typeof readForm>>): string | null {
  if (!v.title || v.title.length > 200) return 'Title is required (up to 200 characters).';
  if (!v.body) return 'Body is required.';
  if (v.body.length > MAX_ARTICLE) return `Body is limited to ${MAX_ARTICLE.toLocaleString('en')} characters.`;
  if (v.category && v.category.length > 60) return 'Category is limited to 60 characters.';
  return null;
}

/** A slug unique within the workspace: "reset-password", "reset-password-2", … */
async function uniqueSlug(ws: Scoped, title: string, exceptId: string | null): Promise<string> {
  const base = slugify(title) || 'article';
  for (let i = 1; i < 50; i++) {
    const s = i === 1 ? base : `${base}-${i}`;
    const taken = await ws.first<{ id: string }>('SELECT id FROM articles WHERE workspace_id = ?1 AND slug = ?2', s);
    if (!taken || taken.id === exceptId) return s;
  }
  return `${base}-${newId().slice(0, 8)}`;
}

kb.post('/kb/new', async (c) => {
  const ws = c.get('ws');
  const v = await readForm(c);
  const error = validate(v);
  if (error) return c.html(<ArticleForm auth={c.get('auth')} csrf={c.get('csrf')} a={v} error={error} />, 400);
  const slug = await uniqueSlug(ws, v.title, null);
  await ws.batch([
    ws.prepare(
      'INSERT INTO articles (workspace_id, id, slug, title, body, category, published, author_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)',
      newId(),
      slug,
      v.title,
      v.body,
      v.category,
      v.published,
      c.get('auth').user.id,
      now(),
    ),
    auditStmt(ws, null, agentActor(c.get('auth')), 'kb.create', v.title),
  ]);
  return c.redirect('/kb?saved=1', 303);
});

kb.get('/kb/:id/edit', async (c) => {
  const a = await c.get('ws').first<ArticleRow>(`SELECT ${COLS} FROM articles WHERE workspace_id = ?1 AND id = ?2`, c.req.param('id'));
  if (!a) return c.notFound();
  return c.html(<ArticleForm auth={c.get('auth')} csrf={c.get('csrf')} a={a} />);
});

kb.post('/kb/:id/edit', async (c) => {
  const ws = c.get('ws');
  const id = c.req.param('id');
  const existing = await ws.first<ArticleRow>(`SELECT ${COLS} FROM articles WHERE workspace_id = ?1 AND id = ?2`, id);
  if (!existing) return c.notFound();
  const v = await readForm(c);
  const error = validate(v);
  if (error) return c.html(<ArticleForm auth={c.get('auth')} csrf={c.get('csrf')} a={{ ...v, id, slug: existing.slug }} error={error} />, 400);
  // Keep the URL stable once published, so shared links don't break.
  const slug = existing.published ? existing.slug : await uniqueSlug(ws, v.title, id);
  await ws.batch([
    ws.prepare(
      'UPDATE articles SET title = ?2, body = ?3, category = ?4, published = ?5, slug = ?6, updated_at = ?7 WHERE workspace_id = ?1 AND id = ?8',
      v.title,
      v.body,
      v.category,
      v.published,
      slug,
      now(),
      id,
    ),
    auditStmt(ws, null, agentActor(c.get('auth')), 'kb.update', v.title),
  ]);
  return c.redirect('/kb?saved=1', 303);
});

kb.post('/kb/:id/delete', async (c) => {
  const ws = c.get('ws');
  const r = await ws.run('DELETE FROM articles WHERE workspace_id = ?1 AND id = ?2', c.req.param('id'));
  if (!r.meta.changes) return c.notFound();
  await auditStmt(ws, null, agentActor(c.get('auth')), 'kb.delete', c.req.param('id')).run();
  return c.redirect('/kb?deleted=1', 303);
});

// ------------------------------------------------------------ public side

function KbHome({ w, articles, q, popular }: { w: WorkspaceRow; articles: ArticleRow[]; q: string; popular: ArticleRow[] }) {
  const tr = translator(w.locale);
  const byCat = new Map<string, ArticleRow[]>();
  for (const a of articles) {
    const k = a.category ?? tr('kb.general');
    byCat.set(k, [...(byCat.get(k) ?? []), a]);
  }
  return (
    <PublicLayout title={tr('kb.title', { workspace: w.name })} lang={w.locale} w={w}>
      <h1>{tr('kb.title', { workspace: w.name })}</h1>
      <form method="get" action={`/w/${w.slug}/kb`} class="filters" role="search">
        <label class="grow">
          <span class="sr-only">{tr('kb.search')}</span>
          <input type="search" name="q" value={q} placeholder={tr('kb.search')} />
        </label>
        <button type="submit" class="secondary">
          {tr('kb.search_btn')}
        </button>
      </form>
      {articles.length ? (
        [
          !q && popular.length > 2 ? (
            <section class="card">
              <h2>{tr('kb.popular')}</h2>
              <ul class="plain kb-list">
                {popular.map((a) => (
                  <li>
                    <a href={`/w/${w.slug}/kb/${a.slug}`}>{a.title}</a>
                  </li>
                ))}
              </ul>
            </section>
          ) : null,
          ...[...byCat].map(([cat, list]) => (
          <section class="card">
            {q ? null : <h2>{cat}</h2>}
            <ul class="plain kb-list">
              {list.map((a) => (
                <li>
                  <a href={`/w/${w.slug}/kb/${a.slug}`}>{a.title}</a>
                  <div class="muted small">{excerpt(a.body, 140)}</div>
                </li>
              ))}
            </ul>
          </section>
        )),
        ]
      ) : (
        <div class="empty">{q ? tr('kb.no_match') : tr('kb.none')}</div>
      )}
      <p class="center small">
        {tr('kb.cant_find')} <a href={`/w/${w.slug}/new`}>{tr('kb.contact')}</a>
      </p>
    </PublicLayout>
  );
}

kb.get('/w/:slug/kb', async (c) => {
  const w = visitorWorkspace(c, await workspaceBySlug(c.env.DB, c.req.param('slug')));
  if (!w) return c.notFound();
  const q = (c.req.query('q') ?? '').trim().slice(0, 100);
  const articles = await searchArticles(scoped(c.env.DB, w.id), q, 200, true);
  const popular = [...articles].filter((a) => a.views > 0).sort((a, b) => b.views - a.views).slice(0, 5);
  return c.html(<KbHome w={w} articles={articles} q={q} popular={popular} />);
});

// Lets search engines find the public help center.
kb.get('/w/:slug/kb/sitemap.xml', async (c) => {
  const w = await workspaceBySlug(c.env.DB, c.req.param('slug'));
  if (!w) return c.notFound();
  const rows = await scoped(c.env.DB, w.id).all<{ slug: string; updated_at: number }>(
    'SELECT slug, updated_at FROM articles WHERE workspace_id = ?1 AND published = 1 ORDER BY updated_at DESC LIMIT 5000',
  );
  const origin = new URL(c.req.url).origin;
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const urls = [`<url><loc>${esc(`${origin}/w/${w.slug}/kb`)}</loc></url>`].concat(
    rows.map((r) => `<url><loc>${esc(`${origin}/w/${w.slug}/kb/${r.slug}`)}</loc><lastmod>${new Date(r.updated_at).toISOString().slice(0, 10)}</lastmod></url>`),
  );
  return c.body(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`, 200, {
    'Content-Type': 'application/xml; charset=utf-8',
    'Cache-Control': 'public, max-age=3600',
  });
});

// Suggestions under the web form's subject field (htmx fragment).
kb.get('/w/:slug/kb-suggest', async (c) => {
  const w = visitorWorkspace(c, await workspaceBySlug(c.env.DB, c.req.param('slug')));
  const q = (c.req.query('subject') ?? c.req.query('q') ?? '').trim().slice(0, 100);
  if (!w || q.length < 3) return c.html('');
  // Unauthenticated search: cap it so a script can't burn the D1 budget.
  if (!(await rateLimit(c.env.DB, w.id, `kb-suggest:${clientIp(c.req.raw)}`, 120, 60 * 1000))) return c.html('');
  const articles = await searchArticles(scoped(c.env.DB, w.id), q, 3, true);
  if (!articles.length) return c.html('');
  return c.html(
    <div class="kb-suggest">
      <p class="small muted">{t(w.locale, 'kb.suggest')}</p>
      <ul class="plain">
        {articles.map((a) => (
          <li>
            <a href={`/w/${w.slug}/kb/${a.slug}`} target="_blank" rel="noopener">
              {a.title}
            </a>
          </li>
        ))}
      </ul>
    </div>,
  );
});

kb.post('/w/:slug/kb/:article/feedback', async (c) => {
  const w = visitorWorkspace(c, await workspaceBySlug(c.env.DB, c.req.param('slug')));
  if (!w) return c.notFound();
  const ws = scoped(c.env.DB, w.id);
  const a = await ws.first<{ id: string; slug: string }>('SELECT id, slug FROM articles WHERE workspace_id = ?1 AND slug = ?2 AND published = 1', c.req.param('article'));
  if (!a) return c.notFound();
  const helpful = str((await c.req.parseBody())['helpful']);
  // One vote per article per network per day keeps the counters honest enough.
  const fresh = await rateLimit(c.env.DB, w.id, `kb-vote:${a.id}:${clientIp(c.req.raw)}`, 1, 24 * 3600 * 1000);
  if (fresh && (helpful === 'yes' || helpful === 'no')) {
    await ws.run(`UPDATE articles SET ${helpful === 'yes' ? 'helpful_yes = helpful_yes + 1' : 'helpful_no = helpful_no + 1'} WHERE workspace_id = ?1 AND id = ?2`, a.id);
  }
  return c.redirect(`/w/${w.slug}/kb/${a.slug}?voted=1`, 303);
});

kb.get('/w/:slug/kb/:article', async (c) => {
  const w = visitorWorkspace(c, await workspaceBySlug(c.env.DB, c.req.param('slug')));
  if (!w) return c.notFound();
  const ws = scoped(c.env.DB, w.id);
  const a = await ws.first<ArticleRow>(`SELECT ${COLS} FROM articles WHERE workspace_id = ?1 AND slug = ?2 AND published = 1`, c.req.param('article'));
  if (!a) return c.notFound();
  // Once per visitor per day: views rank "popular" articles, so a reload loop
  // must not be able to reorder the help center.
  if (await rateLimit(c.env.DB, w.id, `kb-view:${a.id}:${clientIp(c.req.raw)}`, 1, 24 * 3600 * 1000)) {
    await ws.run('UPDATE articles SET views = views + 1 WHERE workspace_id = ?1 AND id = ?2', a.id);
  }
  const related = await ws.all<{ slug: string; title: string }>(
    'SELECT slug, title FROM articles WHERE workspace_id = ?1 AND published = 1 AND id != ?2 AND category IS ?3 ORDER BY views DESC LIMIT 4',
    a.id,
    a.category,
  );
  const voted = c.req.query('voted');
  const tr = translator(w.locale);
  return c.html(
    <PublicLayout title={a.title} csrf={c.get('csrf')} lang={w.locale} w={w} description={excerpt(a.body, 160)}>
      <p class="small">
        <a href={`/w/${w.slug}/kb`}>{tr('kb.back', { workspace: w.name })}</a>
      </p>
      <article class="card article">
        <h1>{a.title}</h1>
        <p class="muted small">
          {a.category ? `${a.category} · ` : ''}
          {tr('kb.updated')} <Time ms={a.updated_at} />
        </p>
        {raw(renderMarkdown(a.body))}
      </article>
      <div class="card center kb-feedback">
        {voted ? (
          <p class="muted">{tr('kb.thanks')}</p>
        ) : (
          <form method="post" action={`/w/${w.slug}/kb/${a.slug}/feedback`} class="row-tight">
            <Csrf token={c.get('csrf')} />
            <span>{tr('kb.helpful')}</span>
            <button type="submit" name="helpful" value="yes" class="secondary">
              👍 {tr('kb.yes')}
            </button>
            <button type="submit" name="helpful" value="no" class="secondary">
              👎 {tr('kb.no')}
            </button>
          </form>
        )}
      </div>
      {related.length ? (
        <section class="card">
          <h2>{tr('kb.related')}</h2>
          <ul class="plain kb-list">
            {related.map((r) => (
              <li>
                <a href={`/w/${w.slug}/kb/${r.slug}`}>{r.title}</a>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <p class="center small">
        {tr('kb.still')} <a href={`/w/${w.slug}/new`}>{tr('kb.contact')}</a>
      </p>
    </PublicLayout>,
  );
});
