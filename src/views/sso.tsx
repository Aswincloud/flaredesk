import { raw } from 'hono/html';
import { PROVIDER_LABEL, type SsoProvider } from '../lib/sso';
import { Csrf, Time } from './layout';

// Provider marks as inline SVG: the CSP allows nothing off-origin, and the
// colours are presentation attributes, not inline styles.
const LOGOS: Record<SsoProvider, string> = {
  google:
    '<path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>' +
    '<path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>' +
    '<path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>' +
    '<path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>',
  microsoft:
    '<rect x="2" y="2" width="21" height="21" fill="#F25022"/><rect x="25" y="2" width="21" height="21" fill="#7FBA00"/>' +
    '<rect x="2" y="25" width="21" height="21" fill="#00A4EF"/><rect x="25" y="25" width="21" height="21" fill="#FFB900"/>',
};

export function ProviderLogo({ provider }: { provider: SsoProvider }) {
  return raw(`<svg class="sso-logo" width="18" height="18" viewBox="0 0 48 48" aria-hidden="true" focusable="false">${LOGOS[provider]}</svg>`);
}

/**
 * "Continue with …" links (a GET starts the round trip, so no form-action
 * trouble with the off-site redirect). The login page uses the defaults; the
 * customer portal passes its own start path and translated labels.
 */
export function SsoLinks({
  providers,
  href = (p) => `/auth/sso/${p}`,
  label = (name) => `Continue with ${name}`,
  divider = 'or with your email',
}: {
  providers: SsoProvider[];
  href?: (p: SsoProvider) => string;
  label?: (providerName: string) => string;
  divider?: string;
}) {
  if (!providers.length) return null;
  return (
    <>
      <div class="sso-buttons">
        {providers.map((p) => (
          <a class="button secondary sso-btn" href={href(p)}>
            <ProviderLogo provider={p} /> {label(PROVIDER_LABEL[p])}
          </a>
        ))}
      </div>
      <p class="sso-divider" role="separator">
        {divider}
      </p>
    </>
  );
}

/** "Accept with …" buttons on an invite: a POST, so another site can't start it behind the invitee's back. */
export function SsoInviteButtons({ providers, token, csrf }: { providers: SsoProvider[]; token: string; csrf: string }) {
  if (!providers.length) return null;
  return (
    <>
      <div class="sso-buttons">
        {providers.map((p) => (
          <form method="post" action={`/invite/${token}/sso/${p}`}>
            <Csrf token={csrf} />
            <button type="submit" class="secondary sso-btn">
              <ProviderLogo provider={p} /> Accept with {PROVIDER_LABEL[p]}
            </button>
          </form>
        ))}
      </div>
      <p class="sso-divider" role="separator">
        or choose a password
      </p>
    </>
  );
}

export interface LinkedIdentity {
  id: string;
  provider: SsoProvider;
  email: string;
  created_at: number;
  last_used_at: number | null;
}

export function SsoCard({
  csrf,
  providers,
  identities,
  hasPassword,
  fresh,
}: {
  csrf: string;
  providers: SsoProvider[];
  identities: LinkedIdentity[];
  hasPassword: boolean;
  /** Signed in within the last 15 minutes: linking needs no password (see FRESH_SESSION_MS). */
  fresh: boolean;
}) {
  // Nothing to show on an install without SSO, unless links survive from when it was on.
  if (!providers.length && !identities.length) return null;
  const lastMethod = !hasPassword && identities.length === 1;
  // One account per provider: a provider that is already linked has no Link
  // button (the server refuses it too). Unlink first to switch accounts.
  const linkable = providers.filter((p) => !identities.some((i) => i.provider === p));
  return (
    <section class="card narrow" id="sso">
      <h2>Sign in with Google or Microsoft</h2>
      {identities.length ? (
        <ul class="sso-list">
          {identities.map((i) => (
            <li>
              <ProviderLogo provider={i.provider} />
              <span class="sso-ident">
                <strong>{PROVIDER_LABEL[i.provider]}</strong> {i.email}
                <span class="muted small">
                  Linked <Time ms={i.created_at} /> · {i.last_used_at ? <>last used <Time ms={i.last_used_at} rel /></> : 'never used'}
                </span>
              </span>
              <form method="post" action={`/account/sso/${i.id}/unlink`} data-confirm={`Stop signing in with this ${PROVIDER_LABEL[i.provider]} account?`}>
                <Csrf token={csrf} />
                <button type="submit" class="danger small-btn" disabled={lastMethod} title={lastMethod ? 'Set a password first: this is your only way to sign in.' : undefined}>
                  Unlink
                </button>
              </form>
            </li>
          ))}
        </ul>
      ) : (
        <p class="muted small">No accounts linked. Link one to sign in without your password.</p>
      )}
      {lastMethod ? (
        <p class="help">
          You have no password yet, so this is your only way to sign in. To unlink it, first set a password with <a href="/forgot">Forgot your password?</a>
        </p>
      ) : null}
      {linkable.length ? (
        <form method="post" action="/account/sso/link" class="stack">
          <Csrf token={csrf} />
          {fresh ? (
            <p class="help">You signed in recently, so no password is needed. A linked account can sign in as you; two-factor still applies.</p>
          ) : hasPassword ? (
            <label>
              Current password <input name="password" type="password" autocomplete="current-password" required />
              <span class="help">A linked account can sign in as you, so confirm it's you first, or sign out and sign in again. Two-factor still applies.</span>
            </label>
          ) : (
            <p class="help">For your security, sign out and sign in again, then link within 15 minutes. Two-factor still applies.</p>
          )}
          <div class="row-tight">
            {linkable.map((p) => (
              <button type="submit" name="provider" value={p} class="secondary">
                <ProviderLogo provider={p} /> Link {PROVIDER_LABEL[p]}
              </button>
            ))}
          </div>
        </form>
      ) : null}
    </section>
  );
}

/**
 * Shown after a form starts SSO (invite, link). See beginSso(): the page
 * forwards with a Refresh header; the link is for anything that ignores it.
 */
export function SsoContinue({ provider, location }: { provider: SsoProvider; location: string }) {
  return (
    <section class="card narrow">
      <h1>Continuing to {PROVIDER_LABEL[provider]}…</h1>
      <p class="muted">You'll be taken to {PROVIDER_LABEL[provider]} to sign in.</p>
      <p>
        <a class="button sso-btn" href={location} data-sso-location={location}>
          <ProviderLogo provider={provider} /> Continue to {PROVIDER_LABEL[provider]}
        </a>
      </p>
    </section>
  );
}

export function WorkspacePicker({ csrf, provider, email, choices }: { csrf: string; provider: SsoProvider; email: string; choices: { id: string; name: string }[] }) {
  return (
    <section class="card narrow">
      <h1>Choose a workspace</h1>
      <p class="muted">
        {email} ({PROVIDER_LABEL[provider]}) belongs to several workspaces.
      </p>
      <form method="post" action="/auth/sso/pick" class="stack sso-buttons">
        <input type="hidden" name="_csrf" value={csrf} />
        {choices.map((w) => (
          <button type="submit" name="workspace" value={w.id} class="secondary sso-btn">
            {w.name}
          </button>
        ))}
      </form>
      <p class="small">
        <a href="/login">Start over</a>
      </p>
    </section>
  );
}
