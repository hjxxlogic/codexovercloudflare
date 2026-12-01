// Exercise the production Worker, both relay DOs and Linux Agent in local workerd.
import { fetchIdeRelay } from '../apps/relay/src/ide.ts';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import WebSocket, { WebSocketServer } from 'ws';
import { setTimeout as sleep } from 'node:timers/promises';

const dir = await mkdtemp(join(tmpdir(), 'coc-ide-'));
const code = await build({
  entryPoints: ['apps/relay/src/index.ts'],
  format: 'esm',
  bundle: true,
  write: false,
  external: ['cloudflare:workers', 'node:buffer'],
});
const owner = randomBytes(32).toString('hex');
const mf = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    script: code.outputFiles[0].text,
    host: '127.0.0.1',
    compatibilityFlags: ['nodejs_compat'],
    compatibilityDate: '2026-10-19',
    bindings: { OWNER_SECRET: owner, ACCESS_ENABLED: 'false' },
    durableObjects: {
      REGISTRY: { className: 'RegistryDO', useSQLite: true },
      HOSTS: { className: 'HostRelayDO', useSQLite: true },
      IDE_RELAY: { className: 'IdeRelayDO', useSQLite: true },
    },
  }),
);
const sample = randomBytes(2 * 1024 * 1024 + 7);
let writes = 0;
let cancelled = false;
const editor = createServer(async (req, res) => {
  if (req.url === '/write?check=1') {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(part);
    assert.deepEqual(Buffer.concat(chunks), sample);
    writes++;
    res.writeHead(201).end('saved');
  } else if (req.url === '/cancel') {
    res.write('first bytes');
    res.on('close', () => {
      cancelled = true;
    });
  } else if (req.url === '/large') res.end(sample);
  else res.end('ready');
});
const wss = new WebSocketServer({ server: editor });
wss.on('connection', (ws) =>
  ws.on('message', (data, binary) => ws.send(data, { binary })),
);
let child: ChildProcess | undefined;
let logs = '';
try {
  const origin = (await mf.ready).origin;
  const api = async (path: string, data: object, bearer = '') => {
    const r = await fetch(origin + '/api/v1/' + path, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + bearer,
      },
      body: JSON.stringify(data),
    });
    const b = (await r.json()) as any;
    assert.ok(r.ok, JSON.stringify(b));
    return b;
  };
  const admin = await api('auth/login', { secret: owner, kind: 'cli' });
  const device = await api('auth/device/start', {
    role: 'agent',
    name: 'ide-relay-test',
  });
  await api('admin/approve', { id: device.id }, admin.token);
  const agent = await api('auth/device/poll', {
    id: device.id,
    pollSecret: device.pollSecret,
  });
  const host = agent.hostId;
  const runtime = join(dir, 'coc-vscode-' + host);
  await mkdir(runtime, { mode: 0o700 });
  editor.listen(join(runtime, 'editor.sock'));
  await once(editor, 'listening');
  const config = join(dir, 'agent.json');
  await writeFile(
    config,
    JSON.stringify({
      relayUrl: origin,
      hostId: host,
      token: agent.token,
      autoUpdate: false,
      vscodeWeb: true,
      dataDir: join(dir, 'data'),
      projects: [{ id: 'sample', name: 'sample', path: dir }],
      codexPath: resolve('tests/fixtures/access-tui.mjs'),
      codexArgs: [],
      sandbox: 'read-only',
    }),
    { mode: 0o600 },
  );
  child = spawn(resolve('build/coc-agent'), ['run', '--config', config], {
    env: {
      ...process.env,
      XDG_RUNTIME_DIR: dir,
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + dir + '/absent',
    },
  });
  child.stderr!.on('data', (d) => {
    logs += d;
  });
  child.stdout!.on('data', (d) => {
    logs += d;
  });
  const ns = await mf.getDurableObjectNamespace('IDE_RELAY'),
    relay = ns.get(ns.idFromName(host));
  const headers = { 'x-coc-ide-operation': 'proxy', 'x-coc-ide-host': host };
  const until = Date.now() + 20000;
  for (;;) {
    const r = await relay.fetch('https://ide.test/', { headers });
    if (r.ok) {
      assert.equal(await r.text(), 'ready');
      break;
    }
    if (Date.now() > until || child.exitCode !== null)
      throw new Error(
        'Agent startup ' + r.status + ' ' + (await r.text()) + ' ' + logs,
      );
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(
    (
      await relay.fetch('https://ide.test/attach', {
        headers: {
          'x-coc-ide-operation': 'attach',
          Authorization: 'Bearer stale',
          Upgrade: 'websocket',
        },
      })
    ).status,
    403,
  );
  const streaming = await fetchIdeRelay(
    relay as unknown as DurableObjectStub,
    new URL('https://ide.test/cancel'),
    { headers },
  );
  const reader = streaming.body!.getReader();
  assert.equal(
    new TextDecoder().decode((await reader.read()).value),
    'first bytes',
  );
  await reader.cancel();
  for (let i = 0; i < 50 && !cancelled; i++) await sleep(20);
  assert.ok(cancelled, 'Cancelling the download must close the editor socket');
  const [download, upload] = await Promise.all([
    relay
      .fetch('https://ide.test/large', { headers })
      .then(async (r) => Buffer.from(await r.arrayBuffer())),
    relay.fetch('https://ide.test/write?check=1', {
      method: 'POST',
      headers,
      body: sample,
    }),
  ]);
  assert.deepEqual(download, sample);
  assert.equal(upload.status, 201);
  assert.equal(await upload.text(), 'saved');
  assert.equal(writes, 1);
  const response = await relay.fetch('https://ide.test/ws', {
    headers: {
      ...headers,
      Upgrade: 'websocket',
      'Sec-WebSocket-Protocol': 'editor-test',
    },
  });
  assert.equal(response.status, 101);
  assert.equal(response.headers.get('Sec-WebSocket-Protocol'), 'editor-test');
  const socket = response.webSocket!;
  socket.accept();
  for (const payload of ['terminal 中文', sample]) {
    const received = new Promise<string | ArrayBuffer | Uint8Array>(
      (ok, fail) => {
        const timer = setTimeout(
          () => fail(Error('Editor echo timed out')),
          10000,
        );
        socket.addEventListener(
          'message',
          ({ data }) => {
            clearTimeout(timer);
            ok(data);
          },
          { once: true },
        );
      },
    );
    socket.send(payload);
    const echoed = await received;
    if (typeof payload === 'string') assert.equal(echoed, payload);
    else assert.deepEqual(Buffer.from(echoed as ArrayBuffer), payload);
  }
  const closed = new Promise<void>((ok) =>
    socket.addEventListener('close', () => ok(), { once: true }),
  );
  child.kill('SIGTERM');
  await closed;
  // Capture the next ticket as a new authenticated control connection on the same host.
  const control = new WebSocket(
    origin.replace(/^http/, 'ws') + '/ws/v1/agent',
    {
      headers: { Authorization: 'Bearer ' + agent.token },
    },
  );
  try {
    const next = () =>
      once(control, 'message', { signal: AbortSignal.timeout(5000) }).then(
        ([raw]) => JSON.parse(raw.toString()),
      );
    assert.equal((await next()).type, 'channel-welcome');
    control.send(
      JSON.stringify({
        v: 1,
        type: 'channel-register',
        vscodeWeb: true,
        ideRelay: true,
      }),
    );
    assert.equal((await next()).type, 'channel-registered');
    const issued = next();
    assert.equal(
      (
        await relay.fetch('https://internal/start', {
          headers: { ...headers, 'x-coc-ide-operation': 'start' },
        })
      ).status,
      200,
    );
    const { ticket } = await issued;
    assert.equal(typeof ticket, 'string');
    const attach = (id: string) =>
      mf.dispatchFetch('http://relay.test/ws/v1/ide/' + id, {
        headers: { Upgrade: 'websocket', Authorization: 'Bearer ' + ticket },
      });
    assert.equal((await attach('other-host')).status, 403);
    const accepted = await attach(host);
    assert.equal(accepted.status, 101);
    assert.equal((await attach(host)).status, 403);
    accepted.webSocket!.accept();
    accepted.webSocket!.close();
  } finally {
    control.terminate();
  }
  console.log(
    'IDE relay passed native HTTP download/upload, WebSocket text/binary, subprotocol and disconnect',
  );
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill();
    await once(child, 'exit');
  }
  wss.close();
  editor.close();
  editor.closeAllConnections();
  await mf.dispose();
  await rm(dir, { recursive: true, force: true });
}
