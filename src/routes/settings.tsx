import { Hono } from 'hono';
import { createChatwootToken, validChatwootApiToken } from '../channels/chatwoot';
import { createApiKey, isKeyScope, listMcpKeys } from '../lib/apikeys';
import { agentActor, assignable, depsFrom, listMembers, publicOrigin, type AppContext, type HonoEnv } from '../lib/context';
import { auditStmt } from '../lib/audit';
import { randomToken, sha256Hex } from '../lib/crypto';
import { newId, now } from '../lib/db';
import { str } from '../lib/http';
import { driverName, outboxBodyFor } from '../lib/mailer';
import { requireAdmin } from '../lib/session';
import { EMAIL_RE, normEmail } from '../lib/text';
import { fromAddress, inboundAddress, isStatus, mailDomain, normTags, PRIORITIES } from '../lib/tickets';
import { attemptDelivery, validWebhookUrl, WEBHOOK_EVENTS } from '../lib/webhooks';
import { validSlug } from '../lib/workspace';
import { addSampleData, removeSampleData, sampleCount } from '../lib/onboarding';
import { OnboardingPage } from '../views/onboarding';
import { exportWorkspace, importWorkspace } from '../lib/transfer';
import { csvToExport } from '../lib/csv';
import { CHAT_EVENTS, postChat } from '../lib/chat';
import { orgChoices } from '../lib/orgs';
import { DEFAULT_ACCENT, MAX_LOGO_BYTES, sniffImage, validColor } from '../lib/brand';
import { addressTaken } from '../lib/addresses';
import { backupWorkspace, getBackup, listBackups } from '../lib/backup';
import { isLocale } from '../lib/i18n';
import { listFields, MAX_FIELDS } from '../lib/fields';
import { blockRefusal, blockSender, listBlocked, normalizePattern } from '../lib/blocklist';
import { hhmmToMinutes, parseSchedule, validTimeZone, WEEKDAYS, type Schedule } from '../lib/hours';
import { groupExists, listGroups, listGroupsWithMembers } from '../lib/groups';
import { MAX_ROWS as MAX_RULE_ROWS, parseRule, validateRule, type Action, type Condition, type RuleRow } from '../lib/rules';
import { MAX_MACRO_BODY, type MacroRow } from '../lib/macros';
import {
  ApiKeysPage,
  TagsPage,
  type InboundRouteRow,
  BlockedPage,
  FieldsPage,
  DataPage,
  RulesPage,
  GroupsPage,
  McpSettingsPage,
  MacrosPage,
  AuditPage,
  type AuditListRow,
  EmailPage,
  GeneralPage,
  OutboxPage,
  SlaPage,
  TeamPage,
  WebhooksPage,
  type ApiKeyListRow,
  type DeliveryRow,
  type InviteRow,
  type OutboxRow,
  type PageBase,
  type WebhookRow,
} from '../views/settings';

export const settings = new Hono<HonoEnv>();
settings.use('/settings', requireAdmin);
settings.use('/settings/*', requireAdmin);

const INVITE_TTL = 7 * 24 * 3600 * 1000;

function base(c: AppContext, extra: { error?: string; notice?: string } = {}): PageBase {
  const notice = extra.notice ?? (c.req.query('saved') ? 'Saved.' : undefined);
  return { auth: c.get('auth'), csrf: c.get('csrf'), error: extra.error, notice };
}

const origin = (c: AppContext) => new URL(c.req.url).origin;

/** Reload the workspace row after an update so the page shows fresh values. */
async function refreshWorkspace(c: AppContext) {
  const w = await c.get('ws').first<HonoEnv['Variables']['workspace']>('SELECT * FROM workspaces WHERE workspace_id = ?1');
  if (w) c.set('auth', { ...c.get('auth'), workspace: w });
}

// ------------------------------------------------------------ getting started

settings.get('/settings/start', async (c) => {
  const ws = c.get('ws');
  const w = c.get('auth').workspace;
  const count = async (sql: string) => (await ws.first<{ n: number }>(sql))?.n ?? 0;
  const [members, invites, tickets, apiKeys, samples, twofa] = await Promise.all([
    count('SELECT COUNT(*) AS n FROM memberships WHERE workspace_id = ?1'),
    count('SELECT COUNT(*) AS n FROM invites WHERE workspace_id = ?1'),
    count('SELECT COUNT(*) AS n FROM tickets WHERE workspace_id = ?1'),
    // Only live REST keys: personal MCP keys and revoked keys do not mean another tool is connected.
    count("SELECT COUNT(*) AS n FROM api_keys WHERE workspace_id = ?1 AND kind = 'workspace' AND revoked_at IS NULL"),
    sampleCount(ws),
    ws.first<{ enabled: number }>('SELECT totp_secret IS NOT NULL AS enabled FROM users WHERE workspace_id = ?1 AND id = ?2', c.get('auth').user.id),
  ]);
  const notice = c.req.query('sample') === 'added' ? 'Sample tickets added. Have a look in Tickets.' : c.req.query('sample') === 'removed' ? 'Sample tickets removed.' : undefined;
  return c.html(
    <OnboardingPage
      {...base(c, notice ? { notice } : {})}
      s={{
        origin: origin(c),
        inbound: inboundAddress(c.env, w),
        members,
        invites,
        tickets,
        apiKeys,
        samples,
        emailConfigured: !!(w.inbound_address || w.email_from),
        twoFactor: !!twofa?.enabled,
        locale: w.locale,
      }}
    />,
  );
});

settings.post('/settings/start/sample', async (c) => {
  const auth = c.get('auth');
  const action = str((await c.req.parseBody())['action']);
  if (action === 'add') {
    await addSampleData(depsFrom(c), c.get('ws'), auth.workspace, auth.user);
    return c.redirect('/settings/start?sample=added', 303);
  }
  if (action === 'remove') {
    await removeSampleData(depsFrom(c), c.get('ws'));
    return c.redirect('/settings/start?sample=removed', 303);
  }
  return c.text('Unknown action', 400);
});

// ------------------------------------------------------------ general

settings.get('/settings', (c) => c.html(<GeneralPage {...base(c)} origin={origin(c)} />));

settings.post('/settings', async (c) => {
  const b = await c.req.parseBody();
  const name = str(b['name']).slice(0, 100);
  const slug = str(b['slug']).toLowerCase();
  const days = Number(str(b['auto_close_days']) || '0');
  const retention = Number(str(b['retention_days']) || '0');
  let error = '';
  if (!name) error = 'Name is required.';
  else if (!validSlug(slug)) error = 'Slug may only contain lowercase letters, digits and dashes (max 40).';
  else if (!Number.isInteger(days) || days < 0 || days > 365) error = 'Auto-close days must be a whole number from 0 to 365.';
  else if (!Number.isInteger(retention) || retention < 0 || retention > 3650) error = 'Retention must be a whole number of days from 0 to 3650.';
  else if (retention > 0 && retention < 30) error = 'Keep closed tickets at least 30 days (or 0 to keep them forever).';
  else if (slug !== c.get('auth').workspace.slug) {
    // Unscoped by necessity: slugs are unique across the install.
    const taken = await c.env.DB.prepare('SELECT id FROM workspaces WHERE slug = ?1').bind(slug).first();
    if (taken) error = 'That slug is taken.';
    // `<slug>@<mail domain>` is resolved before extra addresses, so a slug equal
    // to another workspace's address would silently take over its inbound mail.
    else if (await addressTaken(c.env, `${slug}@${mailDomain(c.env)}`, c.get('auth').workspace.id, { allowOwnRoute: true })) error = 'That slug is taken.';
  }
  if (error) return c.html(<GeneralPage {...base(c, { error })} origin={origin(c)} />, 400);
  const ws = c.get('ws');
  await ws.batch([
    ws.prepare(
      'UPDATE workspaces SET name = ?2, slug = ?3, auto_ack = ?4, ai_triage = ?5, auto_close_days = ?6, csat_enabled = ?7, locale = ?8, retention_days = ?9, ack_template = ?10, csat_delay_hours = ?11, ack_closed_template = ?12, assign_on_reply = ?13 WHERE workspace_id = ?1',
      name,
      slug,
      b['auto_ack'] ? 1 : 0,
      b['ai_triage'] ? 1 : 0,
      days,
      b['csat_enabled'] ? 1 : 0,
      isLocale(str(b['locale'])) ? str(b['locale']) : c.get('auth').workspace.locale || 'en',
      retention,
      (typeof b['ack_template'] === 'string' ? b['ack_template'].replace(/\r\n/g, '\n').trim().slice(0, 4000) : '') || null,
      Math.min(Math.max(parseInt(str(b['csat_delay_hours']) || '0', 10) || 0, 0), 168),
      (typeof b['ack_closed_template'] === 'string' ? b['ack_closed_template'].replace(/\r\n/g, '\n').trim().slice(0, 4000) : '') || null,
      b['assign_on_reply'] ? 1 : 0,
    ),
    auditStmt(ws, null, agentActor(c.get('auth')), 'settings.general'),
  ]);
  return c.redirect('/settings?saved=1', 303);
});

