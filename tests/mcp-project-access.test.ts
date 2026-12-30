import { it, expect, vi } from 'vitest';
import { MemoryStorage } from './helpers/do-state.ts';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}));
vi.mock('../apps/relay/src/mcp-endpoint.ts', () => ({
  openEndpoint: async () => ({ close() {} }),
  endpointCall: async (_channel: unknown, path: string) => {
    if (path === '/hosts/h/projects')
      return [
        { id: 'p', name: 'Project' },
        { id: 'secret', name: 'Private project' },
      ];
    if (path === '/hosts/h/probe') return { operationInstance: 'stable' };
    throw new Error('Unexpected Agent call');
  },
}));
import { CollaborationDO } from '../apps/relay/src/collaboration.ts';

it('lets a legacy OAuth grant recover without silently broadening its access', async () => {
  const storage = new MemoryStorage();
  const service = new CollaborationDO(
    { storage } as unknown as DurableObjectState,
    {} as never,
  );
  const legacy = {
    id: 'old',
    generation: 'gen',
    revision: 'rev',
    name: 'old',
    ask: false,
    projects: { p: { default: 'read', create: false, sessions: {} } },
  };
  await storage.put('grant:old', legacy);
  const call = async (path: string, data: unknown) => {
    const resp = await service.fetch(
      new Request('https://internal' + path, {
        method: 'POST',
        body: JSON.stringify({
          auth: { role: 'web', hostId: 'h' },
          ...(data as object),
        }),
      }),
    );
    return (await resp.json()) as any;
  };
  const tool = (name: string, args = {}) =>
    call('/tool', {
      name,
      args,
      clientId: 'client-1',
      delegation: { id: 'old', generation: 'gen', clientName: 'Devin' },
    });
  expect((await tool('list_sessions', { projectId: 'p' })).error.code).toBe(
    'FORBIDDEN',
  );
  expect(await tool('list_projects')).toEqual({
    code: 'PROJECT_AUTHORIZATION_REQUIRED',
    reason: 'legacy',
  });
  const [editable] = await call('/manage', {});
  expect(editable.projects).toEqual({});
  expect(editable.revision).toBe('rev');
  expect(editable.lastCall).toEqual({
    at: expect.any(Number),
    tool: 'list_projects',
    clientId: 'client-1',
    clientName: 'Devin',
  });
  await call('/tool', {
    name: 'list_sessions',
    clientId: 'wrong',
    delegation: { id: 'old', generation: 'revoked' },
  });
  expect(await call('/manage', {})).toEqual([editable]);
  const saved = await call('/manage', {
    input: {
      ...editable,
      lastCall: { tool: 'spoofed' },
      operation: 'save',
      projects: { p: true },
    },
  });
  expect(saved.generation).toBe('gen');
  expect(saved.lastCall).toEqual(editable.lastCall);
  const stale = await call('/manage', {
    input: { ...legacy, operation: 'save', revision: saved.revision },
  });
  expect(stale.error.code).toBe('INVALID_REQUEST');
  expect(stale.error.message).toContain('刷新');
  expect(await call('/manage', {})).toEqual([saved]);
  expect(await tool('list_projects')).toEqual({
    instance: 'stable',
    projects: [{ id: 'p', name: 'Project' }],
  });
  await call('/manage', {
    input: { ...saved, operation: 'save', projects: { secretRemoved: true } },
  });
  expect(await tool('list_projects')).toEqual({
    code: 'PROJECT_AUTHORIZATION_REQUIRED',
    reason: 'unavailable',
  });
});

vi.mock('@cloudflare/workers-oauth-provider', () => ({
  AuthorizationError: class extends Error {},
  OAuthAuthorizationServer: class {
    getOAuthApi() {
      return {};
    }
    async validateToken() {
      return {
        userId: 'account',
        props: {
          parent: 'credential',
          host: 'h',
          id: 'old',
          generation: 'gen',
        },
      };
    }
  },
}));
import { mcpRoute } from '../apps/relay/src/mcp.ts';
import type { Env } from '../apps/relay/src/common.ts';

it('checks the OAuth subject and prevents owner fallback before accessing the collaborator store', async () => {
  const auth = {
    role: 'web',
    accountId: 'other',
    hash: 'credential',
    hostId: 'h',
  };
  const find = vi.fn((key: string) => key);
  const env = {
    REGISTRY: {
      idFromName: () => '',
      get: () => ({ fetch: async () => Response.json(auth) }),
    },
    COLLABORATION: {
      idFromName: find,
      get: () => ({
        fetch: async () =>
          Response.json(
            { error: { code: 'FORBIDDEN', message: 'No project permission' } },
            { status: 403 },
          ),
      }),
    },
  } as unknown as Env;
  async function run() {
    const response = await mcpRoute(
      new Request('https://mock/mcp', {
        method: 'POST',
        headers: { authorization: 'Bearer mock' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'list_projects' },
        }),
      }),
      env,
      {} as ExecutionContext,
      vi.fn(),
    );
    const { result } = (await response.json()) as any;
    expect(result.structuredContent.error_code).toBe('FORBIDDEN');
    expect(JSON.parse(result.content[0].text).code).toBe('FORBIDDEN');
  }
  await run();
  auth.accountId = 'account';
  auth.role = 'owner';
  await run();
  expect(find).not.toHaveBeenCalled();
  auth.role = 'web';
  await run();
  expect(find).toHaveBeenCalledWith(JSON.stringify(['h', 'account']));
});

it('binds transfer secrets to the issuing origin and expires them before opening another channel', async () => {
  const storage = new MemoryStorage();
  const service = new CollaborationDO(
    { storage, id: 'a'.repeat(64) } as unknown as DurableObjectState,
    {} as never,
  );
  const grant = {
    id: 'g',
    generation: 'gen',
    revision: 'r',
    projects: { p: true },
  };
  await storage.put('grant:g', grant);
  const response = await service.fetch(
    new Request('https://internal/tool', {
      method: 'POST',
      body: JSON.stringify({
        auth: { role: 'web', hostId: 'h', hash: 'parent' },
        origin: 'https://files.example',
        delegation: grant,
        name: 'write_file',
        args: {
          action: 'url',
          path: 'output',
          projectId: 'p',
          requestId: 'original',
          instance: 'stable',
          overwrite: false,
        },
      }),
    }),
  );
  const { upload_url, expires_at } = (await response.json()) as any;
  const url = new URL(upload_url);
  expect(JSON.stringify([...storage.values])).not.toContain(
    url.searchParams.get('key'),
  );
  url.hostname = 'another.example';
  expect((await service.fetch(new Request(url))).status).toBe(410);
  url.hostname = 'files.example';
  url.searchParams.set('key', 'invalid');
  expect((await service.fetch(new Request(url))).status).toBe(410);
  const clock = vi
    .spyOn(Date, 'now')
    .mockReturnValue(Date.parse(expires_at) + 1);
  try {
    expect(
      (await service.fetch(new Request(upload_url, { method: 'HEAD' }))).status,
    ).toBe(410);
    await service.alarm();
    expect((await storage.list({ prefix: 'file:' })).size).toBe(0);
  } finally {
    clock.mockRestore();
  }
});
