import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  ask = false,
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
  if (ask)
    await consent.getByRole('button', { name: '连接并在访问时询问' }).click();
  else {
    await consent.getByLabel('名称', { exact: true }).fill('测试协作者');
    await consent.getByLabel('编辑项目').selectOption('project');
    await consent.getByLabel('允许访问此项目').check();
    await consent.getByRole('button', { name: '保存权限' }).click();
    await consent.getByRole('button', { name: '允许此客户端访问' }).click();
  }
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
      if (error)
        assert.equal(
          (response.structuredContent as { error_code: string }).error_code,
          value.code,
        );
      return value;
    }
    if (ask) {
      const pending = await tool('list_projects', {}, true);
      assert.equal(pending.code, 'ACCESS_CONFIRMATION_REQUIRED');
      assert.deepEqual(await tool('list_projects', {}, true), pending);
      const review = await page.context().newPage();
      try {
        await review.goto(pending.confirmationUrl);
        await review.getByLabel('选择授权项目').selectOption('project');
        await review.getByRole('button', { name: '授权此项目' }).click();
        await review.getByText(/已允许，请返回/).waitFor();
        const catalog = await tool('list_projects');
        assert(catalog.projects.some((p: any) => p.id === 'project'));
        const file = { projectId: 'project', path: 'mcp-test.txt' };
        assert.equal((await tool('read_file', file)).content, 'updated');
        assert.equal(
          (await tool('read_updates', { sessionId })).state,
          'ready',
        );
        assert.equal(
          (
            await tool('python_exec', {
              projectId: 'project',
              code: 'print(42)',
              instance: catalog.instance,
              requestId: randomUUID(),
            })
          ).exitCode,
          0,
        );
        const [saved] = await manage({});
        const grant = await manage({
          ...saved,
          projects: {},
          operation: 'save',
        });
        const next = await tool('read_file', file, true);
        assert.equal(next.code, 'ACCESS_CONFIRMATION_REQUIRED');
        assert.deepEqual(await tool('read_updates', { sessionId }, true), next);
        await review.goto(next.confirmationUrl);
        await review.getByRole('button', { name: '拒绝请求' }).click();
        await review.getByText('已拒绝请求', { exact: true }).waitFor();
        assert.equal(
          (await tool('list_sessions', { projectId: 'project' }, true)).code,
          'FORBIDDEN',
        );
        await manage({ ...grant, operation: 'remove' });
        assert.equal((await tool('list_projects', {}, true)).code, 'FORBIDDEN');
      } finally {
        await review.close();
      }
      return;
    }
    const catalog = await tool('list_projects');
    assert.deepEqual(
      catalog.projects.map((p: any) => p.id),
      ['project'],
    );
    const write = { instance: catalog.instance, requestId: randomUUID() };
    const file = { projectId: 'project', path: 'mcp-test.txt' };
    const binary = {
      projectId: 'project',
      path: 'transfer.bin',
      action: 'url',
    };
    const { upload_url } = await tool('write_file', {
      ...binary,
      instance: catalog.instance,
      requestId: randomUUID(),
    });
    const payload = randomBytes(150003);
    const hash = createHash('sha256').update(payload).digest('hex');
    const put = (start: number, end: number) =>
      fetch(upload_url, {
        method: 'PUT',
        body: payload.subarray(start, end),
        headers: {
          'Content-Range':
            'bytes ' + start + '-' + (end - 1) + '/' + payload.length,
          'X-Content-SHA256': hash,
        },
      });
    const firstPart = await put(0, 70001);
    assert.equal(firstPart.status, 200, await firstPart.text());
    assert.equal(
      (await fetch(upload_url, { method: 'HEAD' })).headers.get(
        'Upload-Offset',
      ),
      '70001',
    );
    assert.equal((await put(0, 70001)).status, 409);
    const lastPart = await put(70001, payload.length);
    assert.equal(lastPart.status, 200, await lastPart.text());
    assert.equal((await fetch(upload_url, { method: 'HEAD' })).status, 410);
    const { download_url } = await tool('read_file', binary);
    assert.equal((await fetch(download_url, { method: 'PUT' })).status, 405);
    const range = async (bytes: string) => {
      const response = await fetch(download_url, {
        headers: { Range: 'bytes=' + bytes },
      });
      assert.equal(response.status, 206);
      return Buffer.from(await response.arrayBuffer());
    };
    assert.deepEqual(await range('-100'), payload.subarray(-100));
    assert.equal(
      (await fetch(download_url, { headers: { Range: 'bytes=9999999-' } }))
        .status,
      416,
    );
    assert.deepEqual(
      Buffer.concat([await range('0-70000'), await range('70001-')]),
      payload,
    );
    assert.equal((await fetch(download_url)).status, 410);
    const empty = { ...binary, path: 'empty.bin' };
    const zero = await tool('write_file', {
      ...empty,
      instance: catalog.instance,
      requestId: randomUUID(),
    });
    assert.equal(
      (await fetch(zero.upload_url, { method: 'PUT', body: Buffer.alloc(0) }))
        .status,
      200,
    );
    const emptyDownload = await tool('read_file', empty);
    const emptyResponse = await fetch(emptyDownload.download_url);
    assert.equal(emptyResponse.status, 200);
    assert.equal((await emptyResponse.arrayBuffer()).byteLength, 0);
    const dir = mkdtempSync(join(tmpdir(), 'coc-transfer-'));
    try {
      const transfer = (direction: string, url: string) =>
        new Promise<void>((resolve, reject) => {
          const child = execFile(
            'python3',
            ['scripts/mcp-transfer.py', direction, join(dir, direction)],
            (error) => (error ? reject(error) : resolve()),
          );
          child.stdin!.end(url + '\n');
        });
      const large = randomBytes(21 * 1024 * 1024 + 1);
      writeFileSync(join(dir, 'upload'), large);
      const target = { ...binary, path: 'large.bin' };
      const up = await tool('write_file', {
        ...target,
        instance: catalog.instance,
        requestId: randomUUID(),
      });
      const prefix = large.subarray(0, 12345);
      const startedUpload = await fetch(up.upload_url, {
        method: 'PUT',
        headers: {
          'Content-Range': 'bytes 0-12344/' + large.length,
          'X-Content-SHA256': createHash('sha256').update(large).digest('hex'),
        },
        body: prefix,
      });
      assert.equal(startedUpload.status, 200, await startedUpload.text());
      await transfer('upload', up.upload_url);
      const down = await tool('read_file', target);
      assert.equal(down.size_bytes, large.length);
      const startedDownload = await fetch(down.download_url, {
        headers: { Range: 'bytes=0-12344' },
      });
      assert.equal(startedDownload.status, 206);
      writeFileSync(
        join(dir, 'download.part'),
        Buffer.from(await startedDownload.arrayBuffer()),
      );
      writeFileSync(
        join(dir, 'download.part.etag'),
        startedDownload.headers.get('etag')!,
      );
      await transfer('download', down.download_url);
      assert(readFileSync(join(dir, 'download')).equals(large));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const createFile = { ...file, content: '文件 🌍', ...write };
    const execute = {
      projectId: 'project',
      code: 'print("🌍")',
      instance: write.instance,
      requestId: randomUUID(),
    };
    assert.equal(
      (await tool('read_file', { ...file, projectId: 'other' }, true)).code,
      'FORBIDDEN',
    );
    const written = await tool('write_file', createFile);
    assert.equal(written.state, 'completed');
    assert.deepEqual(await tool('write_file', createFile), written);
    assert.equal((await tool('read_file', file)).content, createFile.content);
    assert.equal(
      (await tool('read_file', { ...file, path: '../outside' }, true)).code,
      'INVALID_PATH',
    );
    assert.equal(
      (await tool('write_file', { ...createFile, content: 'changed' }, true))
        .code,
      'IDEMPOTENCY_CONFLICT',
    );
    assert.equal(
      (
        await tool(
          'write_file',
          { ...createFile, requestId: randomUUID() },
          true,
        )
      ).code,
      'FILE_EXISTS',
    );
    await tool('write_file', {
      ...createFile,
      requestId: randomUUID(),
      overwrite: true,
      content: 'updated',
    });
    assert.equal((await tool('read_file', file)).content, 'updated');
    const execution = await tool('python_exec', execute);
    assert.deepEqual(JSON.parse(execution.stdout), {
      command: ['python3', '-I', '-c', execute.code],
      project: true,
      sandboxPolicy: {
        type: 'workspaceWrite',
        networkAccess: false,
        excludeSlashTmp: true,
        excludeTmpdirEnvVar: true,
      },
      timeoutMs: 10000,
      outputBytesCap: 8192,
    });
    assert.deepEqual(
      await tool('python_exec', { ...execute, timeoutSeconds: 10 }),
      execution,
    );
    const extended = await tool('python_exec', {
      ...execute,
      requestId: randomUUID(),
      timeoutSeconds: 60,
    });
    assert.equal(JSON.parse(extended.stdout).timeoutMs, 60000);
    assert.equal(
      (await tool('python_exec', { ...execute, timeoutSeconds: 60 }, true))
        .code,
      'IDEMPOTENCY_CONFLICT',
    );
    assert.equal(
      (await tool('python_exec', { ...execute, code: 'print(0)' }, true)).code,
      'IDEMPOTENCY_CONFLICT',
    );
    const job = {
      ...execute,
      requestId: randomUUID(),
      timeoutSeconds: 86400,
      async: true,
    };
    assert.deepEqual(await tool('python_exec', job), { status: 'running' });
    await expect
      .poll(async () => {
        const result = await tool('python_exec', job);
        return result.status === 'running'
          ? null
          : JSON.parse(result.stdout).timeoutMs;
      })
      .toBe(86400000);
    assert.equal(
      JSON.parse((await tool('python_exec', job)).stdout).timeoutMs,
      86400000,
    );
    const args = { sessionId, text: 'MCP shared message', ...write };
    assert.deepEqual(
      await tool('send_message', args),
      await tool('send_message', args),
    );
    await page.getByText('echo: MCP shared message', { exact: true }).waitFor();
    const events = (await tool('read_updates', { sessionId })).history.events;
    const record = events.find(
      (event: any) => event.data?.itemId === 'mcp-preview',
    );
    assert(record);
    assert.equal(Array.from(record.data.preview).length, 100);
    assert(!JSON.stringify(record).includes('end-of-output'));
    const lookup = { sessionId, seq: record.seq, revision: record.revision };
    const firstChunk = await tool('read_tool_call', lookup);
    assert(firstChunk.more);
    const lastChunk = await tool('read_tool_call', {
      ...lookup,
      offset: firstChunk.nextOffset,
    });
    const item = JSON.parse(firstChunk.text + lastChunk.text);
    assert.equal(item.command, 'echo retained-command');
    assert.equal(item.aggregatedOutput, '中🌍'.repeat(3000) + 'end-of-output');
    assert.equal(
      record.data.preview,
      Array.from(firstChunk.text).slice(0, 100).join(''),
    );
    const composer = page.locator('form.composer');
    const input = composer.getByRole('textbox', { name: '任务内容' });
    await expect(composer.getByLabel(/Context 剩余/)).toBeVisible();
    await expect(input).toHaveAttribute('maxlength', '64000');
    const policy = composer.getByRole('checkbox', { name: '自动批准当前会话' });
    await policy.click();
    await expect(policy).toBeChecked();
    await policy.click();
    await expect(policy).not.toBeChecked();
    await composer.getByRole('button', { name: '选择模型' }).click();
    await page.getByRole('button', { name: /Test alternative/ }).click();
    await expect(
      composer.getByRole('button', { name: 'test-model-alt' }),
    ).toBeVisible();
    const desktop = page.viewportSize()!;
    const touch = await page.context().newCDPSession(page);
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true });
      await expect
        .poll(() =>
          page.evaluate(() => matchMedia('(pointer: coarse)').matches),
        )
        .toBe(true);
      await input.fill('mobile draft');
      await input.press('Enter');
      await expect(input).toHaveValue('mobile draft\n');
      await expect(composer.locator('.composer-send')).toBeInViewport();
    } finally {
      await touch.send('Emulation.setTouchEmulationEnabled', {
        enabled: false,
      });
      await touch.detach();
      await page.setViewportSize(desktop);
    }
    await input.fill('line one');
    await input.press('Shift+Enter');
    await expect(input).toHaveValue('line one\n');
    await input.fill('human shared message');
    await input.press('Enter');
    await page
      .getByText('echo: human shared message', { exact: true })
      .waitFor();
    const workspace = page.url();
    const remoteSend = (text: string) =>
      tool('send_message', {
        sessionId,
        instance: write.instance,
        requestId: randomUUID(),
        text,
      });
    await remoteSend('shared scrollback fixture');
    const log = page.getByRole('log', { name: '对话消息' });
    await log
      .getByText('echo: shared scrollback fixture', { exact: true })
      .waitFor();
    const older = log.getByRole('button', { name: '加载更早内容' });
    await older.click();
    await expect(
      log.getByText('正在加载更早内容…', { exact: true }),
    ).toHaveCount(0);
    const first = log.getByText('Shared history row 0', { exact: true });
    for (let n = 0; n < 8 && !(await first.count()); n++) {
      if (!(await older.count())) break;
      await older.click();
      await expect(
        log.getByText('正在加载更早内容…', { exact: true }),
      ).toHaveCount(0);
    }
    await first.scrollIntoViewIfNeeded();
    await expect(first).toBeInViewport();
    const top = await first.evaluate((el) => el.getBoundingClientRect().top);
    const checkpoint = (
      await tool('read_updates', { sessionId, after: Number.MAX_SAFE_INTEGER })
    ).history.snapshotSeq;
    await remoteSend('shared latest marker');
    const latestText = 'echo: shared latest marker';
    await expect
      .poll(async () => {
        const tail = await tool('read_updates', {
          sessionId,
          after: checkpoint,
        });
        return JSON.stringify(tail.history.events).includes(latestText);
      })
      .toBe(true);
    await expect(first).toBeInViewport();
    assert(
      Math.abs(
        top - (await first.evaluate((el) => el.getBoundingClientRect().top)),
      ) <= 2,
    );
    await log.getByRole('button', { name: '返回最新内容' }).click();
    await expect(log.getByText(latestText, { exact: true })).toBeInViewport();
    await remoteSend('hold shared queue');
    await input.fill('steer-reject queued by human');
    await composer.getByRole('button', { name: '排队消息' }).click();
    const queue = page.getByRole('region', { name: '排队消息' });
    await expect(queue.getByText('steer-reject queued by human')).toBeVisible();
    await queue.getByRole('button', { name: '取消排队' }).click();
    await expect(queue).toHaveCount(0);
    await input.fill('steer-reject run shared queue now');
    await composer.getByRole('button', { name: '排队消息' }).click();
    await queue.getByRole('button', { name: '立即执行' }).click();
    await expect(
      log.getByText('echo: steer-reject run shared queue now', { exact: true }),
    ).toBeVisible();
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
    const approval = page.getByRole('region', { name: '待确认请求' });
    await expect(
      approval.getByRole('heading', { name: '请求运行命令' }),
    ).toBeVisible();
    await approval
      .getByRole('button', { name: '允许本次', exact: true })
      .click();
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
    assert(
      (await tool('list_sessions', { projectId: 'project' })).sessions.some(
        (s: any) => s.id === started.id,
      ),
    );
    const revokeLink = await tool('read_file', binary);
    const changed = await manage({ ...grant, projects: {}, operation: 'save' });
    assert.equal((await fetch(revokeLink.download_url)).status, 410);
    for (const [name, input] of [
      ['send_message', args],
      ['read_updates', { sessionId }],
      ['read_tool_call', lookup],
      ['start_session', create],
      ['read_file', file],
      ['write_file', createFile],
      ['python_exec', execute],
    ] as const)
      assert.equal((await tool(name, input, true)).code, 'FORBIDDEN');
    for (const name of ['list_sessions', 'read_updates', 'read_file']) {
      const invalid = await tool(name, {}, true);
      assert.equal(invalid.code, 'INVALID_REQUEST');
      assert.match(
        invalid.message,
        name === 'read_updates' ? /sessionId/ : /projectId/,
      );
    }
    const blocked = await tool('list_projects', {}, true);
    assert.equal(blocked.code, 'PROJECT_AUTHORIZATION_REQUIRED');
    assert.equal(blocked.reason, 'unassigned');
    const review = await page.context().newPage();
    try {
      await review.goto(blocked.confirmationUrl);
      await review.getByText(changed.id, { exact: true }).waitFor();
      await review.getByLabel('编辑项目').selectOption('project');
      await review.getByLabel('允许访问此项目').check();
      await review.getByRole('button', { name: '保存权限' }).click();
      await review.getByText(/权限已保存/).waitFor();
      assert.deepEqual(await tool('list_projects'), catalog);
      assert(
        (await tool('list_sessions', { projectId: 'project' })).sessions.some(
          (s: any) => s.id === sessionId,
        ),
      );
      assert.equal((await tool('read_updates', { sessionId })).state, 'ready');
      assert.equal((await tool('read_file', file)).content, 'updated');
    } finally {
      await review.close();
    }
    const [restored] = await manage({});
    await manage({ ...restored, operation: 'remove' });
    assert.equal((await tool('list_projects', {}, true)).code, 'FORBIDDEN');
  } finally {
    await client.close();
    assert.equal((await exchange(original)).status, 400);
  }
}
