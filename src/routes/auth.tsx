import { Hono } from 'hono';
import type { AppContext, HonoEnv } from '../lib/context';
import { MAX_EMAIL_LENGTH } from '../lib/text';
import { hashPassword, sha256Hex, verifyPassword } from '../lib/crypto';
import { now, newId, scoped } from '../lib/db';
import { clientIp, rateLimit } from '../lib/ratelimit';
import { createSession, destroySession } from '../lib/session';
import { countWorkspaces, createWorkspace, slugify, validSlug } from '../lib/workspace';
import { Csrf, Flash, Layout } from '../views/layout';
import { alertFailedSecondFactor, checkSecondFactor, currentChallenge, endChallenge, MAX_ATTEMPTS, startChallenge } from '../lib/mfa';
import { ssoProviders, type SsoProvider } from '../lib/sso';
import { SsoInviteButtons, SsoLinks } from '../views/sso';

export const auth = new Hono<HonoEnv>();

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const EMAIL_RE = /^(?=.{3,254}$)[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
export const MIN_PASSWORD = 10;

function SetupPage({ csrf, error, values }: { csrf: string; error?: string; values?: Record<string, string> }) {
  const v = values ?? {};
  return (
    <Layout title="Set up" csrf={csrf}>
      <section class="card narrow">
        <h1>Welcome to flaredesk</h1>
        <p class="muted">Create your workspace and the owner account. This page is only available until a workspace exists.</p>
        <Flash error={error} />
        <form method="post" action="/setup" class="stack">
          <Csrf token={csrf} />
          <label>
            Workspace name <input name="workspace" required value={v['workspace'] ?? ''} />
          </label>
          <label>
            Workspace slug <input name="slug" pattern="[a-z0-9-]+" placeholder="acme" value={v['slug'] ?? ''} />
          </label>
          <label>
            Your name <input name="name" autocomplete="name" required value={v['name'] ?? ''} />
          </label>
          <label>
            Email <input name="email" type="email" autocomplete="email" required value={v['email'] ?? ''} />
          </label>
          <label>
            Password <input name="password" type="password" autocomplete="new-password" minlength={MIN_PASSWORD} required />
          </label>
          <button type="submit">Create workspace</button>
        </form>
      </section>
    </Layout>
  );
}

auth.get('/setup', async (c) => {
  if ((await countWorkspaces(c.env.DB)) > 0) return c.redirect('/login', 303);
  return c.html(<SetupPage csrf={c.get('csrf')} />);
});

auth.post('/setup', async (c) => {
  if ((await countWorkspaces(c.env.DB)) > 0) return c.text('Already set up', 403);
  const b = await c.req.parseBody();
  const values = { workspace: str(b['workspace']), slug: str(b['slug']), name: str(b['name']), email: str(b['email']).toLowerCase() };
  const password = typeof b['password'] === 'string' ? b['password'] : '';
  const slug = values.slug || slugify(values.workspace);
  let error = '';
  if (!values.workspace || !values.name) error = 'All fields are required.';
  else if (!validSlug(slug)) error = 'Slug may only contain lowercase letters, digits and dashes.';
  else if (!EMAIL_RE.test(values.email)) error = 'Enter a valid email address.';
  else if (password.length < MIN_PASSWORD) error = `Password must be at least ${MIN_PASSWORD} characters.`;
  if (error) return c.html(<SetupPage csrf={c.get('csrf')} error={error} values={values} />, 400);

  const { workspaceId, userId } = await createWorkspace(c.env.DB, {
    name: values.workspace,
    slug,
    ownerName: values.name,
    ownerEmail: values.email,
    ownerPassword: password,
  });
  await createSession(c, workspaceId, userId);
  return c.redirect('/settings/start', 303);
});

export function LoginPage({ csrf, error, email, providers }: { csrf: string; error?: string | undefined; email?: string; providers: SsoProvider[] }) {
  return (
    <Layout title="Log in" csrf={csrf}>
      <section class="card narrow">
        <h1>Log in</h1>
        <Flash error={error} />
        <SsoLinks providers={providers} />
        <form method="post" action="/login" class="stack">
          <Csrf token={csrf} />
          <label>
            Email <input name="email" type="email" autocomplete="username" required value={email ?? ''} />
          </label>
          <label>
            Password <input name="password" type="password" autocomplete="current-password" required />
          </label>
          <button type="submit">Log in</button>
        </form>
        <p class="small">
          <a href="/forgot">Forgot your password?</a>
        </p>
      </section>
    </Layout>
  );
}

auth.get('/login', async (c) => {
  if (c.get('auth')) return c.redirect('/tickets', 303);
  if ((await countWorkspaces(c.env.DB)) === 0) return c.redirect('/setup', 303);
  return c.html(<LoginPage csrf={c.get('csrf')} providers={ssoProviders(c.env)} />);
});

auth.post('/login', async (c) => {
  const b = await c.req.parseBody();
  const email = str(b['email']).toLowerCase();
  const password = typeof b['password'] === 'string' ? b['password'] : '';
  const ip = clientIp(c.req.raw);
  // Two buckets: per IP (spraying) and per account (targeted guessing).
  // No account has an address this long; refuse it before it becomes a limiter key.
  if (email.length > MAX_EMAIL_LENGTH) {
    return c.html(<LoginPage csrf={c.get('csrf')} error="Wrong email or password." providers={ssoProviders(c.env)} />, 401);
  }
  const tooMany = () =>
    c.html(<LoginPage csrf={c.get('csrf')} error="Too many attempts. Try again in 15 minutes." email={email} providers={ssoProviders(c.env)} />, 429);
  // The IP bucket is checked first: once it is spent, this address can no
  // longer create per-account rows for emails of its choosing.
  if (!(await rateLimit(c.env.DB, '', `login-ip:${ip}`, 20, 15 * 60 * 1000))) return tooMany();
  if (!(await rateLimit(c.env.DB, '', `login-acct:${email}`, 10, 15 * 60 * 1000))) return tooMany();
  // Unscoped: login is how we discover which workspace the user belongs to.
  // The same email may exist in several workspaces; the first whose password
  // matches wins.
  const candidates = await c.env.DB.prepare('SELECT id, workspace_id, password_hash, totp_secret FROM users WHERE email = ?1 ORDER BY created_at')
    .bind(email)
    .all<{ id: string; workspace_id: string; password_hash: string; totp_secret: string | null }>();
  for (const u of candidates.results) {
    if (await verifyPassword(password, u.password_hash)) {
      if (u.totp_secret) {
        // Password alone is not enough: park the login until the second factor.
        await startChallenge(c, u.workspace_id, u.id);
        return c.redirect('/login/2fa', 303);
      }
      // Rotate: drop any session this browser already had before issuing a new one.
      await destroySession(c);
      await createSession(c, u.workspace_id, u.id);
      return c.redirect('/tickets', 303);
    }
  }
  if (candidates.results.length === 0) await hashPassword(password); // keep timing similar
  return c.html(<LoginPage csrf={c.get('csrf')} error="Wrong email or password." email={email} providers={ssoProviders(c.env)} />, 401);
});

function TwoFactorPage({ csrf, error }: { csrf: string; error?: string }) {
  return (
    <Layout title="Two-factor check" csrf={csrf}>
      <section class="card narrow">
        <h1>Two-factor check</h1>
        <p class="muted">Enter the 6-digit code from your authenticator app, or one of your recovery codes.</p>
        <Flash error={error} />
        <form method="post" action="/login/2fa" class="stack">
          <Csrf token={csrf} />
          <label>
            Code <input name="code" inputmode="numeric" autocomplete="one-time-code" required maxlength={20} autofocus />
          </label>
          <button type="submit">Verify</button>
        </form>
        <p class="small">
          <a href="/login">Start over</a>
        </p>
      </section>
    </Layout>
  );
}

auth.get('/login/2fa', async (c) => {
  if (!(await currentChallenge(c))) return c.redirect('/login', 303);
  return c.html(<TwoFactorPage csrf={c.get('csrf')} />);
});

auth.post('/login/2fa', async (c) => {
  const ch = await currentChallenge(c);
  if (!ch) return c.redirect('/login', 303);
  const code = str((await c.req.parseBody())['code']);
  const okShort = await rateLimit(c.env.DB, '', `mfa:${ch.user_id}`, 10, 15 * 60 * 1000);
  const okDay = await rateLimit(c.env.DB, '', `mfa-day:${ch.user_id}`, 30, 24 * 3600 * 1000);
  if (!okShort || !okDay) {
    return c.html(<TwoFactorPage csrf={c.get('csrf')} error="Too many attempts. Try again in 15 minutes." />, 429);
  }
  const ok = await checkSecondFactor(c, ch.workspace_id, ch.user_id, code);
  if (!ok) {
    await scoped(c.env.DB, ch.workspace_id).run('UPDATE login_challenges SET attempts = attempts + 1 WHERE workspace_id = ?1 AND id = ?2', ch.id);
    // Someone has the password but not the second factor: tell the owner once per exhausted challenge.
    if (ch.attempts + 1 >= MAX_ATTEMPTS) await alertFailedSecondFactor(c, ch.workspace_id, ch.user_id);
    return c.html(<TwoFactorPage csrf={c.get('csrf')} error="That code didn't work." />, 401);
  }
  await endChallenge(c, ch);
  await destroySession(c);
  await createSession(c, ch.workspace_id, ch.user_id);
  return c.redirect(ok === 'recovery' ? '/account?recovery=1' : '/tickets', 303);
});

auth.post('/logout', async (c) => {
  await destroySession(c);
  return c.redirect('/login', 303);
});

// --- Invites -------------------------------------------------------------

export interface InviteRow {
  id: string;
  workspace_id: string;
  email: string;
  role: 'admin' | 'agent' | 'collaborator';
  expires_at: number;
  accepted_at: number | null;
}

export async function findInvite(db: D1Database, token: string): Promise<InviteRow | null> {
  // Unscoped lookup by unguessable token hash; everything after is scoped.
  const inv = await db
    .prepare('SELECT id, workspace_id, email, role, expires_at, accepted_at FROM invites WHERE token_hash = ?1')
    .bind(await sha256Hex(token))
    .first<InviteRow>();
  if (!inv || inv.accepted_at || inv.expires_at < now()) return null;
  return inv;
}

/**
 * An invite that can't be used (unknown, expired, already accepted, or
 * revoked). A real page with a next step: invites are opened from an email or
 * chat message, often days later, by someone who has never seen the app.
 */
export function inviteGone(c: AppContext) {
  return c.html(
    <Layout title="Invite not valid" csrf={c.get('csrf')}>
      <section class="card narrow error-page">
        <h1>This invite link is invalid or has expired</h1>
        <p class="muted">Invites work once and for 7 days. Ask the person who invited you to send a new one.</p>
        <p>
          <a class="button secondary" href="/login">
            I already have an account
          </a>
        </p>
      </section>
    </Layout>,
    404,
  );
}

export function InvitePage({ csrf, invite, token, error, providers }: { csrf: string; invite: InviteRow; token: string; error?: string; providers: SsoProvider[] }) {
  return (
    <Layout title="Join workspace" csrf={csrf}>
      <section class="card narrow">
        <h1>Join the team</h1>
        <p class="muted">
          You were invited as <strong>{invite.role}</strong> ({invite.email}).
        </p>
        <Flash error={error} />
        <SsoInviteButtons providers={providers} token={token} csrf={csrf} />
        <form method="post" action={`/invite/${token}`} class="stack">
          <Csrf token={csrf} />
          <label>
            Your name <input name="name" autocomplete="name" required />
          </label>
          <label>
            Password <input name="password" type="password" autocomplete="new-password" minlength={MIN_PASSWORD} required />
          </label>
          <button type="submit">Create account</button>
        </form>
      </section>
    </Layout>
  );
}

auth.get('/invite/:token', async (c) => {
  const token = c.req.param('token');
  const invite = await findInvite(c.env.DB, token);
  if (!invite) return inviteGone(c);
  return c.html(<InvitePage csrf={c.get('csrf')} invite={invite} token={token} providers={ssoProviders(c.env)} />);
});

auth.post('/invite/:token', async (c) => {
  const token = c.req.param('token');
  const invite = await findInvite(c.env.DB, token);
  if (!invite) return inviteGone(c);
  const b = await c.req.parseBody();
  const name = str(b['name']);
  const password = typeof b['password'] === 'string' ? b['password'] : '';
  if (!name || password.length < MIN_PASSWORD) {
    return c.html(
      <InvitePage csrf={c.get('csrf')} invite={invite} token={token} error={`Name is required and the password needs ${MIN_PASSWORD}+ characters.`} providers={ssoProviders(c.env)} />,
      400,
    );
  }
  const ws = scoped(c.env.DB, invite.workspace_id);
  const existing = await ws.first('SELECT id FROM users WHERE workspace_id = ?1 AND email = ?2', invite.email);
  if (existing) return c.text('An account with this email already exists in the workspace.', 409);
  const userId = newId();
  const t = now();
  const hash = await hashPassword(password);
  // Claim the invite first (as the SSO path does), so a double submit or a
  // second tab can't race the same invite into an error page or a second try.
  const claim = await ws.run('UPDATE invites SET accepted_at = ?2 WHERE workspace_id = ?1 AND id = ?3 AND accepted_at IS NULL', t, invite.id);
  if (!claim.meta.changes) return inviteGone(c);
  await ws.batch([
    ws.prepare('INSERT INTO users (workspace_id, id, email, name, password_hash, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)', userId, invite.email, name, hash, t),
    ws.prepare('INSERT INTO memberships (workspace_id, user_id, role, created_at) VALUES (?1, ?2, ?3, ?4)', userId, invite.role, t),
  ]);
  // Rotate: a session this browser already held (another account) ends here
  // instead of living on in the database without a cookie.
  await destroySession(c);
  await createSession(c, invite.workspace_id, userId);
  return c.redirect('/tickets', 303);
});
