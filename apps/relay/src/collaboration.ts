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

import { AccessRequests, type AccessScope } from './mcp-access.ts';

const sessionId = z
  .string()
  .max(230)
  .regex(/^[\w-]+~[\w-]+$/);
const level = z.enum(['none', 'read', 'write']);
const grantSchema = z.object({
  id: idSchema,
  name: z.string().trim().min(1).max(100),
  revision: z.string(),
  ask: z.boolean().default(false),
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
        if (old)
          await store.delete([key(input.id), 'access:' + old.generation]);
        return { removed: true };
      }
      if (d.input.operation !== 'save')
        throw new AppError('INVALID_REQUEST', 'Unknown grant operation');
      const grant = {
        ...input,
        generation: old?.generation || crypto.randomUUID(),
        revision: crypto.randomUUID(),
      };
      if (old?.ask && !grant.ask)
        await store.delete('access:' + old.generation);
      await store.put(key(input.id), grant);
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
      if (!g?.ask) denied();
      const access = await AccessRequests.load(store, g!.generation);
      await access.decide(
        idSchema.parse(d.input.id),
        z
          .enum(['temporary', 'permanent', 'deny', 'revoke'])
          .parse(d.input.decision),
      );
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
    const decisions = grant?.ask
      ? await AccessRequests.load(store, grant.generation)
      : undefined;
    const ask = (scope: AccessScope) =>
      decisions ? decisions.request(scope) : denied();
    const access = async (
      g: Grant,
      project: string,
      session: string,
      permissions?: AccessRequests,
    ) => {
      const rule = Object.hasOwn(g.projects, project)
        ? g.projects[project]
        : undefined;
      const created = (await store.get('creator:' + session)) === g.generation;
      const preauthorized =
        rule?.sessions[session] ??
        (created && rule ? 'write' : (rule?.default ?? 'none'));
      const scope = { projectId: project, sessionId: session };
      if (
        preauthorized === 'write' ||
        permissions?.allows({ ...scope, action: 'write' }) ||
        (permissions?.allows({ action: 'create', projectId: project }) &&
          (await store.get('access-creator:' + session)) === g.generation)
      )
        return 'write';
      if (
        preauthorized === 'read' ||
        permissions?.allows({ ...scope, action: 'read' })
      )
        return 'read';
      return 'none';
    };
    if (path === '/shared') {
      const sid = sessionId.parse(args.sessionId),
        project = idSchema.parse(args.projectId);
      for (const g of await grants()) {
        const permissions = g.ask
          ? await AccessRequests.load(store, g.generation)
          : undefined;
        if ((await access(g, project, sid, permissions)) === 'write')
          return { shared: true };
      }
      return { shared: false };
    }
    const channel = await openEndpoint(this.env, auth);
    const call = (path: string) => endpointCall(channel, path);
    try {
      if (name === 'list_projects') {
        const catalog = { action: 'projects' } as const;
        const all = decisions?.allows(catalog);
        if (decisions && !all && !Object.keys(grant!.projects).length)
          return ask(catalog);
        const projects = await call('/hosts/' + host + '/projects');
        const probe = await call('/hosts/' + host + '/probe');
        return {
          instance: probe.operationInstance,
          projects: projects
            .filter(
              (p: any) => all || (grant && Object.hasOwn(grant.projects, p.id)),
            )
            .map((p: any) => ({ id: p.id, name: p.name })),
        };
      }
      if (name === 'list_sessions') {
        const project = idSchema.parse(args.projectId);
        const scope = { action: 'sessions', projectId: project } as const;
        const listAll = decisions?.allows(scope);
        if (!listAll && (!grant || !Object.hasOwn(grant.projects, project)))
          return ask(scope);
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
          const permission = await access(grant!, project, s.id, decisions);
          if (listAll || permission !== 'none')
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
        const scope = { action: 'create', projectId: project } as const;
        const preauthorized =
          grant &&
          Object.hasOwn(grant.projects, project) &&
          grant.projects[project]?.create;
        if (!preauthorized && !decisions?.allows(scope)) return ask(scope);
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
          [(preauthorized ? 'creator:' : 'access-creator:') + sid]:
            grant!.generation,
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
        ? await access(grant, s.projectId, sid, decisions)
        : 'write';
      const scope = { projectId: s.projectId, sessionId: sid };
      if (
        permission === 'none' &&
        ['read_content', 'read_updates'].includes(name)
      )
        return ask({ ...scope, action: 'read' });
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
      if (permission !== 'write') return ask({ ...scope, action: 'write' });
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
