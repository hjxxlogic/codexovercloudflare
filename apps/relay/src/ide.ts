import { AppError } from '../../../packages/protocol/src/admission.ts';
import { requireAccessUser, verifyAccess } from './access.ts';
import { ideStub, registryCall, type Auth, type Env } from './common.ts';

const cookieName = '__Secure-coc_ide';
const reservedCookie =
  /^(?:CF_[^=]*|__cf[^=]*|(?:__Host-|__Secure-)?coc_[^=]*)=/i;
const secureHeaders = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
};

export async function launchIde(
  req: Request,
  env: Env,
  auth: Auth,
  hostId: string,
) {
  const user = requireAccessUser(req);

  const ticket = await registryCall(env, 'ideIssue', {
    hostId,
    authHash: auth.hash,
    accountId: user.accountId,
  });
  const result = await ideStub(env, hostId).fetch('https://internal/start', {
    headers: { 'x-coc-ide-operation': 'start', 'x-coc-ide-host': hostId },
  });
  if (!result.ok) return result;
  const url = new URL(`/ide/${hostId}/_coc/open`, req.url);
  url.searchParams.set('ticket', ticket.credential);
  const folder = new URL(req.url).searchParams.get('folder');
  if (folder?.startsWith('/') && folder.length <= 4096)
    url.searchParams.set('folder', folder);
  return new Response(null, {
    status: 303,
    headers: { ...secureHeaders, Location: url.href },
  });
}

function originHeaders(req: Request, hostname: string, hostId: string) {
  const headers = new Headers(req.headers);
  for (const key of [...headers.keys()]) {
    if (
      /^(cf-|x-coc-|x-forwarded-|forwarded$|authorization$|proxy-authorization$|host$)/i.test(
        key,
      )
    )
      headers.delete(key);
  }
  const cookie = (headers.get('cookie') || '')
    .split(';')
    .map((c) => c.trim())
    .filter((c) => c && !reservedCookie.test(c));
  headers.delete('cookie');
  if (cookie.length) headers.set('cookie', cookie.join('; '));
  headers.set('x-coc-ide-operation', 'proxy');
  headers.set('x-coc-ide-host', hostId);
  headers.set('X-Original-Host', hostname);
  headers.set('X-Forwarded-Host', hostname);
  headers.set('X-Forwarded-Proto', 'https');
  return headers;
}

export function bridgeIdeSockets(
  client: WebSocket,
  upstream: WebSocket,
  check: () => Promise<void>,
) {
  let timer: ReturnType<typeof setTimeout>;
  let ended = false;
  function close() {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    for (const ws of [upstream, client]) {
      try {
        ws.close(1000, 'IDE connection closed');
      } catch {
        /* Closed peer. */
      }
    }
  }
  function schedule() {
    timer = setTimeout(async () => {
      timer = setTimeout(close, 5000);
      try {
        await check();
        clearTimeout(timer);
        if (!ended) schedule();
      } catch {
        close();
      }
    }, 30000);
  }
  for (const [source, target] of [
    [client, upstream],
    [upstream, client],
  ]) {
    source.binaryType = 'arraybuffer';
    source.addEventListener('message', (e) => {
      try {
        target.send(e.data);
      } catch {
        close();
      }
    });
    source.addEventListener('close', close);
    source.addEventListener('error', close);
    source.accept();
  }
  schedule();
}

function guardSocket(
  upstream: WebSocket,
  check: () => Promise<void>,
  headers: Headers,
) {
  const pair = new WebSocketPair();
  bridgeIdeSockets(pair[1], upstream, check);
  const selected = headers.get('Sec-WebSocket-Protocol');
  return new Response(null, {
    status: 101,
    webSocket: pair[0],
    headers: selected ? { 'Sec-WebSocket-Protocol': selected } : {},
  });
}

// A DO subrequest may still be waiting on the editor after its caller drops the body.
// Carry cancellation across that boundary even when the editor has no bytes to send.
export async function fetchIdeRelay(
  stub: DurableObjectStub,
  url: URL,
  init: RequestInit,
) {
  const id = crypto.randomUUID();
  const headers = new Headers(init.headers);
  headers.set('x-coc-ide-request', id);
  const cancel = () =>
    stub
      .fetch('https://internal/cancel', {
        headers: {
          'x-coc-ide-operation': 'cancel',
          'x-coc-ide-request': id,
        },
      })
      .then(
        () => {},
        () => {},
      );
  const abort = () => {
    void cancel();
  };
  init.signal?.addEventListener('abort', abort, { once: true });
  const detach = () => init.signal?.removeEventListener('abort', abort);
  try {
    const response = await stub.fetch(url, { ...init, headers });
    if (!response.body || response.webSocket) {
      detach();
      return response;
    }
    const reader = response.body.getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            detach();
            controller.close();
          } else controller.enqueue(value);
        } catch (error) {
          detach();
          controller.error(error);
        }
      },
      async cancel() {
        detach();
        await Promise.all([cancel(), reader.cancel()]);
      },
    });
    return new Response(stream, {
      status: response.status,
      headers: response.headers,
      encodeBody: 'manual',
    });
  } catch (error) {
    detach();
    throw error;
  }
}

