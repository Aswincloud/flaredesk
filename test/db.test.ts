import { describe, expect, it } from 'vitest';
import { assertScoped, ScopeError } from '../src/lib/db';
import { hashPassword, PBKDF2_ITERATIONS, verifyPassword } from '../src/lib/crypto';

describe('scoped query guard', () => {
  it('accepts properly scoped SQL', () => {
    expect(() => assertScoped('SELECT * FROM tickets WHERE workspace_id = ?1 AND id = ?2')).not.toThrow();
    expect(() => assertScoped('UPDATE tickets SET status = ?2 WHERE workspace_id = ?1')).not.toThrow();
    expect(() => assertScoped('INSERT INTO tags (workspace_id, name) VALUES (?1, ?2)')).not.toThrow();
    expect(() => assertScoped('INSERT OR IGNORE INTO tags (workspace_id, name) VALUES (?1, ?2)')).not.toThrow();
  });

  it('rejects unscoped SQL and bare placeholders', () => {
    expect(() => assertScoped('SELECT * FROM tickets WHERE id = ?2')).toThrow(ScopeError);
    expect(() => assertScoped('SELECT * FROM tickets WHERE workspace_id = ?1 AND id = ?')).toThrow(ScopeError);
    expect(() => assertScoped('UPDATE tickets SET status = ? WHERE workspace_id = ?1')).toThrow(ScopeError);
    expect(() => assertScoped('INSERT INTO tags (name, workspace_id) VALUES (?2, ?1)')).toThrow(ScopeError);
    expect(() => assertScoped('SELECT * FROM tickets WHERE workspace_id = ?2')).toThrow(ScopeError);
  });
});

describe('password hashing', () => {
  it('uses PBKDF2 with at least 100k iterations and verifies', async () => {
    const h = await hashPassword('hunter2hunter2');
    expect(h.startsWith(`pbkdf2-sha256$${PBKDF2_ITERATIONS}$`)).toBe(true);
    expect(PBKDF2_ITERATIONS).toBeGreaterThanOrEqual(100_000);
    expect(await verifyPassword('hunter2hunter2', h)).toBe(true);
    expect(await verifyPassword('wrong', h)).toBe(false);
  });
});
