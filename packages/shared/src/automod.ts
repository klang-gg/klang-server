/**
 * A server's AutoMod (docs/02, AutoMod; October 2026): the rules, how they're validated
 * and how they're checked against a message.
 *
 * It lives here, and not in the API, for two reasons: the web validates what's typed in
 * Settings with the same schemas, and the matching is pure (no network or database), so it
 * can be tested without starting anything. The API only caches the already compiled rules
 * and applies the actions.
 *
 * **Performance**: this runs on the path of every message of a server with
 * rules. The rules are compiled once (`compileAutomod`), each one's words into an
 * Aho-Corasick automaton, and the text is normalised once per message. With 1 word or with
 * 1000, one pass over the text.
 */
import { z } from 'zod';

import { gifFromMessage } from './gifs.js';
import { MAX_TIMEOUT } from './moderation.js';
import { snowflakeSchema } from './user.js';

// --- Caps (docs/06, AutoMod) ---

/** Rules per server, of every type. */
export const AUTOMOD_MAX_RULES = 10;
/** Words or phrases per rule. */
export const AUTOMOD_MAX_KEYWORDS = 1000;
/** The longest a word or phrase can be (with its asterisks). */
export const AUTOMOD_KEYWORD_MAX_LENGTH = 60;
/** Exceptions per rule. */
export const AUTOMOD_MAX_EXCEPTIONS = 100;
/** Allowed domains in the links rule. */
export const AUTOMOD_MAX_DOMAINS = 100;
export const AUTOMOD_MAX_EXEMPT_ROLES = 20;
export const AUTOMOD_MAX_EXEMPT_CHANNELS = 50;
/** The mention cap that can be set goes from 1 to this (`MAX_MENTIONS`). */
export const AUTOMOD_MAX_MENTIONS = 50;
/** What's stored of what fired (the word, the domain…), for moderators. */
export const AUTOMOD_MATCH_MAX_LENGTH = 100;

// --- Schemas ---

export const automodRuleTypeSchema = z.enum(['keyword', 'links', 'invites', 'mention_spam']);
export type AutomodRuleType = z.infer<typeof automodRuleTypeSchema>;

const NO_CONTROL = /^[^\p{Cc}]*$/u;

/**
 * A word or phrase: with a `*` at the start ("ends with"), at the end ("starts with") or at
 * both ("contains"), and no asterisks inside. It has to carry at least one letter or
 * number: everything else is ignored when comparing (see `normalizeForAutomod`).
 */
const automodKeywordSchema = z
  .string()
  .trim()
  .min(1)
  .max(AUTOMOD_KEYWORD_MAX_LENGTH)
  .regex(NO_CONTROL)
  .refine((text) => /^\*?[^*]+\*?$/u.test(text), {
    message: 'An asterisk only goes at the start or at the end.',
  })
  .refine((text) => normalizedCore(text.replaceAll('*', '')) !== '', {
    message: 'It needs at least one letter or number.',
  });

/**
 * An allowed domain, however the configurer writes it: `YouTube.com`,
 * `https://www.youtube.com/watch`, `*.youtube.com`. Only the name is stored, in lower case,
 * in punycode and without `www.` (it applies to it and its subdomains).
 */
const automodDomainSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .regex(NO_CONTROL)
  .transform((text, ctx) => {
    const domain = normalizeDomain(text);
    if (domain === null) {
      ctx.addIssue({ code: 'custom', message: 'That isn’t a domain.' });
      return z.NEVER;
    }
    return domain;
  });

/**
 * What a rule does when it fires. A list with its `type` (like Discord's AutoMod actions)
 * so that adding one doesn't require migrating anything.
 */
