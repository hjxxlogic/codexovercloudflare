import { useState, useEffect } from 'react';
import { McpAccess } from './mcp-access.tsx';
import { api } from './api.ts';
import type { Session } from '../../../packages/protocol/src/index.ts';

type Level = 'none' | 'read' | 'write';
type Rules = {
  create: boolean;
  default: Level;
  sessions: Record<string, Level>;
};
type Grant = {
  id: string;
  name: string;
  revision: string;
  ask?: boolean;
  projects: Record<string, Rules>;
};
const empty = (): Grant => ({
  id: crypto.randomUUID(),
  name: '',
  revision: '',
  projects: {},
});
const labels = { none: '无权访问', read: '只读', write: '可交互' };
function LevelSelect({
  label,
  value,
  onChange,
  inherit = false,
}: {
  label: string;
  value: string;
  onChange: (level: string) => void;
  inherit?: boolean;
}) {
  return (
    <label>
      {label}
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {inherit && <option value="">使用项目规则</option>}
        {Object.entries(labels).map(([id, text]) => (
          <option key={id} value={id}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
}

async function readGrants(path: string): Promise<Grant[]> {
  const rows = await api(path);
  if (!Array.isArray(rows)) throw new Error('无法读取 MCP 协作者列表。');
  return rows;
}

export function Collaborators({
  host,
  projects,
  sessions,
  current,
}: {
  host: string;
  projects: { id: string; name: string }[];
  sessions: Session[];
  current?: Session;
}) {
  const request = new URLSearchParams(location.search).get('mcp_request');
  const [open, setOpen] = useState(!!request);
  const [loaded, setLoaded] = useState(false);
  const [directory, setDirectory] = useState<Session[]>([]);
  const [grants, setGrants] = useState<Grant[]>([]);
  const [grant, setGrant] = useState<Grant>(empty);
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState('');
  const gateway = location.origin;
  const [client, setClient] = useState<{
    client: string;
    redirectUri: string;
  }>();
  const [projectId, setProjectId] = useState(
    current?.projectId || projects[0]?.id || '',
  );
  const path = '/hosts/' + host + '/collaborators';
  const selectedProject = projectId || projects[0]?.id || '';
  const rule = grant.projects[selectedProject];
  const clean =
    !!grant.revision &&
    JSON.stringify(grant) ===
      JSON.stringify(grants.find((g) => g.id === grant.id));
  const visibleSessions = new Map(
    sessions
      .concat(directory)
      .concat(current ? [current] : [])
      .filter(
        (s) =>
          s.projectId === selectedProject && s.mode === 'web' && !s.external,
      )
      .map((s) => [s.id, s.title || s.id]),
  );
  for (const id of Object.keys(rule?.sessions ?? {}))
    if (!visibleSessions.has(id)) visibleSessions.set(id, id);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoaded(false);
    readGrants(path)
      .then((rows) => {
        if (active) {
          setLoaded(true);
          setGrants(rows);
          setGrant(rows[0] || empty());
        }
      })
      .catch((e) => {
        if (active) setMessage(String(e));
      });
    if (request)
      api('/mcp-consent/' + encodeURIComponent(request))
        .then((info) => {
          if (active) setClient(info);
        })
        .catch((e) => {
          if (active) setMessage(String(e));
        });
    return () => {
      active = false;
    };
  }, [path, open, request]);
  useEffect(() => {
    setDirectory([]);
    if (!open || !selectedProject) return;
    const controller = new AbortController();
    async function load() {
      let cursor = '';
      do {
        const query = new URLSearchParams({
          hostId: host,
          projectId: selectedProject,
          paged: 'true',
          cursor,
        });
        const page = await api(
          '/sessions?' + query,
          undefined,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setDirectory((rows) => rows.concat(page.data));
        cursor = page.nextCursor;
      } while (cursor);
    }
    load().catch((e) => {
      if (!controller.signal.aborted) setMessage(String(e));
    });
    return () => controller.abort();
  }, [host, open, selectedProject]);
  function updateRule(next?: Rules) {
    const updated = { ...grant.projects };
    if (next) updated[selectedProject] = next;
    else delete updated[selectedProject];
    setGrant({ ...grant, projects: updated });
  }
  function act(fn: () => Promise<void>) {
    setBusy(true);
    setMessage('');

    void fn()
      .catch((e) => setMessage(String(e)))
      .finally(() => setBusy(false));
  }
  async function save(remove = false) {
    const result = await api(path, {
      ...grant,
      operation: remove ? 'remove' : 'save',
    });
    const rows = await readGrants(path);
    setGrants(rows);
    setGrant(remove ? rows[0] || empty() : result);
    localStorage.setItem('coc-mcp-grants', crypto.randomUUID());
    window.dispatchEvent(new Event('coc-mcp-grants'));
    setMessage(remove ? '授权已撤销' : '权限已保存');
  }
  async function decide(approve: boolean, ask = false) {
    const response = await fetch('/authorize', {
      method: 'POST',
      headers: { Accept: 'application/json', 'X-CoC-Consent': '1' },
      body: new URLSearchParams({
        request: request || '',
        host,
        decision: approve ? 'approve' : 'deny',
        id: grant.id,
        mode: ask ? 'ask' : 'existing',
      }),
    });
    const result = (await response.json()) as {
      redirectTo: string;
      error?: { message?: string };
    };
    if (!response.ok) throw Error(result.error?.message || 'OAuth 授权失败');
    location.assign(result.redirectTo);
  }
  return (
    <>
      {!request && (
        <McpAccess
          key={host}
          host={host}
          projects={projects}
          sessions={sessions}
          manage={open}
        />
      )}
      <details
        className="mcp-grants"
        open={open}
        onToggle={(e) => {
          setOpen(e.currentTarget.open);
        }}
      >
        <summary>MCP 协作者{request ? ' · OAuth 授权' : ''}</summary>
        {open && (
          <fieldset disabled={busy || !loaded}>
            {gateway && (
              <p>
                MCP URL <code>{gateway}/mcp</code>
              </p>
            )}
            {client && (
              <p>
                <strong>{client.client}</strong>{' '}
                请求访问下方选中的协作者权限。回调地址{' '}
                <code>{client.redirectUri}</code>
              </p>
            )}
            {client && (
              <button
                type="button"
                onClick={() => act(() => decide(true, true))}
              >
                连接并在访问时询问
              </button>
            )}
            <label>
              协作者
              <select
                value={grant.id}
                onChange={(e) => {
                  setGrant(
                    grants.find((g) => g.id === e.target.value) || empty(),
                  );

                  setMessage('');
                }}
              >
                {grants.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
                <option value={grant.revision ? '' : grant.id}>
                  新建协作者
                </option>
              </select>
            </label>
            <label>
              名称
              <input
                maxLength={100}
                value={grant.name}
                onChange={(e) => setGrant({ ...grant, name: e.target.value })}
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={!!grant.ask}
                onChange={(e) => setGrant({ ...grant, ask: e.target.checked })}
              />
              未预授权的访问在 CW 询问
            </label>
            {grants.find((g) => g.id === grant.id)?.ask && !grant.ask && (
              <p>保存后将撤销此协作者通过访问请求获得的权限。</p>
            )}
            <p>
              授权项目：
              {Object.entries(grant.projects)
                .map(
                  ([id, r]) =>
                    (projects.find((p) => p.id === id)?.name || id) +
                    '（' +
                    labels[r.default] +
                    (r.create ? '，可新建' : '') +
                    '，' +
                    Object.keys(r.sessions).length +
                    ' 项会话覆盖）',
                )
                .join('、') || '无'}
            </p>
            <label>
              编辑项目
              <select
                value={selectedProject}
                onChange={(e) => setProjectId(e.target.value)}
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            {selectedProject && (
              <label>
                <input
                  type="checkbox"
                  checked={!!rule}
                  onChange={(e) =>
                    updateRule(
                      e.target.checked
                        ? { default: 'none', create: false, sessions: {} }
                        : undefined,
                    )
                  }
                />
                允许访问此项目
              </label>
            )}
            {rule && (
              <>
                <LevelSelect
                  label="已有及今后的会话"
                  value={rule.default}
                  onChange={(v) => updateRule({ ...rule, default: v as Level })}
                />
                <label>
                  <input
                    type="checkbox"
                    checked={rule.create}
                    onChange={(e) =>
                      updateRule({ ...rule, create: e.target.checked })
                    }
                  />
                  允许新建会话并参与自己创建的会话
                </label>
                {Array.from(visibleSessions, ([id, title]) => (
                  <LevelSelect
                    key={id}
                    label={title}
                    inherit
                    value={rule.sessions[id] || ''}
                    onChange={(v) => {
                      const overrides = { ...rule.sessions };
                      if (v) overrides[id] = v as Level;
                      else delete overrides[id];
                      updateRule({ ...rule, sessions: overrides });
                    }}
                  />
                ))}
              </>
            )}
            <button
              type="button"
              disabled={!grant.name.trim() || clean}
              onClick={() => act(() => save())}
            >
              保存权限
            </button>
            {grant.revision && (
              <button type="button" onClick={() => act(() => save(true))}>
                撤销协作者
              </button>
            )}
            {client && (
              <>
                <button
                  type="button"
                  disabled={!clean}
                  onClick={() => act(() => decide(true))}
                >
                  允许此客户端访问
                </button>
                <button type="button" onClick={() => act(() => decide(false))}>
                  拒绝
                </button>
              </>
            )}
            {message && <p role="status">{message}</p>}
          </fieldset>
        )}
      </details>
    </>
  );
}