export async function serveIde(req: Request, env: Env, hostId: string) {
  const u = new URL(req.url);
  const prefix = `/ide/${hostId}/`;
  const upstream = (url: URL, init: RequestInit) =>
    fetchIdeRelay(ideStub(env, hostId), url, init);
  const user = requireAccessUser(req);
  const origin = req.headers.get('origin');
  if (origin && origin !== u.origin)
    throw new AppError('BAD_ORIGIN', 'Cross-origin IDE request rejected', 403);
  const binding = { hostId, accountId: user.accountId };
  if (u.pathname === prefix + '_coc/open' && req.method === 'GET') {
    const session = await registryCall(env, 'ideRedeem', {
      ...binding,
      credential: u.searchParams.get('ticket'),
    });
    // systemctl queues the start. Wait for the editor itself before opening the workspace.
    const health = new URL(prefix, u);
    for (let attempt = 0; ; attempt++) {
      let ready = false;
      try {
        const response = await upstream(health, {
          headers: originHeaders(new Request(u.origin), u.host, hostId),
          redirect: 'manual',
          cache: 'no-store',
          signal: AbortSignal.timeout(2000),
        });
        ready =
          (response.status === 200 || response.status === 202) &&
          !!response.headers.get('content-type')?.includes('text/html');
        await response.body?.cancel();
      } catch {
        /* The editor or its connection is still starting. */
      }
      if (ready) break;
      if (attempt >= 7)
        throw new AppError(
          'IDE_UNAVAILABLE',
          'Editor did not start. Check the Agent and editor user service, then reopen from CW.',
          503,
        );
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const location = new URL(prefix, u);
    const folder = u.searchParams.get('folder');
    if (folder) location.searchParams.set('folder', folder);
    return new Response(null, {
      status: 303,
      headers: {
        ...secureHeaders,
        Location: location.href,
        'Set-Cookie': `${cookieName}=${session.credential}; Path=${prefix}; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor((session.expires - Date.now()) / 1000)}`,
      },
    });
  }
  const credential = (req.headers.get('cookie') || '')
    .split(';')
    .map((v) => v.trim())
    .find((v) => v.startsWith(cookieName + '='))
    ?.slice(cookieName.length + 1);
  if (!credential) throw new AppError('FORBIDDEN', 'Open VS Code from CW', 403);
  const check = async () => {
    await registryCall(env, 'ideSession', { ...binding, credential });
  };
  await check();
  const headers = originHeaders(req, u.host, hostId);
  const response = await upstream(u, {
    method: req.method,
    headers,
    body: req.body,
    signal: req.signal,
    redirect: 'manual',
    cache: 'no-store',
  });
  if (response.webSocket)
    return guardSocket(
      response.webSocket,
      async () => {
        await verifyAccess(req, env);
        await check();
      },
      response.headers,
    );
  const outgoing = new Headers(response.headers);
  for (const [key, value] of Object.entries(secureHeaders))
    outgoing.set(key, value);
  // Only these versioned files ship with the editor and are identical across sessions.
  // A project preview, remote file or extension can contain user data.
  if (
    req.method === 'GET' &&
    response.status === 200 &&
    !u.search &&
    !response.headers.has('Set-Cookie') &&
    /^\/stable-[0-9a-f]{40}\/static\/out\/(?:nls\.messages\.js|vs\/code\/browser\/workbench\/workbench\.(?:js|css))$/.test(
      u.pathname.slice(prefix.length - 1),
    ) &&
    /^(?:text\/(?:javascript|css)|application\/javascript)(?:;|$)/i.test(
      response.headers.get('Content-Type') || '',
    )
  )
    outgoing.set('Cache-Control', 'private, max-age=604800, immutable');
  outgoing.delete('Set-Cookie');
  for (const cookie of response.headers.getSetCookie()) {
    if (reservedCookie.test(cookie.trim())) continue;
    const scoped = cookie.replace(/;\s*(?:Domain|Path)=[^;]*/gi, '');
    outgoing.append('Set-Cookie', scoped + '; Path=' + prefix);
  }
  outgoing.set('Service-Worker-Allowed', prefix);
  return new Response(response.body, {
    status: response.status,
    headers: outgoing,
    encodeBody: 'manual',
  });
}
