import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { ErrorPage } from './views/errors';
import { secureHeaders } from 'hono/secure-headers';
import type { Env } from './env';
import type { HonoEnv } from './lib/context';
import { collaboratorGuard, csrf, loadSession } from './lib/session';
import { countWorkspaces } from './lib/workspace';
import { auth } from './routes/auth';
import { account } from './routes/account';
import { sso } from './routes/sso';
import { csat } from './routes/csat';
import { reports } from './routes/reports';
import { kb } from './routes/kb';
import { contacts } from './routes/contacts';
import { notifications } from './routes/notifications';
import { home } from './routes/home';
import { tickets } from './routes/tickets';
import { backgroundDeps, emailHandler } from './channels/email';
import { runCron } from './lib/cron';
import { publicRoutes } from './routes/public';
import { api } from './routes/api';
import { settings } from './routes/settings';
import { chatwoot } from './channels/chatwoot';

export { WorkspaceHub } from './lib/hub';

const app = new Hono<HonoEnv>();

// File responses (downloads, previews) carry their own sandboxing CSP. This
// runs outside secureHeaders, so it gets the last word after the app-wide
// policy has been applied.
// Not exported: workerd refuses to start a Worker whose entry module exports
// anything that isn't a handler or a Durable Object class.
const FILE_CSP = "default-src 'none'; sandbox";
app.use('*', async (c, next) => {
  await next();
  if (c.res.headers.get('X-FD-File') === '1') {
    c.res.headers.set('Content-Security-Policy', FILE_CSP);
    c.res.headers.delete('X-FD-File');
  }
  // Signed-in pages and portal pages hold customer data: keep them out of
  // shared caches and the browser's back/forward and disk cache, so they
  // can't be recovered on a shared computer after logout.
  // Portal pages (magic links and the "email me a link" page) are reachable
  // without signing in, and a link pasted somewhere public must not end up in
  // a search index or a shared cache.
  const portalPage = c.req.path.startsWith('/p/') || /^\/w\/[^/]+\/portal(\/|$)/.test(c.req.path);
  if (c.res.status !== 101 && !c.res.headers.has('Cache-Control') && (c.get('auth') || portalPage)) {
    c.res.headers.set('Cache-Control', 'private, no-store');
  }
  // Other pages opened by a secret link from an email (survey, invite,
  // password reset) show who it was sent to: same treatment as the portal.
  const tokenPage = portalPage || /^\/(?:csat|invite|reset)\//.test(c.req.path);
  if (tokenPage && !portalPage && c.res.status !== 101 && !c.res.headers.has('Cache-Control')) c.res.headers.set('Cache-Control', 'private, no-store');
  if (tokenPage) c.res.headers.set('X-Robots-Tag', 'noindex, nofollow');
  if (c.res.headers.get('X-FD-Embed') === '1') {
    c.res.headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
    c.res.headers.delete('X-FD-Embed');
  }
});

app.use(
  '*',
  secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      frameAncestors: ["'none'"],
      formAction: ["'self'"],
      baseUri: ["'self'"],
      objectSrc: ["'none'"],
    },
    xFrameOptions: 'DENY',
    // The app needs none of these browser features.
    permissionsPolicy: { camera: [], microphone: [], geolocation: [], payment: [], usb: [] },
  }),
);
app.use('*', loadSession);
app.use('*', collaboratorGuard);
app.use('*', csrf);

app.get('/', async (c) => {
  if (c.get('auth')) return c.redirect('/tickets', 303);
  if ((await countWorkspaces(c.env.DB)) === 0) return c.redirect('/setup', 303);
  return c.redirect('/login', 303);
});

app.route('/', auth);
app.route('/', account);
app.route('/', sso);

app.route('/', tickets);
app.route('/', settings);
app.route('/', reports);
app.route('/', kb);
app.route('/', contacts);
app.route('/', notifications);
app.route('/', home);
app.route('/', publicRoutes);
app.route('/', csat);
app.route('/api/v1', api);
app.route('/', chatwoot);

function wantsJson(c: Context<HonoEnv>): boolean {
  const p = new URL(c.req.url).pathname;
  return p.startsWith('/api/') || p.startsWith('/integrations/');
}

app.notFound((c) => {
  if (wantsJson(c)) return c.json({ error: 'not_found' }, 404);
  if (c.req.header('HX-Request')) return c.text('Not found', 404);
  return c.html(
    ErrorPage({ status: 404, title: 'Page not found', message: 'The page you asked for does not exist or was moved.', auth: c.get('auth'), csrf: c.get('csrf') ?? '' }),
    404,
  );
});

app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse();
  console.error('unhandled', err instanceof Error ? (err.stack ?? err.message) : String(err));
  if (wantsJson(c)) return c.json({ error: 'internal_error' }, 500);
  if (c.req.header('HX-Request')) return c.text('Something went wrong. Please try again.', 500);
  return c.html(
    ErrorPage({ status: 500, title: 'Something went wrong', message: 'An unexpected error occurred. It has been logged; please try again.', auth: c.get('auth'), csrf: c.get('csrf') ?? '' }),
    500,
  );
});

export default {
  fetch: app.fetch,
  email: emailHandler,
  async scheduled(_controller, env, ctx) {
    const report = await runCron(backgroundDeps(env, ctx));
    console.log('cron', JSON.stringify(report));
  },
} satisfies ExportedHandler<Env>;

export { app };
