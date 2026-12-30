import { Buffer } from 'node:buffer';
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
  action: z.enum(['inline', 'url']).default('inline'),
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
      'Run Python 3 in a fresh Codex sandbox at the project root (default timeout 10 s, 32000 UTF-8 source bytes, 8192 bytes per output stream). Returns exitCode, stdout and stderr. For long tasks set async=true. While status is running, repeat the call with identical arguments including requestId to retrieve the result without restarting. Requires project authorization.',
    schema: z
      .object({
        projectId: idSchema,
        code: z.string().min(1).max(32000),
        timeoutSeconds: z
          .number()
          .int()
          .min(1)
          .max(86400)
          .default(10)
          .describe(
            'Python execution timeout in seconds (1–86400, default 10)',
          ),
        async: z
          .boolean()
          .default(false)
          .describe('Return immediately and poll with the same arguments'),
        ...mutation,
      })
      .strict(),
  },
  read_file: {
    description:
      'Read up to 1 GiB. For large or binary files use action=url to get a one-hour download_url (GET, Range supported). Inline: Continue with nextOffset (bytes) and version while more is true. Use base64 for binary files.',
    schema: z
      .object({
        ...file,
        offset: z
          .number()
          .int()
          .nonnegative()
          .max(1024 ** 3)
          .default(0),
        version: z.string().min(1).max(512).optional(),
      })
      .strict(),
  },
  write_file: {
    description:
      'Create a project file or replace its entire contents with overwrite=true. Inline: up to 64 KiB decoded. For binary files up to 1 GiB use action=url without content for a one-hour upload_url. PUT up to 4 MiB per request, with Content-Range and whole-file X-Content-SHA256 for segments. HEAD returns Upload-Offset. Parent directory must exist.',
    schema: z
      .object({
        ...file,
        content: z.string().max(87384).optional(),
        overwrite: z.boolean().default(false),
        ...mutation,
      })
      .strict()
      .refine((a) => (a.action === 'url') === (a.content === undefined), {
        path: ['content'],
        message: 'Supply content only for inline writes',
      }),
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
    const { encoding, action, ...args } =
      projectTools.read_file.schema.parse(input);
    if (action === 'url')
      throw new AppError('INVALID_REQUEST', 'Expected inline read');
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
      {
        projectId,
        code: args.code,
        ...(args.async ? { async: true } : {}),
        // Preserve the original operation digest for retries across upgrades.
        ...(args.timeoutSeconds === 10
          ? {}
          : { timeoutSeconds: args.timeoutSeconds }),
      },
      id,
      { instance },
      args.async ? undefined : args.timeoutSeconds * 1000 + 45000,
    );

  if (args.content === undefined)
    throw new AppError('INVALID_REQUEST', 'Expected inline content');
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
  const sha256 = await digest(new Uint8Array(bytes));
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
