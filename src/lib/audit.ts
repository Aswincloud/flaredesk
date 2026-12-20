import { newId, now, type Scoped } from './db';

export interface Actor {
  type: 'agent' | 'contact' | 'system' | 'api';
  id?: string | null;
  name?: string | null;
  /** Set when a member acts through their personal MCP key, so the audit log tells it apart from the UI. */
  via?: 'mcp';
}

export const SYSTEM: Actor = { type: 'system', name: 'flaredesk' };

export function auditStmt(ws: Scoped, ticketId: string | null, actor: Actor, action: string, detail?: string): D1PreparedStatement {
  return ws.prepare(
    `INSERT INTO audit_log (workspace_id, id, ticket_id, actor_type, actor_id, actor_name, action, detail, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
    newId(),
    ticketId,
    actor.type,
    actor.id ?? null,
    actor.name && actor.via === 'mcp' ? `${actor.name} via MCP` : (actor.name ?? null),
    action,
    detail ?? null,
    now(),
  );
}

export async function audit(ws: Scoped, ticketId: string | null, actor: Actor, action: string, detail?: string): Promise<void> {
  await auditStmt(ws, ticketId, actor, action, detail).run();
}
