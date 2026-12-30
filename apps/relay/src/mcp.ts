import { z } from 'zod';
import { mutation, projectTools } from './mcp-project.ts';
import {
  AppError,
  idSchema,
  errorData,
} from '../../../packages/protocol/src/admission.ts';
import { body, json, registryCall, type Auth, type Env } from './common.ts';
import { version } from '../../../package.json';

const subject = (auth: Auth) => auth.accountId || auth.hash;

type Delegation = {
  id: string;
  generation: string;
  parent: string;
  host: string;
};
export async function collaboration(
  env: Env,
  auth: Auth,
  path: string,
  input: Record<string, unknown>,
) {
  if (auth.role !== 'web' || !auth.hostId)
    throw new AppError('FORBIDDEN', 'Web login required', 403);
  const ns = env.COLLABORATION!;
  const stub = ns.get(
    ns.idFromName(JSON.stringify([auth.hostId, subject(auth)])),
  );
  const response = await stub.fetch('https://internal' + path, {
    method: 'POST',
    body: JSON.stringify({ ...input, auth }),
  });
  const data: any = await response.json();
  if (!response.ok)
    throw new AppError(data.error.code, data.error.message, response.status);
  return data;
}
const string = z.string().min(1);
const sessionId = z
  .string()
  .max(230)
  .regex(/^[\w-]+~[\w-]+$/)
  .describe('Full session id from list_sessions, including the host prefix');
const contentSchema = z
  .object({
    sessionId,
    seq: z.number().int(),
    offset: z.number().int().nonnegative().default(0),
    revision: z.number().int().nonnegative().optional(),
  })
  .strict();
const tools = {
  ...projectTools,
  list_projects: {
    description:
      'List authorized projects and the host operation instance. On authorization errors, show the user the CW link before retrying.',
    schema: z.object({}).strict(),
  },
  list_sessions: {
    description:
      'List Codex sessions using a projectId from list_projects. Follow nextCursor for more.',
    schema: z
      .object({ projectId: idSchema, cursor: z.string().max(1024).optional() })
      .strict(),
  },
  read_updates: {
    description:
      'Read history after a revision and check for pending human approvals. Tool previews are limited to 100 characters. Use read_tool_call with seq and revision for details.',
    schema: z
      .object({
        sessionId,
        after: z.number().int().nonnegative().optional(),
      })
      .strict(),
  },
  read_content: {
    description:
      'Read a retained history event in chunks. Continue with nextOffset.',
    schema: contentSchema,
  },
  read_tool_call: {
    description:
      'Read the full retained tool item (JSON) or output/progress event (text) using sessionId, seq and revision from read_updates. Concatenate text chunks using nextOffset and the same revision while more is true.',
    schema: contentSchema,
  },
  send_message: {
    description:
      'Send a message to a shared Codex session. An active turn accepts queued input.',
    schema: z
      .object({ sessionId, text: string.max(32000), ...mutation })
      .strict(),
  },
  start_session: {
    description:
      'Create a Codex session and optionally send its first message.',
    schema: z
      .object({
        projectId: idSchema,
        text: string.max(32000).optional(),
        ...mutation,
      })
      .strict(),
  },
};
export const isMcpPublic = (p: string) =>
  [
    '/mcp',
    '/mcp/token',
    '/mcp/register',
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-authorization-server',
  ].includes(p);
