import { describe, expect, it } from 'vitest';

import {
  createPayload,
  deletePayload,
  forkPayload,
  issueCommentPayload,
  issuesPayload,
  pingPayload,
  pullRequestPayload,
  pushPayload,
  releasePayload,
  starPayload,
  watchPayload,
} from './github-webhooks.fixtures.js';
import { GITHUB_PUSH_MAX_COMMITS, githubEventToEmbeds } from './github-webhooks.js';
import { RICH_EMBED_LIMITS, discordEmbedsInputSchema, richEmbedSchema } from './rich-embeds.js';

const AUTHOR = {
  name: 'octocat',
  url: 'https://github.com/octocat',
  iconUrl: 'https://avatars.githubusercontent.com/u/583231?v=4',
};

function only(event: string, payload: unknown) {
  const embeds = githubEventToEmbeds(event, payload);
  expect(embeds).not.toBeNull();
  expect(embeds).toHaveLength(1);
  // Whatever comes out is a valid stored embed, within Discord's caps.
  for (const embed of embeds ?? []) expect(richEmbedSchema.safeParse(embed).success).toBe(true);
  const [embed] = embeds ?? [];
  if (embed === undefined) throw new Error('no embed');
  return embed;
}

describe('push', () => {
  it('lists the commits with their short sha, first line and author', () => {
    const embed = only('push', pushPayload(2));
    expect(embed.title).toBe('[octocat/Hello-World:main] 2 new commits');
    expect(embed.url).toBe(
      'https://github.com/octocat/Hello-World/compare/6113728f27ae...0d1a26e67d8f',
    );
    expect(embed.author).toEqual(AUTHOR);
    const lines = embed.description?.split('\n') ?? [];
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      '[`1a6f3b5`](https://github.com/octocat/Hello-World/commit/1a6f3b5c7d9e1f2a3b4c5d6e7f8a9b0c1d2e3f4a) Fix the thing number 1 - octocat',
    );
  });

  it('one commit, in the singular', () => {
    expect(only('push', pushPayload(1)).title).toBe('[octocat/Hello-World:main] 1 new commit');
  });

  it('at most five commits, and says how many more', () => {
    const embed = only('push', pushPayload(8));
    const lines = embed.description?.split('\n') ?? [];
    expect(lines).toHaveLength(GITHUB_PUSH_MAX_COMMITS + 1);
    expect(lines.at(-1)).toBe('…and 3 more');
    expect(embed.title).toBe('[octocat/Hello-World:main] 8 new commits');
  });

  it('a push without commits (a tag) or that deletes a branch publishes nothing', () => {
    expect(githubEventToEmbeds('push', pushPayload(0))).toBeNull();
    expect(githubEventToEmbeds('push', { ...pushPayload(1), deleted: true })).toBeNull();
  });
});

describe('pull_request', () => {
  it('opened, with its body', () => {
    const embed = only('pull_request', pullRequestPayload('opened'));
    expect(embed.title).toBe(
      '[octocat/Hello-World] Pull request opened: #1347 Amazing new feature',
    );
    expect(embed.url).toBe('https://github.com/octocat/Hello-World/pull/1347');
    expect(embed.description).toBe('Please pull these awesome changes in!');
    expect(embed.color).toBe(0x009800);
  });

  it('closed, merged and reopened, without the body', () => {
    const closed = only('pull_request', pullRequestPayload('closed'));
    expect(closed.title).toContain('Pull request closed: #1347');
    expect(closed.description).toBeUndefined();
    const merged = only('pull_request', pullRequestPayload('closed', true));
    expect(merged.title).toContain('Pull request merged: #1347');
    expect(merged.color).not.toBe(closed.color);
    expect(only('pull_request', pullRequestPayload('reopened')).title).toContain(
      'Pull request reopened',
    );
  });

  it('the other actions publish nothing', () => {
    for (const action of ['synchronize', 'labeled', 'edited', 'review_requested']) {
      expect(githubEventToEmbeds('pull_request', pullRequestPayload(action)), action).toBeNull();
    }
  });
});

describe('issues and comments', () => {
  it('an issue opened, closed or reopened', () => {
    const opened = only('issues', issuesPayload('opened'));
    expect(opened.title).toBe('[octocat/Hello-World] Issue opened: #1347 Found a bug');
    expect(opened.description).toBe("I'm having a problem with this.");
    expect(only('issues', issuesPayload('closed')).title).toContain('Issue closed: #1347');
    expect(only('issues', issuesPayload('reopened')).title).toContain('Issue reopened: #1347');
    expect(githubEventToEmbeds('issues', issuesPayload('labeled'))).toBeNull();
  });

  it('a comment on an issue and on a pull request', () => {
    const onIssue = only('issue_comment', issueCommentPayload(false));
    expect(onIssue.title).toBe('[octocat/Hello-World] New comment on issue #1347: Found a bug');
    expect(onIssue.description).toBe('Me too');
    expect(onIssue.url).toBe('https://github.com/octocat/Hello-World/issues/1347#issuecomment-1');
    expect(only('issue_comment', issueCommentPayload(true)).title).toContain(
      'New comment on pull request #1347',
    );
    expect(
      githubEventToEmbeds('issue_comment', { ...issueCommentPayload(false), action: 'deleted' }),
    ).toBeNull();
  });

  it('a long body is cut', () => {
    const payload = issuesPayload('opened');
    const long = { ...payload, issue: { ...payload.issue, body: 'x'.repeat(5000) } };
    const description = only('issues', long).description ?? '';
    expect(description.length).toBeLessThanOrEqual(500);
    expect(description.endsWith('…')).toBe(true);
  });
});

