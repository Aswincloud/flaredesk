import { countActiveMcpKeys, createApiKey, isKeyScope, listMcpKeys, MAX_MCP_KEYS, MCP_KEY_DAYS, type McpKeyRow } from '../lib/apikeys';
import { DIGEST_HOUR } from '../lib/digest';
import { Hono } from 'hono';
import { auditStmt } from '../lib/audit';
import { agentActor, publicOrigin, type AppContext, type HonoEnv } from '../lib/context';
import { hashPassword, randomToken, sha256Hex, verifyPassword } from '../lib/crypto';
import { now, scoped } from '../lib/db';
import { str } from '../lib/http';
import { sendMail } from '../lib/mailer';
import { clientIp, rateLimit } from '../lib/ratelimit';
import { createSession, destroySession, requireAgent } from '../lib/session';
import { EMAIL_RE } from '../lib/text';
import { fromAddress } from '../lib/tickets';
import type { WorkspaceRow } from '../lib/context';
import { Csrf, Flash, Layout, Time } from '../views/layout';
import { MIN_PASSWORD } from './auth';
import { EMAIL_KINDS, wantsEmail } from '../lib/notify';
import { newTotpSecret, otpauthUri, verifyTotp } from '../lib/totp';
import { checkSecondFactor, freshRecoveryCodes, startChallenge } from '../lib/mfa';
import { accountSsoMessage, hasUsablePassword, sessionIsFresh, ssoProviders } from '../lib/sso';
import { SsoCard, type LinkedIdentity } from '../views/sso';

// Own-account management (name, password, other sessions) and password reset
// by email. Reset links are one-time, valid for an hour, stored hashed, and a
// successful reset or password change signs out every other session.

export const account = new Hono<HonoEnv>();
const RESET_TTL = 60 * 60 * 1000;

account.use('/account', requireAgent);
account.use('/account/*', requireAgent);

interface TwoFactorState {
  enabled: boolean;
  remaining: number;
  pending?: { secret: string; uri: string } | undefined;
  codes?: string[] | undefined;
}

