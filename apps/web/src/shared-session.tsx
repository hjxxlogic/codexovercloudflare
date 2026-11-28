import { SessionComposer } from './session-composer.tsx';
import { t } from './i18n.ts';
import { useEffect, useRef, useState } from 'react';
import { api } from './api.ts';
import { ConversationView, type ContentChunk } from './conversation.tsx';
import type {
  Session,
  Event as SessionEvent,
} from '../../../packages/protocol/src/index.ts';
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
export function sharedComposerCommand(
  host: string,
  sessionId: string,
  command: Record<string, unknown>,
) {
  return api('/hosts/' + host + '/shared-session', {
    name: 'composer',
    args: { sessionId, command },
  });
}
export function SharedConversation({
  host,
  session,
  online,
  text,
  selectedModel,
  draftReady,
  onChange,
  openModels,
  onSnapshot,
  onSent,
}: {
  host: string;
  session: Session;
  online: boolean;
  text: string;
  selectedModel: string;
  draftReady: boolean;
  onChange: (value: string) => void;
  openModels: () => void;
  onSnapshot: (session: Session) => void;
  onSent: (text: string) => void;
}) {
  const [snapshot, setSnapshot] = useState<{
      session: Session;
      history: {
        events: SessionEvent[];
      };
      approvals: any[];
    }>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const sending = useRef(false);
  const mounted = useRef(false);
  const original = useRef<
    { text: string; model: string; id: string } | undefined
  >(undefined);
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

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        if (!document.hidden) {
          const data = await api(
            '/sessions/' + session.id + '/snapshot?historyVersion=2',
            undefined,
            controller.signal,
          );
          if (!controller.signal.aborted) {
            setSnapshot(data);
            onSnapshot(data.session);
          }
        }
      } catch (e) {
        if (!controller.signal.aborted) setError(String(e));
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 1500);
      }
    }
    void refresh();
    return () => {
      mounted.current = false;
      controller.abort();
      clearTimeout(timer);
    };
  }, [session.id, onSnapshot]);
  async function act(name: string, args: Record<string, unknown>) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      await api('/hosts/' + host + '/shared-session', {
        name,
        args: { sessionId: session.id, ...args },
      });
      if (mounted.current && name === 'send_message') {
        onSent(String(args.text));
        original.current = undefined;
      }
    } catch (e) {
      if (mounted.current) setError(String(e));
    } finally {
      sending.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  const live = snapshot?.session ?? session;
  const ready = online && !!snapshot && live.state === 'ready';
  function submit() {
    if (text.trim() === '/model') {
      openModels();
      onChange('');
      return;
    }
    if (!ready || busy || !text.trim()) return;
    if (
      original.current?.text !== text ||
      original.current?.model !== selectedModel
    ) {
      original.current = {
        text,
        model: selectedModel,
        id: crypto.randomUUID(),
      };
    }
    void act('send_message', {
      text,
      requestId: original.current.id,
      ...(selectedModel ? { model: selectedModel } : {}),
    });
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
      <SessionComposer
        selected={live}
        text={text}
        selectedModel={selectedModel}
        ready={ready}
        online={online}
        busy={live.running}
        pending={busy}
        status={online ? t('正在连接') : t('服务器离线 · 只读缓存')}
        draftReady={draftReady}
        sendDisabled={!ready || busy}
        onChange={onChange}
        onSubmit={submit}
        openModels={openModels}
        onInterrupt={() => {
          if (!live.activeTask) {
            setError(t('尚未取得任务身份，请刷新状态后再停止。'));
            return;
          }
          void act('composer', {
            command: {
              action: 'interrupt',
              requestId: crypto.randomUUID(),
              target: live.activeTask,
            },
          });
        }}
        setAutoApproval={async (enabled) => {
          const result = await sharedComposerCommand(host, session.id, {
            action: 'autoApproval',
            requestId: crypto.randomUUID(),
            enabled,
          });
          if (result.autoApproval !== enabled)
            throw Error(t('自动批准设置未确认，请重新连接核对。'));
          setSnapshot(
            (s) =>
              s && { ...s, session: { ...s.session, autoApproval: enabled } },
          );
        }}
      />
    </>
  );
}
