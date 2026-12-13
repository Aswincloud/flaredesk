import type { Child } from 'hono/jsx';
import { Csrf } from './layout';
import { SettingsLayout, type PageBase } from './settings';

export interface OnboardingState {
  origin: string;
  inbound: string;
  members: number;
  invites: number;
  emailConfigured: boolean;
  samples: number;
  tickets: number;
  apiKeys: number;
  twoFactor?: boolean;
  locale?: string;
}

function Step({ done, title, children, optional }: { done: boolean; title: string; children: Child; optional?: boolean }) {
  return (
    <li class={`step ${done ? 'done' : ''}`}>
      <span class="step-mark" aria-hidden="true">
        {done ? '✓' : ''}
      </span>
      <div>
        <h2>
          {title}
          {done ? <span class="sr-only"> (done)</span> : null}
          {optional ? <span class="muted small"> · optional</span> : null}
        </h2>
        {children}
      </div>
    </li>
  );
}

export function OnboardingPage(p: PageBase & { s: OnboardingState }) {
  const { s } = p;
  const w = p.auth.workspace;
  const steps = [true, s.members > 1 || s.invites > 0, s.emailConfigured, s.tickets > 0];
  const doneCount = steps.filter(Boolean).length;
  return (
    <SettingsLayout {...p} section="start" title="Getting started">
      <section class="card">
        <p>
          <strong>
            {doneCount} of {steps.length} steps done.
          </strong>{' '}
          <span class="muted">Work through these once; you can come back any time from Settings.</span>
        </p>
        <progress max={steps.length} value={doneCount} class="progress" aria-label="Setup progress"></progress>
        <ol class="steps plain">
          <Step done title="Create your workspace">
            <p class="muted">
              <strong>{w.name}</strong> is ready. Rename it or change the slug under <a href="/settings">General</a>.
            </p>
          </Step>
          <Step done={s.members > 1 || s.invites > 0} title="Invite your team">
            <p class="muted">
              Agents work tickets; admins can also change settings. Invites are links you share yourself, valid for 7 days.
            </p>
            <a class="button secondary" href="/settings/team">
              Invite teammates
            </a>
          </Step>
          <Step done={s.emailConfigured} title="Connect your support email">
            <p class="muted">
              Route your support address to this Worker with Cloudflare Email Routing (see <code>docs/self-hosting.md</code>). Mail sent to{' '}
              <code>{s.inbound}</code> becomes a ticket; replies thread back automatically.
            </p>
            <a class="button secondary" href="/settings/email">
              Email settings
            </a>
          </Step>
          <Step done={s.tickets > 0} title="Get your first ticket">
            <p class="muted">
              Share the public web form, or try flaredesk with a few sample tickets first. Sample tickets are tagged <code>sample</code> and never email
              anyone.
            </p>
            <p>
              Web form: <a href={`/w/${w.slug}/new`}>{`${s.origin}/w/${w.slug}/new`}</a>
            </p>
            {s.samples > 0 ? (
              <form method="post" action="/settings/start/sample" class="inline" data-confirm="Delete all sample tickets?">
                <Csrf token={p.csrf} />
                <input type="hidden" name="action" value="remove" />
                <button type="submit" class="danger">
                  Remove sample data
                </button>
              </form>
            ) : (
              <form method="post" action="/settings/start/sample" class="inline">
                <Csrf token={p.csrf} />
                <input type="hidden" name="action" value="add" />
                <button type="submit" class="secondary">
                  Add sample tickets
                </button>
              </form>
            )}
          </Step>
          <Step done={false} title="Review SLA targets" optional>
            <p class="muted">Defaults: urgent 1h / 4h, high 4h / 24h, normal 8h / 3 days, low 24h / 7 days (first response / resolution).</p>
            <a class="button secondary" href="/settings/sla">
              SLA policies
            </a>
          </Step>
          <Step done={!!s.twoFactor} title="Protect your account" optional>
            <p class="muted">Turn on two-factor authentication for your own login; ask admins on your team to do the same.</p>
            <a class="button secondary" href="/account#two-factor">
              Set up two-factor
            </a>
          </Step>
          <Step done={(s.locale ?? 'en') !== 'en'} title="Speak your customers' language" optional>
            <p class="muted">The web form, portal, help center and customer emails come in English, German, French, Spanish or Italian.</p>
            <a class="button secondary" href="/settings">
              Choose language
            </a>
          </Step>
          <Step done={s.apiKeys > 0} title="Connect other tools" optional>
            <p class="muted">
              Create tickets from your app with the REST API, get notified with signed webhooks, or hand conversations over from Chatwoot.
            </p>
            <a class="button secondary" href="/settings/api-keys">
              API keys
            </a>{' '}
            <a class="button secondary" href="/settings/webhooks">
              Webhooks
            </a>
          </Step>
        </ol>
      </section>
    </SettingsLayout>
  );
}