export const automodActionSchema = z.discriminatedUnion('type', [
  /** It isn't published, and the sender sees why. */
  z.strictObject({ type: z.literal('block') }),
  /** A notice in that channel with who, where, which rule and the text. */
  z.strictObject({ type: z.literal('alert'), channelId: snowflakeSchema }),
  /**
   * Time the sender out for that long (docs/04, timeouts), with the same cap as the
   * timeout route (28 days). The system does it: without looking at the hierarchy, like
   * Discord.
   */
  z.strictObject({
    type: z.literal('timeout'),
    durationSeconds: z.number().int().min(1).max(MAX_TIMEOUT),
  }),
]);
export type AutomodAction = z.infer<typeof automodActionSchema>;

const automodActionsSchema = z
  .array(automodActionSchema)
  .min(1)
  .max(3)
  .refine((actions) => new Set(actions.map((a) => a.type)).size === actions.length, {
    message: 'Each action goes once.',
  });

export const keywordRuleConfigSchema = z.strictObject({
  keywords: z.array(automodKeywordSchema).min(1).max(AUTOMOD_MAX_KEYWORDS),
  /** What doesn't count even if it matches: `*gato*` with the exception `gatos`. */
  allow: z.array(automodKeywordSchema).max(AUTOMOD_MAX_EXCEPTIONS).default([]),
});
export const linksRuleConfigSchema = z.strictObject({
  /** Empty: every link. */
  allowedDomains: z.array(automodDomainSchema).max(AUTOMOD_MAX_DOMAINS).default([]),
});
export const invitesRuleConfigSchema = z.strictObject({});
export const mentionSpamRuleConfigSchema = z.strictObject({
  /** It fires with **more** than these distinct mentions in a message. */
  maxMentions: z.number().int().min(1).max(AUTOMOD_MAX_MENTIONS),
});

const commonFields = {
  name: z.string().trim().min(1).max(60).regex(NO_CONTROL),
  enabled: z.boolean().default(true),
  actions: automodActionsSchema,
  exemptRoleIds: z.array(snowflakeSchema).max(AUTOMOD_MAX_EXEMPT_ROLES).default([]),
  exemptChannelIds: z.array(snowflakeSchema).max(AUTOMOD_MAX_EXEMPT_CHANNELS).default([]),
};

/** Creating a rule, or saving it whole when editing it (the type doesn't change). */
export const automodRuleInputSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...commonFields,
    type: z.literal('keyword'),
    config: keywordRuleConfigSchema,
  }),
  z.strictObject({ ...commonFields, type: z.literal('links'), config: linksRuleConfigSchema }),
  z.strictObject({
    ...commonFields,
    type: z.literal('invites'),
    config: invitesRuleConfigSchema,
  }),
  z.strictObject({
    ...commonFields,
    type: z.literal('mention_spam'),
    config: mentionSpamRuleConfigSchema,
  }),
]);
export type AutomodRuleInput = z.input<typeof automodRuleInputSchema>;
export type ValidatedAutomodRule = z.output<typeof automodRuleInputSchema>;

/** `PATCH`: the whole rule, or just turning it on or off (its row's switch). */
export const updateAutomodRuleSchema = z.union([
  automodRuleInputSchema,
  z.strictObject({ enabled: z.boolean() }),
]);

export type AutomodConfig =
  | z.output<typeof keywordRuleConfigSchema>
  | z.output<typeof linksRuleConfigSchema>
  | z.output<typeof invitesRuleConfigSchema>
  | z.output<typeof mentionSpamRuleConfigSchema>;

/**
 * The config of a rule of that type, validated (the database jsonb is checked again on
 * reading it, like the stats dashboards), or null if it isn't valid.
 */