settings.post('/settings/brand', async (c) => {
  const ws = c.get('ws');
  const w = c.get('auth').workspace;
  const b = await c.req.parseBody();
  const color = str(b['brand_color']).toLowerCase();
  const reset = str(b['reset_color']) === '1';
  if (color && !reset && !validColor(color)) return c.html(<GeneralPage {...base(c, { error: 'Pick a colour like #2255aa.' })} origin={origin(c)} />, 400);
  let logoKey = w.brand_logo_key ?? null;
  const file = b['logo'];
  if (file instanceof File && file.size > 0) {
    if (!c.env.FILES) return c.html(<GeneralPage {...base(c, { error: 'File storage (R2) is not configured.' })} origin={origin(c)} />, 400);
    if (file.size > MAX_LOGO_BYTES) return c.html(<GeneralPage {...base(c, { error: 'The logo must be at most 256 KB.' })} origin={origin(c)} />, 400);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const type = sniffImage(bytes);
    if (!type) return c.html(<GeneralPage {...base(c, { error: 'The logo must be a PNG, JPEG or WebP image.' })} origin={origin(c)} />, 400);
    const key = `brand/${w.id}/${crypto.randomUUID()}`;
    await c.env.FILES.put(key, bytes, { httpMetadata: { contentType: type } });
    logoKey = key;
  } else if (str(b['remove_logo']) === '1' && logoKey) {
    logoKey = null;
  }
  const oldLogo = w.brand_logo_key && w.brand_logo_key !== logoKey ? w.brand_logo_key : null;
  await ws.batch([
    ws.prepare(
      'UPDATE workspaces SET brand_color = ?2, brand_logo_key = ?3, brand_version = brand_version + 1 WHERE workspace_id = ?1',
      // The picker always submits a value; the default colour means "no branding".
      reset || color === DEFAULT_ACCENT ? null : color || null,
      logoKey,
    ),
    auditStmt(ws, null, agentActor(c.get('auth')), 'settings.brand'),
  ]);
  // Only after the row points at the new logo, so a failed save never leaves a dangling key.
  if (oldLogo) await c.env.FILES?.delete(oldLogo);
  return c.redirect('/settings?saved=1', 303);
});

// ------------------------------------------------------------ team

async function renderTeam(c: AppContext, extra: { error?: string; notice?: string; inviteLink?: string } = {}, status = 200) {
  const ws = c.get('ws');
  const [members, invites] = await Promise.all([
    listMembers(ws),
    ws.all<InviteRow>('SELECT id, email, role, expires_at FROM invites WHERE workspace_id = ?1 AND accepted_at IS NULL AND expires_at > ?2 ORDER BY created_at DESC', now()),
  ]);
  return c.html(<TeamPage {...base(c, extra)} members={members} invites={invites} {...(extra.inviteLink ? { inviteLink: extra.inviteLink } : {})} />, status as 200);
}

settings.get('/settings/team', (c) => renderTeam(c));

settings.post('/settings/team/invite', async (c) => {
  const b = await c.req.parseBody();
  const email = normEmail(str(b['email']));
  const role = str(b['role']);
  if (!EMAIL_RE.test(email)) return renderTeam(c, { error: 'Enter a valid email.' }, 400);
  if (role !== 'agent' && role !== 'admin' && role !== 'collaborator') return renderTeam(c, { error: 'Unknown role.' }, 400);
  const ws = c.get('ws');
  if (await ws.first('SELECT id FROM users WHERE workspace_id = ?1 AND email = ?2', email)) {
    return renderTeam(c, { error: 'That person is already a member.' }, 400);
  }
  const token = randomToken();
  await ws.batch([
    ws.prepare(
      'INSERT INTO invites (workspace_id, id, email, role, token_hash, expires_at, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)',
      newId(),
      email,
      role,
      await sha256Hex(token),
      now() + INVITE_TTL,
      c.get('auth').user.id,
      now(),
    ),
    auditStmt(ws, null, agentActor(c.get('auth')), 'team.invite', `${email} (${role})`),
  ]);
  return renderTeam(c, { inviteLink: `${origin(c)}/invite/${token}`, notice: 'Invite created.' });
});

settings.post('/settings/team/invites/:id/revoke', async (c) => {
  await c.get('ws').run('DELETE FROM invites WHERE workspace_id = ?1 AND id = ?2 AND accepted_at IS NULL', c.req.param('id'));
  return c.redirect('/settings/team?saved=1', 303);
});

/** Members other than the owner and yourself can be changed. */
async function changeableMember(c: AppContext, id: string) {
  if (id === c.get('auth').user.id) return null;
  const m = (await listMembers(c.get('ws'))).find((x) => x.id === id);
  return m && m.role !== 'owner' ? m : null;
}

settings.post('/settings/team/:id/role', async (c) => {
  const m = await changeableMember(c, c.req.param('id'));
  if (!m) return c.text('Not found', 404);
  const role = str((await c.req.parseBody())['role']);
  if (role !== 'agent' && role !== 'admin' && role !== 'collaborator') return c.text('Unknown role', 400);
  const ws = c.get('ws');
  await ws.batch([
    ws.prepare('UPDATE memberships SET role = ?2 WHERE workspace_id = ?1 AND user_id = ?3', role, m.id),
    auditStmt(ws, null, agentActor(c.get('auth')), 'team.role', `${m.email}: ${m.role} → ${role}`),
    // Invites are admin-only: one a demoted admin left pending would let them
    // (or a second mailbox of theirs) come straight back as an admin.
    ...(role !== 'admin' ? [ws.prepare('DELETE FROM invites WHERE workspace_id = ?1 AND created_by = ?2 AND accepted_at IS NULL', m.id)] : []),
    // A collaborator owns nothing: hand back their tickets, take them out of
    // assignment groups and drop messages they had queued (replies, status changes).
    ...(role === 'collaborator'
      ? [
          ws.prepare('UPDATE tickets SET assignee_id = NULL WHERE workspace_id = ?1 AND assignee_id = ?2', m.id),
          ws.prepare('DELETE FROM group_members WHERE workspace_id = ?1 AND user_id = ?2', m.id),
          ws.prepare('DELETE FROM scheduled_messages WHERE workspace_id = ?1 AND author_id = ?2', m.id),
        ]
      : []),
  ]);
  if (c.req.header('HX-Request')) return c.body(null, 204);
  return c.redirect('/settings/team?saved=1', 303);
});

