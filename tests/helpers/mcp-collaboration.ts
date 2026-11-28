import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, type Page } from '@playwright/test';

export async function checkCollaboration(
  page: Page,
  gateway: string,
  host: string,
  sessionId: string,
  manage: (data: any) => Promise<any>,
) {
  const resource = gateway + '/mcp';
  const denied = await fetch(resource);
  assert.equal(denied.status, 401);
  const metadata = new URL(
    denied.headers
      .get('www-authenticate')!
      .match(/resource_metadata="([^"]+)"/)![1],
  );
  assert.equal(
    ((await (await fetch(metadata)).json()) as any).resource,
    resource,
  );
  const auth: any = await (
    await fetch(gateway + '/.well-known/oauth-authorization-server')
  ).json();
  const redirect = gateway + '/test-callback';
  const registration: any = await (
    await fetch(auth.registration_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'MCP regression',
        redirect_uris: [redirect],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    })
  ).json();
  assert(registration.client_id);
  const verifier = randomBytes(32).toString('base64url');
  const params = new URLSearchParams({
    client_id: registration.client_id,
    redirect_uri: redirect,
    response_type: 'code',
    resource,
    state: 'sample-state',
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  const consent = await page.context().newPage();
  await consent.goto(auth.authorization_endpoint + '?' + params);
  await consent.getByLabel('授权主机').selectOption(host);
  await consent.getByText('MCP regression', { exact: true }).waitFor();
  await consent.getByLabel('名称', { exact: true }).fill('测试协作者');
  await consent.getByLabel('允许访问此项目').check();
  await consent.getByLabel('允许新建会话并参与自己创建的会话').check();
  await consent.getByLabel('已有及今后的会话').selectOption('write');
  await consent.getByRole('button', { name: '保存权限' }).click();
  await consent.getByRole('button', { name: '允许此客户端访问' }).click();
  await consent
    .waitForURL(redirect + '?**', { timeout: 8000 })
    .catch(async () => {
      throw new Error(
        'Consent callback failed: ' +
          (await consent.locator('body').innerText()).slice(0, 220),
      );
    });
  const callback = new URL(consent.url());
  assert.equal(callback.searchParams.get('state'), 'sample-state');
  await consent.close();
  const exchange = async (fields: Record<string, string>) =>
    fetch(auth.token_endpoint, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: registration.client_id,
        resource,
        ...fields,
      }),
    });
  const original = {
    grant_type: 'authorization_code',
    redirect_uri: redirect,
    code: callback.searchParams.get('code')!,
    code_verifier: verifier,
  };
  assert.equal(
    (await exchange({ ...original, code_verifier: 'wrong' })).status,
    400,
  );
  const result = await exchange(original);
  assert.equal(result.status, 200);
  const first: any = await result.json();
  const refresh = {
    grant_type: 'refresh_token',
    refresh_token: first.refresh_token,
  };
  const second: any = await (await exchange(refresh)).json();
  assert(second.access_token);
  const client = new Client({ name: 'regression', version: '1' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(resource), {
        requestInit: {
          headers: { Authorization: 'Bearer ' + second.access_token },
        },
      }),
    );
    assert(
      (await client.listTools()).tools.some((t) => t.name === 'send_message'),
    );
    async function tool(
      name: string,
      args: Record<string, unknown> = {},
      error = false,
    ) {
      const response = await client.callTool({ name, arguments: args });
      const value = JSON.parse(
        (response.content as { text: string }[])[0].text,
      );
      assert.equal(Boolean(response.isError), error, JSON.stringify(value));
      return value;
    }
    const catalog = await tool('list_projects');
    assert.deepEqual(
      catalog.projects.map((p: any) => p.id),
      ['project'],
    );
    const write = { instance: catalog.instance, requestId: randomUUID() };
    const args = { sessionId, text: 'MCP shared message', ...write };
    assert.deepEqual(
      await tool('send_message', args),
      await tool('send_message', args),
    );
    await page.getByText('echo: MCP shared message', { exact: true }).waitFor();
    await page.getByLabel('任务内容').fill('human shared message');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await page
      .getByText('echo: human shared message', { exact: true })
      .waitFor();
    const workspace = page.url();
    await page.goto('about:blank');
    await tool('send_message', {
      sessionId,
      text: 'approval after disconnect',
      instance: write.instance,
      requestId: randomUUID(),
    });
    await expect
      .poll(
        async () =>
          (await tool('read_updates', { sessionId })).waitingForApproval,
      )
      .toBe(true);
    await page.goto(workspace);
    await page.getByRole('button', { name: '允许本次', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await tool('read_updates', { sessionId })).waitingForApproval,
      )
      .toBe(false);
    const create = {
      projectId: 'project',
      ...write,
      requestId: randomUUID(),
      text: 'approval from MCP',
    };
    const started = await tool('start_session', create);
    assert.deepEqual(await tool('start_session', create), started);
    await expect
      .poll(
        async () =>
          (await tool('read_updates', { sessionId: started.id }))
            .waitingForApproval,
      )
      .toBe(true);
    const [grant] = await manage({});
    const rules = grant.projects.project;
    rules.default = 'none';
    rules.create = false;
    rules.sessions[sessionId] = 'read';
    const changed = await manage({ ...grant, operation: 'save' });
    assert.equal((await tool('send_message', args, true)).code, 'FORBIDDEN');
    assert.equal((await tool('start_session', create, true)).code, 'FORBIDDEN');
    assert.equal((await tool('read_updates', { sessionId })).state, 'ready');
    assert(
      (await tool('list_sessions', { projectId: 'project' })).sessions.some(
        (s: any) => s.id === started.id && s.access === 'write',
      ),
    );
    await manage({ ...changed, operation: 'remove' });
    assert.equal((await tool('list_projects', {}, true)).code, 'FORBIDDEN');
  } finally {
    await client.close();
    assert.equal((await exchange(original)).status, 400);
  }
}
