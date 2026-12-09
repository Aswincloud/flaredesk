import { env, exports } from 'cloudflare:workers';
import { createWorkspace } from '../src/lib/workspace';

export const BASE = 'https://desk.test';

let counter = 0;
export function uniq(prefix = 'x'): string {
  counter++;
  return `${prefix}${Date.now().toString(36)}${counter}${Math.floor(Math.random() * 1e6)}`;
}

/** Minimal cookie jar so tests can act like a browser. */
export class Browser {
  cookies = new Map<string, string>();
  /** Each simulated browser has its own client IP, so per-IP rate limits behave like real traffic. */
  ip = `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;

  cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  store(res: Response) {
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const idx = pair!.indexOf('=');
      const k = pair!.slice(0, idx);
      const v = pair!.slice(idx + 1);
      if (/max-age=0/i.test(sc) || v === '') this.cookies.delete(k);
      else this.cookies.set(k, v);
    }
  }

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set('Cookie', this.cookieHeader());
    if (!headers.has('CF-Connecting-IP')) headers.set('CF-Connecting-IP', this.ip);
    const res = await exports.default.fetch(new Request(BASE + path, { ...init, headers, redirect: 'manual' }));
    this.store(res);
    return res;
  }

  async get(path: string) {
    return this.fetch(path);
  }

  get csrf(): string {
    return this.cookies.get('fd_csrf') ?? '';
  }

  /** POST a form; fetches a CSRF cookie first if we have none. */
  async post(path: string, fields: Record<string, string | Blob> = {}, opts: { csrf?: string | false } = {}) {
    if (!this.cookies.has('fd_csrf')) await this.get('/login');
    const fd = new FormData();
    if (opts.csrf !== false) fd.set('_csrf', opts.csrf ?? this.csrf);
    for (const [k, v] of Object.entries(fields)) fd.set(k, v);
    return this.fetch(path, { method: 'POST', body: fd });
  }
}

export interface TestWorkspace {
  workspaceId: string;
  userId: string;
  slug: string;
  email: string;
  password: string;
  browser: Browser;
}

/** Creates a workspace directly and logs its owner in. */
export async function makeWorkspace(): Promise<TestWorkspace> {
  const slug = uniq('ws').toLowerCase().slice(0, 30);
  const email = `${slug}@example.com`;
  const password = 'correct horse battery';
  const { workspaceId, userId } = await createWorkspace(env.DB, {
    name: `Workspace ${slug}`,
    slug,
    ownerName: 'Owner ' + slug,
    ownerEmail: email,
    ownerPassword: password,
  });
  const browser = new Browser();
  const res = await browser.post('/login', { email, password });
  if (res.status !== 303) throw new Error(`login failed: ${res.status} ${await res.text()}`);
  return { workspaceId, userId, slug, email, password, browser };
}

/** Invites an agent through the UI and accepts the invite; returns their logged-in browser. */
export async function inviteAgent(owner: TestWorkspace, email: string, role: 'agent' | 'admin' | 'collaborator' = 'agent'): Promise<Browser> {
  const page = await (await owner.browser.post('/settings/team/invite', { email, role })).text();
  const token = /\/invite\/([A-Za-z0-9_-]+)/.exec(page)?.[1];
  if (!token) throw new Error('no invite link in response');
  const agent = new Browser();
  const res = await agent.post(`/invite/${token}`, { name: 'Agent ' + email, password: 'agent password 123' });
  if (res.status !== 303) throw new Error(`invite accept failed: ${res.status}`);
  return agent;
}