settings.post('/settings/team/:id/remove', async (c) => {
  const m = await changeableMember(c, c.req.param('id'));
  if (!m) return c.text('Not found', 404);
  const ws = c.get('ws');
  // Messages keep the author's name, so history stays readable after removal.
  await ws.batch([
    ws.prepare('UPDATE tickets SET assignee_id = NULL WHERE workspace_id = ?1 AND assignee_id = ?2', m.id),
    ws.prepare('DELETE FROM sessions WHERE workspace_id = ?1 AND user_id = ?2', m.id),
    // No way back in: invites they left pending and reset links already mailed.
    ws.prepare('DELETE FROM invites WHERE workspace_id = ?1 AND created_by = ?2 AND accepted_at IS NULL', m.id),
    ws.prepare('DELETE FROM password_resets WHERE workspace_id = ?1 AND user_id = ?2', m.id),
    // Linked Google / Microsoft accounts are a way in too.
    ws.prepare('DELETE FROM user_identities WHERE workspace_id = ?1 AND user_id = ?2', m.id),
    // Personal MCP keys too. Revoked rather than deleted, so a re-invite with
    // the same email (a new user row) can never bring an old key back.
    ws.prepare("UPDATE api_keys SET revoked_at = ?2 WHERE workspace_id = ?1 AND user_id = ?3 AND kind = 'mcp' AND revoked_at IS NULL", now(), m.id),
    ws.prepare('DELETE FROM memberships WHERE workspace_id = ?1 AND user_id = ?2', m.id),
    ws.prepare('DELETE FROM group_members WHERE workspace_id = ?1 AND user_id = ?2', m.id),
    ws.prepare('DELETE FROM notifications WHERE workspace_id = ?1 AND user_id = ?2', m.id),
    ws.prepare('DELETE FROM ticket_followers WHERE workspace_id = ?1 AND user_id = ?2', m.id),
    ws.prepare('DELETE FROM ticket_reads WHERE workspace_id = ?1 AND user_id = ?2', m.id),
    // A removed agent's queued replies must not go out under their name.
    ws.prepare('DELETE FROM scheduled_messages WHERE workspace_id = ?1 AND author_id = ?2', m.id),
    ws.prepare('DELETE FROM users WHERE workspace_id = ?1 AND id = ?2', m.id),
    auditStmt(ws, null, agentActor(c.get('auth')), 'team.remove', m.email),
  ]);
  return c.redirect('/settings/team?saved=1', 303);
});

// ------------------------------------------------------------ SLA

async function slaPolicies(c: AppContext) {
  const rows = await c.get('ws').all<{ priority: string; first_response_minutes: number; resolution_minutes: number }>(
    'SELECT priority, first_response_minutes, resolution_minutes FROM sla_policies WHERE workspace_id = ?1',
  );
  return Object.fromEntries(rows.map((r) => [r.priority, { fr: r.first_response_minutes, res: r.resolution_minutes }]));
}

settings.get('/settings/sla', async (c) => c.html(<SlaPage {...base(c)} policies={await slaPolicies(c)} schedule={parseSchedule(c.get('auth').workspace.business_hours)} />));

settings.post('/settings/sla', async (c) => {
  const b = await c.req.parseBody();
  const ws = c.get('ws');
  const stmts: D1PreparedStatement[] = [];
  for (const p of PRIORITIES) {
    const fr = Number(str(b[`fr_${p}`]) || '0');
    const res = Number(str(b[`res_${p}`]) || '0');
    const ok = (n: number) => Number.isInteger(n) && n >= 0 && n <= 525_600;
    if (!ok(fr) || !ok(res)) {
      return c.html(
        <SlaPage {...base(c, { error: `Targets for ${p} must be whole minutes between 0 and 525600.` })} policies={await slaPolicies(c)} schedule={parseSchedule(c.get('auth').workspace.business_hours)} />,
        400,
      );
    }
    stmts.push(
      ws.prepare(
        `INSERT INTO sla_policies (workspace_id, priority, first_response_minutes, resolution_minutes) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (workspace_id, priority) DO UPDATE SET first_response_minutes = excluded.first_response_minutes, resolution_minutes = excluded.resolution_minutes`,
        p,
        fr,
        res,
      ),
    );
  }
  stmts.push(auditStmt(ws, null, agentActor(c.get('auth')), 'settings.sla'));
  await ws.batch(stmts);
  return c.redirect('/settings/sla?saved=1', 303);
});

// ------------------------------------------------------------ API keys

async function renderKeys(c: AppContext, extra: { error?: string; notice?: string; newKey?: string } = {}, status = 200) {
  const keys = await c
    .get('ws')
    .all<ApiKeyListRow>("SELECT id, name, prefix, scope, created_at, last_used_at, revoked_at FROM api_keys WHERE workspace_id = ?1 AND kind = 'workspace' ORDER BY created_at DESC");
  return c.html(<ApiKeysPage {...base(c, extra)} keys={keys} {...(extra.newKey ? { newKey: extra.newKey } : {})} />, status as 200);
}

settings.get('/settings/api-keys', (c) => renderKeys(c));

settings.post('/settings/api-keys', async (c) => {
  const body = await c.req.parseBody();
  const name = str(body['name']).slice(0, 100);
  if (!name) return renderKeys(c, { error: 'Give the key a name.' }, 400);
  // Least privilege by default.
  const scope = str(body['scope']) || 'read';
  if (!isKeyScope(scope)) return renderKeys(c, { error: 'Unknown scope.' }, 400);
  const ws = c.get('ws');
  const { key } = await createApiKey(ws, name, c.get('auth').user.id, { scope });
  await auditStmt(ws, null, agentActor(c.get('auth')), 'api_key.create', name).run();
  return renderKeys(c, { newKey: key, notice: 'Key created.' });
});

settings.post('/settings/api-keys/:id/revoke', async (c) => {
  const ws = c.get('ws');
  await ws.batch([
    ws.prepare('UPDATE api_keys SET revoked_at = ?2 WHERE workspace_id = ?1 AND id = ?3 AND revoked_at IS NULL', now(), c.req.param('id')),
    auditStmt(ws, null, agentActor(c.get('auth')), 'api_key.revoke', c.req.param('id')),
  ]);
  return c.redirect('/settings/api-keys?saved=1', 303);
});

// ------------------------------------------------------------ MCP

async function renderMcp(c: AppContext, extra: { error?: string; notice?: string } = {}, status = 200) {
  const keys = await listMcpKeys(c.get('ws'));
  const endpoint = `${publicOrigin(c.env, c.req.url)}/api/mcp`;
  return c.html(<McpSettingsPage {...base(c, extra)} enabled={c.get('auth').workspace.mcp_enabled === 1} endpoint={endpoint} keys={keys} />, status as 200);
}

settings.get('/settings/mcp', (c) => renderMcp(c));

settings.post('/settings/mcp', async (c) => {
  const body = await c.req.parseBody();
  const enabled = str(body['enabled']);
  if (enabled !== '1' && enabled !== '0') return renderMcp(c, { error: 'Unknown value.' }, 400);
  const ws = c.get('ws');
  await ws.batch([
    ws.prepare('UPDATE workspaces SET mcp_enabled = ?2 WHERE workspace_id = ?1', Number(enabled)),
    auditStmt(ws, null, agentActor(c.get('auth')), enabled === '1' ? 'mcp.enable' : 'mcp.disable'),
  ]);
  return c.redirect('/settings/mcp?saved=1', 303);
});

settings.post('/settings/mcp/keys/:id/revoke', async (c) => {
  const ws = c.get('ws');
  const id = c.req.param('id');
  // Scoped to MCP keys: REST keys have their own page and must not be revoked from here.
  const r = await ws.run("UPDATE api_keys SET revoked_at = ?2 WHERE workspace_id = ?1 AND id = ?3 AND kind = 'mcp' AND revoked_at IS NULL", now(), id);
  if (r.meta.changes) await auditStmt(ws, null, agentActor(c.get('auth')), 'mcp_key.revoke', id).run();
  return c.redirect('/settings/mcp?saved=1', 303);
});

// ------------------------------------------------------------ webhooks

async function renderHooks(c: AppContext, extra: { error?: string; notice?: string; newSecret?: string; values?: { url: string; events: string[] } } = {}, status = 200) {
  const ws = c.get('ws');
  const [hooks, deliveries] = await Promise.all([
    ws.all<WebhookRow>('SELECT id, url, events, active, secret FROM webhooks WHERE workspace_id = ?1 ORDER BY created_at'),
    ws.all<DeliveryRow>(
      `SELECT d.id, d.webhook_id, d.event, d.status, d.attempts, d.response_code, d.error, d.created_at, w.url
       FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id AND w.workspace_id = d.workspace_id
       WHERE d.workspace_id = ?1 ORDER BY d.created_at DESC LIMIT 50`,
    ),
  ]);
  return c.html(<WebhooksPage {...base(c, extra)} hooks={hooks} deliveries={deliveries} {...(extra.newSecret ? { newSecret: extra.newSecret } : {})} {...(extra.values ? { values: extra.values } : {})} />, status as 200);
}

