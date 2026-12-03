/**
 * The attachment viewer: almost full screen, with the message's attachments to the left and
 * right.
 *
 * - Images: fitted to the screen; one click, at real size (and it can be scrolled).
 * - Video and audio: with their controls.
 * - PDF: the browser's own viewer, served from the attachments domain (which is another
 *   origin: it can't touch the app's session).
 * - Text and code: downloaded and painted as text, never as HTML: even if the file is
 *   malicious, here it's only letters.
 * - Everything else: downloaded.
 */
import type { Attachment } from '@klang/shared';
import { Button, Dialog, DialogClose, DialogContent, DialogTitle, IconButton, cn } from '@klang/ui';
import { ChevronLeft, ChevronRight, Download, ExternalLink, FileText, X } from '@klang/ui/icons';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { altTextOf, isAudio, isImage, isVideo } from '../lib/attachments.js';

/** Files read as text, by their extension (they're stored as binary). */
const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'log',
  'csv',
  'tsv',
  'json',
  'xml',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'env',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'py',
  'rb',
  'go',
  'rs',
  'java',
  'kt',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'php',
  'sh',
  'bash',
  'ps1',
  'sql',
  'css',
  'scss',
  'html',
  'htm',
  'vue',
  'svelte',
  'lua',
  'swift',
  'dart',
]);

/** Above this, a text isn't painted here: it's downloaded. */
const TEXT_MAX_BYTES = 1024 * 1024;

export function isPdf(attachment: Pick<Attachment, 'contentType'>): boolean {
  return attachment.contentType === 'application/pdf';
}

export function isText(attachment: Pick<Attachment, 'filename' | 'sizeBytes'>): boolean {
  const extension = attachment.filename.split('.').pop()?.toLowerCase() ?? '';
  return TEXT_EXTENSIONS.has(extension) && attachment.sizeBytes <= TEXT_MAX_BYTES;
}

/** Whether the viewer knows how to show this attachment (if not, it's only downloaded). */
export function isViewable(attachment: Attachment): boolean {
  return (
    isImage(attachment) ||
    isVideo(attachment) ||
    isAudio(attachment) ||
    isPdf(attachment) ||
    isText(attachment)
  );
}

function TextViewer({ url }: { readonly url: string }) {
  const { t } = useTranslation('chat');
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setText(null);
    setFailed(false);
    fetch(url, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        setText(await response.text());
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => {
      controller.abort();
    };
  }, [url]);

  if (failed) return <p className="m-auto text-sm text-muted">{t('viewer.couldNotOpen')}</p>;
  if (text === null) return <p className="m-auto text-sm text-muted">{t('viewer.opening')}</p>;
  return (
    <pre className="size-full overflow-auto whitespace-pre-wrap break-words p-5 font-mono text-sm leading-relaxed text-primary">
      {text}
    </pre>
  );
}

function ViewerContent({ attachment }: { readonly attachment: Attachment }) {
  const { t } = useTranslation('chat');
  const [realSize, setRealSize] = useState(false);

  if (isImage(attachment)) {
    return (
      <div
        className={cn('size-full', realSize ? 'overflow-auto' : 'flex items-center justify-center')}
      >
        <img
          src={attachment.url}
          alt={altTextOf(attachment)}
          onClick={() => {
            setRealSize(!realSize);
          }}
          className={cn(
            realSize
              ? 'max-w-none cursor-zoom-out'
              : 'max-h-full max-w-full cursor-zoom-in object-contain',
          )}
        />
      </div>
    );
  }
  if (isVideo(attachment)) {
    return (
      <video
        src={attachment.url}
        controls
        autoPlay
        aria-label={altTextOf(attachment)}
        className="m-auto max-h-full max-w-full"
      />
    );
  }
  if (isAudio(attachment)) {
    return <audio src={attachment.url} controls autoPlay className="m-auto w-full max-w-lg" />;
  }
  if (isPdf(attachment)) {
    return (
      <iframe
        src={attachment.url}
        title={attachment.filename}
        className="size-full bg-surface-ground"
      />
    );
  }
  if (isText(attachment)) return <TextViewer url={attachment.url} />;

  return (
    <div className="m-auto flex flex-col items-center gap-4 text-center">
      <span className="flex size-16 items-center justify-center rounded-[20px] bg-surface-hover text-secondary">
        <FileText aria-hidden="true" className="size-8" />
      </span>
      <p className="text-base text-secondary">{t('viewer.cannotPreview')}</p>
      <Button asChild>
        <a href={attachment.url} download={attachment.filename}>
          <Download aria-hidden="true" />
          {t('viewer.download')}
        </a>
      </Button>
    </div>
  );
}

