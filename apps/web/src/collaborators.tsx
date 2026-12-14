import { useState, useEffect } from 'react';
import { McpAccess, projectNotice } from './mcp-access.tsx';
import { api } from './api.ts';
import type { Session } from '../../../packages/protocol/src/index.ts';

type Grant = {
  id: string;
  name: string;
  revision: string;
  ask?: boolean;
  projects: Record<string, true>;
};
const empty = (): Grant => ({
  id: crypto.randomUUID(),
  name: '',
  revision: '',
  projects: {},
});
async function readGrants(path: string): Promise<Grant[]> {
  const rows = await api(path);
  if (!Array.isArray(rows)) throw new Error('无法读取 MCP 协作者列表。');
  return rows;
}

export function Collaborators({
  host,
  projects,
  current,
  targetGrant,
}: {
  host: string;
  projects: { id: string; name: string }[];
  current?: Session;
  targetGrant?: string;
}) {
  const request =
    !targetGrant && new URLSearchParams(location.search).get('mcp_request');
  const [open, setOpen] = useState(!!request || !!targetGrant);
  const [loaded, setLoaded] = useState(false);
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
    targetGrant ? '' : current?.projectId || projects[0]?.id || '',
  );
  const path = '/hosts/' + host + '/collaborators';
  const selectedProject = targetGrant
    ? projectId
    : projectId || projects[0]?.id || '';
  const rule = grant.projects[selectedProject] === true;
  const clean =
    !!grant.revision &&
    JSON.stringify(grant) ===
      JSON.stringify(grants.find((g) => g.id === grant.id));
  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoaded(false);
    readGrants(path)
      .then((rows) => {
        if (active) {
          const selected = targetGrant
            ? rows.find((row) => row.id === targetGrant)
            : rows[0];
          if (targetGrant && !selected) {
            setMessage(
              '当前账号找不到此协作者。请使用原授权账号登录，或重新连接 MCP。',
            );
            return;
          }
          setLoaded(true);
          setGrants(rows);
          setGrant(selected || empty());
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
  }, [path, open, request, targetGrant]);
  function updateRule(next: boolean) {
    const updated = { ...grant.projects };
    if (next) updated[selectedProject] = true;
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
    setMessage(
      remove
        ? '授权已撤销'
        : targetGrant
          ? '权限已保存，请返回原 MCP 连接重试 list_projects'
          : '权限已保存',
    );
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
      {!request && !targetGrant && (
        <McpAccess
          key={host}
          host={host}
          projects={projects}
          onApproved={() => {
            void readGrants(path)
              .then((rows) => {
                setGrants(rows);
                setGrant(rows.find((row) => row.id === grant.id) ?? grant);
              })
              .catch((e) => setMessage(String(e)));
          }}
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
            {targetGrant ? (
              <p>
                协作者 {loaded && grant.name} <code>{targetGrant}</code>
              </p>
            ) : (
              <>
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
                    onChange={(e) =>
                      setGrant({ ...grant, name: e.target.value })
                    }
                  />
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={!!grant.ask}
                    onChange={(e) =>
                      setGrant({ ...grant, ask: e.target.checked })
                    }
                  />
                  未预授权的访问在 CW 询问
                </label>
                {grants.find((g) => g.id === grant.id)?.ask && !grant.ask && (
                  <p>
                    关闭询问后，已授权的项目仍可访问。如需撤销，请取消勾选项目并保存。
                  </p>
                )}
              </>
            )}
            <p>
              已授权项目{' '}
              {Object.keys(grant.projects)
                .map((id) => projects.find((p) => p.id === id)?.name || id)
                .join('、') || '无'}
            </p>
            <p>{projectNotice}</p>
            <label>
              编辑项目
              <select
                value={selectedProject}
                onChange={(e) => setProjectId(e.target.value)}
              >
                {targetGrant && <option value="">请选择要授权的项目</option>}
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
                  onChange={(e) => updateRule(e.target.checked)}
                />
                允许访问此项目
              </label>
            )}
            <button
              type="button"
              disabled={!grant.name.trim() || clean}
              onClick={() => act(() => save())}
            >
              保存权限
            </button>
            {!targetGrant && grant.revision && (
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
