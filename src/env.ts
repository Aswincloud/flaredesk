import type { WorkspaceHub } from './lib/hub';

export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  HUB: DurableObjectNamespace<WorkspaceHub>;
  AI?: Ai;
  EMAIL?: SendEmail;
  EMAIL_DRIVER?: string;
  EMAIL_FROM?: string;
  INBOUND_DOMAIN?: string;
  /** authserv-id of the Authentication-Results header our mail server adds (forward trust). */
  TRUSTED_AUTHSERV_ID?: string;
  // Public base URL used in emails sent outside a request (cron, inbound mail).
  PUBLIC_URL?: string;
  RESEND_API_KEY?: string;
  // Single sign-on, broker mode (takes precedence when both are set).
  AUTH_BROKER_URL?: string;
  AUTH_BROKER_SITE?: string;
  RELAY_SECRET?: string;
  // Single sign-on, direct mode: the install's own OAuth apps.
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  MICROSOFT_CLIENT_ID?: string;
  MICROSOFT_CLIENT_SECRET?: string;
  MICROSOFT_TENANT_ID?: string;
  /** Optional key (32+ chars) for SSO flow cookies; derived from the mode's secrets when unset. */
  SSO_STATE_SECRET?: string;
  // Only present inside the vitest pool.
  TEST_MIGRATIONS: import('cloudflare:test').D1Migration[];
}

type AppEnv = Env;

declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {}
    interface GlobalProps {
      mainModule: typeof import('./index');
      durableNamespaces: 'WorkspaceHub';
    }
  }
}
