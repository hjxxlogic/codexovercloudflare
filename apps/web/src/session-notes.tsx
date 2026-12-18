import { useState } from 'react';
import type {
  Session,
  SharedNote,
} from '../../../packages/protocol/src/index.ts';
import type { Thread } from './session-history.tsx';
import { t } from './i18n.ts';

// Catalog pages, previews and the selected session can arrive in any order.
export function threadNotes(
  project: string,
  sessions: Session[],
  threads: Thread[],
  selected?: Session,
) {
  const notes = new Map<string, SharedNote>();
  function add(id?: string, note?: SharedNote) {
    if (id && note && note.version > (notes.get(id)?.version ?? -1))
      notes.set(id, note);
  }
  for (const s of sessions)
    if (s.projectId === project && s.mode === 'web' && !s.deleted)
      add(s.threadId, s.note);
  for (const thread of threads) add(thread.id, thread.note);
  if (selected?.projectId === project) add(selected.threadId, selected.note);
  return notes;
}

// A private note becomes visible to collaborators only after its author saves it.
export function legacyNote(scope: string, project: string, session: Session) {
  try {
    const raw = localStorage.getItem(
      'coc-session-notes:' + JSON.stringify([scope, project]),
    );
    if (!raw) return '';
    const notes = JSON.parse(raw);
    const text = notes[session.threadId || session.id] ?? notes[session.id];
    return typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
}

export function SessionNoteEditor({
  note,
  legacy,
  online,
  save,
}: {
  note?: SharedNote;
  legacy: string;
  online: boolean;
  save: (text: string, version: number) => Promise<void>;
}) {
  const [edit, setEdit] = useState<SharedNote>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const text = edit?.text ?? note?.text ?? '';
  const conflict = edit && edit.version !== note?.version;
  const tooLong = new TextEncoder().encode(text.trim()).length > 2048;
  return (
    <div className="session-note">
      <label>
        {t('共享备注（有权访问会话的用户均可查看和修改）')}
        <textarea
          rows={3}
          value={text}
          readOnly={!online || !note || saving}
          onChange={(event) => {
            if (note)
              setEdit({
                text: event.target.value,
                version: edit?.version ?? note.version,
              });
            setError('');
          }}
        />
      </label>
      {!online ? (
        <p>{t('离线')}</p>
      ) : !note ? (
        <p>{t('共享备注需要已建立的线程和支持此功能的 Agent。')}</p>
      ) : (
        <>
          {legacy && legacy !== note.text && (
            <details>
              <summary>{t('本机旧备注（未共享）')}</summary>
              <p>{legacy}</p>
              <button
                type="button"
                disabled={saving}
                onClick={() => setEdit({ text: legacy, version: note.version })}
              >
                {t('填入旧备注')}
              </button>
            </details>
          )}
          {conflict && !saving && (
            <div role="alert">
              <p>{t('共享备注已更新，请核对最新内容。')}</p>
              <p>{note.text || t('（空）')}</p>
              <button
                type="button"
                onClick={() => {
                  setEdit(undefined);
                  setError('');
                }}
              >
                {t('使用最新备注')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setEdit({ text, version: note.version });
                  setError('');
                }}
              >
                {t('保留我的修改')}
              </button>
            </div>
          )}
          {tooLong && <p role="alert">{t('备注最多 2048 字节。')}</p>}
          <button
            type="button"
            disabled={
              saving || !!conflict || tooLong || text.trim() === note.text
            }
            onClick={async () => {
              setSaving(true);
              setError('');
              try {
                await save(text.trim(), note.version);
                setEdit(undefined);
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              } finally {
                setSaving(false);
              }
            }}
          >
            {t('保存备注')}
          </button>
          {error && <p role="alert">{error}</p>}
        </>
      )}
    </div>
  );
}
