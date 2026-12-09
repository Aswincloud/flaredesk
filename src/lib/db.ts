// Tenant-scoped database access.
//
// All tenant data goes through `Scoped`, which binds the workspace id as `?1`
// and refuses SQL that does not mention `workspace_id = ?1` (or insert it as
// the first value). Other parameters must be numbered (`?2`, `?3`, …) because
// SQLite numbers a bare `?` relative to earlier placeholders, which would let
// a parameter silently shift into the workspace slot.

export class ScopeError extends Error {}

const BARE_PARAM = /\?(?!\d)/;
const WHERE_SCOPED = /workspace_id\s*=\s*\?1\b/i;
const INSERT_SCOPED = /^\s*INSERT\s+(OR\s+\w+\s+)?INTO\s+\w+\s*\(\s*workspace_id\s*,[^)]*\)\s*VALUES\s*\(\s*\?1\b/i;

export function assertScoped(sql: string): void {
  if (BARE_PARAM.test(sql)) throw new ScopeError(`use numbered parameters (?2, ?3…): ${sql}`);
  const isInsert = /^\s*INSERT/i.test(sql);
  if (isInsert ? !INSERT_SCOPED.test(sql) : !WHERE_SCOPED.test(sql)) {
    throw new ScopeError(`query is not scoped to workspace_id = ?1: ${sql}`);
  }
}

type Param = string | number | null;

export class Scoped {
  constructor(
    readonly db: D1Database,
    readonly workspaceId: string,
  ) {}

  prepare(sql: string, ...params: Param[]): D1PreparedStatement {
    assertScoped(sql);
    return this.db.prepare(sql).bind(this.workspaceId, ...params);
  }

  async first<T = Record<string, unknown>>(sql: string, ...params: Param[]): Promise<T | null> {
    return this.prepare(sql, ...params).first<T>();
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: Param[]): Promise<T[]> {
    const r = await this.prepare(sql, ...params).all<T>();
    return r.results;
  }

  async run(sql: string, ...params: Param[]): Promise<D1Result> {
    return this.prepare(sql, ...params).run();
  }

  async batch(stmts: D1PreparedStatement[]): Promise<D1Result[]> {
    return this.db.batch(stmts);
  }
}

export function scoped(db: D1Database, workspaceId: string): Scoped {
  return new Scoped(db, workspaceId);
}

export const now = (): number => Date.now();

export function newId(): string {
  return crypto.randomUUID();
}
