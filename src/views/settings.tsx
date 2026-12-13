import type { Child } from 'hono/jsx';
import type { AuthInfo, Member } from '../lib/context';
import { PRIORITIES, STATUSES } from '../lib/tickets';
import { DEFAULT_MACRO_BODY, MAX_MACRO_BODY, PLACEHOLDERS, type MacroRow } from '../lib/macros';
import type { McpKeyRow } from '../lib/apikeys';
import { WEBHOOK_EVENTS } from '../lib/webhooks';
import type { GroupRow, GroupWithMembers } from '../lib/groups';
import { MAX_IMPORT_TICKETS, type ImportResult } from '../lib/transfer';
import type { BackupInfo } from '../lib/backup';
import { LOCALES } from '../lib/i18n';
import { fieldOptions, type FieldRow } from '../lib/fields';
import type { BlockRow } from '../lib/blocklist';
import { CHAT_EVENTS } from '../lib/chat';
import { widgetSnippet } from '../lib/widget';
import { DEFAULT_ACCENT } from '../lib/brand';
import { minutesToHhmm, WEEKDAYS, type Schedule } from '../lib/hours';
import { ACTION_TYPES, CONDITION_FIELDS, MAX_IDLE_HOURS, MAX_ROWS, type Action, type Condition, type ConditionField, type ParsedRule } from '../lib/rules';
import { Csrf, Flash, Layout, Time } from './layout';

export type Section = 'start' | 'general' | 'team' | 'sla' | 'api' | 'mcp' | 'webhooks' | 'email' | 'outbox' | 'audit' | 'macros' | 'groups' | 'rules' | 'data' | 'fields' | 'blocked' | 'tags';

const SECTIONS: [string, [Section, string, string][]][] = [
  [
    'Workspace',
    [
      ['start', 'Getting started', '/settings/start'],
      ['general', 'General', '/settings'],
      ['team', 'Team', '/settings/team'],
      ['groups', 'Groups', '/settings/groups'],
    ],
  ],
  [
    'Workflow',
    [
      ['sla', 'SLA', '/settings/sla'],
      ['macros', 'Macros', '/settings/macros'],
      ['rules', 'Rules', '/settings/rules'],
      ['fields', 'Ticket fields', '/settings/fields'],
      ['tags', 'Tags', '/settings/tags'],
    ],
  ],
  [
    'Channels',
    [
      ['email', 'Email & channels', '/settings/email'],
      ['api', 'API keys', '/settings/api-keys'],
      ['mcp', 'MCP', '/settings/mcp'],
      ['webhooks', 'Webhooks', '/settings/webhooks'],
    ],
  ],
  [
    'Admin',
    [
      ['outbox', 'Outbox', '/settings/outbox'],
      ['blocked', 'Blocked senders', '/settings/blocked'],
      ['audit', 'Audit log', '/settings/audit'],
      ['data', 'Import & export', '/settings/data'],
    ],
  ],
];

export interface PageBase {
  auth: AuthInfo;
  csrf: string;
  error?: string | undefined;
  notice?: string | undefined;
}

export function SettingsLayout({ auth, csrf, section, title, children, error, notice }: PageBase & { section: Section; title: string; children: Child }) {
  return (
    <Layout title={`Settings · ${title}`} csrf={csrf} auth={auth} nav="settings">
      <div class="page-head">
        <h1>Settings</h1>
      </div>
      {/* Sections down the side on desktop, one scrolling row on small screens. */}
      <div class="settings-shell">
        <nav class="settings-nav" aria-label="Settings sections">
          {SECTIONS.map(([group, items]) => (
            <div class="settings-group">
              <span class="settings-group-label">{group}</span>
              {items.map(([key, label, href]) => (
                <a href={href} class={key === section ? 'active' : ''} aria-current={key === section ? 'page' : undefined}>
                  {label}
                </a>
              ))}
            </div>
          ))}
        </nav>
        <div class="settings-body">
          <Flash error={error} notice={notice} />
          {children}
        </div>
      </div>
    </Layout>
  );
}

export function GeneralPage(p: PageBase & { origin: string }) {
  const w = p.auth.workspace;
  return (
    <SettingsLayout {...p} section="general" title="General">
      <section class="card">
        <h2>Workspace</h2>
        <form method="post" action="/settings" class="stack">
          <Csrf token={p.csrf} />
          <div class="row">
            <label>
              Name <input name="name" required maxlength={100} value={w.name} />
            </label>
            <label>
              Slug <input name="slug" required pattern="[a-z0-9-]+" maxlength={40} value={w.slug} />
              <span class="muted small">Used in the web form and inbound address. Changing it breaks old links.</span>
            </label>
          </div>
          <label class="check">
            <input type="checkbox" name="auto_ack" value="1" checked={!!w.auto_ack} /> Send an acknowledgement email when a request arrives
          </label>
          <label class="check">
            <input type="checkbox" name="assign_on_reply" value="1" checked={!!w.assign_on_reply} /> Assign an unassigned ticket to the agent who replies to it
          </label>
          <label class="check">
            <input type="checkbox" name="csat_enabled" value="1" checked={!!w.csat_enabled} /> Ask requesters to rate the help they got (CSAT) when a ticket is solved
          </label>
          <label>
            Send the survey after (hours, 0 = right away)
            <input name="csat_delay_hours" type="number" min={0} max={168} value={String(w.csat_delay_hours ?? 0)} />
            <span class="help">A delay lets the fix settle first; reopened tickets skip the survey.</span>
          </label>
          <label class="check">
            <input type="checkbox" name="ai_triage" value="1" checked={!!w.ai_triage} /> AI triage: suggest priority, tags and a summary as an internal note
            (needs the Workers AI binding)
          </label>
          <label>
            Acknowledgement email text <span class="muted small">(optional)</span>
            <textarea name="ack_template" rows={5} maxlength={4000} placeholder={'Hi {{requester.first_name}},\n\nThanks for writing to {{workspace.name}}. Your request number is #{{ticket.number}}; we usually reply within a working day.'}>
              {w.ack_template ?? ''}
            </textarea>
            <span class="help">
              Leave empty for the default text in the customer language. Placeholders: {'{{requester.first_name}}'}, {'{{requester.name}}'}, {'{{ticket.number}}'},{' '}
              {'{{ticket.subject}}'}, {'{{workspace.name}}'}. A link to the portal is always added.
            </span>
          </label>
          <label>
            Out-of-hours acknowledgement <span class="muted small">(optional, needs business hours under SLA)</span>
            <textarea name="ack_closed_template" rows={4} maxlength={4000} placeholder={"Hi {{requester.first_name}},\n\nWe're closed right now and will reply when we open again ({{business.opens}}). Your request number is #{{ticket.number}}."}>
              {w.ack_closed_template ?? ''}
            </textarea>
            <span class="help">Sent instead of the text above when a request arrives outside business hours. Extra placeholder: {'{{business.opens}}'} (e.g. “Monday 09:00”).</span>
          </label>
          <label>
            Language for customer pages (web form, portal)
            <select name="locale">
              {Object.entries(LOCALES).map(([code, l]) => (
                <option value={code} selected={w.locale === code}>
                  {l.label}
                </option>
              ))}
            </select>
            <span class="help">More languages can be added in src/lib/i18n.ts; contributions welcome.</span>
          </label>
          <label>
            Close solved tickets automatically after (days, 0 = never)
            <input name="auto_close_days" type="number" min={0} max={365} value={String(w.auto_close_days)} />
          </label>
          <label>
            Delete closed tickets permanently after (days, 0 = keep forever)
            <input name="retention_days" type="number" min={0} max={3650} value={String(w.retention_days ?? 0)} />
            <span class="help">For data-protection policies. Deletion includes messages and attachments and cannot be undone; backups keep 7 days.</span>
          </label>
          <div>
            <button type="submit">Save</button>
          </div>
        </form>
      </section>
      <section class="card">
        <h2>Public links</h2>
        <p>
          Web form: <a href={`/w/${w.slug}/new`}>{`${p.origin}/w/${w.slug}/new`}</a>
          <br />
          Customer portal sign-in: <a href={`/w/${w.slug}/portal`}>{`${p.origin}/w/${w.slug}/portal`}</a>
        </p>
      </section>
      <section class="card">
        <h2>Branding</h2>
        <p class="help">Your colour and logo on the web form, portal, help center, surveys and help button.</p>
        <form method="post" action="/settings/brand" enctype="multipart/form-data" class="stack">
          <Csrf token={p.csrf} />
          <div class="row">
            <label>
              Accent colour <input name="brand_color" type="color" value={w.brand_color ?? DEFAULT_ACCENT} />
            </label>
            <label class="check">
              <input type="checkbox" name="reset_color" value="1" /> Reset to the default colour
            </label>
          </div>
          <label>
            Logo (PNG, JPEG or WebP, up to 256 KB) <input name="logo" type="file" accept="image/png,image/jpeg,image/webp" />
          </label>
          {w.brand_logo_key ? (
            <div class="row-tight">
              <img src={`/w/${w.slug}/logo?v=${w.brand_version ?? 0}`} alt="Current logo" height={40} />
              <label class="check">
                <input type="checkbox" name="remove_logo" value="1" /> Remove logo
              </label>
            </div>
          ) : null}
          <div>
            <button type="submit">Save branding</button>
          </div>
        </form>
      </section>
    </SettingsLayout>
  );
}