settings.get('/settings/webhooks', (c) => renderHooks(c));

settings.post('/settings/webhooks', async (c) => {
  const b = await c.req.parseBody({ all: true });
  const url = str(b['url']);
  const raw = b['events'];
  const events = (Array.isArray(raw) ? raw : [raw]).filter((e): e is (typeof WEBHOOK_EVENTS)[number] => WEBHOOK_EVENTS.includes(e as never));
  // Re-show what was typed so a typo doesn't mean starting over.
  const values = { url, events };
  if (!validWebhookUrl(url) || url.length > 500) {
    return renderHooks(c, { error: 'Enter a public https:// URL (not localhost or a private network address).', values }, 400);
  }
  if (!events.length) return renderHooks(c, { error: 'Pick at least one event.', values }, 400);
  const ws = c.get('ws');
  const count = await ws.first<{ n: number }>('SELECT COUNT(*) AS n FROM webhooks WHERE workspace_id = ?1');
  if ((count?.n ?? 0) >= 20) return renderHooks(c, { error: 'At most 20 webhooks per workspace.' }, 400);
  const secret = `whsec_${randomToken(24)}`;
  await ws.batch([
    ws.prepare('INSERT INTO webhooks (workspace_id, id, url, secret, events, active, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6)', newId(), url, secret, events.join(','), now()),
    auditStmt(ws, null, agentActor(c.get('auth')), 'webhook.create', url),
  ]);
  return renderHooks(c, { newSecret: secret, notice: 'Webhook added.' });
});

// Sends a signed "ping" to one endpoint right now and shows the result in the delivery log.
settings.post('/settings/webhooks/:id/test', async (c) => {
  const ws = c.get('ws');
  const hook = await ws.first<{ id: string }>('SELECT id FROM webhooks WHERE workspace_id = ?1 AND id = ?2', c.req.param('id'));
  if (!hook) return c.notFound();
  const id = newId();
  const t = now();
  const payload = JSON.stringify({ id, event: 'ping', created_at: new Date(t).toISOString(), workspace_id: ws.workspaceId, data: { message: 'Test delivery from flaredesk' } });
  await ws.run(
    `INSERT INTO webhook_deliveries (workspace_id, id, webhook_id, event, payload, status, attempts, next_attempt_at, created_at, updated_at)
     VALUES (?1, ?2, ?3, 'ping', ?4, 'pending', 0, ?5, ?5, ?5)`,
    id,
    hook.id,
    payload,
    t,
  );
  const result = await attemptDelivery(ws, id);
  // A test shouldn't keep retrying in the background.
  if (result === 'pending') await ws.run("UPDATE webhook_deliveries SET status = 'failed' WHERE workspace_id = ?1 AND id = ?2", id);
  return renderHooks(c, result === 'success' ? { notice: 'Test delivered (2xx).' } : { error: 'Test delivery failed; see the delivery log below.' });
});

settings.post('/settings/webhooks/:id/toggle', async (c) => {
  await c.get('ws').run('UPDATE webhooks SET active = 1 - active WHERE workspace_id = ?1 AND id = ?2', c.req.param('id'));
  return c.redirect('/settings/webhooks?saved=1', 303);
});

settings.post('/settings/webhooks/:id/delete', async (c) => {
  const ws = c.get('ws');
  await ws.batch([
    ws.prepare('DELETE FROM webhook_deliveries WHERE workspace_id = ?1 AND webhook_id = ?2', c.req.param('id')),
    ws.prepare('DELETE FROM webhooks WHERE workspace_id = ?1 AND id = ?2', c.req.param('id')),
    auditStmt(ws, null, agentActor(c.get('auth')), 'webhook.delete', c.req.param('id')),
  ]);
  return c.redirect('/settings/webhooks?saved=1', 303);
});

// ------------------------------------------------------------ email & Chatwoot

async function renderEmail(c: AppContext, extra: { error?: string; notice?: string; chatwootUrl?: string } = {}, status = 200) {
  const w = c.get('auth').workspace;
  const ws = c.get('ws');
  const [routes, groups] = await Promise.all([
    ws.all<InboundRouteRow>(
      'SELECT r.id, r.address, r.group_id, g.name AS group_name FROM inbound_routes r LEFT JOIN groups g ON g.workspace_id = r.workspace_id AND g.id = r.group_id WHERE r.workspace_id = ?1 ORDER BY r.address',
    ),
    listGroups(ws),
  ]);
  return c.html(
    <EmailPage
      {...base(c, extra)}
      driver={driverName(c.env)}
      inbound={inboundAddress(c.env, w)}
      from={fromAddress(c.env, w)}
      origin={origin(c)}
      chatwootConfigured={!!w.chatwoot_token_hash}
      chatwootApiTokenSet={!!w.chatwoot_api_token}
      {...(extra.chatwootUrl ? { chatwootUrl: extra.chatwootUrl } : {})}
      routes={routes}
      groups={groups}
    />,
    status as 200,
  );
}

settings.get('/settings/email', (c) => renderEmail(c));

settings.post('/settings/email', async (c) => {
  const b = await c.req.parseBody();
  const from = normEmail(str(b['email_from']));
  const inbound = normEmail(str(b['inbound_address']));
  if (from && !EMAIL_RE.test(from)) return renderEmail(c, { error: 'From address is not a valid email.' }, 400);
  if (inbound && !EMAIL_RE.test(inbound)) return renderEmail(c, { error: 'Inbound address is not a valid email.' }, 400);
  if (inbound.includes('+')) return renderEmail(c, { error: 'The inbound address cannot contain "+" (used for reply threading).' }, 400);
  if (inbound) {
    // Unscoped by necessity: inbound addresses route mail across the install.
    if (await addressTaken(c.env, inbound, c.get('auth').workspace.id, { allowOwnRoute: true })) {
      return renderEmail(c, { error: 'That address already receives mail for another workspace.' }, 400);
    }
  }
  const ws = c.get('ws');
  await ws.batch([
    ws.prepare('UPDATE workspaces SET email_from = ?2, inbound_address = ?3 WHERE workspace_id = ?1', from || null, inbound || null),
    auditStmt(ws, null, agentActor(c.get('auth')), 'settings.email'),
  ]);
  await refreshWorkspace(c);
  return renderEmail(c, { notice: 'Saved.' });
});

settings.post('/settings/email/routes', async (c) => {
  const ws = c.get('ws');
  const b = await c.req.parseBody();
  const address = normEmail(str(b['address']));
  const groupId = str(b['group']);
  if (!EMAIL_RE.test(address)) return renderEmail(c, { error: 'Enter a valid address.' }, 400);
  if (address.includes('+')) return renderEmail(c, { error: 'Extra addresses cannot contain "+".' }, 400);
  if (groupId && !(await groupExists(ws, groupId))) return renderEmail(c, { error: 'Unknown group.' }, 400);
  // Unscoped by necessity: addresses must be unique across the install.
  const own = c.get('auth').workspace;
  if (address === normEmail(own.inbound_address ?? '') || (await addressTaken(c.env, address, own.id))) {
    return renderEmail(c, { error: 'That address is already in use.' }, 400);
  }
  const n = await ws.first<{ n: number }>('SELECT COUNT(*) AS n FROM inbound_routes WHERE workspace_id = ?1');
  if ((n?.n ?? 0) >= 20) return renderEmail(c, { error: 'Up to 20 extra addresses.' }, 400);
  await ws.batch([
    ws.prepare('INSERT INTO inbound_routes (workspace_id, id, address, group_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5)', newId(), address, groupId || null, now()),
    auditStmt(ws, null, agentActor(c.get('auth')), 'settings.inbound_route', address),
  ]);
  return renderEmail(c, { notice: `Mail to ${address} now becomes tickets here. Route it to this Worker in Email Routing.` });
});

settings.post('/settings/email/routes/:id/delete', async (c) => {
  const ws = c.get('ws');
  const r = await ws.run('DELETE FROM inbound_routes WHERE workspace_id = ?1 AND id = ?2', c.req.param('id'));
  if (!r.meta.changes) return c.notFound();
  await auditStmt(ws, null, agentActor(c.get('auth')), 'settings.inbound_route_delete', c.req.param('id')).run();
  return renderEmail(c, { notice: 'Address removed.' });
});

