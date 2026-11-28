import { useEffect, useState } from 'react';
import { api } from './api.ts';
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
export function sharedComposerCommand(
  host: string,
  sessionId: string,
  command: Record<string, unknown>,
) {
  const { action, ...args } = command;
  const name =
    action === 'prompt' || action === 'enqueue'
      ? 'send_message'
      : action === 'approval'
        ? 'answer_approval'
        : 'composer';
  return api('/hosts/' + host + '/shared-session', {
    name,
    args: name === 'composer' ? { sessionId, command } : { sessionId, ...args },
  });
}
