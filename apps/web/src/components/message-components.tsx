/**
 * A bot's message components (Klang 0.0.27, U4 and U5; docs/08, "Componentes de bots"; docs/02,
 * "Componentes de mensajes"), as Discord paints them:
 *
 * - **v1**: action rows with buttons (the five styles, emoji and label, off) or a select
 *   (component-select.tsx), under the message's text, attachments and previews.
 * - **v2** (`IS_COMPONENTS_V2`): the whole message built from them, in place of its text:
 *   sections (text with a thumbnail or a button beside it), text (the messages' Markdown, with
 *   mentions and masked links), galleries (the attachments' viewer), files (the attachments'
 *   card), separators and containers (the embeds' card, with their colour bar and spoiler).
 *
 * Everything the bot wrote is painted as React nodes, never as HTML (docs/09); its external
 * images load through the image proxy (`proxyUrl`), without the referrer, lazily. In the
 * virtualized list the row measures right: attachments reserve their box from their size, and the
 * cells of a gallery with several pictures have a fixed shape.
 *
 * Pressing: lib/message-components.ts. Only this message's press is read
 * (`useComponentClick`), so pressing in one message repaints only that one.
 */
import {
  ButtonStyle,
  ComponentType,
  type ActionRowComponent,
  type Attachment,
  type ButtonComponent,
  type ContainerComponent,
  type FileComponent,
  type MediaGalleryComponent,
  type MediaGalleryItem,
  type Message,
  type MessageComponent,
  type SectionComponent,
  type SelectComponent,
  type SeparatorComponent,
  type ThumbnailComponent,
} from '@klang/shared';
import { cn } from '@klang/ui';
import { ExternalLink } from '@klang/ui/icons';
import { useRouter } from '@tanstack/react-router';
import { CircleAlert, Play } from 'lucide-react';
import {
  createContext,
  memo,
  useContext,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';

import { isImage, isVideo } from '../lib/attachments.js';
import {
  dismissComponentClick,
  useComponentClick,
  type ComponentClick,
} from '../lib/interactions.js';
import {
  galleryRows,
  isV2Message,
  pressComponent,
  resolveMedia,
  type ResolvedMedia,
} from '../lib/message-components.js';

import { AttachmentViewer } from './attachment-viewer.js';
import { AttachmentList, reservedBox } from './attachments.js';
import { ComponentEmojiView, ComponentSelect, type SelectEnvironment } from './component-select.js';
import { Bar } from './message-embeds.js';
import { TypingDots } from './typing.js';

/** What the components need from their conversation. */
export interface ComponentsEnvironment extends SelectEnvironment {
  /** The messages' Markdown with mentions and masked links: a text display's. */
  readonly renderMarkdown: (text: string) => ReactNode;
}

interface TreeContext {
  readonly message: Message;
  readonly env: ComponentsEnvironment;
  readonly click: ComponentClick | undefined;
  /** A press of this message is waiting: its controls are off until the bot answers. */
  readonly busy: boolean;
}

const Tree = createContext<TreeContext | null>(null);

function useTree(): TreeContext {
  const tree = useContext(Tree);
  if (tree === null) throw new Error('Components go inside <MessageComponents>.');
  return tree;
}

/** Discord's widths: a gallery like a rich embed's image, a container a bit wider. */
const GALLERY_WIDTH = 'w-full max-w-[520px]';
const CONTAINER_WIDTH = 'w-full max-w-[600px]';

// --- Buttons ------------------------------------------------------------------------------------

const BUTTON_STYLE: Readonly<Record<ButtonComponent['style'], string>> = {
  [ButtonStyle.PRIMARY]: 'bg-accent text-on-accent shadow-highlight enabled:hover:bg-accent-hover',
  [ButtonStyle.SECONDARY]:
    'bg-surface-raised text-primary shadow-raised enabled:hover:bg-surface-hover',
  [ButtonStyle.SUCCESS]:
    'bg-success-fill text-on-success shadow-highlight enabled:hover:brightness-110',
  [ButtonStyle.DANGER]: 'bg-danger text-on-danger shadow-highlight enabled:hover:brightness-110',
  [ButtonStyle.LINK]: 'bg-surface-raised text-primary shadow-raised hover:bg-surface-hover',
};

const BUTTON_BASE = cn(
  'relative inline-flex min-h-8 max-w-full items-center justify-center gap-1.5 rounded-ui px-3.5 py-1 text-base font-medium pointer-coarse:min-h-11',
  'outline-none transition-[background-color,filter,transform] duration-150 ease-out',
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover',
  'disabled:cursor-not-allowed disabled:opacity-50',
);

function ButtonFace({ button }: { readonly button: ButtonComponent }) {
  return (
    <>
      {button.emoji ? <ComponentEmojiView emoji={button.emoji} /> : null}
      {button.label === undefined || button.label === '' ? null : (
        <span className="min-w-0 break-words text-left">{button.label}</span>
      )}
    </>
  );
}

/**
 * A link button: out of the app like a message's link (a new tab, without the referrer; the
 * desktop app opens it in the browser), or inside it when it points to the app itself.
 */
function LinkButton({ button }: { readonly button: ButtonComponent & { url: string } }) {
  const router = useRouter();
  const target = new URL(button.url);
  const inside = target.origin === window.location.origin;
  if (button.disabled === true) {
    return (
      <button type="button" disabled className={cn(BUTTON_BASE, BUTTON_STYLE[ButtonStyle.LINK])}>
        <ButtonFace button={button} />
        <ExternalLink aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
      </button>
    );
  }
  return (
    <a
      href={button.url}
      title={button.url}
      {...(inside ? {} : { target: '_blank', rel: 'noopener noreferrer nofollow ugc' })}
      onClick={(event) => {
        if (!inside || event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) {
          return;
        }
        event.preventDefault();
        router.history.push(`${target.pathname}${target.search}${target.hash}`);
      }}
      className={cn(BUTTON_BASE, BUTTON_STYLE[ButtonStyle.LINK], 'active:scale-[0.97]')}
    >
      <ButtonFace button={button} />
      {inside ? null : <ExternalLink aria-hidden="true" className="size-3.5 shrink-0 text-muted" />}
    </a>
  );
}

function ComponentButton({ button }: { readonly button: ButtonComponent }) {
  const { t } = useTranslation('chat');
  const { message, click, busy } = useTree();
  if (button.style === ButtonStyle.LINK && button.url !== undefined) {
    return <LinkButton button={{ ...button, url: button.url }} />;
  }
  const customId = button.customId;
  const pressed = busy && click?.customId === customId;
  return (
    <button
      type="button"
      data-component-button={customId}
      disabled={button.disabled === true}
      // While a press waits, the controls stay focusable (the focus isn't lost) but do nothing.
      aria-disabled={busy || undefined}
      aria-busy={pressed || undefined}
      onClick={() => {
        if (busy || customId === undefined) return;
        pressComponent({
          message,
          customId,
          componentType: ComponentType.BUTTON,
          fallback: t('components.failed'),
        });
      }}
      className={cn(
        BUTTON_BASE,
        BUTTON_STYLE[button.style],
        busy ? 'cursor-progress' : 'active:scale-[0.97]',
      )}
    >
      {/* Hidden with opacity, not `invisible`: the button keeps its accessible name while it waits. */}
      <span className={cn('inline-flex min-w-0 items-center gap-1.5', pressed && 'opacity-0')}>
        <ButtonFace button={button} />
      </span>
      {pressed ? (
        <span className="absolute inset-0 flex items-center justify-center">
          <TypingDots />
        </span>
      ) : null}
    </button>
  );
}

function SelectInRow({ select }: { readonly select: SelectComponent }) {
  const { t } = useTranslation('chat');
  const { message, env, click, busy } = useTree();
  return (
    <ComponentSelect
      select={select}
      env={env}
      disabled={busy}
      pressed={busy && click?.customId === select.customId}
      onSubmit={(values) => {
        pressComponent({
          message,
          customId: select.customId,
          componentType: select.type,
          values,
          fallback: t('components.failed'),
        });
      }}
    />
  );
}

function ActionRow({ row }: { readonly row: ActionRowComponent }) {
  return (
    <div data-component-row="" className="flex flex-wrap items-center gap-2">
      {row.components.map((child, index) =>
        child.type === ComponentType.BUTTON ? (
          <ComponentButton key={child.id ?? index} button={child} />
        ) : (
          <SelectInRow key={child.id ?? index} select={child} />
        ),
      )}
    </div>
  );
}

// --- Media ----------------------------------------------------------------------------------------

/**
 * Covered until clicked (or Enter/Space), like a spoiler in the text: a picture, a file or a whole
 * container the bot marked as such. Uncovered, it stays so (the row's state).
 */
function SpoilerCover({
  spoiler,
  className,
  children,
}: {
  readonly spoiler: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const { t } = useTranslation('chat');
  const [revealed, setRevealed] = useState(false);
  if (!spoiler || revealed) return children;
  return (
    <div data-component-spoiler="" className={cn('relative overflow-hidden', className)}>
      <div aria-hidden="true" inert className="pointer-events-none blur-xl saturate-50 select-none">
        {children}
      </div>
      <button
        type="button"
        aria-label={t('message.spoiler')}
        onClick={() => {
          setRevealed(true);
        }}
        className="absolute inset-0 flex items-center justify-center bg-surface-ground/40 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-hover"
      >
        <span className="rounded-full bg-surface-overlay px-3 py-1 text-sm font-semibold text-primary shadow-overlay">
          {t('components.spoiler')}
        </span>
      </button>
    </div>
  );
}

/** The external pictures' sizes already seen, by URL: their box doesn't change on the way back. */
const naturalSizes = new Map<string, { readonly width: number; readonly height: number }>();

/** What the viewer shows of a piece of media: an attachment, or an external picture as one. */
function viewable(
  media: ResolvedMedia,
  index: number,
  description: string | undefined,
): Attachment {
  if (media.kind === 'attachment') return media.attachment;
  const path = new URL(media.url).pathname;
  const name = path.slice(path.lastIndexOf('/') + 1);
  return {
    id: `external-${String(index)}`,
    filename: description ?? (name === '' ? media.url : decodeURIComponent(name)),
    contentType: 'image/*',
    sizeBytes: 0,
    width: null,
    height: null,
    durationMs: null,
    url: media.src,
    placeholder: null,
  };
}

/** A picture (or a video) of a gallery or a thumbnail, filling its cell; clicked, the viewer. */
function MediaCell({
  media,
  alt,
  fit,
  style,
  className,
  onOpen,
}: {
  readonly media: ResolvedMedia;
  readonly alt: string;
  /** Fill the cell (several in a row, a thumbnail) or keep its shape (alone in its gallery). */
  readonly fit: 'cover' | 'contain';
  readonly style?: CSSProperties | undefined;
  readonly className?: string;
  readonly onOpen: () => void;
}) {
  const { t } = useTranslation('chat');
  const [size, setSize] = useState(() =>
    media.kind === 'external' ? (naturalSizes.get(media.url) ?? null) : null,
  );
  const [broken, setBroken] = useState(false);
  const video = media.kind === 'attachment' && isVideo(media.attachment);
  const src = media.kind === 'attachment' ? media.attachment.url : media.src;
  // Alone in its row and from another site, its shape is only known once it loads: a 16:9 box
  // until then, and its own afterwards (kept for the way back).
  const ownShape =
    fit === 'contain' && media.kind === 'external'
      ? { aspectRatio: size === null ? '16 / 9' : `${String(size.width)} / ${String(size.height)}` }
      : undefined;

  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={alt === '' ? t('components.viewImage') : t('attachments.view', { name: alt })}
      style={{ ...style, ...ownShape }}
      className={cn(
        'group/media relative block min-w-0 cursor-zoom-in overflow-hidden bg-surface-ground outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-hover',
        className,
      )}
    >
      {broken ? null : video ? (
        <video
          src={src}
          preload="metadata"
          muted
          playsInline
          className={cn('size-full', fit === 'cover' ? 'object-cover' : 'object-contain')}
        />
      ) : (
        <img
          src={src}
          alt={alt}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={(event) => {
            if (media.kind !== 'external') return;
            const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
            if (width > 0 && height > 0 && !naturalSizes.has(media.url)) {
              naturalSizes.set(media.url, { width, height });
              setSize({ width, height });
            }
          }}
          onError={() => {
            setBroken(true);
          }}
          className={cn('size-full', fit === 'cover' ? 'object-cover' : 'object-contain')}
        />
      )}
      {video ? (
        <span className="absolute inset-0 flex items-center justify-center">
          <span className="flex size-11 items-center justify-center rounded-full bg-black/60 text-white">
            <Play aria-hidden="true" className="size-5 translate-x-px fill-current" />
          </span>
        </span>
      ) : null}
    </button>
  );
}

/**
 * The shape of each cell by how many share its row: wide, then square-ish. Only a gallery of one
 * keeps its picture's own shape.
 */
const ROW_SHAPE: Readonly<Record<number, string>> = {
  1: 'aspect-video',
  2: 'aspect-[4/3]',
  3: 'aspect-square',
};

function Gallery({ gallery }: { readonly gallery: MediaGalleryComponent }) {
  const { message } = useTree();
  const [open, setOpen] = useState<number | null>(null);
  const items = useMemo(
    () =>
      gallery.items
        .map((item) => ({ item, media: resolveMedia(item.media, message.attachments) }))
        .filter(
          (entry): entry is { item: MediaGalleryItem; media: ResolvedMedia } =>
            entry.media !== null &&
            (entry.media.kind === 'external' ||
              isImage(entry.media.attachment) ||
              isVideo(entry.media.attachment)),
        ),
    [gallery.items, message.attachments],
  );
  if (items.length === 0) return null;
  const forViewer = items.map((entry, index) =>
    viewable(entry.media, index, entry.item.description),
  );
  const rows = galleryRows(items.length);
  let start = 0;

  return (
    <>
      <div
        data-component-gallery={items.length}
        className={cn(
          'flex flex-col gap-1 overflow-hidden rounded-card',
          items.length === 1 ? 'w-fit max-w-full' : GALLERY_WIDTH,
        )}
      >
        {rows.map((count, rowIndex) => {
          const row = items.slice(start, start + count);
          const first = start;
          start += count;
          return (
            <div
              key={rowIndex}
              className="grid gap-1"
              style={{ gridTemplateColumns: `repeat(${String(count)}, minmax(0, 1fr))` }}
            >
              {row.map((entry, i) => {
                const index = first + i;
                const alone = items.length === 1;
                const attachment =
                  entry.media.kind === 'attachment' ? entry.media.attachment : null;
                const box = alone && attachment !== null ? reservedBox(attachment) : undefined;
                return (
                  <SpoilerCover key={index} spoiler={entry.item.spoiler === true}>
                    <MediaCell
                      media={entry.media}
                      alt={entry.item.description ?? attachment?.filename ?? ''}
                      fit={alone ? 'contain' : 'cover'}
                      style={box}
                      className={
                        !alone
                          ? cn('w-full', ROW_SHAPE[count])
                          : box !== undefined
                            ? 'max-w-full'
                            : attachment !== null
                              ? 'aspect-video w-[520px] max-w-full'
                              : 'max-h-[350px] w-[520px] max-w-full'
                      }
                      onOpen={() => {
                        setOpen(index);
                      }}
                    />
                  </SpoilerCover>
                );
              })}
            </div>
          );
        })}
      </div>
      <AttachmentViewer
        attachments={forViewer}
        index={open}
        onIndexChange={setOpen}
        onClose={() => {
          setOpen(null);
        }}
      />
    </>
  );
}

function Thumbnail({ thumbnail }: { readonly thumbnail: ThumbnailComponent }) {
  const { message } = useTree();
  const [open, setOpen] = useState(false);
  const media = resolveMedia(thumbnail.media, message.attachments);
  if (media === null) return null;
  const alt =
    thumbnail.description ?? (media.kind === 'attachment' ? media.attachment.filename : '');
  return (
    <>
      <SpoilerCover spoiler={thumbnail.spoiler === true} className="size-20 shrink-0 rounded-ui">
        <MediaCell
          media={media}
          alt={alt}
          fit="cover"
          className="size-20 shrink-0 rounded-ui outline-1 -outline-offset-1 outline-line"
          onOpen={() => {
            setOpen(true);
          }}
        />
      </SpoilerCover>
      <AttachmentViewer
        attachments={[viewable(media, 0, thumbnail.description)]}
        index={open ? 0 : null}
        onIndexChange={() => undefined}
        onClose={() => {
          setOpen(false);
        }}
      />
    </>
  );
}

function FileBlock({ file }: { readonly file: FileComponent }) {
  const { message } = useTree();
  const media = resolveMedia(file.file, message.attachments);
  if (media?.kind !== 'attachment') return null;
  return (
    <SpoilerCover spoiler={file.spoiler === true} className="w-fit max-w-full rounded-card">
      <div className="-mt-1.5">
        <AttachmentList attachments={[media.attachment]} />
      </div>
    </SpoilerCover>
  );
}

// --- Layout -------------------------------------------------------------------------------------

function TextDisplay({ content }: { readonly content: string }) {
  const { env } = useTree();
  return (
    <div
      data-component-text=""
      className="whitespace-pre-wrap break-words text-message text-primary"
    >
      {env.renderMarkdown(content)}
    </div>
  );
}

function Separator({ separator }: { readonly separator: SeparatorComponent }) {
  const large = separator.spacing === 2;
  return (
    <div
      role={separator.divider === false ? 'presentation' : 'separator'}
      data-component-separator={large ? 'large' : 'small'}
      className={cn(large ? 'py-2' : 'py-0')}
    >
      {separator.divider === false ? null : <div className="h-px bg-line" />}
    </div>
  );
}

function Section({ section }: { readonly section: SectionComponent }) {
  const accessory = section.accessory;
  return (
    <div
      data-component-section=""
      className={cn(
        'flex gap-3',
        accessory.type === ComponentType.BUTTON ? 'items-center' : 'items-start',
      )}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {section.components.map((text, index) => (
          <TextDisplay key={text.id ?? index} content={text.content} />
        ))}
      </div>
      {accessory.type === ComponentType.BUTTON ? (
        <div className="shrink-0">
          <ComponentButton button={accessory} />
        </div>
      ) : (
        <Thumbnail thumbnail={accessory} />
      )}
    </div>
  );
}

type ContainerChild = ContainerComponent['components'][number];

function Container({ container }: { readonly container: ContainerComponent }) {
  const color = container.accentColor ?? null;
  return (
    <SpoilerCover
      spoiler={container.spoiler === true}
      className={cn('rounded-card', CONTAINER_WIDTH)}
    >
      <section
        data-component-container=""
        className={cn(
          'relative overflow-hidden rounded-card bg-surface-raised p-4 shadow-raised',
          CONTAINER_WIDTH,
          color !== null && 'pl-5',
        )}
      >
        {color === null ? null : <Bar color={color} />}
        <Nodes nodes={container.components} />
      </section>
    </SpoilerCover>
  );
}

function Node({ node }: { readonly node: MessageComponent | ContainerChild }) {
  switch (node.type) {
    case ComponentType.ACTION_ROW:
      return <ActionRow row={node} />;
    case ComponentType.TEXT_DISPLAY:
      return <TextDisplay content={node.content} />;
    case ComponentType.SECTION:
      return <Section section={node} />;
    case ComponentType.MEDIA_GALLERY:
      return <Gallery gallery={node} />;
    case ComponentType.FILE:
      return <FileBlock file={node} />;
    case ComponentType.SEPARATOR:
      return <Separator separator={node} />;
    case ComponentType.CONTAINER:
      return <Container container={node} />;
    default:
      return null;
  }
}

/** A list of components, one under the other, 8 px apart (a separator brings its own space). */
function Nodes({ nodes }: { readonly nodes: readonly (MessageComponent | ContainerChild)[] }) {
  return (
    <div className="flex flex-col gap-2">
      {nodes.map((node, index) => (
        <Node key={node.id ?? index} node={node} />
      ))}
    </div>
  );
}

/** Under the components, when the bot didn't answer a press: as a command's row says it. */
function PressFailed({ messageId }: { readonly messageId: string }) {
  const { t } = useTranslation('chat');
  return (
    <div role="status" data-component-failed="" className="flex gap-1.5 text-sm">
      <CircleAlert aria-hidden="true" className="mt-px size-4 shrink-0 text-danger-text" />
      <p className="min-w-0">
        <span className="text-danger-text">{t('commands.row.failed')}</span>{' '}
        <button
          type="button"
          onClick={() => {
            dismissComponentClick(messageId);
          }}
          className="whitespace-nowrap rounded-ui font-medium text-secondary underline-offset-2 outline-none transition-colors duration-150 ease-out hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover"
        >
          {t('commands.row.dismiss')}
        </button>
      </p>
    </div>
  );
}

/**
 * A message's components: the v1 rows under what it says, or the whole v2 message. Only mounted
 * for a message that has them.
 */
export const MessageComponents = memo(function MessageComponents({
  message,
  env,
  className,
}: {
  readonly message: Message;
  readonly env: ComponentsEnvironment;
  readonly className?: string;
}) {
  const click = useComponentClick(message.id);
  const components = message.components ?? [];
  const v2 = isV2Message(message);
  const tree = useMemo<TreeContext>(
    () => ({ message, env, click, busy: click?.phase === 'sending' }),
    [message, env, click],
  );
  if (components.length === 0) return null;
  return (
    <Tree.Provider value={tree}>
      <div
        data-components={v2 ? 'v2' : 'v1'}
        className={cn('flex flex-col gap-2', v2 ? 'pt-0.5' : 'pt-1.5', className)}
      >
        <Nodes
          nodes={
            v2 ? components : components.filter((node) => node.type === ComponentType.ACTION_ROW)
          }
        />
        {click?.phase === 'failed' ? <PressFailed messageId={message.id} /> : null}
      </div>
    </Tree.Provider>
  );
});
