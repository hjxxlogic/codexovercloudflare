import {
  encryptedFixture,
  fixtureRoutes,
  fixtureStreams,
} from './helpers/encrypted-fixture.ts';
// Synthetic UI stress checks: no production credentials or model tasks.
import assert from 'node:assert/strict';
import { SyntheticDelivery } from './helpers/synthetic-delivery.ts';
const delivery = new SyntheticDelivery();
import { createServer } from 'node:http';
import { readFileSync, mkdirSync } from 'node:fs';
import { resolve, extname, join } from 'node:path';
import { chromium, expect, type Page } from '@playwright/test';
import { WebSocketServer, WebSocket } from 'ws';
import type { Event } from '../packages/protocol/src/index.ts';
import { version as webVersion } from '../package.json';
import { navigationUI } from './helpers/navigation-ui.ts';
import {
  openNavigation,
  openSettings,
  selectHostId,
  selectProjectId,
} from './helpers/workspace-ui.ts';

const artifacts = process.env.COC_ARTIFACT_DIR || '.local/ui-stability';
mkdirSync(artifacts, { recursive: true });
const session = {
  id: 'sample~session',
  title: undefined as string | undefined,
  projectId: 'project',
  mode: 'web',
  state: 'ready',
  running: false,
  autoApproval: false,
  contextUsage: { usedTokens: 112000, contextWindow: 212000 },
  promptQueue: [] as {
    id: string;
    text: string;
    state: string;
    task: unknown;
  }[],
  createdAt: Date.now(),
  updatedAt: Date.now(),
  threadId: 'thread',
};
const otherSession = {
  ...session,
  promptQueue: [] as typeof session.promptQueue,
  id: 'sample~other',
  projectId: 'other-project',
  title: '第二项目对话',
  threadId: 'other-thread',
};
let availableProjects = [
  { id: 'project', name: '示例项目', path: '/workspace/example' },
  { id: 'other-project', name: '第二项目', path: '/workspace/other' },
];
let identity = 'a'.repeat(64);
let online = true,
  logged = true,
  admin = false,
  attachFailures = 0,
  attachCalls = 0;
let approvals: {
  approvalId: string;
  method: string;
  params: Record<string, unknown>;
  submitted?: boolean;
  unsupported?: boolean;
}[] = [];
const approvalAnswers: {
  approvalId: string;
  requestId: string;
  allow: boolean;
  sessionId: string;
}[] = [];
let dropApprovalAck = false;
let stallHistory = false;
let identityFailures = 0;
let hostListError: { code: string; status: number } | undefined;
let identityCalls = 0;
let historyHandshakeFailures = 0;
let historyConnections = 0;
let toolRevision = 90,
  toolReads = 0,
  historyPages = 0;
let controlSyncCalls = 0;
let probeCalls = 0;
let terminalInfoCalls = 0;
let hostNotificationConnections = 0;
const submitted = new Set<string>();
const promptCommands: { requestId: string; text: string; model?: string }[] =
  [];
let modelListFailure = false;
let contentCalls = 0;
const diffPayloads = new Map<number, string>();
const diffReads: { revision: number; offset: number }[] = [];
let holdDiffContinuation = false;
let holdDiffStart = false;
let releaseDiff: (() => void) | undefined;

let pagedHistory:
  | { seq: number; type: string; data: { text: string }; time: number }[]
  | undefined;
let olderPageCalls = 0;
let failOlderPageOnce = false;
let adminSamples = false;
const adminMessage =
  '申请说明：<script>alert(1)</script>\n' + '长留言'.repeat(100);
const adminHost: {
  id: string;
  name: string;
  disabled: boolean;
  online: boolean;
  build?: { version: string };
  agentAccessEmails?: string[];
  accessEmailsOverride?: string[];
} = {
  id: 'sample',
  name: '示例服务器',
  disabled: false,
  online: true,
  build: { version: '0.5.16' },
  agentAccessEmails: ['agent@example.com'],
};
const adminPending = [
  {
    id: 'request-unbound',
    name: '待授权设备-' + 'long-name-'.repeat(12),
    role: 'web',
    code: 'TABLE001',
    message: adminMessage,
    expires: Date.now() + 300000,
  },
  {
    id: 'request-targeted',
    name: '指定目标的客户端',
    role: 'cli',
    code: 'TABLE002',
    requestedHostId: 'sample',
    message: '目标不可改绑',
    expires: Date.now() + 300000,
  },
];
const events: Event[] = [
  { seq: 1, type: 'user', data: { text: '示例任务' }, time: 1 },
  ...[2].map((seq) => ({
    seq,
    type: 'item/completed',
    data: {
      item: {
        id: `tool-${seq}`,
        type: 'commandExecution',
        command: !process.argv.includes('--legacy-layout')
          ? `echo example-${seq}\n` + 'long tool command '.repeat(70)
          : `echo example-${seq}`,
        exitCode: 0,
      },
    },
    time: seq,
  })),
  {
    seq: 3,
    time: 3,
    type: 'turn/diff/updated',
    data: {
      diff: 'diff --git a/example.ts b/example.ts\n-old value\n+new value',
    },
  },
  {
    seq: 4,
    time: 4,
    type: 'turn/plan/updated',
    data: {
      explanation: '示例执行计划',
      plan: [{ step: '更新示例文件', status: 'completed' }],
    },
  },
  {
    seq: 5,
    type: 'item/agentMessage/delta',
    data: {
      delta:
        '任务已完成。\n\n[下载报告](/workspace/example/docs/report.bin:12) · `docs/report.bin` · docs/missing.txt · [项目外文件](/etc/passwd) · [外部网站](https://example.com/) · [文档](docs/report.md) · [文本](docs/plain.txt) · [图片](docs/pixel.png) · [声音](docs/tone.wav) · [视频](docs/clip.webm)',
    },
    time: 5,
  },
  {
    seq: 6,
    revision: 6,
    contentSeq: 6,
    type: 'item/agentMessage/delta',
    data: {},
    time: 6,
  },
];
const threadOperations = new Map<string, any>();
const threadMutations: string[] = [];
const server = createServer((req, res) => {
  const url = new URL(req.url!, 'http://localhost');
  if (url.pathname.startsWith('/api/v1')) {
    const path = url.pathname.slice(7);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('X-CoC-Demand', '1');
    res.setHeader('X-CoC-Delivery', '2');
    let body: unknown = {};
    if ((path === '/auth/me' && !admin) || (!logged && path === '/hosts')) {
      res.statusCode = 401;
      body = { error: { code: 'UNAUTHORIZED', message: 'Login required' } };
    } else if (path === '/auth/login') admin = true;
    else if (path === '/auth/logout') admin = false;
    else if (path === '/admin/devices')
      body = {
        pending: adminSamples ? adminPending : [],
        credentials: adminSamples
          ? [
              {
                id: 'credential-table',
                name: '已授权设备-' + '长名称'.repeat(20),
                role: 'cli',
                hostId: 'sample',
                created: 1700000000000,
                lastSeen: 1700000300000,
              },
              {
                id: 'agent-a',
                name: 'Agent A',
                role: 'agent',
                hostId: 'sample',
                created: 1700000000000,
              },
              {
                id: 'agent-b',
                name: 'Agent B',
                role: 'agent',
                hostId: 'second',
                created: 1700000000000,
                lastSeen: 1700000200000,
              },
              {
                id: 'web-a',
                name: 'user@example.test',
                email: 'user@example.test',
                role: 'web',
                hostId: 'sample',
                created: 1700000000000,
                lastSeen: 1700000100000,
              },
              {
                id: 'web-b',
                name: 'user@example.test',
                email: 'user@example.test',
                role: 'web',
                hostId: 'second',
                created: 1700000100000,
                lastSeen: 1700000200000,
              },
              {
                id: 'other-client',
                name: '另一个 CC',
                role: 'cli',
                hostId: 'second',
                created: 1700000200000,
              },
            ]
          : [],
      };
    else if (path === '/admin/api-keys')
      body = adminSamples
        ? [
            {
              id: 'key-table',
              name: '表格测试 Key',
              role: 'cli',
              hostId: 'sample',
              created: 1700000000000,
            },
          ]
        : [];
    else if (path === '/admin/hosts/sample/build') body = adminHost.build;
    else if (path === '/admin/hosts')
      body = adminSamples
        ? [
            adminHost,
            {
              id: 'second',
              name: '第二服务器',
              disabled: false,
              online: false,
              build: { version: '0.0.1' },
            },
          ]
        : [];
    else if (path === '/hosts') {
      if (hostListError) {
        res.statusCode = hostListError.status;
        body = {
          error: {
            code: hostListError.code,
            message: 'Synthetic host list failure',
          },
        };
      } else
        body = [
          { id: 'sample', name: '示例服务器', online },
          ...(!process.argv.includes('--legacy-layout')
            ? [{ id: 'second', name: '另一台服务器', online: false }]
            : []),
        ];
    } else if (path === '/client/identity') {
      identityCalls++;
      if (identityFailures > 0) {
        identityFailures--;
        res.writeHead(503).end(
          JSON.stringify({
            error: {
              code: 'TEMPORARY',
              message: 'Synthetic identity failure',
            },
          }),
        );
        return;
      }
      body = { identity };
    } else if (path === '/hosts/sample/probe') {
      probeCalls++;
      body = {
        online,
        confirmedAt: Date.now(),
        deliveryInstance: 'ui-agent',
        operationInstance: 'ui-agent',
      };
    } else if (path === '/hosts/sample/terminal') {
      terminalInfoCalls++;
      body = { enabled: false, streaming: 2, deliveryInstance: 'ui-instance' };
    } else if (path === '/admin/hosts/sample/connections')
      body = { targets: ['client-runtime'] };
    else if (
      path === '/hosts/sample/projects' ||
      path === '/hosts/second/projects'
    )
      body = availableProjects;
    else if (path === '/hosts/sample/thread-management') {
      let text = '';
      req.on('data', (chunk) => {
        text += chunk;
      });
      req.on('end', () => {
        const data = JSON.parse(text);
        const requestId = String(req.headers['idempotency-key']);
        const ack = req.headers['x-coc-operation-ack'] === '1';
        if (!ack && !threadOperations.has(requestId)) {
          threadMutations.push(data.operation);
          (session as any).archived = data.operation === 'archive';
          (session as any).deleted = data.operation === 'delete';
          threadOperations.set(requestId, {
            operation: data.operation,
            archived: data.operation === 'archive',
            deleted: data.operation === 'delete',
            partial: false,
            threadIds: ['thread'],
            sessionIds: [session.id],
          });
        }
        const operationId = requestId + (ack ? '-ack' : '');
        threadOperations.set('result:' + operationId, {
          state: 'completed',
          result: ack ? { confirmed: true } : threadOperations.get(requestId),
          intent: {
            owner: identity,
            instance: String(req.headers['x-coc-operation-instance']),
            requestId,
            ...(ack ? { ack: true } : {}),
          },
        });
        res
          .writeHead(202)
          .end(JSON.stringify({ hostId: 'sample', operationId }));
      });
      return;
    } else if (path.startsWith('/hosts/sample/operations/'))
      body = threadOperations.get('result:' + path.split('/').at(-1));
    else if (path === '/sessions')
      body =
        url.searchParams.get('paged') === 'true'
          ? { data: [session, otherSession], nextCursor: null }
          : [session, otherSession];
    else if (path.endsWith('/snapshot')) {
      controlSyncCalls++;
      const selected = path.includes(otherSession.id) ? otherSession : session;
      const after = Number(url.searchParams.get('after'));
      const before = Number(url.searchParams.get('before'));
      const matching = ((pagedHistory ?? events) as typeof events).filter(
        (event) =>
          after
            ? (event.revision ?? event.seq) > after
            : !before || event.seq < before,
      );
      const page = after ? matching.slice(0, 150) : matching.slice(-150);
      const maximum = pagedHistory
        ? 600
        : Math.max(0, ...events.map((event) => event.revision ?? event.seq));
      body = {
        session: { ...selected, running: approvals.length > 0 },
        approvals: approvals.map((approval) => ({
          ...approval,
          runtimeId: 'ui-runtime',
          approvalVersion: 'ui-approval-' + approval.approvalId,
        })),
        history: {
          events: page,
          more: matching.length > page.length,
          direction: after ? 'after' : 'before',
          cursor: after ? (page.at(-1)?.seq ?? after) : (page[0]?.seq ?? 0),
          snapshotSeq: maximum,
        },
      };
    } else if (
      path === '/hosts/sample/threads' ||
      path === '/hosts/second/threads'
    )
      body = { data: [], nextCursor: null };
    else if (path.endsWith('/delivery') && req.method === 'POST') {
      let data = '';
      req.on('data', (chunk) => {
        data += chunk;
      });
      req.on('end', () => {
        const selected = path.split('/')[2];
        const socket = [...controls].find(
          (ws) => controlSessions.get(ws)?.id === selected,
        );
        if (!socket) {
          res.writeHead(503).end(
            JSON.stringify({
              error: {
                code: 'HOST_OFFLINE',
                message: 'Control disconnected',
              },
            }),
          );
          return;
        }
        socket.emit('message', Buffer.from(data));
        res.end(JSON.stringify({ sent: true }));
      });
      return;
    } else if (path.endsWith('/delivery')) {
      body = delivery.read(
        url.searchParams.get('stream')!,
        url.searchParams.get('lane')!,
        Number(url.searchParams.get('seq')) || undefined,
        url.searchParams.get('exchangeId') || undefined,
      );
    } else if (path.startsWith('/hosts/sample/requests/'))
      body = { state: 'submitted' };
    else if (/^\/sessions\/sample~[\w-]+\/attach$/.test(path)) {
      attachCalls++;
      if (attachFailures-- > 0) {
        res.statusCode = 503;
        body = {
          error: { code: 'HOST_OFFLINE', message: 'Temporarily offline' },
        };
      } else body = { ticket: 'synthetic-ticket' };
    } else if (path === '/hosts/sample/files')
      body = { entries: [], next: null, writable: true, maxSize: 20971520 };
    res.end(JSON.stringify(body));
    return;
  }
  const root = resolve(process.env.COC_WEB_DIR || 'dist/web');
  const file = resolve(
    root,
    '.' +
      (url.pathname === '/'
        ? '/index.html'
        : url.pathname === '/diagram'
          ? '/diagram.html'
          : url.pathname),
  );
  if (!file.startsWith(root + '/')) {
    res.statusCode = 403;
    res.end();
    return;
  }
  if (url.pathname === '/diagram')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'; img-src data:; sandbox allow-scripts",
    );
  try {
    res.setHeader(
      'Content-Type',
      (
        {
          '.html': 'text/html',
          '.js': 'text/javascript',
          '.css': 'text/css',
        } as Record<string, string>
      )[extname(file)] || 'application/octet-stream',
    );
    res.end(readFileSync(file));
  } catch {
    res.statusCode = 404;
    res.end();
  }
});
const sockets = new Set<WebSocket>();
const controls = new Set<WebSocket>();
const histories = new Set<WebSocket>();
const automaticAttempts = new Set<string>();
const applyAutomatic = () => {
  if (!session.autoApproval) return;
  for (const approval of approvals) {
    if (
      approval.submitted ||
      approval.unsupported ||
      ![
        'item/commandExecution/requestApproval',
        'item/fileChange/requestApproval',
        'item/permissions/requestApproval',
      ].includes(approval.method) ||
      automaticAttempts.has(approval.approvalId)
    )
      continue;
    automaticAttempts.add(approval.approvalId);
    approvalAnswers.push({
      approvalId: approval.approvalId,
      requestId: 'agent-auto-' + approval.approvalId,
      allow: true,
      sessionId: session.id,
    });
  }
};
const wss = new WebSocketServer({ server });
const controlSessions = new WeakMap<WebSocket, typeof session>();
const sync = (ws: WebSocket) =>
  ws.send(
    JSON.stringify({
      type: 'sync',
      session: {
        ...(controlSessions.get(ws) || session),
        running: approvals.length > 0,
      },
      approvals: approvals.map((approval) => ({
        ...approval,
        runtimeId: 'ui-runtime',
        approvalVersion: 'ui-approval-' + approval.approvalId,
      })),
      events: [],
      more: false,
    }),
  );
