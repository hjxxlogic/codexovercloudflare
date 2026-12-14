import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  AppError,
  idSchema,
} from '../../../packages/protocol/src/admission.ts';
import { digest } from './common.ts';
import { endpointCall } from './mcp-endpoint.ts';

export const mutation = {
  requestId: idSchema.describe(
    'Stable original request ID. Reuse it when retrying.',
  ),
  instance: idSchema.describe('operation instance from list_projects'),
};
const file = {
  projectId: idSchema,
  path: z
    .string()
    .min(1)
    .max(4096)
    .describe('Project-relative file path using forward slashes'),
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
};
export const projectTools = {
  python_exec: {
    description:
      'Run Python 3 in a fresh Codex sandbox at the project root (10 s, 32000 UTF-8 source bytes, 8192 bytes per output stream). Returns exitCode, stdout and stderr. Requires project authorization.',
    schema: z
      .object({
        projectId: idSchema,
        code: z.string().min(1).max(32000),
        ...mutation,
      })
      .strict(),
  },
  read_file: {
    description:
      'Read a project file up to 20 MiB. Continue with nextOffset (bytes) and version while more is true. Use base64 for binary files.',
    schema: z
      .object({
        ...file,
        offset: z.number().int().nonnegative().default(0),
        version: z.string().min(1).max(512).optional(),
      })
      .strict(),
  },
  write_file: {
    description:
      'Create a project file or replace its entire contents with overwrite=true. Up to 64 KiB decoded. Parent directory must exist.',
    schema: z
      .object({
        ...file,
        content: z.string().max(87384),
        overwrite: z.boolean().default(false),
        ...mutation,
      })
      .strict(),
  },
};
export type ProjectTool = keyof typeof projectTools;
type Channel = Parameters<typeof endpointCall>[0];

export function decodeFile(
  page: { data: string; size: number; offset: number; version: string },
  encoding: 'utf8' | 'base64',
) {
  const { data, size, offset, version } = page;
  let content = data,
    nextOffset = offset;
  if (encoding === 'utf8') {
    const bytes = Buffer.from(data, 'base64');
    try {
      // Leave an incomplete trailing code point for the next byte-range read.
      content = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes, { stream: offset < size });
      nextOffset -= bytes.length - Buffer.byteLength(content);
    } catch {
      throw new AppError(
        'INVALID_ENCODING',
        'Invalid UTF-8 or byte offset. Use base64 for binary files.',
      );
    }
  }
  return {
    content,
    encoding,
    size,
    version,
    nextOffset,
    more: nextOffset < size,
  };
}

export async function projectCall(
  channel: Channel,
  host: string,
  generation: string,
  name: ProjectTool,
  input: unknown,
) {
  const root = '/hosts/' + host;
  const files = root + '/files';
  if (name === 'read_file') {
    const { encoding, ...args } = projectTools.read_file.schema.parse(input);
    return decodeFile(
      await endpointCall(channel, files, { operation: 'read', ...args }),
      encoding,
    );
  }
  const args = projectTools[name].schema.parse(input);
  const { instance, projectId } = args;
  const id = await digest(
    JSON.stringify([generation, 'project', args.requestId]),
  );
  if ('code' in args)
    return endpointCall(
      channel,
      root + '/python',
      { projectId, code: args.code },
      id,
      { instance },
    );

  const bytes = Buffer.from(args.content, args.encoding);
  if (args.encoding === 'base64' && bytes.toString('base64') !== args.content)
    throw new AppError('INVALID_ENCODING', 'Expected standard padded base64');
  if (bytes.length > 65536)
    throw new AppError('FILE_TOO_LARGE', 'Write up to 64 KiB per file');
  const probe = await endpointCall(channel, root + '/probe');
  if (probe.operationInstance !== instance)
    throw new AppError(
      'STALE_AGENT',
      'Refresh project list for this host',
      409,
    );
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const uploadId = await digest(JSON.stringify([id, 'upload']));
  const upload = { projectId, uploadId, agentInstance: probe.deliveryInstance };
  // Replaying begin verifies the original path, overwrite flag and digest before
  // accepting a completed upload or resuming a lost chunk acknowledgement.
  await endpointCall(
    channel,
    files,
    {
      operation: 'begin',
      projectId,
      uploadId,
      path: args.path,
      overwrite: args.overwrite,
      size: bytes.length,
      sha256,
    },
    id,
    { instance },
  );
  const status = await endpointCall(channel, files, {
    operation: 'status',
    ...upload,
  });
  if (status.state === 'completed') return status;
  if (status.state !== 'uploading')
    throw new AppError(
      'RESULT_UNKNOWN',
      'Upload is no longer active. Check the target file.',
      409,
    );
  if (bytes.length && !status.offset)
    await endpointCall(channel, files, {
      operation: 'chunk',
      ...upload,
      offset: 0,
      data: bytes.toString('base64'),
    });
  return endpointCall(
    channel,
    files,
    { operation: 'finish', ...upload, sha256 },
    await digest(JSON.stringify([id, 'finish'])),
    { instance },
  );
}
