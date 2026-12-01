import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api.ts';
import { t } from '../i18n.ts';
import { IconButton } from '../happier/icon-button.tsx';

type Status = { enabled: boolean; installing: boolean; error: string };

export function IdeSetup({
  host,
  url,
  close,
}: {
  host: string;
  url: string;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState<Status>();
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const endpoint = '/hosts/' + host + '/ide-setup';

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const result: Status = await api(
          endpoint,
          { action: 'status' },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setStatus(result);
        setError('');
        if (result.installing) timer = setTimeout(poll, 1500);
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(
            cause instanceof ApiError && cause.code === 'UNSUPPORTED_ACTION'
              ? t('请更新此主机的 Agent 以管理 VS Code Web。')
              : String(cause),
          );
      }
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [endpoint, refresh]);

  async function install() {
    setBusy(true);
    try {
      setStatus(
        await api(endpoint, { action: 'install', acceptLicense: accepted }),
      );
      setAccepted(false);
      setRefresh((value) => value + 1);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="workspace-information-dialog"
      aria-label={t('管理 VS Code Web')}
      onCancel={close}
    >
      <header className="pane-heading">
        <h2>{t('管理 VS Code Web')}</h2>
        <IconButton icon="close" label={t('关闭')} onClick={close} />
      </header>
      <div className="card">
        {error && (
          <p role="alert">
            {error}{' '}
            <button onClick={() => setRefresh((value) => value + 1)}>
              {t('重试')}
            </button>
          </p>
        )}
        {status ? (
          <>
            <p role="status">
              {status.installing
                ? t('正在安装并验证编辑器，可以关闭此窗口。')
                : status.enabled
                  ? t('VS Code Web 已启用。')
                  : t('VS Code Web 尚未启用。')}
            </p>
            {status.error && <p role="alert">{status.error}</p>}
            {status.enabled && !status.installing && (
              <p>
                <a href={url} target="_blank" rel="noopener noreferrer">
                  {t('打开 VS Code')}
                </a>
              </p>
            )}
            {!status.installing && (
              <>
                {status.enabled && (
                  <p>{t('切换版本会重新启动编辑器，请先保存工作。')}</p>
                )}
                <label>
                  <input
                    type="checkbox"
                    checked={accepted}
                    onChange={(e) => setAccepted(e.target.checked)}
                  />{' '}
                  {t('我接受')}{' '}
                  <a
                    href="https://aka.ms/vscode-server-license"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {t('微软 VS Code Server 许可条款')}
                  </a>
                </label>
                <p>
                  <button
                    disabled={!accepted || busy || !!error}
                    onClick={() => void install()}
                  >
                    {status.enabled ? t('升级到最新稳定版') : t('安装并启用')}
                  </button>
                </p>
              </>
            )}
          </>
        ) : (
          !error && <p role="status">{t('正在读取主机状态…')}</p>
        )}
      </div>
    </dialog>
  );
}
