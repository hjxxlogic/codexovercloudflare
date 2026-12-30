import { Buffer } from 'node:buffer';
import { AppError } from '../../../packages/protocol/src/admission.ts';
import {
  digest,
  json,
  registryCall,
  token,
  type Auth,
  type Env,
} from './common.ts';
import { endpointCall, openEndpoint } from './mcp-endpoint.ts';

const limit = 1024 ** 3;
const partLimit = 4 * 1024 ** 2;
type Channel = Awaited<ReturnType<typeof openEndpoint>>;
type Grant = {
  id: string;
  generation: string;
  revision: string;
  projects: Record<string, boolean>;
};
type Target = { projectId: string; path: string };
type Write = Target & {
  requestId: string;
  instance: string;
  overwrite: boolean;
};
type Link = {
  origin: string;
  expires: number;
  parent: string;
  host: string;
  subject: string;
  grant: string;
  revision: string;
  generation: string;
  target: Target;
  read?: { size: number; version: string; ranges?: [number, number][] };
  write?: {
    id: string;
    instance: string;
    overwrite: boolean;
    agentInstance: string;
  };
};
const gone = () =>
  new AppError('LINK_EXPIRED', 'Invalid or expired file link', 410);
const conflict = () =>
  new AppError(
    'UPLOAD_CONFLICT',
    'Check the upload offset and original file',
    409,
  );
const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

