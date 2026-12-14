// Construct a new envelope so the original data and recovery credentials cannot
// duplicate a tool's arguments, output or diff outside the preview.
export function previewEvent(event: any) {
  const { type, time, seq, revision, data, toolPreview, contentSeq } = event;
  const item = data?.item;
  if (
    !type.startsWith('item/') ||
    /^item\/(agentMessage|userMessage)\//.test(type) ||
    item?.type === 'agentMessage' ||
    item?.type === 'userMessage'
  )
    return event;
  const source =
    toolPreview ??
    (contentSeq == null
      ? item
        ? JSON.stringify(item)
        : (data?.delta ?? data?.message ?? JSON.stringify(data))
      : '');
  const chars = Array.from(String(source));
  return {
    type,
    time,
    seq,
    revision,
    data: {
      turnId: data?.turnId,
      itemId: data?.itemId ?? item?.id,
      itemType: item?.type,
      preview: chars.slice(0, 100).join(''),
      truncated:
        chars.length > 100 || (contentSeq != null && toolPreview == null),
    },
  };
}
