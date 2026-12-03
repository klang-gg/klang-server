/**
 * GitHub's events as rich embeds (Klang 0.0.23, docs/02, incoming webhooks: GitHub).
 *
 * `POST /api/webhooks/:id/:token/github` takes what GitHub sends (the `X-GitHub-Event`
 * header and its JSON) and publishes it as a webhook message, like Discord's `/github`. The
 * translation is pure, so it's tested with real payloads and without starting anything.
 *
 * What's translated: `push` (up to 5 commits), `pull_request` (opened, closed, merged,
 * reopened), `issues` (opened, closed, reopened), `issue_comment` (created), `release`
 * (published), `create` and `delete` (branches and tags), `star` / `watch`, `fork` and `ping`
 * (GitHub's test when the hook is created). Anything else is `null`: accepted with a 204 and
 * nothing is published.
 *
 * The texts are in English, like Discord's: the message is one for the whole channel, not
 * for a person, and the names in it (branches, commits) are already in whatever language
 * the repository uses. Everything GitHub sends is someone's text: it's capped and its links
 * only go out if they're `https` on GitHub.
 */
import { RICH_EMBED_LIMITS, type RichEmbed } from './rich-embeds.js';

/** The commits a `push` lists, like Discord. */
export const GITHUB_PUSH_MAX_COMMITS = 5;

/** GitHub's colours, as Discord paints them. */
const COLOR = {
  push: 0x7289da,
  opened: 0x009800,
  closed: 0xc03030,
  merged: 0x6f42c1,
  comment: 0xe68d60,
  release: 0x2fa44f,
  neutral: 0x24292f,
} as const;

/** How long a body (a pull request's, an issue's, a comment's) can be in the embed. */
const BODY_EXCERPT = 500;

type Json = Readonly<Record<string, unknown>>;