function TwoFactorCard({ c, s }: { c: AppContext; s: TwoFactorState }) {
  const csrf = c.get('csrf');
  return (
    <section class="card narrow" id="two-factor">
      <h2>Two-factor authentication</h2>
      {s.codes ? (
        <div class="stack">
          <p>
            <strong>Save these recovery codes now.</strong> Each works once if you lose your authenticator. They won't be shown again.
          </p>
          <code class="secret recovery-codes">{s.codes.join('\n')}</code>
        </div>
      ) : null}
      {s.enabled ? (
        <>
          <p class="muted small">On. Signing in needs a code from your authenticator app. {s.remaining} recovery codes left.</p>
          <details>
            <summary class="small">Turn off or make new recovery codes</summary>
            <form method="post" action="/account/2fa/recovery" class="stack">
              <Csrf token={csrf} />
              <label>
                Password <input name="password" type="password" autocomplete="current-password" required />
              </label>
              <button type="submit" class="secondary">
                Make new recovery codes
              </button>
            </form>
            <form method="post" action="/account/2fa/disable" class="stack" data-confirm="Turn off two-factor authentication?">
              <Csrf token={csrf} />
              <label>
                Password <input name="password" type="password" autocomplete="current-password" required />
              </label>
              <label>
                Code from your app <input name="code" inputmode="numeric" autocomplete="one-time-code" required maxlength={20} />
              </label>
              <button type="submit" class="danger">
                Turn off two-factor
              </button>
            </form>
          </details>
        </>
      ) : s.pending ? (
        <form method="post" action="/account/2fa/confirm" class="stack">
          <Csrf token={csrf} />
          <p class="small">
            Add this key to your authenticator app (Google Authenticator, 1Password, Authy, …), choosing "enter a setup key", then type the 6-digit code it
            shows.
          </p>
          <code class="secret">{s.pending.secret.replace(/(.{4})/g, '$1 ').trim()}</code>
          <p class="small muted">
            Or open this link on a phone with an authenticator app: <a href={s.pending.uri}>add to authenticator</a>
          </p>
          <label>
            Code <input name="code" inputmode="numeric" autocomplete="one-time-code" required maxlength={6} />
          </label>
          <button type="submit">Turn on two-factor</button>
        </form>
      ) : (
        <form method="post" action="/account/2fa/start" class="stack">
          <Csrf token={csrf} />
          <p class="muted small">Protect your account with a code from an authenticator app in addition to your password.</p>
          <div>
            <button type="submit" class="secondary">
              Set up two-factor
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

interface McpState {
  enabled: boolean;
  collaborator: boolean;
  keys: McpKeyRow[];
  created?: { key: string; command: string } | undefined;
}

function McpCard({ csrf, s }: { csrf: string; s: McpState }) {
  const t = Date.now();
  return (
    <section class="card narrow" id="mcp">
      <h2>MCP access</h2>
      {!s.enabled ? <p class="muted small">Ask an admin to enable MCP in Settings -&gt; MCP.</p> : null}
      {s.enabled || s.keys.length ? (
        <div class="stack">
          {s.enabled ? <p class="help">Personal keys let an AI assistant (Claude, for example) act as you through MCP. Each key expires; revoke one you no longer use.</p> : null}
          {s.created ? (
            <div class="stack">
              <p>
                <strong>Copy this key now.</strong> It will not be shown again.
              </p>
              <code class="secret">{s.created.key}</code>
              <p class="small">Add it to Claude Code with:</p>
              <code class="secret">{s.created.command}</code>
            </div>
          ) : null}
          {s.keys.length ? (
            <table class="list">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Key</th>
                  <th>Scope</th>
                  <th class="hide-sm">Expires</th>
                  <th class="hide-sm">Last used</th>
                  <th>
                    <span class="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {s.keys.map((k) => {
                  const expired = !k.revoked_at && k.expires_at !== null && k.expires_at <= t;
                  return (
                    <tr>
                      <td>{k.name}</td>
                      <td>
                        <code>fdk_{k.prefix}_…</code>
                      </td>
                      <td>{k.scope === 'read' ? 'Read only' : 'Read and write'}</td>
                      <td class="hide-sm">{k.expires_at ? <Time ms={k.expires_at} /> : null}</td>
                      <td class="hide-sm">{k.last_used_at ? <Time ms={k.last_used_at} /> : <span class="muted">never</span>}</td>
                      <td>
                        {k.revoked_at ? (
                          <span class="muted">revoked</span>
                        ) : expired ? (
                          <span class="muted">expired</span>
                        ) : (
                          <form method="post" action={`/account/mcp-keys/${k.id}/revoke`} class="inline" data-confirm="Revoke this key? Assistants using it stop working.">
                            <Csrf token={csrf} />
                            <button class="danger" type="submit">
                              Revoke
                            </button>
                          </form>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <p class="muted small">No keys yet.</p>
          )}
          {s.enabled ? (
          <form method="post" action="/account/mcp-keys" class="stack">
            <Csrf token={csrf} />
            {s.collaborator ? <p class="help">Your role limits MCP to reading tickets and adding internal notes.</p> : null}
            <label>
              Key name <input name="name" required maxlength={100} placeholder="Laptop" />
            </label>
            <label>
              Scope
              <select name="scope">
                <option value="read" selected>
                  Read only
                </option>
                <option value="read_write">Read and write</option>
              </select>
            </label>
            <label>
              Expires after
              <select name="days">
                {MCP_KEY_DAYS.map((d) => (
                  <option value={String(d)} selected={d === 90}>
                    {d} days
                  </option>
                ))}
              </select>
            </label>
            <div>
              <button type="submit">Create key</button>
            </div>
          </form>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function AccountPage({
  c,
  error,
  notice,
  sessions,
  signature,
  twofa,
  emailOff,
  digest,
  sso,
  mcp,
}: {
  c: AppContext;
  error?: string | undefined;
  notice?: string | undefined;
  sessions: number;
  signature: string;
  twofa: TwoFactorState;
  emailOff: string | null;
  digest: boolean;
  sso: { identities: LinkedIdentity[]; hasPassword: boolean; fresh: boolean };
  mcp: McpState;
}) {
  const auth = c.get('auth');
  return (
    <Layout title="Your account" csrf={c.get('csrf')} auth={auth}>
      <h1>Your account</h1>
      <Flash error={error} notice={notice} />
      <section class="card narrow">
        <h2>Profile</h2>
        <form method="post" action="/account" class="stack">
          <Csrf token={c.get('csrf')} />
          <label>
            Name <input name="name" required maxlength={100} value={auth.user.name} />
          </label>
          <label>
            Email <input value={auth.user.email} disabled />
            <span class="help">Your sign-in email. Ask an owner to re-invite you to change it.</span>
          </label>
          <label>
            Signature
            <textarea name="signature" rows={3} maxlength={500} placeholder={`${auth.user.name}\n${auth.workspace.name} support`}>
              {signature}
            </textarea>
            <span class="help">Added to the end of your public replies.</span>
          </label>
          <div>
            <button type="submit">Save profile</button>
          </div>
        </form>
      </section>
      <section class="card narrow">
        <h2>Availability</h2>
        <form method="post" action="/account/away" class="stack">
          <Csrf token={c.get('csrf')} />
          <p class="muted small">
            {auth.user.away ? 'You are away: round-robin groups skip you until you are back.' : 'You are available for round-robin assignment.'}
          </p>
          <input type="hidden" name="away" value={auth.user.away ? '0' : '1'} />
          <div>
            <button type="submit" class="secondary">
              {auth.user.away ? "I'm back" : 'Set me as away'}
            </button>
          </div>
        </form>
      </section>
      <section class="card narrow">
        <h2>Change password</h2>
        <form method="post" action="/account/password" class="stack">
          <Csrf token={c.get('csrf')} />
          <label>
            Current password <input name="current" type="password" autocomplete="current-password" required />
          </label>
          <label>
            New password <input name="password" type="password" autocomplete="new-password" minlength={MIN_PASSWORD} required />
            <span class="help">At least {MIN_PASSWORD} characters. Changing it signs you out everywhere else.</span>
          </label>
          <div>
            <button type="submit">Change password</button>
          </div>
        </form>
      </section>
      <section class="card narrow">
        <h2>Desktop notifications</h2>
        <p class="help">Get a system notification for new tickets while flaredesk is open in a background tab (ticket list or a ticket). Set per browser.</p>
        <p class="muted small" id="desktop-notify-state" aria-live="polite"></p>
        <button type="button" class="secondary" data-desktop-notify="1">
          Turn on desktop notifications
        </button>
      </section>
      <section class="card narrow">
        <h2>Email notifications</h2>
        <form method="post" action="/account/notifications" class="stack">
          <Csrf token={c.get('csrf')} />
          <p class="help">In-app notifications (the bell) are always on. Choose what also arrives by email:</p>
          {EMAIL_KINDS.map(([kind, label]) => (
            <label class="check">
              <input type="checkbox" name="email" value={kind} checked={wantsEmail(emailOff, kind)} /> {label}
            </label>
          ))}
          <label class="check">
            <input type="checkbox" name="digest" value="1" checked={digest} /> A daily summary of my queue at {DIGEST_HOUR}:00 (workspace time)
          </label>
          <div>
            <button type="submit" class="secondary">
              Save
            </button>
          </div>
        </form>
      </section>
      <SsoCard csrf={c.get('csrf')} providers={ssoProviders(c.env)} identities={sso.identities} hasPassword={sso.hasPassword} fresh={sso.fresh} />
      <TwoFactorCard c={c} s={twofa} />
      <McpCard csrf={c.get('csrf')} s={mcp} />
      <section class="card narrow">
        <h2>Sessions</h2>
        <p class="muted">
          You are signed in on {sessions} {sessions === 1 ? 'device' : 'devices'}.
        </p>
        <form method="post" action="/account/sessions/revoke" data-confirm="Sign out all other devices?">
          <Csrf token={c.get('csrf')} />
          <button type="submit" class="secondary" disabled={sessions < 2}>
            Sign out other devices
          </button>
        </form>
      </section>
    </Layout>
  );
}

async function renderAccount(c: AppContext, extra: { error?: string; notice?: string; codes?: string[]; newKey?: string } = {}, status = 200) {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const mcpEnabled = auth.workspace.mcp_enabled === 1;
  const [r, me, identities, mcpKeys] = await Promise.all([
    ws.first<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE workspace_id = ?1 AND user_id = ?2 AND expires_at > ?3', auth.user.id, now()),
    ws.first<{
      signature: string | null;
      totp_secret: string | null;
      totp_pending: string | null;
      recovery_codes: string | null;
      email_off: string | null;
      digest: number;
      password_hash: string;
    }>('SELECT signature, totp_secret, totp_pending, recovery_codes, email_off, digest, password_hash FROM users WHERE workspace_id = ?1 AND id = ?2', auth.user.id),
    ws.all<LinkedIdentity>(
      'SELECT id, provider, email, created_at, last_used_at FROM user_identities WHERE workspace_id = ?1 AND user_id = ?2 ORDER BY created_at',
      auth.user.id,
    ),
    // Listed even when MCP is off, so a member can still revoke a key.
    listMcpKeys(ws, auth.user.id),
  ]);
  const twofa: TwoFactorState = {
    enabled: !!me?.totp_secret,
    remaining: (JSON.parse(me?.recovery_codes ?? '[]') as string[]).length,
    pending: !me?.totp_secret && me?.totp_pending ? { secret: me.totp_pending, uri: otpauthUri(me.totp_pending, auth.user.email, `flaredesk (${auth.workspace.name})`) } : undefined,
    codes: extra.codes,
  };
  const mcp: McpState = {
    enabled: mcpEnabled,
    collaborator: auth.role === 'collaborator',
    keys: mcpKeys,
    created: extra.newKey ? { key: extra.newKey, command: `claude mcp add --transport http flaredesk ${publicOrigin(c.env, c.req.url)}/api/mcp --header "Authorization: Bearer ${extra.newKey}"` } : undefined,
  };
  return c.html(
    <AccountPage c={c} error={extra.error} notice={extra.notice} sessions={r?.n ?? 1} signature={me?.signature ?? ''} twofa={twofa} emailOff={me?.email_off ?? null} digest={!!me?.digest} sso={{ identities, hasPassword: hasUsablePassword(me?.password_hash), fresh: await sessionIsFresh(c.env.DB, auth.workspace.id, auth.sessionId) }} mcp={mcp} />,
    status as 200,
  );
}

// --- Two-factor ------------------------------------------------------------

account.post('/account/2fa/start', async (c) => {
  const auth = c.get('auth');
  await c.get('ws').run('UPDATE users SET totp_pending = ?2 WHERE workspace_id = ?1 AND id = ?3 AND totp_secret IS NULL', newTotpSecret(), auth.user.id);
  return renderAccount(c);
});

account.post('/account/2fa/confirm', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const code = str((await c.req.parseBody())['code']);
  const u = await ws.first<{ totp_pending: string | null }>('SELECT totp_pending FROM users WHERE workspace_id = ?1 AND id = ?2 AND totp_secret IS NULL', auth.user.id);
  if (!u?.totp_pending) return renderAccount(c, { error: 'Start the setup again.' }, 400);
  if (!(await rateLimit(c.env.DB, auth.workspace.id, `mfa-setup:${auth.user.id}`, 10, 15 * 60 * 1000))) return renderAccount(c, { error: 'Too many attempts. Try again later.' }, 429);
  const step = await verifyTotp(u.totp_pending, code);
  if (step === null) return renderAccount(c, { error: "That code didn't match. Check the time on your phone and try again." }, 400);
  const { codes, stored } = await freshRecoveryCodes();
  await ws.batch([
    ws.prepare(
      'UPDATE users SET totp_secret = totp_pending, totp_pending = NULL, totp_last_step = ?2, recovery_codes = ?3 WHERE workspace_id = ?1 AND id = ?4',
      step,
      stored,
      auth.user.id,
    ),
    // Other sessions were opened without the second factor.
    ws.prepare('DELETE FROM sessions WHERE workspace_id = ?1 AND user_id = ?2 AND id != ?3', auth.user.id, auth.sessionId),
    auditStmt(ws, null, agentActor(auth), 'account.2fa_on'),
  ]);
  return renderAccount(c, { notice: 'Two-factor authentication is on. Other devices were signed out.', codes });
});

async function passwordOk(c: AppContext, password: string): Promise<boolean> {
  const row = await c.get('ws').first<{ password_hash: string }>('SELECT password_hash FROM users WHERE workspace_id = ?1 AND id = ?2', c.get('auth').user.id);
  return !!row && (await verifyPassword(password, row.password_hash));
}

account.post('/account/2fa/disable', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const b = await c.req.parseBody();
  if (!(await rateLimit(c.env.DB, auth.workspace.id, `pwchange:${auth.user.id}`, 10, 15 * 60 * 1000))) return renderAccount(c, { error: 'Too many attempts. Try again later.' }, 429);
  if (!(await passwordOk(c, typeof b['password'] === 'string' ? b['password'] : ''))) return renderAccount(c, { error: 'Wrong password.' }, 400);
  if (!(await checkSecondFactor(c, auth.workspace.id, auth.user.id, str(b['code'])))) return renderAccount(c, { error: "That code didn't work." }, 400);
  await ws.batch([
    ws.prepare('UPDATE users SET totp_secret = NULL, totp_pending = NULL, totp_last_step = NULL, recovery_codes = NULL WHERE workspace_id = ?1 AND id = ?2', auth.user.id),
    auditStmt(ws, null, agentActor(auth), 'account.2fa_off'),
  ]);
  return renderAccount(c, { notice: 'Two-factor authentication is off.' });
});

account.post('/account/2fa/recovery', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const b = await c.req.parseBody();
  if (!(await rateLimit(c.env.DB, auth.workspace.id, `pwchange:${auth.user.id}`, 10, 15 * 60 * 1000))) return renderAccount(c, { error: 'Too many attempts. Try again later.' }, 429);
  if (!(await passwordOk(c, typeof b['password'] === 'string' ? b['password'] : ''))) return renderAccount(c, { error: 'Wrong password.' }, 400);
  const { codes, stored } = await freshRecoveryCodes();
  const r = await ws.run('UPDATE users SET recovery_codes = ?2 WHERE workspace_id = ?1 AND id = ?3 AND totp_secret IS NOT NULL', stored, auth.user.id);
  if (!r.meta.changes) return renderAccount(c, { error: 'Two-factor is not on.' }, 400);
  await auditStmt(ws, null, agentActor(auth), 'account.2fa_recovery').run();
  return renderAccount(c, { notice: 'New recovery codes created; the old ones no longer work.', codes });
});

account.get('/account', (c) => {
  // SSO link/unlink finish with a redirect carrying a fixed code, never free text.
  const sso = accountSsoMessage(c.req.query('sso'));
  return renderAccount(
    c,
    sso
      ? sso
      : c.req.query('saved')
        ? { notice: 'Saved.' }
        : c.req.query('recovery')
          ? { notice: 'You signed in with a recovery code; it is now used up. Consider making new ones.' }
          : {},
  );
});

account.post('/account', async (c) => {
  const b = await c.req.parseBody();
  const name = str(b['name']);
  const signature = (typeof b['signature'] === 'string' ? b['signature'] : '').replace(/\r\n/g, '\n').trim();
  if (!name || name.length > 100) return renderAccount(c, { error: 'Name is required (up to 100 characters).' }, 400);
  if (signature.length > 500) return renderAccount(c, { error: 'The signature is limited to 500 characters.' }, 400);
  await c.get('ws').run('UPDATE users SET name = ?2, signature = ?3 WHERE workspace_id = ?1 AND id = ?4', name, signature || null, c.get('auth').user.id);
  return c.redirect('/account?saved=1', 303);
});

account.post('/account/password', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  const b = await c.req.parseBody();
  const current = typeof b['current'] === 'string' ? b['current'] : '';
  const password = typeof b['password'] === 'string' ? b['password'] : '';
  if (!(await rateLimit(c.env.DB, auth.workspace.id, `pwchange:${auth.user.id}`, 10, 15 * 60 * 1000))) {
    return renderAccount(c, { error: 'Too many attempts. Try again in 15 minutes.' }, 429);
  }
  const row = await ws.first<{ password_hash: string }>('SELECT password_hash FROM users WHERE workspace_id = ?1 AND id = ?2', auth.user.id);
  if (!row || !(await verifyPassword(current, row.password_hash))) return renderAccount(c, { error: 'Current password is wrong.' }, 400);
  if (password.length < MIN_PASSWORD) return renderAccount(c, { error: `New password must be at least ${MIN_PASSWORD} characters.` }, 400);
  await ws.batch([
    ws.prepare('UPDATE users SET password_hash = ?2 WHERE workspace_id = ?1 AND id = ?3', await hashPassword(password), auth.user.id),
    ws.prepare('DELETE FROM sessions WHERE workspace_id = ?1 AND user_id = ?2', auth.user.id),
    // Changing the password is how you lock out someone who got into your
    // mailbox: a reset link they already requested must die with it.
    ws.prepare('DELETE FROM password_resets WHERE workspace_id = ?1 AND user_id = ?2', auth.user.id),
    auditStmt(ws, null, agentActor(auth), 'account.password'),
  ]);
  // Fresh session for this browser; every other one was just revoked.
  await createSession(c, auth.workspace.id, auth.user.id);
  return renderAccount(c, { notice: 'Password changed. Other devices were signed out.' });
});

account.post('/account/notifications', async (c) => {
  const b = await c.req.parseBody({ all: true });
  const raw = b['email'];
  const on = new Set((Array.isArray(raw) ? raw : raw ? [raw] : []).filter((v): v is string => typeof v === 'string'));
  const off = EMAIL_KINDS.map(([k]) => k).filter((k) => !on.has(k));
  await c.get('ws').run('UPDATE users SET email_off = ?2, digest = ?4 WHERE workspace_id = ?1 AND id = ?3', off.length ? off.join(',') : null, c.get('auth').user.id, b['digest'] ? 1 : 0);
  return c.redirect('/account?saved=1', 303);
});

account.post('/account/away', async (c) => {
  const auth = c.get('auth');
  const away = str((await c.req.parseBody())['away']) === '1' ? 1 : 0;
  const ws = c.get('ws');
  await ws.batch([
    ws.prepare('UPDATE users SET away = ?2 WHERE workspace_id = ?1 AND id = ?3', away, auth.user.id),
    auditStmt(ws, null, agentActor(auth), away ? 'agent.away' : 'agent.back'),
  ]);
  return c.redirect('/account?saved=1', 303);
});

account.post('/account/sessions/revoke', async (c) => {
  const auth = c.get('auth');
  await c.get('ws').run('DELETE FROM sessions WHERE workspace_id = ?1 AND user_id = ?2 AND id != ?3', auth.user.id, auth.sessionId);
  return renderAccount(c, { notice: 'Other devices were signed out.' });
});

// --- MCP keys --------------------------------------------------------------

const MCP_DISABLED = 'MCP is disabled for this workspace. An admin can enable it in Settings -> MCP.';

account.post('/account/mcp-keys', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  if (auth.workspace.mcp_enabled !== 1) return renderAccount(c, { error: MCP_DISABLED }, 403);
  const b = await c.req.parseBody();
  const name = str(b['name']);
  // Least privilege and a mid-length lifetime unless the member picks otherwise.
  const scope = str(b['scope']) || 'read';
  const days = Number(str(b['days']) || '90');
  if (!name || name.length > 100) return renderAccount(c, { error: 'Give the key a name (up to 100 characters).' }, 400);
  if (!isKeyScope(scope)) return renderAccount(c, { error: 'Unknown scope.' }, 400);
  if (!(MCP_KEY_DAYS as readonly number[]).includes(days)) return renderAccount(c, { error: 'Pick 30, 90 or 365 days.' }, 400);
  if ((await countActiveMcpKeys(ws, auth.user.id)) >= MAX_MCP_KEYS) {
    return renderAccount(c, { error: `You already have ${MAX_MCP_KEYS} active MCP keys. Revoke one first.` }, 400);
  }
  const expiresAt = now() + days * 24 * 60 * 60 * 1000;
  const { key } = await createApiKey(ws, name, auth.user.id, { scope, kind: 'mcp', userId: auth.user.id, expiresAt });
  await auditStmt(ws, null, agentActor(auth), 'mcp_key.create', name).run();
  // Heads-up in case someone else made the key from a hijacked session. The
  // key itself is never mailed, so this is not marked sensitive.
  await sendMail(c.env, ws, {
    to: auth.user.email,
    from: fromAddress(c.env, auth.workspace),
    subject: 'New MCP key on your flaredesk account',
    text:
      `A new MCP key was created on your ${auth.workspace.name} account.\n\n` +
      `Name: ${name}\nScope: ${scope === 'read' ? 'Read only' : 'Read and write'}\nExpires: ${new Date(expiresAt).toISOString().slice(0, 10)}\n\n` +
      `If this wasn't you, open Account and revoke the key right away.\n`,
    headers: { 'Auto-Submitted': 'auto-generated' },
  });
  return renderAccount(c, { newKey: key, notice: 'Key created.' });
});

account.post('/account/mcp-keys/:id/revoke', async (c) => {
  const auth = c.get('auth');
  const ws = c.get('ws');
  // Not gated on mcp_enabled: a possibly leaked key must stay revocable.
  const id = c.req.param('id');
  // Own keys only: another member's id changes nothing.
  const r = await ws.run("UPDATE api_keys SET revoked_at = ?2 WHERE workspace_id = ?1 AND id = ?3 AND user_id = ?4 AND kind = 'mcp' AND revoked_at IS NULL", now(), id, auth.user.id);
  if (r.meta.changes) await auditStmt(ws, null, agentActor(auth), 'mcp_key.revoke', id).run();
  return c.redirect('/account?saved=1', 303);
});

// --- Password reset ------------------------------------------------------

function ForgotPage({ c, sent, error }: { c: AppContext; sent?: boolean; error?: string }) {
  return (
    <Layout title="Reset password" csrf={c.get('csrf')}>
      <section class="card narrow">
        <h1>Reset your password</h1>
        <Flash error={error} notice={sent ? 'If an account exists for that email, a reset link is on its way. It is valid for one hour.' : undefined} />
        <form method="post" action="/forgot" class="stack">
          <Csrf token={c.get('csrf')} />
          <label>
            Email <input name="email" type="email" autocomplete="username" required />
          </label>
          <button type="submit">Email me a reset link</button>
        </form>
        <p class="small">
          <a href="/login">Back to log in</a>
        </p>
      </section>
    </Layout>
  );
}

account.get('/forgot', (c) => c.html(<ForgotPage c={c} />));

account.post('/forgot', async (c) => {
  const email = str((await c.req.parseBody())['email']).toLowerCase();
  if (!EMAIL_RE.test(email)) return c.html(<ForgotPage c={c} error="Enter a valid email address." />, 400);
  const okIp = await rateLimit(c.env.DB, '', `forgot-ip:${clientIp(c.req.raw)}`, 10, 60 * 60 * 1000);
  const okEmail = await rateLimit(c.env.DB, '', `forgot-email:${email}`, 3, 60 * 60 * 1000);
  // Same answer whether or not the account exists, so this can't enumerate users.
  if (okIp && okEmail) {
    // Unscoped by necessity: the email is all we know. One link per workspace membership.
    const users = await c.env.DB.prepare('SELECT id, workspace_id FROM users WHERE email = ?1 LIMIT 5').bind(email).all<{ id: string; workspace_id: string }>();
    const origin = publicOrigin(c.env, c.req.url);
    for (const u of users.results) {
      const ws = scoped(c.env.DB, u.workspace_id);
      const w = await ws.first<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id = ?1');
      if (!w) continue;
      const token = randomToken();
      await ws.run(
        'INSERT INTO password_resets (workspace_id, id, user_id, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5)',
        await sha256Hex(token),
        u.id,
        now() + RESET_TTL,
        now(),
      );
      await sendMail(c.env, ws, {
        to: email,
        from: fromAddress(c.env, w),
        subject: `Reset your ${w.name} password`,
        text:
          `Someone (hopefully you) asked to reset the password for ${email} on ${w.name}.\n\n` +
          `Choose a new password here (valid for one hour, works once):\n${origin}/reset/${token}\n\n` +
          `If you didn't ask for this, ignore this email; your password stays the same.\n`,
        headers: { 'Auto-Submitted': 'auto-generated' },
        sensitive: true,
      });
    }
  }
  return c.html(<ForgotPage c={c} sent />);
});

interface ResetRow {
  id: string;
  workspace_id: string;
  user_id: string;
  expires_at: number;
  used_at: number | null;
}

async function findReset(db: D1Database, token: string): Promise<ResetRow | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  // Unscoped lookup by unguessable token hash; everything after is scoped.
  const r = await db.prepare('SELECT id, workspace_id, user_id, expires_at, used_at FROM password_resets WHERE id = ?1').bind(await sha256Hex(token)).first<ResetRow>();
  return r && !r.used_at && r.expires_at > now() ? r : null;
}

function ResetPage({ c, token, error }: { c: AppContext; token: string; error?: string }) {
  return (
    <Layout title="Choose a new password" csrf={c.get('csrf')}>
      <section class="card narrow">
        <h1>Choose a new password</h1>
        <Flash error={error} />
        <form method="post" action={`/reset/${token}`} class="stack">
          <Csrf token={c.get('csrf')} />
          <label>
            New password <input name="password" type="password" autocomplete="new-password" minlength={MIN_PASSWORD} required />
            <span class="help">At least {MIN_PASSWORD} characters.</span>
          </label>
          <button type="submit">Set password</button>
        </form>
      </section>
    </Layout>
  );
}

const INVALID_LINK = 'This reset link is invalid, already used or expired. Request a new one from the login page.';

account.get('/reset/:token', async (c) => {
  const token = c.req.param('token');
  if (!(await findReset(c.env.DB, token))) return c.html(<ForgotPage c={c} error={INVALID_LINK} />, 404);
  c.header('Referrer-Policy', 'no-referrer');
  return c.html(<ResetPage c={c} token={token} />);
});

account.post('/reset/:token', async (c) => {
  const token = c.req.param('token');
  const r = await findReset(c.env.DB, token);
  if (!r) return c.html(<ForgotPage c={c} error={INVALID_LINK} />, 404);
  const password = (await c.req.parseBody())['password'];
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    return c.html(<ResetPage c={c} token={token} error={`Password must be at least ${MIN_PASSWORD} characters.`} />, 400);
  }
  const ws = scoped(c.env.DB, r.workspace_id);
  const t = now();
  const res = await ws.batch([
    // Claim the token first; a concurrent second use finds used_at set and changes nothing.
    ws.prepare('UPDATE password_resets SET used_at = ?2 WHERE workspace_id = ?1 AND id = ?3 AND used_at IS NULL', t, r.id),
    ws.prepare(
      'UPDATE users SET password_hash = ?2 WHERE workspace_id = ?1 AND id = ?3 AND EXISTS (SELECT 1 FROM password_resets WHERE workspace_id = ?1 AND id = ?4 AND used_at = ?5)',
      await hashPassword(password),
      r.user_id,
      r.id,
      t,
    ),
    ws.prepare('DELETE FROM sessions WHERE workspace_id = ?1 AND user_id = ?2', r.user_id),
    ws.prepare('DELETE FROM password_resets WHERE workspace_id = ?1 AND user_id = ?2 AND id != ?3', r.user_id, r.id),
    auditStmt(ws, null, { type: 'agent', id: r.user_id, name: null }, 'account.password_reset'),
  ]);
  if (!res[0]?.meta.changes) return c.html(<ForgotPage c={c} error={INVALID_LINK} />, 404);
  // A reset proves control of the mailbox, not the second factor.
  const mfa = await ws.first<{ totp_secret: string | null }>('SELECT totp_secret FROM users WHERE workspace_id = ?1 AND id = ?2', r.user_id);
  if (mfa?.totp_secret) {
    await startChallenge(c, r.workspace_id, r.user_id);
    return c.redirect('/login/2fa', 303);
  }
  // Rotate: drop a session this browser held for another account.
  await destroySession(c);
  await createSession(c, r.workspace_id, r.user_id);
  return c.redirect('/tickets', 303);
});
