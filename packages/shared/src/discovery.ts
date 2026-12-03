/**
 * Discovery: servers that can be seen without being in them (docs/00, docs/02, discovery).
 *
 * Shared by the API (validating and answering), the web (the page and the server setting)
 * and the staff panel (hiding and featuring). The category list is closed on purpose: a
 * free category fills up with variants of the same thing and stops being useful for
 * filtering. Tags are free, but few and short.
 */
import { z } from 'zod';

/** The categories, in the order they're shown. Their names are translated in each client. */
export const DISCOVERY_CATEGORIES = [
  'gaming',
  'music',
  'entertainment',
  'tech',
  'study',
  'anime',
  'art',
  'community',
] as const;

export type DiscoveryCategory = (typeof DISCOVERY_CATEGORIES)[number];

export const discoveryCategorySchema = z.enum(DISCOVERY_CATEGORIES);

/**
 * How many members are needed to appear. Below that, the setting is saved and the server
 * doesn't appear; as soon as it gets there, it appears on its own (and if it drops, it
 * stops appearing without losing anything).
 */
export const DISCOVERY_MIN_MEMBERS = 10;

export const DISCOVERY_MAX_TAGS = 5;
export const DISCOVERY_DESCRIPTION_MAX_LENGTH = 300;
/** How many servers each Discovery page brings. */
export const DISCOVERY_PAGE_SIZE = 24;
/** How many featured ones are shown at the top at most. */
export const DISCOVERY_MAX_FEATURED = 8;

/**
 * What can't be seen and is used to sneak things in: control characters (except line
 * breaks), zero width and text direction marks. By code point and not inside a regex, so
 * it reads what each range is.
 */
const INVISIBLE_RANGES: readonly (readonly [number, number])[] = [
  [0x00, 0x09],
  [0x0b, 0x1f],
  [0x7f, 0x7f],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2066, 0x2069],
];

function isInvisible(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return INVISIBLE_RANGES.some(([from, to]) => code >= from && code <= to);
}

function clean(text: string): string {
  return text
    .replace(/[\s\S]/gu, (char) => (isInvisible(char) ? '' : char))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** A tag: letters and numbers of any language and dashes, in lower case. */
export const discoveryTagSchema = z
  .string()
  .trim()
  .transform((value) => value.toLowerCase().replace(/^#/, '').replace(/\s+/g, '-'))
  .pipe(
    z
      .string()
      .min(2)
      .max(24)
      .regex(/^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u, { message: 'Invalid tag.' }),
  );

export const discoveryDescriptionSchema = z
  .string()
  .transform(clean)
  .pipe(z.string().min(10).max(DISCOVERY_DESCRIPTION_MAX_LENGTH));

/**
 * What the server setting stores (`PATCH /guilds/:id/discovery`). Turning it on requires
 * the description and the category: without them the card says nothing.
 */
export const updateDiscoverySchema = z
  .object({
    enabled: z.boolean(),
    description: discoveryDescriptionSchema.nullable(),
    category: discoveryCategorySchema.nullable(),
    tags: z
      .array(discoveryTagSchema)
      .max(DISCOVERY_MAX_TAGS)
      // No repeats, in the order they were typed.
      .transform((tags) => [...new Set(tags)]),
  })
  .strict()
  .refine((d) => !d.enabled || (d.description !== null && d.category !== null), {
    message: 'Description and category are required to appear in Discover.',
    path: ['enabled'],
  });

export type UpdateDiscoveryInput = z.input<typeof updateDiscoverySchema>;

/** Why a server that has it on isn't appearing now (or `null` if it is). */
export type DiscoveryHiddenReason =
  'off' | 'tooFewMembers' | 'hiddenByStaff' | 'nsfw' | 'suspended';

/** What whoever manages the server sees in its settings (`GET /guilds/:id/discovery`). */
export interface DiscoverySettings {
  readonly enabled: boolean;
  readonly description: string | null;
  readonly category: DiscoveryCategory | null;
  readonly tags: readonly string[];
  readonly memberCount: number;
  /** The ones that count for the minimum: the members minus the guests (docs/02). */
  readonly registeredMemberCount: number;
  readonly minMembers: number;
  readonly featured: boolean;
  /** Whether it appears right now and, if not, why (the first thing that prevents it). */
  readonly visible: boolean;
  readonly reason: DiscoveryHiddenReason | null;
}

export const DISCOVERY_SORTS = ['members', 'activity'] as const;
export type DiscoverySort = (typeof DISCOVERY_SORTS)[number];

/**
 * The list's cursor: the value it's sorted by and the id, which breaks ties. Opaque to the
 * client, which only returns it as is.
 */
export const discoveryCursorSchema = z.string().regex(/^\d{1,20}\.\d{1,20}$/);

export const discoveryListQuery = z.object({
  q: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((q) => (q === undefined || q === '' ? undefined : q.toLowerCase())),
  category: discoveryCategorySchema.optional(),
  sort: z.enum(DISCOVERY_SORTS).default('members'),
  cursor: discoveryCursorSchema.optional(),
});

export type DiscoveryListQuery = z.infer<typeof discoveryListQuery>;

/** A Discovery card. */
export interface DiscoveryServer {
  readonly id: string;
  readonly name: string;
  readonly iconUrl: string | null;
  /** Only if its tier allows it (docs/06), as in an invite. */
  readonly bannerUrl: string | null;
  readonly description: string;
  readonly category: DiscoveryCategory;
  readonly tags: readonly string[];
  readonly memberCount: number;
  /** Approximate and cached for a minute, like an invite's. */
  readonly onlineCount: number;
  readonly featured: boolean;
}

export interface DiscoveryPage {
  /** Only on the first page without a search or a category: at the top, separately. */
  readonly featured: readonly DiscoveryServer[];
  readonly guilds: readonly DiscoveryServer[];
  readonly nextCursor: string | null;
}

/** The staff panel: hiding takes a reason (it goes to the log); featuring, optional. */
export const hideFromDiscoverySchema = z.object({
  reason: z.string().trim().min(3).max(500),
});

export const featureInDiscoverySchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

/** How a server is doing in Discovery, as seen from the panel. */
export interface AdminDiscovery {
  readonly enabled: boolean;
  readonly description: string | null;
  readonly category: DiscoveryCategory | null;
  readonly tags: readonly string[];
  readonly hiddenAt: string | null;
  readonly featuredAt: string | null;
  readonly visible: boolean;
  readonly reason: DiscoveryHiddenReason | null;
}

export const ADMIN_DISCOVERY_FILTERS = ['listed', 'featured', 'hidden'] as const;
export type AdminDiscoveryFilter = (typeof ADMIN_DISCOVERY_FILTERS)[number];
