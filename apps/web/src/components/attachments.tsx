import { fitMediaBox } from '@klang/client/attachments';
import type { Attachment } from '@klang/shared';
import { IconButton } from '@klang/ui';
import { Download, Eye, FileText, Maximize2, X } from '@klang/ui/icons';
import { useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import {
  altTextOf,
  isAudio,
  isImage,
  isVideo,
  type PendingAttachment,
} from '../lib/attachments.js';

import { AttachmentViewer, isViewable } from './attachment-viewer.js';

/** No preview grows bigger than this, however big the original is. */
const MAX_PREVIEW = 'max-h-80 max-w-full sm:max-w-md';

/** The same caps as MAX_PREVIEW, in pixels, to compute the reserved box. */
const MAX_WIDTH = 448;
const MAX_HEIGHT = 320;

/**
 * The exact box of an image or a video, taken from its dimensions: reserved before it loads,
 * so the conversation doesn't jump when it arrives. Without dimensions (old attachments), it
 * stays as before.
 */
export function reservedBox(
  attachment: Pick<Attachment, 'width' | 'height'>,
): CSSProperties | undefined {
  const { width, height } = attachment;
  const box = fitMediaBox(attachment, MAX_WIDTH, MAX_HEIGHT);
  if (box === null || width === null || height === null) return undefined;
  return { width: box.width, aspectRatio: `${String(width)} / ${String(height)}` };
}

/** The thin inner light line separates the image from the background when the image is dark. */
export const MEDIA_FRAME = 'rounded-card outline-1 -outline-offset-1 outline-line';

/**
 * A GIF sent from the picker (a message that's only its KLIPY URL): shown in place, with the
 * box reserved by its dimensions, like an attached image.
 */
export function MessageGif({
  url,
  width,
  height,
  video,
  pending,
}: {
  readonly url: string;
  readonly width: number | null;
  readonly height: number | null;
  /** An MP4 clip: looping, muted and without controls, like a GIF. */
  readonly video: boolean;
  readonly pending: boolean;
}) {
  const { t } = useTranslation('chat');
  const classes = `${MAX_PREVIEW} ${MEDIA_FRAME} mt-0.5 block object-contain ${pending ? 'opacity-70' : ''}`;
  if (video) {
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    return (
      <video
        src={url}
        aria-label={t('attachments.gif')}
        autoPlay={!still}
        controls={still}
        loop
        muted
        playsInline
        style={reservedBox({ width, height })}
        className={classes}
      />
    );
  }
  return (
    <img
      src={url}
      alt={t('attachments.gif')}
      loading="lazy"
      decoding="async"
      style={reservedBox({ width, height })}
      className={classes}
    />
  );
}

function FileCard({
  filename,
  sizeBytes,
  url,
  onOpen,
}: {
  readonly filename: string;
  readonly sizeBytes: number;
  readonly url?: string;
  /** If it can be shown in the viewer (PDF, text): clicking it opens it instead of downloading. */
  readonly onOpen?: () => void;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const content = (
    <>
      <span className="flex size-9 shrink-0 items-center justify-center rounded-ui bg-surface-hover text-secondary">
        <FileText aria-hidden="true" className="size-[18px]" />
      </span>
      <span className="min-w-0 flex-1 leading-tight">
        <span className="block truncate text-base font-medium">{filename}</span>
        <span data-tabular className="block pt-0.5 text-xs text-muted">
          {f.fileSize(sizeBytes)}
        </span>
      </span>
      {onOpen ? (
        <Eye aria-hidden="true" className="size-4 shrink-0 text-muted" />
      ) : url ? (
        <Download aria-hidden="true" className="size-4 shrink-0 text-muted" />
      ) : null}
    </>
  );

  const classes =
    'flex w-72 max-w-full items-center gap-3 rounded-card bg-surface-raised p-2 pr-3 text-left shadow-raised';
  const interactive = `${classes} outline-none transition-colors duration-150 ease-out hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-hover`;

  if (onOpen) {
    return (
      <button
        type="button"
        onClick={onOpen}
        aria-label={t('attachments.view', { name: filename })}
        className={interactive}
      >
        {content}
      </button>
    );
  }
  return url ? (
    <a href={url} download={filename} className={interactive}>
      {content}
    </a>
  ) : (
    <span className={classes}>{content}</span>
  );
}

/**
 * The attachments of a message that's already been sent.
 *
 * Images, videos and audio are shown in place; everything else is a card with its name and
 * its size. Everything that can be viewed (also PDF and text) opens in the viewer, which goes
 * from one to the next within the message. The server has already made sure nothing dangerous
 * can be served inline, so here checking the type is enough.
 */
export function AttachmentList({ attachments }: { readonly attachments: readonly Attachment[] }) {
  const { t } = useTranslation('chat');
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  if (attachments.length === 0) return null;

  // The viewer only goes through what it knows how to show.
  const viewable = attachments.filter(isViewable);
  const open = (attachment: Attachment) => () => {
    setOpenIndex(viewable.findIndex((v) => v.id === attachment.id));
  };

  return (
    <>
      <ul className="flex flex-col gap-2 pt-1.5">
        {attachments.map((attachment) => (
          <li key={attachment.id}>
            {isImage(attachment) ? (
              <button
                type="button"
                onClick={open(attachment)}
                aria-label={t('attachments.view', { name: attachment.filename })}
                className="inline-block cursor-zoom-in rounded-card outline-none focus-visible:outline-2 focus-visible:outline-accent-hover"
              >
                <img
                  src={attachment.url}
                  alt={altTextOf(attachment)}
                  style={reservedBox(attachment)}
                  className={`${MAX_PREVIEW} ${MEDIA_FRAME} object-contain`}
                />
              </button>
            ) : isVideo(attachment) ? (
              <div className="group/video relative inline-block">
                <video
                  src={attachment.url}
                  controls
                  aria-label={altTextOf(attachment)}
                  style={reservedBox(attachment)}
                  className={`${MAX_PREVIEW} ${MEDIA_FRAME}`}
                />
                <IconButton
                  label={t('attachments.expandVideo')}
                  size="sm"
                  onClick={open(attachment)}
                  className="absolute right-2 top-2 bg-black/50 text-white opacity-0 transition-opacity duration-150 hover:bg-black/70 hover:text-white focus-visible:opacity-100 group-hover/video:opacity-100"
                >
                  <Maximize2 aria-hidden="true" />
                </IconButton>
              </div>
            ) : isAudio(attachment) ? (
              <audio src={attachment.url} controls className="w-full max-w-sm" />
            ) : (
              <FileCard
                filename={attachment.filename}
                sizeBytes={attachment.sizeBytes}
                url={attachment.url}
                {...(isViewable(attachment) ? { onOpen: open(attachment) } : {})}
              />
            )}
          </li>
        ))}
      </ul>
      <AttachmentViewer
        attachments={viewable}
        index={openIndex}
        onIndexChange={setOpenIndex}
        onClose={() => {
          setOpenIndex(null);
        }}
      />
    </>
  );
}

/** Attachments already uploaded that are waiting for the message to be sent, in the composer. */
export function PendingAttachments({
  attachments,
  onRemove,
}: {
  readonly attachments: readonly PendingAttachment[];
  readonly onRemove: (id: string) => void;
}) {
  const { t } = useTranslation('chat');
  if (attachments.length === 0) return null;

  return (
    <ul className="flex flex-wrap gap-2 border-b border-line p-3">
      {attachments.map((attachment) => (
        <li key={attachment.id} className="relative animate-[pop-in_160ms_var(--ease-out)]">
          <FileCard filename={attachment.filename} sizeBytes={attachment.sizeBytes} />
          <IconButton
            label={t('attachments.remove', { name: attachment.filename })}
            size="xs"
            className="absolute -right-2 -top-2 rounded-full bg-surface-overlay shadow-overlay"
            onClick={() => {
              onRemove(attachment.id);
            }}
          >
            <X aria-hidden="true" />
          </IconButton>
        </li>
      ))}
    </ul>
  );
}