settings.post('/settings/chat', async (c) => {
  const ws = c.get('ws');
  const b = await c.req.parseBody({ all: true });
  const url = str(b['chat_webhook_url']);
  const raw = b['chat_events'];
  const events = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((e): e is string => typeof e === 'string' && CHAT_EVENTS.some(([k]) => k === e));
  if (url && (!validWebhookUrl(url) || url.length > 500)) return renderEmail(c, { error: 'The chat webhook must be an https:// URL.' }, 400);
  await ws.batch([
    ws.prepare('UPDATE workspaces SET chat_webhook_url = ?2, chat_events = ?3 WHERE workspace_id = ?1', url || null, events.join(',') || null),
    auditStmt(ws, null, agentActor(c.get('auth')), 'settings.chat', url ? new URL(url).hostname : 'off'),
  ]);
  await refreshWorkspace(c);
  if (str(b['test']) === '1' && url) {
    const ok = await postChat(url, `:wave: flaredesk is connected to this channel for ${c.get('auth').workspace.name}.`);
    return renderEmail(c, ok ? { notice: 'Saved, and a test message was posted.' } : { error: 'Saved, but the test message failed. Check the webhook URL.' });
  }
  return renderEmail(c, { notice: 'Saved.' });
});

settings.post('/settings/chatwoot', async (c) => {
  const b = await c.req.parseBody();
  const baseUrl = str(b['chatwoot_base_url']).replace(/\/+$/, '');
  if (baseUrl && !validWebhookUrl(baseUrl)) return renderEmail(c, { error: 'Chatwoot base URL must be an https:// URL.' }, 400);
  // The API token field is write-only: blank keeps the stored token, so the
  // page never has to send it back to the browser to "keep" it.
  const apiToken = str(b['chatwoot_api_token']);
  const clearToken = !!b['clear_chatwoot_api_token'];
  if (apiToken && !clearToken && !validChatwootApiToken(apiToken)) return renderEmail(c, { error: 'That does not look like a Chatwoot API access token.' }, 400);
  const ws = c.get('ws');
  await ws.run('UPDATE workspaces SET chatwoot_base_url = ?2 WHERE workspace_id = ?1', baseUrl || null);
  if (clearToken || apiToken) {
    await ws.batch([
      ws.prepare('UPDATE workspaces SET chatwoot_api_token = ?2 WHERE workspace_id = ?1', clearToken ? null : apiToken),
      // Never the token itself.
      auditStmt(ws, null, agentActor(c.get('auth')), 'chatwoot.api_token', clearToken ? 'cleared' : 'set'),
    ]);
  }
  let chatwootUrl: string | undefined;
  if (b['regenerate']) {
    const token = await createChatwootToken(ws);
    chatwootUrl = `${origin(c)}/integrations/chatwoot/${token}`;
    await auditStmt(ws, null, agentActor(c.get('auth')), 'chatwoot.token').run();
  }
  await refreshWorkspace(c);
  return renderEmail(c, { notice: 'Saved.', ...(chatwootUrl ? { chatwootUrl } : {}) });
});

// ------------------------------------------------------------ outbox

async function outboxRows(c: AppContext) {
  return c.get('ws').all<OutboxRow>('SELECT * FROM outbox WHERE workspace_id = ?1 ORDER BY created_at DESC LIMIT 100');
}

settings.get('/settings/outbox', async (c) => c.html(<OutboxPage {...base(c)} rows={await outboxRows(c)} />));

settings.get('/settings/outbox/:id', async (c) => {
  const open = await c.get('ws').first<OutboxRow>('SELECT * FROM outbox WHERE workspace_id = ?1 AND id = ?2', c.req.param('id'));
  if (!open) return c.text('Not found', 404);
  const shown = { ...open, body_text: outboxBodyFor(open, c.get('auth').user.email) };
  return c.html(<OutboxPage {...base(c)} rows={await outboxRows(c)} open={shown} />);
});

// ------------------------------------------------------------ audit log

const AUDIT_PAGE = 50;

settings.get('/settings/audit', async (c) => {
  const page = Math.min(Math.max(parseInt(c.req.query('page') ?? '1', 10) || 1, 1), 200);
  const q = (c.req.query('q') ?? '').trim().slice(0, 50);
  const like = '%' + q.replace(/[\\%_]/g, (m) => '\\' + m) + '%';
  const rows = await c.get('ws').all<AuditListRow>(
    `SELECT a.actor_name, a.actor_type, a.action, a.detail, a.created_at, t.number AS ticket_number
     FROM audit_log a LEFT JOIN tickets t ON t.workspace_id = a.workspace_id AND t.id = a.ticket_id
     WHERE a.workspace_id = ?1 AND (?2 = '' OR a.action LIKE ?3 ESCAPE '\\')
     ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?4 OFFSET ?5`,
    q,
    like,
    AUDIT_PAGE + 1,
    (page - 1) * AUDIT_PAGE,
  );
  return c.html(<AuditPage {...base(c)} rows={rows.slice(0, AUDIT_PAGE)} page={page} hasMore={rows.length > AUDIT_PAGE} q={q} />);
});

// ------------------------------------------------------------ macros

const MACRO_COLS = 'id, name, body, set_status, is_note, usage_count, add_tags, assign_self';
const listMacros = (c: AppContext) => c.get('ws').all<MacroRow>(`SELECT ${MACRO_COLS} FROM macros WHERE workspace_id = ?1 ORDER BY name LIMIT 500`);

settings.get('/settings/macros', async (c) => {
  const editId = c.req.query('edit');
  const edit = editId ? await c.get('ws').first<MacroRow>(`SELECT ${MACRO_COLS} FROM macros WHERE workspace_id = ?1 AND id = ?2`, editId) : null;
  return c.html(<MacrosPage {...base(c)} macros={await listMacros(c)} edit={edit} />);
});

settings.post('/settings/macros', async (c) => {
  const ws = c.get('ws');
  const b = await c.req.parseBody();
  const id = str(b['id']);
  const name = str(b['name']);
  // Keep the body's own blank lines; only normalise line endings.
  const body = (typeof b['body'] === 'string' ? b['body'] : '').replace(/\r\n/g, '\n').trim();
  const setStatus = str(b['set_status']);
  const isNote = str(b['is_note']) === '1' ? 1 : 0;
  const addTags = normTags(str(b['add_tags'])).join(', ') || null;
  const assignSelf = str(b['assign_self']) === '1' ? 1 : 0;
  let error = '';
  if (!name || name.length > 80) error = 'Name is required (up to 80 characters).';
  else if (!body) error = 'Reply text is required.';
  else if (body.length > MAX_MACRO_BODY) error = `Reply text is limited to ${MAX_MACRO_BODY.toLocaleString('en')} characters.`;
  else if (setStatus && !isStatus(setStatus)) error = 'Unknown status.';
  if (error) {
    return c.html(<MacrosPage {...base(c, { error })} macros={await listMacros(c)} values={{ name, body, set_status: setStatus || null, is_note: isNote, add_tags: addTags, assign_self: assignSelf }} />, 400);
  }
  const actor = agentActor(c.get('auth'));
  if (id) {
    const r = await ws.run(
      'UPDATE macros SET name = ?2, body = ?3, set_status = ?4, is_note = ?5, updated_at = ?6, add_tags = ?8, assign_self = ?9 WHERE workspace_id = ?1 AND id = ?7',
      name,
      body,
      setStatus || null,
      isNote,
      now(),
      id,
      addTags,
      assignSelf,
    );
    if (!r.meta.changes) return c.notFound();
    await auditStmt(ws, null, actor, 'macro.update', name).run();
  } else {
    await ws.batch([
      ws.prepare(
        'INSERT INTO macros (workspace_id, id, name, body, set_status, is_note, created_by, created_at, updated_at, add_tags, assign_self) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9, ?10)',
        newId(),
        name,
        body,
        setStatus || null,
        isNote,
        actor.id ?? null,
        now(),
        addTags,
        assignSelf,
      ),
      auditStmt(ws, null, actor, 'macro.create', name),
    ]);
  }
  return c.redirect('/settings/macros?saved=1', 303);
});

