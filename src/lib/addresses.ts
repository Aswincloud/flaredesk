import type { Env } from '../env';
import { normEmail } from './text';
import { mailDomain } from './tickets';

/**
 * Whether an address already routes mail to some workspace (other than
 * `exceptWorkspaceId`): another workspace's custom inbound address, any extra
 * routed address, or another workspace's default `slug@INBOUND_DOMAIN`.
 * Both address forms in Settings use this, so no workspace can claim mail
 * that belongs to another.
 */
export async function addressTaken(env: Env, address: string, exceptWorkspaceId: string, opts: { allowOwnRoute?: boolean } = {}): Promise<boolean> {
  const addr = normEmail(address);
  const [local = '', domain = ''] = addr.split('@');
  // Unscoped by necessity: addresses are unique across the install.
  const ws = await env.DB.prepare('SELECT id FROM workspaces WHERE inbound_address = ?1 AND id != ?2').bind(addr, exceptWorkspaceId).first();
  if (ws) return true;
  const route = await env.DB.prepare('SELECT workspace_id FROM inbound_routes WHERE address = ?1').bind(addr).first<{ workspace_id: string }>();
  if (route && !(opts.allowOwnRoute && route.workspace_id === exceptWorkspaceId)) return true;
  if (domain === mailDomain(env).toLowerCase()) {
    const slugOwner = await env.DB.prepare('SELECT id FROM workspaces WHERE slug = ?1 AND id != ?2').bind(local.split('+')[0] ?? '', exceptWorkspaceId).first();
    if (slugOwner) return true;
  }
  return false;
}