export async function mcpRoute(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  authenticate: (req: Request, env: Env, host: string) => Promise<Auth>,
) {
  const { OAuthAuthorizationServer, AuthorizationError } =
    await import('@cloudflare/workers-oauth-provider');
  const url = new URL(req.url),
    origin = url.origin,
    resource = origin + '/mcp';
  if (url.pathname === '/mcp' && url.searchParams.has('transfer')) {
    const id = url.searchParams.get('transfer')!;
    if (!/^[a-f0-9]{64}$/.test(id)) return new Response(null, { status: 404 });
    const ns = env.COLLABORATION!;
    let target: DurableObjectId;
    try {
      target = ns.idFromString(id);
    } catch {
      return new Response(null, { status: 404 });
    }
    return ns.get(target).fetch(req);
  }
  const server = new OAuthAuthorizationServer<Env>({
    issuer: origin,
    resources: [resource],
    defaultResource: resource,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/mcp/token',
    clientRegistrationEndpoint: '/mcp/register',
    scopesSupported: ['collaborate'],
    clientIdMetadataDocumentEnabled: false,
  });
  const oauth = server.getOAuthApi(env);
  if (url.pathname === '/authorize') {
    try {
      if (req.method === 'GET') {
        const request = await oauth.parseAuthRequest(req);
        if (request.codeChallengeMethod !== 'S256' || !request.codeChallenge)
          throw new AppError('INVALID_REQUEST', 'S256 PKCE required');
        const details = await oauth.describeConsent(request);
        const consent = await oauth.beginConsent(request);
        await env.OAUTH_KV!.put(
          'coc-consent:' + consent.handle,
          JSON.stringify({
            client: details.clientName,
            redirectUri: request.redirectUri,
          }),
          { expirationTtl: 600 },
        );
        consent.headers.set(
          'Location',
          origin + '/?mcp_request=' + encodeURIComponent(consent.handle),
        );
        return new Response(null, { status: 302, headers: consent.headers });
      }
      if (req.method !== 'POST') return new Response(null, { status: 405 });
      if (
        req.headers.get('X-CoC-Consent') !== '1' ||
        req.headers.get('origin') !== origin
      )
        throw new AppError('BAD_ORIGIN', 'Origin mismatch', 403);
      const form = await req.formData(),
        handle = String(form.get('request'));
      if (form.get('decision') === 'deny') {
        const denied = await oauth.denyConsent(req, handle);
        return Response.json(
          { redirectTo: denied.headers.get('Location') },
          { headers: denied.headers },
        );
      }
      if (form.get('decision') !== 'approve')
        throw new AppError('INVALID_REQUEST', 'Unknown consent decision');
      const host = idSchema.parse(form.get('host')),
        auth = await authenticate(req, env, host);
      const approved = await oauth.approveConsent(req, handle);
      const clientName = (
        (await oauth.describeConsent(approved.request)).clientName || 'MCP'
      ).slice(0, 100);
      const grant =
        form.get('mode') === 'ask'
          ? await collaboration(env, auth, '/manage', {
              input: {
                operation: 'save',
                id: crypto.randomUUID(),
                revision: '',
                ask: true,
                projects: {},
                name: clientName,
              },
            })
          : await collaboration(env, auth, '/grant', {
              id: idSchema.parse(form.get('id')),
            });
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: subject(auth),
        scope: approved.request.scope,
        metadata: { name: grant.name },
        props: {
          id: grant.id,
          generation: grant.generation,
          clientName,
          parent: auth.hash,
          host,
        },
      });
      return Response.json({ redirectTo }, { headers: approved.headers });
    } catch (e) {
      if (e instanceof AuthorizationError)
        return e.redirectTo
          ? Response.redirect(e.redirectTo, 302)
          : json({ error: e.description }, 400);
      throw e;
    }
  }
  if (url.pathname.startsWith('/.well-known/oauth-protected-resource'))
    return json({
      resource,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
      scopes_supported: ['collaborate'],
    });
  if (url.pathname !== '/mcp') return server.fetch(req, env, ctx);
  const token = req.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];
  const valid =
    token && (await server.validateToken<Delegation>(resource, token, env));
  if (!valid)
    return json({ error: 'invalid_token' }, 401, {
      'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    });
  if (req.method !== 'POST')
    return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const rpc = await body(req);
  if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string')
    return json(
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      },
      400,
    );
  if (rpc.id === undefined) return new Response(null, { status: 202 });
  const reply = (result: unknown) =>
    json({ jsonrpc: '2.0', id: rpc.id, result });
  if (rpc.method === 'initialize')
    return reply({
      protocolVersion: ['2025-11-25', '2025-06-18', '2025-03-26'].includes(
        rpc.params?.protocolVersion,
      )
        ? rpc.params.protocolVersion
        : '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'CoC', version },
    });
  if (rpc.method === 'ping') return reply({});
  if (rpc.method === 'tools/list')
    return reply({
      tools: Object.entries(tools).map(([name, { description, schema }]) => ({
        name,
        description,
        inputSchema: z.toJSONSchema(schema, { io: 'input' }),
      })),
    });
  if (rpc.method !== 'tools/call')
    return json({
      jsonrpc: '2.0',
      id: rpc.id,
      error: { code: -32601, message: 'Method not found' },
    });
  const toolError = (error: {
    code: string;
    message: string;
    confirmationUrl?: string;
    reason?: string;
  }) =>
    reply({
      isError: true,
      structuredContent: { ...error, error_code: error.code },
      content: [{ type: 'text', text: JSON.stringify(error) }],
    });
  try {
    const name = rpc.params?.name;
    if (typeof name !== 'string' || !Object.hasOwn(tools, name))
      throw new AppError('INVALID_REQUEST', 'Unknown tool');
    const parsed = tools[name as keyof typeof tools].schema.safeParse(
      rpc.params.arguments ?? {},
    );
    if (!parsed.success) {
      const fields = [
        ...new Set(
          parsed.error.issues.map((issue) => issue.path[0] || 'arguments'),
        ),
      ];
      return toolError({
        code: 'INVALID_REQUEST',
        message:
          'Check ' +
          name +
          ' fields (' +
          fields.join(', ') +
          '). Use projectId from list_projects and the full sessionId from list_sessions. Omit unused optional fields.',
      });
    }
    const args = parsed.data;
    const delegation = valid.props,
      auth: Auth = await registryCall(env, 'authHash', {
        hash: delegation.parent,
      });
    if (auth.hostId !== delegation.host)
      throw new AppError('FORBIDDEN', 'Host permission revoked', 403);
    if (valid.userId !== subject(auth))
      throw new AppError(
        'FORBIDDEN',
        'OAuth account changed. Reconnect in CW.',
        403,
      );
    const data = await collaboration(env, auth, '/tool', {
      delegation,
      clientId: valid.clientId,
      origin,
      name,
      args,
    });
    if (
      data.code === 'PROJECT_AUTHORIZATION_REQUIRED' ||
      data.code === 'ACCESS_CONFIRMATION_REQUIRED'
    ) {
      const confirmation = new URL('/', origin);
      confirmation.searchParams.set('mcp_access', delegation.host);
      const manage = data.code === 'PROJECT_AUTHORIZATION_REQUIRED';
      if (manage) confirmation.searchParams.set('collaborator', delegation.id);
      else confirmation.searchParams.set('request', data.accessRequestId);
      return toolError({
        ...data,
        confirmationUrl: confirmation.href,
        message: manage
          ? (data.reason === 'legacy'
              ? 'Legacy session permissions require explicit project authorization. '
              : 'No authorized project matches this host. ') +
            'Open the CW link, select a project for this collaborator, enable access and save. Retry list_projects using this connection.'
          : 'Ask the user to review this request in CW, then retry the original tool call with the same arguments.',
      });
    }
    return reply({ content: [{ type: 'text', text: JSON.stringify(data) }] });
  } catch (e) {
    return toolError(errorData(e));
  }
}
