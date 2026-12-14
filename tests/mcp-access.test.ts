import { it, expect, vi } from 'vitest';
import {
  AccessRequests,
  temporaryAccessMs,
} from '../apps/relay/src/mcp-access.ts';
import { MemoryStorage } from './helpers/do-state.ts';
it('shares one prompt per project, isolates collaborators and expires denials', async () => {
  vi.useFakeTimers();
  try {
    const store = new MemoryStorage() as unknown as DurableObjectStorage;
    const access = await AccessRequests.load(store, 'first');
    const pending = await access.request('p');
    expect(await access.request('p')).toEqual(pending);
    expect(await access.request('q')).not.toEqual(pending);
    expect((await AccessRequests.load(store, 'second')).rows).toEqual([]);
    await access.deny(pending.accessRequestId);
    await expect(access.request('p')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    vi.advanceTimersByTime(temporaryAccessMs);
    const restored = await AccessRequests.load(store, 'first');
    expect(() => restored.pending(pending.accessRequestId)).toThrow();
    expect(await restored.request('p')).not.toEqual(pending);
  } finally {
    vi.useRealTimers();
  }
});
