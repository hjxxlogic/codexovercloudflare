import { expect, it } from 'vitest';
import { threadNotes } from '../apps/web/src/session-notes.tsx';
import {
  sharedNoteSchema,
  type Session,
} from '../packages/protocol/src/index.ts';

it('merges resumed sessions and ignores stale pages, other projects and deleted sessions', () => {
  const session = {
    id: 'host~one',
    threadId: 'thread',
    mode: 'web',
    projectId: 'p',
    note: { text: 'original', version: 1 },
  } as Session;
  const cleared = { text: '', version: 3 };
  const notes = threadNotes(
    'p',
    [
      session,
      { ...session, id: 'host~two', note: cleared },
      { ...session, projectId: 'q', note: { text: 'foreign', version: 9 } },
      { ...session, deleted: true, note: { text: 'deleted', version: 10 } },
    ],
    [
      {
        id: 'thread',
        preview: 'test',
        updatedAt: 1,
        note: { text: 'older', version: 2 },
      },
    ],
    session,
  );
  expect([...notes]).toEqual([['thread', cleared]]);
});
it('bounds shared notes by UTF-8 bytes', () => {
  expect(
    sharedNoteSchema.safeParse({ text: '好'.repeat(682), version: 0 }).success,
  ).toBe(true);
  expect(
    sharedNoteSchema.safeParse({ text: '好'.repeat(683), version: 0 }).success,
  ).toBe(false);
});