export class FileLinks {
  private busy = new Set<string>();
  constructor(
    private ctx: DurableObjectState,
    private env: Env,
  ) {}
  async sweep() {
    const rows = await this.ctx.storage.list<Link>({ prefix: 'file:' });
    const expired: string[] = [];
    let next = Infinity;
    for (const [key, row] of rows) {
      if (row.expires <= Date.now()) expired.push(key);
      else next = Math.min(next, row.expires);
    }
    if (expired.length) await this.ctx.storage.delete(expired);
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next);
    return rows.size - expired.length;
  }
  async issue(
    channel: Channel,
    auth: Auth,
    grant: Grant,
    origin: string,
    args: Target | Write,
  ) {
    const { projectId, path } = args;
    if (
      path.includes('\\') ||
      path.includes('\0') ||
      /^[a-z]:/i.test(path) ||
      path
        .split('/')
        .some(
          (p) => !p || p === '.' || p === '..' || p.startsWith('.coc-upload-'),
        )
    )
      throw new AppError('INVALID_PATH', 'Use a project-relative file path');
    const host = auth.hostId!;
    const root = '/hosts/' + host;
    const link: Link = {
      origin,
      host,
      parent: auth.hash,
      subject: auth.accountId || auth.hash,
      grant: grant.id,
      generation: grant.generation,
      revision: grant.revision,
      target: { projectId, path },
      expires: Date.now() + 3600000,
    };
    if ('requestId' in args) {
      const probe = await endpointCall(channel, root + '/probe');
      if (probe.operationInstance !== args.instance)
        throw new AppError('STALE_AGENT', 'Refresh project list', 409);
      const id = await digest(
        JSON.stringify([grant.generation, 'project', args.requestId]),
      );
      link.write = {
        id,
        instance: args.instance,
        overwrite: args.overwrite,
        agentInstance: probe.deliveryInstance,
      };
    } else {
      const { size, version } = await endpointCall(channel, root + '/files', {
        operation: 'read',
        ...link.target,
        offset: 0,
      });
      link.read = { size, version };
    }
    if ((await this.sweep()) >= 64)
      throw new AppError('BACKPRESSURE', 'Too many active links', 429);
    const secret = token();
    const key = 'file:' + (await digest(secret));
    await this.ctx.storage.put(key, link);
    if ((await this.ctx.storage.getAlarm()) === null)
      await this.ctx.storage.setAlarm(link.expires);
    const url =
      origin + '/mcp?transfer=' + this.ctx.id.toString() + '&key=' + secret;
    return {
      expires_at: new Date(link.expires).toISOString(),
      ...(link.read
        ? { download_url: url, size_bytes: link.read.size }
        : {
            upload_url: url,
            max_size_bytes: limit,
            max_part_bytes: partLimit,
          }),
    };
  }
  private async authorize(link: Link) {
    const grant = await this.ctx.storage.get<Grant>('grant:' + link.grant);
    if (
      link.expires <= Date.now() ||
      grant?.generation !== link.generation ||
      grant.revision !== link.revision ||
      grant.projects[link.target.projectId] !== true
    )
      throw gone();
    const auth: Auth = await registryCall(this.env, 'authHash', {
      hash: link.parent,
    });
    if (
      auth.role !== 'web' ||
      auth.hostId !== link.host ||
      (auth.accountId || auth.hash) !== link.subject
    )
      throw gone();
    return auth;
  }
  async serve(req: Request) {
    const url = new URL(req.url);
    const key = 'file:' + (await digest(url.searchParams.get('key') || ''));
    const link = await this.ctx.storage.get<Link>(key);
    if (!link || link.origin !== url.origin) throw gone();
    if (req.method !== 'HEAD' && req.method !== (link.read ? 'GET' : 'PUT'))
      return new Response(null, { status: 405, headers });
    const lock = link.write?.id ?? key;
    if (this.busy.size >= 4)
      throw new AppError('BACKPRESSURE', 'Too many concurrent transfers', 429);
    if (this.busy.has(lock)) throw conflict();
    this.busy.add(lock);
    let channel: Channel | undefined;
    const release = () => {
      channel?.close();
      this.busy.delete(lock);
    };
    let streaming = false;
    try {
      const auth = await this.authorize(link);
      channel = await openEndpoint(this.env, auth);
      const files = '/hosts/' + link.host + '/files';
      const consume = () => this.ctx.storage.delete(key);
      if (link.write)
        return await this.upload(req, channel, files, link, consume);
      const { size, version } = link.read!;
      const range = req.headers.get('Range');
      const match = range?.match(/^bytes=(\d*)-(\d*)$/);
      const suffix = match?.[1] === '';
      const start = suffix
        ? Math.max(0, size - Number(match![2]))
        : Number(match?.[1] ?? 0);
      let offset = start;
      const end =
        !suffix && match?.[2] ? Math.min(size, Number(match[2]) + 1) : size;
      if (range !== null && (!match || start >= end))
        return new Response(null, {
          status: 416,
          headers: { ...headers, 'Content-Range': 'bytes */' + size },
        });
      const etag =
        '"' +
        (await digest(JSON.stringify([link.host, link.target, version]))) +
        '"';
      if (req.headers.has('If-Range') && req.headers.get('If-Range') !== etag)
        throw new AppError('FILE_CHANGED', 'Version mismatch', 412);
      const init = {
        status: match ? 206 : 200,
        headers: {
          ...headers,
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment',
          'Accept-Ranges': 'bytes',
          ETag: etag,
          'Content-Length': String(end - offset),
          'X-File-Size': String(size),
          ...(match
            ? {
                'Content-Range':
                  'bytes ' + offset + '-' + (end - 1) + '/' + size,
              }
            : {}),
        },
      };
      const read = async () => {
        const page = await endpointCall(channel!, files, {
          operation: 'read',
          ...link.target,
          offset,
          version,
        });
        const bytes = Buffer.from(page.data, 'base64');
        if (
          page.size !== size ||
          page.version !== version ||
          page.offset !== offset + bytes.length ||
          (!bytes.length && offset < size)
        )
          throw new AppError('FILE_CHANGED', 'File changed', 409);
        return bytes.subarray(0, end - offset);
      };
      let first: Uint8Array | undefined = await read();
      if (req.method === 'HEAD') return new Response(null, init);
      // A suffix preview can reach EOF without delivering the rest of the file.
      const ranges: [number, number][] = [];
      const requested: [number, number] = [start, end];
      for (const item of [...(link.read!.ranges ?? []), requested].sort(
        (a, b) => a[0] - b[0],
      )) {
        const last = ranges.at(-1);
        if (last && item[0] <= last[1]) last[1] = Math.max(last[1], item[1]);
        else ranges.push(item);
      }
      if (ranges.length > 256)
        throw new AppError('BACKPRESSURE', 'Too many disjoint ranges', 429);
      let checked = offset;
      const stream = new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          try {
            if (offset - checked >= partLimit) {
              await this.authorize(link);
              checked = offset;
            }
            const bytes = first ?? (await read());
            first = undefined;
            offset += bytes.length;
            if (offset === end) {
              if (
                ranges.length === 1 &&
                ranges[0][0] === 0 &&
                ranges[0][1] === size
              )
                await consume();
              else if (link.expires > Date.now()) {
                link.read!.ranges = ranges;
                await this.ctx.storage.put(key, link);
              }
            }
            if (bytes.length) controller.enqueue(bytes);
            if (offset === end) {
              controller.close();
              release();
            }
          } catch (error) {
            controller.error(error);
            release();
          }
        },
        cancel: release,
      });
      const response = new Response(stream, init);
      streaming = true;
      return response;
    } finally {
      if (!streaming) release();
    }
  }
  private async upload(
    req: Request,
    channel: Channel,
    files: string,
    link: Link,
    consume: () => Promise<boolean>,
  ) {
    const { id, instance, agentInstance, overwrite } = link.write!;
    const uploadId = await digest(JSON.stringify([id, 'upload']));
    const upload = {
      projectId: link.target.projectId,
      uploadId,
      agentInstance,
    };
    const status = () =>
      endpointCall(channel, files, { operation: 'status', ...upload });
    if (req.method === 'HEAD') {
      const state = await status();
      if (!['not_found', 'uploading', 'completed'].includes(state.state))
        throw conflict();
      return new Response(null, {
        headers: {
          ...headers,
          'Upload-Offset': String(state.offset ?? state.size ?? 0),
          'Upload-State': state.state,
          ...(state.state === 'completed'
            ? { 'X-Content-SHA256': state.sha256 }
            : {}),
        },
      });
    }
    const range = req.headers.get('Content-Range');
    const match = range?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
    // Retry finish when all bytes reached the Agent but the last PUT was interrupted.
    const finishOnly = range?.match(/^bytes \*\/(\d+)$/);
    const start = Number(match?.[1] ?? finishOnly?.[1] ?? 0);
    const length = Number(
      req.headers.get('Content-Length') ?? (req.body ? -1 : 0),
    );
    const size = Number(match?.[3] ?? finishOnly?.[1] ?? length);
    if (size > limit || length > partLimit)
      throw new AppError(
        'FILE_TOO_LARGE',
        'Use PUT parts up to 4 MiB, total up to 1 GiB',
        413,
      );
    if (
      !Number.isSafeInteger(length) ||
      length < 0 ||
      start + length > size ||
      (range !== null &&
        !finishOnly &&
        (!match || !length || Number(match[2]) + 1 !== start + length))
    )
      throw new AppError(
        'INVALID_REQUEST',
        'Check Content-Length and Content-Range',
      );
    const bytes = Buffer.alloc(length);
    let pos = 0;
    const reader = req.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      if (pos + value.length > length) throw conflict();
      bytes.set(value, pos);
      pos += value.length;
    }
    if (pos !== length) throw conflict();
    const sha256 =
      req.headers.get('X-Content-SHA256') ??
      (length === size ? await digest(new Uint8Array(bytes)) : null);
    if (!sha256 || !/^[a-f0-9]{64}$/.test(sha256))
      throw new AppError(
        'INVALID_REQUEST',
        'Provide whole-file X-Content-SHA256',
      );
    await this.authorize(link);
    if ((start || finishOnly) && (await status()).offset !== start)
      throw conflict();
    await endpointCall(
      channel,
      files,
      { operation: 'begin', ...link.target, uploadId, overwrite, size, sha256 },
      id,
      { instance },
    );
    const state = await status();
    if (state.state !== 'uploading' || state.offset !== start) throw conflict();
    for (let at = 0; at < length; at += 65536) {
      const data = bytes.subarray(at, at + 65536).toString('base64');
      await endpointCall(channel, files, {
        operation: 'chunk',
        ...upload,
        offset: start + at,
        data,
      });
    }
    const offset = start + length;
    let result = { state: 'uploading', offset };
    if (offset === size) {
      await this.authorize(link);
      result = await endpointCall(
        channel,
        files,
        { operation: 'finish', ...upload, sha256 },
        await digest(JSON.stringify([id, 'finish'])),
        { instance },
      );
      await consume();
    }
    return json(result, 200, { ...headers, 'Upload-Offset': String(offset) });
  }
}