export interface InviteRow {
  id: string;
  email: string;
  role: string;
  expires_at: number;
}

export function TeamPage(p: PageBase & { members: Member[]; invites: InviteRow[]; inviteLink?: string }) {
  const me = p.auth.user.id;
  return (
    <SettingsLayout {...p} section="team" title="Team">
      {p.inviteLink ? (
        <section class="card">
          <h2>Invite link created</h2>
          <p>Send this link to your teammate. It works once and expires in 7 days.</p>
          <code class="secret">{p.inviteLink}</code>
        </section>
      ) : null}
      <section class="card">
        <h2>Members</h2>
        <table class="list">
          <thead>
            <tr>
              <th>Name</th>
              <th class="hide-sm">Email</th>
              <th>Role</th>
              <th>
                  <span class="sr-only">Actions</span>
                </th>
            </tr>
          </thead>
          <tbody>
            {p.members.map((m) => (
              <tr>
                <td>
                  {m.name} {m.away ? <span class="badge">away</span> : null}
                </td>
                <td class="hide-sm">{m.email}</td>
                <td>
                  {m.role === 'owner' || m.id === me ? (
                    m.role
                  ) : (
                    <form method="post" action={`/settings/team/${m.id}/role`} class="inline">
                      <Csrf token={p.csrf} />
                      <label>
                        <span class="sr-only">Role for {m.name}</span>
                        <select name="role" hx-post={`/settings/team/${m.id}/role`} hx-trigger="change" hx-swap="none">
                          <option value="agent" selected={m.role === 'agent'}>
                            agent
                          </option>
                          <option value="admin" selected={m.role === 'admin'}>
                            admin
                          </option>
                          <option value="collaborator" selected={m.role === 'collaborator'}>
                            collaborator
                          </option>
                        </select>
                      </label>
                      <noscript>
                        <button type="submit">Save</button>
                      </noscript>
                    </form>
                  )}
                </td>
                <td>
                  {m.role !== 'owner' && m.id !== me ? (
                    <form method="post" action={`/settings/team/${m.id}/remove`} class="inline" data-confirm={`Remove ${m.name}? Their tickets become unassigned.`}>
                      <Csrf token={p.csrf} />
                      <button class="danger" type="submit">
                        Remove
                      </button>
                    </form>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section class="card">
        <h2>Invite a teammate</h2>
        <p class="help">Agents work tickets; admins also manage settings. Collaborators (e.g. engineers) can read tickets and add internal notes, but never reply to customers, change tickets or get assigned.</p>
        <form method="post" action="/settings/team/invite" class="row">
          <Csrf token={p.csrf} />
          <label>
            Email <input name="email" type="email" required />
          </label>
          <label>
            Role
            <select name="role">
              <option value="agent">agent</option>
              <option value="admin">admin</option>
              <option value="collaborator">collaborator</option>
            </select>
          </label>
          <div class="stack">
            <span>&nbsp;</span>
            <button type="submit">Create invite link</button>
          </div>
        </form>
        {p.invites.length ? (
          <>
            <h3>Pending invites</h3>
            <ul class="plain">
              {p.invites.map((i) => (
                <li>
                  {i.email} ({i.role}) · expires <Time ms={i.expires_at} />{' '}
                  <form method="post" action={`/settings/team/invites/${i.id}/revoke`} class="inline" data-confirm={`Revoke the invite for ${i.email}? The link stops working.`}>
                    <Csrf token={p.csrf} />
                    <button class="link" type="submit">
                      Revoke
                    </button>
                  </form>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </section>
    </SettingsLayout>
  );
}

export function SlaPage(p: PageBase & { policies: Record<string, { fr: number; res: number }>; schedule?: Schedule | null }) {
  return (
    <SettingsLayout {...p} section="sla" title="SLA">
      <section class="card">
        <h2>Targets per priority</h2>
        <p class="muted">
          Minutes from ticket creation (business minutes when business hours are on). 0 disables a target. Changes apply to new tickets and to tickets whose priority changes.
        </p>
        <form method="post" action="/settings/sla" class="stack">
          <Csrf token={p.csrf} />
          <table class="list">
            <thead>
              <tr>
                <th>Priority</th>
                <th>First response (min)</th>
                <th>Resolution (min)</th>
              </tr>
            </thead>
            <tbody>
              {PRIORITIES.map((pr) => (
                <tr>
                  <td>{pr}</td>
                  <td>
                    <label>
                      <span class="sr-only">First response minutes for {pr}</span>
                      <input type="number" name={`fr_${pr}`} min={0} max={525600} value={String(p.policies[pr]?.fr ?? 0)} />
                    </label>
                  </td>
                  <td>
                    <label>
                      <span class="sr-only">Resolution minutes for {pr}</span>
                      <input type="number" name={`res_${pr}`} min={0} max={525600} value={String(p.policies[pr]?.res ?? 0)} />
                    </label>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div>
            <button type="submit">Save targets</button>
          </div>
        </form>
      </section>
      <BusinessHoursCard csrf={p.csrf} schedule={p.schedule ?? null} />
    </SettingsLayout>
  );
}

export function McpSettingsPage(p: PageBase & { enabled: boolean; endpoint: string; keys: McpKeyRow[] }) {
  const t = Date.now();
  const state = (k: McpKeyRow) => (k.revoked_at ? 'revoked' : k.expires_at !== null && k.expires_at <= t ? 'expired' : '');
  return (
    <SettingsLayout {...p} section="mcp" title="MCP">
      <section class="card">
        <h2>Status</h2>
        <p class="muted">
          MCP lets AI tools such as Claude read and work on tickets as a member of this workspace. It is off until you turn it on. Turning it off blocks every key at once; the keys are kept and work again when you turn it back on.
        </p>
        <form method="post" action="/settings/mcp" class="row">
          <Csrf token={p.csrf} />
          <input type="hidden" name="enabled" value={p.enabled ? '0' : '1'} />
          <p>
            MCP is <strong>{p.enabled ? 'enabled' : 'disabled'}</strong>.
          </p>
          <button type="submit" class={p.enabled ? 'danger' : ''}>
            {p.enabled ? 'Disable MCP' : 'Enable MCP'}
          </button>
        </form>
      </section>
      <section class="card">
        <h2>Connect</h2>
        <p>
          Endpoint: <code>{p.endpoint}</code>
        </p>
        <p class="muted">
          Each member creates their own key in <a href="/account#mcp">Account</a>. Then add the server to Claude Code:
        </p>
        <pre>
          <code>{`claude mcp add --transport http flaredesk ${p.endpoint} --header "Authorization: Bearer <your key>"`}</code>
        </pre>
        <ul class="muted">
          <li>Give read keys to people who only want to query tickets; use read and write keys only when the AI should change things.</li>
          <li>Create one member account per AI agent, so its work shows under its own name in the audit log.</li>
        </ul>
      </section>
      <section class="card">
        <h2>Keys</h2>
        {p.keys.length ? (
          <table class="list">
            <thead>
              <tr>
                <th>Owner</th>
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
              {p.keys.map((k) => (
                <tr>
                  <td>{k.user_name}</td>
                  <td>{k.name}</td>
                  <td>
                    <code>fdk_{k.prefix}_…</code>
                  </td>
                  <td>{k.scope === 'read' ? 'Read only' : 'Read and write'}</td>
                  <td class="hide-sm">{k.expires_at ? <Time ms={k.expires_at} /> : <span class="muted">never</span>}</td>
                  <td class="hide-sm">{k.last_used_at ? <Time ms={k.last_used_at} /> : <span class="muted">never</span>}</td>
                  <td>
                    {state(k) ? (
                      <span class="muted">{state(k)}</span>
                    ) : (
                      <form method="post" action={`/settings/mcp/keys/${k.id}/revoke`} class="inline" data-confirm="Revoke this key? Tools using it stop working right away.">
                        <Csrf token={p.csrf} />
                        <button class="danger" type="submit">
                          Revoke
                        </button>
                      </form>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p class="muted">No MCP keys yet.</p>
        )}
      </section>
      <section class="card">
        <h2>Security notes</h2>
        <ul class="muted">
          <li>Ticket text comes from customers and is untrusted. A message can try to instruct the AI reading it, so prefer read keys and review what a read and write key does.</li>
          <li>A key acts with the role of its owner: an agent key can do what that agent can, a collaborator key only reads tickets and writes internal notes.</li>
          <li>Removing a member revokes their keys.</li>
          <li>Disabling MCP blocks every key at once.</li>
        </ul>
      </section>
    </SettingsLayout>
  );
}

export interface ApiKeyListRow {
  id: string;
  name: string;
  prefix: string;
  scope: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

export function ApiKeysPage(p: PageBase & { keys: ApiKeyListRow[]; newKey?: string }) {
  return (
    <SettingsLayout {...p} section="api" title="API keys">
      {p.newKey ? (
        <section class="card">
          <h2>New API key</h2>
          <p>Copy it now — it will not be shown again.</p>
          <code class="secret">{p.newKey}</code>
        </section>
      ) : null}
      <section class="card">
        <h2>API keys</h2>
        <p class="muted">
          Keys reach this workspace's tickets through <code>/api/v1</code>. Read-only keys can only GET; read-and-write keys can change tickets. See <code>docs/api.md</code>.
        </p>
        {p.keys.length ? (
          <table class="list">
            <thead>
              <tr>
                <th>Name</th>
                <th>Key</th>
                <th>Scope</th>
                <th class="hide-sm">Last used</th>
                <th>
                  <span class="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {p.keys.map((k) => (
                <tr>
                  <td>{k.name}</td>
                  <td>
                    <code>fdk_{k.prefix}_…</code>
                  </td>
                  <td>{k.scope === 'read' ? 'Read only' : 'Read and write'}</td>
                  <td class="hide-sm">{k.last_used_at ? <Time ms={k.last_used_at} /> : <span class="muted">never</span>}</td>
                  <td>
                    {k.revoked_at ? (
                      <span class="muted">revoked</span>
                    ) : (
                      <form method="post" action={`/settings/api-keys/${k.id}/revoke`} class="inline" data-confirm="Revoke this key? Integrations using it stop working.">
                        <Csrf token={p.csrf} />
                        <button class="danger" type="submit">
                          Revoke
                        </button>
                      </form>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p class="muted">No keys yet.</p>
        )}
        <form method="post" action="/settings/api-keys" class="row">
          <Csrf token={p.csrf} />
          <label>
            Key name <input name="name" required maxlength={100} placeholder="CRM sync" />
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
          <div class="stack">
            <span>&nbsp;</span>
            <button type="submit">Create key</button>
          </div>
        </form>
      </section>
    </SettingsLayout>
  );
}

export interface WebhookRow {
  id: string;
  url: string;
  events: string;
  active: number;
  secret: string;
}

export interface DeliveryRow {
  id: string;
  webhook_id: string;
  event: string;
  status: string;
  attempts: number;
  response_code: number | null;
  error: string | null;
  created_at: number;
  url: string;
}

export function WebhooksPage(p: PageBase & { hooks: WebhookRow[]; deliveries: DeliveryRow[]; newSecret?: string; values?: { url: string; events: string[] } }) {
  return (
    <SettingsLayout {...p} section="webhooks" title="Webhooks">
      {p.newSecret ? (
        <section class="card">
          <h2>Webhook created</h2>
          <p>
            Signing secret (verify <code>X-Flaredesk-Signature</code> = <code>sha256=HMAC(secret, timestamp + "." + body)</code>):
          </p>
          <code class="secret">{p.newSecret}</code>
        </section>
      ) : null}
      <section class="card">
        <h2>Endpoints</h2>
        {p.hooks.length ? (
          <table class="list">
            <thead>
              <tr>
                <th>URL</th>
                <th class="hide-sm">Events</th>
                <th>Status</th>
                <th>
                  <span class="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {p.hooks.map((h) => (
                <tr>
                  <td>
                    <code>{h.url}</code>
                  </td>
                  <td class="hide-sm">{h.events.split(',').join(', ')}</td>
                  <td>{h.active ? 'active' : 'paused'}</td>
                  <td>
                    <form method="post" action={`/settings/webhooks/${h.id}/test`} class="inline">
                      <Csrf token={p.csrf} />
                      <button class="secondary" type="submit" title="Send a signed ping event now">
                        Send test
                      </button>
                    </form>{' '}
                    <form method="post" action={`/settings/webhooks/${h.id}/toggle`} class="inline">
                      <Csrf token={p.csrf} />
                      <button class="secondary" type="submit">
                        {h.active ? 'Pause' : 'Resume'}
                      </button>
                    </form>{' '}
                    <form method="post" action={`/settings/webhooks/${h.id}/delete`} class="inline" data-confirm="Delete this webhook?">
                      <Csrf token={p.csrf} />
                      <button class="danger" type="submit">
                        Delete
                      </button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p class="muted">No webhooks yet.</p>
        )}
        <h3>Add endpoint</h3>
        <form method="post" action="/settings/webhooks" class="stack">
          <Csrf token={p.csrf} />
          <label>
            HTTPS URL <input name="url" type="url" required maxlength={500} placeholder="https://example.com/hooks/flaredesk" value={p.values?.url ?? ''} />
          </label>
          <fieldset class="tabs">
            <legend class="small">Events</legend>
            {WEBHOOK_EVENTS.map((e) => (
              <label class="check">
                <input type="checkbox" name="events" value={e} checked={p.values ? p.values.events.includes(e) : true} /> {e}
              </label>
            ))}
          </fieldset>
          <div>
            <button type="submit">Add webhook</button>
          </div>
        </form>
      </section>
      <section class="card">
        <h2>Recent deliveries</h2>
        {p.deliveries.length ? (
          <table class="list">
            <thead>
              <tr>
                <th>When</th>
                <th>Event</th>
                <th>Status</th>
                <th class="hide-sm">Attempts</th>
                <th class="hide-sm">Result</th>
              </tr>
            </thead>
            <tbody>
              {p.deliveries.map((d) => (
                <tr>
                  <td>
                    <Time ms={d.created_at} />
                  </td>
                  <td>{d.event}</td>
                  <td>{d.status}</td>
                  <td class="hide-sm">{d.attempts}</td>
                  <td class="hide-sm small">{d.response_code ?? ''} {d.error ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p class="muted">No deliveries yet.</p>
        )}
      </section>
    </SettingsLayout>
  );
}

export interface InboundRouteRow {
  id: string;
  address: string;
  group_id: string | null;
  group_name: string | null;
}

function InboundRoutes({ csrf, routes, groups }: { csrf: string; routes: InboundRouteRow[]; groups: GroupRow[] }) {
  return (
    <section class="card">
      <h2>More addresses</h2>
      <p class="help">
        Extra support addresses for this workspace, each optionally routed to a group (e.g. billing@ → Billing). Point each one at this Worker in
        Cloudflare Email Routing.
      </p>
      {routes.length ? (
        <table class="list">
          <thead>
            <tr>
              <th>Address</th>
              <th>Group</th>
              <th>
                  <span class="sr-only">Actions</span>
                </th>
            </tr>
          </thead>
          <tbody>
            {routes.map((r) => (
              <tr>
                <td>
                  <code>{r.address}</code>
                </td>
                <td>{r.group_name ?? <span class="muted">default</span>}</td>
                <td class="actions">
                  <form method="post" action={`/settings/email/routes/${r.id}/delete`} class="inline" data-confirm={`Stop accepting mail at ${r.address}?`}>
                    <Csrf token={csrf} />
                    <button type="submit" class="link">
                      Remove
                    </button>
                  </form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <form method="post" action="/settings/email/routes" class="row">
        <Csrf token={csrf} />
        <label>
          Address <input name="address" type="email" required maxlength={254} placeholder="billing@yourdomain.com" />
        </label>
        <label>
          Route to group
          <select name="group">
            <option value="">Default group</option>
            {groups.map((g) => (
              <option value={g.id}>{g.name}</option>
            ))}
          </select>
        </label>
        <div class="stack">
          <span>&nbsp;</span>
          <button type="submit" class="secondary">
            Add address
          </button>
        </div>
      </form>
    </section>
  );
}

export function EmailPage(
  p: PageBase & { driver: string; inbound: string; from: string; origin: string; chatwootUrl?: string; chatwootConfigured: boolean; chatwootApiTokenSet?: boolean; routes?: InboundRouteRow[]; groups?: GroupRow[] },
) {
  const w = p.auth.workspace;
  return (
    <SettingsLayout {...p} section="email" title="Email & channels">
      <section class="card">
        <h2>Email</h2>
        <p>
          Outbound driver: <strong>{p.driver}</strong>{' '}
          <span class="muted small">(set with the <code>EMAIL_DRIVER</code> variable: log, resend or cloudflare)</span>
          {p.driver === 'log' ? <span class="muted small"> — nothing leaves the server; see the Outbox.</span> : null}
        </p>
        <p>
          Inbound address: <code>{p.inbound}</code>
          <br />
          <span class="muted small">
            Route this address to the Worker with Cloudflare Email Routing (see README). Replies use plus-addresses like{' '}
            <code>{p.inbound.replace('@', '+123@')}</code>, so route the whole address or use a catch-all.
          </span>
        </p>
        <form method="post" action="/settings/email" class="stack">
          <Csrf token={p.csrf} />
          <label>
            From address <input name="email_from" type="email" value={w.email_from ?? ''} placeholder={p.from} />
            <span class="muted small">Must be a sender your outbound provider allows.</span>
          </label>
          <label>
            Custom inbound address <input name="inbound_address" type="email" value={w.inbound_address ?? ''} placeholder={p.inbound} />
          </label>
          <div>
            <button type="submit">Save</button>
          </div>
        </form>
      </section>
      <section class="card">
        <h2>Chat notifications</h2>
        <p class="help">Post to a Slack, Mattermost or Rocket.Chat channel through an incoming webhook.</p>
        <form method="post" action="/settings/chat" class="stack">
          <Csrf token={p.csrf} />
          <label>
            Incoming webhook URL <input name="chat_webhook_url" type="url" maxlength={500} value={w.chat_webhook_url ?? ''} placeholder="https://hooks.slack.com/services/…" />
          </label>
          <fieldset class="member-picks">
            <legend>Post about</legend>
            {CHAT_EVENTS.map(([k, label]) => (
              <label class="check">
                <input type="checkbox" name="chat_events" value={k} checked={(w.chat_events ?? '').split(',').includes(k)} /> {label}
              </label>
            ))}
          </fieldset>
          <div class="row-tight">
            <button type="submit">Save</button>
            <button type="submit" name="test" value="1" class="secondary">
              Save and send a test
            </button>
          </div>
        </form>
      </section>
      <section class="card">
        <h2>Chatwoot</h2>
        <p class="muted">
          Hand conversations over from Chatwoot: add a webhook in Chatwoot (events <em>conversation created</em> and <em>message created</em>) pointing at your
          integration URL. Messages in that conversation are then mirrored into one ticket.
        </p>
        {p.chatwootUrl ? (
          <>
            <p>Integration URL (shown once):</p>
            <code class="secret">{p.chatwootUrl}</code>
          </>
        ) : p.chatwootConfigured ? (
          <p>An integration URL exists. Generating a new one disables the old one.</p>
        ) : null}
        <form method="post" action="/settings/chatwoot" class="stack">
          <Csrf token={p.csrf} />
          <label>
            Chatwoot base URL <input name="chatwoot_base_url" type="url" value={w.chatwoot_base_url ?? ''} placeholder="https://chat.example.com" />
            <span class="muted small">Used to link tickets back to the conversation.</span>
          </label>
          {/* Write-only: the stored token is never put back into the page. */}
          <label>
            Chatwoot API access token{' '}
            <span class="muted small">({p.chatwootApiTokenSet ? 'set' : 'not set'})</span>
            <input name="chatwoot_api_token" type="password" autocomplete="off" maxlength={200} value="" placeholder={p.chatwootApiTokenSet ? 'Leave blank to keep the current token' : 'Optional'} />
            <span class="muted small">
              An agent-bot or agent token. With it and the base URL set, replies a customer writes through a ticket link are copied into the Chatwoot conversation as a
              private note.
            </span>
          </label>
          {p.chatwootApiTokenSet ? (
            <label class="check">
              <input type="checkbox" name="clear_chatwoot_api_token" value="1" /> Remove the API access token
            </label>
          ) : null}
          <label class="check">
            <input type="checkbox" name="regenerate" value="1" checked={!p.chatwootConfigured} /> Generate a new integration URL
          </label>
          <div>
            <button type="submit">Save Chatwoot settings</button>
          </div>
        </form>
      </section>
      <section class="card">
        <h2>Web form &amp; API</h2>
        <p>
          Web form: <a href={`/w/${w.slug}/new`}>{`${p.origin}/w/${w.slug}/new`}</a>
          <br />
          REST API: <code>{`${p.origin}/api/v1`}</code> — create a key under <a href="/settings/api-keys">API keys</a>.
        </p>
        <label>
          Help button for your website — paste before <code>&lt;/body&gt;</code>; it opens the web form in a popup
          <textarea readonly rows={2} class="mono">{widgetSnippet(p.origin, w.slug)}</textarea>
        </label>
      </section>
      <InboundRoutes csrf={p.csrf} routes={p.routes ?? []} groups={p.groups ?? []} />
    </SettingsLayout>
  );
}

export interface OutboxRow {
  id: string;
  to_addr: string;
  from_addr: string;
  subject: string;
  body_text: string;
  headers: string | null;
  driver: string;
  status: string;
  error: string | null;
  created_at: number;
}

export function OutboxPage(p: PageBase & { rows: OutboxRow[]; open?: OutboxRow | null }) {
  return (
    <SettingsLayout {...p} section="outbox" title="Outbox">
      {p.open ? (
        <section class="card">
          <h2>{p.open.subject}</h2>
          <p class="small">
            From {p.open.from_addr} to {p.open.to_addr} · <Time ms={p.open.created_at} /> · {p.open.driver}/{p.open.status}
            {p.open.error ? ` · ${p.open.error}` : ''}
          </p>
          <pre class="mail">{p.open.body_text}</pre>
          {p.open.headers ? <pre class="mail small">{p.open.headers}</pre> : null}
        </section>
      ) : null}
      <section class="card">
        <h2>Outgoing email</h2>
        <p class="muted">Every email flaredesk sends (or, with the log driver, would send). Newest first, last 100.</p>
        {p.rows.length ? (
          <table class="list">
            <thead>
              <tr>
                <th>When</th>
                <th>To</th>
                <th>Subject</th>
                <th class="hide-sm">Status</th>
              </tr>
            </thead>
            <tbody>
              {p.rows.map((r) => (
                <tr>
                  <td class="small">
                    <Time ms={r.created_at} />
                  </td>
                  <td>{r.to_addr}</td>
                  <td>
                    <a href={`/settings/outbox/${r.id}`}>{r.subject}</a>
                  </td>
                  <td class="hide-sm">{r.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p class="muted">Nothing sent yet.</p>
        )}
      </section>
    </SettingsLayout>
  );
}

export interface AuditListRow {
  actor_name: string | null;
  actor_type: string;
  action: string;
  detail: string | null;
  created_at: number;
  ticket_number: number | null;
}

export function AuditPage(p: PageBase & { rows: AuditListRow[]; page: number; hasMore: boolean; q: string }) {
  const link = (page: number) => `/settings/audit?${new URLSearchParams({ ...(p.q ? { q: p.q } : {}), ...(page > 1 ? { page: String(page) } : {}) })}`;
  return (
    <SettingsLayout {...p} section="audit" title="Audit log">
      <p class="help">Every ticket change and settings change, newest first. Entries cannot be edited or deleted from the app.</p>
      <form method="get" action="/settings/audit" class="filters">
        <label class="grow">
          <span class="sr-only">Filter by action</span>
          <input type="search" name="q" value={p.q} placeholder="Filter by action, e.g. team, settings, status" />
        </label>
        <button type="submit" class="secondary">
          Filter
        </button>
      </form>
      {p.rows.length ? (
        <table class="list">
          <thead>
            <tr>
              <th>When</th>
              <th>Who</th>
              <th>Action</th>
              <th>Ticket</th>
              <th class="hide-sm">Detail</th>
            </tr>
          </thead>
          <tbody>
            {p.rows.map((r) => (
              <tr>
                <td class="small">
                  <Time ms={r.created_at} />
                </td>
                <td>{r.actor_name ?? r.actor_type}</td>
                <td>
                  <code>{r.action}</code>
                </td>
                <td>{r.ticket_number ? <a href={`/tickets/${r.ticket_number}`}>#{r.ticket_number}</a> : <span class="muted">—</span>}</td>
                <td class="hide-sm small">{r.detail ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div class="empty">
          <p class="muted">No audit entries{p.q ? ' match that filter' : ' yet'}.</p>
        </div>
      )}
      <nav class="pager" aria-label="Pagination">
        {p.page > 1 ? <a href={link(p.page - 1)}>← Newer</a> : <span />}
        <span class="muted">Page {p.page}</span>
        {p.hasMore ? <a href={link(p.page + 1)}>Older →</a> : <span />}
      </nav>
    </SettingsLayout>
  );
}

export function MacrosPage(p: PageBase & { macros: MacroRow[]; edit?: MacroRow | null; values?: Partial<MacroRow> }) {
  const v: Partial<MacroRow> = p.values ?? p.edit ?? {};
  const editing = !!p.edit;
  return (
    <SettingsLayout {...p} section="macros" title="Macros">
      <section class="card">
        <h2>Canned responses</h2>
        <p class="help">Macros insert a prepared reply into the composer, with placeholders filled in. Agents can review and edit before sending.</p>
        {p.macros.length ? (
          <table class="list">
            <thead>
              <tr>
                <th>Name</th>
                <th class="hide-sm">Then</th>
                <th class="hide-sm">Used</th>
                <th>
                  <span class="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {p.macros.map((m) => (
                <tr>
                  <td>
                    {m.name} {m.is_note ? <span class="badge note-badge">note</span> : null}
                  </td>
                  <td class="hide-sm muted">{m.set_status ? `set ${m.set_status.replace('_', ' ')}` : '—'}</td>
                  <td class="hide-sm muted">{m.usage_count}×</td>
                  <td class="actions">
                    <a href={`/settings/macros?edit=${m.id}`}>Edit</a>{' '}
                    <form method="post" action={`/settings/macros/${m.id}/delete`} class="inline" data-confirm={`Delete the macro "${m.name}"?`}>
                      <Csrf token={p.csrf} />
                      <button class="link" type="submit">
                        Delete
                      </button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p class="muted">No macros yet. Create your first one below.</p>
        )}
      </section>
      <section class="card">
        <h2>{editing ? `Edit “${p.edit!.name}”` : 'New macro'}</h2>
        <form method="post" action="/settings/macros" class="stack">
          <Csrf token={p.csrf} />
          {editing ? <input type="hidden" name="id" value={p.edit!.id} /> : null}
          <label>
            Name <input name="name" required maxlength={80} value={v.name ?? ''} placeholder="Password reset instructions" />
          </label>
          <label>
            Reply text
            <textarea name="body" rows={7} required maxlength={MAX_MACRO_BODY}>
              {v.body ?? DEFAULT_MACRO_BODY}
            </textarea>
          </label>
          <details class="help">
            <summary>Placeholders</summary>
            <ul class="plain">
              {PLACEHOLDERS.map(([k, d]) => (
                <li>
                  <code>{'{{' + k + '}}'}</code> — {d}
                </li>
              ))}
            </ul>
          </details>
          <div class="row">
            <label>
              After sending, set status
              <select name="set_status">
                <option value="">(leave unchanged)</option>
                {STATUSES.map((s) => (
                  <option value={s} selected={v.set_status === s}>
                    {s.replace('_', ' ')}
                  </option>
                ))}
              </select>
            </label>
            <label class="check">
              <input type="checkbox" name="is_note" value="1" checked={!!v.is_note} /> Insert as internal note
            </label>
          </div>
          <div class="row">
            <label>
              Also add tags <input name="add_tags" maxlength={200} value={v.add_tags ?? ''} placeholder="refund, billing" />
            </label>
            <label class="check">
              <input type="checkbox" name="assign_self" value="1" checked={!!v.assign_self} /> Assign the ticket to whoever uses it
            </label>
          </div>
          <div>
            <button type="submit">{editing ? 'Save macro' : 'Create macro'}</button> {editing ? <a href="/settings/macros">Cancel</a> : null}
          </div>
        </form>
      </section>
    </SettingsLayout>
  );
}

export function GroupsPage(p: PageBase & { groups: GroupWithMembers[]; members: Member[] }) {
  const w = p.auth.workspace;
  return (
    <SettingsLayout {...p} section="groups" title="Groups">
      <p class="help">
        Groups route work to a team. With auto-assign on, a ticket that enters the group without an assignee goes to the next member in turn (round robin) or to whoever has the fewest open tickets (least busy). Away agents are skipped.
      </p>
      {p.groups.map((g) => (
        <section class="card">
          <form method="post" action={`/settings/groups/${g.id}`} class="stack">
            <Csrf token={p.csrf} />
            <div class="row">
              <label>
                Name <input name="name" required maxlength={60} value={g.name} />
              </label>
              <label>
                Auto-assign new tickets
                <select name="round_robin">
                  <option value="0" selected={!g.round_robin}>
                    Off
                  </option>
                  <option value="1" selected={g.round_robin === 1}>
                    Round robin (take turns)
                  </option>
                  <option value="2" selected={g.round_robin === 2}>
                    Least busy (fewest open tickets)
                  </option>
                </select>
              </label>
            </div>
            <fieldset class="member-picks">
              <legend>Members</legend>
              {p.members.map((m) => (
                <label class="check">
                  <input type="checkbox" name="members" value={m.id} checked={g.member_ids.includes(m.id)} /> {m.name}
                </label>
              ))}
            </fieldset>
            <div class="row-tight">
              <button type="submit">Save group</button>
              <a href={`/tickets?status=all&group=${g.id}`}>View tickets</a>
            </div>
          </form>
          <form method="post" action={`/settings/groups/${g.id}/delete`} class="inline" data-confirm={`Delete the group "${g.name}"? Its tickets keep their assignees but lose the group.`}>
            <Csrf token={p.csrf} />
            <button type="submit" class="link small">
              Delete group
            </button>
          </form>
        </section>
      ))}
      <section class="card">
        <h2>New group</h2>
        <form method="post" action="/settings/groups" class="row">
          <Csrf token={p.csrf} />
          <label>
            Name <input name="name" required maxlength={60} placeholder="Billing" />
          </label>
          <div class="stack">
            <span>&nbsp;</span>
            <button type="submit">Create group</button>
          </div>
        </form>
      </section>
      {p.groups.length ? (
        <section class="card">
          <h2>Default group</h2>
          <form method="post" action="/settings/groups/default" class="row">
            <Csrf token={p.csrf} />
            <label>
              New tickets from every channel go to
              <select name="group">
                <option value="">No group</option>
                {p.groups.map((g) => (
                  <option value={g.id} selected={w.default_group_id === g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </label>
            <div class="stack">
              <span>&nbsp;</span>
              <button type="submit" class="secondary">
                Save default
              </button>
            </div>
          </form>
        </section>
      ) : null}
    </SettingsLayout>
  );
}

const FREE_TEXT_CONDITIONS: ConditionField[] = ['subject_contains', 'body_contains', 'requester_domain', 'has_tag'];

function describeCondition(c: Condition, names: Record<string, string>): string {
  if (c.field === 'unassigned') return 'is unassigned';
  if (c.field === 'field') {
    const i = c.value.indexOf(':');
    return `${names[c.value.slice(0, i)] ?? 'deleted field'} is “${c.value.slice(i + 1)}”`;
  }
  const v = c.field === 'group' ? (names[c.value] ?? 'deleted group') : c.field === 'organization' ? (names[c.value] ?? 'deleted organization') : c.value;
  return `${CONDITION_FIELDS[c.field].replace(' (created only)', '').toLowerCase()} “${v}”`;
}

function describeAction(a: Action, names: Record<string, string>): string {
  const v = a.type === 'assign' || a.type === 'set_group' ? (names[a.value] ?? 'deleted') : a.value;
  return `${ACTION_TYPES[a.type].toLowerCase()} “${v.length > 40 ? v.slice(0, 40) + '…' : v}”`;
}

function ruleEventLabel(r: ParsedRule): string {
  if (r.event === 'created') return 'on create';
  if (r.event === 'breached') return 'on SLA breach';
  if (r.event === 'idle') return `after ${r.idle_hours ?? '?'}h quiet`;
  return 'on update';
}

/** An <option> that is selected when it matches the current value (for prefilled forms). */
function Opt(props: { v: string; cur?: string; children?: Child }) {
  return (
    <option value={props.v} selected={props.cur !== undefined && props.v === props.cur}>
      {props.children}
    </option>
  );
}

const FREE_TEXT_ACTIONS = new Set(['add_tag', 'remove_tag', 'add_note', 'send_reply']);

export function RulesPage(
  p: PageBase & { rules: ParsedRule[]; members: Member[]; groups: GroupRow[]; fields?: FieldRow[]; orgs?: { id: string; name: string }[]; editing?: ParsedRule; copy?: boolean },
) {
  const ed = p.editing;
  // Each stored condition/action maps back to the select value plus free text it came from.
  const condPick = (ed?.conditions ?? []).map((c) =>
    (FREE_TEXT_CONDITIONS as readonly string[]).includes(c.field) ? { pick: c.field, text: c.value } : c.field === 'unassigned' ? { pick: 'unassigned', text: '' } : { pick: `${c.field}:${c.value}`, text: '' },
  );
  const actPick = (ed?.actions ?? []).map((a) => (FREE_TEXT_ACTIONS.has(a.type) ? { pick: a.type, text: a.value } : { pick: `${a.type}:${a.value}`, text: '' }));
  const fields = p.fields ?? [];
  const orgs = p.orgs ?? [];
  const names: Record<string, string> = Object.fromEntries([
    ...p.members.map((m) => [m.id, m.name]),
    ...p.groups.map((g) => [g.id, g.name]),
    ...fields.map((f) => [f.id, f.label]),
    ...orgs.map((o) => [o.id, o.name]),
  ]);
  const rows = [...Array(Math.min(MAX_ROWS, Math.max(3, condPick.length, actPick.length))).keys()];
  return (
    <SettingsLayout {...p} section="rules" title="Rules">
      <p class="help">
        Rules run on every channel (email, web form, API, Chatwoot). All conditions must match; actions are applied together. Rules never trigger each
        other; when two set the same thing, the lower one in the list wins.
      </p>
      <section class="card">
        <h2>Rules</h2>
        {p.rules.length ? (
          <ul class="plain rule-list">
            {p.rules.map((r) => (
              <li class={r.active ? '' : 'muted'}>
                <div>
                  <strong>{r.name}</strong> <span class="badge">{ruleEventLabel(r)}</span>{' '}
                  {r.active ? null : <span class="badge">paused</span>} <span class="muted small">ran {r.run_count}×</span>
                </div>
                <div class="small">
                  When {r.conditions.length ? r.conditions.map((c) => describeCondition(c, names)).join(' and ') : 'any ticket'} → {r.actions.map((a) => describeAction(a, names)).join(', ')}
                </div>
                <div class="row-tight">
                  {p.rules.length > 1
                    ? (['up', 'down'] as const).map((dir) => (
                        <form method="post" action={`/settings/rules/${r.id}/move`} class="inline">
                          <Csrf token={p.csrf} />
                          <input type="hidden" name="dir" value={dir} />
                          <button type="submit" class="link small" aria-label={`Move "${r.name}" ${dir}`} title={`Move ${dir}`}>
                            {dir === 'up' ? '↑' : '↓'}
                          </button>
                        </form>
                      ))
                    : null}
                  <a class="small" href={`/settings/rules/${r.id}/copy#rule-form`}>
                    Duplicate
                  </a>
                  <a class="small" href={`/settings/rules/${r.id}/edit#rule-form`}>
                    Edit
                  </a>
                  <form method="post" action={`/settings/rules/${r.id}/toggle`} class="inline">
                    <Csrf token={p.csrf} />
                    <button type="submit" class="link small">
                      {r.active ? 'Pause' : 'Resume'}
                    </button>
                  </form>
                  <form method="post" action={`/settings/rules/${r.id}/delete`} class="inline" data-confirm={`Delete the rule "${r.name}"?`}>
                    <Csrf token={p.csrf} />
                    <button type="submit" class="link small">
                      Delete
                    </button>
                  </form>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p class="muted">No rules yet. Example: when the requester domain is “bigcustomer.com”, set priority high and move to the VIP group.</p>
        )}
      </section>
      <section class="card">
        <h2 id="rule-form">{ed && !p.copy ? `Edit rule “${ed.name}”` : ed ? `New rule (copy of “${ed.name}”)` : 'New rule'}</h2>
        <form method="post" action={ed && !p.copy ? `/settings/rules/${ed.id}` : '/settings/rules'} class="stack">
          <Csrf token={p.csrf} />
          <div class="row">
            <label>
              Name <input name="name" required maxlength={80} placeholder="VIP customers" value={ed ? (p.copy ? `Copy of ${ed.name}`.slice(0, 80) : ed.name) : ''} />
            </label>
            <label>
              Runs when a ticket is
              <select name="event">
                <Opt v="created" cur={ed?.event}>created</Opt>
                <Opt v="updated" cur={ed?.event}>updated</Opt>
                <Opt v="breached" cur={ed?.event}>past its SLA target</Opt>
                <Opt v="idle" cur={ed?.event}>quiet (no activity) for…</Opt>
              </select>
            </label>
            <label>
              Quiet hours <span class="muted small">(for “quiet” rules)</span>
              <input name="idle_hours" type="number" min={1} max={MAX_IDLE_HOURS} placeholder="72" inputmode="numeric" value={ed?.idle_hours ? String(ed.idle_hours) : ''} />
            </label>
          </div>
          <fieldset class="rule-rows">
            <legend>If all of these match (leave empty to match every ticket)</legend>
            {rows.map((i) => (
              <div class="rule-row">
                <label>
                  <span class="sr-only">Condition {i + 1}</span>
                  <select name={`cond_${i}`}>
                    <Opt cur={condPick[i]?.pick ?? ""} v="">—</Opt>
                    <optgroup label="Text">
                      {FREE_TEXT_CONDITIONS.map((f) => (
                        <Opt cur={condPick[i]?.pick ?? ""} v={f}>{CONDITION_FIELDS[f]}…</Opt>
                      ))}
                    </optgroup>
                    <optgroup label="Priority is">
                      {PRIORITIES.map((x) => (
                        <Opt cur={condPick[i]?.pick ?? ""} v={`priority:${x}`}>priority is {x}</Opt>
                      ))}
                    </optgroup>
                    <optgroup label="Status is">
                      {STATUSES.map((x) => (
                        <Opt cur={condPick[i]?.pick ?? ""} v={`status:${x}`}>status is {x.replace('_', ' ')}</Opt>
                      ))}
                    </optgroup>
                    <optgroup label="Channel is">
                      {['email', 'web', 'api', 'chatwoot'].map((x) => (
                        <Opt cur={condPick[i]?.pick ?? ""} v={`channel:${x}`}>channel is {x}</Opt>
                      ))}
                    </optgroup>
                    {p.groups.length ? (
                      <optgroup label="Group is">
                        {p.groups.map((g) => (
                          <Opt cur={condPick[i]?.pick ?? ""} v={`group:${g.id}`}>group is {g.name}</Opt>
                        ))}
                      </optgroup>
                    ) : null}
                    {orgs.length ? (
                      <optgroup label="Requester organization is">
                        {orgs.map((o) => (
                          <Opt cur={condPick[i]?.pick ?? ""} v={`organization:${o.id}`}>organization is {o.name}</Opt>
                        ))}
                      </optgroup>
                    ) : null}
                    <Opt cur={condPick[i]?.pick ?? ""} v="unassigned">is unassigned</Opt>
                    {fields
                      .filter((f) => f.type === 'select')
                      .map((f) => (
                        <optgroup label={`${f.label} is`}>
                          {fieldOptions(f).map((o) => (
                            <Opt cur={condPick[i]?.pick ?? ""} v={`field:${f.id}:${o}`}>
                              {f.label} is {o}
                            </Opt>
                          ))}
                        </optgroup>
                      ))}
                  </select>
                </label>
                <label>
                  <span class="sr-only">Text for condition {i + 1}</span>
                  <input name={`cond_${i}_text`} maxlength={200} placeholder="text (for “…” conditions)" value={condPick[i]?.text ?? ''} />
                </label>
              </div>
            ))}
          </fieldset>
          <fieldset class="rule-rows">
            <legend>Then</legend>
            {rows.map((i) => (
              <div class="rule-row">
                <label>
                  <span class="sr-only">Action {i + 1}</span>
                  <select name={`action_${i}`}>
                    <Opt cur={actPick[i]?.pick ?? ""} v="">—</Opt>
                    <optgroup label="Set priority">
                      {PRIORITIES.map((x) => (
                        <Opt cur={actPick[i]?.pick ?? ""} v={`set_priority:${x}`}>set priority {x}</Opt>
                      ))}
                    </optgroup>
                    <optgroup label="Set status">
                      {STATUSES.map((x) => (
                        <Opt cur={actPick[i]?.pick ?? ""} v={`set_status:${x}`}>set status {x.replace('_', ' ')}</Opt>
                      ))}
                    </optgroup>
                    <optgroup label="Assign to">
                      {p.members.map((m) => (
                        <Opt cur={actPick[i]?.pick ?? ""} v={`assign:${m.id}`}>assign to {m.name}</Opt>
                      ))}
                    </optgroup>
                    {p.groups.length ? (
                      <optgroup label="Move to group">
                        {p.groups.map((g) => (
                          <Opt cur={actPick[i]?.pick ?? ""} v={`set_group:${g.id}`}>move to group {g.name}</Opt>
                        ))}
                      </optgroup>
                    ) : null}
                    <Opt cur={actPick[i]?.pick ?? ""} v="add_tag">add tag…</Opt>
                    <Opt cur={actPick[i]?.pick ?? ""} v="remove_tag">remove tag…</Opt>
                    <Opt cur={actPick[i]?.pick ?? ""} v="add_note">add internal note…</Opt>
                    <Opt cur={actPick[i]?.pick ?? ""} v="send_reply">reply to requester…</Opt>
                  </select>
                </label>
                <label>
                  <span class="sr-only">Text for action {i + 1}</span>
                  <input name={`action_${i}_text`} maxlength={2000} placeholder="tag, note or reply text ({{requester.first_name}} works)" value={actPick[i]?.text ?? ''} />
                </label>
              </div>
            ))}
          </fieldset>
          <div>
            <button type="submit">{ed && !p.copy ? 'Save rule' : 'Create rule'}</button>
            {ed ? (
              <>
                {' '}
                <a href="/settings/rules">Cancel</a>
              </>
            ) : null}
          </div>
        </form>
      </section>
    </SettingsLayout>
  );
}

export function DataPage(p: PageBase & { result?: ImportResult; backups?: BackupInfo[] }) {
  return (
    <SettingsLayout {...p} section="data" title="Import & export">
      <section class="card">
        <h2>Daily backups</h2>
        <p class="help">Every day flaredesk saves the export below to your R2 bucket and keeps the last 7. Attachments are already in R2.</p>
        {p.backups && p.backups.length ? (
          <ul class="plain">
            {p.backups.map((b) => (
              <li>
                <a href={`/settings/data/backups/${b.day}`} download>
                  {b.day}
                </a>{' '}
                <span class="muted small">{(b.size / 1024).toFixed(0)} KB</span>
              </li>
            ))}
          </ul>
        ) : (
          <p class="muted">No backups yet. The first one is made within a few minutes.</p>
        )}
        <form method="post" action="/settings/data/backups" class="inline">
          <Csrf token={p.csrf} />
          <button type="submit" class="secondary">
            Back up now
          </button>
        </form>
      </section>
      {p.result ? (
        <section class="card">
          <h2>Import finished</h2>
          <p>
            Imported {p.result.tickets} tickets ({p.result.messages} messages), {p.result.contacts} new contacts, {p.result.macros} macros and {p.result.articles}{' '}
            articles.
          </p>
        </section>
      ) : null}
      <section class="card">
        <h2>Export</h2>
        <p class="help">
          One JSON file with tickets, messages, contacts, tags, team, groups, SLA, macros and articles. Passwords, API keys, webhook secrets and links are
          never included. Attachment files stay in R2; the export lists them.
        </p>
        <a class="button secondary" href="/settings/data/export" download>
          Download export
        </a>
      </section>
      <section class="card">
        <h2>Import</h2>
        <p class="help">
          Import a flaredesk export (for example from another install). Tickets get new numbers in this workspace and nothing existing is changed.
          Assignees are matched by email. A CSV needs a header row with at least <code>subject</code> and <code>requester_email</code> (or <code>email</code>); <code>body</code>, <code>requester_name</code>, <code>status</code>, <code>priority</code>, <code>tags</code> and <code>created_at</code> are used when present. Up to {MAX_IMPORT_TICKETS.toLocaleString('en')} tickets and 20 MB per file.
        </p>
        <form method="post" action="/settings/data/import" enctype="multipart/form-data" class="row" data-confirm="Import this file into the workspace?">
          <Csrf token={p.csrf} />
          <label>
            Export file (.json) or ticket spreadsheet (.csv) <input type="file" name="file" accept="application/json,.json,text/csv,.csv" required />
          </label>
          <div class="stack">
            <span>&nbsp;</span>
            <button type="submit">Import</button>
          </div>
        </form>
      </section>
    </SettingsLayout>
  );
}

const COMMON_TZ = ['UTC', 'Europe/London', 'Europe/Berlin', 'Europe/Paris', 'America/New_York', 'America/Chicago', 'America/Los_Angeles', 'America/Sao_Paulo', 'Asia/Kolkata', 'Asia/Singapore', 'Asia/Tokyo', 'Australia/Sydney'];

export function BusinessHoursCard({ csrf, schedule }: { csrf: string; schedule: Schedule | null }) {
  const days = schedule?.days ?? { 1: [540, 1020], 2: [540, 1020], 3: [540, 1020], 4: [540, 1020], 5: [540, 1020] };
  return (
    <section class="card">
      <h2>Business hours</h2>
      <p class="help">
        With business hours on, SLA minutes only count while you are open: an 8-hour first-response target on Friday evening is due Monday afternoon.
        Applies to new tickets and priority changes.
      </p>
      <form method="post" action="/settings/sla/hours" class="stack">
        <Csrf token={csrf} />
        <label class="check">
          <input type="checkbox" name="enabled" value="1" checked={!!schedule} /> Count SLA time during business hours only
        </label>
        <label>
          Time zone
          <input name="tz" list="tz-list" value={schedule?.tz ?? 'UTC'} maxlength={64} />
          <datalist id="tz-list">
            {COMMON_TZ.map((z) => (
              <option value={z} />
            ))}
          </datalist>
        </label>
        <table class="list">
          <thead>
            <tr>
              <th>Day</th>
              <th>Opens</th>
              <th>Closes</th>
            </tr>
          </thead>
          <tbody>
            {[1, 2, 3, 4, 5, 6, 0].map((d) => {
              const win = days[d as 0];
              return (
                <tr>
                  <td>{WEEKDAYS[d]}</td>
                  <td>
                    <label>
                      <span class="sr-only">{WEEKDAYS[d]} opens</span>
                      <input type="time" name={`open_${d}`} value={minutesToHhmm(win?.[0])} />
                    </label>
                  </td>
                  <td>
                    <label>
                      <span class="sr-only">{WEEKDAYS[d]} closes</span>
                      <input type="time" name={`close_${d}`} value={minutesToHhmm(win?.[1])} />
                    </label>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p class="help">Leave both times empty for a closed day.</p>
        <label>
          Holidays <span class="muted small">(closed all day; dates like 2026-12-25, separated by commas or spaces)</span>
          <textarea name="holidays" rows={2} maxlength={2000}>
            {(schedule?.holidays ?? []).join(', ')}
          </textarea>
        </label>
        <div>
          <button type="submit">Save business hours</button>
        </div>
      </form>
    </section>
  );
}

export function FieldsPage(p: PageBase & { fields: FieldRow[]; values?: { label: string; type: string; options: string; public: boolean } }) {
  return (
    <SettingsLayout {...p} section="fields" title="Ticket fields">
      <p class="help">
        Custom fields hold structured details such as an order number or plan. They appear on every ticket, on the new-ticket form, in the API as{' '}
        <code>fields</code>, and optionally on the public web form.
      </p>
      <section class="card">
        <h2>Fields</h2>
        {p.fields.length ? (
          <table class="list">
            <thead>
              <tr>
                <th>Label</th>
                <th>API key</th>
                <th>Type</th>
                <th class="hide-sm">Web form</th>
                <th>
                  <span class="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {p.fields.map((f) => (
                <tr>
                  <td>{f.label}</td>
                  <td>
                    <code>{f.key}</code>
                  </td>
                  <td>
                    {f.type}
                    {f.type === 'select' ? <span class="muted small"> ({fieldOptions(f).join(', ')})</span> : null}
                  </td>
                  <td class="hide-sm">{f.public ? 'shown' : '—'}</td>
                  <td class="actions">
                    <details class="inline-edit">
                      <summary class="link">Edit</summary>
                      <form method="post" action={`/settings/fields/${f.id}`} class="stack">
                        <Csrf token={p.csrf} />
                        <label>
                          Label <input name="label" required maxlength={60} value={f.label} />
                        </label>
                        {f.type === 'select' ? (
                          <label>
                            Options <span class="muted small">(comma-separated; tickets keep removed values)</span>
                            <input name="options" required maxlength={3000} value={fieldOptions(f).join(', ')} />
                          </label>
                        ) : null}
                        <label class="check">
                          <input type="checkbox" name="public" value="1" checked={!!f.public} /> Show on the public web form
                        </label>
                        <button type="submit" class="secondary">
                          Save
                        </button>
                      </form>
                    </details>
                    <form method="post" action={`/settings/fields/${f.id}/delete`} class="inline" data-confirm={`Delete the field "${f.label}" and its values on every ticket?`}>
                      <Csrf token={p.csrf} />
                      <button type="submit" class="link">
                        Delete
                      </button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p class="muted">No custom fields yet.</p>
        )}
      </section>
      <section class="card">
        <h2>New field</h2>
        <form method="post" action="/settings/fields" class="stack">
          <Csrf token={p.csrf} />
          <div class="row">
            <label>
              Label <input name="label" required maxlength={60} placeholder="Order number" value={p.values?.label ?? ''} />
            </label>
            <label>
              Type
              <select name="type">
                <option value="text" selected={p.values?.type === 'text'}>
                  Text
                </option>
                <option value="number" selected={p.values?.type === 'number'}>
                  Number
                </option>
                <option value="select" selected={p.values?.type === 'select'}>
                  Dropdown
                </option>
              </select>
            </label>
          </div>
          <label>
            Dropdown options <span class="muted small">(comma separated, for dropdowns)</span>
            <input name="options" maxlength={1000} placeholder="Free, Pro, Enterprise" value={p.values?.options ?? ''} />
          </label>
          <label class="check">
            <input type="checkbox" name="public" value="1" checked={p.values?.public ?? false} /> Ask requesters on the public web form (optional for them)
          </label>
          <div>
            <button type="submit">Add field</button>
          </div>
        </form>
      </section>
    </SettingsLayout>
  );
}

/** Inputs for custom fields, named field_<id>. Shared by the agent and public forms. */
export function FieldInputs({ fields, values }: { fields: FieldRow[]; values: Record<string, string> }) {
  return (
    <>
      {fields.map((f) => (
        <label>
          {f.label}
          {f.type === 'select' ? (
            <select name={`field_${f.id}`}>
              <option value="">—</option>
              {fieldOptions(f).map((o) => (
                <option value={o} selected={values[f.id] === o}>
                  {o}
                </option>
              ))}
            </select>
          ) : (
            <input name={`field_${f.id}`} inputmode={f.type === 'number' ? 'decimal' : undefined} maxlength={500} value={values[f.id] ?? ''} />
          )}
        </label>
      ))}
    </>
  );
}

export function BlockedPage(p: PageBase & { rows: BlockRow[] }) {
  return (
    <SettingsLayout {...p} section="blocked" title="Blocked senders">
      <p class="help">Email and web-form requests from these addresses or domains are dropped silently. "Mark as spam" on a ticket adds entries here.</p>
      <section class="card">
        {p.rows.length ? (
          <table class="list">
            <thead>
              <tr>
                <th>Address or domain</th>
                <th class="hide-sm">Since</th>
                <th>
                  <span class="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {p.rows.map((r) => (
                <tr>
                  <td>
                    <code>{r.pattern}</code>
                  </td>
                  <td class="hide-sm muted">
                    <Time ms={r.created_at} />
                  </td>
                  <td class="actions">
                    <form method="post" action={`/settings/blocked/${r.id}/delete`} class="inline" data-confirm="Unblock this sender? Their mail will open tickets again.">
                      <Csrf token={p.csrf} />
                      <button type="submit" class="link">
                        Unblock
                      </button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p class="muted">Nobody is blocked.</p>
        )}
        <form method="post" action="/settings/blocked" class="row">
          <Csrf token={p.csrf} />
          <label>
            Block <input name="pattern" required maxlength={200} placeholder="spammer@example.net or @example.net" />
          </label>
          <div class="stack">
            <span>&nbsp;</span>
            <button type="submit">Block</button>
          </div>
        </form>
      </section>
    </SettingsLayout>
  );
}

export function TagsPage(p: PageBase & { tags: { tag: string; n: number }[] }) {
  return (
    <SettingsLayout {...p} section="tags" title="Tags">
      <p class="help">Rename a tag (renaming to an existing tag merges them) or delete it from every ticket.</p>
      <section class="card">
        {p.tags.length ? (
          <table class="list">
            <thead>
              <tr>
                <th>Tag</th>
                <th>Tickets</th>
                <th>Rename or merge into</th>
                <th>
                  <span class="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {p.tags.map((t) => (
                <tr>
                  <td>
                    <a href={`/tickets?status=all&tag=${encodeURIComponent(t.tag)}`}>{t.tag}</a>
                  </td>
                  <td>{t.n}</td>
                  <td>
                    <form method="post" action="/settings/tags" class="inline-form">
                      <Csrf token={p.csrf} />
                      <input type="hidden" name="tag" value={t.tag} />
                      <label>
                        <span class="sr-only">New name for {t.tag}</span>
                        <input name="to" maxlength={30} placeholder="new-name" required />
                      </label>
                      <button type="submit" class="secondary">
                        Rename
                      </button>
                    </form>
                  </td>
                  <td class="actions">
                    <form method="post" action="/settings/tags" class="inline" data-confirm={`Delete the tag "${t.tag}"? It is removed from ${t.n} tickets.`}>
                      <Csrf token={p.csrf} />
                      <input type="hidden" name="tag" value={t.tag} />
                      <input type="hidden" name="action" value="delete" />
                      <button type="submit" class="link">
                        Delete
                      </button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p class="muted">No tags yet. Tags are created when you add them to tickets.</p>
        )}
      </section>
    </SettingsLayout>
  );
}