settings.post('/settings/macros/:id/delete', async (c) => {
  const ws = c.get('ws');
  const r = await ws.run('DELETE FROM macros WHERE workspace_id = ?1 AND id = ?2', c.req.param('id'));
  if (!r.meta.changes) return c.notFound();
  await auditStmt(ws, null, agentActor(c.get('auth')), 'macro.delete', c.req.param('id')).run();
  return c.redirect('/settings/macros?saved=1', 303);
});

// ------------------------------------------------------------ groups

async function renderGroups(c: AppContext, extra: { error?: string; notice?: string } = {}, status = 200) {
  const ws = c.get('ws');
  const [groups, members] = await Promise.all([listGroupsWithMembers(ws), listMembers(ws).then(assignable)]);
  return c.html(<GroupsPage {...base(c, extra)} groups={groups} members={members} />, status as 200);
}

settings.get('/settings/groups', (c) => renderGroups(c));

settings.post('/settings/groups', async (c) => {
  const ws = c.get('ws');
  const name = str((await c.req.parseBody())['name']);
  if (!name || name.length > 60) return renderGroups(c, { error: 'Group name is required (up to 60 characters).' }, 400);
  if (await ws.first('SELECT id FROM groups WHERE workspace_id = ?1 AND name = ?2', name)) return renderGroups(c, { error: 'A group with that name exists.' }, 400);
  await ws.batch([
    ws.prepare('INSERT INTO groups (workspace_id, id, name, created_at) VALUES (?1, ?2, ?3, ?4)', newId(), name, now()),
    auditStmt(ws, null, agentActor(c.get('auth')), 'group.create', name),
  ]);
  return c.redirect('/settings/groups?saved=1', 303);
});

settings.post('/settings/groups/default', async (c) => {
  const ws = c.get('ws');
  const id = str((await c.req.parseBody())['group']);
  if (id && !(await groupExists(ws, id))) return renderGroups(c, { error: 'Unknown group.' }, 400);
  await ws.batch([
    ws.prepare('UPDATE workspaces SET default_group_id = ?2 WHERE workspace_id = ?1', id || null),
    auditStmt(ws, null, agentActor(c.get('auth')), 'group.default', id || 'none'),
  ]);
  return c.redirect('/settings/groups?saved=1', 303);
});

settings.post('/settings/groups/:id', async (c) => {
  const ws = c.get('ws');
  const id = c.req.param('id');
  if (!(await groupExists(ws, id))) return c.notFound();
  const b = await c.req.parseBody({ all: true });
  const name = str(b['name']);
  if (!name || name.length > 60) return renderGroups(c, { error: 'Group name is required (up to 60 characters).' }, 400);
  const clash = await ws.first('SELECT id FROM groups WHERE workspace_id = ?1 AND name = ?2 AND id != ?3', name, id);
  if (clash) return renderGroups(c, { error: 'A group with that name exists.' }, 400);
  const raw = b['members'];
  const wanted = new Set((Array.isArray(raw) ? raw : raw ? [raw] : []).filter((v): v is string => typeof v === 'string'));
  // Only real members of this workspace can join.
  const memberIds = assignable(await listMembers(ws)).map((m) => m.id).filter((m) => wanted.has(m));
  await ws.batch([
    ws.prepare('UPDATE groups SET name = ?2, round_robin = ?3 WHERE workspace_id = ?1 AND id = ?4', name, ['1', '2'].includes(str(b['round_robin'])) ? Number(str(b['round_robin'])) : 0, id),
    ws.prepare('DELETE FROM group_members WHERE workspace_id = ?1 AND group_id = ?2', id),
    ...memberIds.map((u) => ws.prepare('INSERT INTO group_members (workspace_id, group_id, user_id) VALUES (?1, ?2, ?3)', id, u)),
    auditStmt(ws, null, agentActor(c.get('auth')), 'group.update', `${name} (${memberIds.length} members)`),
  ]);
  return c.redirect('/settings/groups?saved=1', 303);
});

settings.post('/settings/groups/:id/delete', async (c) => {
  const ws = c.get('ws');
  const id = c.req.param('id');
  if (!(await groupExists(ws, id))) return c.notFound();
  await ws.batch([
    ws.prepare('UPDATE tickets SET group_id = NULL WHERE workspace_id = ?1 AND group_id = ?2', id),
    ws.prepare('UPDATE workspaces SET default_group_id = NULL WHERE workspace_id = ?1 AND default_group_id = ?2', id),
    ws.prepare('DELETE FROM group_members WHERE workspace_id = ?1 AND group_id = ?2', id),
    ws.prepare('DELETE FROM groups WHERE workspace_id = ?1 AND id = ?2', id),
    auditStmt(ws, null, agentActor(c.get('auth')), 'group.delete', id),
  ]);
  return c.redirect('/settings/groups?saved=1', 303);
});

// ------------------------------------------------------------ rules

async function renderRules(c: AppContext, extra: { error?: string; notice?: string } = {}, status = 200, editId?: string, copy = false) {
  const ws = c.get('ws');
  const [rows, members, groups, fields, orgs] = await Promise.all([
    ws.all<RuleRow>('SELECT id, name, event, idle_hours, conditions, actions, active, position, run_count FROM rules WHERE workspace_id = ?1 ORDER BY position, created_at LIMIT 100'),
    listMembers(ws).then(assignable),
    listGroups(ws),
    listFields(ws),
    orgChoices(ws),
  ]);
  const rules = rows.map(parseRule);
  const editing = editId ? rules.find((r) => r.id === editId) : undefined;
  if (editId && !editing) return c.notFound();
  return c.html(<RulesPage {...base(c, extra)} rules={rules} members={members} groups={groups} fields={fields} orgs={orgs} editing={editing} copy={copy} />, status as 200);
}

/** "field:value" from a select, with free text taken from the paired input. */
function splitPick(pick: string, text: string): { key: string; value: string } {
  const i = pick.indexOf(':');
  return i === -1 ? { key: pick, value: text } : { key: pick.slice(0, i), value: pick.slice(i + 1) };
}

/** Reads and validates the rule form (shared by create and edit). */
async function ruleFromForm(c: AppContext) {
  const ws = c.get('ws');
  const b = await c.req.parseBody();
  const conditions: Condition[] = [];
  const actions: Action[] = [];
  for (let i = 0; i < MAX_RULE_ROWS; i++) {
    const cp = str(b[`cond_${i}`]);
    if (cp) {
      const { key, value } = splitPick(cp, str(b[`cond_${i}_text`]));
      conditions.push({ field: key as Condition['field'], value });
    }
    const ap = str(b[`action_${i}`]);
    if (ap) {
      const { key, value } = splitPick(ap, typeof b[`action_${i}_text`] === 'string' ? (b[`action_${i}_text`] as string).trim() : '');
      actions.push({ type: key as Action['type'], value });
    }
  }
  const [members, groups, fields, orgs] = await Promise.all([listMembers(ws).then(assignable), listGroups(ws), listFields(ws), orgChoices(ws)]);
  return validateRule({ name: str(b['name']), event: str(b['event']), idleHours: str(b['idle_hours']), conditions, actions }, { members, groups, fields, orgs });
}

settings.get('/settings/rules', (c) => renderRules(c));

settings.get('/settings/rules/:id/edit', (c) => renderRules(c, {}, 200, c.req.param('id')));

settings.get('/settings/rules/:id/copy', (c) => renderRules(c, {}, 200, c.req.param('id'), true));

settings.post('/settings/rules/:id', async (c) => {
  const ws = c.get('ws');
  const id = c.req.param('id');
  if (!(await ws.first('SELECT id FROM rules WHERE workspace_id = ?1 AND id = ?2', id))) return c.notFound();
  const v = await ruleFromForm(c);
  if (typeof v === 'string') return renderRules(c, { error: v }, 400, id);
  await ws.batch([
    ws.prepare(
      'UPDATE rules SET name = ?2, event = ?3, conditions = ?4, actions = ?5, idle_hours = ?6 WHERE workspace_id = ?1 AND id = ?7',
      v.name,
      v.event,
      JSON.stringify(v.conditions),
      JSON.stringify(v.actions),
      v.idleHours,
      id,
    ),
    // New conditions deserve a fresh look at tickets the rule had already passed over.
    ws.prepare('DELETE FROM rule_checks WHERE workspace_id = ?1 AND rule_id = ?2', id),
    auditStmt(ws, null, agentActor(c.get('auth')), 'rule.update', v.name),
  ]);
  return c.redirect('/settings/rules?saved=1', 303);
});

