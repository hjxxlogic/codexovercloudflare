import { FileLinks } from './mcp-transfer.ts';
import {
  webCommandSchema,
  modelIdSchema,
} from '../../../packages/protocol/src/index.ts';
import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import {
  idSchema,
  AppError,
} from '../../../packages/protocol/src/admission.ts';
import { body, digest, failure, json, type Auth, type Env } from './common.ts';
import { openEndpoint, endpointCall, submitCommand } from './mcp-endpoint.ts';

import { projectCall, projectTools, type ProjectTool } from './mcp-project.ts';
import { previewEvent } from './mcp-history.ts';
import { AccessRequests } from './mcp-access.ts';

const sessionId = z
  .string()
  .max(230)
  .regex(/^[\w-]+~[\w-]+$/);

const grantSchema = z.object({
  id: idSchema,
  name: z.string().trim().min(1).max(100),
  revision: z.string(),
  ask: z.boolean().default(false),
  projects: z.record(idSchema, z.literal(true)),
});
type Grant = z.infer<typeof grantSchema> & {
  generation: string;
  lastCall?: {
    at: number;
    tool: string;
    clientId: string;
    clientName?: string;
  };
};
// Legacy objects described partial session rights and cannot authorize code execution.
function normalizeGrant(g: Grant): Grant {
  return {
    ...g,
    projects: Object.fromEntries(
      Object.entries(g.projects).filter(([, value]) => value === true),
    ),
  };
}
const allowed = (g: Grant, project: string) =>
  Object.hasOwn(g.projects, project) && g.projects[project] === true;