function object(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function int(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

function cut(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** Only links to GitHub, and only `https`: whatever else the payload says, it isn't followed. */
function githubUrl(value: unknown): string | null {
  const raw = text(value);
  if (raw === null) return null;
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:') return null;
    if (
      host !== 'github.com' &&
      !host.endsWith('.github.com') &&
      !host.endsWith('.githubusercontent.com')
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

/** The sender as the embed's author: their login, their profile and their avatar. */
function authorOf(payload: Json): Pick<RichEmbed, 'author'> {
  const sender = object(payload['sender']);
  const login = text(sender?.['login']);
  if (sender === null || login === null) return {};
  const url = githubUrl(sender['html_url']);
  const iconUrl = githubUrl(sender['avatar_url']);
  return {
    author: {
      name: cut(login, RICH_EMBED_LIMITS.author),
      ...(url === null ? {} : { url }),
      ...(iconUrl === null ? {} : { iconUrl }),
    },
  };
}

function repositoryName(payload: Json): string {
  return text(object(payload['repository'])?.['full_name']) ?? 'repository';
}

/** A ref without its prefix: `refs/heads/main` is `main`, `refs/tags/v1` is `v1`. */
function shortRef(ref: string): string {
  return ref.replace(/^refs\/(?:heads|tags)\//, '');
}

/** The first line of a commit message: the rest is the body. */
function firstLine(message: string): string {
  return message.split('\n', 1)[0] ?? '';
}

/** Square brackets and backticks out of what goes inside a markdown link or code span. */
function inline(value: string): string {
  return value.replace(/[[\]`]/g, '');
}

function embed(parts: RichEmbed): RichEmbed {
  const out: RichEmbed = { ...parts };
  if (out.title !== undefined) out.title = cut(out.title, RICH_EMBED_LIMITS.title);
  if (out.description !== undefined) {
    out.description = cut(out.description, RICH_EMBED_LIMITS.description);
  }
  return out;
}

function withUrl(url: string | null): { url: string } | Record<string, never> {
  return url === null ? {} : { url };
}

function push(payload: Json): RichEmbed[] | null {
  const ref = text(payload['ref']);
  const commits = Array.isArray(payload['commits']) ? payload['commits'] : [];
  // A branch deleted by a push (`deleted`) or a push without commits (a tag) says nothing:
  // `create` and `delete` already tell it.
  if (ref === null || commits.length === 0 || payload['deleted'] === true) return null;
  const branch = shortRef(ref);
  const lines = commits.slice(0, GITHUB_PUSH_MAX_COMMITS).flatMap((raw) => {
    const commit = object(raw);
    const id = text(commit?.['id']);
    if (commit === null || id === null) return [];
    const message = inline(cut(firstLine(text(commit['message']) ?? ''), 80));
    const author =
      text(object(commit['author'])?.['username']) ?? text(object(commit['author'])?.['name']);
    const url = githubUrl(commit['url']);
    const sha = `\`${id.slice(0, 7)}\``;
    return [
      `${url === null ? sha : `[${sha}](${url})`} ${message}${author === null ? '' : ` - ${inline(author)}`}`,
    ];
  });
  const count = commits.length;
  return [
    embed({
      title: `[${repositoryName(payload)}:${branch}] ${String(count)} new commit${count === 1 ? '' : 's'}`,
      ...withUrl(githubUrl(payload['compare'])),
      description:
        lines.join('\n') +
        (count > GITHUB_PUSH_MAX_COMMITS
          ? `\n…and ${String(count - GITHUB_PUSH_MAX_COMMITS)} more`
          : ''),
      color: COLOR.push,
      ...authorOf(payload),
    }),
  ];
}

function pullRequest(payload: Json): RichEmbed[] | null {
  const action = text(payload['action']);
  const pr = object(payload['pull_request']);
  if (pr === null) return null;
  const merged = pr['merged'] === true;
  const state =
    action === 'opened'
      ? { word: 'opened', color: COLOR.opened }
      : action === 'reopened'
        ? { word: 'reopened', color: COLOR.opened }
        : action === 'closed'
          ? merged
            ? { word: 'merged', color: COLOR.merged }
            : { word: 'closed', color: COLOR.closed }
          : null;
  if (state === null) return null;
  const number = int(pr['number']) ?? int(payload['number']);
  const title = text(pr['title']) ?? '';
  const body = text(pr['body']);
  return [
    embed({
      title: `[${repositoryName(payload)}] Pull request ${state.word}: #${String(number ?? '?')} ${title}`,
      ...withUrl(githubUrl(pr['html_url'])),
      ...(action === 'opened' && body !== null ? { description: cut(body, BODY_EXCERPT) } : {}),
      color: state.color,
      ...authorOf(payload),
    }),
  ];
}

function issues(payload: Json): RichEmbed[] | null {
  const action = text(payload['action']);
  const issue = object(payload['issue']);
  if (issue === null) return null;
  const color =
    action === 'opened' || action === 'reopened'
      ? COLOR.opened
      : action === 'closed'
        ? COLOR.closed
        : null;
  if (color === null || action === null) return null;
  const body = text(issue['body']);
  return [
    embed({
      title: `[${repositoryName(payload)}] Issue ${action}: #${String(int(issue['number']) ?? '?')} ${text(issue['title']) ?? ''}`,
      ...withUrl(githubUrl(issue['html_url'])),
      ...(action === 'opened' && body !== null ? { description: cut(body, BODY_EXCERPT) } : {}),
      color,
      ...authorOf(payload),
    }),
  ];
}

function issueComment(payload: Json): RichEmbed[] | null {
  if (text(payload['action']) !== 'created') return null;
  const issue = object(payload['issue']);
  const comment = object(payload['comment']);
  if (issue === null || comment === null) return null;
  // A comment on a pull request comes as an `issue_comment` too, with `issue.pull_request`.
  const kind = object(issue['pull_request']) === null ? 'issue' : 'pull request';
  return [
    embed({
      title: `[${repositoryName(payload)}] New comment on ${kind} #${String(int(issue['number']) ?? '?')}: ${text(issue['title']) ?? ''}`,
      ...withUrl(githubUrl(comment['html_url'])),
      description: cut(text(comment['body']) ?? '', BODY_EXCERPT),
      color: COLOR.comment,
      ...authorOf(payload),
    }),
  ];
}

function release(payload: Json): RichEmbed[] | null {
  if (text(payload['action']) !== 'published') return null;
  const data = object(payload['release']);
  if (data === null) return null;
  const tag = text(data['tag_name']) ?? '';
  const name = text(data['name']);
  const body = text(data['body']);
  return [
    embed({
      title: `[${repositoryName(payload)}] New release published: ${name ?? tag}`,
      ...withUrl(githubUrl(data['html_url'])),
      ...(body === null ? {} : { description: cut(body, BODY_EXCERPT) }),
      color: COLOR.release,
      ...authorOf(payload),
    }),
  ];
}

function createOrDelete(payload: Json, created: boolean): RichEmbed[] | null {
  const refType = text(payload['ref_type']);
  const ref = text(payload['ref']);
  if (ref === null || (refType !== 'branch' && refType !== 'tag')) return null;
  const what = refType === 'branch' ? 'branch' : 'tag';
  const repository = object(payload['repository']);
  const repoUrl = githubUrl(repository?.['html_url']);
  const url =
    created && repoUrl !== null ? `${repoUrl}/tree/${encodeURIComponent(shortRef(ref))}` : null;
  return [
    embed({
      title: created
        ? `[${repositoryName(payload)}] New ${what} created: ${shortRef(ref)}`
        : `[${repositoryName(payload)}] ${what === 'branch' ? 'Branch' : 'Tag'} deleted: ${shortRef(ref)}`,
      ...withUrl(url),
      color: created ? COLOR.opened : COLOR.neutral,
      ...authorOf(payload),
    }),
  ];
}

function star(payload: Json): RichEmbed[] | null {
  // `watch` (started) is the old name of starring; `star` (created) the new one. Removing a
  // star isn't news.
  const action = text(payload['action']);
  if (action !== 'started' && action !== 'created') return null;
  const repository = object(payload['repository']);
  const stars = int(repository?.['stargazers_count']);
  return [
    embed({
      title: `[${repositoryName(payload)}] New star added`,
      ...withUrl(githubUrl(repository?.['html_url'])),
      ...(stars === null ? {} : { description: `${String(stars)} stars in total` }),
      color: COLOR.neutral,
      ...authorOf(payload),
    }),
  ];
}

function fork(payload: Json): RichEmbed[] | null {
  const forkee = object(payload['forkee']);
  const name = text(forkee?.['full_name']);
  if (forkee === null || name === null) return null;
  return [
    embed({
      title: `[${repositoryName(payload)}] Fork created: ${name}`,
      ...withUrl(githubUrl(forkee['html_url'])),
      color: COLOR.neutral,
      ...authorOf(payload),
    }),
  ];
}

function ping(payload: Json): RichEmbed[] {
  const zen = text(payload['zen']);
  const repository = object(payload['repository']);
  const where =
    repository === null
      ? (text(object(payload['organization'])?.['login']) ?? 'GitHub')
      : repositoryName(payload);
  return [
    embed({
      title: `[${where}] GitHub webhook connected`,
      ...withUrl(githubUrl(repository?.['html_url'])),
      description:
        zen === null
          ? 'GitHub can now post here.'
          : `GitHub can now post here.\n> ${inline(cut(zen, 200))}`,
      color: COLOR.neutral,
      ...authorOf(payload),
    }),
  ];
}

/**
 * A GitHub event as the embeds of a message, or `null` if it isn't one Klang publishes
 * (the route answers 204 and publishes nothing). Never throws: a payload missing what's
 * expected is `null` too.
 */
export function githubEventToEmbeds(event: string, raw: unknown): RichEmbed[] | null {
  const payload = object(raw);
  if (payload === null) return null;
  return translate(event.trim().toLowerCase(), payload);
}

function translate(event: string, payload: Json): RichEmbed[] | null {
  switch (event) {
    case 'push':
      return push(payload);
    case 'pull_request':
      return pullRequest(payload);
    case 'issues':
      return issues(payload);
    case 'issue_comment':
      return issueComment(payload);
    case 'release':
      return release(payload);
    case 'create':
      return createOrDelete(payload, true);
    case 'delete':
      return createOrDelete(payload, false);
    case 'star':
    case 'watch':
      return star(payload);
    case 'fork':
      return fork(payload);
    case 'ping':
      return ping(payload);
    default:
      return null;
  }
}