export function parseAutomodConfig(type: AutomodRuleType, value: unknown): AutomodConfig | null {
  const schema = {
    keyword: keywordRuleConfigSchema,
    links: linksRuleConfigSchema,
    invites: invitesRuleConfigSchema,
    mention_spam: mentionSpamRuleConfigSchema,
  }[type];
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** A rule's actions, validated when reading them from the database, or null if they aren't valid. */
export function parseAutomodActions(value: unknown): AutomodAction[] | null {
  const parsed = automodActionsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** A rule as it comes out of the API. */
export const automodRuleSchema = z.object({
  id: snowflakeSchema,
  guildId: snowflakeSchema,
  name: z.string(),
  type: automodRuleTypeSchema,
  enabled: z.boolean(),
  config: z.object({
    keywords: z.array(z.string()).optional(),
    allow: z.array(z.string()).optional(),
    allowedDomains: z.array(z.string()).optional(),
    maxMentions: z.number().int().optional(),
  }),
  actions: z.array(automodActionSchema),
  exemptRoleIds: z.array(snowflakeSchema),
  exemptChannelIds: z.array(snowflakeSchema),
  createdBy: snowflakeSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AutomodRule = z.infer<typeof automodRuleSchema>;

/**
 * What an `automod_alert` message carries (docs/02, `messages.automod`): which rule fired,
 * in which channel, whether it was blocked and what matched (only for moderators).
 */
export const automodAlertSchema = z.object({
  ruleId: snowflakeSchema,
  ruleName: z.string(),
  ruleType: automodRuleTypeSchema,
  channelId: snowflakeSchema,
  blocked: z.boolean(),
  match: z.string().nullable(),
  /**
   * What was checked, if it wasn't a message: `voice_status`, a voice channel's status
   * (docs/05, voice channel status). Without it, a message, as in all earlier alerts.
   */
  source: z.enum(['voice_status']).optional(),
});
export type AutomodAlert = z.infer<typeof automodAlertSchema>;
/** What AutoMod checks: a message, or a voice channel's status. */
export type AutomodSource = 'message' | 'voice_status';

/**
 * The `details.automod` of a `4020` (`AUTOMOD_BLOCKED`): which rule stopped it, to tell the
 * writer. Never the word: see docs/02, AutoMod actions.
 */
export const automodBlockSchema = z.object({
  ruleId: snowflakeSchema,
  ruleName: z.string(),
  ruleType: automodRuleTypeSchema,
  maxMentions: z.number().int().optional(),
});
export type AutomodBlock = z.infer<typeof automodBlockSchema>;

/** The block of an API error (`details.automod`), or null if it isn't one. */
export function parseAutomodBlock(details: unknown): AutomodBlock | null {
  if (!details || typeof details !== 'object' || !('automod' in details)) return null;
  const parsed = automodBlockSchema.safeParse(details.automod);
  return parsed.success ? parsed.data : null;
}

// --- Normalising ---

const MARKS = /\p{M}+/gu;
const NON_WORD = /[^\p{L}\p{N}]+/gu;

/** The text without accents, in lower case and with one space between words. */
function normalizedCore(text: string): string {
  return (
    text
      .normalize('NFKD')
      .replaceAll(MARKS, '')
      .toLowerCase()
      // Turkish dotless ı: "BAĞIR" in lower case gives "bagir", and "bağır" has to be the same.
      .replaceAll('ı', 'i')
      .replaceAll(NON_WORD, ' ')
      .trim()
  );
}

/**
 * How a text is compared with the words: NFKD (the full-width ｆ is an f, the ﬁ ligature is
 * two letters), without diacritics (`canción` is `cancion`), in lower case, and everything
 * that isn't a letter or a number becomes **one** space, with one before and one after.
 * That way `¡Hola, QUÉ tal!` becomes `" hola que tal "`, and a whole word is searching for
 * `" que "`.
 */
export function normalizeForAutomod(text: string): string {
  const core = normalizedCore(text);
  return core === '' ? ' ' : ` ${core} `;
}

/**
 * The piece searched for a word of the list (see above), or null if nothing is left:
 * `palabra` → `" palabra "`, `palabra*` → `" palabra"`, `*palabra` → `"palabra "`,
 * `*palabra*` → `"palabra"`.
 */
export function automodPattern(input: string): string | null {
  const text = input.trim();
  const endsWith = text.startsWith('*');
  const startsWith = text.length > 1 && text.endsWith('*');
  const core = normalizedCore(text.replaceAll('*', ''));
  if (core === '') return null;
  return `${endsWith ? '' : ' '}${core}${startsWith ? '' : ' '}`;
}

/**
 * A domain as it's stored (or null if it isn't one): only the name, in lower case and
 * punycode (what `URL` gives), without `www.` or `*.` in front nor a trailing dot.
 */
export function normalizeDomain(text: string): string | null {
  let raw = text.trim().toLowerCase();
  raw = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^\*\./, '');
  const cut = raw.search(/[/?#]/);
  if (cut >= 0) raw = raw.slice(0, cut);
  if (raw === '' || /[\s@\\]/.test(raw)) return null;
  let host: string;
  try {
    host = new URL(`http://${raw}`).hostname;
  } catch {
    return null;
  }
  host = host.replace(/\.$/, '').replace(/^www\./, '');
  // A name with a dot: "localhost" or "com" alone aren't a domain to allow.
  if (!host.includes('.') || host.startsWith('.') || host.includes('..')) return null;
  return host;
}

// --- Aho-Corasick ---

/**
 * An Aho-Corasick automaton: it searches all the words at once, in one pass over the text,
 * whether given one or a thousand. Over UTF-16 units, which works because the words and the
 * text are normalised the same way.
 */
class Automaton {
  private readonly children: Map<number, number>[] = [new Map<number, number>()];
  private readonly fail: number[] = [0];
  /** The words that end exactly at each node. */
  private readonly outputs: number[][] = [[]];
  /** The closest node along the failure chain that has words of its own (or -1). */
  private readonly nextWithOutput: number[] = [-1];

  constructor(readonly patterns: readonly string[]) {
    for (const [index, pattern] of patterns.entries()) {
      let node = 0;
      for (let i = 0; i < pattern.length; i++) {
        const c = pattern.charCodeAt(i);
        let child = this.children[node]?.get(c);
        if (child === undefined) {
          child = this.children.length;
          this.children.push(new Map<number, number>());
          this.fail.push(0);
          this.outputs.push([]);
          this.nextWithOutput.push(-1);
          this.children[node]?.set(c, child);
        }
        node = child;
      }
      this.outputs[node]?.push(index);
    }

    // The failure links, breadth-first: each node's is the longest proper suffix that is
    // also a prefix of some word.
    const queue: number[] = [];
    for (const child of this.children[0]?.values() ?? []) queue.push(child);
    // `for…of` over the queue also follows what's added to it while it's walked.
    for (const node of queue) {
      for (const [c, child] of this.children[node] ?? []) {
        let f = this.fail[node] ?? 0;
        while (f !== 0 && !this.children[f]?.has(c)) f = this.fail[f] ?? 0;
        const target = this.children[f]?.get(c);
        const fail = target !== undefined && target !== child ? target : 0;
        this.fail[child] = fail;
        this.nextWithOutput[child] =
          (this.outputs[fail]?.length ?? 0) > 0 ? fail : (this.nextWithOutput[fail] ?? -1);
        queue.push(child);
      }
    }
  }

  /** Each match, in order: which word and where it ends (exclusive). */
  *search(text: string): Generator<{ readonly pattern: number; readonly end: number }> {
    let node = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      while (node !== 0 && !this.children[node]?.has(c)) node = this.fail[node] ?? 0;
      node = this.children[node]?.get(c) ?? 0;
      for (let output = node; output > 0; output = this.nextWithOutput[output] ?? -1) {
        for (const pattern of this.outputs[output] ?? []) yield { pattern, end: i + 1 };
      }
    }
  }
}

// --- Compiling and checking ---

/** What's needed of a rule to compile it (the database row, already read). */
export interface AutomodRuleToCompile {
  readonly id: string;
  readonly name: string;
  readonly type: AutomodRuleType;
  readonly enabled: boolean;
  readonly config: AutomodConfig;
  readonly actions: readonly AutomodAction[];
  readonly exemptRoleIds: readonly string[];
  readonly exemptChannelIds: readonly string[];
}

interface CommonCompiled {
  readonly id: string;
  readonly name: string;
  readonly actions: readonly AutomodAction[];
  readonly exemptRoles: ReadonlySet<string>;
  readonly exemptChannels: ReadonlySet<string>;
}

/** A rule ready to check messages. */
export type CompiledAutomodRule = CommonCompiled &
  (
    | {
        readonly type: 'keyword';
        readonly keywords: Automaton;
        /** What's shown of each pattern: the word as the configurer wrote it. */
        readonly originals: readonly string[];
        readonly exceptions: Automaton | null;
      }
    | { readonly type: 'links'; readonly domains: readonly string[] }
    | { readonly type: 'invites' }
    | { readonly type: 'mention_spam'; readonly maxMentions: number }
  );

export interface CompiledAutomod {
  /** Only the enabled ones, in creation order. */
  readonly rules: readonly CompiledAutomodRule[];
  /** The web's own hosts (`WEB_ORIGIN`'s): their links aren't "links". */
  readonly ownHosts: ReadonlySet<string>;
  /** Klang invites from any of those hosts. */
  readonly klangInvitePattern: RegExp | null;
}

export const EMPTY_AUTOMOD: CompiledAutomod = {
  rules: [],
  ownHosts: new Set(),
  klangInvitePattern: null,
};

function escapeRegex(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Compiles a server's rules. Disabled ones and the ones that leave nothing to search for (a
 * word list that ends up empty once normalised) are left out.
 *
 * `ownOrigins` are the web's (`WEB_ORIGIN`): Klang invites come from there, and their links
 * don't count as links.
 */
export function compileAutomod(
  rules: readonly AutomodRuleToCompile[],
  ownOrigins: readonly string[],
): CompiledAutomod {
  const ownHosts = new Set<string>();
  for (const origin of ownOrigins) {
    try {
      ownHosts.add(new URL(origin).host.toLowerCase());
    } catch {
      // A badly written origin doesn't break AutoMod: it's ignored.
    }
  }
  const compiled: CompiledAutomodRule[] = [];
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const common: CommonCompiled = {
      id: rule.id,
      name: rule.name,
      actions: rule.actions,
      exemptRoles: new Set(rule.exemptRoleIds),
      exemptChannels: new Set(rule.exemptChannelIds),
    };
    const config = rule.config as Record<string, unknown>;
    if (rule.type === 'keyword') {
      const originals: string[] = [];
      const patterns: string[] = [];
      const seen = new Set<string>();
      for (const word of asStrings(config['keywords'])) {
        const pattern = automodPattern(word);
        if (pattern === null || seen.has(pattern)) continue;
        seen.add(pattern);
        patterns.push(pattern);
        originals.push(word);
      }
      if (patterns.length === 0) continue;
      const exceptions = asStrings(config['allow'])
        .map(automodPattern)
        .filter((pattern) => pattern !== null);
      compiled.push({
        ...common,
        type: 'keyword',
        keywords: new Automaton(patterns),
        originals,
        exceptions: exceptions.length === 0 ? null : new Automaton(exceptions),
      });
    } else if (rule.type === 'links') {
      const domains = asStrings(config['allowedDomains'])
        .map(normalizeDomain)
        .filter((d) => d !== null);
      compiled.push({ ...common, type: 'links', domains });
    } else if (rule.type === 'invites') {
      compiled.push({ ...common, type: 'invites' });
    } else {
      const max = config['maxMentions'];
      if (typeof max !== 'number') continue;
      compiled.push({ ...common, type: 'mention_spam', maxMentions: max });
    }
  }

  // The code, up to 32: the Tier 2 custom invite (`enlace-personalizado.ts`).
  const hosts = [...ownHosts];
  const klangInvite =
    hosts.length === 0
      ? null
      : new RegExp(
          `(?:^|[^\\p{L}\\p{N}.-])(?:https?:\\/\\/)?(?:${hosts.map(escapeRegex).join('|')})\\/(?:invite|invitacion)\\/([A-Za-z0-9-]{1,32})`,
          'giu',
        );
  return { rules: compiled, ownHosts, klangInvitePattern: klangInvite };
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** Where it's written and by whom: it decides each rule's exemptions. */
export interface AutomodContext {
  readonly channelId: string;
  /** The channel's category: exempting a category exempts its channels. */
  readonly parentId: string | null;
  readonly roleIds: readonly string[];
}

/** A rule that has fired. */
export interface AutomodMatch {
  readonly rule: CompiledAutomodRule;
  /** What matched (the list word, the domain, the invite, the number of mentions). */
  readonly match: string;
  /**
   * Only for invites, if they're only Klang ones: their codes. It fires if any isn't from
   * this server, and the API checks that (in `invites`); without this, an invite to the
   * server itself would be blocked.
   */
  readonly klangInviteCodes?: readonly string[];
}

function isExempt(rule: CompiledAutomodRule, ctx: AutomodContext): boolean {
  if (rule.exemptChannels.has(ctx.channelId)) return true;
  if (ctx.parentId !== null && rule.exemptChannels.has(ctx.parentId)) return true;
  return ctx.roleIds.some((id) => rule.exemptRoles.has(id));
}

/**
 * The rules a message triggers, in order. Empty if none fires (the normal case). The caller
 * has already left out the owner and the administrators.
 */
export function checkWithAutomod(
  automod: CompiledAutomod,
  content: string,
  ctx: AutomodContext,
): AutomodMatch[] {
  const matches: AutomodMatch[] = [];
  // What costs something is computed the first time a rule asks for it, and once.
  let normalized: string | null = null;
  let links: URL[] | null = null;

  for (const rule of automod.rules) {
    if (isExempt(rule, ctx)) continue;
    switch (rule.type) {
      case 'keyword': {
        normalized ??= normalizeForAutomod(content);
        const word = forbiddenWord(rule, normalized);
        if (word !== null) matches.push({ rule, match: word });
        break;
      }
      case 'links': {
        links ??= linksIn(content);
        const host = disallowedLink(links, rule.domains, automod.ownHosts);
        if (host !== null) matches.push({ rule, match: host });
        break;
      }
      case 'invites': {
        const discord = discordInvite(content);
        if (discord !== null) {
          matches.push({ rule, match: discord });
          break;
        }
        const klang = klangInvitesIn(automod, content);
        if (klang.length > 0) {
          matches.push({ rule, match: klang[0] ?? '', klangInviteCodes: klang });
        }
        break;
      }
      case 'mention_spam': {
        const count = distinctMentionCount(content);
        if (count > rule.maxMentions) matches.push({ rule, match: String(count) });
        break;
      }
    }
  }
  return matches;
}

/** The first list word that matches outside an exception, or null. */
function forbiddenWord(
  rule: Extract<CompiledAutomodRule, { type: 'keyword' }>,
  normalized: string,
): string | null {
  let exceptions: [number, number][] | null = null;
  for (const { pattern, end } of rule.keywords.search(normalized)) {
    const start = end - (rule.keywords.patterns[pattern]?.length ?? 0);
    if (rule.exceptions !== null) {
      exceptions ??= [...rule.exceptions.search(normalized)].map(({ pattern: p, end: f }) => [
        f - (rule.exceptions?.patterns[p]?.length ?? 0),
        f,
      ]);
      if (exceptions.some(([from, to]) => from <= start && end <= to)) continue;
    }
    return (rule.originals[pattern] ?? '').slice(0, AUTOMOD_MATCH_MAX_LENGTH);
  }
  return null;
}

/**
 * A link is `http(s)://…` or `www.…`, which is what the web paints as a link (or what anyone
 * recognises as one). It ends where the attached text ends.
 */
const LINK = /(?:\bhttps?:\/\/|\bwww\.)[^\s<>]+/giu;
const TRAILING_PUNCTUATION = /[.,:;!?'"*_~|)\]}>]+$/u;

function linksIn(content: string): URL[] {
  if (!/https?:\/\/|www\./i.test(content)) return [];
  // A KLIPY GIF shows as a GIF, not as a link: it doesn't count.
  if (gifFromMessage(content) !== null) return [];
  const urls: URL[] = [];
  for (const match of content.matchAll(LINK)) {
    const text = match[0].replace(TRAILING_PUNCTUATION, '');
    const withScheme = /^https?:\/\//i.test(text) ? text : `http://${text}`;
    try {
      const url = new URL(withScheme);
      if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '') {
        urls.push(url);
      }
    } catch {
      // It isn't a URL a browser would open: it isn't a link.
    }
  }
  return urls;
}

/** The host of the first link that isn't allowed, or null. */
function disallowedLink(
  links: readonly URL[],
  domains: readonly string[],
  ownHosts: ReadonlySet<string>,
): string | null {
  for (const url of links) {
    if (ownHosts.has(url.host.toLowerCase())) continue;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (domains.some((d) => host === d || host.endsWith(`.${d}`))) continue;
    return host.slice(0, AUTOMOD_MATCH_MAX_LENGTH);
  }
  return null;
}

/**
 * Discord invites, with or without `https://`, `www.` and its other clients (`ptb.`,
 * `canary.`): `discord.gg/x`, `discord.com/invite/x`, `discordapp.com/invite/x`.
 */
const DISCORD_INVITE =
  /(?:^|[^\p{L}\p{N}.-])((?:https?:\/\/)?(?:(?:www|ptb|canary)\.)?(?:discord(?:app)?\.com\/invite|discord\.gg)\/[a-z0-9-]{2,64})/iu;

function discordInvite(content: string): string | null {
  if (!/discord/i.test(content)) return null;
  return DISCORD_INVITE.exec(content)?.[1]?.slice(0, AUTOMOD_MATCH_MAX_LENGTH) ?? null;
}

function klangInvitesIn(automod: CompiledAutomod, content: string): string[] {
  const pattern = automod.klangInvitePattern;
  if (pattern === null || !/\/invit/i.test(content)) return [];
  const codes: string[] = [];
  for (const match of content.matchAll(pattern)) {
    const code = match[1];
    if (code !== undefined && !codes.includes(code)) codes.push(code);
    if (codes.length >= 10) break;
  }
  return codes;
}

const USER = /<@(\d{1,20})>/g;
const ROLE = /<@&(\d{1,20})>/g;
/**
 * `@everyone` as a standalone word, as in `parseMentions`. Klang has no `@here`: it's plain
 * text that notifies nobody, so it doesn't count either.
 */
const EVERYONE = /(?:^|[^\w@.])@everyone(?!\w)/;

/**
 * Distinct people and roles mentioned, plus one for `@everyone` if present. Outside code,
 * which notifies nobody.
 */
export function distinctMentionCount(content: string): number {
  if (!content.includes('@')) return 0;
  const withoutCode = content.replaceAll(/```[\s\S]*?```/g, ' ').replaceAll(/`[^`\n]*`/g, ' ');
  const users = new Set([...withoutCode.matchAll(USER)].map((m) => m[1]));
  const roles = new Set([...withoutCode.matchAll(ROLE)].map((m) => m[1]));
  return users.size + roles.size + (EVERYONE.test(withoutCode) ? 1 : 0);
}
