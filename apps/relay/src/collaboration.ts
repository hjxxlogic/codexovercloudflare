import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import {
  idSchema,
  AppError,
} from '../../../packages/protocol/src/admission.ts';
import { body, digest, failure, json, type Auth, type Env } from './common.ts';
import { openEndpoint, endpointCall, submitCommand } from './mcp-endpoint.ts';

const sessionId = z
  .string()
  .max(230)
  .regex(/^[\w-]+~[\w-]+$/);
const level = z.enum(['none', 'read', 'write']);
const grantSchema = z.object({
  id: idSchema,
  name: z.string().trim().min(1).max(100),
  revision: z.string(),
  projects: z.record(
    idSchema,
    z.object({
      default: level,
      create: z.boolean(),
      sessions: z.record(sessionId, level),
    }),
  ),
});
type Grant = z.infer<typeof grantSchema> & { generation: string };
const denied = (): never => {
  throw new AppError('FORBIDDEN', 'Collaborator permission required', 403);
};
export class CollaborationDO extends DurableObject<Env> {
  private serial = Promise.resolve();
  async fetch(req: Request) {
    try {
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
      Array.from((await store.list<Grant>({ prefix: 'grant:' })).values());
    if (path === '/manage') {
      if (!d.input?.operation) return grants();
      const input = grantSchema.parse(d.input);
      const old = await store.get<Grant>(key(input.id));
      if ((old?.revision || '') !== input.revision)
        throw new AppError('CONFLICT', 'Reload the current permissions', 409);
      if (d.input.operation === 'remove') {
        await store.delete(key(input.id));
        return { removed: true };
      }
      if (d.input.operation !== 'save')
        throw new AppError('INVALID_REQUEST', 'Unknown grant operation');
      const grant = {
        ...input,
        generation: old?.generation || crypto.randomUUID(),
        revision: crypto.randomUUID(),
      };
      await store.put(key(input.id), grant);
      return grant;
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
    const access = async (g: Grant, project: string, session: string) => {
      const rule = g.projects[project];
      if (!Object.hasOwn(g.projects, project) || !rule) return 'none';
      return (
        rule.sessions[session] ??
        ((await store.get('creator:' + session)) === g.generation
          ? 'write'
          : rule.default)
      );
    };
    if (path === '/shared') {
      const sid = sessionId.parse(args.sessionId),
        project = idSchema.parse(args.projectId);
      for (const g of await grants())
        if ((await access(g, project, sid)) === 'write')
          return { shared: true };
      return { shared: false };
    }
    const channel = await openEndpoint(this.env, auth);
    const call = (path: string) => endpointCall(channel, path);
    try {
      if (name === 'list_projects') {
        const projects = await call('/hosts/' + host + '/projects');
        const probe = await call('/hosts/' + host + '/probe');
        return {
          instance: probe.operationInstance,
          projects: projects
            .filter((p: any) => grant && Object.hasOwn(grant.projects, p.id))
            .map((p: any) => ({ id: p.id, name: p.name })),
        };
      }
      if (name === 'list_sessions') {
        const project = idSchema.parse(args.projectId);
        if (!grant || !Object.hasOwn(grant.projects, project)) denied();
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
          const permission = await access(grant!, project, s.id);
          if (permission !== 'none')
            sessions.push({
              id: s.id,
              title: s.title,
              state: s.state,
              access: permission,
            });
        }
        return { sessions, nextCursor: page.nextCursor };
      }
      let sid: string;
      if (name === 'start_session') {
        const project = idSchema.parse(args.projectId);
        if (
          !grant ||
          !Object.hasOwn(grant.projects, project) ||
          !grant.projects[project]?.create
        )
          denied();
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
        await store.put({
          ['creator:' + sid]: grant!.generation,
          ['create:' + requestId]: { signature, id: sid },
        });
        await endpointCall(channel, '/sessions', input, requestId, {
          instance,
          ack: true,
        });
        if (!args.text) return { id: sid };
      } else sid = sessionId.parse(args.sessionId);
      if (!sid.startsWith(host + '~')) denied();
      const s = await call('/sessions/' + sid);
      if (s.external || s.mode !== 'web') denied();
      const permission = grant
        ? await access(grant, s.projectId, sid)
        : 'write';
      if (permission === 'none') denied();
      if (name === 'read_content') {
        return await endpointCall(channel, '/sessions/' + sid + '/history', {
          operation: 'content',
          seq: args.seq,
          offset: args.offset,
          revision: args.revision,
        });
      }
      if (name === 'read_updates') {
        const after = z
          .number()
          .int()
          .nonnegative()
          .safe()
          .parse(args.after ?? 0);
        const snapshot = await call(
          '/sessions/' + sid + '/snapshot?historyVersion=2&after=' + after,
        );
        return {
          state: snapshot.session.state,
          waitingForApproval: !!snapshot.approvals.length,
          history: snapshot.history,
          ...(!grant ? { approvals: snapshot.approvals } : {}),
        };
      }
      if (permission !== 'write') denied();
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
            action: s.running ? 'enqueue' : 'prompt',
            requestId,
            text: z.string().trim().min(1).max(32000).parse(args.text),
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
          command.text,
          command.approvalId,
          command.runtimeId,
          command.approvalVersion,
          command.allow,
          instance,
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
