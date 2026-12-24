import { useEffect, useState } from 'react';
import { api } from './api.ts';
import type { AccessDecision } from '../../relay/src/mcp-access.ts';
type Row = AccessDecision & { grantId: string; name: string };
export const projectNotice =
  '授权一次后，协作者可访问此项目所有普通网页会话、创建会话、发送消息、读写文件并在 Codex 沙箱执行任意 Python 代码，直至撤销。沙箱可能允许读取项目外文件。';
async function readAccess(path: string, signal?: AbortSignal): Promise<Row[]> {
  const rows = await api(path, undefined, signal);
  if (!Array.isArray(rows)) throw new Error('无法读取 MCP 访问请求列表。');
  return rows;
}

export type McpProject = { id: string; name: string; path?: string };
export function ProjectIdentity({
  projects,
  id,
}: {
  projects: McpProject[];
  id: string;
}) {
  const project = projects.find((p) => p.id === id);
  return (
    <div className="mcp-info">
      <strong>{project?.name ?? '当前项目列表中未找到'}</strong>
      <div>
        项目 ID <code>{id}</code>
      </div>
      {project?.path && (
        <div>
          路径 <code>{project.path}</code>
        </div>
      )}
    </div>
  );
}
export function McpAccess({
  host,
  request,
  manage = false,
  projects = [],
  onApproved,
  onOpen,
}: {
  host: string;
  request?: string;
  manage?: boolean;
  projects?: McpProject[];
  onOpen?: () => void;
  onApproved?: () => void;
}) {
  const [choices, setChoices] = useState<Record<string, string>>({});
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
      await api(path, {
        id: row.id,
        grantId: row.grantId,
        decision,
        projectId: row.projectId ?? choices[row.id],
      });
      if (decision === 'approve') onApproved?.();
      localStorage.setItem('coc-mcp-grants', crypto.randomUUID());
      window.dispatchEvent(new Event('coc-mcp-grants'));
      setRows(await readAccess(path));
      setMessage(
        decision === 'deny'
          ? '已拒绝请求'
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
  if (onOpen)
    return <button onClick={onOpen}>MCP 访问请求（{visible.length}）</button>;
  return (
    <section className="mcp-access" aria-label="MCP 访问请求">
      <h3>MCP 访问请求</h3>
      {visible.map((row) => (
        <fieldset key={row.id} disabled={busy}>
          <legend>{row.name}</legend>
          <p>{projectNotice}</p>
          <div>
            协作者 ID <code>{row.grantId}</code>
          </div>
          {(row.projectId || choices[row.id]) && (
            <ProjectIdentity
              projects={projects}
              id={row.projectId || choices[row.id]}
            />
          )}
          {!row.projectId && (
            <label>
              选择授权项目
              <select
                value={choices[row.id] ?? ''}
                onChange={(e) =>
                  setChoices({ ...choices, [row.id]: e.target.value })
                }
              >
                <option value="">请选择项目</option>
                {projects.map((p) => (
                  <option value={p.id} key={p.id}>
                    {p.name}（{p.id}）
                  </option>
                ))}
              </select>
            </label>
          )}
          <button
            disabled={!row.projectId && !choices[row.id]}
            onClick={() => void decide(row, 'approve')}
          >
            授权此项目
          </button>
          <button onClick={() => void decide(row, 'deny')}>拒绝请求</button>
        </fieldset>
      ))}
      {loaded && request && !visible.length && !message && (
        <p>请求已处理、已过期或属于其他账号。</p>
      )}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