describe('release, branches and tags, stars and forks', () => {
  it('a release published', () => {
    const embed = only('release', releasePayload('published'));
    expect(embed.title).toBe('[octocat/Hello-World] New release published: v1.0.0');
    expect(embed.url).toBe('https://github.com/octocat/Hello-World/releases/tag/v1.0.0');
    expect(githubEventToEmbeds('release', releasePayload('created'))).toBeNull();
  });

  it('a branch or a tag created or deleted', () => {
    expect(only('create', createPayload('branch', 'feature/x')).title).toBe(
      '[octocat/Hello-World] New branch created: feature/x',
    );
    expect(only('create', createPayload('branch', 'feature/x')).url).toBe(
      'https://github.com/octocat/Hello-World/tree/feature%2Fx',
    );
    expect(only('create', createPayload('tag', 'v2.0.0')).title).toBe(
      '[octocat/Hello-World] New tag created: v2.0.0',
    );
    expect(only('delete', deletePayload('branch', 'old')).title).toBe(
      '[octocat/Hello-World] Branch deleted: old',
    );
    expect(only('delete', deletePayload('tag', 'v0.1')).title).toBe(
      '[octocat/Hello-World] Tag deleted: v0.1',
    );
  });

  it('a star, by its new and its old name, and not when it is removed', () => {
    expect(only('star', starPayload('created')).title).toBe('[octocat/Hello-World] New star added');
    expect(only('watch', watchPayload).title).toBe('[octocat/Hello-World] New star added');
    expect(githubEventToEmbeds('star', starPayload('deleted'))).toBeNull();
  });

  it('a fork', () => {
    const embed = only('fork', forkPayload);
    expect(embed.title).toBe('[octocat/Hello-World] Fork created: hubot/Hello-World');
    expect(embed.url).toBe('https://github.com/hubot/Hello-World');
  });

  it('the ping GitHub sends when the hook is created', () => {
    const embed = only('ping', pingPayload);
    expect(embed.title).toBe('[octocat/Hello-World] GitHub webhook connected');
    expect(embed.description).toContain('Responsive is better than fast.');
  });
});

describe('what is not published', () => {
  it('unknown events, and payloads that are not objects', () => {
    for (const event of ['check_run', 'workflow_run', 'deployment', 'member', '']) {
      expect(githubEventToEmbeds(event, pushPayload(1)), event).toBeNull();
    }
    expect(githubEventToEmbeds('push', null)).toBeNull();
    expect(githubEventToEmbeds('push', [])).toBeNull();
    expect(githubEventToEmbeds('push', 'payload')).toBeNull();
    expect(githubEventToEmbeds('push', {})).toBeNull();
  });

  it('the event name is read without caring about case or spaces', () => {
    expect(githubEventToEmbeds(' Push ', pushPayload(1))).not.toBeNull();
  });
});

describe('what comes from GitHub is someone’s text', () => {
  it('links that are not https on GitHub are not followed', () => {
    const payload = pullRequestPayload('opened');
    const sneaky = {
      ...payload,
      pull_request: { ...payload.pull_request, html_url: 'javascript:alert(1)' },
      sender: { ...payload.sender, avatar_url: 'https://evil.example/a.png' },
    };
    const embed = only('pull_request', sneaky);
    expect(embed.url).toBeUndefined();
    expect(embed.author?.iconUrl).toBeUndefined();
    const elsewhere = {
      ...payload,
      pull_request: { ...payload.pull_request, html_url: 'https://evil.example/pull/1' },
    };
    expect(only('pull_request', elsewhere).url).toBeUndefined();
  });

  it('a huge title stays within the caps', () => {
    const payload = issuesPayload('opened');
    const embed = only('issues', {
      ...payload,
      issue: { ...payload.issue, title: 'x'.repeat(1000) },
    });
    expect(embed.title?.length).toBeLessThanOrEqual(RICH_EMBED_LIMITS.title);
  });

  it('commit messages cannot break out of the markdown link', () => {
    const payload = pushPayload(1);
    const [first] = payload.commits;
    if (first === undefined) throw new Error('no commit');
    const tricky = {
      ...payload,
      commits: [{ ...first, message: 'see [here](javascript:x) `code`' }],
    };
    const description = only('push', tricky).description ?? '';
    expect(description).not.toContain('[here]');
    expect(description).toContain('see here(javascript:x) code');
  });

  it('the embeds fit Discord’s caps all together', () => {
    const embeds = githubEventToEmbeds('push', pushPayload(5)) ?? [];
    const asDiscord = embeds.map((embed) => ({
      title: embed.title,
      description: embed.description,
    }));
    expect(discordEmbedsInputSchema.safeParse(asDiscord).success).toBe(true);
  });
});
