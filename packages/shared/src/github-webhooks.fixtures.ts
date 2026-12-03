/**
 * GitHub webhook payloads for the translator's tests, shaped like the ones GitHub sends
 * (docs.github.com, "Webhook events and payloads"): the real field names and nesting, with
 * the fields the translator doesn't read trimmed to keep the file short.
 */
const sender = {
  login: 'octocat',
  id: 583231,
  node_id: 'MDQ6VXNlcjU4MzIzMQ==',
  avatar_url: 'https://avatars.githubusercontent.com/u/583231?v=4',
  html_url: 'https://github.com/octocat',
  type: 'User',
  site_admin: false,
};

const repository = {
  id: 1296269,
  node_id: 'MDEwOlJlcG9zaXRvcnkxMjk2MjY5',
  name: 'Hello-World',
  full_name: 'octocat/Hello-World',
  private: false,
  owner: sender,
  html_url: 'https://github.com/octocat/Hello-World',
  description: 'This your first repo!',
  fork: false,
  url: 'https://api.github.com/repos/octocat/Hello-World',
  default_branch: 'main',
  stargazers_count: 80,
  watchers_count: 80,
  forks_count: 9,
};

function commit(n: number) {
  const id = `${String(n)}a6f3b5c7d9e1f2a3b4c5d6e7f8a9b0c1d2e3f4a`.slice(0, 40);
  return {
    id,
    tree_id: 'f9d2a07e9488b91af2641b26b9407fe22a451433',
    distinct: true,
    message: `Fix the thing number ${String(n)}\n\nA longer explanation of what changed.`,
    timestamp: '2026-11-08T10:15:00+01:00',
    url: `https://github.com/octocat/Hello-World/commit/${id}`,
    author: { name: 'The Octocat', email: 'octocat@github.com', username: 'octocat' },
    committer: { name: 'GitHub', email: 'noreply@github.com', username: 'web-flow' },
    added: [],
    removed: [],
    modified: ['README.md'],
  };
}

export const pushPayload = (commits: number) => ({
  ref: 'refs/heads/main',
  before: '6113728f27ae82c7b1a177c8d03f9e96e0adf246',
  after: '0d1a26e67d8f5eaf1f6ba5c57fc3c7d91ac0fd1c',
  repository,
  pusher: { name: 'octocat', email: 'octocat@github.com' },
  sender,
  created: false,
  deleted: false,
  forced: false,
  base_ref: null,
  compare: 'https://github.com/octocat/Hello-World/compare/6113728f27ae...0d1a26e67d8f',
  commits: Array.from({ length: commits }, (_, i) => commit(i + 1)),
  head_commit: commit(commits),
});

const pullRequest = {
  url: 'https://api.github.com/repos/octocat/Hello-World/pulls/1347',
  id: 1,
  html_url: 'https://github.com/octocat/Hello-World/pull/1347',
  number: 1347,
  state: 'open',
  locked: false,
  title: 'Amazing new feature',
  user: sender,
  body: 'Please pull these awesome changes in!',
  created_at: '2026-11-08T09:00:00Z',
  merged: false,
  merged_at: null,
  head: {
    label: 'octocat:new-topic',
    ref: 'new-topic',
    sha: '6dcb09b5b57875f334f61aebed695e2e4193db5e',
  },
  base: { label: 'octocat:main', ref: 'main', sha: '6dcb09b5b57875f334f61aebed695e2e4193db5e' },
};

export const pullRequestPayload = (action: string, merged = false) => ({
  action,
  number: 1347,
  pull_request: { ...pullRequest, state: action === 'closed' ? 'closed' : 'open', merged },
  repository,
  sender,
});

const issue = {
  url: 'https://api.github.com/repos/octocat/Hello-World/issues/1347',
  html_url: 'https://github.com/octocat/Hello-World/issues/1347',
  id: 1,
  number: 1347,
  title: 'Found a bug',
  user: sender,
  state: 'open',
  comments: 0,
  body: "I'm having a problem with this.",
};

export const issuesPayload = (action: string) => ({ action, issue, repository, sender });

export const issueCommentPayload = (onPullRequest: boolean) => ({
  action: 'created',
  issue: onPullRequest
    ? {
        ...issue,
        pull_request: {
          url: 'https://api.github.com/repos/octocat/Hello-World/pulls/1347',
          html_url: 'https://github.com/octocat/Hello-World/pull/1347',
        },
      }
    : issue,
  comment: {
    url: 'https://api.github.com/repos/octocat/Hello-World/issues/comments/1',
    html_url: 'https://github.com/octocat/Hello-World/issues/1347#issuecomment-1',
    id: 1,
    user: sender,
    created_at: '2026-11-08T09:30:00Z',
    body: 'Me too',
  },
  repository,
  sender,
});

export const releasePayload = (action: string) => ({
  action,
  release: {
    url: 'https://api.github.com/repos/octocat/Hello-World/releases/1',
    html_url: 'https://github.com/octocat/Hello-World/releases/tag/v1.0.0',
    id: 1,
    tag_name: 'v1.0.0',
    target_commitish: 'main',
    name: 'v1.0.0',
    draft: false,
    prerelease: false,
    body: 'Description of the release',
    author: sender,
  },
  repository,
  sender,
});

export const createPayload = (refType: 'branch' | 'tag', ref: string) => ({
  ref,
  ref_type: refType,
  master_branch: 'main',
  description: null,
  pusher_type: 'user',
  repository,
  sender,
});

export const deletePayload = (refType: 'branch' | 'tag', ref: string) => ({
  ref,
  ref_type: refType,
  pusher_type: 'user',
  repository,
  sender,
});

export const starPayload = (action: string) => ({
  action,
  starred_at: action === 'created' ? '2026-11-08T09:45:00Z' : null,
  repository,
  sender,
});

export const watchPayload = { action: 'started', repository, sender };

export const forkPayload = {
  forkee: {
    ...repository,
    id: 2,
    full_name: 'hubot/Hello-World',
    owner: { ...sender, login: 'hubot' },
    html_url: 'https://github.com/hubot/Hello-World',
    fork: true,
  },
  repository,
  sender,
};

export const pingPayload = {
  zen: 'Responsive is better than fast.',
  hook_id: 109948940,
  hook: {
    type: 'Repository',
    id: 109948940,
    name: 'web',
    active: true,
    events: ['*'],
    config: {
      content_type: 'json',
      insecure_ssl: '0',
      url: 'https://api.klang.gg/api/webhooks/1/x/github',
    },
  },
  repository,
  sender,
};
