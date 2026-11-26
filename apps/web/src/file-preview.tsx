import { IconButton } from './happier/icon-button.tsx';
import { useEffect, useRef, useState } from 'react';
import { MarkdownRenderer } from './markdown/renderer.tsx';
import { api, setEmailAccount } from './api.ts';
import { readFile, saveFile } from './download.ts';
import { fileType } from './file-types.ts';
import { t, useLanguage } from './i18n.ts';

export function FilePreview() {
  useLanguage();
  const params = new URLSearchParams(location.hash.slice(1));
  const host = params.get('host') || '',
    project = params.get('project') || '',
    path = params.get('path') || '';
  const markdown = fileType(path).kind === 'markdown';
  const [printing, setPrinting] = useState(
    markdown && params.get('print') === '1',
  );
  const article = useRef<HTMLElement>(null);
  const [file, setFile] = useState<Blob>();
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setFile(undefined);
    setText('');
    setError('');
    document.title = path.split('/').pop() || t('文件预览');
    void (async () => {
      if (
        !host ||
        !project ||
        !path ||
        !['markdown', 'text'].includes(fileType(path).kind)
      )
        throw new Error(t('无法预览此文件'));
      const identity = await api('/auth/email', undefined, controller.signal);
      if (identity.enabled) setEmailAccount(identity.accountId || '');
      const blob = await readFile(host, project, path, controller.signal);
      const content = await blob.text();
      controller.signal.throwIfAborted();
      setFile(blob);
      setText(content);
    })().catch((e) => {
      if (!controller.signal.aborted)
        setError(e instanceof Error ? e.message : String(e));
    });
    return () => controller.abort();
  }, [host, project, path, retry]);
  useEffect(() => {
    const content = article.current;
    if (!printing || !file || !content) return;
    let active = true;
    const finish = () => setPrinting(false);
    window.addEventListener('afterprint', finish);
    // Lazy math and sandboxed diagrams report readiness independently.
    const observer = new MutationObserver(checkReady);
    function checkReady() {
      if (content?.querySelector('[data-print-pending]')) return;
      observer.disconnect();
      void document.fonts.ready.then(() => {
        if (!active) return;
        window.print();
      });
    }
    observer.observe(content, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-print-pending'],
    });
    checkReady();
    return () => {
      active = false;
      window.removeEventListener('afterprint', finish);
      observer.disconnect();
    };
  }, [file, printing]);
  return (
    <main className="file-preview-page">
      <header className="file-preview-toolbar">
        <h1>{path || t('文件预览')}</h1>
        {markdown && (
          <IconButton
            icon="print"
            label={t(printing && file ? '正在准备打印' : '打印为 PDF')}
            disabled={!file || printing}
            onClick={() => setPrinting(true)}
          />
        )}
        <IconButton
          icon="download"
          label={t('下载')}
          disabled={!file}
          onClick={() => file && saveFile(file, path.split('/').pop()!)}
        />
      </header>
      {error ? (
        <div role="alert">
          <p>{t(error)}</p>
          <IconButton
            icon="refresh"
            label={t('重试')}
            onClick={() => setRetry((n) => n + 1)}
          />
        </div>
      ) : !file ? (
        <p role="status">{t('正在读取…')}</p>
      ) : markdown ? (
        <article
          ref={article}
          className="markdown file-preview-document"
          tabIndex={0}
          aria-label={t('文件预览')}
        >
          <MarkdownRenderer text={text} tools printing={printing} />
        </article>
      ) : (
        <pre
          className="file-preview-text"
          tabIndex={0}
          aria-label={t('文件预览')}
        >
          {text}
        </pre>
      )}
    </main>
  );
}
