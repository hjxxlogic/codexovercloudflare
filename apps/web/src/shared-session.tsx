import { useEffect, useState } from 'react';
import { api } from './api.ts';
import { ConversationView, type ContentChunk } from './conversation.tsx';
import type { Session } from '../../../packages/protocol/src/index.ts';
export function useSharedSession(host: string, session?: Session) {
  const [active, setActive] = useState('');
  const id = session?.id,
    project = session?.projectId;
  useEffect(() => {
    setActive('');
    if (!host || !id || session?.external || session?.mode !== 'web') return;
    let disposed = false;
    const check = () => {
      if (document.hidden) return;
      void api('/hosts/' + host + '/shared-session', {
        name: 'status',
        args: { sessionId: id, projectId: project },
      })
        .then((r) => {
          if (!disposed) setActive(r.shared ? id : '');
        })
        .catch(() => {});
    };
    const changed = (e: StorageEvent) => {
      if (e.key === 'coc-mcp-grants') check();
    };
    check();
    const timer = setInterval(check, 15000);
    window.addEventListener('storage', changed);
    window.addEventListener('coc-mcp-grants', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      disposed = true;
      clearInterval(timer);
      window.removeEventListener('storage', changed);
      window.removeEventListener('coc-mcp-grants', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [host, id, project, session?.mode, session?.external]);
  return !!id && active === id;
}
export function SharedConversation({
  host,
  session,
}: {
  host: string;
  session: Session;
}) {
  const [snapshot, setSnapshot] = useState<any>(),
    [text, setText] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [chunks, setChunks] = useState<Record<number, ContentChunk>>({});
  const [reading, setReading] = useState<Record<number, boolean>>({});
  async function readContent(seq: number, offset: number, revision: number) {
    setReading((r) => ({ ...r, [seq]: true }));
    try {
      const result = await api('/sessions/' + session.id + '/history', {
        operation: 'content',
        seq,
        offset,
        revision,
      });
      setChunks((rows) => ({
        ...rows,
        [seq]: {
          ...result,
          text:
            (offset && rows[seq]?.revision === revision ? rows[seq].text : '') +
            result.text,
        },
      }));
    } catch (e) {
      setError(String(e));
    } finally {
      setReading((r) => ({ ...r, [seq]: false }));
    }
  }
  const [draftRequest, setDraftRequest] = useState(() => crypto.randomUUID());
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        if (!document.hidden)
          setSnapshot(
            await api(
              '/sessions/' + session.id + '/snapshot?historyVersion=2',
              undefined,
              controller.signal,
            ),
          );
      } catch (e) {
        if (!controller.signal.aborted) setError(String(e));
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 1500);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [session.id]);
  async function act(name: string, args: Record<string, unknown>) {
    setBusy(true);
    setError('');
    try {
      await api('/hosts/' + host + '/shared-session', {
        name,
        args: { sessionId: session.id, ...args },
      });
      if (name === 'send_message') {
        setText('');
        setDraftRequest(crypto.randomUUID());
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="messages" role="log">
        <ConversationView
          events={snapshot?.history?.events || []}
          chunks={chunks}
          reading={reading}
          onRead={(seq, offset, revision) =>
            void readContent(seq, offset, revision)
          }
        />
      </div>
      {snapshot?.approvals.map((a: any) => (
        <div key={a.approvalId}>
          <strong>{a.method}</strong>
          <pre>{JSON.stringify(a.params, null, 2)}</pre>
          {[true, false].map((allow) => (
            <button
              key={String(allow)}
              disabled={busy || a.submitted || a.unsupported}
              onClick={() =>
                void act('answer_approval', {
                  approvalId: a.approvalId,
                  approvalVersion: a.approvalVersion,
                  runtimeId: a.runtimeId,
                  allow,
                  requestId: crypto.randomUUID(),
                })
              }
            >
              {allow ? '允许本次' : '拒绝本次'}
            </button>
          ))}
        </div>
      ))}
      {error && <p role="alert">{error}</p>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim() && !busy)
            void act('send_message', { text, requestId: draftRequest });
        }}
      >
        <label>
          任务内容
          <textarea
            aria-label="任务内容"
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setDraftRequest(crypto.randomUUID());
            }}
          />
        </label>
        <button disabled={busy || !text.trim()}>发送</button>
      </form>
    </>
  );
}