settings.post('/settings/rules', async (c) => {
  const ws = c.get('ws');
  const v = await ruleFromForm(c);
  if (typeof v === 'string') return renderRules(c, { error: v }, 400);
  const count = await ws.first<{ n: number }>('SELECT COUNT(*) AS n FROM rules WHERE workspace_id = ?1');
  if ((count?.n ?? 0) >= 50) return renderRules(c, { error: 'A workspace can have up to 50 rules.' }, 400);
  await ws.batch([
    ws.prepare(
      'INSERT INTO rules (workspace_id, id, name, event, conditions, actions, position, created_at, idle_hours) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)',
      newId(),
      v.name,
      v.event,
      JSON.stringify(v.conditions),
      JSON.stringify(v.actions),
      count?.n ?? 0,
      now(),
      v.idleHours,
    ),
    auditStmt(ws, null, agentActor(c.get('auth')), 'rule.create', v.name),
  ]);
  return c.redirect('/settings/rules?saved=1', 303);
});

// Order matters (later rules win when two set the same field), so it can be changed.
settings.post('/settings/rules/:id/move', async (c) => {
  const ws = c.get('ws');
  const dir = str((await c.req.parseBody())['dir']) === 'up' ? -1 : 1;
  const ids = (await ws.all<{ id: string }>('SELECT id FROM rules WHERE workspace_id = ?1 ORDER BY position, created_at LIMIT 100')).map((r) => r.id);
  const i = ids.indexOf(c.req.param('id'));
  if (i < 0) return c.notFound();
  const j = i + dir;
  if (j >= 0 && j < ids.length) {
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
    // Renumber everything so ties from older data can't make the order ambiguous.
    await ws.batch(ids.map((id, n) => ws.prepare('UPDATE rules SET position = ?2 WHERE workspace_id = ?1 AND id = ?3', n, id)));
  }
  return c.redirect('/settings/rules?saved=1', 303);
});

settings.post('/settings/rules/:id/toggle', async (c) => {
  const ws = c.get('ws');
  const r = await ws.run('UPDATE rules SET active = 1 - active WHERE workspace_id = ?1 AND id = ?2', c.req.param('id'));
  if (!r.meta.changes) return c.notFound();
  await auditStmt(ws, null, agentActor(c.get('auth')), 'rule.toggle', c.req.param('id')).run();
  return c.redirect('/settings/rules?saved=1', 303);
});

settings.post('/settings/rules/:id/delete', async (c) => {
  const ws = c.get('ws');
  const r = await ws.run('DELETE FROM rules WHERE workspace_id = ?1 AND id = ?2', c.req.param('id'));
  if (!r.meta.changes) return c.notFound();
  await auditStmt(ws, null, agentActor(c.get('auth')), 'rule.delete', c.req.param('id')).run();
  return c.redirect('/settings/rules?saved=1', 303);
});

// ------------------------------------------------------------ import & export

const MAX_IMPORT_BYTES = 20 * 1024 * 1024;

settings.get('/settings/data', async (c) =>
  c.html(<DataPage {...base(c, c.req.query('backup') ? { notice: 'Backup saved.' } : {})} backups={await listBackups(c.env, c.get('auth').workspace.id)} />),
);

settings.post('/settings/data/backups', async (c) => {
  const auth = c.get('auth');
  const ok = await backupWorkspace(c.env, c.get('ws'), auth.workspace, Date.now(), true);
  if (!ok) return c.html(<DataPage {...base(c, { error: 'Backups need the R2 binding (FILES).' })} />, 503);
  await auditStmt(c.get('ws'), null, agentActor(auth), 'workspace.backup').run();
  return c.redirect('/settings/data?backup=1', 303);
});

