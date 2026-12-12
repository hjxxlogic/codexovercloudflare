import { checkCollaboration } from './helpers/mcp-collaboration.ts';
import { openNavigation, openSettings } from './helpers/workspace-ui.ts';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  readFileSync,
  statSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { parseArgs } from 'node:util';
import { chromium, expect } from '@playwright/test';
import { version as webVersion } from '../package.json';
import { EndpointPeer, endpointFetch } from './helpers/endpoint-peer.ts';
import { WindowPeer } from './helpers/window-peer.ts';
const { values: options } = parseArgs({
  options: {
    'online-r2': { type: 'boolean' },
    agent: { type: 'string' },
    'owner-secret-file': { type: 'string' },
    'access-config': { type: 'string' },
  },
});
const online = !!options['online-r2'];
if (online && (!options.agent || !options['owner-secret-file']))
  throw new Error(
    'r2 requires a verified CI Agent and a private independent owner secret',
  );
const root = mkdtempSync(join(tmpdir(), 'coc-opaque-'));
function privateFile(path: string) {
  const state = statSync(path);
  if (state.mode & 0o077 || state.uid !== process.getuid!())
    throw new Error(
      'Credential file must be private and owned by the current user',
    );
  return readFileSync(path, 'utf8');
}
const secret = online
  ? privateFile(options['owner-secret-file']!).trim()
  : randomUUID() + randomUUID();
const admission: Record<string, string> = {};
let accessConfig: any;
if (options['access-config']) {
  accessConfig = JSON.parse(privateFile(options['access-config']));
  assert(accessConfig.origins.includes('https://r2.xlogic.cc'));
  admission['CF-Access-Client-Id'] = accessConfig.clientId;
  admission['CF-Access-Client-Secret'] = accessConfig.clientSecret;
}
const report: {
  target: string;
  passed: boolean;
  checks: string[];
  error?: string;
} = {
  target: online ? 'https://r2.xlogic.cc' : 'local',
  passed: false,
  checks: [],
};
const children: ChildProcess[] = [],
  peers: EndpointPeer[] = [];
let logs = '';
const probe = createServer();
await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
const port = (probe.address() as any).port;
await new Promise<void>((r) => probe.close(() => r()));
const origin = online
  ? 'https://r2.xlogic.cc' + (accessConfig ? '/guest' : '')
  : `http://127.0.0.1:${port}`;
