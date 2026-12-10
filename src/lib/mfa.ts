import { publicOrigin, type AppContext, type WorkspaceRow } from './context';
import { sendMail } from './mailer';
import { fromAddress } from './tickets';
import { randomToken, sha256Hex } from './crypto';
import { now, scoped } from './db';
import { newRecoveryCodes, verifyTotp } from './totp';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { cookieOpts } from './session';

// Second step of login for agents with two-factor on. The password step
// leaves a short-lived, single-purpose challenge (cookie + hashed row); only
// a valid TOTP or recovery code turns it into a session.

export const MFA_COOKIE = 'fd_mfa';
const CHALLENGE_TTL = 5 * 60 * 1000;
export const MAX_ATTEMPTS = 5;

export async function startChallenge(c: AppContext, workspaceId: string, userId: string): Promise<void> {
  const token = randomToken();
  await scoped(c.env.DB, workspaceId).run(
    'INSERT INTO login_challenges (workspace_id, id, user_id, expires_at) VALUES (?1, ?2, ?3, ?4)',
    await sha256Hex(token),
    userId,
    now() + CHALLENGE_TTL,
  );
  setCookie(c, MFA_COOKIE, token, cookieOpts(CHALLENGE_TTL / 1000));
}

export interface Challenge {
  id: string;
  workspace_id: string;
  user_id: string;
  attempts: number;
}

export async function currentChallenge(c: AppContext): Promise<Challenge | null> {
  const token = getCookie(c, MFA_COOKIE);
  if (!token || token.length > 100) return null;
  // Unscoped by necessity: the token is what identifies the workspace.
  const row = await c.env.DB.prepare('SELECT id, workspace_id, user_id, attempts, expires_at FROM login_challenges WHERE id = ?1')
    .bind(await sha256Hex(token))
    .first<Challenge & { expires_at: number }>();
  return row && row.expires_at > now() && row.attempts < MAX_ATTEMPTS ? row : null;
}

export async function endChallenge(c: AppContext, ch: Challenge): Promise<void> {
  await scoped(c.env.DB, ch.workspace_id).run('DELETE FROM login_challenges WHERE workspace_id = ?1 AND id = ?2', ch.id);
  deleteCookie(c, MFA_COOKIE, { path: '/', secure: true });
}

export async function alertFailedSecondFactor(c: AppContext, workspaceId: string, userId: string): Promise<void> {
  const ws = scoped(c.env.DB, workspaceId);
  const [u, w] = await Promise.all([
    ws.first<{ email: string }>('SELECT email FROM users WHERE workspace_id = ?1 AND id = ?2', userId),
    ws.first<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id = ?1'),
  ]);
  if (!u || !w) return;
  await sendMail(c.env, ws, {
    to: u.email,
    from: fromAddress(c.env, w),
    subject: `Failed sign-in to ${w.name}`,
    text:
      `Someone signed in to ${w.name} with your password but entered wrong two-factor codes ${MAX_ATTEMPTS} times.\n\n` +
      `If this wasn't you, change your password now: ${publicOrigin(c.env, c.req.url)}/account\n`,
    headers: { 'Auto-Submitted': 'auto-generated' },
  });
}

const normCode = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export async function hashRecoveryCodes(codes: string[]): Promise<string> {
  return JSON.stringify(await Promise.all(codes.map((c) => sha256Hex(normCode(c)))));
}

export async function freshRecoveryCodes(): Promise<{ codes: string[]; stored: string }> {
  const codes = newRecoveryCodes();
  return { codes, stored: await hashRecoveryCodes(codes) };
}

/**
 * Checks a TOTP code (refusing reuse of the same time step) or a one-time
 * recovery code, and records whichever was used. Returns how it matched.
 */
export async function checkSecondFactor(c: AppContext, workspaceId: string, userId: string, code: string): Promise<'totp' | 'recovery' | null> {
  const ws = scoped(c.env.DB, workspaceId);
  const u = await ws.first<{ totp_secret: string | null; totp_last_step: number | null; recovery_codes: string | null }>(
    'SELECT totp_secret, totp_last_step, recovery_codes FROM users WHERE workspace_id = ?1 AND id = ?2',
    userId,
  );
  if (!u?.totp_secret) return null;
  const step = await verifyTotp(u.totp_secret, code, now(), u.totp_last_step);
  if (step !== null) {
    // Guarded update: a concurrent use of the same code loses.
    const r = await ws.run(
      'UPDATE users SET totp_last_step = ?2 WHERE workspace_id = ?1 AND id = ?3 AND (totp_last_step IS NULL OR totp_last_step < ?2)',
      step,
      userId,
    );
    return r.meta.changes ? 'totp' : null;
  }
  const hashes = JSON.parse(u.recovery_codes ?? '[]') as string[];
  const h = await sha256Hex(normCode(code));
  if (normCode(code).length >= 8 && hashes.includes(h)) {
    const r = await ws.run(
      'UPDATE users SET recovery_codes = ?2 WHERE workspace_id = ?1 AND id = ?3 AND recovery_codes = ?4',
      JSON.stringify(hashes.filter((x) => x !== h)),
      userId,
      u.recovery_codes,
    );
    return r.meta.changes ? 'recovery' : null;
  }
  return null;
}