wss.on('connection', (ws, request) => {
  if (encryptedFixture(ws, request)) return;
  sockets.add(ws);
  if (
    request.url?.split('?')[0] === '/ws/v1/admin' ||
    request.url?.startsWith('/ws/v1/hosts/')
  ) {
    if (request.url?.startsWith('/ws/v1/hosts/')) hostNotificationConnections++;
    ws.send(JSON.stringify({ type: 'subscribed', revision: 0, demand: 1 }));
    ws.on('close', () => sockets.delete(ws));
    return;
  }
  ws.on('close', () => {
    sockets.delete(ws);
    controls.delete(ws);
    histories.delete(ws);
  });
  controlSessions.set(
    ws,
    request.url?.includes(otherSession.id) ? otherSession : session,
  );
  const history = request.url?.includes('/history/');
  if (history) {
    historyConnections++;
    histories.add(ws);
  }
  if (history) {
    if (historyHandshakeFailures > 0) historyHandshakeFailures--;
    else ws.send(JSON.stringify({ type: 'history-ready' }));
  } else controls.add(ws);
  const send = ws.send.bind(ws);
  ws.send = ((raw: string) =>
    send(
      JSON.stringify(delivery.result(JSON.parse(String(raw)))),
    )) as typeof ws.send;
  ws.on('message', (raw) => {
    const data = delivery.receive(JSON.parse(String(raw)), (frame) =>
      send(JSON.stringify(frame)),
    );
    if (!data) return;
    if (data.type === 'receipt') return;
    if (history && stallHistory) return;
    if (history && ['subscribe', 'ack'].includes(data.operation)) {
      ws.send(
        JSON.stringify({
          type: 'history-window',
          requestId: data.requestId,
          stream: data.stream,
          instance: data.instance,
          exchangeId: data.exchangeId,
          agentInstance: 'history-agent',
          streamSerial: 1,
          creditGeneration: 'history-credit',
          receivedRevision:
            data.operation === 'ack'
              ? data.receivedRevision
              : data.acknowledgedRevision,
          maxRevision: pagedHistory
            ? 600
            : Math.max(0, ...events.map((e) => e.revision ?? e.seq)),
        }),
      );
      return;
    }
    if (history && data.operation === 'page') historyPages++;
    if (history && data.operation === 'content') {
      if (data.seq === 96 && diffPayloads.has(data.revision)) {
        diffReads.push({ revision: data.revision, offset: data.offset });
        const chars = Array.from(diffPayloads.get(data.revision)!);
        const nextOffset = Math.min(chars.length, data.offset + 4096);
        const send = () => {
          if (ws.readyState === WebSocket.OPEN)
            ws.send(
              JSON.stringify({
                type: 'history',
                requestId: data.requestId,
                seq: 96,
                revision: data.revision,
                offset: data.offset,
                text: chars.slice(data.offset, nextOffset).join(''),
                nextOffset,
                more: nextOffset < chars.length,
              }),
            );
        };
        if (
          (holdDiffStart && !data.offset) ||
          (holdDiffContinuation && data.offset)
        )
          releaseDiff = send;
        else send();
        return;
      }
      if (data.seq === 90) {
        toolReads++;
        ws.send(
          JSON.stringify({
            type: 'history',
            requestId: data.requestId,
            seq: 90,
            revision: toolRevision,
            offset: 0,
            text: 'tool output ' + toolRevision,
            nextOffset: 14,
            more: false,
          }),
        );
        return;
      }
      contentCalls++;
      const text =
        data.offset === 0
          ? '第一段'
          : data.offset === 3
            ? '第二段'
            : '完整正文'.repeat(1024);
      const nextOffset = data.offset + text.length;
      setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN)
          ws.send(
            JSON.stringify({
              type: 'history',
              requestId: data.requestId,
              seq: 6,
              revision: 6,
              offset: data.offset,
              text,
              nextOffset,
              more: nextOffset < 6 + 32 * 4096,
            }),
          );
      }, 200);
    } else if (history && pagedHistory) {
      if (data.before) olderPageCalls++;
      const page =
        data.after === undefined
          ? pagedHistory
              .filter((event) => !data.before || event.seq < data.before)
              .slice(-150)
          : [];
      const fail = !!data.before && failOlderPageOnce;
      if (fail) failOlderPageOnce = false;
      const response = JSON.stringify(
        fail
          ? {
              type: 'error',
              requestId: data.requestId,
              error: {
                code: 'HISTORY_UNAVAILABLE',
                message: '模拟历史读取失败',
              },
            }
          : {
              type: 'history',
              requestId: data.requestId,
              events: page,
              more: (page[0]?.seq ?? 1) > 1,
              cursor: page[0]?.seq ?? 600,
              snapshotSeq: 600,
              direction: data.after === undefined ? 'before' : 'after',
            },
      );
      setTimeout(
        () => {
          if (ws.readyState === WebSocket.OPEN) ws.send(response);
        },
        data.before ? 300 : 0,
      );
    } else if (history)
      ws.send(
        JSON.stringify({
          type: 'history',
          requestId: data.requestId,
          events,
          more: false,
          cursor: Math.max(...events.map((e) => e.revision ?? e.seq)),
          snapshotSeq: Math.max(...events.map((e) => e.revision ?? e.seq)),
          direction: data.after === undefined ? 'before' : 'after',
        }),
      );
    else if (data.type === 'auth') {
      ws.send(
        JSON.stringify({
          type: 'attached',
          epoch: 1,
          delivery: 2,
          controller: 'ui-controller',
          control: delivery.control,
        }),
      );
      sync(ws);
    } else if (data.action === 'sync') {
      controlSyncCalls++;
      sync(ws);
    } else if (data.action === 'autoApproval') {
      const selected = controlSessions.get(ws)!;
      selected.autoApproval = data.enabled;
      applyAutomatic();
      if (dropApprovalAck) {
        dropApprovalAck = false;
        ws.close();
      } else {
        ws.send(
          JSON.stringify({
            type: 'ack',
            requestId: data.requestId,
            result: { autoApproval: data.enabled },
          }),
        );
        sync(ws);
      }
    } else if (data.action === 'models') {
      ws.send(
        JSON.stringify(
          modelListFailure
            ? {
                type: 'error',
                requestId: data.requestId,
                error: {
                  code: 'UNSUPPORTED_METHOD',
                  message: 'model/list unavailable',
                },
              }
            : {
                type: 'ack',
                requestId: data.requestId,
                result: {
                  data: data.cursor
                    ? [
                        {
                          model: 'test-model-alt',
                          displayName: 'Test alternative',
                          description: 'Another model',
                        },
                      ]
                    : [
                        {
                          model: 'test-model',
                          displayName: 'Test default',
                          isDefault: true,
                        },
                        {
                          model: 'hidden-model',
                          displayName: 'Hidden',
                          hidden: true,
                        },
                      ],
                  nextCursor: data.cursor ? null : 'second-page',
                },
              },
        ),
      );
    } else if (['enqueue', 'queueCancel', 'queueRun'].includes(data.action)) {
      const selected = controlSessions.get(ws)!;
      if (data.action === 'enqueue')
        selected.promptQueue.push({
          id: data.requestId,
          text: data.text,
          state: 'queued',
          task: {
            stream: 'ui-queue',
            instance: 'ui-agent',
            owner: 'a'.repeat(64),
            controlEpoch: 1,
            requestId: 'web:' + data.requestId,
          },
        });
      else if (data.action === 'queueCancel')
        selected.promptQueue = selected.promptQueue.filter(
          (entry) => entry.id !== data.queueId,
        );
      else
        selected.promptQueue = selected.promptQueue.map((entry) => ({
          ...entry,
          state: entry.id === data.queueId ? 'stopping' : entry.state,
        }));
      ws.send(
        JSON.stringify({
          type: 'ack',
          requestId: data.requestId,
          result: {
            state: data.action === 'enqueue' ? 'queued-local' : 'queue-updated',
          },
        }),
      );
      sync(ws);
    } else if (data.action === 'prompt') {
      submitted.add(data.requestId);
      promptCommands.push(data);
    } else if (data.action === 'approval') {
      approvalAnswers.push({
        approvalId: data.approvalId,
        requestId: data.requestId,
        allow: data.allow,
        sessionId: controlSessions.get(ws)!.id,
      });
      if (dropApprovalAck) {
        dropApprovalAck = false;
        ws.close();
      } else {
        ws.send(
          JSON.stringify({
            type: 'ack',
            requestId: data.requestId,
            result: { state: 'approval-submitted' },
          }),
        );
        // Leave the request in sync snapshots to exercise deduplication after acknowledgement.
        sync(ws);
      }
    }
  });
});
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const browser = await chromium.launch({ headless: true });
async function openMenu(page: Page) {
  if (await page.getByRole('dialog').isVisible())
    await page.getByRole('button', { name: '关闭面板' }).click();
  await page.getByRole('button', { name: '功能菜单' }).click();
}
async function legacyUI() {
  const uiContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const page = await uiContext.newPage();
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  await page.goto(origin);
  await expect(
    page.getByRole('button', { name: '通知所有 coc-agent 更新', exact: true }),
  ).toHaveCount(0);
  await openMenu(page);
  await page.getByRole('button', { name: /^会话记录/ }).click();
  const settings = page.getByRole('region', { name: '连接设置' });
  await expect(settings).toBeVisible();
  assert(
    (await settings.boundingBox())!.y <
      (await page.getByRole('heading', { name: '会话列表' }).boundingBox())!.y,
    'connection settings precede the session list',
  );
  await page.screenshot({
    path: join(artifacts, 'cw-session-connections.png'),
  });
  identityFailures = 4;
  const initialIdentityCalls = identityCalls;
  await page.getByLabel('主机', { exact: true }).selectOption('sample');
  await expect
    .poll(() => identityCalls, { timeout: 15000 })
    .toBe(initialIdentityCalls + 4);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '刷新状态', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '刷新状态', exact: true }),
  ).toBeEnabled();
  await expect
    .poll(() => identityCalls)
    .toBeGreaterThan(initialIdentityCalls + 4);
  historyHandshakeFailures = 1;
  await openMenu(page);
  await page.getByRole('button', { name: /^会话记录/ }).click();
  attachFailures = 4;
  await page.getByRole('button', { name: /进行中的对话/ }).click();
  await page
    .locator('.workspace-context')
    .getByText('已连接', { exact: true })
    .waitFor({ timeout: 90000 });
  assert(attachCalls >= 5, 'ticket recovery continues after three failures');
  await expect
    .poll(() => historyConnections, { timeout: 25000 })
    .toBeGreaterThan(1);
  await expect(page.getByText('示例任务', { exact: true })).toBeVisible();
  const layoutError = page
    .locator('.error')
    .getByRole('button', { name: '关闭', exact: true });
  if (await layoutError.isVisible()) await layoutError.click();
  // Happier's desktop sidebar / mobile drawer use the existing CoC session callbacks.
  const beforeNavigation = attachCalls;
  const navigation = page.getByRole('button', {
    name: '打开会话导航',
    exact: true,
  });
  await navigation.click();
  const drawer = page.getByRole('dialog', { name: '会话导航', exact: true });
  await expect(drawer).toBeVisible();
  await drawer.getByLabel('搜索会话导航').fill('no-such-cw-session');
  await expect(drawer.getByText('没有匹配的已加载会话。')).toBeVisible();
  await drawer.getByLabel('搜索会话导航').fill('');
  await page.keyboard.press('Escape');
  await expect(navigation).toBeFocused();
  await expect(drawer).not.toBeVisible();
  await page.screenshot({
    path: join(artifacts, 'happier-mobile.png'),
    fullPage: true,
  });
  await navigation.click();
  await drawer.locator('.session.active').click();
  await expect(drawer).not.toBeVisible();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(page.locator('aside.happier-sidebar')).toBeVisible();
  await expect(
    page.locator('aside.happier-sidebar .session.active'),
  ).toBeVisible();
  const sidebarBox = (await page
    .locator('aside.happier-sidebar')
    .boundingBox())!;
  const conversationBox = (await page.locator('.conversation').boundingBox())!;
  assert(
    sidebarBox.x + sidebarBox.width <= conversationBox.x + 1,
    'sidebar is beside the conversation',
  );
  const infoBox = (await page
    .getByRole('button', { name: '打开会话详情', exact: true })
    .boundingBox())!;
  const refreshBox = (await page
    .getByRole('button', { name: '刷新状态', exact: true })
    .boundingBox())!;
  assert(
    infoBox.x + infoBox.width <= refreshBox.x,
    JSON.stringify({ infoBox, refreshBox }),
  );
  assert.equal(sidebarBox.y, 0, 'sidebar spans from the top of the viewport');
  assert(
    (await page.locator('.happier-session-heading').boundingBox())!.height <=
      64,
  );
  await page.screenshot({
    path: join(artifacts, 'happier-desktop.png'),
    fullPage: true,
  });
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
  );
  assert.equal(
    attachCalls,
    beforeNavigation,
    'navigating the current session does not reconnect or submit',
  );
  await page.setViewportSize({ width: 390, height: 844 });
  console.log(
    'PASS: Happier desktop navigation, mobile drawer, search, selection, Escape/focus and no duplicate connection',
  );

  const reconnectDraft = '断网后保留的草稿';
  await page.getByLabel('任务内容').fill(reconnectDraft);
  const beforeNetworkLoss = attachCalls;
  attachFailures = 3;
  for (const ws of controls) ws.terminate();
  await expect
    .poll(() => attachCalls, { timeout: 20000 })
    .toBe(beforeNetworkLoss + 3);
  attachFailures = 0;
  await page.evaluate(() => {
    for (let i = 0; i < 3; i++) window.dispatchEvent(new Event('online'));
  });
  await page
    .locator('.workspace-context')
    .getByText('已连接', { exact: true })
    .waitFor({ timeout: 10000 });
  assert.equal(
    attachCalls,
    beforeNetworkLoss + 4,
    'online events coalesce one reconnect',
  );
  await expect(page.getByLabel('任务内容')).toHaveValue(reconnectDraft);
  assert.equal(promptCommands.length, 0, 'recovery does not submit a task');
  for (const ws of controls) ws.close(4009, 'Control taken over');
  await expect(page.locator('.workspace-context')).toContainText(
    '其他设备控制',
  );
  const afterTakeover = attachCalls;
  await page.evaluate(() => {
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(1200);
  assert.equal(
    attachCalls,
    afterTakeover,
    'recovery does not override a takeover',
  );
  await page.reload();
  await page
    .locator('.workspace-context')
    .getByText('已连接', { exact: true })
    .waitFor();
  console.log(
    'PASS: repeated ticket failures, online recovery coalescing, draft preservation, no model submissions and no automatic takeover',
  );
  await page.getByLabel('任务内容').fill('');
  const group = page.locator('.tool-group');
  assert.equal(await group.count(), 1);
  assert.equal(await group.getAttribute('open'), null);
  assert.match(await group.locator(':scope > summary').innerText(), /3 项/);
  const diffEntry = group.locator('.tool-output[data-event-seq="3"]');
  const planEntry = group.locator('.tool-output[data-event-seq="4"]');
  await expect(diffEntry.locator('summary')).not.toBeVisible();
  await group.locator(':scope > summary').click();
  await expect(diffEntry.locator('summary')).toHaveText('代码差异');
  await expect(planEntry.locator('summary')).toHaveText('执行计划');
  await diffEntry.locator('summary').click();
  await expect(diffEntry.locator('.diff-add')).toContainText('+new value');
  await expect(diffEntry.locator('.diff-remove')).toContainText('-old value');
  await planEntry.locator('summary').click();
  await expect(planEntry).toContainText('更新示例文件');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await group.screenshot({
      path: join(artifacts, `tool-details-${width}.png`),
    });
  }
  await group.locator(':scope > summary').click();
  await expect(diffEntry.locator('summary')).not.toBeVisible();
  await page.getByLabel('任务内容').fill('/model');
  await page.getByLabel('任务内容').press('Enter');
  await expect(
    page.getByRole('heading', { name: '选择模型', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: /Test alternative/ }),
  ).toBeEnabled();
  await expect(page.getByRole('button', { name: /Hidden/ })).toHaveCount(0);
  assert.equal(
    submitted.size,
    0,
    '/model is a local command and never a model task',
  );
  await page.screenshot({ path: join(artifacts, 'cw-models-mobile.png') });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({ path: join(artifacts, 'cw-models-desktop.png') });
  modelListFailure = true;
  await page.getByRole('button', { name: '刷新模型列表' }).click();
  await expect(page.locator('.model-picker').getByRole('alert')).toContainText(
    'model/list unavailable',
  );
  modelListFailure = false;
  await page.getByRole('button', { name: '刷新模型列表' }).click();
  await page.getByRole('button', { name: /Test alternative/ }).click();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(page.locator('.model-toggle')).toContainText('test-model-alt');
  await page.reload();
  await expect(page.locator('.model-toggle')).toContainText('test-model-alt');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel('任务内容').fill('发送状态测试');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const progress = page.locator('.thinking');
  await expect(progress).toContainText('正在发送给 Codex…');
  await page.screenshot({ path: join(artifacts, 'cw-sending.png') });
  await page.waitForFunction(
    () => document.querySelector('textarea')?.value === '',
  );
  await expect.poll(() => submitted.size).toBeGreaterThan(0);
  const requestId = [...submitted][0];
  assert(requestId, 'prompt reaches the relay');
  assert.equal(
    promptCommands.at(-1)?.model,
    'test-model-alt',
    'selected model reaches the prompt',
  );
  for (const ws of controls)
    ws.send(JSON.stringify({ type: 'ack', requestId, result: {} }));
  await expect(progress).toContainText('已发送，等待 Codex 回复…');
  const emit = (seq: number, type: string, data = {}) => {
    for (const ws of controls)
      ws.send(
        JSON.stringify({
          type: 'event',
          event: { seq, type, data, time: seq },
        }),
      );
  };
  emit(1000, 'turn/started');
  await expect(progress).toContainText('已发送，等待 Codex 回复…');
  await page.locator('.model-toggle').click();
  await expect(
    page.getByRole('button', { name: /Test default/ }),
  ).toBeDisabled();
  await page.getByRole('button', { name: '关闭面板' }).click();
  emit(1001, 'item/agentMessage/delta', {
    itemId: 'status-reply',
    delta: '收到消息',
  });
  await expect(progress).toContainText('Codex 正在回复…');
  await page.screenshot({ path: join(artifacts, 'cw-replying.png') });
  emit(1002, 'turn/completed');
  await expect(progress).toHaveCount(0);
  submitted.clear();
  await page.getByLabel('任务内容').fill('提交结果不明测试');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(progress).toContainText('正在发送给 Codex…');
  await page.waitForFunction(
    () => document.querySelector('textarea')?.value === '',
  );
  const unknownRequestId = [...submitted][0];
  assert(unknownRequestId);
  for (const code of ['RESULT_UNKNOWN', 'SESSION_BUSY']) {
    for (const ws of controls)
      ws.send(
        JSON.stringify({
          type: 'error',
          requestId: unknownRequestId,
          error: { code, message: 'synthetic submission error' },
        }),
      );
    await expect(progress).toHaveCount(0);
    if (code === 'RESULT_UNKNOWN')
      await expect(page.locator('.submission-state')).toContainText(
        '任务提交结果待确认',
      );
  }
  await expect(page.locator('.submission-state')).toHaveCount(0);
  await expect(page.getByLabel('任务内容')).toHaveValue('提交结果不明测试');
  submitted.clear();
  const languageDraft = '中英文切换保留草稿 / keep this draft';
  await page.getByLabel('任务内容').fill(languageDraft);
  const returnLatest = page.getByRole('button', {
    name: '返回最新内容',
    exact: true,
  });
  if (await returnLatest.isVisible()) {
    await returnLatest.click();
    await expect(returnLatest).toHaveCount(0);
  }
  let languageAttachCalls: number;
  // Busy composers enqueue without stopping or submitting another prompt.
  approvals = [
    {
      approvalId: 'queue-busy',
      method: 'item/commandExecution/requestApproval',
      params: { command: 'echo queue test' },
    },
  ];
  for (const ws of controls) sync(ws);
  const queuePanel = page.getByRole('region', {
    name: '排队消息',
    exact: true,
  });
  const queuePromptCount = promptCommands.length;
  await page.getByLabel('任务内容').fill('忙时排队测试消息');
  await page.getByRole('button', { name: '排队消息', exact: true }).click();
  await expect(
    queuePanel.getByText('忙时排队测试消息', { exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel('任务内容')).toHaveValue('');
  await page.screenshot({
    path: join(artifacts, 'cw-prompt-queue-mobile.png'),
  });
  await page.reload();
  await expect(
    queuePanel.getByText('忙时排队测试消息', { exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({
    path: join(artifacts, 'cw-prompt-queue-desktop.png'),
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await queuePanel
    .getByRole('button', { name: '立即执行', exact: true })
    .click();
  await expect(
    queuePanel.getByText('正在停止，随后执行', { exact: true }),
  ).toBeVisible();
  await queuePanel
    .getByRole('button', { name: '取消排队', exact: true })
    .click();
  await expect(queuePanel).toHaveCount(0);
  assert.equal(
    promptCommands.length,
    queuePromptCount,
    'busy input uses queue admission instead of prompt',
  );
  approvals = [];
  for (const ws of controls) sync(ws);
  await page.getByLabel('任务内容').fill(languageDraft);
  languageAttachCalls = attachCalls;
  const beforeControlSync = controlSyncCalls;
  const beforeProbe = probeCalls;
  const beforeNotifications = hostNotificationConnections;
  // Persist a message without delivering a live notification on either channel.
  events.push({
    seq: 8,
    type: 'user',
    data: { text: '刷新补回漏掉的消息' },
    time: 8,
  });
  await expect(
    page.getByText('刷新补回漏掉的消息', { exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: '刷新状态', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '刷新状态', exact: true }),
  ).toBeEnabled();
  await expect(page.getByLabel('任务内容')).toHaveValue(languageDraft);
  await expect(
    page.getByText('刷新补回漏掉的消息', { exact: true }),
  ).toBeVisible();
  assert(
    controlSyncCalls > beforeControlSync,
    'refresh confirms session state',
  );
  assert.equal(
    attachCalls,
    languageAttachCalls,
    'manual refresh preserves the active controller',
  );
  assert.equal(
    probeCalls,
    beforeProbe,
    'fresh session snapshot replaces redundant probe',
  );
  assert.equal(
    hostNotificationConnections,
    beforeNotifications,
    'healthy notification socket survives refresh',
  );
  // A request error during a live conversation is not a logout signal.
  for (const error of [
    { code: 'INVALID_REQUEST', status: 400 },
    { code: 'INTERNAL_ERROR', status: 500 },
  ]) {
    hostListError = error;
    await page.getByRole('button', { name: '刷新状态', exact: true }).click();
    await expect(
      page.getByRole('button', { name: '刷新状态', exact: true }),
    ).toBeEnabled();
    await expect(page.getByRole('alert')).toContainText(error.code);
    await expect(page.getByLabel('任务内容')).toHaveValue(languageDraft);
    await expect(
      page.getByText('刷新补回漏掉的消息', { exact: true }),
    ).toBeVisible();
    assert.equal(
      attachCalls,
      languageAttachCalls,
      'request error preserves the current controller',
    );
  }
  hostListError = undefined;
  await page.getByRole('alert').getByRole('button', { name: '关闭' }).click();
  const messagesForRefresh = page.getByRole('log', { name: '对话消息' });
  const beforeBottomRefresh = controlSyncCalls;
  await messagesForRefresh.evaluate(async (element) => {
    element.scrollTop = 0;
    await new Promise(requestAnimationFrame);
    element.scrollTop = element.scrollHeight;
    await new Promise(requestAnimationFrame);
  });
  assert.equal(
    controlSyncCalls,
    beforeBottomRefresh,
    'programmatic follow-to-bottom does not refresh',
  );
  await messagesForRefresh.dispatchEvent('wheel', { deltaY: -30 });
  assert.equal(
    controlSyncCalls,
    beforeBottomRefresh,
    'scrolling upward does not refresh',
  );
  events.push({
    seq: 9,
    type: 'user',
    data: { text: '滚到底部自动补回的消息' },
    time: 9,
  });
  await messagesForRefresh.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    for (let i = 0; i < 20; i++)
      element.dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, deltaY: 60 }),
      );
  });
  await expect(
    page.getByText('滚到底部自动补回的消息', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: '刷新状态', exact: true }),
  ).toBeEnabled();
  assert.equal(
    controlSyncCalls,
    beforeBottomRefresh + 1,
    'a continuous bottom wheel gesture refreshes once',
  );
  await expect(page.getByLabel('任务内容')).toHaveValue(languageDraft);
  assert.equal(
    attachCalls,
    languageAttachCalls,
    'bottom refresh preserves the active controller',
  );
  await new Promise((done) => setTimeout(done, 1100));
  events.push({
    seq: 10,
    type: 'user',
    data: { text: '手机底部滑动补回的消息' },
    time: 10,
  });
  await messagesForRefresh.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(
      new TouchEvent('touchstart', {
        bubbles: true,
        touches: [
          new Touch({
            identifier: 1,
            target: element,
            clientX: 50,
            clientY: 300,
          }),
        ],
      }),
    );
    for (const y of [280, 260, 240])
      element.dispatchEvent(
        new TouchEvent('touchmove', {
          bubbles: true,
          touches: [
            new Touch({
              identifier: 1,
              target: element,
              clientX: 50,
              clientY: y,
            }),
          ],
        }),
      );
    element.dispatchEvent(
      new TouchEvent('touchend', { bubbles: true, touches: [] }),
    );
  });
  await expect(
    page.getByText('手机底部滑动补回的消息', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: '刷新状态', exact: true }),
  ).toBeEnabled();
  assert.equal(
    controlSyncCalls,
    beforeBottomRefresh + 2,
    'a bottom touch gesture refreshes once',
  );
  // A stalled history socket must not prevent the independent HTTP snapshot.
  const beforeHistoryReconnect = historyConnections;
  const beforeStalledRefresh = controlSyncCalls;
  stallHistory = true;
  await page.getByRole('button', { name: '刷新状态', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '刷新状态', exact: true }),
  ).toBeEnabled({ timeout: 20000 });
  assert(
    controlSyncCalls > beforeStalledRefresh,
    'Refresh reads an authoritative snapshot',
  );
  assert.equal(
    historyConnections,
    beforeHistoryReconnect,
    'Successful direct refresh preserves the history socket',
  );
  assert.equal(
    attachCalls,
    languageAttachCalls,
    'Successful direct refresh preserves control',
  );
  stallHistory = false;
  // Another device takes control while this browser is away. Recovery must
  // work with a closed control socket and an OPEN but stalled history socket.
  for (const ws of controls) ws.close(4009, 'taken over');
  await expect(page.locator('.workspace-context')).toContainText(
    '其他设备控制',
  );
  const observerAttachCalls = attachCalls;
  stallHistory = true;
  events.push({
    seq: 80,
    type: 'user',
    data: { text: '手机交互后电脑只读恢复的最新消息' },
    time: 80,
  });
  await page.evaluate(() =>
    document.dispatchEvent(new Event('visibilitychange')),
  );
  await expect(
    page.getByText('手机交互后电脑只读恢复的最新消息', { exact: true }),
  ).toBeVisible();
  assert.equal(
    attachCalls,
    observerAttachCalls,
    'observer recovery never takes control',
  );
  stallHistory = false;
  // Reopen normally for the remaining control-oriented checks.
  await page.reload();
  await page
    .locator('.workspace-context')
    .getByText('已连接', { exact: true })
    .waitFor();
  // Reliable result recovery can stall without holding the conversation snapshot.
  let stalledDelivery = false;
  const stallDelivery = async (route: import('@playwright/test').Route) => {
    stalledDelivery = true;
    await new Promise<void>((resolve) => setTimeout(resolve, 22000));
    await route.abort().catch(() => {});
  };
  await fixtureRoutes.route('**/api/v1/sessions/**/delivery*', stallDelivery);
  const beforeIndependentSnapshot = controlSyncCalls;
  await page.getByRole('button', { name: '刷新状态', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '刷新状态', exact: true }),
  ).toBeEnabled({ timeout: 10000 });
  assert(stalledDelivery, 'recovery encountered a stalled delivery lane');
  assert(
    controlSyncCalls > beforeIndependentSnapshot,
    'snapshot refresh bypasses stalled command recovery',
  );
  await fixtureRoutes.unroute('**/api/v1/sessions/**/delivery*', stallDelivery);
  // A stalled HTTP read must release the refresh button at the total deadline.
  let stalledSnapshot = false;
  const stallSnapshot = async (route: import('@playwright/test').Route) => {
    stalledSnapshot = true;
    await new Promise<void>((resolve) => setTimeout(resolve, 22000));
    await route.abort().catch(() => {});
  };
  await fixtureRoutes.route('**/api/v1/sessions/**/snapshot*', stallSnapshot);
  await page.getByRole('button', { name: '刷新状态', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '刷新状态', exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole('button', { name: '刷新状态', exact: true }),
  ).toBeEnabled({ timeout: 25000 });
  assert(stalledSnapshot, 'the test stalled a real snapshot read');
  await expect(page.getByRole('alert')).toContainText(
    '刷新超时，已恢复操作；请稍后重试。',
  );
  await fixtureRoutes.unroute('**/api/v1/sessions/**/snapshot*', stallSnapshot);
  await expect(page.getByLabel('任务内容')).toHaveValue(languageDraft);
  await page.getByRole('button', { name: '刷新状态', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '刷新状态', exact: true }),
  ).toBeEnabled();
  languageAttachCalls = attachCalls;
  await openMenu(page);
  await page.getByLabel('语言 / Language').selectOption('en');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page).toHaveTitle('Remote Codex');
  await expect(
    page.getByRole('navigation', { name: 'Feature menu' }),
  ).toBeVisible();
  await expect(group.locator(':scope > summary')).toContainText('3 items');
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('Task', { exact: true })).toHaveValue(
    languageDraft,
  );
  await expect(page.getByText('示例任务', { exact: true })).toBeVisible();
  await expect(page.getByText('任务已完成。', { exact: true })).toBeVisible();
  assert.equal(
    attachCalls,
    languageAttachCalls,
    'language switching does not reconnect',
  );
  await page.getByRole('button', { name: 'Feature menu' }).click();
  await page.getByRole('button', { name: /^Workspace files/ }).click();
  await expect(
    page.getByRole('heading', { name: 'Workspace files' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Upload file', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Close panel' }).click();
  await page.reload();
  await expect(page.getByLabel('Task', { exact: true })).toHaveValue(
    languageDraft,
  );
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  for (const viewport of [
    { width: 1280, height: 900 },
    { width: 390, height: 480 },
  ]) {
    await page.setViewportSize(viewport);
    await page.getByRole('button', { name: 'Feature menu' }).click();
    await expect(page.getByLabel('语言 / Language')).toBeVisible();
    await expect(
      page.getByRole('button', {
        name: 'Switch to Administrator mode',
        exact: true,
      }),
    ).toBeVisible();
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      'English menu has no horizontal overflow',
    );
    await page.screenshot({
      path: join(artifacts, `cw-english-${viewport.width}.png`),
    });
    await page.keyboard.press('Escape');
  }
  await page.getByRole('button', { name: 'Feature menu' }).click();
  await page.getByLabel('语言 / Language').selectOption('zh-CN');
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect(page).toHaveTitle('远程 Codex');
  await expect(group.locator(':scope > summary')).toContainText('3 项');
  await page.keyboard.press('Escape');
  await page.getByLabel('任务内容').fill('');
  await page.setViewportSize({ width: 390, height: 844 });
  const downloadBytes = Buffer.alloc(65539, 255);
  const fileReads: {
    projectId: string;
    path: string;
    offset: number;
    version?: string;
  }[] = [];
  const previewFiles = new Map<string, Buffer>();
  await fixtureRoutes.route('**/api/v1/hosts/sample/files', async (route) => {
    const data = route.request().postDataJSON();
    if (!['read', 'list'].includes(data.operation)) return route.continue();
    fileReads.push(data);
    if (data.path === 'docs/missing.txt')
      return route.fulfill({
        headers: { 'X-CoC-Demand': '1', 'X-CoC-Delivery': '2' },
        status: 404,
        json: { error: { code: 'NOT_FOUND', message: 'File not found' } },
      });
    if (data.operation === 'list')
      return route.fulfill({
        headers: { 'X-CoC-Demand': '1', 'X-CoC-Delivery': '2' },
        json: {
          entries: [{ name: 'report.md', directory: false, size: 512 }],
          next: null,
          writable: true,
          maxSize: 20971520,
        },
      });
    const bytes = previewFiles.get(data.path) || downloadBytes;
    const chunk = bytes.subarray(data.offset, data.offset + 65536);
    await route.fulfill({
      headers: { 'X-CoC-Demand': '1', 'X-CoC-Delivery': '2' },
      json: {
        data: chunk.toString('base64'),
        size: bytes.length,
        offset: data.offset + chunk.length,
        version: 'report-v1',
      },
    });
  });
  const missingWindow = page.context().waitForEvent('page');
  await page
    .getByRole('link', { name: '预览 docs/missing.txt', exact: true })
    .click({ modifiers: ['Control'] });
  const missingPreview = await missingWindow;
  await expect(missingPreview.getByRole('alert')).toContainText('NOT_FOUND');
  await missingPreview.close();
  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    const readingHeight = await page.evaluate(() =>
      ['.messages', '.happier-session-heading', '.workbench-toolbar'].reduce(
        (height, selector) =>
          height +
          (document.querySelector(selector)?.getBoundingClientRect().height ||
            0),
        0,
      ),
    );
    assert(
      readingHeight > viewport.height * 0.65,
      JSON.stringify({ ...viewport, readingHeight }),
    );
  }
  for (const viewport of [
    { width: 1280, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    const saved = page.waitForEvent('download');
    await page
      .getByRole('link', { name: '下载 docs/report.bin', exact: true })
      .first()
      .click();
    const download = await saved;
    assert.equal(download.suggestedFilename(), 'report.bin');
    assert.deepEqual(readFileSync((await download.path())!), downloadBytes);
    await expect(
      page
        .getByRole('link', { name: '下载 docs/report.bin', exact: true })
        .first(),
    ).toHaveAttribute('aria-disabled', 'false');
    await page.screenshot({
      path: join(artifacts, `chat-download-${viewport.width}.png`),
    });
  }
  const markdown =
    '# Rendered report\n\n| Result | Value |' +
    Array(45).fill('ExtraColumn').join(' | ') +
    ' |\n| --- | --- |' +
    Array(45).fill('---').join(' | ') +
    ' |\n| Status | OK |' +
    Array(45).fill('ExtraCell').join(' | ') +
    ' |\n\n```js\nconst safe = true;\n```\n\n```mermaid\nflowchart LR\n  A[Start] --> B[End]\n```\n\n<script>window.previewUnsafe = true</script>\n[bad](javascript:alert(1))';
  const plain =
    '<script>window.previewUnsafe = true</script>\n正文 <img src=x onerror=alert(1)>';
  previewFiles.set('docs/report.md', Buffer.from(markdown));
  previewFiles.set('docs/plain.txt', Buffer.from(plain));
  previewFiles.set('report.md', Buffer.from(markdown));
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator('.message .document-tools')).toHaveCount(0);
  await expect(page.locator('.workbench-toolbar')).toHaveCount(0);
  async function workbenchAction(name: string) {
    await page.getByRole('button', { name: '功能菜单', exact: true }).click();
    await page
      .locator('.workbench-menu-items')
      .getByRole('button', { name, exact: true })
      .click();
    await expect(
      page.getByRole('navigation', { name: '功能菜单', exact: true }),
    ).not.toBeVisible();
  }
  async function dragPane(label: string, dx: number, dy: number) {
    const handle = page.getByRole('separator', { name: label, exact: true });
    const box = (await handle.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      box.x + box.width / 2 + dx,
      box.y + box.height / 2 + dy,
      { steps: 6 },
    );
    await page.mouse.up();
  }
  await workbenchAction('外观');
  await page.getByLabel('主题', { exact: true }).selectOption('light');
  await expect(page.locator('.cw-workbench')).toHaveAttribute(
    'data-theme',
    'light',
  );
  await workbenchAction('文件浏览器');
  const sidebarBefore = (await page
    .locator('.workbench-sidebar')
    .boundingBox())!.width;
  await dragPane('调整文件浏览器宽度', 64, 0);
  await expect
    .poll(
      async () =>
        (await page.locator('.workbench-sidebar').boundingBox())!.width,
    )
    .toBeGreaterThan(sidebarBefore + 50);
  await page.getByRole('separator', { name: '调整文件浏览器宽度' }).focus();
  await page.keyboard.press('ArrowRight');
  const savedWidth = await page.evaluate(
    () => JSON.parse(localStorage.getItem('coc-workbench-v1')!).width,
  );
  assert(savedWidth > sidebarBefore + 64);

  async function enterFullscreen(selector: string) {
    const pane = page.locator(selector);
    await pane
      .locator('.pane-heading')
      .getByRole('button', { name: '全屏', exact: true })
      .click();
    await expect(
      pane.getByRole('button', { name: '退出全屏', exact: true }),
    ).toBeFocused();
    await expect
      .poll(async () => {
        const box = (await pane.boundingBox())!;
        const viewport = page.viewportSize()!;
        return (
          Math.abs(box.x) +
          Math.abs(box.y) +
          Math.abs(box.width - viewport.width) +
          Math.abs(box.height - viewport.height)
        );
      })
      .toBeLessThan(2);
    await expect(pane.locator(':scope > .pane-resizer')).not.toBeVisible();
    assert(
      await page
        .getByRole('button', { name: '刷新状态', exact: true })
        .evaluate((node) => !!node.closest('[inert]')),
      'background is inert',
    );
  }
  await page.getByLabel('筛选已加载项').fill('report');
  await enterFullscreen('.workbench-sidebar');
  await page.keyboard.press('Escape');
  await expect(
    page
      .locator('.workbench-sidebar')
      .getByRole('button', { name: '全屏', exact: true }),
  ).toBeFocused();
  await expect(page.getByLabel('筛选已加载项')).toHaveValue('report');
  assert.equal(
    (await page.locator('.workbench-sidebar').boundingBox())!.width,
    savedWidth,
  );
  // Opening a file from fullscreen returns to the split view.
  await enterFullscreen('.workbench-sidebar');
  await page
    .getByRole('button', { name: /report.md.*KiB|report.md.*B/ })
    .click();
  const sidePreview = page.locator('.workbench-preview');
  await expect(
    sidePreview.getByRole('heading', { name: 'Rendered report' }),
  ).toBeVisible();
  await expect(sidePreview.locator('a[href^="javascript:"]')).toHaveCount(0);
  const previewDiagram = sidePreview.locator(
    '.rich-code[data-language="mermaid"]',
  );
  await previewDiagram.scrollIntoViewIfNeeded();
  await expect(
    previewDiagram.frameLocator('iframe').locator('html'),
  ).toHaveAttribute('data-theme', 'light');
  await expect(
    previewDiagram.frameLocator('iframe').locator('svg'),
  ).toBeVisible();
  await page.getByLabel('主题', { exact: true }).selectOption('dark');
  await expect(
    previewDiagram.frameLocator('iframe').locator('html'),
  ).toHaveAttribute('data-theme', 'dark');
  await expect(
    previewDiagram.frameLocator('iframe').locator('svg'),
  ).toBeVisible();
  await page.getByLabel('主题', { exact: true }).selectOption('light');
  await expect(
    previewDiagram.frameLocator('iframe').locator('html'),
  ).toHaveAttribute('data-theme', 'light');
  const previewBefore = (await sidePreview.boundingBox())!.width;
  await dragPane('调整文件预览宽度', -64, 0);
  assert((await sidePreview.boundingBox())!.width > previewBefore + 50);

  await expect(page.locator('.cw-workbench')).not.toHaveAttribute(
    'data-fullscreen',
  );
  await enterFullscreen('.workbench-preview');
  const nestedTable = sidePreview.locator('.table-scroll');
  await nestedTable.getByRole('button', { name: '全屏', exact: true }).click();
  await expect(nestedTable).toHaveClass(/element-fullscreen/);
  assert.equal((await nestedTable.boundingBox())!.width, 1440);
  await page.keyboard.press('Escape');
  await expect(nestedTable).not.toHaveClass(/element-fullscreen/);
  await expect(page.locator('.cw-workbench')).toHaveAttribute(
    'data-fullscreen',
    'preview',
  );
  await page.keyboard.press('Escape');
  await expect(page.locator('.cw-workbench')).not.toHaveAttribute(
    'data-fullscreen',
  );
  assert.equal(
    await page.locator('[inert]').count(),
    0,
    'nested exit restores background interactivity',
  );
  await sidePreview.getByLabel('本文件查找').fill('Status');
  await enterFullscreen('.workbench-preview');
  await page.screenshot({
    path: join(artifacts, 'preview-fullscreen-desktop.png'),
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileFullscreen = (await sidePreview.boundingBox())!;
  assert.equal(mobileFullscreen.width, 390);
  assert.equal(mobileFullscreen.height, 844);
  await page.screenshot({
    path: join(artifacts, 'preview-fullscreen-mobile.png'),
  });
  await sidePreview
    .getByRole('button', { name: '退出全屏', exact: true })
    .click();
  await expect(sidePreview.getByLabel('本文件查找')).toHaveValue('Status');
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(
    page.getByRole('separator', { name: '调整文件预览宽度' }),
  ).toBeVisible();
  await sidePreview.getByRole('button', { name: '引用到对话' }).click();
  await expect(page.getByLabel('任务内容')).toHaveValue('report.md');
  await page.getByLabel('任务内容').fill('');
  await workbenchAction('命令输出');
  await expect(page.locator('.command-output')).toBeVisible();
  const outputBefore = (await page.locator('.command-output').boundingBox())!
    .height;
  await dragPane('调整命令输出高度', 0, -60);
  assert(
    (await page.locator('.command-output').boundingBox())!.height >
      outputBefore + 45,
  );

  const restoredOutputHeight = (await page
    .locator('.output-shell')
    .boundingBox())!.height;
  await enterFullscreen('.output-shell');
  await page.keyboard.press('Escape');
  assert.equal(
    (await page.locator('.output-shell').boundingBox())!.height,
    restoredOutputHeight,
  );
  await page.screenshot({ path: join(artifacts, 'workbench-light-1440.png') });
  await page
    .locator('.command-output')
    .getByRole('button', { name: '收起' })
    .click();
  const infoBeforeTerminal = terminalInfoCalls;
  let heldTerminalModule = false;
  const terminalModule = /\/assets\/terminal-[^/]+\.js$/;
  await page.route(terminalModule, async (route) => {
    heldTerminalModule = true;
    // The metadata read must run while the optional engine is still loading.
    await expect.poll(() => terminalInfoCalls).toBe(infoBeforeTerminal + 1);
    await route.continue();
  });
  await workbenchAction('Terminal');
  await expect(page.locator('.interactive-terminal')).toBeVisible();
  assert(
    heldTerminalModule,
    'startup regression actually held the engine download',
  );
  assert.equal(
    terminalInfoCalls,
    infoBeforeTerminal + 1,
    'mount reuses the parallel info read',
  );
  await page.unroute(terminalModule);
  for (const height of [720, 650]) {
    await page.setViewportSize({ width: 1280, height });
    const split = await page.evaluate(() => ({
      terminalTop: document
        .querySelector('.terminal-shell')!
        .getBoundingClientRect().top,
      composerBottom: document
        .querySelector('.composer')!
        .getBoundingClientRect().bottom,
    }));
    assert(split.composerBottom <= split.terminalTop, JSON.stringify(split));
    await page.getByLabel('任务内容').fill('terminal split draft');
    await expect(page.getByLabel('任务内容')).toBeVisible();
    await page.getByLabel('任务内容').fill('');
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await enterFullscreen('.terminal-shell');
  await page
    .locator('.interactive-terminal')
    .getByRole('button', { name: '收起', exact: true })
    .click();
  await expect(page.locator('.cw-workbench')).not.toHaveAttribute(
    'data-fullscreen',
  );
  await expect(
    page.getByRole('button', { name: '刷新状态', exact: true }),
  ).toBeEnabled();
  await workbenchAction('文件浏览器');
  await workbenchAction('外观');
  await page.getByLabel('主题', { exact: true }).selectOption('dark');
  await page.getByRole('button', { name: '快捷操作', exact: true }).click();
  const quick = page.getByRole('dialog', { name: '快捷操作', exact: true });
  await expect(quick).toBeVisible();
  await quick
    .getByRole('button', { name: '搜索已加载对话', exact: true })
    .click();
  await expect(page.getByLabel('搜索已加载对话')).toBeFocused();
  await page.getByLabel('启用 Ctrl+Alt+K 快捷操作').check();
  await page.getByLabel('对话消息', { exact: true }).focus();
  await page.keyboard.press('Control+Alt+k');
  await expect(quick).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(quick).not.toBeVisible();
  await page.getByLabel('启用 Ctrl+Alt+K 快捷操作').uncheck();
  const loadedExport = page.waitForEvent('download');
  await page
    .getByRole('button', { name: '导出已加载对话', exact: true })
    .click();
  assert.match(
    readFileSync((await (await loadedExport).path())!, 'utf8'),
    /仅包含已加载消息，可能不完整/,
  );
  await page.evaluate(`window.originalNotification = window.Notification;
    Object.defineProperty(window, 'Notification', { configurable: true,
      value: { permission: 'default', requestPermission: () => Promise.resolve('denied') } });`);
  await page.getByRole('button', { name: '启用页面通知', exact: true }).click();
  await expect(page.getByText('通知权限未授予', { exact: true })).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(window, 'Notification', {
      configurable: true,
      value: (window as any).originalNotification,
    });
    delete (window as any).originalNotification;
  });

  await workbenchAction('外观');

  for (const [path, content] of [
    ['docs/report.md', markdown],
    ['docs/plain.txt', plain],
  ]) {
    const opened = page.context().waitForEvent('page');
    await page
      .getByRole('link', { name: '预览 ' + path, exact: true })
      .click({ modifiers: ['Control'] });
    const preview = await opened;
    await expect(
      preview.getByRole('button', { name: '下载', exact: true }),
    ).toBeEnabled();
    assert.equal(await preview.evaluate(() => window.opener), null);
    if (path.endsWith('.md')) {
      await expect(
        preview.getByRole('heading', { name: 'Rendered report' }),
      ).toBeVisible();
      await expect(preview.locator('table')).toHaveCount(1);
      await expect(preview.locator('pre code').first()).toContainText(
        'const safe = true;',
      );
      await expect(preview.locator('a[href^="javascript:"]')).toHaveCount(0);
    } else {
      await expect(preview.locator('pre')).toHaveText(content);
      await expect(preview.locator('img')).toHaveCount(0);
    }
    assert.equal(
      await preview.evaluate(() => (window as any).previewUnsafe),
      undefined,
    );
    const saved = preview.waitForEvent('download');
    await preview.getByRole('button', { name: '下载', exact: true }).click();
    assert.equal(readFileSync((await (await saved).path())!, 'utf8'), content);
    await preview.screenshot({
      path: join(
        artifacts,
        path.endsWith('.md')
          ? 'file-markdown-preview.png'
          : 'file-text-preview.png',
      ),
      fullPage: true,
    });
    await preview.close();
  }
  previewFiles.set(
    'docs/pixel.png',
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEFcAAAAASUVORK5CYII=',
      'base64',
    ),
  );
  const wav = Buffer.alloc(44 + 8000, 128);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(8000, 40);
  previewFiles.set('docs/tone.wav', wav);
  const video = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const stream = canvas.captureStream(10);
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
    const blobs: Blob[] = [];
    recorder.ondataavailable = (event) => blobs.push(event.data);
    const stopped = new Promise<void>((done) => {
      recorder.onstop = () => done();
    });
    recorder.start();
    const context = canvas.getContext('2d')!;
    context.fillStyle = 'blue';
    context.fillRect(0, 0, 32, 32);
    let frame = 0;
    const animate = setInterval(() => {
      context.fillStyle = frame++ % 2 ? 'red' : 'blue';
      context.fillRect(0, 0, 32, 32);
    }, 50);
    await new Promise((done) => setTimeout(done, 1000));
    clearInterval(animate);
    recorder.stop();
    await stopped;
    stream.getTracks().forEach((track) => track.stop());
    return [...new Uint8Array(await new Blob(blobs).arrayBuffer())];
  });
  previewFiles.set('docs/clip.webm', Buffer.from(video));
  for (const [path, tag] of [
    ['docs/pixel.png', 'img'],
    ['docs/tone.wav', 'audio'],
    ['docs/clip.webm', 'video'],
  ]) {
    await page.getByRole('link', { name: '展开 ' + path, exact: true }).click();
    const media = page.getByLabel('预览 ' + path, { exact: true }).locator(tag);
    await expect(media).toBeVisible();
    if (tag === 'img')
      await expect
        .poll(() =>
          media.evaluate((el) => (el as HTMLImageElement).naturalWidth),
        )
        .toBeGreaterThan(0);
    else {
      await expect(media).toHaveAttribute('controls', '');
      await media.evaluate((el) => (el as HTMLMediaElement).play());
      await expect
        .poll(() =>
          media.evaluate((el) => (el as HTMLMediaElement).currentTime),
        )
        .toBeGreaterThan(0);
    }
    const reads = fileReads.length;
    await page.getByRole('link', { name: '收起 ' + path, exact: true }).click();
    await expect(media).toHaveCount(0);
    await page.getByRole('link', { name: '展开 ' + path, exact: true }).click();
    assert.equal(
      fileReads.length,
      reads,
      'expansion reuses the pinned file snapshot',
    );
    await page.getByRole('link', { name: '收起 ' + path, exact: true }).click();
  }
  assert(fileReads.every((read) => read.projectId === 'project'));
  assert.equal(
    fileReads.filter(
      (read) => read.offset === 65536 && read.version === 'report-v1',
    ).length,
    2,
  );
  await expect(page.locator('a[href="/etc/passwd"]')).toHaveCount(0);
  await expect(
    page.getByRole('link', { name: '外部网站', exact: true }),
  ).toHaveAttribute('href', 'https://example.com/');
  await page.getByRole('button', { name: '展开内容' }).click();
  await page.getByText('第一段', { exact: true }).waitFor();
  await page.getByRole('button', { name: '展开更多' }).click();
  await page.getByText('第一段第二段', { exact: true }).waitFor();
  assert.equal(contentCalls, 2, 'content chunks accumulate once per offset');
  for (let i = 0; i < 32; i++) {
    await page.getByRole('button', { name: '展开更多' }).click();
    await expect(
      page.getByRole('button', { name: i === 31 ? '已读完' : '展开更多' }),
    ).toBeVisible();
  }
  const fullBody = await page
    .locator('[data-event-seq="6"] .markdown p')
    .innerText();
  assert.equal(
    fullBody,
    '第一段第二段' + '完整正文'.repeat(32 * 1024),
    'expanded content beyond 128 Ki characters retains its entire prefix',
  );
  assert.equal(contentCalls, 34);
  const newest = page.getByRole('button', {
    name: '返回最新内容',
    exact: true,
  });
  if (await newest.isVisible()) await newest.click();
  const previousMaximum = Math.max(
    ...events.map((event) => event.revision ?? event.seq),
  );
  const changingTool: any = {
    seq: 90,
    revision: 90,
    contentSeq: 90,
    type: 'item/started',
    time: 90,
    data: {
      item: {
        id: 'live-tool',
        type: 'commandExecution',
        command: 'live-tool-test',
        status: 'inProgress',
      },
    },
  };
  (events as any[]).push(changingTool);
  for (const ws of histories)
    ws.send(
      JSON.stringify({
        type: 'event',
        event: changingTool,
        previousRevision: previousMaximum,
        maxRevision: 90,
      }),
    );
  const toolRow = page.locator('.tool-output[data-event-seq="90"]');
  await toolRow.locator('xpath=..').locator(':scope > summary').click();
  await toolRow.locator('summary').click();
  await expect(toolRow).toContainText('tool output 90');
  const pagesBeforeGap = historyPages;
  toolRevision = 91;
  changingTool.revision = 91;
  changingTool.type = 'item/completed';
  changingTool.data.item.exitCode = 0;
  const following: any = {
    seq: 92,
    revision: 92,
    time: 92,
    type: 'item/agentMessage/delta',
    data: { delta: '工具之后的正文' },
  };
  (events as any[]).push(following);
  // Lose the tool completion itself; a newer Agent watermark must recover it.
  for (const ws of histories)
    ws.send(
      JSON.stringify({
        type: 'event',
        event: following,
        previousRevision: 91,
        maxRevision: 92,
      }),
    );
  await expect(toolRow.locator('summary')).toContainText('退出码 0');
  await expect(toolRow).toContainText('tool output 91');
  assert(
    historyPages > pagesBeforeGap,
    'a missing revision triggers incremental recovery',
  );
  const pagesAfterGap = historyPages;
  toolRevision = 93;
  changingTool.revision = 93;
  for (const ws of histories)
    ws.send(
      JSON.stringify({
        type: 'event',
        event: changingTool,
        previousRevision: 92,
        maxRevision: 93,
      }),
    );
  await expect(toolRow).toContainText('tool output 93');
  assert.equal(
    historyPages,
    pagesAfterGap,
    'an unbroken live chain needs no redundant history fetch',
  );
  assert.equal(
    toolReads,
    3,
    'expanded tool content follows each new revision once',
  );
  await page.screenshot({
    path: join(artifacts, 'live-tool-revision-recovery.png'),
    fullPage: true,
  });

  await page.getByLabel('任务内容').fill('切换后仍应保留的草稿');
  const callsBeforeModeSwitch = attachCalls;
  await openMenu(page);
  const menu = page.getByRole('navigation', { name: '功能菜单' });
  await expect(
    menu.getByText(`网站版本 ${webVersion}`, { exact: true }),
  ).toBeVisible();
  const cwFeatures = [
    /^会话记录/,
    /^新建对话/,
    /^工作区文件/,
    /^会话详情/,
    /^CW 对话/,
  ];
  const adminFeatures = [/^设备授权/, /^API Key/, /^退出管理/];
  for (const name of cwFeatures)
    await expect(menu.getByRole('button', { name })).toBeVisible();
  for (const name of adminFeatures)
    await expect(menu.getByRole('button', { name })).toHaveCount(0);
  await menu
    .getByRole('button', { name: '切换到管理员模式', exact: true })
    .press('Enter');
  await expect(
    menu.getByRole('button', { name: '切换到CW模式', exact: true }),
  ).toBeFocused();
  for (const name of cwFeatures)
    await expect(menu.getByRole('button', { name })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible();
  await expect(page.getByLabel('服务器标识')).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: '待授权请求', exact: true }),
  ).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByLabel('所有者密钥').fill('synthetic-owner-secret');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: '待授权请求', exact: true }),
  ).toBeVisible();
  for (const viewport of [
    { width: 1280, height: 900 },
    { width: 390, height: 480 },
  ]) {
    await page.setViewportSize(viewport);
    await openMenu(page);
    for (const name of adminFeatures)
      await expect(menu.getByRole('button', { name })).toBeVisible();
    for (const name of cwFeatures)
      await expect(menu.getByRole('button', { name })).toHaveCount(0);
    const switchButton = menu.getByRole('button', {
      name: '切换到CW模式',
      exact: true,
    });
    assert(
      (await switchButton.boundingBox())!.y >
        (await menu.locator('.menu-items').boundingBox())!.y,
    );
    await page.screenshot({
      path: join(artifacts, `menu-admin-${viewport.width}.png`),
    });
    await switchButton.click();
    for (const name of cwFeatures)
      await expect(menu.getByRole('button', { name })).toBeVisible();
    for (const name of adminFeatures)
      await expect(menu.getByRole('button', { name })).toHaveCount(0);
    const bounds = (await menu
      .getByRole('button', { name: '切换到管理员模式', exact: true })
      .boundingBox())!;
    assert(
      bounds.y + bounds.height <= viewport.height,
      'mode switch stays visible in short viewport',
    );
    await page.screenshot({
      path: join(artifacts, `menu-cw-${viewport.width}.png`),
    });
    await menu
      .getByRole('button', { name: '切换到管理员模式', exact: true })
      .click();
    await page.keyboard.press('Escape');
  }
  await openMenu(page);
  await menu.getByRole('button', { name: /^API Key/ }).click();
  await expect(
    page.getByRole('heading', { name: 'API Key 管理' }),
  ).toBeVisible();
  await openMenu(page);
  await menu.getByRole('button', { name: /^退出管理/ }).click();
  await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'API Key 管理' })).toHaveCount(
    0,
  );
  await openMenu(page);
  await menu.getByRole('button', { name: '切换到CW模式', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('任务内容')).toHaveValue('切换后仍应保留的草稿');
  assert.equal(
    attachCalls,
    callsBeforeModeSwitch,
    'mode switches and admin logout preserve the CW connection',
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await page.getByText('任务已完成。', { exact: true }).waitFor();
  await page.waitForFunction(
    () =>
      (document.querySelector('textarea') as HTMLTextAreaElement)?.value ===
      '切换后仍应保留的草稿',
  );
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.thinking')).toContainText('正在发送给 Codex…');
  await page.waitForFunction(
    () => document.querySelector('textarea')?.value === '',
  );
  await page.reload();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await page.getByText('任务已完成。', { exact: true }).waitFor();
  await page.getByText('任务提交结果待确认', { exact: true }).waitFor();
  assert.equal(
    submitted.size,
    1,
    'lost acknowledgement never automatically resubmits prompt',
  );
  for (const height of [844, 480]) {
    await page.setViewportSize({ width: 390, height });
    for (const count of [0, 1, 3, 10]) {
      approvals = Array.from({ length: count }, (_, index) => ({
        approvalId: `approval-${index}`,
        method: 'item/commandExecution/requestApproval',
        params: {
          command: 'echo ' + '长命令 '.repeat(2000),
          reason: '布局测试',
          cwd: '/workspace/example',
        },
      }));
      for (const ws of controls) sync(ws);
      if (count) await page.getByText(`等待你的确认 · 1 / ${count}`).waitFor();
      else await page.locator('.approval-queue').waitFor({ state: 'hidden' });
      const bounds = await page.evaluate(() => {
        const composer = document
          .querySelector('.composer')!
          .getBoundingClientRect();
        const actions = document
          .querySelector('.approval-actions')
          ?.getBoundingClientRect();
        return {
          bottom: composer.bottom,
          actionsBottom: actions?.bottom,
          height: innerHeight,
          width: innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
          scrollHeight: document.documentElement.scrollHeight,
        };
      });
      assert(bounds.bottom <= height, JSON.stringify(bounds));
      assert(!count || bounds.actionsBottom! <= height, JSON.stringify(bounds));
      assert(
        bounds.scrollWidth <= bounds.width &&
          bounds.scrollHeight <= bounds.height,
        JSON.stringify(bounds),
      );
      if (count === 3)
        await page.screenshot({
          path: join(artifacts, `approvals-${height}.png`),
        });
      if (count === 3 && height === 844) {
        const approvalConnections = attachCalls;
        await openMenu(page);
        await page.getByLabel('语言 / Language').selectOption('en');
        await page.keyboard.press('Escape');
        await expect(
          page.getByText('Request to run a command', { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole('button', { name: 'Allow once', exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole('button', { name: 'Deny', exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole('button', { name: 'Next', exact: true }),
        ).toBeVisible();
        assert.equal(
          attachCalls,
          approvalConnections,
          'language switching keeps pending approvals connected',
        );
        await page.getByRole('button', { name: 'Feature menu' }).click();
        await page.getByLabel('语言 / Language').selectOption('zh-CN');
        await page.keyboard.press('Escape');
        await expect(page.getByText('等待你的确认 · 1 / 3')).toBeVisible();
      }
    }
  }
  approvals = [];
  for (const ws of controls) sync(ws);
  approvals = [
    {
      approvalId: 'files',
      method: 'item/fileChange/requestApproval',
      params: {
        itemId: 'file-change',
        grantRoot: '/workspace/example',
        reason: '文件变更测试',
      },
    },
  ];
  for (const ws of controls) {
    ws.send(
      JSON.stringify({
        type: 'event',
        event: {
          seq: 7,
          type: 'item/started',
          time: 7,
          data: {
            item: {
              id: 'file-change',
              type: 'fileChange',
              changes: [
                {
                  path: '/workspace/example/sample.txt',
                  kind: { type: 'update' },
                  diff: '-old\n+new',
                },
              ],
            },
          },
        },
      }),
    );
    sync(ws);
  }
  await page.getByText('请求修改文件', { exact: true }).waitFor();
  await page
    .getByText('/workspace/example/sample.txt · 修改', { exact: true })
    .click();
  assert.equal(
    (await page.locator('.approval-queue .diff-add').innerText()).trimEnd(),
    '+new',
  );
  approvals = [];
  for (const ws of controls) sync(ws);
  const autoApprove = page.getByRole('checkbox', {
    name: '自动批准当前会话',
    exact: true,
  });
  await expect(autoApprove).not.toBeChecked();
  approvals = [
    {
      approvalId: 'auto-command',
      method: 'item/commandExecution/requestApproval',
      params: { command: 'echo automatic' },
    },
    {
      approvalId: 'auto-file',
      method: 'item/fileChange/requestApproval',
      params: { grantRoot: '/workspace/example' },
    },
    {
      approvalId: 'auto-permissions',
      method: 'item/permissions/requestApproval',
      params: { permissions: { network: { enabled: true } } },
    },
    {
      approvalId: 'auto-submitted',
      method: 'item/commandExecution/requestApproval',
      params: {},
      submitted: true,
    },
    {
      approvalId: 'auto-unsupported',
      method: 'item/tool/requestUserInput',
      params: {},
      unsupported: true,
    },
  ];
  for (const ws of controls) sync(ws);
  await expect(page.getByText('等待你的确认 · 1 / 5')).toBeVisible();
  assert.equal(approvalAnswers.length, 0, 'automatic approval defaults to off');
  await autoApprove.click();
  await expect(autoApprove).toBeChecked();
  await expect.poll(() => approvalAnswers.length).toBe(3);
  assert.deepEqual(
    approvalAnswers.map((answer) => answer.approvalId),
    ['auto-command', 'auto-file', 'auto-permissions'],
  );
  assert(
    approvalAnswers.every(
      (answer) => answer.allow && answer.sessionId === session.id,
    ),
  );
  assert.equal(
    new Set(approvalAnswers.map((answer) => answer.requestId)).size,
    3,
  );
  for (const ws of controls) sync(ws);
  await autoApprove.click();
  await expect(autoApprove).not.toBeChecked();
  await autoApprove.click();
  await expect(autoApprove).toBeChecked();
  await page.waitForTimeout(100);
  assert.equal(
    approvalAnswers.length,
    3,
    'sync replay and toggling do not repeat a decision',
  );
  await autoApprove.click();
  await expect(autoApprove).not.toBeChecked();
  approvals = [
    {
      approvalId: 'auto-lost-ack',
      method: 'item/commandExecution/requestApproval',
      params: { command: 'echo once' },
    },
  ];
  for (const ws of controls) sync(ws);
  await expect(page.getByText('等待你的确认 · 1 / 1')).toBeVisible();
  assert.equal(
    approvalAnswers.length,
    3,
    'disabled switch does not approve new requests',
  );
  const beforeReconnect = attachCalls;
  dropApprovalAck = true;
  await autoApprove.click();
  await expect(autoApprove).toBeChecked({ timeout: 20000 });
  await expect.poll(() => attachCalls).toBeGreaterThan(beforeReconnect);
  await page.locator('.auto-approval summary').click();
  await expect(
    page.getByText('Agent 已启用自动批准', { exact: true }),
  ).toBeVisible();
  const approvalDetails = (await page
    .locator('.auto-approval-details')
    .boundingBox())!;
  assert(
    approvalDetails.x >= 0 && approvalDetails.x + approvalDetails.width <= 390,
    'auto-approval scope stays inside the mobile viewport',
  );
  for (const ws of controls) sync(ws);
  await page.waitForTimeout(100);
  assert.equal(
    approvalAnswers.length,
    4,
    'lost acknowledgement and reconnect do not resubmit approval',
  );
  await page.screenshot({
    path: join(artifacts, 'cw-auto-approval-390.png'),
    animations: 'disabled',
  });
  await page.locator('.auto-approval summary').click();
  await page.reload();
  await expect(autoApprove).toBeChecked();
  await expect(page.getByText('等待你的确认 · 1 / 1')).toBeVisible();
  assert.equal(
    approvalAnswers.length,
    4,
    'reload restores the Agent policy without replaying decisions',
  );
  await autoApprove.click();
  await expect(autoApprove).not.toBeChecked();
  await expect(autoApprove).not.toBeChecked();
  approvals = [];
  for (const ws of controls) sync(ws);
  await page.setViewportSize({ width: 390, height: 844 });
  await openMenu(page);
  await page.waitForTimeout(4500);
  assert(await page.getByRole('navigation').isVisible());
  await page.getByRole('button', { name: /^工作区文件/ }).click();
  const dialog = page.getByRole('dialog');
  const box = (await dialog.boundingBox())!;
  await page.mouse.click(box.x + 4, box.y + box.height / 2);
  assert(await dialog.isVisible(), 'dialog padding stays open');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: '功能菜单' })).toBeFocused();
  online = false;
  await page.reload();
  await page.getByText('任务已完成。', { exact: true }).waitFor();
  assert(
    await page.getByRole('button', { name: '发送', exact: true }).isDisabled(),
  );
  await page
    .locator('.workspace-context')
    .getByText('服务器离线 · 只读缓存')
    .waitFor();
  online = true;
  for (const size of [0, 400]) {
    pagedHistory = Array.from({ length: 600 }, (_, index) => ({
      seq: index + 1,
      type: 'user',
      data: { text: `历史消息 ${index + 1} ${'x'.repeat(size)}` },
      time: index + 1,
    }));
    const historyPage = await browser.newPage();
    historyPage.on('pageerror', (error) => failures.push(error.message));
    await historyPage.goto(origin);
    await openMenu(historyPage);
    await historyPage.getByRole('button', { name: /^会话记录/ }).click();
    await historyPage
      .getByLabel('主机', { exact: true })
      .selectOption('sample');
    await openMenu(historyPage);
    await historyPage.getByRole('button', { name: /^会话记录/ }).click();
    await historyPage.getByRole('button', { name: /进行中的对话/ }).click();
    const messages = historyPage.locator('[data-event-seq]');
    await expect(messages).toHaveCount(150);
    const loadOlder = historyPage.getByRole('button', { name: '加载更早内容' });
    if (size) {
      failOlderPageOnce = true;
      await loadOlder.evaluate((button) =>
        (button as HTMLButtonElement).click(),
      );
      await historyPage
        .getByRole('alert')
        .filter({ hasText: '模拟历史读取失败' })
        .waitFor({ timeout: 5000 });
      await expect(loadOlder).toBeEnabled();
      // Entering history mode changes the header height. Fail once more at
      // the top so the retry starts with a stable layout and scroll position.
      failOlderPageOnce = true;
      const failedCalls = olderPageCalls;
      await historyPage.locator('.messages').evaluate((el) => {
        el.scrollTop = 0;
      });
      await expect.poll(() => olderPageCalls).toBe(failedCalls + 1);
      await historyPage
        .getByRole('alert')
        .filter({ hasText: '模拟历史读取失败' })
        .waitFor({ timeout: 5000 });
      await expect(loadOlder).toBeEnabled();
      await expect(messages).toHaveCount(150);
      await historyPage
        .locator('.error')
        .getByRole('button', { name: '关闭', exact: true })
        .click();
    }
    const callsBefore = olderPageCalls;
    for (const count of [300, 450, 600]) {
      const wheelAtTop = !!size && count === 300;
      if (size && !wheelAtTop) {
        await historyPage.locator('.messages').evaluate((el) => {
          el.scrollTop = 240;
        });
        await expect
          .poll(() =>
            historyPage.locator('.messages').evaluate((el) => el.scrollTop),
          )
          .toBe(240);
      }
      const anchor = messages.first();
      const seq = await anchor.getAttribute('data-event-seq');
      const top =
        size && !wheelAtTop
          ? await historyPage.locator('.messages').evaluate((el) => {
              el.scrollTop = 80;
              const top = el
                .querySelector('[data-event-seq]')!
                .getBoundingClientRect().top;
              for (let index = 0; index < 5; index++)
                el.dispatchEvent(new Event('scroll'));
              return top;
            })
          : (await anchor.boundingBox())!.y;
      if (wheelAtTop) {
        await expect
          .poll(() =>
            historyPage.locator('.messages').evaluate((el) => el.scrollTop),
          )
          .toBe(0);
        await historyPage.locator('.messages').hover();
        await historyPage.locator('.messages').dispatchEvent('wheel', {
          deltaY: 100,
        });
        await expect(messages).toHaveCount(150);
        await historyPage.mouse.wheel(0, -100);
      }
      if (!size)
        await loadOlder.evaluate((button) =>
          (button as HTMLButtonElement).click(),
        );
      await expect(messages).toHaveCount(count);
      await expect
        .poll(
          async () => {
            const box = await historyPage
              .locator(`[data-event-seq="${seq}"]`)
              .boundingBox();
            return Math.abs(box!.y - top);
          },
          { message: `reading anchor for size ${size}, count ${count}` },
        )
        .toBeLessThan(2);
    }
    assert.equal(
      olderPageCalls - callsBefore,
      3,
      'scroll bursts do not duplicate page requests',
    );
    assert.deepEqual(
      await messages.evaluateAll((nodes) =>
        nodes.map((node) => Number((node as HTMLElement).dataset.eventSeq)),
      ),
      pagedHistory.map((event) => event.seq),
      'all fetched history remains visible in sequence without duplicates',
    );
    await expect(loadOlder).toHaveCount(0);
    const callsAtStart = olderPageCalls;
    await historyPage.locator('.messages').evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
    });
    assert.equal(
      olderPageCalls,
      callsAtStart,
      'no automatic requests after history is exhausted',
    );
    const returnLatest = historyPage.getByRole('button', {
      name: '返回最新内容',
    });
    await returnLatest.click();
    await expect(loadOlder).toBeEnabled();
    assert(
      (await messages.count()) <= 400,
      'return latest restores a bounded window',
    );
    await expect(messages.last()).toHaveAttribute('data-event-seq', '600');
    const calls = olderPageCalls;
    for (let index = 0; index < 3; index++) {
      await expect(loadOlder).toBeEnabled();
      await loadOlder.evaluate((button) =>
        (button as HTMLButtonElement).click(),
      );
    }
    await expect(loadOlder).toHaveCount(0);
    await expect(messages).toHaveCount(600);
    assert.equal(
      olderPageCalls,
      calls,
      'previously loaded pages use IndexedDB',
    );
    if (size)
      await historyPage.screenshot({
        path: join(artifacts, 'cw-loaded-history.png'),
      });
    await historyPage.close();
  }
  pagedHistory = undefined;
  const restoredContext = await browser.newContext();
  const restoredPage = await restoredContext.newPage();
  await restoredPage.goto(origin);
  await openMenu(restoredPage);
  await restoredPage.getByRole('button', { name: /^会话记录/ }).click();
  await restoredPage.getByLabel('主机', { exact: true }).selectOption('sample');
  await expect(restoredPage.getByLabel('项目', { exact: true })).toHaveValue(
    'project',
  );
  await restoredPage
    .getByLabel('项目', { exact: true })
    .selectOption('other-project');
  await restoredPage.getByRole('button', { name: /第二项目对话/ }).click();
  await restoredPage.getByText('任务已完成。', { exact: true }).waitFor();
  await restoredPage.getByLabel('任务内容').fill('第二项目的独立草稿');
  await restoredPage.waitForTimeout(200);
  await restoredPage.reload();
  await expect(restoredPage.getByLabel('任务内容')).toHaveValue(
    '第二项目的独立草稿',
  );
  await expect(restoredPage.locator('.workspace-context')).toContainText(
    '第二项目',
  );
  await expect(restoredPage.getByRole('dialog')).not.toBeVisible();
  await restoredPage.screenshot({
    path: join(artifacts, 'cw-restored-session.png'),
  });

  // The navigation record also works when its cached directory is absent.
  await restoredPage.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('coc-history-v3', 2);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction('pages', 'readwrite');
          const cursor = tx.objectStore('pages').openCursor();
          cursor.onsuccess = () => {
            const row = cursor.result;
            if (!row) return;
            if (Array.isArray(row.key) && row.key[1] === 'catalog')
              row.delete();
            row.continue();
          };
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error);
          };
        };
      }),
  );
  await restoredPage.reload();
  await expect(restoredPage.getByLabel('任务内容')).toHaveValue(
    '第二项目的独立草稿',
  );
  await expect(restoredPage.locator('.workspace-context')).toContainText(
    '第二项目',
  );

  // Removing a configured project invalidates its remembered conversation.
  availableProjects = availableProjects.slice(0, 1);
  await restoredPage.reload();
  await openMenu(restoredPage);
  await restoredPage.getByRole('button', { name: /^会话记录/ }).click();
  await expect(restoredPage.getByLabel('项目', { exact: true })).toHaveValue(
    'project',
  );
  await restoredPage.getByRole('button', { name: /进行中的对话/ }).click();
  await restoredPage.getByLabel('任务内容').fill('旧凭证下的草稿');
  await restoredPage.waitForTimeout(200);
  identity = 'b'.repeat(64);
  await restoredPage.reload();
  await openMenu(restoredPage);
  await restoredPage.getByRole('button', { name: /^会话记录/ }).click();
  await expect(restoredPage.getByLabel('主机', { exact: true })).toHaveValue(
    'sample',
  );
  await expect(restoredPage.getByLabel('项目', { exact: true })).toHaveValue(
    'project',
  );
  await restoredPage.keyboard.press('Escape');
  await expect(restoredPage.locator('.message')).toHaveCount(0);
  await expect(restoredPage.getByLabel('任务内容')).toHaveCount(0);
  // An untrusted host hint never bypasses the authorized host list.
  await restoredPage.evaluate(() =>
    localStorage.setItem('coc:last-host', 'unauthorized-host'),
  );
  await restoredPage.reload();
  await openMenu(restoredPage);
  await restoredPage.getByRole('button', { name: /^会话记录/ }).click();
  await expect(restoredPage.getByLabel('主机', { exact: true })).toHaveValue(
    '',
  );
  assert.equal(
    await restoredPage.evaluate(() => localStorage.getItem('coc:last-host')),
    null,
  );
  await restoredContext.close();
  identity = 'a'.repeat(64);
  logged = false;

  await page.goto(origin);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole('heading', { name: '连接远程服务器' }).waitFor();
  assert((await page.locator('.login-card').boundingBox())!.width <= 520);
  await expect(page.getByLabel('服务器标识')).toHaveCount(0);
  await expect(page.getByLabel('给管理员留言')).toHaveAttribute(
    'maxlength',
    '1000',
  );
  await page
    .getByLabel('给管理员留言')
    .fill('请授权开发服务器，用于项目维护。');
  for (const viewport of [
    { width: 1280, height: 900 },
    { width: 390, height: 480 },
  ]) {
    await page.setViewportSize(viewport);
    await expect(page.getByLabel('给管理员留言')).toBeVisible();
    await expect(
      page.getByRole('button', { name: '申请登录', exact: true }),
    ).toBeVisible();
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      'login form has no horizontal overflow',
    );
    await page.screenshot({
      path: join(artifacts, `cw-request-${viewport.width}.png`),
      fullPage: true,
    });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMenu(page);
  await expect(menu.getByRole('button', { name: /^登录与授权/ })).toBeVisible();
  await expect(menu.getByRole('button', { name: /^设备授权/ })).toHaveCount(0);
  await menu
    .getByRole('button', { name: '切换到管理员模式', exact: true })
    .click();
  await expect(menu.getByRole('button', { name: /^登录与授权/ })).toHaveCount(
    0,
  );
  await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible();
  await page.goto('about:blank');
  await page.goto(origin + '/#authorize=synthetic-request');
  await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible();
  await openMenu(page);
  await expect(menu.getByRole('button', { name: /^设备授权/ })).toBeVisible();
  await expect(menu.getByRole('button', { name: /^CW 对话/ })).toHaveCount(0);
  await page.getByLabel('语言 / Language').selectOption('en');
  const englishMenu = page.getByRole('navigation', { name: 'Feature menu' });
  await expect(
    englishMenu.getByText(`Website version ${webVersion}`, { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Administrator sign-in' }),
  ).toBeVisible();
  await expect(page.getByLabel('Owner secret')).toBeVisible();
  await englishMenu
    .getByRole('button', { name: 'Switch to CW mode', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Connect to a remote server' }),
  ).toBeVisible();
  await expect(page.getByLabel('Message to administrator')).toBeVisible();
  await englishMenu
    .getByRole('button', { name: 'Switch to Administrator mode', exact: true })
    .click();
  adminSamples = true;
  await page.getByLabel('Owner secret').fill('synthetic-owner-secret');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Pending access requests' }),
  ).toBeVisible();
  const updates = page.getByRole('region', {
    name: 'Agent updates',
    exact: true,
  });
  const versions = page.getByRole('table', {
    name: 'Running Agent versions',
    exact: true,
  });
  await expect(updates).not.toBeVisible();
  await expect(versions).not.toBeVisible();
  await page
    .getByRole('tab', { name: 'Running Agent versions', exact: true })
    .click();
  await expect(
    page.getByRole('tabpanel', { name: 'Running Agent versions', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('tabpanel')).toHaveCount(1);
  await expect(
    versions.getByRole('row').filter({ hasText: '示例服务器' }),
  ).toContainText('0.5.16');
  await expect(
    versions.getByRole('row').filter({ hasText: '第二服务器' }),
  ).toContainText('Offline');
  await expect(versions).not.toContainText('0.0.1');
  if (await page.locator('.error').isVisible())
    await page
      .locator('.error')
      .getByRole('button', { name: 'Close', exact: true })
      .click();
  const versionViewport = page.viewportSize()!;
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page
      .getByRole('heading', { name: 'Running Agent versions', exact: true })
      .locator('..')
      .screenshot({
        path: join(artifacts, `agent-versions-${width}.png`),
      });
    await page
      .getByRole('button', { name: 'Feature menu', exact: true })
      .click();
    await expect(
      englishMenu.getByText(`Website version ${webVersion}`, { exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: join(artifacts, `website-version-${width}.png`),
    });
    await page.keyboard.press('Escape');
  }
  await page.setViewportSize(versionViewport);
  await page
    .getByRole('tab', { name: 'Running Agent versions', exact: true })
    .press('End');
  const miscTab = page.getByRole('tab', { name: 'Miscellaneous', exact: true });
  await expect(miscTab).toHaveAttribute('aria-selected', 'true');
  await expect(
    page.getByRole('tabpanel', { name: 'Miscellaneous', exact: true }),
  ).toBeVisible();
  await expect(versions).not.toBeVisible();
  await expect(updates).toBeVisible();
  await miscTab.press('Home');
  await expect(
    page.getByRole('tab', { name: 'Pending access requests', exact: true }),
  ).toHaveAttribute('aria-selected', 'true');
  await expect(updates).not.toBeVisible();
  await miscTab.click();
  const configuration = page.getByRole('region', {
    name: 'Remote configuration and restart',
    exact: true,
  });
  const configurationRequests: any[] = [];
  let failReplacement = true;
  let failRestart = true;
  const configRevision = 'a'.repeat(64);
  await fixtureRoutes.route(
    '**/api/v1/admin/hosts/sample/configuration',
    async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          json: {
            targets: [
              {
                id: 'client-runtime',
                kind: 'client',
                path: '/synthetic/credentials.json',
                pid: 42,
                build: { version: webVersion },
              },
            ],
          },
        });
        return;
      }
      const request = route.request().postDataJSON();
      configurationRequests.push(request);
      if (request.command.action === 'read') {
        await route.fulfill({
          json: {
            text: '{"syntheticSecret":"fixture-only"}',
            revision: configRevision,
          },
        });
      } else if (request.command.action === 'replace' && failReplacement) {
        failReplacement = false;
        await route.fulfill({
          status: 409,
          json: {
            error: {
              code: 'CONFIG_ERROR',
              message: 'Invalid fixture configuration',
            },
          },
        });
      } else if (request.command.action === 'restart' && failRestart) {
        failRestart = false;
        await route.fulfill({
          status: 504,
          json: {
            error: { code: 'RESULT_UNKNOWN', message: 'Acknowledgement lost' },
          },
        });
      } else
        await route.fulfill({
          json: {
            revision: configRevision,
            state:
              request.command.action === 'replace'
                ? 'replaced'
                : 'restart-requested',
          },
        });
    },
  );
  await configuration
    .getByLabel('Host', { exact: true })
    .selectOption('sample');
  await configuration
    .getByRole('button', { name: 'Refresh online targets', exact: true })
    .click();
  await configuration
    .getByLabel('Online target', { exact: true })
    .selectOption('client-runtime');
  await configuration
    .getByRole('button', { name: 'Read configuration', exact: true })
    .click();
  const configEditor = configuration.getByLabel('Complete configuration JSON', {
    exact: true,
  });
  await expect(configEditor).toHaveValue('{"syntheticSecret":"fixture-only"}');
  await configEditor.fill('{"syntheticSecret":"edited-fixture"}');
  await page
    .getByRole('tab', { name: 'API Key management', exact: true })
    .click();
  await miscTab.click();
  await expect(configEditor).toHaveValue(
    '{"syntheticSecret":"edited-fixture"}',
  );
  page.once('dialog', (dialog) => dialog.accept());
  await configuration
    .getByRole('button', { name: 'Replace configuration', exact: true })
    .click();
  await expect(configuration.getByRole('alert')).toContainText('CONFIG_ERROR');
  await expect(configEditor).toBeEnabled();
  await expect(configEditor).toHaveValue(
    '{"syntheticSecret":"edited-fixture"}',
  );
  page.once('dialog', (dialog) => dialog.accept());
  await configuration
    .getByRole('button', { name: 'Replace configuration', exact: true })
    .click();
  await expect(configuration.getByRole('status')).toHaveText(
    'Configuration replaced. Restart to apply it.',
  );
  page.once('dialog', (dialog) => {
    assert.match(dialog.message(), /reruns the original startup command/);
    return dialog.accept();
  });
  await configuration
    .getByRole('button', { name: 'Restart remotely', exact: true })
    .click();
  await expect(configuration.getByRole('alert')).toContainText(
    'RESULT_UNKNOWN',
  );
  await configuration
    .getByRole('button', { name: 'Retry original request', exact: true })
    .click();
  await expect(configuration.getByRole('status')).toContainText(
    'Restart request acknowledged.',
  );
  const restartRequests = configurationRequests.filter(
    (request) => request.command.action === 'restart',
  );
  assert.deepEqual(restartRequests[0], restartRequests[1]);
  assert.equal(restartRequests[0].command.allowActive, true);
  const storedConfiguration = await page.evaluate(() =>
    JSON.stringify({
      local: { ...localStorage },
      session: { ...sessionStorage },
    }),
  );
  assert(!storedConfiguration.includes('edited-fixture'));
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({
      path: join(artifacts, `remote-configuration-${width}.png`),
      animations: 'disabled',
      fullPage: true,
    });
  }
  await page.setViewportSize(versionViewport);
  await configuration
    .getByRole('button', { name: 'Clear configuration from page', exact: true })
    .click();
  await expect(configEditor).toHaveCount(0);
  await fixtureRoutes.unroute('**/api/v1/admin/hosts/sample/configuration');
  const notifyUpdate = updates.getByRole('button');
  await expect(updates).toContainText(
    `Website version: ${webVersion}. Agent updates use a separately published download version, which may differ from the website version.`,
  );
  const publishedRelease = {
    version: '0.5.15',
    commit: 'a'.repeat(40),
    protocol: 1,
  };
  let validRelease = false;
  const releaseRequests: unknown[] = [];
  let finishNotification!: () => void;
  const notificationGate = new Promise<void>((done) => {
    finishNotification = done;
  });
  await page.route('**/downloads/index.json', (route) =>
    route.fulfill({
      json: validRelease
        ? publishedRelease
        : { ...publishedRelease, commit: 'invalid' },
    }),
  );
  await page.route('**/api/v1/admin/releases', async (route) => {
    releaseRequests.push(route.request().postDataJSON());
    if (releaseRequests.length === 1) {
      await route.fulfill({
        status: 503,
        json: { error: { code: 'UNAVAILABLE', message: 'Retry notification' } },
      });
    } else {
      await notificationGate;
      await route.fulfill({
        json: {
          version: publishedRelease.version,
          commit: publishedRelease.commit,
        },
      });
    }
  });
  await notifyUpdate.click();
  await expect(updates.getByRole('alert')).toHaveText(
    'Could not read the published release. Please try again later.',
  );
  assert.equal(
    releaseRequests.length,
    0,
    'invalid release identity cannot be published',
  );
  validRelease = true;
  await notifyUpdate.click();
  await expect(updates.getByRole('alert')).toContainText('Retry notification');
  await notifyUpdate.click();
  await expect(notifyUpdate).toBeDisabled();
  await expect(notifyUpdate).toHaveText('Sending update notification…');
  for (const name of ['Running Agent versions', 'API Key management']) {
    await page.getByRole('tab', { name, exact: true }).click();
    await expect(updates).not.toBeVisible();
    await expect(page.getByRole('tabpanel')).toHaveCount(1);
    await miscTab.click();
    await expect(notifyUpdate).toBeDisabled();
    assert.equal(
      releaseRequests.length,
      2,
      'switching tabs preserves the in-flight update notification',
    );
  }
  finishNotification();
  await expect(updates.getByRole('status')).toHaveText(
    'Update notification submitted for Agent 0.5.15; the target version comes from the published Agent download package.',
  );
  await expect(notifyUpdate).toBeEnabled();
  assert.deepEqual(
    releaseRequests,
    Array(2).fill({
      version: publishedRelease.version,
      commit: publishedRelease.commit,
    }),
  );
  await updates.screenshot({
    path: join(artifacts, 'admin-agent-updates.png'),
  });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const [name, file] of [
      ['Running Agent versions', 'agent-versions-tab'],
      ['Miscellaneous', 'misc-tab'],
    ]) {
      await page.getByRole('tab', { name, exact: true }).click();
      await expect(
        page.getByRole('tabpanel', { name, exact: true }),
      ).toBeVisible();
      await page.screenshot({
        path: join(artifacts, `${file}-${width}.png`),
        animations: 'disabled',
      });
    }
  }
  await page.setViewportSize(versionViewport);
  await page.unroute('**/downloads/index.json');
  await page.unroute('**/api/v1/admin/releases');
  await page
    .getByRole('tab', { name: 'Agent email access', exact: true })
    .click();
  const emailTable = page.getByRole('table', {
    name: 'Agent email access',
    exact: true,
  });
  const emailRow = emailTable.getByRole('row').filter({
    has: page.getByLabel('Associated emails for 示例服务器', { exact: true }),
  });
  const emailInput = emailRow.getByRole('textbox');
  await expect(emailInput).toHaveValue('agent@example.com');
  const emailRequests: unknown[] = [];
  await page.route(
    '**/api/v1/admin/hosts/sample/access-emails',
    async (route) => {
      const data = route.request().postDataJSON();
      emailRequests.push(data);
      if (data.emails === null) delete adminHost.accessEmailsOverride;
      else adminHost.accessEmailsOverride = data.emails;
      await route.fulfill({ json: { ok: true } });
    },
  );
  await emailInput.fill('invalid');
  await emailRow
    .getByRole('button', { name: 'Save associated emails', exact: true })
    .click();
  await expect(page.getByRole('alert')).toContainText('Enter valid emails');
  assert.equal(emailRequests.length, 0);
  await page
    .getByRole('alert')
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  await emailInput.fill('user@EXAMPLE.com\nsecond@example.com');
  await emailRow
    .getByRole('button', { name: 'Save associated emails', exact: true })
    .click();
  await expect(emailRow.getByRole('status')).toHaveText(
    'Associated emails saved',
  );
  await expect(emailRow).toContainText('Use administrator configuration');
  assert.deepEqual(emailRequests[0], {
    emails: ['second@example.com', 'user@example.com'],
  });
  await emailRow
    .getByRole('button', { name: 'Clear associated emails', exact: true })
    .click();
  await expect(emailInput).toHaveValue('');
  await emailRow
    .getByRole('button', {
      name: 'Restore Agent email configuration',
      exact: true,
    })
    .click();
  await expect(emailInput).toHaveValue('agent@example.com');
  await expect(emailRow).toContainText('Use Agent configuration');
  assert.deepEqual(emailRequests, [
    { emails: ['second@example.com', 'user@example.com'] },
    { emails: [] },
    { emails: null },
  ]);
  await page.screenshot({
    path: join(artifacts, 'admin-agent-email-access.png'),
    fullPage: true,
  });
  await page.unroute('**/api/v1/admin/hosts/sample/access-emails');
  await page
    .getByRole('tab', { name: 'Pending access requests', exact: true })
    .click();
  await expect(
    page.getByRole('tab', { name: 'Pending access requests' }),
  ).toHaveAttribute('aria-selected', 'true');
  await expect(
    page.getByRole('table', { name: 'Pending access requests', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('columnheader', { name: 'Actions', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Approve TABLE001', exact: true }),
  ).toBeDisabled();
  await page
    .getByLabel('Target server TABLE001', { exact: true })
    .selectOption('sample');
  await expect(
    page.getByRole('button', { name: 'Approve TABLE001', exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByLabel('Target server TABLE002', { exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByLabel('Target server TABLE002', { exact: true }),
  ).toHaveValue('sample');
  await expect(page.locator('.request-message').first()).toHaveText(
    adminMessage,
  );
  await page.getByRole('button', { name: 'Feature menu' }).click();
  await englishMenu.getByRole('button', { name: /^API Key/ }).click();
  await expect(
    page.getByRole('heading', { name: 'API Key management' }),
  ).toBeVisible();
  await expect(
    page.getByRole('tab', { name: 'API Key management' }),
  ).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByLabel('Key name')).toBeVisible();
  await page.getByRole('button', { name: 'Feature menu' }).click();
  await page.getByLabel('语言 / Language').selectOption('zh-CN');
  await expect(
    page.getByRole('heading', { name: 'API Key 管理' }),
  ).toBeVisible();
  await expect(page.getByRole('tab', { name: 'API Key 管理' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.keyboard.press('Escape');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const [tab, name] of [
      ['pending', '待授权请求'],
      ['authorized', '已授权设备'],
      ['versions', 'Agent 运行版本'],
      ['wake', '服务器唤醒配置'],
      ['emails', 'Agent 邮箱关联'],
      ['keys', 'API Key 管理'],
    ]) {
      await page.getByRole('tab', { name, exact: true }).click();
      await expect(
        page.getByRole('tab', { name, exact: true }),
      ).toHaveAttribute('aria-selected', 'true');
      await expect(
        page.getByRole('table', { name, exact: true }),
      ).toBeVisible();
      const table = page.getByRole('table', { name, exact: true });
      const headers = table.locator(':scope > thead > tr > th');
      for (const header of await headers.all()) {
        const button = header.getByRole('button');
        await button.click();
        const direction = await header.getAttribute('aria-sort');
        assert(['ascending', 'descending'].includes(direction || ''));
        await button.click();
        await expect(header).toHaveAttribute(
          'aria-sort',
          direction === 'ascending' ? 'descending' : 'ascending',
        );
      }
      if (tab === 'authorized') {
        await page.getByLabel('折叠方式').selectOption('client');
        const webGroup = table.locator('.device-group').filter({
          has: page
            .locator('summary')
            .filter({ hasText: /^CW · user@example.test/ }),
        });
        await webGroup.locator(':scope > summary').click();
        await expect(webGroup.locator('[data-credential-id]')).toHaveCount(2);
        await expect(
          webGroup.locator('[data-credential-id="web-a"]'),
        ).toContainText('示例服务器');
        await expect(
          webGroup.locator('[data-credential-id="web-b"]'),
        ).toContainText('第二服务器');
        const seenHeader = webGroup.getByRole('columnheader', {
          name: '上次看到',
        });
        await seenHeader.getByRole('button').click();
        if ((await seenHeader.getAttribute('aria-sort')) !== 'ascending')
          await seenHeader.getByRole('button').click();
        await expect(
          webGroup.locator('[data-credential-id]').first(),
        ).toHaveAttribute('data-credential-id', 'web-a');
        await seenHeader.getByRole('button').click();
        await expect(
          webGroup.locator('[data-credential-id]').first(),
        ).toHaveAttribute('data-credential-id', 'web-b');
        if (width === 1280) {
          let revoked = '';
          await page.route('**/api/v1/admin/revoke', async (route) => {
            revoked = route.request().postDataJSON().id;
            await route.fulfill({ json: { ok: true } });
          });
          page.once('dialog', (dialog) => void dialog.accept());
          await webGroup
            .locator('[data-credential-id]')
            .first()
            .getByRole('button', { name: /^撤销/ })
            .click();
          await expect.poll(() => revoked).toBe('web-b');
          await expect(
            webGroup.getByRole('button', { name: /^撤销/ }).first(),
          ).toBeEnabled();
          await page.unroute('**/api/v1/admin/revoke');
        }
        await page
          .locator('.admin-table-scroll')
          .evaluateAll((elements) =>
            elements.forEach((element) => (element.scrollLeft = 0)),
          );
        await page.screenshot({
          path: join(artifacts, `admin-group-client-${width}.png`),
          fullPage: true,
        });
        await page.getByLabel('折叠方式').selectOption('agent');
        const agentGroup = table.locator('.device-group').filter({
          has: page
            .locator('summary')
            .filter({ hasText: /^Agent · 示例服务器/ }),
        });
        await agentGroup.locator(':scope > summary').click();
        await expect(agentGroup.locator('[data-credential-id]')).toHaveCount(3);
        await expect(
          agentGroup.locator('[data-credential-id="agent-a"]'),
        ).toContainText('暂无记录');
      }
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        `${name}: no page overflow at ${width}px`,
      );
      await page
        .locator('.admin-table-scroll')
        .evaluateAll((elements) =>
          elements.forEach((element) => (element.scrollLeft = 0)),
        );
      await page.screenshot({
        path: join(artifacts, `admin-table-${tab}-${width}.png`),
        fullPage: true,
        animations: 'disabled',
      });
      if (width === 390) {
        const region = page.getByRole('region', { name, exact: true });
        await region.focus();
        await region.press('ArrowRight');
        await expect
          .poll(() => region.evaluate((element) => element.scrollLeft))
          .toBeGreaterThan(0);
      }
    }
  }
  const injectedAuthError = page
    .locator('.happier-site > .error')
    .filter({ hasText: 'UNAUTHORIZED' });
  if (await injectedAuthError.isVisible())
    await injectedAuthError
      .getByRole('button', { name: '关闭', exact: true })
      .click();
  const themePeer = await page.context().newPage();
  await themePeer.goto(origin);
  for (const theme of ['light', 'dark']) {
    await openMenu(page);
    await page.getByLabel('全站主题', { exact: true }).selectOption(theme);
    await page.keyboard.press('Escape');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(themePeer.locator('html')).toHaveAttribute(
      'data-theme',
      theme,
    );
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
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
        await page.getByRole('tab', { name, exact: true }).click();
        const panel = page.getByRole('tabpanel', { name, exact: true });
        await expect(panel).toBeVisible();
        await page.evaluate(() => scrollTo(0, 0));
        const visual = await page.evaluate(() => {
          const panel = document.querySelector(
            '[role="tabpanel"]:not([hidden])',
          )!;
          const root = getComputedStyle(document.documentElement);
          const nav = document
            .querySelector('.admin-tabs')!
            .getBoundingClientRect();
          const card = panel.getBoundingClientRect();
          return {
            background: getComputedStyle(panel).backgroundColor,
            expected: root.getPropertyValue('--bg').trim(),
            navRight: nav.right,
            cardLeft: card.left,
            overflow: document.documentElement.scrollWidth > innerWidth,
          };
        });
        assert.equal(
          visual.background,
          theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(25, 23, 23)',
        );
        assert(!visual.overflow, `${name} ${theme} ${width}: page overflow`);
        if (width === 1280)
          assert(visual.navRight < visual.cardLeft, JSON.stringify(visual));
        if (['待授权请求', '项目管理'].includes(name))
          await page.screenshot({
            path: join(
              artifacts,
              `happier-admin-${name === '项目管理' ? 'projects' : 'pending'}-${theme}-${width}.png`,
            ),
            fullPage: true,
          });
      }
    }
  }
  await themePeer.close();
  console.log(
    'PASS: Happier presentation across all nine admin panels, light/dark, desktop/mobile and cross-tab theme synchronization',
  );
  // Exercise the built application, not only its cache module, with an explicit retention gap.
  logged = online = true;
  admin = false;
  approvals = [];
  pagedHistory = undefined;
  availableProjects = [
    { id: 'project', name: '示例项目', path: '/workspace/example' },
  ];
  const gapContext = await browser.newContext();
  let gapMode = false;
  const retained = {
    seq: 9000000,
    revision: 9000000,
    type: 'user',
    data: { text: '退休后保留的唯一消息' },
  };
  const gapPageData = {
    events: [retained],
    more: false,
    cursor: retained.seq,
    snapshotSeq: retained.revision,
    direction: 'before',
    historyVersion: 2,
    snapshotGeneration: 1,
    retainedAfter: retained.seq - 1,
    gap: true,
  };
  await fixtureRoutes.route(
    '**/api/v1/sessions/**/snapshot*',
    async (route) => {
      if (!gapMode) return route.continue();
      assert.equal(
        new URL(route.request().url()).searchParams.get('historyVersion'),
        '2',
      );
      await route.fulfill({
        headers: { 'X-CoC-Demand': '1', 'X-CoC-Delivery': '2' },
        json: { session, approvals: [], history: gapPageData },
      });
    },
  );
  fixtureStreams.send = (path, frame) => {
    if (!path.includes('/history/')) return frame;
    if (gapMode && frame.type === 'history' && Array.isArray(frame.events))
      Object.assign(frame, gapPageData);
    if (gapMode && ['history-window', 'history-dirty'].includes(frame.type))
      frame.maxRevision = retained.revision;
    return frame;
  };
  const gapPage = await gapContext.newPage();
  gapPage.on('pageerror', (error) => failures.push(error.message));
  await gapPage.goto(origin);
  await openMenu(gapPage);
  await gapPage.getByRole('button', { name: /^会话记录/ }).click();
  await gapPage.getByLabel('主机', { exact: true }).selectOption('sample');
  await openMenu(gapPage);
  await gapPage.getByRole('button', { name: /^会话记录/ }).click();
  await gapPage.getByRole('button', { name: /进行中的对话/ }).click();
  await expect(gapPage.locator('[data-event-seq]').first()).toBeVisible();
  gapMode = true;
  await gapPage.getByRole('button', { name: '刷新状态', exact: true }).click();
  await expect(
    gapPage.getByText('退休后保留的唯一消息', { exact: true }),
  ).toBeVisible();
  await expect(gapPage.locator('[data-event-seq]')).toHaveCount(1);
  await expect(
    gapPage.getByText('部分旧历史已过期，已恢复当前保留快照。', {
      exact: true,
    }),
  ).toBeVisible();
  await gapPage.reload();
  await expect(
    gapPage.getByText('退休后保留的唯一消息', { exact: true }),
  ).toBeVisible();
  await expect(gapPage.locator('[data-event-seq]')).toHaveCount(1);
  await gapContext.close();
  fixtureStreams.send = undefined;
  fixtureRoutes.unroute('**/api/v1/sessions/**/snapshot*');
  availableProjects = [
    { id: 'project', name: '示例项目', path: '/workspace/example' },
    { id: 'other-project', name: '第二项目', path: '/workspace/other' },
  ];
  const readerContext = await browser.newContext();
  let denyProjectWrite = true;
  fixtureStreams.receive = (path, frame) => {
    if (!denyProjectWrite || !path.includes('/web/')) return frame;
    return {
      fixtureReply: {
        type: 'error',
        error: {
          code: 'PROJECT_READ_ONLY',
          message: 'Another session holds this project write access',
        },
      },
    };
  };
  const reader = await readerContext.newPage();
  await reader.goto(origin);
  await openMenu(reader);
  await reader.getByRole('button', { name: /^会话记录/ }).click();
  await reader.getByLabel('主机', { exact: true }).selectOption('sample');
  await openMenu(reader);
  await reader.getByRole('button', { name: /^会话记录/ }).click();
  await reader.getByRole('button', { name: /进行中的对话/ }).click();
  await expect(
    reader.getByText('只读会话 · 同项目已有写会话', { exact: true }).last(),
  ).toBeVisible();
  await expect(
    reader.getByRole('textbox', { name: '任务内容', exact: true }),
  ).toHaveCount(0);
  await expect(reader.locator('[data-event-seq]').first()).toBeVisible();
  denyProjectWrite = false;
  await reader.getByRole('button', { name: '获取写权限', exact: true }).click();
  await reader
    .getByRole('textbox', { name: '任务内容', exact: true })
    .fill('读会话取得已释放写权限');
  await expect(
    reader.getByRole('button', { name: '发送', exact: true }),
  ).toBeEnabled({ timeout: 20000 });
  await fixtureRoutes.route('**/api/v1/sessions/*/attach', (route) =>
    route.fulfill({
      status: 409,
      json: {
        error: { code: 'SESSION_CLOSED', message: 'Session is not active' },
      },
    }),
  );
  await reader.reload();
  await expect(reader.locator('.error')).toContainText('SESSION_CLOSED:');
  await fixtureRoutes.unroute('**/api/v1/sessions/*/attach');
  await openMenu(reader);
  await reader.getByRole('button', { name: /^会话记录/ }).click();
  await reader
    .getByLabel('项目', { exact: true })
    .selectOption('other-project');
  await reader.getByRole('button', { name: /第二项目对话/ }).click();
  await expect(reader.locator('body')).not.toContainText('SESSION_CLOSED:');
  await readerContext.close();
  assert.deepEqual(failures, []);
  console.log(
    'PASS: manual refresh recovers missed history and stalled OPEN channels; all admin headers toggle sorting, Agent/client groups retain independent authorization IDs after sorting, timestamp order and unknown values; Chinese/English switching, persistence, unchanged conversation content and drafts without reconnecting, English mobile/desktop menus, login and admin pages, automatic host/project/session/draft restoration after refresh, offline restoration, removed-project fallback, credential isolation, desktop/mobile chat file downloads with binary integrity, missing-file errors and external-path isolation, full expanded content beyond 128 Ki characters, ticket retry, collapsed consecutive tools, persistent drafts, 0/1/3/10 approvals at mobile/short viewport, CW/admin mode isolation, mode switch layout/focus/login/logout/deep links without reconnecting CW, dialog padding/focus, offline catalog, session connection settings, automatic and manual paged history with cached reload and first visit',
  );
}
const originalUIEvents = structuredClone(events);
async function currentBehaviorUI() {
  session.state = 'ready';
  session.autoApproval = false;
  session.promptQueue = [];
  approvals = [];
  admin = false;
  logged = true;
  online = true;
  stallHistory = false;
  events.splice(0, events.length, ...structuredClone(originalUIEvents));
  submitted.clear();
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  await context.addInitScript(() => {
    if (sessionStorage.getItem('hold-draft-restore') !== '1') return;
    const state = window as unknown as {
      draftRestoreBlocked?: boolean;
      releaseDraftRestore?: () => void;
    };
    const get = IDBObjectStore.prototype.get;
    const complete = Object.getOwnPropertyDescriptor(
      IDBTransaction.prototype,
      'oncomplete',
    )!;
    let held = false;
    IDBObjectStore.prototype.get = function (query) {
      const request = get.call(this, query);
      if (
        !held &&
        this.name === 'pages' &&
        Array.isArray(query) &&
        query[1] === 'draft'
      ) {
        held = true;
        const transaction = this.transaction;
        Object.defineProperty(transaction, 'oncomplete', {
          set(callback: EventListener) {
            complete.set!.call(transaction, (event: globalThis.Event) => {
              state.draftRestoreBlocked = true;
              state.releaseDraftRestore = () => {
                sessionStorage.removeItem('hold-draft-restore');
                callback.call(transaction, event);
              };
            });
          },
        });
      }
      return request;
    };
  });
  const page = await context.newPage();
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  try {
    await page.goto(origin);
    await selectHostId(page, 'sample');
    await selectProjectId(page, 'project');
    await page
      .getByRole('button', { name: /进行中的对话/ })
      .first()
      .click();
    await expect(page.getByLabel('任务内容')).toBeEnabled();
    await expect(
      page.getByText('Context 剩余 50%', { exact: true }),
    ).toBeVisible();
    session.contextUsage = { usedTokens: 162000, contextWindow: 212000 };
    await page.getByRole('button', { name: '刷新状态', exact: true }).click();
    await expect(
      page.getByText('Context 剩余 25%', { exact: true }),
    ).toBeVisible();
    session.contextUsage = { usedTokens: 12000, contextWindow: 212000 };
    await page.getByRole('button', { name: '刷新状态', exact: true }).click();
    await expect(
      page.getByText('Context 剩余 100%', { exact: true }),
    ).toBeVisible();
    await page.screenshot({ path: join(artifacts, 'cw-context-mobile.png') });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.screenshot({ path: join(artifacts, 'cw-context-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    const draft = '恢复与语言切换保留草稿';
    await page.getByLabel('任务内容').fill(draft);
    const chatUrl = page.url();
    const ideWindow = context.waitForEvent('page');
    await page.getByRole('link', { name: '打开 VS Code', exact: true }).click();
    const editor = await ideWindow;
    try {
      await expect(editor).toHaveURL(
        origin + '/api/v1/hosts/sample/ide?folder=%2Fworkspace%2Fexample',
      );
      assert.equal(await editor.evaluate(() => window.opener), null);
      await expect(page).toHaveURL(chatUrl);
      await expect(page.getByLabel('任务内容')).toHaveValue(draft);
    } finally {
      await editor.close();
    }
    await expect
      .poll(() =>
        page.evaluate(
          (text) =>
            new Promise<boolean>((resolve) => {
              const open = indexedDB.open('coc-history-v3', 2);
              open.onsuccess = () => {
                const db = open.result;
                const tx = db.transaction('pages');
                const read = tx.objectStore('pages').getAll();
                tx.oncomplete = () => {
                  db.close();
                  resolve(read.result.includes(text));
                };
              };
              open.onerror = () => resolve(false);
            }),
          draft,
        ),
      )
      .toBe(true);
    await expect(
      page.getByRole('button', { name: '发送', exact: true }),
    ).toBeEnabled();
    const beforeRestore = attachCalls;
    await page.evaluate(() =>
      sessionStorage.setItem('hold-draft-restore', '1'),
    );
    await page.reload();
    await expect
      .poll(() =>
        page.evaluate(() => Reflect.get(window, 'draftRestoreBlocked')),
      )
      .toBe(true);
    await expect(page.getByLabel('任务内容')).toBeDisabled();
    assert.equal(
      attachCalls,
      beforeRestore,
      'control waits for local draft and pending restoration',
    );
    await page.evaluate(() => Reflect.get(window, 'releaseDraftRestore')());
    await expect(page.getByLabel('任务内容')).toBeEnabled();
    await expect(page.getByLabel('任务内容')).toHaveValue(draft);
    await expect(
      page.getByRole('button', { name: '发送', exact: true }),
    ).toBeEnabled();
    const attached = attachCalls;
    const seq =
      Math.max(...events.map((event) => event.revision ?? event.seq)) + 1;
    events.push({
      seq,
      type: 'user',
      data: { text: '手动刷新独立补回的消息' },
      time: seq,
    });
    await page.getByRole('button', { name: '刷新状态', exact: true }).click();
    await expect(
      page.getByText('手动刷新独立补回的消息', { exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel('任务内容')).toHaveValue(draft);
    assert.equal(
      attachCalls,
      attached,
      'snapshot refresh preserves the controller',
    );
    for (const error of [
      { code: 'INVALID_REQUEST', status: 400 },
      { code: 'INTERNAL_ERROR', status: 500 },
    ]) {
      hostListError = error;
      await page.getByRole('button', { name: '刷新状态', exact: true }).click();
      await expect(page.getByRole('alert')).toContainText(error.code);
      await expect(page.getByLabel('任务内容')).toHaveValue(draft);
      assert.equal(
        attachCalls,
        attached,
        'ordinary request failures do not log out or reconnect',
      );
      await page
        .getByRole('alert')
        .getByRole('button', { name: '关闭', exact: true })
        .click();
    }
    hostListError = undefined;
    let stalled = false;
    await fixtureRoutes.route(
      '**/api/v1/sessions/**/snapshot*',
      async (route) => {
        stalled = true;
        await new Promise<void>((resolve) => setTimeout(resolve, 22000));
        await route.abort().catch(() => {});
      },
    );
    await page.getByRole('button', { name: '刷新状态', exact: true }).click();
    await expect(
      page.getByRole('button', { name: '刷新状态', exact: true }),
    ).toBeDisabled();
    await expect(
      page.getByRole('button', { name: '刷新状态', exact: true }),
    ).toBeEnabled({ timeout: 25000 });
    assert(stalled);
    await expect(page.getByRole('alert')).toContainText('刷新超时，已恢复操作');
    await fixtureRoutes.unroute('**/api/v1/sessions/**/snapshot*');
    await page
      .getByRole('alert')
      .getByRole('button', { name: '关闭', exact: true })
      .click();
    await openSettings(page);
    await page.getByLabel('语言 / Language').selectOption('en');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await page
      .getByRole('button', { name: 'Return to conversation', exact: true })
      .click();
    await expect(page.getByLabel('Task', { exact: true })).toHaveValue(draft);
    assert.equal(attachCalls, attached);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByLabel('Task', { exact: true })).toHaveValue(draft);
    await page
      .getByRole('button', { name: 'Open session navigation', exact: true })
      .click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByLabel('语言 / Language').selectOption('zh-CN');
    await page.getByRole('button', { name: '返回会话', exact: true }).click();
    await expect(page.getByLabel('任务内容')).toBeEnabled();
    const beforeModels = submitted.size;
    await page.getByLabel('任务内容').fill('/model');
    await page.getByLabel('任务内容').press('Enter');
    await expect(
      page.getByRole('button', { name: /Test alternative/ }),
    ).toBeEnabled();
    await expect(page.getByRole('button', { name: /Hidden/ })).toHaveCount(0);
    assert.equal(submitted.size, beforeModels, '/model never submits a task');
    modelListFailure = true;
    await page.getByRole('button', { name: '刷新模型列表' }).click();
    await expect(
      page.locator('.model-picker').getByRole('alert'),
    ).toContainText('model/list unavailable');
    modelListFailure = false;
    await page.getByRole('button', { name: '刷新模型列表' }).click();
    await page.getByRole('button', { name: /Test alternative/ }).click();
    await expect(page.locator('.model-toggle')).toContainText('test-model-alt');
    await page.getByLabel('任务内容').fill('提交结果不明测试');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => submitted.size).toBeGreaterThan(beforeModels);
    const requestId = [...submitted].at(-1)!;
    assert.equal(promptCommands.at(-1)?.model, 'test-model-alt');
    for (const ws of controls)
      ws.send(
        JSON.stringify({
          type: 'error',
          requestId,
          error: {
            code: 'RESULT_UNKNOWN',
            message: 'Synthetic unknown outcome',
          },
        }),
      );
    await expect(page.locator('.submission-state')).toContainText(
      '任务提交结果待确认',
    );
    for (const ws of controls)
      ws.send(
        JSON.stringify({
          type: 'error',
          requestId,
          error: {
            code: 'INVALID_REQUEST',
            message: 'Synthetic rejected submission',
          },
        }),
      );
    await expect(page.locator('.submission-state')).toHaveCount(0);
    await expect(page.getByLabel('任务内容')).toHaveValue('提交结果不明测试');
    for (const count of [0, 1, 3, 10]) {
      approvals = Array.from({ length: count }, (_, index) => ({
        approvalId: `current-${count}-${index}`,
        method: 'item/commandExecution/requestApproval',
        params: { command: `echo current-${index}` },
      }));
      for (const ws of controls) sync(ws);
      await expect(
        page.getByRole('button', { name: '拒绝', exact: true }),
      ).toHaveCount(count ? 1 : 0);
      if (count)
        await expect(
          page.getByText(`等待你的确认 · 1 / ${count}`, { exact: true }),
        ).toBeVisible();
      await page.setViewportSize({ width: 390, height: 480 });
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      if (count) {
        const answers = approvalAnswers.length;
        const beforeApprovalReconnect = attachCalls;
        dropApprovalAck = true;
        await page
          .getByRole('button', { name: '拒绝', exact: true })
          .first()
          .click();
        await expect
          .poll(() => approvalAnswers.length, { timeout: 20000 })
          .toBe(answers + 1);
        await expect
          .poll(() => attachCalls)
          .toBeGreaterThan(beforeApprovalReconnect);
        await page
          .getByRole('button', { name: '刷新状态', exact: true })
          .click();
        await expect(
          page.getByRole('button', { name: '刷新状态', exact: true }),
        ).toBeEnabled();
        assert.equal(
          approvalAnswers.length,
          answers + 1,
          'lost approval reply does not repeat the decision',
        );
      }
    }
    assert.deepEqual(failures, []);
    console.log(
      'PASS: current UI snapshot deadlines, request failures, language/draft persistence, model selection, unknown submissions and approval recovery',
    );
  } finally {
    hostListError = undefined;
    modelListFailure = false;
    approvals = [];
    dropApprovalAck = false;
    await fixtureRoutes.unroute('**/api/v1/sessions/**/snapshot*');
    await context.close();
  }
}
let navigationSeq = 10000;
let takeoverSync = 0;
async function activeSessionsUI() {
  const savedSession = structuredClone(session);
  const savedOther = structuredClone(otherSession);
  online = true;
  logged = true;
  admin = false;
  session.state = 'ready';
  session.running = true;
  session.updatedAt = 2;
  otherSession.state = 'ready';
  otherSession.running = false;
  otherSession.updatedAt = 3;
  const runningTitle = '首页之外的运行会话';
  const openTitle = '首页之外的空闲会话';
  const history = Array.from({ length: 100 }, (_, index) => ({
    ...session,
    id: `sample~history-${index}`,
    threadId: `history-${index}`,
    state: 'closed',
    running: false,
    title: `较新的历史会话 ${index}`,
    updatedAt: Date.now() - index,
  }));
  const requests: string[] = [];
  await fixtureRoutes.route('**/api/v1/sessions?*', async (route) => {
    const url = new URL(route.request().url());
    requests.push(url.search);
    const state = url.searchParams.get('state');
    const cursor = url.searchParams.get('cursor');
    let data: unknown[] = [];
    let nextCursor: string | null = null;
    if (url.searchParams.get('hostId') === 'sample') {
      if (!state) {
        data = cursor ? [] : history;
        nextCursor = cursor ? null : 'history-99';
      } else if (state === 'ready') {
        data = cursor
          ? [{ ...otherSession, title: openTitle }]
          : [{ ...session, title: runningTitle }];
        nextCursor = cursor ? null : 'active-more';
      }
    }
    await route.fulfill({ json: { data, nextCursor } });
  });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  try {
    await page.goto(origin);
    const welcome = page.getByRole('region', { name: '进行中的会话' });
    await expect(
      welcome.getByRole('button', { name: new RegExp(runningTitle) }),
    ).toBeVisible();
    await expect(welcome.locator('.welcome-active-session')).toHaveCount(2);
    await expect(
      welcome.locator('.welcome-active-session').first(),
    ).toContainText(runningTitle);
    await expect(
      welcome.locator('.welcome-active-session').last(),
    ).toContainText('第二项目');
    await expect(
      page.getByRole('heading', { name: '今天要一起完成什么？' }),
    ).toBeVisible();
    const welcomeBox = await welcome.boundingBox();
    const greetingBox = await page
      .getByRole('heading', { name: '今天要一起完成什么？' })
      .boundingBox();
    assert(welcomeBox && greetingBox && welcomeBox.y < greetingBox.y);
    assert.notEqual(
      await welcome
        .locator('.session-status-running')
        .evaluate((el) => getComputedStyle(el).color),
      await welcome
        .locator('.session-status-open')
        .evaluate((el) => getComputedStyle(el).color),
    );
    await page.screenshot({
      path: join(artifacts, 'active-welcome-mobile.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.screenshot({
      path: join(artifacts, 'active-welcome-desktop.png'),
      fullPage: true,
    });
    // Continue directly from the welcome page, before choosing a host/project.
    await welcome
      .getByRole('button', { name: new RegExp(runningTitle) })
      .click();
    await expect(page.getByLabel('任务内容')).toBeEnabled();
    await openNavigation(page);
    const rows = page.locator('.history-row');
    await expect(rows).toHaveCount(101);
    await expect(rows.first()).toContainText(runningTitle);
    await expect(rows.first().locator('.session-status-icon')).toHaveAttribute(
      'title',
      '会话仍打开，当前没有运行中的任务',
    );
    await expect(rows.nth(1)).toContainText('较新的历史会话');
    await expect(rows.locator('.session-status i')).toHaveCount(0);
    await expect(rows.first().locator('.session-status-icon')).toHaveText('');
    await expect(rows.first().locator('.session-status-icon svg')).toHaveCount(
      1,
    );
    await expect(rows.first().getByRole('button').first()).toHaveAttribute(
      'title',
      /会话仍打开，当前没有运行中的任务/,
    );
    assert.notEqual(
      await rows
        .first()
        .locator('.session-status-icon')
        .evaluate((el) => getComputedStyle(el).color),
      await rows
        .nth(1)
        .locator('.session-status-icon')
        .evaluate((el) => getComputedStyle(el).color),
    );
    // The current session's live snapshot supersedes the initial running flag.
    // The other project retains its open runtime even though it is outside page one.
    await selectProjectId(page, 'other-project');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(openTitle);
    await expect(rows.first().locator('.session-status-icon')).toHaveAttribute(
      'title',
      '会话仍打开，当前没有运行中的任务',
    );
    await selectProjectId(page, 'project');
    await page.setViewportSize({ width: 390, height: 844 });
    await openNavigation(page);
    const sessionPicker = page.getByRole('button', {
      name: '选择会话',
      exact: true,
    });
    if ((await sessionPicker.getAttribute('aria-expanded')) !== 'true')
      await sessionPicker.click();
    await expect(rows.first()).toContainText(runningTitle);
    await expect(rows.first().locator('.session-status')).toBeVisible();
    assert(
      await rows.first().evaluate((el) => el.scrollWidth <= el.clientWidth),
    );
    await page.screenshot({
      path: join(artifacts, 'active-sidebar-mobile.png'),
      fullPage: true,
    });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await page.screenshot({
      path: join(artifacts, 'active-sidebar-dark-mobile.png'),
      fullPage: true,
    });
    assert(requests.some((query) => query.includes('cursor=active-more')));
    assert.deepEqual(failures, []);
    console.log(
      'PASS: welcome and sidebar include active runtimes beyond 100 newer history rows, status colors, project switching and direct continuation on mobile/desktop',
    );
  } finally {
    await context.close();
    await fixtureRoutes.unroute('**/api/v1/sessions?*');
    Object.assign(session, savedSession);
    Object.assign(otherSession, savedOther);
  }
}
async function threadManagementUI() {
  session.state = 'closed';
  session.promptQueue = [];
  online = true;
  logged = true;
  admin = false;
  (session as any).archived = false;
  (session as any).deleted = false;
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  try {
    await page.goto(origin);
    await selectHostId(page, 'sample');
    await selectProjectId(page, 'project');
    const row = page.locator('.history-row').filter({
      has: page.getByRole('button', { name: '归档会话', exact: true }),
    });
    await expect(row).toHaveCount(1);
    await row.getByRole('button', { name: '归档会话', exact: true }).click();
    await expect.poll(() => threadMutations.length).toBe(1);
    await expect(row).toHaveCount(0);
    await page.getByLabel('已归档会话', { exact: true }).check();
    await expect(
      page.getByRole('button', { name: '取消归档', exact: true }),
    ).toBeEnabled();
    await page.screenshot({
      path: join(artifacts, 'threads-archived-mobile.png'),
      fullPage: true,
    });
    await page.getByRole('button', { name: '取消归档', exact: true }).click();
    await expect.poll(() => threadMutations.length).toBe(2);
    await page.getByLabel('已归档会话', { exact: true }).uncheck();
    const trash = page.getByRole('button', {
      name: '永久删除会话',
      exact: true,
    });
    await expect(trash).toBeEnabled();
    page.once('dialog', (dialog) => dialog.dismiss());
    await trash.click();
    await expect(trash).toBeEnabled();
    assert.equal(threadMutations.length, 2, 'Cancel must not send a delete');
    page.once('dialog', async (dialog) => {
      assert(dialog.message().includes('子会话'));
      await dialog.accept();
    });
    await trash.click();
    await expect.poll(() => threadMutations.length).toBe(3);
    await expect(trash).toHaveCount(0);
    await page.reload();
    await openNavigation(page);
    await expect(
      page.getByRole('button', { name: '永久删除会话', exact: true }),
    ).toHaveCount(0);
    await page.screenshot({
      path: join(artifacts, 'threads-deleted-mobile.png'),
      fullPage: true,
    });
    assert.deepEqual(threadMutations, ['archive', 'unarchive', 'delete']);
    assert.deepEqual(failures, []);
    console.log(
      'PASS: mobile archive list, unarchive, delete confirmation/cancel and refresh without resurrection',
    );
  } finally {
    await context.close();
    (session as any).archived = false;
    (session as any).deleted = false;
    session.state = 'ready';
  }
}

async function cacheQuotaUI() {
  await cacheQuotaScenario('subscription');
  await cacheQuotaScenario('events');
}
async function cacheQuotaScenario(failure: 'subscription' | 'events') {
  session.state = 'ready';
  session.promptQueue = [];
  approvals = [];
  online = true;
  logged = true;
  admin = false;
  stallHistory = false;
  events.splice(0, events.length, ...structuredClone(originalUIEvents));
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  await context.addInitScript({
    content: 'globalThis.__name = (value) => value;',
  });
  await context.addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const state = globalThis as any;
      if (
        this.name === 'events' ||
        (this.name === 'pages' &&
          Array.isArray(key) &&
          (typeof key[1] === 'number' || String(key[1]).startsWith('content:')))
      )
        state.historyWrites = (state.historyWrites ?? 0) + 1;
      const request = put.call(this, value, key);
      if (
        (state.failHistoryWrites && this.name === 'events') ||
        (!state.failHistoryWrites &&
          state.failSubscription &&
          this.name === 'pages' &&
          Array.isArray(key) &&
          String(key[1]).startsWith('history-subscription:') &&
          value.agentInstance)
      ) {
        // Model Safari aborting the allocation checkpoint under site quota.
        Object.defineProperty(this.transaction, 'error', {
          get: () => new DOMException('Site quota full', 'QuotaExceededError'),
        });
        const state = globalThis as any;
        state.quotaAborts = (state.quotaAborts ?? 0) + 1;
        const transaction = this.transaction;
        queueMicrotask(() => transaction.abort());
      }
      return request;
    };
  });
  const page = await context.newPage();
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  try {
    await context.addInitScript((failure) => {
      (globalThis as any).failSubscription = failure === 'subscription';
    }, failure);
    const initialPages = historyPages;
    await page.goto(origin);
    await selectHostId(page, 'sample');
    await selectProjectId(page, 'project');
    await page
      .getByRole('button', { name: /进行中的对话/ })
      .first()
      .click();
    await expect(page.getByLabel('任务内容')).toBeEnabled();
    if (failure === 'events') {
      await expect.poll(() => historyPages).toBeGreaterThan(initialPages);
      await page.evaluate(() => {
        (globalThis as any).failHistoryWrites = true;
      });
      for (const ws of histories)
        ws.send(
          JSON.stringify({
            type: 'event',
            event: {
              seq: 9800000,
              revision: 9800000,
              type: 'user',
              time: Date.now(),
              data: { text: '对话中缓存写入配额耗尽' },
            },
          }),
        );
    }
    await expect
      .poll(() => page.evaluate(() => (globalThis as any).quotaAborts ?? 0))
      .toBeGreaterThan(0);
    await expect(page.getByRole('alert')).toContainText('本地历史缓存额度已满');
    const writes = await page.evaluate(
      () => (globalThis as any).historyWrites ?? 0,
    );
    const connections = historyConnections;
    await expect.poll(() => historyPages).toBeGreaterThan(initialPages);
    for (const ws of histories)
      ws.send(
        JSON.stringify({
          type: 'event',
          event: {
            seq: 9900000,
            revision: 9900000,
            type: 'user',
            time: Date.now(),
            data: { text: '缓存已满后仍能接收消息' },
          },
        }),
      );
    await expect(
      page.getByText('缓存已满后仍能接收消息', { exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: '刷新状态', exact: true }).click();
    await expect(
      page.getByRole('button', { name: '刷新状态', exact: true }),
    ).toBeEnabled();
    assert.equal(
      historyConnections,
      connections,
      'Quota failure keeps the existing history socket',
    );
    assert.equal(
      await page.evaluate(() => (globalThis as any).historyWrites ?? 0),
      writes,
      'Full history cache stops retrying history writes while online reads continue',
    );
    await page.getByLabel('任务内容').fill('缓存错误后保留的草稿');
    await expect(
      page.getByRole('button', { name: '发送', exact: true }),
    ).toBeEnabled();
    await page.screenshot({
      path: join(artifacts, `cache-quota-${failure}-mobile.png`),
      fullPage: true,
    });
    const submittedBefore = promptCommands.length;
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => promptCommands.length).toBe(submittedBefore + 1);
    assert.equal(promptCommands.at(-1)?.text, '缓存错误后保留的草稿');
    assert.deepEqual(failures, []);
    console.log(
      'PASS: mobile quota abort keeps history connected, renders new events and preserves command availability',
    );
  } finally {
    await context.close();
  }
}
async function tabLabelsUI() {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  const oldTitle = session.title,
    oldOtherTitle = otherSession.title;
  const oldProjects = availableProjects;
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  try {
    session.title = 'Shared Session';
    otherSession.title = 'shared session';
    await page.goto(origin);
    await selectHostId(page, 'sample');
    await selectProjectId(page, 'project');
    await page
      .locator('.unified-session-list')
      .getByRole('button', { name: /Shared Session/ })
      .click();
    await expect(page.getByLabel('任务内容')).toBeEnabled();
    await page.getByRole('button', { name: '选择项目', exact: true }).click();
    await page
      .locator('.session-pane.focused [data-project-id="other-project"]')
      .click();
    await page
      .locator('.session-pane.focused .unified-session-list')
      .getByRole('button', { name: /shared session/ })
      .click();
    const tabs = page.getByRole('tablist', { name: '打开的会话' });
    await expect(
      tabs.getByRole('tab', {
        name: 'Shared Session · /workspace/example',
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      tabs.getByRole('tab', {
        name: 'shared session · /workspace/other',
        exact: true,
      }),
    ).toBeVisible();
    await page.screenshot({
      path: join(artifacts, 'tab-duplicate-directories.png'),
    });
    availableProjects = availableProjects.map((item) => ({
      ...item,
      path: '/workspace/example',
    }));
    await page.evaluate(() =>
      document.dispatchEvent(new Event('visibilitychange')),
    );
    await expect(
      tabs.getByRole('tab', {
        name: 'Shared Session · /workspace/example · 示例项目',
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      tabs.getByRole('tab', {
        name: 'shared session · /workspace/example · 第二项目',
        exact: true,
      }),
    ).toBeVisible();
    await page.screenshot({
      path: join(artifacts, 'tab-duplicate-projects.png'),
    });
    await page
      .getByRole('button', {
        name: '关闭标签：shared session · /workspace/example · 第二项目',
        exact: true,
      })
      .click();
    await expect(
      tabs.getByRole('tab', { name: 'Shared Session', exact: true }),
    ).toBeVisible();
    await expect(tabs.locator('.session-tab-context')).toHaveCount(0);
    assert.deepEqual(failures, []);
    console.log(
      'PASS: case insensitive duplicate tab titles show directories, then projects; unique titles return to compact labels',
    );
  } finally {
    await context.close();
    session.title = oldTitle;
    otherSession.title = oldOtherTitle;
    availableProjects = oldProjects;
  }
}
async function streamingDiffUI() {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const patch =
    'diff --git a/port/mcs_modes/microcode/fft_differential.py b/port/mcs_modes/microcode/fft_differential.py\n@@ -1 +1 @@\n-old value\n+new value\n' +
    '+新代码 "value"\t\\path 😀\n'.repeat(700) +
    '+FIRST-END\n';
  const descriptor: Event = {
    seq: 96,
    revision: 96,
    contentSeq: 96,
    type: 'turn/diff/updated',
    data: {},
    time: 96,
  };
  const publish = (event: Event) => {
    const previousRevision = Math.max(
      ...events.map((row) => row.revision ?? row.seq),
    );
    const index = events.findIndex((row) => row.seq === 96);
    if (index < 0) events.push(event);
    else events[index] = event;
    for (const ws of histories)
      ws.send(
        JSON.stringify({
          type: 'event',
          event,
          previousRevision,
          maxRevision: event.revision,
        }),
      );
  };
  try {
    diffPayloads.set(96, JSON.stringify({ data: { diff: patch }, seq: 96 }));
    holdDiffContinuation = true;
    await page.goto(origin);
    await selectHostId(page, 'sample');
    await selectProjectId(page, 'project');
    await page
      .getByRole('button', { name: /进行中的对话/ })
      .first()
      .click();
    await expect(page.getByLabel('任务内容')).toBeEnabled();
    publish(descriptor);
    const row = page.locator('.tool-output[data-event-seq="96"]');
    const group = row.locator('xpath=..');
    if ((await group.getAttribute('open')) === null)
      await group.locator(':scope > summary').click();
    await row.locator('summary').click();
    await expect(row.locator('.diff-add')).toContainText(['+new value']);
    await expect(row.locator('.diff-remove')).toContainText(['-old value']);
    await expect
      .poll(() => diffReads.some((read) => read.offset === 4096))
      .toBe(true);
    await expect(row.locator('pre')).not.toContainText('{"data":');
    await expect(row.locator('pre')).not.toContainText('FIRST-END');
    await expect(row).toHaveAttribute('aria-busy', 'true');
    await page.screenshot({ path: join(artifacts, 'diff-stream-prefix.png') });
    await group.locator(':scope > summary').click();
    releaseDiff!();
    releaseDiff = undefined;
    const count = diffReads.length;
    await page.waitForTimeout(250);
    assert.equal(
      diffReads.length,
      count,
      'collapsed diffs stop automatic continuation',
    );
    holdDiffContinuation = false;
    await group.locator(':scope > summary').click();
    await expect(row).toHaveAttribute('aria-busy', 'false');
    assert.equal(await row.locator('pre').textContent(), patch + '\n');
    const replacement = patch
      .replaceAll('new value', 'next value')
      .replace('FIRST-END', 'SECOND-END');
    diffPayloads.set(
      97,
      JSON.stringify({ data: { diff: replacement }, seq: 96, revision: 97 }),
    );
    holdDiffStart = true;
    publish({ ...descriptor, revision: 97 });
    await expect
      .poll(() => diffReads.some((read) => read.revision === 97))
      .toBe(true);
    await expect(row.locator('pre')).toContainText('FIRST-END');
    holdDiffStart = false;
    releaseDiff!();
    releaseDiff = undefined;
    await expect(row.locator('pre')).toContainText('SECOND-END');
    await expect(row).toHaveAttribute('aria-busy', 'false');
    assert.equal(await row.locator('pre').textContent(), replacement + '\n');
    const finalReads = diffReads.length;
    await page.waitForTimeout(250);
    assert.equal(diffReads.length, finalReads, 'complete diffs do not poll');
    assert.equal(
      new Set(diffReads.map((read) => `${read.revision}:${read.offset}`)).size,
      finalReads,
      'each revision/offset is read once',
    );
    assert.deepEqual(failures, []);
    await page.screenshot({
      path: join(artifacts, 'diff-stream-complete.png'),
    });
    console.log(
      'PASS: streamed diffs render before the last chunk, decode escapes, pause on collapse and replace revisions without JSON or idle polling',
    );
  } finally {
    holdDiffContinuation = false;
    holdDiffStart = false;
    releaseDiff = undefined;
    diffPayloads.clear();
    diffReads.length = 0;
    const index = events.findIndex((row) => row.seq === 96);
    if (index >= 0) events.splice(index, 1);
    await context.close();
  }
}
async function sessionLifecycleUI() {
  const saved = structuredClone(session);
  session.state = 'starting';
  const context = await browser.newContext();
  const page = await context.newPage();
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const notify = () => {
    for (const ws of sockets)
      if (!controls.has(ws) && !histories.has(ws))
        ws.send(JSON.stringify({ type: 'change', scope: 'sessions' }));
  };
  try {
    await page.goto(origin);
    await selectHostId(page, 'sample');
    await selectProjectId(page, 'project');
    await page
      .locator('.history-row')
      .first()
      .getByRole('button')
      .first()
      .click();
    await expect(
      page.getByText('会话启动中，请稍候。', { exact: true }).first(),
    ).toBeVisible();
    const before = attachCalls;
    session.state = 'ready';
    notify();
    await expect(page.getByLabel('任务内容')).toBeEnabled({ timeout: 5000 });
    await expect.poll(() => attachCalls, { timeout: 5000 }).toBe(before + 1);
    await page.getByLabel('任务内容').fill('保留结束前的草稿');
    session.state = 'closed';
    for (const ws of controls)
      ws.send(
        JSON.stringify({
          type: 'event',
          event: {
            seq: 20000,
            type: 'sessionClosed',
            data: { state: 'closed' },
            time: Date.now(),
          },
        }),
      );
    await expect(
      page.getByRole('button', { name: '继续对话', exact: true }).first(),
    ).toBeVisible();
    await expect.poll(() => controls.size).toBe(0);
    const ended = attachCalls;
    await page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(1200);
    assert.equal(attachCalls, ended, 'ended runtimes do not retry attachment');
    assert.deepEqual(failures, []);
    console.log(
      'PASS: runtime readiness starts control promptly and session closure retires control without retry',
    );
  } finally {
    await context.close();
    Object.assign(session, saved);
  }
}
async function openingSessionUI() {
  const originalProject = otherSession.projectId;
  otherSession.projectId = session.projectId;
  const context = await browser.newContext();
  const page = await context.newPage();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await page.goto(origin);
    await selectHostId(page, 'sample');
    await selectProjectId(page, 'project');
    await page
      .locator('.session-pane.focused .unified-session-list')
      .getByRole('button', { name: /进行中的对话/ })
      .first()
      .click();
    await expect(page.getByLabel('任务内容')).toBeEnabled();
    let loading = false;
    await page.route(
      '**/api/v1/client/identity?hostId=sample',
      async (route) => {
        loading = true;
        await blocked;
        await route.continue();
      },
    );
    await page
      .locator('.session-pane.focused .unified-session-list')
      .getByRole('button', { name: /第二项目对话/ })
      .click();
    await expect.poll(() => loading).toBe(true);
    await expect(page.getByRole('tab')).toHaveCount(2);
    await page.getByRole('tab').first().click();
    await page
      .locator('.session-pane.focused .unified-session-list')
      .getByRole('button', { name: /第二项目对话/ })
      .click();
    await expect(page.getByRole('tab')).toHaveCount(2);
    release();
    await expect(
      page.locator('.session-pane.focused').getByLabel('任务内容'),
    ).toBeEnabled();
    await expect(page.getByRole('tab')).toHaveCount(2);
    console.log(
      'PASS: reopening a session while its catalog loads focuses the reserved tab without duplicate controllers',
    );
  } finally {
    release();
    await context.close();
    otherSession.projectId = originalProject;
  }
}
async function offlineSessionUI() {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(origin);
    await selectHostId(page, 'sample');
    await selectProjectId(page, 'project');
    await page
      .locator('.session-pane.focused .unified-session-list')
      .getByRole('button', { name: /进行中的对话/ })
      .first()
      .click();
    await expect(page.getByLabel('任务内容')).toBeEnabled();
    await page.getByText('任务已完成。', { exact: true }).waitFor();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            new Promise<boolean>((resolve, reject) => {
              const opening = indexedDB.open('coc-history-v3');
              opening.onerror = () => reject(opening.error);
              opening.onsuccess = () => {
                const db = opening.result;
                const request = db
                  .transaction('events')
                  .objectStore('events')
                  .getAll();
                request.onsuccess = () => {
                  db.close();
                  resolve(
                    JSON.stringify(request.result).includes('任务已完成。'),
                  );
                };
                request.onerror = () => {
                  db.close();
                  reject(request.error);
                };
              };
            }),
        ),
      )
      .toBe(true);
    for (const offline of [false, true]) {
      if (offline)
        await page.routeWebSocket('**/ws/v1/channel/**', (route) =>
          route.close({ code: 1013, reason: 'offline' }),
        );
      await page.reload();
      await selectHostId(page, 'sample');
      await selectProjectId(page, 'project');
      await page
        .locator('.session-pane.focused .unified-session-list')
        .getByRole('button', { name: /进行中的对话/ })
        .first()
        .click();
      await expect(page.getByText('任务已完成。', { exact: true })).toBeVisible(
        { timeout: 10000 },
      );
      await expect(
        page.locator('.session-pane.focused .composer'),
      ).toBeVisible();
      await expect(page.getByRole('tab')).toHaveCount(1);
    }
    console.log(
      'PASS: online and offline reload select the cached session without closing its restored tab',
    );
  } catch (e) {
    console.log(await page.locator('body').innerText());
    throw e;
  } finally {
    await context.close();
  }
}
async function multiSessionUI() {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
  });
  const page = await context.newPage();
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  try {
    await page.goto(origin);
    await selectHostId(page, 'sample');
    await selectProjectId(page, 'project');
    await page
      .locator('.session-pane.focused')
      .getByRole('button', { name: /进行中的对话/ })
      .first()
      .click();
    const first = page.locator('.session-pane.focused');
    await expect(first.getByLabel('任务内容')).toBeEnabled();
    await first.getByLabel('任务内容').fill('第一个会话的独立草稿');
    const firstId = await first.getAttribute('id');
    await page.getByRole('button', { name: '选择项目', exact: true }).click();
    await page
      .locator('.session-pane.focused [data-project-id="other-project"]')
      .click();
    await page
      .locator('.session-pane.focused .unified-session-list')
      .getByRole('button', { name: /第二项目对话/ })
      .click();
    await expect(
      page.getByRole('tablist', { name: '打开的会话' }).getByRole('tab'),
    ).toHaveCount(2);
    const secondId = await page
      .locator('.session-pane.focused')
      .getAttribute('id');
    await expect(
      page.locator(`#${secondId}`).getByLabel('任务内容'),
    ).toBeEnabled();
    await page
      .locator(`#${secondId}`)
      .getByLabel('任务内容')
      .fill('第二个会话的独立草稿');
    const attachBefore = attachCalls;
    await page
      .getByRole('tablist', { name: '打开的会话' })
      .getByRole('tab')
      .first()
      .click();
    await expect(
      page.locator(`#${firstId}`).getByLabel('任务内容'),
    ).toHaveValue('第一个会话的独立草稿');
    await page
      .getByRole('tablist', { name: '打开的会话' })
      .getByRole('tab')
      .nth(1)
      .click();
    await expect(
      page.locator(`#${secondId}`).getByLabel('任务内容'),
    ).toHaveValue('第二个会话的独立草稿');
    assert.equal(
      attachCalls,
      attachBefore,
      'tab switching must keep controllers mounted',
    );
    await page
      .getByLabel('会话布局', { exact: true })
      .selectOption('horizontal');
    await expect(page.locator('.session-pane:visible')).toHaveCount(2);
    let a = await page.locator(`#${firstId}`).boundingBox();
    let b = await page.locator(`#${secondId}`).boundingBox();
    assert(a && b && Math.abs(a.y - b.y) < 2 && Math.abs(a.x - b.x) > 200);
    assert(
      (await page.locator(`#${firstId} .composer`).boundingBox())!.width >
        a!.width * 0.7,
      'split pane uses its available width',
    );
    await expect(
      page.locator(`#${firstId}`).getByLabel('任务内容'),
    ).toBeInViewport();
    await expect(
      page.locator(`#${secondId}`).getByLabel('任务内容'),
    ).toBeInViewport();
    await page.screenshot({
      path: join(artifacts, 'multi-session-horizontal.png'),
    });
    const divider = page.getByRole('separator', { name: '调整会话分割比例' });
    await divider.focus();
    await page.keyboard.press('ArrowRight');
    await expect(divider).toHaveAttribute('aria-valuenow', '52');
    await page.getByLabel('会话布局', { exact: true }).selectOption('vertical');
    a = await page.locator(`#${firstId}`).boundingBox();
    b = await page.locator(`#${secondId}`).boundingBox();
    assert(a && b && Math.abs(a.x - b.x) < 2 && Math.abs(a.y - b.y) > 100);
    await expect(
      page.locator(`#${firstId}`).getByLabel('任务内容'),
    ).toBeInViewport();
    await expect(
      page.locator(`#${secondId}`).getByLabel('任务内容'),
    ).toBeInViewport();
    await page.screenshot({
      path: join(artifacts, 'multi-session-vertical.png'),
    });
    await page.getByLabel('会话布局', { exact: true }).selectOption('tabs');
    await page
      .getByRole('tablist', { name: '打开的会话' })
      .getByRole('tab')
      .first()
      .click();
    await page
      .getByRole('button', { name: '新建会话标签', exact: true })
      .click();
    await page
      .locator('.session-pane.focused [data-project-id="project"]')
      .click();
    await page
      .locator('.session-pane.focused .unified-session-list')
      .getByRole('button', { name: /进行中的对话/ })
      .click();
    await expect(page.locator(`#${firstId}`)).toHaveClass(/focused/);
    await expect(
      page.getByRole('tablist', { name: '打开的会话' }).getByRole('tab'),
    ).toHaveCount(3);
    assert.equal(
      attachCalls,
      attachBefore,
      'opening an existing session from an empty tab must reuse its controller',
    );
    await page
      .getByRole('button', { name: /^关闭标签：/ })
      .nth(2)
      .click();
    await page
      .getByRole('button', { name: /^关闭标签：/ })
      .nth(1)
      .click();
    await expect(
      page.getByRole('tablist', { name: '打开的会话' }).getByRole('tab'),
    ).toHaveCount(1);
    await expect(
      page.locator(`#${firstId}`).getByLabel('任务内容'),
    ).toHaveValue('第一个会话的独立草稿');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(
      page.locator(`#${firstId}`).getByLabel('任务内容'),
    ).toBeInViewport();
    await page.screenshot({
      path: join(artifacts, 'multi-session-mobile.png'),
    });
    await page.getByRole('button', { name: /^关闭标签：/ }).click();
    await expect(
      page.getByRole('tablist', { name: '打开的会话' }).getByRole('tab'),
    ).toHaveCount(1);
    await expect(page.getByLabel('任务内容')).toHaveCount(0);
    await expect(
      page.locator('.session-pane.focused .chat-welcome'),
    ).toBeVisible();
    assert.equal(
      attachCalls,
      attachBefore,
      'closing the last tab leaves a blank view without reopening its session',
    );
    assert.deepEqual(failures, []);
    console.log(
      'PASS: session tabs retain independent drafts/controllers; both split axes, keyboard resize, close and mobile layout',
    );
  } catch (error) {
    console.log(
      'FAILED UI',
      await page.locator('.session-pane.focused').innerText(),
    );
    await page.screenshot({
      path: join(artifacts, 'multi-session-failure.png'),
    });
    throw error;
  } finally {
    await context.close();
  }
}
try {
  if (!process.argv.some((arg) => arg.startsWith('--'))) {
    await sessionLifecycleUI();
    await tabLabelsUI();
    await streamingDiffUI();
    await multiSessionUI();
    await offlineSessionUI();
    await openingSessionUI();
  }
  if (process.argv.includes('--session-lifecycle')) await sessionLifecycleUI();
  else if (process.argv.includes('--opening-session')) await openingSessionUI();
  else if (process.argv.includes('--offline-session')) await offlineSessionUI();
  else if (process.argv.includes('--tab-labels')) await tabLabelsUI();
  else if (process.argv.includes('--diff-stream')) await streamingDiffUI();
  else if (process.argv.includes('--multi-session')) await multiSessionUI();
  else if (process.argv.includes('--active-sessions')) await activeSessionsUI();
  else if (process.argv.includes('--threads')) await threadManagementUI();
  else if (process.argv.includes('--cache-quota')) await cacheQuotaUI();
  else if (process.argv.includes('--behavior')) await currentBehaviorUI();
  else if (!process.argv.includes('--legacy-layout')) {
    await navigationUI(
      browser,
      origin,
      artifacts,
      () => attachCalls,
      async (state) => {
        if (state === 'disconnect') {
          await expect
            .poll(() => controlSyncCalls)
            .toBeGreaterThan(takeoverSync);
          for (const ws of controls) ws.close(1012);
          return;
        }
        session.state = state;
        // Ended sessions retire their control stream. Later state changes must
        // arrive through the host subscription, as they do in production.
        for (const ws of sockets)
          if (!controls.has(ws) && !histories.has(ws))
            ws.send(JSON.stringify({ type: 'change', scope: 'sessions' }));
        if (state !== 'closed' && state !== 'failed') return;
        for (const ws of controls)
          ws.send(
            JSON.stringify({
              type: 'event',
              event: {
                seq: ++navigationSeq,
                type: 'sessionClosed',
                data: { state },
                time: Date.now(),
              },
            }),
          );
      },
      {
        takeover: () => {
          takeoverSync = controlSyncCalls;
          for (const ws of controls) ws.close(4009, 'taken over');
        },
        append: (text) => {
          stallHistory = true;
          const seq =
            Math.max(...events.map((event) => event.revision ?? event.seq)) + 1;
          events.push({ seq, type: 'user', data: { text }, time: seq });
        },
        resume: () => {
          stallHistory = false;
        },
      },
    );
    if (!process.argv.includes('--navigation')) await currentBehaviorUI();
  } else await legacyUI();
  if (
    !process.argv.includes('--session-lifecycle') &&
    !process.argv.includes('--opening-session') &&
    !process.argv.includes('--offline-session') &&
    !process.argv.includes('--tab-labels') &&
    !process.argv.includes('--diff-stream') &&
    !process.argv.includes('--multi-session') &&
    !process.argv.includes('--threads') &&
    !process.argv.includes('--active-sessions') &&
    !process.argv.includes('--cache-quota') &&
    !process.argv.includes('--navigation')
  )
    await cacheQuotaUI();
  if (!process.argv.some((arg) => arg.startsWith('--'))) {
    await activeSessionsUI();
    await threadManagementUI();
  }
} finally {
  await browser.close();
  for (const ws of sockets) ws.terminate();
  await new Promise<void>((done) => wss.close(() => done()));
  await new Promise<void>((done) => server.close(() => done()));
}