function start(binary: string, args: string[], env = process.env) {
  const p = spawn(binary, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(p);
  p.stdout!.on('data', (d) => (logs += d));
  p.stderr!.on('data', (d) => (logs += d));
  return p;
}
async function wait(fn: () => any, label: string, timeout = 20000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    try {
      if (await fn()) return;
    } catch {
      /* boot / async transition */
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error('Timeout: ' + label);
}
let owner = '',
  host = '',
  cli = '',
  cookie = '';
async function control(
  path: string,
  data?: any,
  headers: Record<string, string> = {},
) {
  const r = await fetch(origin + '/api/v1' + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: new URL(origin).origin,
      ...admission,
      ...headers,
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const b: any = await r.json();
  assert(r.ok, JSON.stringify(b));
  return { b, r };
}
const ownerHeaders = () => ({
  ...admission,
  Authorization: 'Bearer ' + owner,
  Origin: new URL(origin).origin,
});
const cliHeaders = () => ({
  ...admission,
  Authorization: 'Bearer ' + cli,
  Origin: new URL(origin).origin,
});
const webHeaders = () => ({
  ...admission,
  Cookie: cookie,
  Origin: new URL(origin).origin,
});
async function api(
  path: string,
  body?: any,
  headers: Record<string, string> = webHeaders(),
  request = randomUUID(),
  intent?: string,
) {
  const r = await endpointFetch(origin, path, body, {
    ...headers,
    'Idempotency-Key': request,
    ...(intent ? { 'X-CoC-Operation-Instance': intent } : {}),
  });
  const b: any = await r.json();
  assert(r.ok, JSON.stringify(b));
  return b;
}
async function enroll(role: string) {
  const { b, r } = await control('/auth/device/start', {
    role,
    name: 'opaque-' + role,
    ...(host ? { requestedHostId: host } : {}),
  });
  await control('/admin/approve', { id: b.id }, ownerHeaders());
  return control(
    '/auth/device/poll',
    { id: b.id, pollSecret: b.pollSecret },
    role === 'web'
      ? { Cookie: r.headers.get('set-cookie')!.split(';')[0] }
      : {},
  );
}
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let cleanupError: unknown;
try {
  if (!online)
    start(
      process.execPath,
      [
        'node_modules/wrangler/bin/wrangler.js',
        'dev',
        '--ip',
        '127.0.0.1',
        '--port',
        String(port),
        '--local-upstream',
        '127.0.0.1:' + port,
        '--persist-to',
        join(root, 'worker'),
        '--var',
        'ACCESS_ENABLED:false',
        '--var',
        'OWNER_SECRET:' + secret,
      ],
      {
        ...process.env,
        WRANGLER_LOG_PATH: join(root, 'wrangler.log'),
        WRANGLER_SEND_METRICS: 'false',
      },
    );
  await wait(
    async () => (await fetch(origin + '/api/v1/healthz')).ok,
    'Worker boot',
    60000,
  );
  owner = (await control('/auth/login', { secret, kind: 'cli' })).b.token;
  const enrolled = (await enroll('agent')).b;
  host = enrolled.hostId;
  cli = (await enroll('cli')).b.token;
  cookie = (await enroll('web')).r.headers.get('set-cookie')!.split(';')[0];
  const config = {
    relayUrl: new URL(origin).origin,
    hostId: host,
    token: enrolled.token,
    dataDir: join(root, 'agent'),
    codexPath: process.execPath,
    codexArgs: [resolve('tests/fixtures/fake-codex.mjs')],
    codexProxyMode: 'direct',
    sandbox: 'workspace-write',
    terminal: { enabled: true },
    ...(options['access-config']
      ? { cloudflareAccessFile: resolve(options['access-config']) }
      : {}),
    projects: [{ id: 'project', name: '私有项目', path: root }],
  };
  const configPath = join(root, 'agent.json');
  writeFileSync(configPath, JSON.stringify(config));
  start(resolve(options.agent || 'build/coc-agent'), [
    'run',
    '--config',
    configPath,
  ]);
  await wait(() => logs.includes('Agent connected'), 'Agent registration');
  const state = await api(`/hosts/${host}/probe`, {}, cliHeaders());
  assert.equal(typeof state.operationInstance, 'string');
  assert.equal(
    (await api(`/hosts/${host}/projects`, undefined, cliHeaders()))[0].name,
    '私有项目',
  );
  const denied = await endpointFetch(
    origin,
    `/hosts/${host}/project-management`,
    { operation: 'register' },
    cliHeaders(),
  );
  assert.equal(((await denied.json()) as any).error.code, 'FORBIDDEN');
  const metadata = await api(
    `/admin/hosts/${host}/configuration`,
    undefined,
    ownerHeaders(),
  );
  assert.equal(
    metadata.targets.find((t: any) => t.id === 'agent').path,
    configPath,
  );
  const content = await api(
    `/admin/hosts/${host}/configuration`,
    { command: { action: 'read' } },
    ownerHeaders(),
  );
  assert(content.text.includes('私有项目'));
  const request = randomUUID(),
    body = { hostId: host, projectId: 'project', mode: 'web' };
  const session = await api(
    '/sessions',
    body,
    webHeaders(),
    request,
    state.operationInstance,
  );
  assert.equal(
    (
      await api(
        '/sessions',
        body,
        webHeaders(),
        request,
        state.operationInstance,
      )
    ).id,
    session.id,
  );
  await wait(
    async () => (await api(`/sessions/${session.id}`)).state === 'ready',
    'session start',
  );
  const claim = await api(`/sessions/${session.id}/attach`, {
    claimId: 'claim',
    delivery: 2,
  });
  const p = new EndpointPeer(origin, host, webHeaders(), {
    type: 'open',
    path: '/ws/v1/web/' + session.id,
  });
  peers.push(p);
  const messages: any[] = [];
  p.on('message', (raw) => messages.push(JSON.parse(String(raw))));
  await new Promise<void>((r, j) => {
    p.once('open', r);
    p.once('error', j);
  });
  p.send(JSON.stringify({ type: 'auth', ticket: claim.ticket }));
  await wait(() => messages.some((d) => d.type === 'attached'), 'attach');
  const attached = messages.find((d) => d.type === 'attached');
  const window = new WindowPeer(p as any, messages, 'web', attached.control);
  await wait(() => window.ready, 'CONTROL_READY');
  window.send(JSON.stringify({ action: 'models', requestId: 'models' }));
  await wait(
    () => messages.some((d) => d.requestId === 'models'),
    'model list',
  );
  window.send(
    JSON.stringify({
      action: 'prompt',
      requestId: 'prompt-marker-private',
      text: 'secret-prompt-不可见',
    }),
  );
  await wait(
    () => messages.some((d) => d.event?.type === 'turn/completed'),
    'task complete',
  );
  // Queue mutations travel through the public encrypted delivery windows.
  const hold = { action: 'prompt', requestId: 'queue-hold', text: 'hold' };
  window.send(JSON.stringify(hold));
  await wait(
    async () =>
      (await api(`/sessions/${session.id}/snapshot?historyVersion=2`)).session
        .running,
    'held turn',
  );
  const queued = {
    action: 'enqueue',
    requestId: 'queue-private',
    text: 'secret-queue-body',
  };
  window.send(JSON.stringify(queued));
  window.send(JSON.stringify(queued));
  const snapshot = () =>
    api(`/sessions/${session.id}/snapshot?historyVersion=2`);
  await wait(
    () =>
      messages.some(
        (d) =>
          d.event?.type === 'test/steered' && d.event.data.text === queued.text,
      ),
    'deduplicated encrypted steering',
  );
  assert.equal(
    messages.filter(
      (d) =>
        d.event?.type === 'test/steered' && d.event.data.text === queued.text,
    ).length,
    1,
  );
  assert.equal((await snapshot()).session.running, true);
  await wait(
    async () => !(await snapshot()).session.promptQueue?.length,
    'steered queue drained',
  );
  // Successful enqueue now steers immediately. A definite refusal retains an
  // entry so encrypted cancellation and explicit run-now remain testable.
  const refused = {
    ...queued,
    requestId: 'queue-refused',
    text: 'steer-reject secret-queue-body',
  };
  window.send(JSON.stringify(refused));
  window.send(JSON.stringify(refused));
  await wait(
    async () =>
      (await snapshot()).session.promptQueue?.length === 1 &&
      (await snapshot()).session.promptQueue[0].state === 'failed',
    'deduplicated encrypted queue',
  );
  const queueId = (await snapshot()).session.promptQueue[0].id;
  window.send(
    JSON.stringify({
      action: 'queueCancel',
      requestId: 'queue-cancel',
      queueId,
    }),
  );
  await wait(
    async () => !(await snapshot()).session.promptQueue?.length,
    'encrypted cancellation',
  );
  window.send(
    JSON.stringify({
      action: 'enqueue',
      requestId: 'queue-run-message',
      text: 'steer-reject run queued message',
    }),
  );
  await wait(
    async () => (await snapshot()).session.promptQueue[0]?.state === 'failed',
    'second queue entry',
  );
  window.send(
    JSON.stringify({
      action: 'queueRun',
      requestId: 'queue-run',
      target: (await snapshot()).session.activeTask,
      queueId: (await snapshot()).session.promptQueue[0].id,
    }),
  );
  await wait(async () => {
    const s = (await snapshot()).session;
    return !s.running && !s.promptQueue?.length;
  }, 'run now completes');
  assert(!p.visible.join('\n').includes('secret-queue-body'));
  writeFileSync(
    join(root, 'secret-file.txt'),
    '私有内容-' + '文'.repeat(30000),
  );
  const file = await api(`/hosts/${host}/files`, {
    operation: 'read',
    projectId: 'project',
    path: 'secret-file.txt',
    offset: 0,
  });
  assert(Buffer.from(file.data, 'base64').toString().startsWith('私有内容'));
  assert(await api(`/sessions/${session.id}/snapshot?historyVersion=2`));
  assert(
    (await api('/sessions?hostId=' + host + '&paged=true')).data.some(
      (s: any) => s.id === session.id,
    ),
  );
  const replacement = await api(`/sessions/${session.id}/takeover`, {
    claimId: 'takeover',
    delivery: 2,
  });
  assert.notEqual(replacement.ticket, claim.ticket);
  assert.equal(
    (
      await api(`/sessions/${session.id}/attach`, {
        claimId: 'takeover',
        delivery: 2,
      })
    ).ticket,
    replacement.ticket,
  );
  assert(!p.visible.join('\n').includes('secret-prompt-不可见'));
  assert(!p.visible.join('\n').includes(session.id));
  const directory = (await control('/admin/hosts', undefined, ownerHeaders()))
    .b;
  assert(!JSON.stringify(directory).includes('operationInstance'));
  assert(!JSON.stringify(directory).includes('build'));
  await api(
    `/sessions/${session.id}/stop`,
    {},
    webHeaders(),
    randomUUID(),
    state.operationInstance,
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    extraHTTPHeaders: online ? admission : {},
  });
  if (online)
    await context.route('**/*', (route) => {
      if (new URL(route.request().url()).origin !== 'https://r2.xlogic.cc')
        return route.abort();
      return route.continue();
    });
  const [name, value] = cookie.split('=');
  await context.addCookies([
    { name, value, url: origin, httpOnly: true, sameSite: 'Strict' },
  ]);
  const page = await context.newPage();
  if (!online) {
    // Make account discovery slower than a warm catalog in a newly opened pane.
    await page.route('**/api/v1/auth/email', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      await route.fulfill({ json: { enabled: false, accountId: 'tab-test' } });
    });
    await page.route('**/api/v1/auth/email/restore', (route) =>
      route.fulfill({ json: {} }),
    );
  }
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(origin);
  await page.locator('.chat-workspace').waitFor();
  await page.getByRole('button', { name: '选择主机', exact: true }).click();
  await page
    .getByLabel('主机列表', { exact: true })
    .getByRole('button')
    .first()
    .click();
  await page
    .getByLabel('项目列表', { exact: true })
    .getByRole('button', { name: /私有项目/ })
    .click();
  await page.getByRole('button', { name: '＋ 新建对话', exact: true }).click();
  await page.getByLabel('任务内容').fill('r2 浏览器验证');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.getByText('echo: r2 浏览器验证', { exact: true }).waitFor();
  await page.reload();
  await page.getByText('echo: r2 浏览器验证', { exact: true }).waitFor();
  await expect(page.getByLabel('任务内容')).toBeEnabled();
  assert.equal(
    await page.getByText('echo: r2 浏览器验证', { exact: true }).count(),
    1,
  );
  report.checks.push(
    'Browser project selection, prompt streaming and history after reload',
  );
  if (!online) {
    const live = (
      await api('/sessions?hostId=' + host + '&paged=true')
    ).data.find((s: any) => s.state === 'ready' && s.mode === 'web');
    await openNavigation(page);
    const sessions = page.getByRole('button', {
      name: '选择会话',
      exact: true,
    });
    if ((await sessions.getAttribute('aria-expanded')) !== 'true')
      await sessions.click();
    const sidebarRows = page.locator('.session-pane.focused .history-row');
    await expect(sidebarRows.first()).toBeVisible();
    const before = await sidebarRows.count();
    await page.locator('.new-chat:visible').click();
    await expect(page.getByRole('tab')).toHaveCount(2);
    const pane = page.locator('.session-pane.focused');
    await expect(pane.getByLabel('任务内容')).toBeEnabled({ timeout: 15000 });
    await expect(pane.locator('.chat-welcome')).toHaveCount(0);
    const catalog = async () =>
      (await api('/sessions?hostId=' + host + '&paged=true')).data;
    const empty = (await catalog()).find(
      (s: any) => s.id !== live.id && s.state === 'ready' && s.mode === 'web',
    );
    assert(empty);
    await page.locator('.session-tab-close').last().click();
    await wait(
      async () =>
        (await catalog()).some((s: any) => s.id === empty.id && s.deleted),
      'empty CW tab discarded',
    );
    await expect(
      page.getByText('echo: r2 浏览器验证', { exact: true }),
    ).toBeVisible();
    await expect(sidebarRows).toHaveCount(before);
    await page.locator('.new-chat:visible').click();
    await expect(page.getByRole('tab')).toHaveCount(2);
    await expect(pane.getByLabel('任务内容')).toBeEnabled({ timeout: 15000 });
    const stopped = (await catalog()).find(
      (s: any) => s.id !== live.id && s.state === 'ready' && s.mode === 'web',
    );
    assert(stopped);
    await pane.getByRole('button', { name: '信息', exact: true }).click();
    page.once('dialog', (dialog) => dialog.accept());
    await pane.getByRole('button', { name: '结束会话', exact: true }).click();
    await wait(
      async () =>
        (await catalog()).some((s: any) => s.id === stopped.id && s.deleted),
      'empty CW session ended',
    );
    await expect(pane.locator('.chat-welcome')).toBeVisible();
    await expect(sidebarRows).toHaveCount(before);
    await page.locator('.session-tab-close').last().click();
    await expect(page.getByLabel('任务内容')).toBeEnabled();
    await pane.locator('.session-search').fill(session.id);
    await sidebarRows.locator('button.session').click();
    await expect(page.getByRole('tab')).toHaveCount(2);
    await pane
      .locator('.readonly-hint')
      .getByRole('button', { name: '继续对话' })
      .click();
    await expect(pane.getByLabel('任务内容')).toBeEnabled({ timeout: 15000 });
    await expect(page.getByRole('tab')).toHaveCount(2);
    await page.locator('.session-tab-close').last().click();
    await pane.locator('.session-search').fill('');
    report.checks.push(
      'Direct CW tab open with late identity and empty tab dismissal',
      'Resume history with one click in the same tab',
    );
    for (const ask of [false, true])
      await checkCollaboration(
        page,
        origin,
        host,
        live.id,
        async (data) =>
          (
            await control(
              '/hosts/' + host + '/collaborators',
              data,
              webHeaders(),
            )
          ).b,
        ask,
      );
    // Revocation was submitted by the management API from another client.
    await expect(page.locator('.composer-send')).toBeVisible({
      timeout: 22000,
    });
    await expect(page.getByLabel('任务内容')).toBeEnabled();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel('任务内容').fill('hold browser queue');
  try {
    await page.getByRole('button', { name: '发送', exact: true }).click();
  } catch (error) {
    console.error(await page.locator('body').innerText());
    console.error('Draft:', await page.getByLabel('任务内容').inputValue());
    throw error;
  }
  await page.getByLabel('任务内容').fill('steer-reject browser queued body');
  await page.getByRole('button', { name: '排队消息', exact: true }).click();
  const panel = page.getByRole('region', { name: '排队消息', exact: true });
  await expect(
    panel.getByText('steer-reject browser queued body', { exact: true }),
  ).toBeVisible();
  const artifacts = process.env.COC_ARTIFACT_DIR || '.local/screenshots';
  mkdirSync(artifacts, { recursive: true });
  await page.screenshot({ path: join(artifacts, 'opaque-queue-mobile.png') });
  await page.reload();
  await expect(
    panel.getByText('steer-reject browser queued body', { exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: join(artifacts, 'opaque-queue-desktop.png') });
  await panel.getByRole('button', { name: '立即执行', exact: true }).click();
  await page
    .getByText('echo: steer-reject browser queued body', { exact: true })
    .waitFor();
  await expect(panel).toHaveCount(0);

  assert.equal(errors.length, 0, errors.join('\n'));
  if (online) {
    mkdirSync('.local/r2-deployment', { recursive: true });
    await page.screenshot({
      path: '.local/r2-deployment/online-desktop.png',
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({
      path: '.local/r2-deployment/online-mobile.png',
      fullPage: true,
    });
  }
  await context.close();
  {
    const adminContext = await browser.newContext({
      extraHTTPHeaders: admission,
    });
    await adminContext.route('**/*', (route) =>
      new URL(route.request().url()).origin === new URL(origin).origin
        ? route.continue()
        : route.abort(),
    );
    const adminPage = await adminContext.newPage();
    adminPage.on('pageerror', (error) => errors.push(error.message));
    const openAdminSettings = () => openSettings(adminPage);

    await adminPage.goto(
      origin + '/?browser-admin-login#authorize=browser-admin-login',
    );
    await adminPage.getByLabel('所有者密钥', { exact: true }).fill(secret);
    await adminPage.getByRole('button', { name: '登录', exact: true }).click();
    await expect(
      adminPage.getByRole('tab', { name: '待授权请求', exact: true }),
    ).toBeVisible();
    for (const theme of ['light', 'dark']) {
      await openAdminSettings();
      await adminPage
        .getByLabel('全站主题', { exact: true })
        .selectOption(theme);
      await expect(
        adminPage.getByText(`网站版本 ${webVersion}`, { exact: true }),
      ).toBeVisible();
      await adminPage.keyboard.press('Escape');
      await expect(adminPage.locator('html')).toHaveAttribute(
        'data-theme',
        theme,
      );
      for (const width of [1280, 390]) {
        await adminPage.setViewportSize({ width, height: 844 });
        for (const name of [
          '待授权请求',
          '已授权设备',
          'Agent 运行版本',
          '服务器唤醒配置',
          'Agent 邮箱关联',
          '项目管理',
          'API Key 管理',
          '管理会话',
          '杂项',
        ]) {
          await openNavigation(adminPage);
          await adminPage.getByRole('tab', { name, exact: true }).click();
          await expect(
            adminPage.getByRole('tabpanel', { name, exact: true }),
          ).toBeVisible();
          assert(
            await adminPage.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
            `${name}: ${theme} ${width}px overflow`,
          );
        }
        if (online)
          await adminPage.screenshot({
            path: `.local/r2-deployment/online-admin-${theme}-${width}.png`,
            fullPage: true,
          });
      }
    }
    assert.equal(errors.length, 0, errors.join('\n'));
    await openAdminSettings();
    await adminPage.getByRole('button', { name: /^退出管理/ }).click();
    await expect(
      adminPage.getByRole('heading', { name: '管理员登录', exact: true }),
    ).toBeVisible();
    await adminContext.close();
    report.checks.push(
      `Happier ${webVersion} administration: all nine panels, light/dark, desktop/mobile, no page errors or overflow`,
    );
  }
  if (accessConfig)
    report.checks.push(
      'Service Auth native admission; browser CoC guest flow (email login not exercised)',
    );
  report.checks.push(
    'encrypted projects, configuration and permission denial',
    'session create original request deduplication',
    'CONTROL_READY, models, prompt and streamed task completion',
    'file byte transfer and history',
    'control takeover and stable retry ticket',
    'ciphertext excludes prompt and session ID',
    'Worker directory excludes business metadata',
    'Chromium desktop/mobile without page errors',
  );
  report.passed = true;
  console.log(
    'PASS: real Worker + native Agent + browser encrypted projects, permissions, configuration, original deduplication, control, tasks, files, history, takeover and opaque directory',
  );
} catch (error) {
  report.error = String(error);
  throw error;
} finally {
  try {
    // Revoke only the disposable r2 test host; production is a different Worker.
    if (online && host && owner) {
      const devices = (
        await control('/admin/devices', undefined, ownerHeaders())
      ).b.credentials;
      const device = devices.find(
        (d: any) => d.hostId === host && d.role === 'agent',
      );
      assert(device, 'Temporary Agent credential must exist');
      // Agent revocation also deletes its dependent client credentials.
      await control('/admin/revoke', { id: device.id }, ownerHeaders());
      const remaining = (
        await control('/admin/devices', undefined, ownerHeaders())
      ).b.credentials;
      assert(!remaining.some((d: any) => d.hostId === host));
    }
  } catch (error) {
    cleanupError = error;
    report.passed = false;
    report.error = [report.error, `Cleanup: ${String(error)}`]
      .filter(Boolean)
      .join('; ');
  }
  if (online) {
    mkdirSync('.local/r2-deployment', { recursive: true });
    writeFileSync(
      '.local/r2-deployment/online-test.json',
      JSON.stringify(report, null, 2) + '\n',
    );
  }
  await browser?.close();
  for (const p of peers) p.terminate();
  for (const c of children.reverse()) c.kill('SIGTERM');
  await Promise.all(
    children.map(
      (c) =>
        new Promise<void>((r) => {
          if (c.exitCode !== null || c.signalCode) r();
          else {
            c.once('exit', () => r());
            setTimeout(() => {
              c.kill('SIGKILL');
              r();
            }, 3000).unref();
          }
        }),
    ),
  );
  writeFileSync(
    online
      ? '.local/r2-deployment/agent-test.log'
      : '/tmp/opaque-e2e-detail.log',
    logs,
    { mode: 0o600 },
  );
  rmSync(root, { recursive: true, force: true });
}
if (cleanupError) throw cleanupError;
