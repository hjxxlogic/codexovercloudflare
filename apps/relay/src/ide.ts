import { AppError } from '../../../packages/protocol/src/admission.ts';
import { requireAccessUser, verifyAccess } from './access.ts';
import { hostStub, registryCall, type Auth, type Env } from './common.ts';

const cookieName = '__Host-coc_ide';
const secureHeaders = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
};

type IdeOrigin = {
  hostname: string;
  label?: string;
  clientId: string;
  clientSecret: string;
};

function ideRoutes(env: Env) {
  return Object.entries(
    JSON.parse(env.IDE_ORIGINS || '{}') as Record<string, IdeOrigin>,
  );
}

function originFor(env: Env, lookup: { hostId: string } | { label: string }) {
  const matches = ideRoutes(env).filter(([id, route]) =>
    'hostId' in lookup
      ? lookup.hostId === id
      : lookup.label === (route.label ?? id),
  );
  const [hostId, route] = matches[0] || [];
  const label = route?.label ?? hostId;
  if (
    !env.IDE_DOMAIN ||
    !env.IDE_ACCESS_AUD ||
    matches.length !== 1 ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(route.hostname) ||
    !route.clientId ||
    !route.clientSecret
  )
    throw new AppError(
      'IDE_DISABLED',
      'VS Code Web is not configured for this Agent',
      409,
    );
  return { ...route, hostId, label };
}

export async function launchIde(
  req: Request,
  env: Env,
  auth: Auth,
  hostId: string,
) {
  const user = requireAccessUser(req);
  const route = originFor(env, { hostId });
  const ticket = await registryCall(env, 'ideIssue', {
    hostId,
    authHash: auth.hash,
    accountId: user.accountId,
  });
  const result = await hostStub(env, hostId).fetch(
    'https://internal/ide-start',
    { headers: { 'x-host': hostId } },
  );
  if (!result.ok) return result;
  const url = new URL(`https://${route.label}.${env.IDE_DOMAIN}/_coc/open`);
  url.searchParams.set('ticket', ticket.credential);
  const folder = new URL(req.url).searchParams.get('folder');
  if (folder?.startsWith('/') && folder.length <= 4096)
    url.searchParams.set('folder', folder);
  return new Response(null, {
    status: 303,
    headers: { ...secureHeaders, Location: url.href },
  });
}

function originHeaders(
  req: Request,
  hostname: string,
  route: ReturnType<typeof originFor>,
) {
  const headers = new Headers(req.headers);
  for (const key of [...headers.keys()]) {
    if (
      /^(cf-|x-forwarded-|forwarded$|authorization$|proxy-authorization$|host$)/i.test(
        key,
      )
    )
      headers.delete(key);
  }
  const cookie = (headers.get('cookie') || '')
    .split(';')
    .map((c) => c.trim())
    .filter(
      (c) => c && !/^(?:__Host-coc_ide|CF_Authorization|coc_[^=]*)=/i.test(c),
    );
  headers.delete('cookie');
  if (cookie.length) headers.set('cookie', cookie.join('; '));
  headers.set('CF-Access-Client-Id', route.clientId);
  headers.set('CF-Access-Client-Secret', route.clientSecret);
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

export async function serveIde(req: Request, env: Env) {
  const u = new URL(req.url);
  const label = u.hostname.slice(0, -(env.IDE_DOMAIN!.length + 1));
  const route = originFor(env, { label });
  const { hostId } = route;
  const access = {
    ...env,
    ACCESS_ENABLED: 'true',
    ACCESS_AUD: env.IDE_ACCESS_AUD,
  };
  await verifyAccess(req, access);
  const user = requireAccessUser(req);
  const origin = req.headers.get('origin');
  if (origin && origin !== u.origin)
    throw new AppError('BAD_ORIGIN', 'Cross-origin IDE request rejected', 403);
  const binding = { hostId, accountId: user.accountId };
  if (u.pathname === '/_coc/open' && req.method === 'GET') {
    const session = await registryCall(env, 'ideRedeem', {
      ...binding,
      credential: u.searchParams.get('ticket'),
    });
    // systemctl queues the start. Wait for the editor itself before opening the workspace.
    const health = new URL('/', 'https://' + route.hostname);
    for (let attempt = 0; ; attempt++) {
      let ready = false;
      try {
        const response = await fetch(health, {
          headers: originHeaders(new Request(u.origin), u.hostname, route),
          redirect: 'manual',
          cache: 'no-store',
          signal: AbortSignal.timeout(2000),
        });
        ready =
          (response.status === 200 || response.status === 202) &&
          !!response.headers.get('content-type')?.includes('text/html');
        await response.body?.cancel();
      } catch {
        /* Tunnel or editor is still starting. */
      }
      if (ready) break;
      if (attempt >= 7)
        throw new AppError(
          'IDE_UNAVAILABLE',
          'Editor did not start. Check its user service and Tunnel, then reopen from CW.',
          503,
        );
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const location = new URL('/', u);
    const folder = u.searchParams.get('folder');
    if (folder) location.searchParams.set('folder', folder);
    return new Response(null, {
      status: 303,
      headers: {
        ...secureHeaders,
        Location: location.href,
        'Set-Cookie': `${cookieName}=${session.credential}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor((session.expires - Date.now()) / 1000)}`,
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
  const dest = new URL(u);
  dest.hostname = route.hostname;
  const headers = originHeaders(req, u.hostname, route);
  const response = await fetch(dest, {
    method: req.method,
    headers,
    body: req.body,
    redirect: 'manual',
    cache: 'no-store',
  });
  if (response.webSocket)
    return guardSocket(
      response.webSocket,
      async () => {
        await verifyAccess(req, access);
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
      u.pathname,
    ) &&
    /^(?:text\/(?:javascript|css)|application\/javascript)(?:;|$)/i.test(
      response.headers.get('Content-Type') || '',
    )
  )
    outgoing.set('Cache-Control', 'private, max-age=604800, immutable');
  outgoing.delete('Set-Cookie');
  for (const cookie of response.headers.getSetCookie()) {
    if (/^(?:CF_Authorization|__Host-coc_ide|coc_[^=]*)=/i.test(cookie.trim()))
      continue;
    // A project's preview can set cookies only on its own IDE hostname.
    outgoing.append('Set-Cookie', cookie.replace(/;\s*Domain=[^;]*/gi, ''));
  }
  const redirect = outgoing.get('Location');
  if (redirect) {
    const to = new URL(redirect, dest);
    if (to.hostname === route.hostname) {
      to.host = u.host;
      outgoing.set('Location', to.href);
    }
  }
  return new Response(response.body, {
    status: response.status,
    headers: outgoing,
  });
}
