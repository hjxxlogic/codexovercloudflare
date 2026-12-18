// Deterministic protocol peer: never executes commands or contacts a model.
import { setTimeout } from 'node:timers';
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const stateFile = '.fake-external.json';
const proxyEnvironment = () =>
  Object.fromEntries(
    [
      'HTTP_PROXY',
      'http_proxy',
      'HTTPS_PROXY',
      'https_proxy',
      'ALL_PROXY',
      'all_proxy',
      'NO_PROXY',
      'no_proxy',
      'COC_PROXY_TEST',
      'CODEX_HOME',
      'SSL_CERT_FILE',
      'CODEX_SUB2_KEY',
    ].map((key) => [key, process.env[key] ?? null]),
  );
function externalState() {
  return existsSync(stateFile)
    ? JSON.parse(readFileSync(stateFile, 'utf8'))
    : {
        items: Array.from({ length: 25 }, (_, i) => ({
          id: 'external-' + i,
          type: 'agentMessage',
          text: 'External message ' + i,
        })),
        queue: [],
        running: true,
      };
}
function externalPage(m) {
  const state = externalState();
  const legacy = m.method === 'thread/turns/list';
  const items = legacy
    ? [
        {
          id: 'external-turn',
          status: state.running ? 'inProgress' : 'completed',
          items: m.params.itemsView === 'summary' ? [] : state.items,
        },
      ]
    : state.items.map((item) => ({ turnId: 'external-turn', item }));
  const asc = m.params.sortDirection === 'asc';
  const cursor = m.params.cursor;
  let index = cursor == null ? (asc ? 0 : items.length - 1) : Number(cursor);
  const entry = items[index];
  const next = index + (asc ? 1 : -1);
  return {
    data: entry ? [entry] : [],
    nextCursor: next >= 0 && next < items.length ? String(next) : null,
    backwardsCursor: entry ? String(index) : null,
  };
}
if (process.argv.includes('--version')) {
  console.log(
    process.argv.includes('--proxy-env')
      ? JSON.stringify(proxyEnvironment())
      : 'codex-cli 0.164.0',
  );
  process.exit(0);
}
const send = (d) => console.log(JSON.stringify(d));
const restoredItems = [
  {
    id: 'old-user',
    type: 'userMessage',
    content: [{ type: 'text', text: 'Previous local task' }],
  },
  {
    id: 'old-reply',
    type: 'agentMessage',
    text: '## Restored reply\n\n**Markdown** works.\n\n| File | Status |\n| --- | --- |\n| app.ts | ready |\n\n```ts\nconst restored = true;\n```\n\n[unsafe](javascript:alert(1))',
  },
  {
    id: 'old-command',
    type: 'commandExecution',
    command: 'echo restored',
    aggregatedOutput: 'restored',
    status: 'completed',
  },
];
const scopeApprovals = new Map();
function scopeApproval(bytes = 0) {
  const request = {
    id: 'scope-' + nextApproval++,
    method: 'item/commandExecution/requestApproval',
    params: {
      command: bytes ? '\\'.repeat(bytes) : 'echo scope',
      cwd: process.cwd(),
    },
  };
  scopeApprovals.set(request.id, request);
  send(request);
  return request;
}
const budgetHeld = [];
let queueTestText = '';
let nextApproval = 100,
  turn = 0,
  approval;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (!m.method) {
    if (scopeApprovals.has(m.id)) {
      scopeApprovals.delete(m.id);
      send({
        method: 'scope/decision',
        params: { requestId: m.id, result: m.result, error: m.error },
      });
      return;
    }
    if (approval) {
      send({
        method: 'item/agentMessage/delta',
        params: {
          delta: m.result?.decision === 'accept' ? 'approved' : 'denied',
        },
      });
      send({
        method: 'turn/completed',
        params: { turn: { id: 'turn-' + turn, status: 'completed' } },
      });
      approval = undefined;
    }
    return;
  }
  if (m.id === undefined) return;
  let result = {};
  if (m.method === 'initialize')
    result = {
      userAgent:
        m.params?.clientInfo?.name === 'delivery-large-result'
          ? '你好'.repeat(50000)
          : 'fake-codex',
    };
  if (m.method === 'initialize' && process.argv.includes('--proxy-env'))
    result.environment = proxyEnvironment();
  if (m.method === 'command/exec') {
    const { command, cwd, sandboxPolicy, timeoutMs, outputBytesCap } = m.params;
    result = {
      exitCode: 0,
      stdout: JSON.stringify({
        command,
        project: cwd === process.cwd(),
        sandboxPolicy,
        timeoutMs,
        outputBytesCap,
      }),
      stderr: '',
    };
  }
  if (m.method === 'thread/start')
    result = {
      thread: {
        id: 'thread-' + process.pid,
        turns: [],
        historyMode: 'paginated',
      },
    };
  if (m.method === 'thread/list')
    result = {
      data: [
        {
          source: 'vscode',
          id: 'local-history',
          name: '本地历史对话',
          preview: 'Previous local task ' + '你好'.repeat(180),
          cwd: process.cwd(),
          updatedAt: 1790000000,
        },
        {
          source: 'cli',
          id: 'external-history',
          name: '外部运行会话',
          preview: 'External Codex writer',
          cwd: process.cwd(),
          updatedAt: 1790000000,
        },
        {
          source: 'cli',
          id: 'foreign-history',
          preview: 'Forbidden project',
          cwd: '/not-allowed',
          updatedAt: 1790000000,
        },
      ],
      nextCursor: m.params.cursor ? null : 'history-page-2',
    };
  if (m.method === 'thread/read')
    result = {
      thread: {
        id: m.params.threadId,
        source: 'vscode',
        cwd:
          m.params.threadId === 'foreign-history'
            ? '/not-allowed'
            : process.cwd(),
        turns: [],
        historyMode:
          m.params.threadId === 'external-legacy' ? 'legacy' : 'paginated',
      },
    };
  if (m.method === 'thread/resume') {
    if (m.params.threadId.startsWith('external-')) {
      send({
        id: m.id,
        error: {
          code: -32600,
          message:
            'thread ' + m.params.threadId + ' already has an active writer',
        },
      });
      return;
    }
    if (!m.params.excludeTurns)
      throw new Error('Resume must exclude full history');
    result = {
      thread: {
        id: m.params.threadId,
        source: 'vscode',
        cwd: process.cwd(),
        turns: [],
        historyMode: 'paginated',
      },
    };
  }
  if (m.method === 'thread/items/list') {
    if (m.params.threadId === 'large-history' && m.params.limit !== 1)
      throw new Error(
        'Large histories must read one bounded item per local RPC',
      );
    const items =
      m.params.threadId === 'large-history'
        ? Array.from({ length: 510 }, (_, i) => ({
            id: 'large-' + i,
            type: 'agentMessage',
            text: i >= 500 ? '你好'.repeat(180000) : 'Archived message ' + i,
          }))
        : restoredItems;
    const offset = Number(m.params.cursor || 0);
    const descending = [...items].reverse();
    const page = descending.slice(offset, offset + m.params.limit);
    result = {
      data: page.map((item) => ({ item, turnId: 'archived-turn' })),
      nextCursor:
        offset + page.length < items.length
          ? String(offset + page.length)
          : null,
    };
  }
  if (
    m.params?.threadId?.startsWith('external-') &&
    ['turn/start', 'turn/interrupt'].includes(m.method)
  )
    throw new Error('External writer must never be controlled');
  if (m.method === 'model/list' && m.params?.cursor === 'scope-budget-stall')
    return;
  if (m.method === 'model/list' && m.params?.cursor === 'scope-budget-one')
    scopeApproval();
  if (m.method === 'model/list' && m.params?.cursor === 'scope-budget-large')
    scopeApproval(40000);
  if (m.method === 'model/list' && m.params?.cursor === 'scope-budget-history')
    for (let n = 0; n < 200; n++)
      send({ method: 'scope/history', params: { n, text: 'x'.repeat(1024) } });
  if (
    m.method === 'model/list' &&
    m.params?.cursor === 'scope-budget-conflict'
  ) {
    const first = scopeApprovals.values().next().value;
    if (first)
      send({
        ...first,
        params: { ...first.params, command: 'Changed unresolved request' },
      });
  }
  if (
    m.method === 'model/list' &&
    m.params?.cursor === 'history-window-overflow'
  ) {
    for (let n = 0; n < 8; n++)
      send({
        method: 'item/agentMessage/delta',
        params: {
          turnId: 'turn-' + turn,
          itemId: 'window-output',
          delta: 'saved-prefix',
        },
      });
    send({
      method: 'item/agentMessage/delta',
      params: {
        turnId: 'turn-' + turn,
        itemId: 'window-output',
        delta: 'x'.repeat(600000),
      },
    });
    return;
  }
  if (m.method === 'model/list' && m.params?.cursor === 'runtime-budget-hold') {
    budgetHeld.push(m);
    return;
  }
  if (m.method === 'turn/interrupt' && budgetHeld.length) {
    for (const held of budgetHeld)
      send({ id: held.id, result: { original: held.params.marker } });
    budgetHeld.length = 0;
  }
  if (m.method === 'model/list') {
    result = {
      data: [
        {
          id: 'test-model-alt',
          model: 'test-model-alt',
          displayName: 'Test alternative',
          isDefault: true,
        },
      ],
      nextCursor: null,
    };
  }
  if (m.method === 'turn/steer') {
    if (m.params.expectedTurnId !== 'turn-' + turn) {
      send({ id: m.id, error: { code: -32000, message: 'Wrong steer turn' } });
      return;
    }
    const text = m.params.input[0].text;
    if (text.includes('steer-unknown')) return;
    if (text.includes('steer-reject')) {
      send({
        id: m.id,
        error: { code: -32000, message: 'Synthetic steer refused' },
      });
      return;
    }
    send({ id: m.id, result: { turnId: 'turn-' + turn } });
    send({ method: 'test/steered', params: { turnId: 'turn-' + turn, text } });
    return;
  }
  if (m.method === 'turn/start') {
    const text = m.params.input[0].text;
    turn++;
    result = { turn: { id: 'turn-' + turn, status: 'inProgress' } };
    if (!text.includes('queue-test-unknown')) send({ id: m.id, result });
    send({
      method: 'turn/started',
      params: { turn: result.turn, model: m.params.model },
    });
    queueTestText = text;
    if (text.includes('child-agent-notifications')) {
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: m.params.threadId,
          turnId: result.turn.id,
          tokenUsage: {
            last: { totalTokens: 112000 },
            total: { totalTokens: 999999 },
            modelContextWindow: 212000,
          },
        },
      });
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'child-thread',
          turnId: 'child-turn',
          tokenUsage: {
            last: { totalTokens: 200000 },
            modelContextWindow: 212000,
          },
        },
      });
      send({
        method: 'turn/started',
        params: {
          threadId: 'child-thread',
          turn: { id: 'child-turn', rootTurnId: result.turn.id },
        },
      });
      send({
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'child-thread',
          turnId: 'child-turn',
          itemId: 'child-reply',
          delta: 'child only',
        },
      });
      send({
        method: 'turn/completed',
        params: {
          threadId: 'child-thread',
          turn: { id: result.turn.id, status: 'completed' },
        },
      });
      send({ method: 'test/childNotificationsProcessed', params: {} });
    }
    if (text.includes('stale-completion')) {
      send({
        method: 'turn/completed',
        params: { turn: { id: 'old-turn', status: 'completed' } },
      });
      send({ method: 'test/staleCompletionProcessed', params: {} });
    }

    if (text === 'MCP shared message')
      send({
        method: 'item/completed',
        params: {
          turnId: 'turn-' + turn,
          item: {
            id: 'mcp-preview',
            type: 'commandExecution',
            command: 'echo retained-command',
            aggregatedOutput: '中🌍'.repeat(3000) + 'end-of-output',
            exitCode: 0,
            status: 'completed',
          },
        },
      });
    if (text === 'shared scrollback fixture') {
      for (let index = 0; index < 40; index++)
        send({
          method: 'item/agentMessage/delta',
          params: {
            turnId: result.turn.id,
            itemId: 'history-' + index,
            delta:
              'Shared history row ' + index + '\n\n' + 'message '.repeat(800),
          },
        });
    }
    if (text.startsWith('scope-approvals:')) {
      const count = Number(text.split(':')[1]);
      for (let n = 0; n < count; n++) {
        const request = scopeApproval();
        if (n === 0) send(request); // Exact replay keeps the same approval version and reservation.
      }
      return;
    }
    if (text.startsWith('mcp-approval:')) {
      const kind = text.slice('mcp-approval:'.length);
      const request = {
        id: nextApproval++,
        method: 'mcpServer/elicitation/request',
        params: {
          threadId: m.params.threadId,
          turnId: result.turn.id,
          serverName: 'simular-box',
          mode: 'form',
          message: 'Approve this tool call?',
          requestedSchema: { type: 'object', properties: {} },
          _meta: {
            codex_approval_kind: kind === 'form' ? 'form' : 'mcp_tool_call',
            tool_name: 'simular_box.shell',
            tool_params: { command: 'pwd' },
            persist: ['session', 'always'],
          },
        },
      };
      scopeApprovals.set(request.id, request);
      send(request);
      if (kind === 'resolved') {
        scopeApprovals.delete(request.id);
        send({
          method: 'serverRequest/resolved',
          params: { threadId: m.params.threadId, requestId: request.id },
        });
      }
      return;
    }
    if (text.includes('approval')) {
      approval = nextApproval++;
      send({
        id: approval,
        method: 'item/commandExecution/requestApproval',
        params: { command: 'echo fake', cwd: process.cwd() },
      });
    } else if (!text.includes('hold')) {
      for (const delta of 'echo: ' + text)
        send({
          method: 'item/agentMessage/delta',
          params: { itemId: 'reply-' + turn, turnId: 'turn-' + turn, delta },
        });
      send({
        method: 'turn/completed',
        params: { turn: { id: 'turn-' + turn, status: 'completed' } },
      });
    }
    return;
  }
  if (
    m.method === 'turn/interrupt' &&
    queueTestText.includes('queue-test-delay')
  ) {
    send({ id: m.id, result: {} });
    const interruptedTurn = 'turn-' + turn;
    setTimeout(
      () =>
        send({
          method: 'turn/completed',
          params: {
            turn: { id: interruptedTurn, status: 'interrupted' },
          },
        }),
      600,
    );
    return;
  }
  if (
    m.method === 'turn/interrupt' &&
    queueTestText.includes('queue-test-reject')
  ) {
    send({
      id: m.id,
      error: { code: -32000, message: 'Synthetic interruption refused' },
    });
    return;
  }
  if (m.method === 'turn/interrupt' && m.params.turnId !== 'turn-' + turn) {
    send({
      id: m.id,
      error: { code: -32000, message: 'Wrong active turn ID' },
    });
    return;
  }
  if (m.method === 'turn/interrupt')
    send({
      method: 'turn/completed',
      params: { turn: { id: 'turn-' + turn, status: 'interrupted' } },
    });
  if (m.params?.threadId?.startsWith('external-')) {
    if (m.method === 'thread/items/list' || m.method === 'thread/turns/list')
      result = externalPage(m);
    if (m.method === 'thread/queue/add') {
      const state = externalState();
      let queued = state.queue.find(
        (q) => q.clientUserMessageId === m.params.clientUserMessageId,
      );
      if (!queued) {
        queued = { id: 'queue-' + state.queue.length, ...m.params };
        state.queue.push(queued);
        writeFileSync(stateFile, JSON.stringify(state));
      }
      state.queueAdds = (state.queueAdds || 0) + 1;
      writeFileSync(stateFile, JSON.stringify(state));
      result = { queuedSubmission: queued };
      if (
        ['lost queue reply', 'lost consumed queue reply'].includes(
          m.params.input[0].text,
        )
      )
        return;
    }
    if (m.method === 'thread/queue/list') {
      const state = externalState();
      const entries = state.queue.filter(
        (q) =>
          state.revealUnknownQueue ||
          q.input?.[0]?.text !== 'lost consumed queue reply',
      );
      const start = Number(m.params.cursor || 0);
      const size = state.queuePageSize || entries.length || 1;
      result = {
        data: entries.slice(start, start + size),
        nextCursor: state.queueCursorCycle
          ? String(start)
          : start + size < entries.length
            ? String(start + size)
            : null,
      };
    }
    if (m.method === 'turn/start' || m.method === 'turn/interrupt')
      throw new Error('External writer must never be controlled');
  }
  send({ id: m.id, result });
  if (
    m.method === 'initialize' &&
    m.params?.clientInfo?.name === 'delivery-output-flood'
  )
    for (let i = 0; i < 160; i++)
      send({
        method: 'test/output',
        params: { index: i, text: 'x'.repeat(64 * 1024) },
      });
});
