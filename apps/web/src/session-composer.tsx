import type { Session } from '../../../packages/protocol/src/index.ts';
import { ContextUsage } from './context-usage.tsx';
import { AutoApproval } from './auto-approval.tsx';
import { Icon } from './happier/icon.tsx';
import { t } from './i18n.ts';

export function SessionComposer({
  selected,
  text,
  selectedModel,
  ready,
  online,
  busy,
  pending,
  status,
  draftReady,
  sendDisabled,
  onChange,
  onSubmit,
  openModels,
  onInterrupt,
  setAutoApproval,
}: {
  selected: Session;
  text: string;
  selectedModel: string;
  ready: boolean;
  online: boolean;
  busy: boolean;
  pending: boolean;
  status: string;
  draftReady: boolean;
  sendDisabled: boolean;
  onChange: (text: string) => void;
  onSubmit: () => void;
  openModels: () => void;
  onInterrupt: () => void;
  setAutoApproval: (enabled: boolean) => Promise<void>;
}) {
  const sendLabel = selected.external
    ? t('加入队列')
    : busy || selected.promptQueue?.length
      ? t('排队消息')
      : t('发送');
  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <label>
        <span className="composer-label">{t('任务内容')}</span>
        <textarea
          aria-label={t('任务内容')}
          value={text}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              !matchMedia('(pointer: coarse)').matches
            ) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }}
          onChange={(e) => onChange(e.target.value)}
          maxLength={64000}
          title={t('Enter 发送，Shift + Enter 换行')}
          disabled={
            !draftReady || (selected.external && !selected.queueEnabled)
          }
          placeholder={
            selected.external
              ? t('加入原客户端队列…')
              : busy
                ? t('输入消息，当前轮结束后自动执行…')
                : t('发送消息给 Codex…')
          }
        />
      </label>
      <button type="button" className="model-toggle" onClick={openModels}>
        <Icon name="activity" size={15} />
        <span>{selectedModel || t('选择模型')}</span>
      </button>
      {busy && !selected.external && (
        <button
          type="button"
          disabled={!ready || !online || pending}
          onClick={onInterrupt}
        >
          {t('停止本轮')}
        </button>
      )}
      <button
        type="submit"
        className="composer-send"
        aria-label={sendLabel}
        title={sendLabel}
        disabled={sendDisabled || !text.trim()}
      >
        {sendLabel}
      </button>
      <ContextUsage usage={selected.contextUsage} />
      <AutoApproval
        key={selected.id}
        enabled={selected.autoApproval}
        ready={
          ready &&
          online &&
          (!selected.external ||
            !!selected.approvalForwarding ||
            selected.autoApproval === true)
        }
        onChange={setAutoApproval}
      />
      <small
        className={
          selected.external ? 'composer-external-help' : 'composer-help'
        }
      >
        {selected.external &&
          (selected.queueEnabled
            ? selected.approvalForwarding
              ? t(
                  '外部会话：已入队不代表已执行；可在此审批命令与文件操作，执行沿用原客户端策略。 ',
                )
              : t('外部会话：已入队不代表已执行；当前审批仍需原客户端处理。 ')
            : t(
                '只读同步；Agent 配置 externalSessions.allowQueue=true 且使用 workspace-write 后可加入队列。 ',
              ))}
        {matchMedia('(pointer: coarse)').matches
          ? t('Enter 换行，点击发送提交')
          : t('Enter 发送 · Shift+Enter 换行')}
        {text.length > 60000 ? t(' · 剩余 {0} 字符', 64000 - text.length) : ''}
      </small>
      {!ready && <small role="status">{t(status)}</small>}
    </form>
  );
}