const denied = (): never => {
  throw new AppError('FORBIDDEN', 'Collaborator permission required', 403);
};
export class CollaborationDO extends DurableObject<Env> {
  private links = new FileLinks(this.ctx, this.env);
  async alarm() {
    await this.links.sweep();
  }
  private serial = Promise.resolve();
  async fetch(req: Request) {
    try {
      if (new URL(req.url).pathname === '/mcp')
        return await this.links.serve(req);
      const data = await body(req);
      const task = this.serial.then(() =>
        this.handle(new URL(req.url).pathname, data),
      );
      this.serial = task.then(
        () => {},
        () => {},
      );
      return json(await task);
    } catch (e) {
      return failure(e, 'collaboration');
    }
  }
  private async handle(path: string, d: any) {
    const store = this.ctx.storage,
      auth: Auth = d.auth,
      host = auth.hostId!;
    if (auth.role !== 'web') denied();
    const key = (id: string) => 'grant:' + idSchema.parse(id);
    const grants = async () =>
      Array.from(
        (await store.list<Grant>({ prefix: 'grant:' })).values(),
        normalizeGrant,
      );
    if (path === '/manage') {
      if (!d.input?.operation) return grants();
      const parsed = grantSchema.safeParse(d.input);
      if (!parsed.success) {
        if (parsed.error.issues.some((issue) => issue.path[0] === 'projects'))
          throw new AppError(
            'INVALID_REQUEST',
            '项目授权格式无效。请刷新 CW 页面，重新选择项目并勾选「允许访问此项目」后保存。',
          );
        throw parsed.error;
      }
      const input = parsed.data;
      const old = await store.get<Grant>(key(input.id));
      if ((old?.revision || '') !== input.revision)
        throw new AppError('CONFLICT', 'Reload the current permissions', 409);
      if (d.input.operation === 'remove') {
        if (old)
          await store.delete([
            key(input.id),
            'access:' + old.generation,
            'project-requests:' + old.generation,
          ]);
        return { removed: true };
      }
      if (d.input.operation !== 'save')
        throw new AppError('INVALID_REQUEST', 'Unknown grant operation');
      const grant = {
        ...input,
        ...(old?.lastCall && { lastCall: old.lastCall }),
        generation: old?.generation || crypto.randomUUID(),
        revision: crypto.randomUUID(),
      };
      if (old?.ask) {
        const pending = await AccessRequests.load(store, old.generation);
        await store.put({
          [key(input.id)]: grant,
          [pending.key]: grant.ask
            ? pending.rows.filter(
                (row) => row.projectId && !allowed(grant, row.projectId),
              )
            : [],
        });
      } else await store.put(key(input.id), grant);
      return grant;
    }
    if (path === '/access') {
      if (!d.input?.decision) {
        const result = [];
        for (const g of await grants()) {
          if (!g.ask) continue;
          const access = await AccessRequests.load(store, g.generation);
          for (const row of access.rows)
            if (row.state !== 'denied')
              result.push({ ...row, grantId: g.id, name: g.name });
        }
        return result;
      }
      const g = await store.get<Grant>(key(d.input.grantId));
      if (!g?.ask) return denied();
      const access = await AccessRequests.load(store, g.generation);
      const id = idSchema.parse(d.input.id);
      const decision = z.enum(['approve', 'deny']).parse(d.input.decision);
      if (decision === 'deny') await access.deny(id);
      else {
        const request = access.pending(id);
        const project = idSchema.parse(request.projectId ?? d.input.projectId);
        const grant = normalizeGrant(g);
        grant.projects[project] = true;
        grant.revision = crypto.randomUUID();
        await store.put({
          [key(g.id)]: grant,
          [access.key]: access.rows.filter(
            (row) => row.projectId && row.projectId !== project,
          ),
        });
      }
      return { ok: true };
    }
    if (path === '/grant')
      return (await store.get<Grant>(key(d.id))) || denied();
    const args = d.args || {},
      name = d.name;
    const grant = d.delegation
      ? await store.get<Grant>(key(d.delegation.id))
      : undefined;
    if (
      d.delegation &&
      (!grant || grant.generation !== d.delegation.generation)
    )
      denied();
    // Only authenticated tool calls contribute activity, including failed attempts.
    // Save at most once per minute for repeated calls with the same client/tool.
    if (path === '/tool' && grant && d.clientId) {
      const previous = grant.lastCall;
      const at = Date.now();
      if (
        !previous ||
        previous.clientId !== d.clientId ||
        previous.tool !== name ||
        at - previous.at >= 60000
      ) {
        grant.lastCall = {
          at,
          tool: name,
          clientId: d.clientId,
          clientName: d.delegation.clientName,
        };
        await store.put(key(grant.id), grant);
      }
    }
    const ask = async (project?: string) => {
      if (!grant?.ask) return denied();
      const requests = await AccessRequests.load(store, grant.generation);
      return requests.request(project);
    };
    if (path === '/shared') {
      const project = idSchema.parse(args.projectId);
      return { shared: (await grants()).some((g) => allowed(g, project)) };
    }
    if (path === '/tool' && !grant) return denied();
    const channel = await openEndpoint(this.env, auth);
    const call = (path: string) => endpointCall(channel, path);
    try {
      if (name === 'list_projects') {
        if (!grant) return denied();
        const projects = await call('/hosts/' + host + '/projects');
        const visible = projects.filter((p: any) => allowed(grant, p.id));
        if (!visible.length) {
          if (grant.ask) return ask();
          const rules = Object.values(grant.projects);
          return {
            code: 'PROJECT_AUTHORIZATION_REQUIRED',
            reason: rules.some((rule) => typeof rule === 'object')
              ? 'legacy'
              : rules.length
                ? 'unavailable'
                : 'unassigned',
          };
        }
        const probe = await call('/hosts/' + host + '/probe');
        return {
          instance: probe.operationInstance,
          projects: visible.map((p: any) => ({ id: p.id, name: p.name })),
        };
      }
      if (
        name === 'list_sessions' ||
        name === 'start_session' ||
        Object.hasOwn(projectTools, name)
      ) {
        const project = idSchema.parse(args.projectId);
        if (!grant) return denied();
        if (!allowed(grant, project)) return ask(project);
      }
      if (name === 'list_sessions') {
        const project = idSchema.parse(args.projectId);
        const cursor = z
          .string()
          .max(1024)
          .parse(args.cursor ?? '');
        const page = await call(
          '/sessions?' +
            new URLSearchParams({
              hostId: host,
              projectId: project,
              paged: 'true',
              cursor,
            }),
        );
        const sessions = [];
        for (const s of page.data) {
          if (s.mode !== 'web' || s.external || s.projectId !== project)
            continue;
          sessions.push({ id: s.id, title: s.title, state: s.state });
        }
        return { sessions, nextCursor: page.nextCursor };
      }
      if (typeof name === 'string' && Object.hasOwn(projectTools, name)) {
        if (path !== '/tool' || !grant) return denied();
        if (
          (name === 'read_file' || name === 'write_file') &&
          args.action === 'url'
        )
          return await this.links.issue(channel, auth, grant, d.origin, args);
        return await projectCall(
          channel,
          host,
          grant.generation,
          name as ProjectTool,
          args,
        );
      }
      let sid: string;
      if (name === 'start_session') {
        const project = idSchema.parse(args.projectId);
        const instance = idSchema.parse(args.instance);
        const requestId = await digest(
          JSON.stringify([
            grant!.generation,
            idSchema.parse(args.requestId),
            'create',
          ]),
        );
        const input = { hostId: host, mode: 'web', projectId: project };
        const signature = await digest(
          JSON.stringify([instance, project, args.text ?? '']),
        );
        const receipt = await store.get<{ signature: string; id?: string }>(
          'create:' + requestId,
        );
        if (receipt && receipt.signature !== signature)
          throw new AppError('CONFLICT', 'Request ID reused', 409);
        await store.put('create:' + requestId, receipt ?? { signature });
        sid =
          receipt?.id ??
          (
            await endpointCall(channel, '/sessions', input, requestId, {
              instance,
            })
          ).id;
        await store.put('create:' + requestId, { signature, id: sid });
        await endpointCall(channel, '/sessions', input, requestId, {
          instance,
          ack: true,
        });
        if (!args.text) return { id: sid };
      } else sid = sessionId.parse(args.sessionId);
      if (!sid.startsWith(host + '~')) denied();
      const s = await call('/sessions/' + sid);
      if (s.external || s.mode !== 'web') denied();
      if (grant && !allowed(grant, s.projectId)) return ask(s.projectId);
      if (name === 'read_content' || name === 'read_tool_call') {
        const toolRecord = name === 'read_tool_call';
        const page = await endpointCall(
          channel,
          '/sessions/' + sid + '/history',
          {
            operation: 'content',
            toolRecord,
            seq: args.seq,
            offset: args.offset,
            revision: args.revision,
          },
        );
        if (toolRecord && page.toolRecord !== true)
          throw new AppError(
            'UPGRADE_REQUIRED',
            'Update Agent for full tool records',
            409,
          );
        return page;
      }
      if (name === 'read_updates') {
        const after = z
          .number()
          .int()
          .nonnegative()
          .safe()
          .parse(args.after ?? 0);
        const snapshot = await endpointCall(
          channel,
          '/sessions/' + sid + '/snapshot',
          { historyVersion: 2, after, toolPreviews: !!grant },
        );
        return {
          state: snapshot.session.state,
          waitingForApproval: !!snapshot.approvals.length,
          history: grant
            ? {
                ...snapshot.history,
                events: snapshot.history.events.map(previewEvent),
              }
            : snapshot.history,
          ...(!grant ? { approvals: snapshot.approvals } : {}),
        };
      }
      if (path === '/human' && !grant && name === 'composer') {
        const command = webCommandSchema.parse(args.command);
        if (
          command.action !== 'models' &&
          command.action !== 'interrupt' &&
          command.action !== 'queueRun' &&
          command.action !== 'queueCancel' &&
          command.action !== 'autoApproval'
        )
          return denied();
        return await submitCommand(channel, store, sid, 'human', command);
      }
      const humanApproval = name === 'answer_approval' && !grant;
      if (!humanApproval && !['start_session', 'send_message'].includes(name))
        denied();
      const original = idSchema.parse(args.requestId);
      const instance = (await call('/hosts/' + host + '/probe'))
        .operationInstance;
      if (grant && args.instance !== instance)
        throw new AppError(
          'STALE_AGENT',
          'Refresh project list for this host',
          409,
        );
      const requestId = await digest(
        JSON.stringify([grant?.generation ?? 'human', sid, original]),
      );
      const command = humanApproval
        ? {
            action: 'approval',
            requestId,
            approvalId: z.string().min(1).max(200).parse(args.approvalId),
            runtimeId: idSchema.parse(args.runtimeId),
            approvalVersion: idSchema.parse(args.approvalVersion),
            allow: z.boolean().parse(args.allow),
          }
        : {
            action: s.running || s.promptQueue?.length ? 'enqueue' : 'prompt',
            requestId,
            text: z
              .string()
              .trim()
              .min(1)
              .max(grant ? 32000 : 64000)
              .parse(args.text),
            ...(!grant && args.model
              ? { model: modelIdSchema.parse(args.model) }
              : {}),
          };
      const k = 'command:' + requestId;
      const prior = await store.get<{
        command?: typeof command;
        signature: string;
        result?: unknown;
      }>(k);
      const signature = await digest(
        JSON.stringify([
          name,
          'text' in command ? command.text : undefined,
          command.approvalId,
          command.runtimeId,
          command.approvalVersion,
          command.allow,
          instance,
          ...('model' in command && command.model ? [command.model] : []),
        ]),
      );
      if (prior && prior.signature !== signature)
        throw new AppError('CONFLICT', 'Request ID reused', 409);
      if (!prior) await store.put(k, { command, signature });
      if (!prior || !Object.hasOwn(prior, 'result')) {
        await submitCommand(
          channel,
          store,
          sid,
          grant?.generation ?? 'human',
          prior?.command ?? command,
        );
        await store.put(k, {
          signature,
          result: true,
        });
      }
      return name === 'start_session'
        ? { id: sid }
        : { accepted: true, requestId: original };
    } finally {
      channel.close();
    }
  }
}
