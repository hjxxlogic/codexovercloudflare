import { it, expect, vi } from 'vitest';
import {
  AccessRequests,
  temporaryAccessMs,
} from '../apps/relay/src/mcp-access.ts';
import { MemoryStorage } from './helpers/do-state.ts';
it('checks expiration at use, isolates grants and scopes, and fences expired decision links', async () => {
  vi.useFakeTimers();
  try {
    const store = new MemoryStorage() as unknown as DurableObjectStorage;
    const scope = { action: 'read', projectId: 'p', sessionId: 'h~s' } as const;
    const access = await AccessRequests.load(store, 'first');
    const pending = await access.request(scope);
    await access.decide(pending.accessRequestId, 'temporary');
    expect(access.allows(scope)).toBe(true);
    expect(access.allows({ ...scope, action: 'write' })).toBe(false);
    expect(access.allows({ ...scope, sessionId: 'h~other' })).toBe(false);
    expect((await AccessRequests.load(store, 'second')).allows(scope)).toBe(
      false,
    );
    vi.advanceTimersByTime(temporaryAccessMs);
    expect(access.allows(scope)).toBe(false);
    const restored = await AccessRequests.load(store, 'first');
    await expect(
      restored.decide(pending.accessRequestId, 'permanent'),
    ).rejects.toMatchObject({ code: 'REQUEST_EXPIRED' });
    const next = await restored.request(scope);
    expect(next.accessRequestId).not.toBe(pending.accessRequestId);
    await restored.decide(next.accessRequestId, 'permanent');
    await expect(
      restored.decide(next.accessRequestId, 'temporary'),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    vi.advanceTimersByTime(2 * temporaryAccessMs);
    expect((await AccessRequests.load(store, 'first')).allows(scope)).toBe(
      true,
    );
  } finally {
    vi.useRealTimers();
  }
});