export function AttachmentViewer({
  attachments,
  index,
  onIndexChange,
  onClose,
}: {
  readonly attachments: readonly Attachment[];
  readonly index: number | null;
  readonly onIndexChange: (index: number) => void;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const f = useFormatter();
  const attachment = index === null ? undefined : attachments[index];
  const several = attachments.length > 1;

  const move = (step: number): void => {
    if (index === null) return;
    onIndexChange((index + step + attachments.length) % attachments.length);
  };

  // The arrows go from one attachment to another while the viewer is open, wherever the focus
  // is inside it.
  useEffect(() => {
    if (index === null || !several) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'ArrowRight') onIndexChange((index + 1) % attachments.length);
      if (event.key === 'ArrowLeft') {
        onIndexChange((index - 1 + attachments.length) % attachments.length);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [index, several, attachments.length, onIndexChange]);

  return (
    <Dialog
      open={attachment !== undefined}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {attachment ? (
        <DialogContent bare focusDialog className="h-[94dvh] max-h-[94dvh] w-[96vw] max-w-[1400px]">
          <div className="flex min-h-0 flex-1 flex-col">
            <header className="flex h-14 shrink-0 items-center gap-3 px-4">
              <div className="min-w-0 flex-1 leading-tight">
                <DialogTitle className="truncate text-base font-semibold">
                  {attachment.filename}
                </DialogTitle>
                {/* A picture from another site (a bot's gallery, 0.0.27) has no known size. */}
                <p data-tabular className="text-xs text-muted">
                  {[
                    attachment.sizeBytes > 0 ? f.fileSize(attachment.sizeBytes) : null,
                    several
                      ? t('viewer.position', {
                          current: f.number((index ?? 0) + 1),
                          total: f.number(attachments.length),
                        })
                      : null,
                  ]
                    .filter((part) => part !== null)
                    .join(' · ')}
                </p>
              </div>
              {isImage(attachment) || isVideo(attachment) || isPdf(attachment) ? (
                <IconButton
                  label={t('viewer.openInNewTab')}
                  size="sm"
                  onClick={() => {
                    window.open(attachment.url, '_blank', 'noopener,noreferrer');
                  }}
                >
                  <ExternalLink aria-hidden="true" />
                </IconButton>
              ) : null}
              <IconButton
                label={t('viewer.download')}
                size="sm"
                onClick={() => {
                  const link = document.createElement('a');
                  link.href = attachment.url;
                  link.download = attachment.filename;
                  link.click();
                }}
              >
                <Download aria-hidden="true" />
              </IconButton>
              <DialogClose asChild>
                <IconButton tooltip={false} label={t('common:actions.close')} size="sm">
                  <X aria-hidden="true" />
                </IconButton>
              </DialogClose>
            </header>

            {/* The piece on the app's deepest background, with its frame: like a photo on the table. */}
            <div className="relative mx-4 mb-4 flex min-h-0 flex-1 overflow-hidden rounded-card bg-surface-ground shadow-[inset_0_0_0_1px_var(--border)]">
              {/* The key rebuilds the content when going from one to another (zoom, video, text). */}
              <ViewerContent key={attachment.id} attachment={attachment} />
              {several ? (
                <>
                  <IconButton
                    label={t('viewer.previous')}
                    tooltip="right"
                    className="absolute left-3 top-1/2 -translate-y-1/2 rounded-full bg-surface-overlay/90 text-primary shadow-overlay backdrop-blur-sm hover:bg-surface-hover"
                    onClick={() => {
                      move(-1);
                    }}
                  >
                    <ChevronLeft aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    label={t('viewer.next')}
                    tooltip="left"
                    className="absolute right-3 top-1/2 -translate-y-1/2 rounded-full bg-surface-overlay/90 text-primary shadow-overlay backdrop-blur-sm hover:bg-surface-hover"
                    onClick={() => {
                      move(1);
                    }}
                  >
                    <ChevronRight aria-hidden="true" />
                  </IconButton>
                </>
              ) : null}
            </div>
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
