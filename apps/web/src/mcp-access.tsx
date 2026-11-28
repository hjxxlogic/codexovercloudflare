import { useEffect, useState } from 'react';
import { api } from './api.ts';
import type { AccessDecision } from '../../relay/src/mcp-access.ts';
type Row = AccessDecision & { grantId: string; name: string };
const actions = {
  projects: '查看此主机所有项目的名称和 ID',
  sessions: '查看此项目的网页会话列表',
  create: '在此项目新建会话并读写自己创建的会话',
  read: '读取此会话的历史和审批状态',
  write: '读取此会话并发送消息',
};
async function readAccess(path: string, signal?: AbortSignal): Promise<Row[]> {
  const rows = await api(path, undefined, signal);
  if (!Array.isArray(rows)) throw new Error('无法读取 MCP 访问请求列表。');
  return rows;
}

export function McpAccess({
  host,
  request,
  manage = false,
  projects = [],
  sessions = [],
}: {
  host: string;
  request?: string;
  manage?: boolean;
  projects?: { id: string; name: string }[];
  sessions?: { id: string; title?: string }[];
}) {
  const path = '/hosts/' + host + '/mcp-access';
  const [rows, setRows] = useState<Row[]>([]),
    [loaded, setLoaded] = useState(false),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        if (!document.hidden) {
          const result = await readAccess(path, controller.signal);
          if (!controller.signal.aborted) {
            setRows(result);
            setLoaded(true);
          }
        }
      } catch (e) {
        if (!controller.signal.aborted && (manage || request))
          setMessage(String(e));
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 5000);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [path, manage, request]);
  async function decide(row: Row, decision: string) {
    setBusy(true);
    try {
      await api(path, { id: row.id, grantId: row.grantId, decision });
      localStorage.setItem('coc-mcp-grants', crypto.randomUUID());
      window.dispatchEvent(new Event('coc-mcp-grants'));
      setRows(await readAccess(path));
      setMessage(
        decision === 'deny'
          ? '已拒绝请求'
          : decision === 'revoke'
            ? '已撤销授权'
            : '已允许，请返回 MCP 客户端重试原操作',
      );
    } catch (e) {
      setMessage(String(e));
    } finally {
      setBusy(false);
    }
  }
  const visible = rows.filter((row) =>
    request ? row.id === request : manage || row.state === 'pending',
  );
  if (!visible.length && !request && !message) return null;
  return (
    <section className="mcp-access" aria-label="MCP 访问请求">
      <h3>MCP 访问请求</h3>
      {visible.map((row) => (
        <fieldset key={row.id} disabled={busy}>
          <legend>{row.name}</legend>
          <p>{actions[row.action]}</p>
          {row.projectId && (
            <p>
              项目 {projects.find((p) => p.id === row.projectId)?.name}{' '}
              <code>{row.projectId}</code>
            </p>
          )}
          {row.sessionId && (
            <p>
              会话 {sessions.find((s) => s.id === row.sessionId)?.title}{' '}
              <code>{row.sessionId}</code>
            </p>
          )}
          {row.state === 'pending' ? (
            <>
              <button onClick={() => void decide(row, 'temporary')}>
                临时允许（15 分钟）
              </button>
              <button onClick={() => void decide(row, 'permanent')}>
                永久允许
              </button>
              <button onClick={() => void decide(row, 'deny')}>拒绝请求</button>
            </>
          ) : (
            <>
              <p>
                {row.expires
                  ? '有效至 ' + new Date(row.expires).toLocaleString()
                  : '已永久允许'}
              </p>
              <button onClick={() => void decide(row, 'revoke')}>
                撤销此权限
              </button>
            </>
          )}
        </fieldset>
      ))}
      {loaded && request && !visible.length && !message && (
        <p>请求已处理、已过期或属于其他账号。</p>
      )}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