// Backups live under backups/<workspace id>/, so this can only ever read the caller's own.
settings.get('/settings/data/backups/:day', async (c) => {
  const auth = c.get('auth');
  const obj = await getBackup(c.env, auth.workspace.id, c.req.param('day'));
  if (!obj) return c.notFound();
  return new Response(obj.body, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="flaredesk-${auth.workspace.slug}-${c.req.param('day')}.json"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
});

settings.get('/settings/data/export', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const doc = await exportWorkspace(ws, { name: auth.workspace.name, slug: auth.workspace.slug });
  await auditStmt(ws, null, agentActor(auth), 'workspace.export', `${doc.tickets.length} tickets`).run();
  const date = new Date().toISOString().slice(0, 10);
  return c.body(JSON.stringify(doc), 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="flaredesk-${auth.workspace.slug}-${date}.json"`,
    'Cache-Control': 'private, no-store',
  });
});

settings.post('/settings/data/import', async (c) => {
  const b = await c.req.parseBody();
  const file = b['file'];
  if (!(file instanceof File) || file.size === 0) return c.html(<DataPage {...base(c, { error: 'Choose an export file.' })} />, 400);
  if (file.size > MAX_IMPORT_BYTES) return c.html(<DataPage {...base(c, { error: 'The file is larger than 20 MB.' })} />, 400);
  let doc: unknown;
  const text = await file.text();
  // CSV ticket exports (from a spreadsheet or another helpdesk) become the same document.
  if (/\.csv$/i.test(file.name) || (file.type || '').includes('csv')) {
    const converted = csvToExport(text);
    if (typeof converted === 'string') return c.html(<DataPage {...base(c, { error: converted })} />, 400);
    doc = converted;
  } else {
    try {
      doc = JSON.parse(text);
    } catch {
      return c.html(<DataPage {...base(c, { error: 'The file is not valid JSON (or a .csv file).' })} />, 400);
    }
  }
  const r = await importWorkspace(c.get('ws'), doc, agentActor(c.get('auth')));
  if (typeof r === 'string') return c.html(<DataPage {...base(c, { error: r })} />, 400);
  return c.html(<DataPage {...base(c)} result={r} />);
});

// ------------------------------------------------------------ business hours

settings.post('/settings/sla/hours', async (c) => {
  const ws = c.get('ws');
  const b = await c.req.parseBody();
  const fail = async (error: string) =>
    c.html(<SlaPage {...base(c, { error })} policies={await slaPolicies(c)} schedule={parseSchedule(c.get('auth').workspace.business_hours)} />, 400);
  let json: string | null = null;
  if (str(b['enabled']) === '1') {
    const tz = str(b['tz']) || 'UTC';
    if (!validTimeZone(tz)) return fail('Unknown time zone. Use an IANA name such as Europe/Berlin.');
    const days: Schedule['days'] = {};
    for (let d = 0; d < 7; d++) {
      const o = str(b[`open_${d}`]);
      const cl = str(b[`close_${d}`]);
      if (!o && !cl) continue;
      const open = hhmmToMinutes(o);
      const close = hhmmToMinutes(cl);
      if (open === null || close === null || close <= open) return fail(`${WEEKDAYS[d]}: closing time must be after opening time.`);
      days[d as 0] = [open, close];
    }
    if (!Object.keys(days).length) return fail('Open at least one day, or turn business hours off.');
    const holidays = [...new Set(str(b['holidays']).split(/[\s,]+/).filter(Boolean))];
    if (holidays.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d)) || holidays.length > 100) return fail('Holidays must be dates like 2026-12-25 (up to 100).');
    json = JSON.stringify({ tz, days, ...(holidays.length ? { holidays: holidays.sort() } : {}) });
  }
  await ws.batch([
    ws.prepare('UPDATE workspaces SET business_hours = ?2 WHERE workspace_id = ?1', json),
    auditStmt(ws, null, agentActor(c.get('auth')), 'settings.business_hours', json ? 'on' : 'off'),
  ]);
  return c.redirect('/settings/sla?saved=1', 303);
});

// ------------------------------------------------------------ custom fields

type FieldFormValues = { label: string; type: string; options: string; public: boolean };

async function renderFields(c: AppContext, extra: { error?: string; notice?: string; values?: FieldFormValues } = {}, status = 200) {
  return c.html(<FieldsPage {...base(c, extra)} fields={await listFields(c.get('ws'))} {...(extra.values ? { values: extra.values } : {})} />, status as 200);
}

settings.get('/settings/fields', (c) => renderFields(c));

settings.post('/settings/fields', async (c) => {
  const ws = c.get('ws');
  const b = await c.req.parseBody();
  const label = str(b['label']);
  const type = str(b['type']);
  const options = [...new Set(str(b['options']).split(',').map((o) => o.trim().slice(0, 60)).filter(Boolean))].slice(0, 50);
  // Re-show what was typed so one mistake doesn't mean starting over.
  const values: FieldFormValues = { label, type, options: str(b['options']), public: str(b['public']) === '1' };
  if (!label || label.length > 60) return renderFields(c, { error: 'Label is required (up to 60 characters).', values }, 400);
  if (type !== 'text' && type !== 'number' && type !== 'select') return renderFields(c, { error: 'Unknown field type.', values }, 400);
  if (type === 'select' && options.length < 2) return renderFields(c, { error: 'A dropdown needs at least two options, separated by commas.', values }, 400);
  const existing = await listFields(ws);
  if (existing.length >= MAX_FIELDS) return renderFields(c, { error: `A workspace can have up to ${MAX_FIELDS} fields.` }, 400);
  const base_ = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'field';
  let key = base_;
  for (let i = 2; existing.some((f) => f.key === key); i++) key = `${base_}_${i}`;
  await ws.batch([
    ws.prepare(
      'INSERT INTO custom_fields (workspace_id, id, key, label, type, options, public, position, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)',
      newId(),
      key,
      label,
      type,
      type === 'select' ? JSON.stringify(options) : null,
      str(b['public']) === '1' ? 1 : 0,
      existing.length,
      now(),
    ),
    auditStmt(ws, null, agentActor(c.get('auth')), 'field.create', label),
  ]);
  return c.redirect('/settings/fields?saved=1', 303);
});

// Label, dropdown options and web-form visibility can change; type and API key
// stay fixed so stored values and API clients keep working.
settings.post('/settings/fields/:id', async (c) => {
  const ws = c.get('ws');
  const field = (await listFields(ws)).find((f) => f.id === c.req.param('id'));
  if (!field) return c.notFound();
  const b = await c.req.parseBody();
  const label = str(b['label']);
  const options = [...new Set(str(b['options']).split(',').map((o) => o.trim().slice(0, 60)).filter(Boolean))].slice(0, 50);
  if (!label || label.length > 60) return renderFields(c, { error: 'Label is required (up to 60 characters).' }, 400);
  if (field.type === 'select' && options.length < 2) return renderFields(c, { error: 'A dropdown needs at least two options.' }, 400);
  await ws.batch([
    ws.prepare(
      'UPDATE custom_fields SET label = ?2, options = ?3, public = ?4 WHERE workspace_id = ?1 AND id = ?5',
      label,
      field.type === 'select' ? JSON.stringify(options) : null,
      str(b['public']) === '1' ? 1 : 0,
      field.id,
    ),
    auditStmt(ws, null, agentActor(c.get('auth')), 'field.update', label),
  ]);
  return c.redirect('/settings/fields?saved=1', 303);
});

settings.post('/settings/fields/:id/delete', async (c) => {
  const ws = c.get('ws');
  const id = c.req.param('id');
  const r = await ws.run('DELETE FROM custom_fields WHERE workspace_id = ?1 AND id = ?2', id);
  if (!r.meta.changes) return c.notFound();
  await ws.batch([
    ws.prepare('DELETE FROM ticket_field_values WHERE workspace_id = ?1 AND field_id = ?2', id),
    auditStmt(ws, null, agentActor(c.get('auth')), 'field.delete', id),
  ]);
  return c.redirect('/settings/fields?saved=1', 303);
});

// ------------------------------------------------------------ blocked senders

async function renderBlocked(c: AppContext, extra: { error?: string; notice?: string } = {}, status = 200) {
  return c.html(<BlockedPage {...base(c, extra)} rows={await listBlocked(c.get('ws'))} />, status as 200);
}

settings.get('/settings/blocked', (c) => renderBlocked(c));

settings.post('/settings/blocked', async (c) => {
  const ws = c.get('ws');
  const pattern = normalizePattern(str((await c.req.parseBody())['pattern']));
  if (!pattern) return renderBlocked(c, { error: 'Enter an email address or a domain such as @example.net.' }, 400);
  const refusal = await blockRefusal(ws, pattern);
  if (refusal) return renderBlocked(c, { error: refusal }, 400);
  await blockSender(ws, pattern, c.get('auth').user.id);
  await auditStmt(ws, null, agentActor(c.get('auth')), 'blocklist.add', pattern).run();
  return c.redirect('/settings/blocked?saved=1', 303);
});

settings.post('/settings/blocked/:id/delete', async (c) => {
  const ws = c.get('ws');
  const r = await ws.run('DELETE FROM blocked_senders WHERE workspace_id = ?1 AND id = ?2', c.req.param('id'));
  if (!r.meta.changes) return c.notFound();
  await auditStmt(ws, null, agentActor(c.get('auth')), 'blocklist.remove', c.req.param('id')).run();
  return c.redirect('/settings/blocked?saved=1', 303);
});

// ------------------------------------------------------------ tags

settings.get('/settings/tags', async (c) => {
  const rows = await c.get('ws').all<{ tag: string; n: number }>(
    'SELECT t.name AS tag, (SELECT COUNT(*) FROM ticket_tags tt WHERE tt.workspace_id = t.workspace_id AND tt.tag = t.name) AS n FROM tags t WHERE t.workspace_id = ?1 ORDER BY t.name LIMIT 1000',
  );
  return c.html(<TagsPage {...base(c)} tags={rows} />);
});

/** Rename (or merge into an existing tag when the new name exists), or delete. */
settings.post('/settings/tags', async (c) => {
  const ws = c.get('ws');
  const b = await c.req.parseBody();
  const from = normTags(str(b['tag']))[0];
  if (!from || !(await ws.first('SELECT name FROM tags WHERE workspace_id = ?1 AND name = ?2', from))) return c.notFound();
  const actor = agentActor(c.get('auth'));
  if (str(b['action']) === 'delete') {
    await ws.batch([
      ws.prepare('DELETE FROM ticket_tags WHERE workspace_id = ?1 AND tag = ?2', from),
      ws.prepare('DELETE FROM tags WHERE workspace_id = ?1 AND name = ?2', from),
      auditStmt(ws, null, actor, 'tag.delete', from),
    ]);
    return c.redirect('/settings/tags?saved=1', 303);
  }
  const to = normTags(str(b['to']))[0];
  if (!to) return c.redirect('/settings/tags', 303);
  if (to === from) return c.redirect('/settings/tags', 303);
  await ws.batch([
    ws.prepare('INSERT OR IGNORE INTO tags (workspace_id, name) VALUES (?1, ?2)', to),
    // Move the tag; tickets that already have both keep one copy (the OR IGNORE
    // skips them, and the leftovers are deleted next).
    ws.prepare('UPDATE OR IGNORE ticket_tags SET tag = ?2 WHERE workspace_id = ?1 AND tag = ?3', to, from),
    ws.prepare('DELETE FROM ticket_tags WHERE workspace_id = ?1 AND tag = ?2', from),
    ws.prepare('DELETE FROM tags WHERE workspace_id = ?1 AND name = ?2', from),
    auditStmt(ws, null, actor, 'tag.rename', `${from} → ${to}`),
  ]);
  // Saved views filtering on exactly this tag follow the rename (parsed, not substring-replaced).
  const views = await ws.all<{ id: string; query: string }>('SELECT id, query FROM saved_views WHERE workspace_id = ?1', );
  for (const v of views) {
    const q = new URLSearchParams(v.query);
    if (q.get('tag') !== from) continue;
    q.set('tag', to);
    await ws.run('UPDATE saved_views SET query = ?2 WHERE workspace_id = ?1 AND id = ?3', q.toString(), v.id);
  }
  return c.redirect('/settings/tags?saved=1', 303);
});
