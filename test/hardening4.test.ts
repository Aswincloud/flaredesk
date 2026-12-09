import { describe, expect, it } from 'vitest';
import { clientIp } from '../src/lib/ratelimit';

// Fourth hardening pass: one regression test per finding in docs/security-review.md (#25 onwards).

describe('#25 per-IP rate limits cannot be dodged with a made-up X-Forwarded-For', () => {
  const req = (h: Record<string, string>) => new Request('https://desk.test/login', { headers: h });

  it('keys on the hop the proxy appended, not on what the client sent', () => {
    // A self-hosted proxy appends the peer address; everything before it is client-supplied.
    expect(clientIp(req({ 'X-Forwarded-For': '1.2.3.4, 203.0.113.9' }))).toBe('203.0.113.9');
    expect(clientIp(req({ 'X-Forwarded-For': '5.6.7.8, 203.0.113.9' }))).toBe('203.0.113.9');
    expect(clientIp(req({ 'X-Forwarded-For': '203.0.113.9' }))).toBe('203.0.113.9');
  });

  it('still prefers CF-Connecting-IP and bounds the key', () => {
    expect(clientIp(req({ 'CF-Connecting-IP': '198.51.100.7', 'X-Forwarded-For': '1.2.3.4' }))).toBe('198.51.100.7');
    expect(clientIp(req({}))).toBe('unknown');
    expect(clientIp(req({ 'X-Forwarded-For': 'x'.repeat(500) })).length).toBeLessThanOrEqual(64);
  });
});
