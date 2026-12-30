import { expect, it } from 'vitest';
import { previewEvent } from '../apps/relay/src/mcp-history.ts';
import { decodeFile, projectTools } from '../apps/relay/src/mcp-project.ts';

it('limits every tool payload to 100 code points without a second copy', () => {
  const data = '测🌍'.repeat(50);
  for (const type of [
    'commandExecution',
    'mcpToolCall',
    'dynamicToolCall',
    'fileChange',
  ]) {
    const item = { type, id: 'item', arguments: data + 'private-tail' };
    const event = previewEvent({
      type: 'item/completed',
      seq: 3,
      revision: 5,
      data: { item },
      contentReference: { payload: 'private-tail' },
    });
    expect(event.data.preview).toBe(
      Array.from(JSON.stringify(item)).slice(0, 100).join(''),
    );
    expect(event.data.truncated).toBe(true);
    expect(JSON.stringify(event)).not.toContain('private-tail');
  }
  const progress = {
    type: 'item/mcpToolCall/progress',
    data: { message: data },
  };
  expect(previewEvent(progress).data).toMatchObject({
    preview: data,
    truncated: false,
  });
  const delta = {
    type: 'item/commandExecution/outputDelta',
    data: { delta: data + 'tail' },
  };
  expect(previewEvent(delta).data.preview).toBe(data);
  for (const type of ['user', 'item/agentMessage/delta']) {
    const message = { ...delta, type };
    expect(previewEvent(message)).toBe(message);
  }
});

it('keeps byte offsets at UTF-8 boundaries and supports binary reads', () => {
  const bytes = Buffer.from('甲🌍');
  const page = {
    offset: 5,
    size: 7,
    version: 'v',
    data: bytes.subarray(0, 5).toString('base64'),
  };
  expect(decodeFile(page, 'utf8')).toMatchObject({
    content: '甲',
    nextOffset: 3,
    more: true,
  });
  expect(decodeFile(page, 'base64')).toMatchObject({
    content: page.data,
    nextOffset: 5,
  });
  expect(() => decodeFile({ ...page, size: 5 }, 'utf8')).toThrow(/UTF-8/);
});
it('rejects sandbox overrides and defaults to no overwrite', () => {
  const args = { projectId: 'p', instance: 'store', requestId: 'id' };
  expect(
    projectTools.python_exec.schema.safeParse({
      ...args,
      code: 'print(1)',
      cwd: '/',
      sandbox: 'other',
    }).success,
  ).toBe(false);
  expect(
    projectTools.write_file.schema.parse({ ...args, path: 'a', content: '' })
      .overwrite,
  ).toBe(false);
});

it('defaults Python to ten seconds and accepts only bounded whole seconds', () => {
  const args = {
    projectId: 'p',
    instance: 'store',
    requestId: 'id',
    code: 'pass',
  };
  const { schema } = projectTools.python_exec;
  expect(schema.parse(args)).toMatchObject({
    timeoutSeconds: 10,
    async: false,
  });
  for (const timeoutSeconds of [1, 60, 86400])
    expect(schema.parse({ ...args, timeoutSeconds }).timeoutSeconds).toBe(
      timeoutSeconds,
    );
  for (const timeoutSeconds of [0, -1, 1.5, 86401, '10', null])
    expect(schema.safeParse({ ...args, timeoutSeconds }).success).toBe(false);
});

it('keeps inline and URL writes distinct and caps read offsets at 1 GiB', () => {
  const file = { projectId: 'p', path: 'input.bin' };
  const write = { ...file, instance: 'store', requestId: 'id' };
  const schema = projectTools.write_file.schema;
  expect(schema.safeParse(write).success).toBe(false);
  expect(schema.parse({ ...write, action: 'url' }).overwrite).toBe(false);
  expect(
    schema.safeParse({ ...write, action: 'url', content: '' }).success,
  ).toBe(false);
  for (const offset of [1024 ** 3, 1024 ** 3 + 1])
    expect(
      projectTools.read_file.schema.safeParse({ ...file, offset }).success,
    ).toBe(offset === 1024 ** 3);
});
