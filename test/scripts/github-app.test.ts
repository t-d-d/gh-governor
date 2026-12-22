/**
 * The dispatcher's GitHub identity: an installation token minted from the
 * GitHub App the repository already carries (APP_ID, APP_PRIVATE_KEY), and a
 * small REST reader over `fetch`.
 *
 * The dispatcher's image has no `gh` and no `gh-deps`, so the ready issues
 * and an issue's blockers are read here over fetch. The
 * endpoints and the row shapes are pinned to what `gh api` and the shim
 * produce, so `scripts/lib/ready-work.mjs` sees the rows it was written for.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import {
  appJwt,
  githubApi,
  githubReader,
  RUNS_PER_PAGE,
  appInstallations,
  installationToken,
  turnResends,
} from '../../scripts/lib/github-app.mjs';
import { RELAY } from '../../dispatch/webhook/fire.mjs';
import { CONFIG_PATH, readConfig } from '../../dispatch/repo-config.mjs';
import { autoOf } from '../../dispatch/trust.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

/** A row's author where GitHub named none: no login, and NONE, as a trust list reads it. */
const UNREAD = { author: '', association: 'NONE', bot: false, own: false };
/** The pull request a check run links to as its Details. */
const PULL = 'https://github.com/t-d-d/askme-mcp/pull/12';

const b64url = (s: string) => Buffer.from(s, 'base64url').toString('utf8');

describe('appJwt', () => {
  test('is an RS256 JWT for the app, issued a minute early and good for nine', () => {
    const now = 1_790_000_000_000;
    const jwt = appJwt({ appId: '12345', privateKeyPem: PEM, now });
    const [header = '', payload = '', signature = ''] = jwt.split('.');
    assert.deepEqual(JSON.parse(b64url(header)), { alg: 'RS256', typ: 'JWT' });
    assert.deepEqual(JSON.parse(b64url(payload)), {
      iat: 1_790_000_000 - 60,
      exp: 1_790_000_000 + 540,
      iss: '12345',
    });
    const ok = verify(
      'RSA-SHA256',
      Buffer.from(`${header}.${payload}`),
      publicKey,
      Buffer.from(signature, 'base64url'),
    );
    assert.equal(ok, true, 'signature does not verify against the app key');
  });

  test('a key in PKCS#8 form signs the same as PKCS#1', () => {
    const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const a = appJwt({ appId: '1', privateKeyPem: PEM, now: 0 });
    const b = appJwt({ appId: '1', privateKeyPem: pkcs8, now: 0 });
    assert.equal(a, b);
  });
});

type Recorded = { url: string; init: RequestInit | undefined };

/** A fetch that answers by URL and records every call. */
type Answer = unknown | ((init: RequestInit | undefined, url: string) => unknown);

const fakeFetch = (answers: Record<string, Answer>) => {
  const calls: Recorded[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const key = Object.keys(answers).find((k) => url === k || url.startsWith(`${k}?`));
    if (key === undefined) return new Response('not found', { status: 404, statusText: 'Not Found' });
    const answer = answers[key];
    const body = typeof answer === 'function' ? (answer as (i: RequestInit | undefined, u: string) => unknown)(init, url) : answer;
    if (body instanceof Response) return body;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
};

describe('installationToken', () => {
  test('finds the installation for the repository with the app JWT, then mints a token with it', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/installation': { id: 777 },
      'https://api.github.com/app/installations/777/access_tokens': { token: 'ghs_abc', expires_at: '2026-09-25T12:00:00Z' },
    });
    const token = await installationToken({ appId: '12345', privateKeyPem: PEM, repo: 'acme/factory', fetch });
    assert.equal(token, 'ghs_abc');
    assert.equal(calls.length, 2);
    for (const call of calls) {
      const auth = new Headers(call.init?.headers).get('authorization') ?? '';
      assert.match(auth, /^Bearer eyJ/, 'both calls carry the app JWT, not a token');
    }
    assert.equal(calls[1]?.init?.method, 'POST');
  });

  test('names the failing call when GitHub refuses', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/installation': new Response('nope', { status: 401, statusText: 'Unauthorized' }),
    });
    await assert.rejects(
      installationToken({ appId: '1', privateKeyPem: PEM, repo: 'acme/factory', fetch }),
      /installation.*401/,
    );
  });
});

describe('githubReader', () => {
  const issueRow = (number: number, labels: string[], over: Record<string, unknown> = {}) => ({
    number,
    title: `Issue ${number}`,
    state: 'open',
    created_at: '2026-09-01T00:00:00Z',
    labels: labels.map((name) => ({ name })),
    ...over,
  });

  test('readyIssues pages through the ready label, drops pull requests, flattens labels', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues': (_init: RequestInit | undefined, url: string) => {
        const page = new URL(url).searchParams.get('page');
        return page === '2' ? [] : [
          issueRow(10, ['workflow: ready for development', 'mode: afk'], { user: { login: 'stranger' }, author_association: 'CONTRIBUTOR' }),
          issueRow(11, ['workflow: ready for development'], { pull_request: { url: 'x' } }),
        ];
      },
    });
    const reader = githubReader({ token: 'ghs_abc', repo: 'acme/factory', fetch });
    const issues = await reader.readyIssues(['workflow: ready for development']);
    assert.deepEqual(issues, [
      {
        number: 10,
        title: 'Issue 10',
        state: 'open',
        created_at: '2026-09-01T00:00:00Z',
        labels: ['workflow: ready for development', 'mode: afk'],
        author: 'stranger',
        association: 'CONTRIBUTOR',
      },
    ]);
    const first = new URL(calls[0]!.url);
    assert.equal(first.searchParams.get('labels'), 'workflow: ready for development');
    assert.equal(first.searchParams.get('state'), 'open');
    assert.equal(first.searchParams.get('per_page'), '100');
    assert.equal(new Headers(calls[0]!.init?.headers).get('authorization'), 'Bearer ghs_abc');
  });

  test('readyIssues carries each issue\'s open blocker count from its dependency summary, where it has one', async () => {
    // The summary counts a blocker the caller cannot see; `blocked_by` is
    // the open ones, `total_blocked_by` all of them.
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues': (_init: RequestInit | undefined, url: string) => (new URL(url).searchParams.get('page') === '2' ? [] : [
        issueRow(10, ['mode: afk'], { issue_dependencies_summary: { blocked_by: 1, total_blocked_by: 1, blocking: 0, total_blocking: 0 } }),
        issueRow(11, ['mode: afk'], { issue_dependencies_summary: { blocked_by: 0, total_blocked_by: 2, blocking: 0, total_blocking: 0 } }),
        issueRow(12, ['mode: afk']),
      ]),
    });
    const issues = await githubReader({ token: 't', repo: 'acme/factory', fetch }).readyIssues(['mode: afk']);
    assert.deepEqual(issues.map((i) => [i.number, i.openBlockers]), [[10, 1], [11, 0], [12, undefined]]);
    assert.ok(!('openBlockers' in issues[2]!), 'a row with no summary carries no count');
  });

  test('ticket and readyIssues carry every blocker the dependency summary counts, where it has one', async () => {
    const summary = { issue_dependencies_summary: { blocked_by: 0, total_blocked_by: 2, blocking: 0, total_blocking: 0 } };
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/12': { number: 12, title: 'T', body: '', state: 'open', labels: [], ...summary },
      'https://api.github.com/repos/acme/factory/issues': (_init: RequestInit | undefined, url: string) => (new URL(url).searchParams.get('page') === '2' ? [] : [issueRow(10, ['mode: afk'], summary), issueRow(11, ['mode: afk'])]),
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.equal((await reader.ticket(12)).totalBlockers, 2);
    assert.deepEqual((await reader.readyIssues(['mode: afk'])).map((i) => i.totalBlockers), [2, undefined]);
  });

  test('readyIssues carries what each issue\'s `Blocked until:` line says, where it has one', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues': (_init: RequestInit | undefined, url: string) => (new URL(url).searchParams.get('page') === '2' ? [] : [
        issueRow(10, ['mode: afk'], { body: 'Blocked until: 2026-11-05 for the stop-event lines\n\nWork.' }),
        issueRow(11, ['mode: afk'], { body: 'blocked until: next week' }),
        issueRow(12, ['mode: afk'], { body: 'Work.\nBlocked until: 2026-11-05' }),
        issueRow(13, ['mode: afk'], { body: null }),
      ]),
    });
    const issues = await githubReader({ token: 't', repo: 'acme/factory', fetch }).readyIssues(['mode: afk']);
    assert.deepEqual(issues.map((i) => [i.number, i.wait]), [[10, { until: '2026-11-05' }], [11, { unreadable: 'next week' }], [12, undefined], [13, undefined]]);
    assert.ok(!('wait' in issues[2]!), 'a row with no line carries no wait');
  });

  test('blockers reads the native blocked_by relationship, in gh-deps row shape', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/dependencies/blocked_by': [
        { number: 3, state: 'open', title: 'Blocker' },
        { number: 4, state: 'closed', title: 'Done' },
      ],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.blockers(10), [
      { number: 3, state: 'open', title: 'Blocker' },
      { number: 4, state: 'closed', title: 'Done' },
    ]);
  });

  test('blocking reads the native blocking relationship, the reverse of blockers', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/dependencies/blocking': [
        { number: 11, state: 'open', title: 'Waits on 10', body: 'x' },
      ],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.blocking(10), [{ number: 11, state: 'open', title: 'Waits on 10', repo: 'acme/factory' }]);
    assert.equal(new URL(calls[0]!.url).searchParams.get('per_page'), '100');
  });

  // A dependency can cross repositories: each row names its repo, so
  // another repo's #12 is never read as this repo's #12.
  test('blocking keeps an issue in another repository, naming its repo', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/dependencies/blocking': [
        { number: 11, state: 'open', title: 'Here', repository_url: 'https://api.github.com/repos/Acme/Factory' },
        { number: 12, state: 'open', title: 'Elsewhere', repository_url: 'https://api.github.com/repos/acme/other' },
        { number: 13, state: 'open', title: 'Unsaid' },
      ],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.blocking(10), [
      { number: 11, state: 'open', title: 'Here', repo: 'Acme/Factory' },
      { number: 12, state: 'open', title: 'Elsewhere', repo: 'acme/other' },
      { number: 13, state: 'open', title: 'Unsaid', repo: 'acme/factory' },
    ]);
  });

  test('closure reads how an issue closed: its reason, and the PR whose merge closed it', async () => {
    const SHA = 'a'.repeat(40);
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/events': [
        { event: 'labeled' },
        { event: 'closed', created_at: '2026-09-01T00:00:00Z', commit_id: 'b'.repeat(40), commit_url: 'https://api.github.com/repos/acme/factory/commits/' + 'b'.repeat(40) },
        { event: 'reopened' },
        { event: 'closed', created_at: '2026-10-01T00:00:02Z', commit_id: SHA, commit_url: `https://api.github.com/repos/acme/factory/commits/${SHA}` },
      ],
      'https://api.github.com/repos/acme/factory/issues/10': { number: 10, title: 'The parser', state: 'closed', state_reason: 'completed' },
      [`https://api.github.com/repos/acme/factory/commits/${SHA}/pulls`]: [
        { number: 50, title: 'Open one', html_url: 'https://github.com/acme/factory/pull/50', merged_at: null, merge_commit_sha: 'c'.repeat(40) },
        { number: 52, title: 'Parse it', html_url: 'https://github.com/acme/factory/pull/52', merged_at: '2026-10-01T00:00:00Z', merge_commit_sha: SHA },
      ],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.closure(10), { title: 'The parser', reason: 'completed', pr: { number: 52, title: 'Parse it', url: 'https://github.com/acme/factory/pull/52' } });
    assert.ok(calls.every((c) => c.url.startsWith('https://api.github.com/repos/acme/factory/')), calls.map((c) => c.url).join('; '));
  });

  // GitHub closes an issue from a commit message that names it, and its
  // `closed` event then names that commit: one on the PR's branch, which
  // reaches the default branch when the PR merges, not the merge commit.
  test('closure names the PR holding the closing commit when that PR merged just before the close', async () => {
    const SHA = 'a'.repeat(40);
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/events': [{ event: 'closed', created_at: '2026-10-01T00:04:00Z', commit_id: SHA, commit_url: `https://api.github.com/repos/acme/factory/commits/${SHA}` }],
      'https://api.github.com/repos/acme/factory/issues/10': { number: 10, title: 'The parser', state: 'closed', state_reason: 'completed' },
      [`https://api.github.com/repos/acme/factory/commits/${SHA}/pulls`]: [
        { number: 52, title: 'Parse it', html_url: 'https://github.com/acme/factory/pull/52', merged_at: '2026-10-01T00:00:00Z', merge_commit_sha: 'c'.repeat(40) },
      ],
    });
    assert.deepEqual(await githubReader({ token: 't', repo: 'acme/factory', fetch }).closure(10), { title: 'The parser', reason: 'completed', pr: { number: 52, title: 'Parse it', url: 'https://github.com/acme/factory/pull/52' } });
  });

  // A PR whose body says `Closes #10` closes the issue when it merges, and
  // the `closed` event names no commit. The PR is the one in the issue's
  // timeline that closes it from its body and merged just before the close.
  test('closure names the PR that closes the issue from its body and merged just before a close naming no commit', async () => {
    const pull = (number: number, body: string, merged_at: string | null, repo = 'acme/factory') => ({
      event: 'cross-referenced',
      source: { type: 'issue', issue: { number, title: `PR ${number}`, body, html_url: `https://github.com/${repo}/pull/${number}`, repository_url: `https://api.github.com/repos/${repo}`, pull_request: { merged_at } } },
    });
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/events': [{ event: 'closed', created_at: '2026-10-01T12:00:02Z', commit_id: null, commit_url: null }],
      'https://api.github.com/repos/acme/factory/issues/10': { number: 10, title: 'The parser', state: 'closed', state_reason: 'completed' },
      'https://api.github.com/repos/acme/factory/issues/10/timeline': [
        { event: 'labeled' },
        { event: 'cross-referenced', source: { type: 'issue', issue: { number: 11, title: 'A ticket', body: 'Closes #10', html_url: 'https://github.com/acme/factory/issues/11', repository_url: 'https://api.github.com/repos/acme/factory' } } },
        pull(40, 'Closes #10', '2026-10-01T11:50:00Z'),
        pull(41, 'Closes #10', '2026-10-01T11:56:00Z'),
        pull(42, 'Mentions #10 and closes nothing', '2026-10-01T12:00:01Z'),
        pull(43, 'Closes acme/factory#10', '2026-10-01T12:00:01Z', 'acme/other'),
        pull(44, 'Closes #10', null),
        pull(45, 'Closes #10', '2026-10-01T12:00:05Z'),
        pull(52, 'Closes #10', '2026-10-01T12:00:00Z', 'Acme/Factory'),
        { event: 'closed', commit_id: null },
      ],
    });
    assert.deepEqual(await githubReader({ token: 't', repo: 'acme/factory', fetch }).closure(10), { title: 'The parser', reason: 'completed', pr: { number: 52, title: 'PR 52', url: 'https://github.com/Acme/Factory/pull/52' } });
    assert.ok(calls.every((c) => c.url.startsWith('https://api.github.com/repos/acme/factory/')), calls.map((c) => c.url).join('; '));
  });

  // The PR closed the issue, someone reopened it, and a hand closed it
  // again: the last close is the hand's, however soon it came.
  test('closure names no PR when the issue was reopened after the PR merged', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/events': [
        { event: 'closed', created_at: '2026-10-01T12:00:02Z', commit_id: null },
        { event: 'reopened', created_at: '2026-10-01T12:01:00Z' },
        { event: 'closed', created_at: '2026-10-01T12:02:00Z', commit_id: null },
      ],
      'https://api.github.com/repos/acme/factory/issues/10': { number: 10, title: 'The parser', state: 'closed', state_reason: 'completed' },
      'https://api.github.com/repos/acme/factory/issues/10/timeline': [
        { event: 'cross-referenced', source: { type: 'issue', issue: { number: 52, title: 'Parse it', body: 'Closes #10', html_url: 'https://github.com/acme/factory/pull/52', repository_url: 'https://api.github.com/repos/acme/factory', pull_request: { merged_at: '2026-10-01T12:00:00Z' } } } },
      ],
    });
    assert.deepEqual(await githubReader({ token: 't', repo: 'acme/factory', fetch }).closure(10), { title: 'The parser', reason: 'completed', pr: null });
  });

  // A commit pushed to the default branch can also sit in an older merged
  // PR: only a PR that merged just before the close made it.
  test('closure names no PR when the PR holding the closing commit merged long before the close', async () => {
    const SHA = 'a'.repeat(40);
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/events': [{ event: 'closed', created_at: '2026-10-01T00:00:00Z', commit_id: SHA, commit_url: `https://api.github.com/repos/acme/factory/commits/${SHA}` }],
      'https://api.github.com/repos/acme/factory/issues/10': { number: 10, title: 'The parser', state: 'closed', state_reason: 'completed' },
      [`https://api.github.com/repos/acme/factory/commits/${SHA}/pulls`]: [{ number: 40, title: 'Back-merge', html_url: 'https://github.com/acme/factory/pull/40', merged_at: '2026-09-01T00:00:00Z', merge_commit_sha: 'd'.repeat(40) }],
      'https://api.github.com/repos/acme/factory/issues/10/timeline': [],
    });
    assert.deepEqual(await githubReader({ token: 't', repo: 'acme/factory', fetch }).closure(10), { title: 'The parser', reason: 'completed', pr: null });
  });

  test('closure names no PR for a close by hand, or by a commit in another repository', async () => {
    const SHA = 'a'.repeat(40);
    for (const events of [
      [{ event: 'closed', created_at: '2026-10-01T00:00:00Z', commit_id: null }],
      [{ event: 'closed', created_at: '2026-10-01T00:00:00Z', commit_id: SHA, commit_url: `https://api.github.com/repos/acme/other/commits/${SHA}` }],
      [],
    ]) {
      const { fetch, calls } = fakeFetch({
        'https://api.github.com/repos/acme/factory/issues/10/events': events,
        'https://api.github.com/repos/acme/factory/issues/10': { number: 10, title: 'The parser', state: 'closed', state_reason: 'not_planned' },
        'https://api.github.com/repos/acme/factory/issues/10/timeline': [
          { event: 'cross-referenced', source: { type: 'issue', issue: { number: 44, title: 'Still open', body: 'Closes #10', html_url: 'https://github.com/acme/factory/pull/44', repository_url: 'https://api.github.com/repos/acme/factory', pull_request: { merged_at: null } } } },
        ],
      });
      const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
      assert.deepEqual(await reader.closure(10), { title: 'The parser', reason: 'not_planned', pr: null }, JSON.stringify(events));
      assert.ok(!calls.some((c) => c.url.includes('/commits/')), JSON.stringify(events));
    }
  });

  test('closure reads a missing reason as none', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/events': [],
      'https://api.github.com/repos/acme/factory/issues/10': { number: 10, title: 'Old', state: 'closed', state_reason: null },
    });
    assert.deepEqual(await githubReader({ token: 't', repo: 'acme/factory', fetch }).closure(10), { title: 'Old', reason: null, pr: null });
  });

  test('comment posts to the issue and returns nothing the caller must handle', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/comments': (init: RequestInit | undefined) => {
        assert.equal(init?.method, 'POST');
        assert.deepEqual(JSON.parse(String(init?.body)), { body: 'hello' });
        return { id: 1 };
      },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    await reader.comment(10, 'hello');
    assert.equal(calls.length, 1);
  });

  test('comments lists an issue\'s comments, newest last', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/comments': [
        { id: 1, body: 'a', created_at: '2026-09-01T00:00:00Z' },
        { id: 2, body: 'b', created_at: '2026-09-02T00:00:00Z' },
      ],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.comments(10), [
      { id: 1, body: 'a', created_at: '2026-09-01T00:00:00Z' },
      { id: 2, body: 'b', created_at: '2026-09-02T00:00:00Z' },
    ]);
  });

  /**
   * The endpoint lists oldest first, a hundred to a page, and the dispatch
   * marker is the newest comment: on a long thread it would sit past the
   * page. `since` asks for the window's comments and nothing older.
   */
  test('comments takes a `since`, so a long thread still shows the newest marker', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/comments': [],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    await reader.comments(10, { since: '2026-09-25T10:00:00.000Z' });
    assert.equal(new URL(calls[0]!.url).searchParams.get('since'), '2026-09-25T10:00:00.000Z');
  });

  // A fallback's handoff: the PR body's session link, read and rewritten.
  // Its head branch finds the session of a PR whose body names none.
  // A fork's branch is not this repository's: a session holding a branch of
  // the same name elsewhere is not its owner, so a fork's head reads as none.
  test('pull reads a pull request\'s number, body and head branch, a null body as empty, a fork\'s head as none', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/pulls/10': { number: 10, title: 'T', body: 'B', state: 'open', head: { ref: 'claude/x', sha: 'abc', repo: { full_name: 'acme/factory' } } },
      'https://api.github.com/repos/acme/factory/pulls/11': { number: 11, title: 'U', body: null, state: 'open' },
      'https://api.github.com/repos/acme/factory/pulls/12': { number: 12, title: 'F', body: 'B', state: 'open', head: { ref: 'main', sha: 'def', repo: { full_name: 'someone/factory' } } },
      'https://api.github.com/repos/acme/factory/pulls/13': { number: 13, title: 'G', body: 'B', state: 'closed', head: { ref: 'main', sha: 'fed', repo: null } },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.pull(10), { number: 10, body: 'B', head: 'claude/x', defaultBranch: '', open: true, ...UNREAD });
    assert.deepEqual(await reader.pull(11), { number: 11, body: '', head: '', defaultBranch: '', open: true, ...UNREAD });
    assert.deepEqual(await reader.pull(12), { number: 12, body: 'B', head: '', defaultBranch: '', open: true, ...UNREAD }, 'a fork\'s branch');
    assert.deepEqual(await reader.pull(13), { number: 13, body: 'B', head: '', defaultBranch: '', open: false, ...UNREAD }, 'a deleted fork\'s branch, on a closed PR');
  });

  // A takeover names no branch when the PR's head is the default branch, so
  // the reader gives the repo's default branch, from the PR's base repo.
  test('pull reads the repo\'s default branch from the PR\'s base, one naming none as empty', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/pulls/20': { number: 20, body: 'B', state: 'open', head: { ref: 'trunk', sha: 'abc', repo: { full_name: 'acme/factory' } }, base: { ref: 'release', repo: { full_name: 'acme/factory', default_branch: 'trunk' } } },
      'https://api.github.com/repos/acme/factory/pulls/21': { number: 21, body: 'B', state: 'open', head: { ref: 'main', sha: 'abc', repo: { full_name: 'acme/factory' } } },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.pull(20), { number: 20, body: 'B', head: 'trunk', defaultBranch: 'trunk', open: true, ...UNREAD });
    assert.equal((await reader.pull(21)).defaultBranch, '');
  });

  test('updatePull patches the pull request\'s body and nothing else', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/pulls/10': (init: RequestInit | undefined) => {
        assert.equal(init?.method, 'PATCH');
        assert.deepEqual(JSON.parse(String(init?.body)), { body: 'new body' });
        return { number: 10 };
      },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    await reader.updatePull(10, { body: 'new body' });
    assert.equal(calls.length, 1);
  });

  test('a non-2xx answer throws with the path and status', async () => {
    const { fetch } = fakeFetch({});
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    await assert.rejects(reader.blockers(99), /issues\/99\/dependencies\/blocked_by.*404/);
  });

  // The workflow turn's reads.
  test('pullsForCommit lists the pull requests a commit belongs to, with the body, the merge commit, the head branch and the author', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/commits/abc/pulls': [
        { number: 7, title: 'T', html_url: 'u', body: 'B', merged_at: '2026-09-25T00:00:00Z', merge_commit_sha: 'abc', state: 'closed', head: { ref: 'claude/x', repo: { full_name: 'acme/factory' } }, user: { login: 'dependabot[bot]' } },
        { number: 8, title: 'O', html_url: 'v', body: null, merged_at: null, merge_commit_sha: 'zzz', state: 'open' },
        { number: 9, title: 'F', html_url: 'w', body: 'B', merged_at: '2026-09-25T00:00:00Z', merge_commit_sha: 'abc', state: 'closed', head: { ref: 'main', repo: { full_name: 'someone/factory' } }, user: { login: 'someone' } },
      ],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.pullsForCommit('abc'), [
      { number: 7, title: 'T', html_url: 'u', body: 'B', merged_at: '2026-09-25T00:00:00Z', merge_commit_sha: 'abc', head: 'claude/x', author: 'dependabot[bot]', association: 'NONE', bot: false, own: false },
      { number: 8, title: 'O', html_url: 'v', body: '', merged_at: null, merge_commit_sha: 'zzz', head: '', author: '', association: 'NONE', bot: false, own: false },
      { number: 9, title: 'F', html_url: 'w', body: 'B', merged_at: '2026-09-25T00:00:00Z', merge_commit_sha: 'abc', head: '', author: 'someone', association: 'NONE', bot: false, own: false },
    ]);
  });

  test('runJobs lists a run\'s latest attempt\'s jobs', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/actions/runs/500/jobs': { total_count: 2, jobs: [
        { id: 1, name: 'backend', conclusion: 'failure', html_url: 'j', steps: [{ name: 'Publish to Play testing track (fastlane supply)', status: 'completed', conclusion: 'skipped', number: 9 }] },
        { id: 2, name: 'web', conclusion: 'success', html_url: 'k' },
      ] },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.runJobs(500), [
      { name: 'backend', conclusion: 'failure', html_url: 'j' },
      { name: 'web', conclusion: 'success', html_url: 'k' },
    ]);
    assert.equal(new URL(calls[0]!.url).searchParams.get('filter'), 'latest');
  });

  // A job fire names its run by id, and the turn reads the run
  // for the workflow file the job is of.
  test('run reads one run by id: its workflow file, head, event, state and attempt', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/actions/runs/500': {
        id: 500, name: 'Deliver', path: '.github/workflows/deliver.yml', head_sha: 'c'.repeat(40), head_branch: 'main', event: 'workflow_run', status: 'completed', conclusion: 'success',
        html_url: 'https://github.com/acme/factory/actions/runs/500', created_at: '2026-10-05T10:00:00Z', run_attempt: 2, workflow_id: 77, jobs_url: 'j',
      },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.run(500), {
      id: 500, path: '.github/workflows/deliver.yml', head_sha: 'c'.repeat(40), head_branch: 'main', event: 'workflow_run', status: 'completed', conclusion: 'success',
      html_url: 'https://github.com/acme/factory/actions/runs/500', created_at: '2026-10-05T10:00:00Z', run_attempt: 2,
    });
  });

  test('addLabels adds labels to an issue', async () => {
    const { fetch, calls } = fakeFetch({ 'https://api.github.com/repos/acme/factory/issues/804/labels': [{ name: 'deployed: dev' }] });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    await reader.addLabels(804, ['deployed: dev']);
    assert.equal(calls[0]?.init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), { labels: ['deployed: dev'] });
  });

  // A person may take a claim or a ready label off in the pause before a
  // resend, which would put it back, so only a caller that marks it resends.
  test('addLabels not marked to resend, answered with a 500, is sent once and fails', async () => {
    let sent = 0;
    const fetch = (async () => { sent += 1; return new Response('', { status: 500, statusText: 'Internal Server Error' }); }) as unknown as typeof globalThis.fetch;
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch, sleep: async () => {} });
    await assert.rejects(reader.addLabels(804, ['workflow: under development']), /500/);
    assert.equal(sent, 1);
  });

  test('removeLabel removes one label, its name escaped into the path', async () => {
    const { fetch, calls } = fakeFetch({ 'https://api.github.com/repos/acme/factory/issues/804/labels/workflow%3A%20ready%20for%20development': [] });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    await reader.removeLabel(804, 'workflow: ready for development');
    assert.equal(calls[0]?.init?.method, 'DELETE');
  });

  // The label already gone is what removing it asked for.
  test('removeLabel takes a label the issue lacks as removed', async () => {
    const { fetch } = fakeFetch({});
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    await reader.removeLabel(804, 'workflow: under development');
  });

  test('workflowRuns lists every branch\'s runs of a workflow unfiltered, newest first, each with its branch', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/actions/workflows/ci.yml/runs': { total_count: 1, workflow_runs: [{ id: 5, status: 'completed', conclusion: 'success', event: 'push', head_branch: 'main', head_sha: 's', html_url: 'h', created_at: '2026-09-27T11:57:47Z', name: 'CI' }] },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.workflowRuns('ci.yml', {}), [{ id: 5, status: 'completed', conclusion: 'success', event: 'push', head_branch: 'main', head_sha: 's', html_url: 'h', created_at: '2026-09-27T11:57:47Z' }]);
    assert.deepEqual([...new URL(calls[0]!.url).searchParams.keys()].sort(), ['page', 'per_page']);
    assert.equal(new URL(calls[0]!.url).searchParams.get('per_page'), String(RUNS_PER_PAGE));
    assert.equal(new URL(calls[0]!.url).searchParams.get('page'), '1');
    await reader.workflowRuns('ci.yml', { page: 3 });
    assert.equal(new URL(calls[1]!.url).searchParams.get('page'), '3');
  });

  test('compareCommits pages through the commits between two, with their messages', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/compare/aaa...bbb': (_init: RequestInit | undefined, url: string) => {
        const page = Number(new URL(url).searchParams.get('page'));
        const n = page === 1 ? 100 : 1;
        return { commits: Array.from({ length: n }, (_, i) => ({ sha: `c${page}-${i}`, commit: { message: `m${page}-${i}` } })) };
      },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    const commits = await reader.compareCommits('aaa', 'bbb');
    assert.equal(commits.length, 101);
    assert.deepEqual(commits[100], { sha: 'c2-0', message: 'm2-0' });
  });

  test('mergeBase is the commit the compare of two names as their merge base, and one it does not name throws', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/compare/main...bbb': { merge_base_commit: { sha: 'm0' }, commits: [] },
      'https://api.github.com/repos/acme/factory/compare/main...ccc': { commits: [] },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.equal(await reader.mergeBase('main', 'bbb'), 'm0');
    assert.equal(calls.length, 1);
    await assert.rejects(reader.mergeBase('main', 'ccc'), /merge base/);
  });

  test('fileAt is a file\'s text at a commit; a missing path, a directory or an undecoded body throws', async () => {
    const text = '# Billing\n\n- A rule, with “quotes”.\n';
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/contents/docs/notes/billing.md': { type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64').replace(/(.{60})/g, '$1\n') },
      'https://api.github.com/repos/acme/factory/contents/docs/notes': [{ type: 'file', name: 'billing.md' }],
      'https://api.github.com/repos/acme/factory/contents/docs/notes/big.md': { type: 'file', encoding: 'none', content: '' },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.equal(await reader.fileAt('docs/notes/billing.md', 'm0'), text);
    assert.equal(new URL(calls[0]!.url).searchParams.get('ref'), 'm0');
    await assert.rejects(reader.fileAt('docs/notes/gone.md', 'm0'), /404/);
    await assert.rejects(reader.fileAt('docs/notes', 'm0'), /no file/);
    await assert.rejects(reader.fileAt('docs/notes/big.md', 'm0'), /no file/);
  });

  test('workflowFiles names the YAML files in .github/workflows at a commit; an answer that is no folder throws', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/contents/.github/workflows': (_init: RequestInit | undefined, url: string) => (new URL(url).searchParams.get('ref') === 'm0'
        ? [{ type: 'file', name: 'ci.yml' }, { type: 'file', name: 'deploy.yaml' }, { type: 'file', name: 'README.md' }, { type: 'dir', name: 'scripts' }]
        : { type: 'file', name: 'workflows' }),
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.workflowFiles('m0'), ['ci.yml', 'deploy.yaml']);
    assert.equal(new URL(calls[0]!.url).searchParams.get('ref'), 'm0');
    await assert.rejects(reader.workflowFiles('m1'), /no folder/);
  });

  // The subscriptions' reads and write.
  // The search API allows an installation about thirty calls a minute, and
  // other callers of the App spend it too; the issues list is on the core
  // limit. One read of every open issue and PR serves the whole turn.
  test('openNaming lists open issues and PRs whose body names the session as owner, and none whose subscribe line alone names it, reading the list once per reader and never searching', async () => {
    const row = (number: number, body: string | null, pull = false) => ({ number, title: `T${number}`, html_url: `u${number}`, body, author_association: 'OWNER', ...(pull ? { pull_request: { url: 'x' } } : {}) });
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues': (_init: RequestInit | undefined, url: string) => {
        const params = new URL(url).searchParams;
        assert.equal(params.get('state'), 'open');
        return Number(params.get('page')) === 1
          ? [row(7, 'Done.\n\n---\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\nhttps://claude.ai/code/session_01ABC', true), ...Array.from({ length: 99 }, (_, i) => row(100 + i, 'nobody'))]
          : [row(8, '<!-- governor:subscribe https://claude.ai/code/session_01ABC -->'), row(9, null), row(10, 'Filed.\n\nhttps://claude.ai/code/session_01OTHER'), row(11, 'A longer id.\n\nhttps://claude.ai/code/session_01ABCDEF')];
      },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.openNaming('session_01ABC', RELAY), [
      { number: 7, title: 'T7', html_url: 'u7', pull: true },
    ]);
    assert.deepEqual(await reader.openNaming('session_01OTHER', RELAY), [{ number: 10, title: 'T10', html_url: 'u10', pull: false }]);
    assert.equal(calls.length, 2, 'two pages, read once for both sessions');
    assert.ok(calls.every((c) => !c.url.includes('/search/')), 'no search call');
  });

  // A member's issue that quotes a session's post, or cites a session in its
  // text, is the member's: it is not on that session's standing line.
  test('openNaming leaves out a body that only quotes or cites the session', async () => {
    const link = 'https://claude.ai/code/session_01ABC';
    const footer = '---\n_Generated by [Claude Code](https://claude.ai/code)_';
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues': () => [
        { number: 20, author_association: 'MEMBER', title: 'Quoted', html_url: 'u20', body: `The session said:\n\n> It is fixed.\n>\n> ${link}\n>\n> ${footer.replace('\n', '\n> ')}\n\nIt is not.` },
        { number: 21, author_association: 'MEMBER', title: 'Cited', html_url: 'u21', body: `See what ${link} found, and the fix it pushed.\n\nThanks.` },
        { number: 22, author_association: 'OWNER', title: 'Filed', html_url: 'u22', body: `Found in passing.\n\n${link}\n\n${footer}` },
        { number: 23, author_association: 'OWNER', title: 'Cited above its own footer', html_url: 'u23', body: `Supersedes ${link}.\n\nhttps://claude.ai/code/session_01OTHER\n\n${footer}` },
      ],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.openNaming('session_01ABC', RELAY), [{ number: 22, title: 'Filed', html_url: 'u22', pull: false }]);
    assert.deepEqual(await reader.openNaming('session_01OTHER', RELAY), [{ number: 23, title: 'Cited above its own footer', html_url: 'u23', pull: false }]);
  });

  test('openNaming counts a body only where the repo\'s trust.relay lets its author in, reading the list once for every list', async () => {
    const link = 'https://claude.ai/code/session_01ABC';
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues': () => [
        { number: 30, author_association: 'NONE', user: { login: 'drive-by', type: 'User' }, title: 'Hijack', html_url: 'u30', body: `Please.\n\n${link}` },
        { number: 31, author_association: 'NONE', user: { login: 'drive-by', type: 'User' }, title: 'Lines', html_url: 'u31', body: `<!-- governor:subscribe ${link} -->` },
        { number: 32, author_association: 'OWNER', user: { login: 'owner', type: 'User' }, title: 'Filed', html_url: 'u32', body: `Found.\n\n${link}` },
        { number: 33, user: { login: 'governor-app[bot]', type: 'Bot' }, performed_via_github_app: { id: 77 }, title: 'Governor\'s own', html_url: 'u33', body: `Waits.\n\n${link}` },
      ],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', appId: 77, fetch });
    assert.deepEqual((await reader.openNaming(link, RELAY)).map((r) => r.number), [32, 33]);
    assert.deepEqual((await reader.openNaming(link, [...RELAY, 'NONE'])).map((r) => r.number), [30, 32, 33], 'a subscribe line names nobody');
    assert.deepEqual((await reader.openNaming(link, ['OWNER'])).map((r) => r.number), [32, 33], 'governor\'s own App passes every list');
    assert.equal(calls.length, 1);
  });

  test('openNaming reads the list again after a read that failed', async () => {
    let answered = 0;
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues': () => (answered++ === 0
        ? new Response('boom', { status: 404, statusText: 'Not Found' })
        : [{ number: 7, author_association: 'OWNER', title: 'T7', html_url: 'u7', body: 'Filed.\n\nhttps://claude.ai/code/session_01ABC' }]),
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    await assert.rejects(reader.openNaming('session_01ABC', RELAY), /404/);
    assert.deepEqual(await reader.openNaming('session_01ABC', RELAY), [{ number: 7, title: 'T7', html_url: 'u7', pull: false }]);
    assert.equal(calls.length, 2);
  });

  // A builder's standing counts its claimed ticket before its PR exists
  // (#538): an open claimed issue that no open PR closes counts for the
  // session its newest dispatch comment names, each thread read once per
  // reader. One an open PR closes counts through the PR. A marker in a
  // comment governor's App did not post counts for nobody.
  test('openNaming with the claim label counts an open claimed ticket for the session its newest dispatch comment names, where no open PR closes it', async () => {
    const BUILDER = 'https://claude.ai/code/session_01BUILDER';
    const APP = { user: { type: 'Bot', login: 'governor-app[bot]' }, performed_via_github_app: { id: 9 } };
    const marker = (at: string, url: string, by: Record<string, unknown> = APP) => ({ id: 1, body: `<!-- governor:dispatched ${at} -->\nDispatched to ${url} at ${at}.`, created_at: at, ...by });
    const row = (number: number, labels: string[], body = 'A ticket.', pull = false) => ({ number, title: `T${number}`, html_url: `u${number}`, body, author_association: 'OWNER', labels: labels.map((name) => ({ name })), ...(pull ? { pull_request: { url: 'x' } } : {}) });
    const threads: Record<number, unknown[]> = {
      40: [marker('2026-11-01T00:00:00Z', 'https://claude.ai/code/session_01OLD'), marker('2026-11-02T00:00:00Z', BUILDER)],
      41: [marker('2026-11-02T00:00:00Z', BUILDER)],
      43: [marker('2026-11-02T00:00:00Z', 'https://claude.ai/code/session_01OTHER')],
      44: [marker('2026-11-03T00:00:00Z', BUILDER, { user: { type: 'User', login: 'someone' } })],
    };
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues': () => [
        row(40, ['claimed']),
        row(41, ['claimed']),
        row(42, ['mode: afk']),
        row(43, ['claimed']),
        row(44, ['claimed']),
        row(50, [], 'Closes #41', true),
      ],
      ...Object.fromEntries(Object.entries(threads).map(([n, thread]) => [`https://api.github.com/repos/acme/factory/issues/${n}/comments`, () => thread])),
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', appId: 9, fetch });
    assert.deepEqual(await reader.openNaming(BUILDER, RELAY), [], 'without the claim label, no thread is read');
    assert.equal(calls.length, 1);
    assert.deepEqual(await reader.openNaming(BUILDER, RELAY, { claim: 'claimed' }), [{ number: 40, title: 'T40', html_url: 'u40', pull: false }]);
    assert.deepEqual((await reader.openNaming('https://claude.ai/code/session_01OTHER', RELAY, { claim: 'claimed' })).map((r) => r.number), [43]);
    assert.deepEqual(calls.map((c) => new URL(c.url).pathname).filter((p) => p.endsWith('/comments')).sort(), ['/repos/acme/factory/issues/40/comments', '/repos/acme/factory/issues/43/comments', '/repos/acme/factory/issues/44/comments'], 'each claimed ticket no open PR closes, once');
  });

  test('openNaming with the claim label lists an issue once, where its body also names the session', async () => {
    const BUILDER = 'https://claude.ai/code/session_01BUILDER';
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues': () => [{ number: 40, title: 'T40', html_url: 'u40', body: `Mine.\n\n${BUILDER}`, author_association: 'OWNER', labels: [{ name: 'claimed' }] }],
      'https://api.github.com/repos/acme/factory/issues/40/comments': () => [{ id: 1, body: `<!-- governor:dispatched 2026-11-02T00:00:00Z -->\nDispatched to ${BUILDER} at 2026-11-02T00:00:00Z.`, user: { type: 'Bot', login: 'governor-app[bot]' }, performed_via_github_app: { id: 9 } }],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', appId: 9, fetch });
    assert.deepEqual((await reader.openNaming(BUILDER, RELAY, { claim: 'claimed' })).map((r) => r.number), [40]);
  });

  test('openNaming counts a claim label and a holding label the ticket carries in another case', async () => {
    const SESSION = 'https://claude.ai/code/session_01ABC';
    const APP = { user: { type: 'Bot', login: 'governor-app[bot]' }, performed_via_github_app: { id: 9 } };
    const row = (number: number, labels: string[], body: string) => ({ number, title: `T${number}`, html_url: `u${number}`, body, author_association: 'OWNER', labels: labels.map((name) => ({ name })) });
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues': () => [
        row(3, ['MODE: AFK'], `Filed.\n\n${SESSION}`),
        row(7, ['Claimed'], 'A ticket another session specced.'),
      ],
      'https://api.github.com/repos/acme/factory/issues/7/comments': () => [{ id: 1, body: `<!-- governor:dispatched 2026-11-02T00:00:00Z -->\nDispatched to ${SESSION} at 2026-11-02T00:00:00Z.`, ...APP }],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', appId: 9, fetch });
    assert.deepEqual((await reader.openNaming(SESSION, RELAY, { claim: 'claimed', holding: ['mode: afk', 'claimed'] })).map((r) => [r.number, r.holds]), [[3, true], [7, true]]);
  });

  // With session rules on, ownership of an issue lapses at sign-off (#612):
  // an issue a session owns holds its sign-off ask only where it carries a
  // ready label or the claim label. An owned PR and a built ticket always
  // hold it. The labels come from the list already read: no new call.
  test('openNaming given the labels that hold marks each row: a PR, a built ticket and a ready or claimed issue hold, an unlabelled issue does not', async () => {
    const SESSION = 'https://claude.ai/code/session_01ABC';
    const APP = { user: { type: 'Bot', login: 'governor-app[bot]' }, performed_via_github_app: { id: 9 } };
    const row = (number: number, labels: string[], body = `Filed.\n\n${SESSION}`, pull = false) => ({ number, title: `T${number}`, html_url: `u${number}`, body, author_association: 'OWNER', labels: labels.map((name) => ({ name })), ...(pull ? { pull_request: { url: 'x' } } : {}) });
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues': () => [
        row(1, [], `Done.\n\n${SESSION}`, true),
        row(2, []),
        row(3, ['mode: afk']),
        row(4, ['ready']),
        row(5, ['claimed']),
        row(6, ['type: bug']),
        row(7, ['claimed'], 'A ticket another session specced.'),
      ],
      'https://api.github.com/repos/acme/factory/issues/7/comments': () => [{ id: 1, body: `<!-- governor:dispatched 2026-11-02T00:00:00Z -->\nDispatched to ${SESSION} at 2026-11-02T00:00:00Z.`, ...APP }],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', appId: 9, fetch });
    const holding = ['ready', 'mode: afk', 'claimed'];
    assert.deepEqual((await reader.openNaming(SESSION, RELAY, { claim: 'claimed', holding })).map((r) => [r.number, r.holds]), [
      [1, true], [2, false], [3, true], [4, true], [5, true], [6, false], [7, true],
    ]);
    assert.deepEqual((await reader.openNaming(SESSION, RELAY, { holding })).map((r) => [r.number, r.holds]), [
      [1, true], [2, false], [3, true], [4, true], [5, true], [6, false],
    ], 'without the claim label, the labels still decide');
    assert.equal(calls.filter((c) => new URL(c.url).pathname === '/repos/acme/factory/issues').length, 1, 'the labels come from the one list');
  });

  // A ticket's builder is first the owner of an open PR that closes it
  // (dispatch/builders.mjs), found in the list the standing line reads.
  test('openClosing lists the open PRs whose body closes the issue, from the one list openNaming reads', async () => {
    const row = (number: number, body: string | null, pull = true) => ({ number, title: `T${number}`, html_url: `u${number}`, body, author_association: 'OWNER', ...(pull ? { pull_request: { url: 'x' } } : {}) });
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues': () => [
        row(20, 'Closes #7\n\nhttps://claude.ai/code/session_01ABC'),
        row(21, 'Fixes acme/factory#7 and resolves #8'),
        row(22, 'Mentions #7 only'),
        row(23, 'Closes #7', false),
        row(24, null),
        row(25, 'Closes other/repo#7'),
      ],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.openClosing(7), [
      { number: 20, title: 'T20', html_url: 'u20' },
      { number: 21, title: 'T21', html_url: 'u21' },
    ]);
    assert.deepEqual((await reader.openClosing(8)).map((r) => r.number), [21]);
    await reader.openNaming('session_01ABC', RELAY);
    assert.equal(calls.length, 1, 'one read of the open list serves both');
  });

  test('openClosing fails where the list read fails, and reads it again after', async () => {
    let answered = 0;
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues': () => (answered++ === 0
        ? new Response('boom', { status: 404, statusText: 'Not Found' })
        : [{ number: 20, title: 'T20', html_url: 'u20', body: 'Closes #7', pull_request: { url: 'x' } }]),
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    await assert.rejects(reader.openClosing(7), /404/);
    assert.deepEqual((await reader.openClosing(7)).map((r) => r.number), [20]);
  });

  test('checksAt names the App that posted each check run, and none for a status', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/commits/abc/check-runs': { check_runs: [
        { name: 'codeql', conclusion: 'success', app: { id: 57789, slug: 'github-code-scanning' } },
        { name: 'codeql', conclusion: 'failure', app: { id: 15368, slug: 'github-actions' } },
        { name: 'gate', conclusion: null },
      ] },
      'https://api.github.com/repos/acme/factory/commits/abc/status': { statuses: [{ context: 'ci/circleci', state: 'pending' }] },
    });
    assert.deepEqual(await githubReader({ token: 't', repo: 'acme/factory', fetch }).checksAt('abc'), [
      { name: 'codeql', state: 'green', app: 'github-code-scanning' },
      { name: 'codeql', state: 'red', app: 'github-actions' },
      { name: 'gate', state: 'pending' },
      { name: 'ci/circleci', state: 'pending' },
    ]);
  });

  test('commit reads a commit\'s message and its parents', async () => {
    const { fetch } = fakeFetch({ 'https://api.github.com/repos/acme/factory/commits/abc': { sha: 'abc', commit: { message: 'M\n\nClaude-Session: s' }, parents: [{ sha: 'p1' }, { sha: 'p2' }] } });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.commit('abc'), { sha: 'abc', message: 'M\n\nClaude-Session: s', parents: ['p1', 'p2'] });
  });

  test('issue reads an issue\'s or a PR\'s body and which it is, and updateIssue patches it and nothing else', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/12': (init: RequestInit | undefined) => {
        if (init?.method === 'PATCH') {
          assert.deepEqual(JSON.parse(String(init?.body)), { body: 'new body' });
          return { number: 12 };
        }
        return { number: 12, title: 'T', body: null };
      },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.issue(12), { number: 12, body: '', pull: false });
    await reader.updateIssue(12, { body: 'new body' });
    assert.deepEqual(calls.map((c) => c.init?.method ?? 'GET'), ['GET', 'PATCH']);
    const pr = githubReader({ token: 't', repo: 'acme/factory', fetch: fakeFetch({ 'https://api.github.com/repos/acme/factory/issues/13': { number: 13, body: 'b', pull_request: { url: 'u' } } }).fetch });
    assert.deepEqual(await pr.issue(13), { number: 13, body: 'b', pull: true });
  });

  // The PR review's reads and writes.
  test('pullRequest reads what the review needs: title, body, state, draft, base, head, mergeable, and whether GitHub marks its author a bot', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/pulls/10': { number: 10, title: 'T', body: null, state: 'open', draft: true, base: { ref: 'main' }, head: { sha: 'h', ref: 'b' }, mergeable: null, html_url: 'u', author_association: 'MEMBER', user: { login: 'dependabot[bot]', type: 'Bot' } },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.pullRequest(10), { number: 10, title: 'T', body: '', state: 'open', draft: true, base: 'main', headSha: 'h', mergeable: null, html_url: 'u', association: 'MEMBER', author: 'dependabot[bot]', bot: true });
  });

  test('pullFiles pages through a PR\'s changed files', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/pulls/10/files': (_init: RequestInit | undefined, url: string) => {
        const page = Number(new URL(url).searchParams.get('page'));
        return page === 1
          ? Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}`, status: 'modified', additions: 1, deletions: i }))
          : [{ filename: 'moved', status: 'renamed', previous_filename: 'src/billing/entitlements.ts' }, { filename: 'last', status: 'added' }];
      },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    const files = await reader.pullFiles(10);
    assert.equal(files.length, 102);
    // Each file carries its lines added and deleted; a row without them reads as none.
    assert.deepEqual(files[7], { filename: 'f7', status: 'modified', additions: 1, deletions: 7 });
    assert.deepEqual(files.at(-1), { filename: 'last', status: 'added', additions: 0, deletions: 0 });
    // A rename keeps the path it left: moving a file out of a guarded path changes that path.
    assert.deepEqual(files.at(-2), { filename: 'moved', status: 'renamed', previous: 'src/billing/entitlements.ts', additions: 0, deletions: 0 });
    assert.equal(calls.length, 2);
  });

  test('openPulls pages through the open PRs, each with whether it is a draft, its base, its head and head commit, its title, its link and its body', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/pulls': [
        { number: 7, draft: false, title: 'x', html_url: 'https://github.com/acme/factory/pull/7', body: 'Closes #1', base: { ref: 'main' }, head: { ref: 'claude/a', sha: 'a'.repeat(40), repo: { full_name: 'acme/factory' } } },
        { number: 8, draft: true, base: { ref: 'claude/a' }, head: { ref: 'claude/b', sha: 'b'.repeat(40), repo: { full_name: 'someone/fork' } } },
      ],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.openPulls(), [
      { number: 7, draft: false, base: 'main', head: 'claude/a', headSha: 'a'.repeat(40), title: 'x', html_url: 'https://github.com/acme/factory/pull/7', body: 'Closes #1', ...UNREAD },
      { number: 8, draft: true, base: 'claude/a', head: '', headSha: 'b'.repeat(40), title: '', html_url: '', body: '', ...UNREAD },
    ], 'a fork\'s head is not this repository\'s branch, though its commit is its head');
    assert.equal(new URL(calls[0]!.url).searchParams.get('state'), 'open');
  });

  // A periodic's windows (dispatch/periodics.mjs): counted by when each
  // thing happened, never by comparing commits, which stops at 250.
  const SINCE = '2026-10-20T00:00:00Z';
  const page = (url: string) => Number(new URL(url).searchParams.get('page'));

  test('mergedSince lists the PRs merged into a base after a time, oldest first, reading closed PRs newest updated first until they predate it', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ number: 300 + i, title: `PR ${i}`, merged_at: i % 2 === 0 ? `2026-10-2${1 + (i % 5)}T00:00:00Z` : null, updated_at: '2026-10-26T00:00:00Z' }));
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/pulls': (_init: RequestInit | undefined, url: string) => (page(url) === 1 ? full : [
        { number: 12, title: 'Merged just after', merged_at: '2026-10-20T00:00:01Z', updated_at: '2026-10-20T00:00:02Z' },
        { number: 11, title: 'Merged before', merged_at: '2026-10-19T00:00:00Z', updated_at: '2026-10-19T23:00:00Z' },
        { number: 10, title: 'Updated after, merged before', merged_at: '2026-10-18T00:00:00Z', updated_at: '2026-10-21T00:00:00Z' },
      ]),
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    const merged = await reader.mergedSince('trunk', SINCE);
    assert.equal(merged.length, 51);
    assert.deepEqual(merged[0], { number: 12, title: 'Merged just after', at: '2026-10-20T00:00:01Z' });
    assert.ok(merged.every((m, i) => i === 0 || merged[i - 1]!.at <= m.at), 'oldest first');
    assert.equal(calls.length, 2, 'a page whose last PR predates the window ends the read');
    const query = new URL(calls[0]!.url).searchParams;
    assert.deepEqual([query.get('state'), query.get('base'), query.get('sort'), query.get('direction')], ['closed', 'trunk', 'updated', 'desc']);
  });

  test('issuesOpenedSince lists the issues opened after a time, PRs dropped, oldest first, reading newest created first until they predate it', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues': [
        { number: 9, title: 'Newest', created_at: '2026-10-22T00:00:00Z' },
        { number: 8, title: 'A PR', created_at: '2026-10-21T00:00:00Z', pull_request: {} },
        { number: 7, title: 'Older', created_at: '2026-10-21T00:00:00Z' },
        { number: 6, title: 'Before', created_at: '2026-10-19T00:00:00Z' },
      ],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.issuesOpenedSince(SINCE), [
      { number: 7, title: 'Older', at: '2026-10-21T00:00:00Z', labels: [] },
      { number: 9, title: 'Newest', at: '2026-10-22T00:00:00Z', labels: [] },
    ]);
    const query = new URL(calls[0]!.url).searchParams;
    assert.deepEqual([query.get('state'), query.get('sort'), query.get('direction')], ['all', 'created', 'desc']);
  });

  test('issuesClosedSince lists the issues closed after a time, PRs and earlier closes dropped, oldest first', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues': [
        { number: 9, title: 'Closed late', closed_at: '2026-10-23T00:00:00Z' },
        { number: 8, title: 'A PR', closed_at: '2026-10-22T00:00:00Z', pull_request: {} },
        { number: 7, title: 'Closed before, commented after', closed_at: '2026-10-10T00:00:00Z' },
        { number: 6, title: 'Closed early', closed_at: '2026-10-21T00:00:00Z' },
      ],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.issuesClosedSince(SINCE), [
      { number: 6, title: 'Closed early', at: '2026-10-21T00:00:00Z', labels: [] },
      { number: 9, title: 'Closed late', at: '2026-10-23T00:00:00Z', labels: [] },
    ]);
    const query = new URL(calls[0]!.url).searchParams;
    assert.deepEqual([query.get('state'), query.get('since')], ['closed', SINCE]);
  });

  test('issuesOpenedSince and issuesClosedSince give each issue the labels it carries now, by name', async () => {
    const rows = [{ number: 7, title: 'A bug', created_at: '2026-10-21T00:00:00Z', closed_at: '2026-10-21T00:00:00Z', labels: [{ name: 'type: bug' }, { name: 'Sev: 1' }] }];
    const { fetch } = fakeFetch({ 'https://api.github.com/repos/acme/factory/issues': rows });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual((await reader.issuesOpenedSince(SINCE)).map((i) => i.labels), [['type: bug', 'Sev: 1']]);
    assert.deepEqual((await reader.issuesClosedSince(SINCE)).map((i) => i.labels), [['type: bug', 'Sev: 1']]);
  });

  test('given a trust list, issuesOpenedSince and issuesClosedSince keep only the issues whose author it lets in, a bot\'s judged by its login', async () => {
    const rows = [
      { number: 9, title: 'A stranger\'s', created_at: '2026-10-22T00:00:00Z', closed_at: '2026-10-22T00:00:00Z', author_association: 'NONE', user: { login: 'passer-by', type: 'User' } },
      { number: 8, title: 'No association read', created_at: '2026-10-21T12:00:00Z', closed_at: '2026-10-21T12:00:00Z', user: { login: 'someone', type: 'User' } },
      { number: 7, title: 'The owner\'s', created_at: '2026-10-21T00:00:00Z', closed_at: '2026-10-21T00:00:00Z', author_association: 'OWNER', user: { login: 't-d-d', type: 'User' } },
      { number: 6, title: 'A bot\'s', created_at: '2026-10-20T12:00:00Z', closed_at: '2026-10-20T12:00:00Z', author_association: 'COLLABORATOR', user: { login: 'helper[bot]', type: 'Bot' } },
    ];
    const { fetch } = fakeFetch({ 'https://api.github.com/repos/acme/factory/issues': rows });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    const by = ['OWNER', 'MEMBER', 'COLLABORATOR'];
    assert.deepEqual((await reader.issuesOpenedSince(SINCE, by)).map((i) => i.number), [7]);
    assert.deepEqual((await reader.issuesClosedSince(SINCE, by)).map((i) => i.number), [7]);
    assert.deepEqual((await reader.issuesOpenedSince(SINCE)).map((i) => i.number), [6, 7, 8, 9], 'with no list, every issue');
  });

  test('a trust.auto naming dependabot[bot] counts an issue that bot opened in a periodic\'s issuesOpened, and no other bot\'s', async () => {
    const rows = [
      { number: 9, title: 'Another bot\'s', created_at: '2026-10-22T00:00:00Z', closed_at: null, author_association: 'NONE', user: { login: 'renovate[bot]', type: 'Bot' } },
      { number: 8, title: 'Dependabot\'s', created_at: '2026-10-21T12:00:00Z', closed_at: null, author_association: 'NONE', user: { login: 'dependabot[bot]', type: 'Bot' } },
      { number: 7, title: 'The owner\'s', created_at: '2026-10-21T00:00:00Z', closed_at: null, author_association: 'OWNER', user: { login: 't-d-d', type: 'User' } },
    ];
    const { fetch } = fakeFetch({ 'https://api.github.com/repos/acme/factory/issues': rows });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    const read = readConfig(JSON.stringify({ runsOn: { environment: 'my-env' }, trust: { auto: ['OWNER', 'MEMBER', 'COLLABORATOR', 'dependabot[bot]'], task: ['OWNER', 'MEMBER', 'COLLABORATOR', 'dependabot[bot]'] } }));
    assert.ok(read.ok, JSON.stringify(read));
    assert.deepEqual((await reader.issuesOpenedSince(SINCE, autoOf(read.config))).map((i) => i.number), [7, 8]);
  });

  test('given a trust list, issuesOpenedSince and issuesClosedSince let in an issue governor\'s App filed, as the receiver does, and no other App\'s', async () => {
    const rows = [
      { number: 9, title: 'Another App\'s', created_at: '2026-10-22T00:00:00Z', closed_at: '2026-10-22T00:00:00Z', author_association: 'NONE', user: { login: 'other-app[bot]', type: 'Bot' }, performed_via_github_app: { id: 1 } },
      { number: 8, title: 'Governor\'s own', created_at: '2026-10-21T00:00:00Z', closed_at: '2026-10-21T00:00:00Z', author_association: 'NONE', user: { login: 'governor-app[bot]', type: 'Bot' }, performed_via_github_app: { id: 77 } },
    ];
    const { fetch } = fakeFetch({ 'https://api.github.com/repos/acme/factory/issues': rows });
    const by = ['OWNER', 'MEMBER', 'COLLABORATOR'];
    const reader = githubReader({ token: 't', repo: 'acme/factory', appId: 77, fetch });
    assert.deepEqual((await reader.issuesOpenedSince(SINCE, by)).map((i) => i.number), [8]);
    assert.deepEqual((await reader.issuesClosedSince(SINCE, by)).map((i) => i.number), [8]);
    const unnamed = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual((await unnamed.issuesOpenedSince(SINCE, by)).map((i) => i.number), [], 'a reader with no App id owns no issue');
  });

  test('pullsOpenedSince lists the open pull requests opened after a time, oldest first, each with its author, reading newest created first until they predate it', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/pulls': [
        { number: 9, title: 'Bump x from 1 to 2', created_at: '2026-10-22T00:00:00Z', author_association: 'NONE', user: { login: 'dependabot[bot]', type: 'Bot' } },
        { number: 7, title: 'A change', created_at: '2026-10-21T00:00:00Z', author_association: 'OWNER', user: { login: 't-d-d', type: 'User' } },
        { number: 6, title: 'Before', created_at: '2026-10-19T00:00:00Z', author_association: 'OWNER', user: { login: 't-d-d', type: 'User' } },
      ],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.pullsOpenedSince(SINCE), [
      { number: 7, title: 'A change', at: '2026-10-21T00:00:00Z', author: 't-d-d', bot: false },
      { number: 9, title: 'Bump x from 1 to 2', at: '2026-10-22T00:00:00Z', author: 'dependabot[bot]', bot: true },
    ]);
    const query = new URL(calls[0]!.url).searchParams;
    assert.deepEqual([query.get('state'), query.get('sort'), query.get('direction')], ['open', 'created', 'desc'], 'a pull request closed before the check is not read');
  });

  test('given a trust list, pullsOpenedSince keeps only the pull requests whose author it lets in, a bot\'s judged by its login', async () => {
    const rows = [
      { number: 9, title: 'Another bot\'s', created_at: '2026-10-22T00:00:00Z', author_association: 'NONE', user: { login: 'renovate[bot]', type: 'Bot' } },
      { number: 8, title: 'Dependabot\'s', created_at: '2026-10-21T12:00:00Z', author_association: 'NONE', user: { login: 'dependabot[bot]', type: 'Bot' } },
      { number: 7, title: 'A stranger\'s', created_at: '2026-10-21T06:00:00Z', author_association: 'NONE', user: { login: 'passer-by', type: 'User' } },
      { number: 6, title: 'The owner\'s', created_at: '2026-10-21T00:00:00Z', author_association: 'OWNER', user: { login: 't-d-d', type: 'User' } },
    ];
    const { fetch } = fakeFetch({ 'https://api.github.com/repos/acme/factory/pulls': rows });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual((await reader.pullsOpenedSince(SINCE, ['OWNER', 'MEMBER', 'COLLABORATOR'])).map((p) => p.number), [6]);
    assert.deepEqual((await reader.pullsOpenedSince(SINCE, ['OWNER', 'MEMBER', 'COLLABORATOR', 'dependabot[bot]'])).map((p) => p.number), [6, 8]);
  });

  test('branchHead reads the commit a branch is at', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/git/ref/heads/main': { ref: 'refs/heads/main', object: { sha: 'a'.repeat(40), type: 'commit' } },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.equal(await reader.branchHead('main'), 'a'.repeat(40));
  });

  test('branchHead refuses a ref that names no commit, rather than answer an empty id', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/git/ref/heads/main': { ref: 'refs/heads/main', object: {} },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    await assert.rejects(reader.branchHead('main'), /main/);
  });

  test('ticket reads an issue\'s title, body, state, label names, and who opened it', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/12': { number: 12, title: 'T', body: null, state: 'open', labels: [{ name: 'mode: afk' }, 'type: nfr'], user: { login: 'stranger' }, author_association: 'CONTRIBUTOR' },
      'https://api.github.com/repos/acme/factory/issues/13': { number: 13, title: 'T', body: '', state: 'open', labels: [] },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.ticket(12), { number: 12, title: 'T', body: '', state: 'open', labels: ['mode: afk', 'type: nfr'], pull: false, author: 'stranger', association: 'CONTRIBUTOR' });
    // An association not read is none: no say in the repo.
    assert.equal((await reader.ticket(13)).association, 'NONE');
  });

  test('labelAdds pages through an issue\'s events for its label additions, each with when, the login that added it, whether a bot did, and whether the reader\'s own App did', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/events': (_init: RequestInit | undefined, url: string) => {
        const page = Number(new URL(url).searchParams.get('page'));
        return page === 1
          ? Array.from({ length: 100 }, () => ({ event: 'unlabeled', label: { name: 'mode: afk' }, created_at: 'a', actor: { login: 'p', type: 'User' } }))
          : [
            { event: 'labeled', label: { name: 'mode: afk' }, created_at: 'b', actor: { login: 'stranger', type: 'User' }, performed_via_github_app: null },
            { event: 'labeled', label: { name: 'workflow: ready for development' }, created_at: 'c', actor: { login: 'governor-app[bot]', type: 'Bot' }, performed_via_github_app: { id: 5075844 } },
            { event: 'labeled', label: { name: 'mode: afk' }, created_at: 'd', actor: { login: 'github-actions[bot]', type: 'Bot' }, performed_via_github_app: { id: 15368 } },
            { event: 'closed', created_at: 'e', actor: { login: 'p' } },
          ];
      },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', appId: 5075844, fetch });
    assert.deepEqual(await reader.labelAdds(10), [
      { label: 'mode: afk', at: 'b', actor: 'stranger', bot: false, ours: false },
      { label: 'workflow: ready for development', at: 'c', actor: 'governor-app[bot]', bot: true, ours: true },
      { label: 'mode: afk', at: 'd', actor: 'github-actions[bot]', bot: true, ours: false },
    ]);
    assert.equal(calls.length, 2);
    // A reader that does not know its App owns no add.
    const blind = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.equal((await blind.labelAdds(10)).some((r) => r.ours), false);
  });

  test('repoOwnerType reads whether the repo\'s owner is a user or an organization', async () => {
    const { fetch } = fakeFetch({ 'https://api.github.com/repos/acme/factory': { full_name: 'acme/factory', owner: { login: 'acme', type: 'Organization' } } });
    assert.equal(await githubReader({ token: 't', repo: 'acme/factory', fetch }).repoOwnerType(), 'Organization');
  });

  test('outsideCollaborators pages through the repo\'s outside collaborators for their logins', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/collaborators': (_init: RequestInit | undefined, url: string) => {
        assert.equal(new URL(url).searchParams.get('affiliation'), 'outside');
        return Number(new URL(url).searchParams.get('page')) === 1 ? Array.from({ length: 100 }, (_, i) => ({ login: `p${i}` })) : [{ login: 'pat' }];
      },
    });
    const logins = await githubReader({ token: 't', repo: 'acme/factory', fetch }).outsideCollaborators();
    assert.equal(logins.length, 101);
    assert.equal(logins.at(-1), 'pat');
    assert.equal(calls.length, 2);
  });

  // A narrowed trust.start looks up every ready ticket's adder, so a turn
  // reads the owner type and the list once, not once a ticket.
  test('repoOwnerType and outsideCollaborators read the repo once a reader', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory': { full_name: 'acme/factory', owner: { login: 'acme', type: 'Organization' } },
      'https://api.github.com/repos/acme/factory/collaborators': [{ login: 'pat' }],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    for (let i = 0; i < 3; i += 1) {
      assert.equal(await reader.repoOwnerType(), 'Organization');
      assert.deepEqual(await reader.outsideCollaborators(), ['pat']);
    }
    assert.equal(calls.length, 2);
  });

  // A bridge entry's label counts where an admin added it (`pickupRun`,
  // dispatch/pickup.mjs), and a turn may judge many tickets one person readied.
  test('permissionOf reads a login\'s permission on the repo, once a login a reader', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/collaborators/pat/permission': { permission: 'admin', role_name: 'admin', user: { login: 'pat' } },
      'https://api.github.com/repos/acme/factory/collaborators/sam/permission': { permission: 'write', role_name: 'maintain', user: { login: 'sam' } },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    for (let i = 0; i < 2; i += 1) {
      assert.equal(await reader.permissionOf('pat'), 'admin');
      assert.equal(await reader.permissionOf('Pat'), 'admin');
      assert.equal(await reader.permissionOf('sam'), 'write');
    }
    assert.equal(calls.length, 2);
  });

  // An outside collaborator cut off past the last page would read as a
  // member, a failed lookup taken for someone in trust.start.
  test('outsideCollaborators throws where the list fills every page it reads', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/collaborators': (_init: RequestInit | undefined, url: string) =>
        Array.from({ length: 100 }, (_, i) => ({ login: `p${new URL(url).searchParams.get('page')}-${i}` })),
    });
    await assert.rejects(githubReader({ token: 't', repo: 'acme/factory', fetch }).outsideCollaborators(), /outside collaborators/);
  });

  // The shipping turn judges a ticket governor's App filed as it judges
  // that App's PRs: every trust list lets it in.
  test('ticket marks an issue the reader\'s own App opened, and no other bot\'s', async () => {
    const app = { type: 'Bot', login: 'governor-app[bot]' };
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/12': { number: 12, title: 'T', body: '', state: 'open', labels: [], user: app, performed_via_github_app: { id: 7 } },
      'https://api.github.com/repos/acme/factory/issues/13': { number: 13, title: 'T', body: '', state: 'open', labels: [], user: app, performed_via_github_app: { id: 8 } },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', appId: 7, fetch });
    assert.equal((await reader.ticket(12)).app, true);
    assert.equal((await reader.ticket(13)).app, undefined);
  });

  // A fire naming issues reads each on its own and orders them oldest first.
  test('ticket carries its creation time, where the issue has one', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/12': { number: 12, title: 'T', body: '', state: 'open', labels: [], created_at: '2026-09-12T00:00:00Z' },
    });
    assert.equal((await githubReader({ token: 't', repo: 'acme/factory', fetch }).ticket(12)).created_at, '2026-09-12T00:00:00Z');
  });

  test('ticket carries what its `Blocked until:` line says', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/12': { number: 12, title: 'T', body: 'Blocked until: 2026-11-05\n\nWork.', state: 'open', labels: [] },
    });
    assert.deepEqual((await githubReader({ token: 't', repo: 'acme/factory', fetch }).ticket(12)).wait, { until: '2026-11-05' });
  });

  test('ticket carries its open blocker count from its dependency summary, where it has one', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/12': { number: 12, title: 'T', body: '', state: 'open', labels: [], issue_dependencies_summary: { blocked_by: 1, total_blocked_by: 2 } },
    });
    assert.equal((await githubReader({ token: 't', repo: 'acme/factory', fetch }).ticket(12)).openBlockers, 1);
  });

  test('allComments pages through a whole thread, each marked with whether the reader\'s own App posted it', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/comments': (_init: RequestInit | undefined, url: string) => {
        const page = Number(new URL(url).searchParams.get('page'));
        return page === 1
          ? Array.from({ length: 100 }, (_, i) => ({ id: i, body: 'b', created_at: 'c', user: { type: 'User', login: 'p' }, performed_via_github_app: null }))
          : [
            { id: 998, body: 'other', created_at: 'd', user: { type: 'Bot', login: 'github-actions[bot]' }, performed_via_github_app: { id: 15368 } },
            // A person acting through the App with a user access token: still a person's comment.
            { id: 997, body: 'person', created_at: 'd', user: { type: 'User', login: 'p' }, performed_via_github_app: { id: 5075844 } },
            { id: 999, body: 'last', created_at: 'd', user: { type: 'Bot', login: 'governor-app[bot]' }, performed_via_github_app: { id: 5075844 } },
          ];
      },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', appId: 5075844, fetch });
    const rows = await reader.allComments(10);
    assert.equal(rows.length, 103);
    assert.deepEqual(rows.at(-1), { id: 999, body: 'last', created_at: 'd', ours: true });
    assert.deepEqual(rows.map((r) => r.ours).filter(Boolean).length, 1);
    assert.equal(calls.length, 2);
    // A reader that does not know its App trusts no comment.
    const blind = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.equal((await blind.allComments(10)).some((r) => r.ours), false);
  });

  test('labelRemovals pages through an issue\'s events for its label removals, each marked with whether the reader\'s own App made it', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/events': (_init: RequestInit | undefined, url: string) => {
        const page = Number(new URL(url).searchParams.get('page'));
        return page === 1
          ? Array.from({ length: 100 }, () => ({ event: 'labeled', label: { name: 'mode: afk' }, created_at: 'a', actor: { type: 'User' }, performed_via_github_app: null }))
          : [
            { event: 'unlabeled', label: { name: 'mode: afk' }, created_at: '2026-11-02T10:00:00Z', actor: { type: 'Bot', login: 'governor-app[bot]' }, performed_via_github_app: { id: 5075844 } },
            { event: 'unlabeled', label: { name: 'workflow: ready for development' }, created_at: '2026-11-02T10:00:01Z', actor: { type: 'User', login: 'p' }, performed_via_github_app: null },
            { event: 'closed', created_at: 'c', actor: { type: 'User' } },
          ];
      },
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', appId: 5075844, fetch });
    assert.deepEqual(await reader.labelRemovals(10), [
      { label: 'mode: afk', at: '2026-11-02T10:00:00Z', ours: true },
      { label: 'workflow: ready for development', at: '2026-11-02T10:00:01Z', ours: false },
    ]);
    assert.equal(calls.length, 2);
    // A reader that does not know its App owns no removal.
    const blind = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.equal((await blind.labelRemovals(10)).some((r) => r.ours), false);
  });

  test('updateComment patches a comment\'s body by its id', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/comments/55': (init: RequestInit | undefined) => {
        assert.equal(init?.method, 'PATCH');
        assert.deepEqual(JSON.parse(String(init?.body)), { body: 'new' });
        return { id: 55 };
      },
    });
    await githubReader({ token: 't', repo: 'acme/factory', fetch }).updateComment(55, 'new');
    assert.equal(calls.length, 1);
  });

  test('merge puts a merge commit, pinned to the head the review read', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/pulls/10/merge': (init: RequestInit | undefined) => {
        assert.equal(init?.method, 'PUT');
        assert.deepEqual(JSON.parse(String(init?.body)), { merge_method: 'merge', sha: 'h' });
        return { merged: true, sha: 'm' };
      },
    });
    assert.deepEqual(await githubReader({ token: 't', repo: 'acme/factory', fetch }).merge(10, { sha: 'h' }), { merged: true, sha: 'm' });
    assert.equal(calls.length, 1);
  });

  test('a merge the App may not make is refused out loud, with GitHub\'s reason', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/pulls/10/merge': new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), { status: 403, statusText: 'Forbidden' }),
    });
    await assert.rejects(githubReader({ token: 't', repo: 'acme/factory', fetch }).merge(10, { sha: 'h' }), /403.*not accessible/);
  });

  test('ciRuns reads a workflow\'s runs at one commit by its file name, each with its workflow file', async () => {
    const sha = 'a'.repeat(40);
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/actions/workflows/ci.yml/runs': { total_count: 1, workflow_runs: [{ id: 5, path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'failure', event: 'pull_request', head_branch: 'claude/x', head_sha: sha, html_url: 'h', created_at: '2026-09-27T11:57:47Z', name: 'CI' }] },
    });
    const runs = await githubReader({ token: 't', repo: 'acme/factory', fetch }).ciRuns('.github/workflows/ci.yml', sha);
    assert.deepEqual(runs, [{ id: 5, path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'failure', event: 'pull_request', head_branch: 'claude/x', head_sha: sha, html_url: 'h', created_at: '2026-09-27T11:57:47Z' }]);
    assert.equal(new URL(calls[0]!.url).searchParams.get('head_sha'), sha);
  });

  test('workflowRuns takes a workflow id', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/actions/workflows/77/runs': { total_count: 0, workflow_runs: [] },
    });
    assert.deepEqual(await githubReader({ token: 't', repo: 'acme/factory', fetch }).workflowRuns('77', {}), []);
    assert.equal(calls.length, 1);
  });

  // A body write sets the body it carries, but its caller built that body
  // from an earlier read. Resent after a write GitHub saved and answered 502,
  // it would undo an edit made in the pause, such as a session taking the
  // issue. So only a caller that marks it, the heartbeat, has it resent.
  const bodyWrites = (first: number | 'drop') => {
    const sent: Array<{ method: string, url: string, body: unknown }> = [];
    const waits: number[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      sent.push({ method: init?.method ?? 'GET', url, body: JSON.parse(String(init?.body)) });
      if (sent.length > 1) return new Response('{}', { status: 200 });
      if (first === 'drop') throw new TypeError('fetch failed');
      return new Response('{"message":"boom"}', { status: first, statusText: 'Bad Gateway' });
    }) as unknown as typeof globalThis.fetch;
    return { sent, waits, reader: githubReader({ token: 't', repo: 'acme/factory', fetch, sleep: async (ms: number) => { waits.push(ms); } }) };
  };
  const patch = (path: string) => ({ method: 'PATCH', url: `https://api.github.com/repos/acme/factory/${path}`, body: { body: 'new body' } });

  test('updateIssue marked to resend, answered with a 502 or a dropped connection and then a 200, succeeds after two sends of the same body', async () => {
    for (const first of [502, 'drop'] as const) {
      const { sent, waits, reader } = bodyWrites(first);
      await reader.updateIssue(7, { body: 'new body' }, { resend: true });
      assert.deepEqual(sent, [patch('issues/7'), patch('issues/7')], String(first));
      assert.deepEqual(waits, [1_000], 'it pauses before its resend as a read does');
    }
  });

  test('updateIssue not marked, and updatePull, answered with a 502 are sent once and fail', async () => {
    const issue = bodyWrites(502);
    await assert.rejects(issue.reader.updateIssue(7, { body: 'new body' }), /502/);
    assert.deepEqual(issue.sent, [patch('issues/7')]);
    const pull = bodyWrites(502);
    await assert.rejects(pull.reader.updatePull(7, { body: 'new body' }), /502/);
    assert.deepEqual(pull.sent, [patch('pulls/7')]);
  });
});

describe('githubApi', () => {
  test('calls the path under the API host as the token, and parses the answer', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/repos/acme/factory/hooks': (init: RequestInit | undefined) =>
        init?.method === 'POST' ? { id: 9, ...JSON.parse(String(init.body)) } : [{ id: 1 }],
    });
    const api = githubApi({ token: 'ghs_t', fetch });
    assert.deepEqual(await api('GET', '/repos/acme/factory/hooks'), [{ id: 1 }]);
    assert.deepEqual(await api('POST', '/repos/acme/factory/hooks', { name: 'web' }), { id: 9, name: 'web' });
    assert.equal(new Headers(calls[0]!.init?.headers).get('authorization'), 'Bearer ghs_t');
    assert.equal(calls[1]?.init?.method, 'POST');
  });

  // A 403 from an App without the Webhooks permission says so only in the
  // body; the status alone reads as any other refusal.
  test('a refusal carries the API\'s message beside the status', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/hooks': new Response(
        '{"message":"Resource not accessible by integration"}',
        { status: 403, statusText: 'Forbidden' },
      ),
    });
    const api = githubApi({ token: 't', fetch });
    await assert.rejects(api('POST', '/repos/acme/factory/hooks', {}), /403.*Resource not accessible by integration/);
  });
  // A dropped connection throws `TypeError: fetch failed` before any answer:
  // one under the review's promotion read failed a dispatcher turn in dev.
  // A GET is safe to send again; a write may have landed, so it is not.
  test('a GET whose connection drops is sent again, after a pause, until one answers', async () => {
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      if (calls < 3) throw new TypeError('fetch failed');
      return new Response('[{"id":1}]', { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const waits: number[] = [];
    const api = githubApi({ token: 't', fetch, sleep: async (ms: number) => { waits.push(ms); } });
    assert.deepEqual(await api('GET', '/repos/acme/factory/hooks'), [{ id: 1 }]);
    assert.equal(calls, 3);
    assert.equal(waits.length, 2);
    assert.ok(waits[0]! > 0 && waits[1]! > waits[0]!, `each pause is longer than the last: ${waits}`);
  });

  // fetch resolves on the headers: a connection that drops mid-body throws
  // from the read (`TypeError: terminated`), after the answer began.
  test('a GET whose connection drops while its body is read is sent again', async () => {
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(new ReadableStream({ start: (c) => { c.error(new TypeError('terminated')); } }), { status: 200 });
      }
      return new Response('[{"id":1}]', { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const api = githubApi({ token: 't', fetch, sleep: async () => {} });
    assert.deepEqual(await api('GET', '/repos/acme/factory/hooks'), [{ id: 1 }]);
    assert.equal(calls, 2);
  });

  test('a GET named in lower case is a GET: a dropped one is sent again', async () => {
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      if (calls < 2) throw new TypeError('fetch failed');
      return new Response('[]', { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const api = githubApi({ token: 't', fetch, sleep: async () => {} });
    assert.deepEqual(await api('get', '/repos/acme/factory/hooks'), []);
    assert.equal(calls, 2);
  });

  test('a GET whose connection keeps dropping gives up with the transport error', async () => {
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      throw new TypeError('fetch failed');
    }) as unknown as typeof globalThis.fetch;
    const api = githubApi({ token: 't', fetch, sleep: async () => {} });
    await assert.rejects(api('GET', '/repos/acme/factory/hooks'), /fetch failed/);
    assert.equal(calls, 3);
  });

  test('a write whose connection drops is not sent again', async () => {
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      throw new TypeError('fetch failed');
    }) as unknown as typeof globalThis.fetch;
    const api = githubApi({ token: 't', fetch, sleep: async () => {} });
    await assert.rejects(api('POST', '/repos/acme/factory/hooks', {}), /fetch failed/);
    assert.equal(calls, 1);
  });

  // GitHub words a rate limit several ways ("API rate limit exceeded",
  // "secondary rate limit", none at all on a 429); the status and headers
  // say it, and a secondary limit's body where they do not.
  test('a refusal says whether it is a rate limit, so a caller never reads the text', async () => {
    const refusal = async (response: Response) => {
      const api = githubApi({ token: 't', fetch: (async () => response) as unknown as typeof globalThis.fetch, sleep: async () => {} });
      return api('GET', '/repos/acme/factory/hooks').then(() => assert.fail('no refusal'), (e: { rateLimited?: unknown }) => e.rateLimited);
    };
    const forbidden = (headers: Record<string, string>) => new Response('{"message":"Access restricted"}', { status: 403, statusText: 'Forbidden', headers });
    assert.equal(await refusal(new Response('', { status: 429, statusText: 'Too Many Requests' })), true, 'a 429');
    assert.equal(await refusal(forbidden({ 'x-ratelimit-remaining': '0' })), true, 'a 403 with the primary limit spent');
    assert.equal(await refusal(forbidden({ 'retry-after': '60' })), true, 'a 403 with a secondary limit\'s retry-after');
    // GitHub sends a secondary limit with neither header at times: its body says so.
    const secondary = new Response('{"message":"You have exceeded a secondary rate limit. Please wait a few minutes before you try again."}', { status: 403, statusText: 'Forbidden', headers: { 'x-ratelimit-remaining': '4999' } });
    assert.equal(await refusal(secondary), true, 'a 403 whose body names a secondary limit, with no retry-after');
    assert.equal(await refusal(forbidden({ 'x-ratelimit-remaining': '4999' })), false, 'a 403 with calls to spare');
    assert.equal(await refusal(new Response('{"message":"API rate limit exceeded"}', { status: 502, statusText: 'Bad Gateway' })), false, 'a 502, whatever it says');
  });

  // A private repo on GitHub's free plan lacks some features (rulesets); the
  // 403's body is the one place GitHub says so.
  test('a refusal says whether the repo\'s plan lacks the feature, so a caller never reads the text', async () => {
    const refusal = async (response: Response) => {
      const api = githubApi({ token: 't', fetch: (async () => response) as unknown as typeof globalThis.fetch });
      return api('GET', '/repos/acme/factory/rules/branches/main').then(() => assert.fail('no refusal'), (e: { planLimited?: unknown }) => e.planLimited);
    };
    const answer = (status: number, message: string) => new Response(JSON.stringify({ message }), { status, statusText: 'Refused' });
    assert.equal(await refusal(answer(403, 'Upgrade to GitHub Pro or make this repository public to enable this feature.')), true, 'a 403 naming the plan');
    assert.equal(await refusal(answer(403, 'Upgrade to GitHub Team to enable this feature.')), true, 'a 403 naming another plan');
    assert.equal(await refusal(answer(403, 'Resource not accessible by integration')), false, 'a 403 for a permission the App lacks');
    assert.equal(await refusal(answer(404, 'Upgrade to GitHub Pro or make this repository public to enable this feature.')), false, 'a 404, whatever it says');
  });

  // An answer that shows nothing changed, a server error or a short rate
  // limit, is a blip the next send clears, as a dropped connection is.
  // Before these, one 502 failed a whole dispatcher turn.
  const answers = (statuses: Array<number | Response>) => {
    const calls: string[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      const next = statuses[Math.min(calls.length, statuses.length) - 1]!;
      if (next instanceof Response) return next;
      return next === 200 ? new Response('[{"id":1}]', { status: 200 }) : new Response('{"message":"boom"}', { status: next, statusText: 'Refused' });
    }) as unknown as typeof globalThis.fetch;
    const waits: number[] = [];
    const logged: Array<{ event: string, context: Record<string, unknown> }> = [];
    const io = {
      fetch,
      sleep: async (ms: number) => { waits.push(ms); },
      log: (event: string, context: Record<string, unknown> = {}) => { logged.push({ event, context }); },
    };
    return { calls, waits, logged, io };
  };

  test('a GET answered with a server error and then a 200 succeeds, and logs one resend', async () => {
    const { calls, waits, logged, io } = answers([502, 200]);
    const api = githubApi({ token: 't', ...io });
    assert.deepEqual(await api('GET', '/repos/acme/factory/hooks'), [{ id: 1 }]);
    assert.equal(calls.length, 2);
    assert.deepEqual(waits, [1_000]);
    assert.deepEqual(logged, [{ event: 'dispatch-github-retry', context: { level: 'info', method: 'GET', path: '/repos/acme/factory/hooks', status: 502, try: 1 } }]);
  });

  test('a GET is resent after each server error, 500, 502, 503 and 504, pausing longer each time', async () => {
    for (const status of [500, 502, 503, 504]) {
      const { calls, waits, io } = answers([status, status, 200]);
      assert.deepEqual(await githubApi({ token: 't', ...io })('GET', '/repos/acme/factory/hooks'), [{ id: 1 }], String(status));
      assert.equal(calls.length, 3, String(status));
      assert.deepEqual(waits, [1_000, 2_000], String(status));
    }
  });

  test('a server error that gives a retry-after waits it, and one asking for more than 10 seconds is not resent', async () => {
    const after = (seconds: string) => new Response('{}', { status: 503, statusText: 'Service Unavailable', headers: { 'retry-after': seconds } });
    const short = answers([after('5'), 200]);
    assert.deepEqual(await githubApi({ token: 't', ...short.io })('GET', '/repos/acme/factory/hooks'), [{ id: 1 }]);
    assert.deepEqual(short.waits, [5_000]);
    const long = answers([after('30'), 200]);
    await assert.rejects(githubApi({ token: 't', ...long.io })('GET', '/repos/acme/factory/hooks'), /503/);
    assert.equal(long.calls.length, 1);
  });

  test('a GET answered 503 on all 3 sends fails as today, with its status', async () => {
    const { calls, logged, io } = answers([503]);
    await assert.rejects(githubApi({ token: 't', ...io })('GET', '/repos/acme/factory/hooks'), (e: { status?: unknown, rateLimited?: unknown }) => {
      assert.equal(e.status, 503);
      assert.equal(e.rateLimited, false);
      return true;
    });
    assert.equal(calls.length, 3);
    assert.deepEqual(logged.map((l) => l.event), ['dispatch-github-retry', 'dispatch-github-retry', 'dispatch-github-resends-off'], 'one line per resend, and the last failure turns resends off');
  });

  test('a GET rate limited for 10 seconds or less waits what GitHub asks and is sent again; a longer limit fails at once', async () => {
    const limited = (status: number, after: string) => new Response('{"message":"You have exceeded a secondary rate limit."}', { status, statusText: 'Refused', headers: { 'retry-after': after } });
    const short = answers([limited(429, '2'), 200]);
    assert.deepEqual(await githubApi({ token: 't', ...short.io })('GET', '/repos/acme/factory/hooks'), [{ id: 1 }]);
    assert.equal(short.calls.length, 2);
    assert.deepEqual(short.waits, [2_000]);
    assert.equal(short.logged[0]?.context['status'], 429);

    const forbidden = answers([limited(403, '10'), 200]);
    assert.deepEqual(await githubApi({ token: 't', ...forbidden.io })('GET', '/repos/acme/factory/hooks'), [{ id: 1 }], 'a 403 the reader classes as rate limited, at the 10-second edge');
    assert.deepEqual(forbidden.waits, [10_000]);

    const long = answers([limited(429, '60'), 200]);
    await assert.rejects(githubApi({ token: 't', ...long.io })('GET', '/repos/acme/factory/hooks'), (e: { status?: unknown, rateLimited?: unknown }) => {
      assert.equal(e.status, 429);
      assert.equal(e.rateLimited, true);
      return true;
    });
    assert.equal(long.calls.length, 1);
    assert.deepEqual(long.waits, []);

    // A limit that names no wait does not say a short one will do.
    const unsaid = answers([new Response('', { status: 429, statusText: 'Too Many Requests' }), 200]);
    await assert.rejects(githubApi({ token: 't', ...unsaid.io })('GET', '/repos/acme/factory/hooks'), /429/);
    assert.equal(unsaid.calls.length, 1);
  });

  test('a write not marked safe to repeat is sent once, whether answered with a server error or dropped', async () => {
    const answered = answers([502, 200]);
    await assert.rejects(githubApi({ token: 't', ...answered.io })('POST', '/repos/acme/factory/hooks', {}), /502/);
    assert.equal(answered.calls.length, 1);
    assert.deepEqual(answered.logged, []);
    const limited = answers([new Response('', { status: 429, headers: { 'retry-after': '1' } }), 200]);
    await assert.rejects(githubApi({ token: 't', ...limited.io })('PATCH', '/repos/acme/factory/issues/1', {}), /429/);
    assert.equal(limited.calls.length, 1);
  });

  test('any other answer is sent once: a 404, a 422, and a 403 for a missing permission', async () => {
    const permission = new Response('{"message":"Resource not accessible by integration"}', { status: 403, statusText: 'Forbidden' });
    for (const answer of [404, 422, permission]) {
      const { calls, logged, io } = answers([answer, 200]);
      await assert.rejects(githubApi({ token: 't', ...io })('GET', '/repos/acme/factory/hooks'), /40[34]|422/);
      assert.equal(calls.length, 1, String(answer instanceof Response ? answer.status : answer));
      assert.deepEqual(logged, []);
    }
  });

  test('a dropped connection that is resent logs its error and the try', async () => {
    let sent = 0;
    const logged: Array<Record<string, unknown>> = [];
    const fetch = (async () => {
      sent += 1;
      if (sent === 1) throw new TypeError('fetch failed');
      return new Response('[]', { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const api = githubApi({ token: 't', fetch, sleep: async () => {}, log: (event: string, context: Record<string, unknown> = {}) => { logged.push({ event, ...context }); } });
    assert.deepEqual(await api('GET', '/repos/acme/factory/hooks'), []);
    assert.deepEqual(logged, [{ event: 'dispatch-github-retry', level: 'info', method: 'GET', path: '/repos/acme/factory/hooks', error: 'fetch failed', try: 1 }]);
  });

  test('the token mint resends a server error too', async () => {
    const { fetch: answer } = fakeFetch({
      'https://api.github.com/repos/acme/factory/installation': { id: 7 },
      'https://api.github.com/app/installations/7/access_tokens': { token: 'ghs_x' },
    });
    const failed = new Set<string>();
    const logged: string[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      if (!failed.has(url)) {
        failed.add(url);
        return new Response('{}', { status: 503, statusText: 'Service Unavailable' });
      }
      return answer(url, init);
    }) as unknown as typeof globalThis.fetch;
    const token = await installationToken({ appId: '1', privateKeyPem: PEM, repo: 'acme/factory', fetch, sleep: async () => {}, log: (event: string) => { logged.push(event); } });
    assert.equal(token, 'ghs_x');
    assert.deepEqual(logged, ['dispatch-github-retry', 'dispatch-github-retry']);
  });

  // In an outage every read would take 3 sends and 3 seconds of pauses
  // before it failed, and a sweep or a review could spend its window on
  // reads that were always going to fail. One call that spends its sends
  // stops the resends for the rest of the turn, as a failed message resend
  // does in dispatch/deliveries.mjs.
  test('once one call has spent its sends, every later call sharing the turn\'s switch is sent once', async () => {
    const resends = turnResends();
    const outage = answers([503]);
    await assert.rejects(githubApi({ token: 't', ...outage.io, resends })('GET', '/repos/acme/factory/hooks'), /503/);
    assert.equal(outage.calls.length, 3);
    assert.deepEqual(outage.logged.map((l) => l.event), ['dispatch-github-retry', 'dispatch-github-retry', 'dispatch-github-resends-off']);
    assert.deepEqual(outage.logged[2]?.context, { level: 'warn', method: 'GET', path: '/repos/acme/factory/hooks', status: 503 });

    const later = answers([502, 200]);
    await assert.rejects(githubApi({ token: 't', ...later.io, resends })('GET', '/repos/acme/factory/pulls'), (e: { status?: unknown }) => e.status === 502);
    assert.equal(later.calls.length, 1, 'another client on the same switch');
    assert.deepEqual(later.waits, []);
    assert.deepEqual(later.logged, []);

    const reader = answers([502, 200]);
    await assert.rejects(githubReader({ token: 't', repo: 'acme/factory', ...reader.io, resends }).configFile(), /502/);
    assert.equal(reader.calls.length, 1, 'the reader');

    const minted = answers([503, 200]);
    await assert.rejects(installationToken({ appId: '1', privateKeyPem: PEM, repo: 'acme/factory', ...minted.io, resends }), /503/);
    assert.equal(minted.calls.length, 1, 'the token mint');

    const listed = answers([503, 200]);
    await assert.rejects(appInstallations({ appId: '1', privateKeyPem: PEM, owners: ['acme'], ...listed.io, resends }), /503/);
    assert.equal(listed.calls.length, 1, 'the installations list');
  });

  test('a call that recovers on a resend, or ends on an answer never resent, leaves the turn\'s resends on', async () => {
    const resends = turnResends();
    await githubApi({ token: 't', ...answers([502, 503, 200]).io, resends })('GET', '/repos/acme/factory/hooks');
    await assert.rejects(githubApi({ token: 't', ...answers([502, 404]).io, resends })('GET', '/repos/acme/factory/hooks'), /404/);
    await assert.rejects(githubApi({ token: 't', ...answers([502]).io, resends })('POST', '/repos/acme/factory/hooks', {}), /502/);
    const after = answers([502, 200]);
    assert.deepEqual(await githubApi({ token: 't', ...after.io, resends })('GET', '/repos/acme/factory/hooks'), [{ id: 1 }]);
    assert.equal(after.calls.length, 2);
  });

  // GitHub limits each installation token on its own, and the bare schedule
  // turn reads several installations: one token's limit is no outage, and
  // should not cost another repo its resends.
  test('a call that spends its sends on a short rate limit leaves the turn\'s resends on', async () => {
    const resends = turnResends();
    const limited = answers([new Response('', { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': '1' } })]);
    await assert.rejects(githubApi({ token: 't', ...limited.io, resends })('GET', '/repos/acme/factory/hooks'), /429/);
    assert.equal(limited.calls.length, 3);
    assert.deepEqual(limited.logged.map((l) => l.event), ['dispatch-github-retry', 'dispatch-github-retry']);
    const other = answers([502, 200]);
    assert.deepEqual(await githubApi({ token: 'u', ...other.io, resends })('GET', '/repos/acme/other/hooks'), [{ id: 1 }]);
    assert.equal(other.calls.length, 2);
  });

  test('clients without a shared switch do not stop each other\'s resends', async () => {
    await assert.rejects(githubApi({ token: 't', ...answers([503]).io })('GET', '/repos/acme/factory/hooks'), /503/);
    const other = answers([502, 200]);
    assert.deepEqual(await githubApi({ token: 't', ...other.io })('GET', '/repos/acme/factory/hooks'), [{ id: 1 }]);
    assert.equal(other.calls.length, 2);
  });

  test('the reader and the token mint resend a dropped call', async () => {
    const { fetch: answer } = fakeFetch({
      'https://api.github.com/repos/acme/factory/actions/workflows/deliver.yml/runs': { workflow_runs: [] },
      'https://api.github.com/repos/acme/factory/installation': { id: 7 },
      'https://api.github.com/app/installations/7/access_tokens': { token: 'ghs_x' },
    });
    // Each call's first send drops, the mint's POST included: a second
    // token minted is harmless, so the mint is resent like a read.
    const dropped = new Set<string>();
    const fetch = (async (url: string, init?: RequestInit) => {
      if (!dropped.has(url)) {
        dropped.add(url);
        throw new TypeError('fetch failed');
      }
      return answer(url, init);
    }) as unknown as typeof globalThis.fetch;
    const sleep = async () => {};
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch, sleep });
    assert.deepEqual(await reader.workflowRuns('deliver.yml', {}), []);
    assert.equal(await installationToken({ appId: '1', privateKeyPem: PEM, repo: 'acme/factory', fetch, sleep }), 'ghs_x');
  });
});

describe('a served repo\'s reads', () => {
  test('readyIssues asks for every ready label the repo names', async () => {
    const { fetch, calls } = fakeFetch({ 'https://api.github.com/repos/t-d-d/askme-mcp/issues': [] });
    await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch }).readyIssues(['mode: afk', 'ready']);
    assert.equal(new URL(calls[0]!.url).searchParams.get('labels'), 'mode: afk,ready');
  });

  test('configFile reads the file off the default branch; GitHub\'s 404 is no file, any other refusal throws', async () => {
    const path = `https://api.github.com/repos/t-d-d/askme-mcp/contents/${CONFIG_PATH}`;
    const text = '{"environment":"env_1"}';
    const { fetch, calls } = fakeFetch({ [path]: { type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64') } });
    assert.equal(await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch }).configFile(), text);
    assert.equal(calls[0]!.url, path, 'no ref: the default branch, never a PR head; and the default path is CONFIG_PATH, which the reader writes out');
    const none = fakeFetch({});
    assert.equal(await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch: none.fetch }).configFile(), null);
    const broken = fakeFetch({ [path]: new Response('{"message":"boom"}', { status: 502, statusText: 'Bad Gateway' }) });
    await assert.rejects(githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch: broken.fetch, sleep: async () => {} }).configFile(), /502/);
  });

  test('configFile reads a prompt file beside the config file, off the default branch too', async () => {
    const path = 'https://api.github.com/repos/t-d-d/askme-mcp/contents/docs/my%20review.md';
    const { fetch, calls } = fakeFetch({ [path]: { type: 'file', encoding: 'base64', content: Buffer.from('# Review').toString('base64') } });
    assert.equal(await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch }).configFile('docs/my review.md'), '# Review');
    assert.equal(calls[0]!.url, path);
    assert.equal(await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch: fakeFetch({}).fetch }).configFile('docs/none.md'), null);
  });

  test('defaultBranch reads the repo\'s; one naming none throws', async () => {
    const { fetch } = fakeFetch({ 'https://api.github.com/repos/t-d-d/askme-mcp': { default_branch: 'trunk' } });
    assert.equal(await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch }).defaultBranch(), 'trunk');
    const none = fakeFetch({ 'https://api.github.com/repos/t-d-d/askme-mcp': {} });
    await assert.rejects(githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch: none.fetch }).defaultBranch(), /default branch/);
  });

  test('requiredChecks reads the branch protection\'s and the rulesets\' required checks, once each', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/t-d-d/askme-mcp/branches/trunk': { protection: { required_status_checks: { contexts: ['gate', 'lint'], checks: [{ context: 'gate' }] } } },
      'https://api.github.com/repos/t-d-d/askme-mcp/rules/branches/trunk': [{ type: 'pull_request' }, { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'e2e' }, { context: 'lint' }] } }],
    });
    assert.deepEqual(await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch }).requiredChecks('trunk'), ['gate', 'lint', 'e2e']);
    const bare = fakeFetch({ 'https://api.github.com/repos/t-d-d/askme-mcp/branches/trunk': { protected: false }, 'https://api.github.com/repos/t-d-d/askme-mcp/rules/branches/trunk': [] });
    assert.deepEqual(await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch: bare.fetch }).requiredChecks('trunk'), []);
  });

  test('requiredChecks reads a plan without rulesets as no ruleset checks; any other refusal still throws', async () => {
    const refused = (message: string) => new Response(JSON.stringify({ message }), { status: 403, statusText: 'Forbidden' });
    const unplanned = fakeFetch({
      'https://api.github.com/repos/t-d-d/askme-mcp/branches/trunk': { protected: false },
      'https://api.github.com/repos/t-d-d/askme-mcp/rules/branches/trunk': () => refused('Upgrade to GitHub Pro or make this repository public to enable this feature.'),
    });
    assert.deepEqual(await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch: unplanned.fetch }).requiredChecks('trunk'), []);
    const denied = fakeFetch({
      'https://api.github.com/repos/t-d-d/askme-mcp/branches/trunk': { protected: false },
      'https://api.github.com/repos/t-d-d/askme-mcp/rules/branches/trunk': () => refused('Resource not accessible by integration'),
    });
    await assert.rejects(githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch: denied.fetch }).requiredChecks('trunk'), /403/);
  });

  test('requiredChecks reads every page of the rulesets\' rules: a required check past the first page still counts', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/t-d-d/askme-mcp/branches/trunk': { protected: false },
      'https://api.github.com/repos/t-d-d/askme-mcp/rules/branches/trunk': (_init: RequestInit | undefined, url: string) => {
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        const size = Number(new URL(url).searchParams.get('per_page') ?? '30');
        const rules = [...Array.from({ length: 120 }, () => ({ type: 'pull_request' })), { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'gate' }] } }];
        return rules.slice((page - 1) * size, page * size);
      },
    });
    assert.deepEqual(await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch }).requiredChecks('trunk'), ['gate']);
  });

  test('checksAt reads each latest check run and status at the commit, red where it ended in a way that blocks a merge', async () => {
    const sha = 'a'.repeat(40);
    const { fetch, calls } = fakeFetch({
      [`https://api.github.com/repos/t-d-d/askme-mcp/commits/${sha}/check-runs`]: { check_runs: [
        { name: 'gate', conclusion: 'failure' }, { name: 'lint', conclusion: 'success' }, { name: 'slow', conclusion: null }, { name: 'timed', conclusion: 'timed_out' }, { name: 'skip', conclusion: 'skipped' },
      ] },
      [`https://api.github.com/repos/t-d-d/askme-mcp/commits/${sha}/status`]: { statuses: [{ context: 'ci/legacy', state: 'error' }, { context: 'ci/ok', state: 'success' }, { context: 'ci/wait', state: 'pending' }] },
    });
    const checks = await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch }).checksAt(sha);
    assert.deepEqual(checks.filter((c) => c.state === 'red').map((c) => c.name), ['gate', 'timed', 'ci/legacy']);
    assert.deepEqual(checks.filter((c) => c.state === 'pending').map((c) => c.name), ['slow', 'ci/wait']);
    assert.equal(new URL(calls[0]!.url).searchParams.get('filter'), 'latest');
  });

  test('checksAt reads every page of the commit\'s statuses: a status past the first page still counts', async () => {
    const sha = 'a'.repeat(40);
    const { fetch } = fakeFetch({
      [`https://api.github.com/repos/t-d-d/askme-mcp/commits/${sha}/check-runs`]: { check_runs: [] },
      [`https://api.github.com/repos/t-d-d/askme-mcp/commits/${sha}/status`]: (_init: RequestInit | undefined, url: string) => {
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        const size = Number(new URL(url).searchParams.get('per_page') ?? '30');
        const statuses = [...Array.from({ length: 150 }, (_, i) => ({ context: `ci/other-${i}`, state: 'success' })), { context: 'ci/required', state: 'failure' }];
        return { total_count: statuses.length, statuses: statuses.slice((page - 1) * size, page * size) };
      },
    });
    const checks = await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch }).checksAt(sha);
    assert.equal(checks.length, 151);
    assert.deepEqual(checks.filter((c) => c.state === 'red').map((c) => c.name), ['ci/required']);
  });

  test('checkRun posts a run of its name at the head reviewed: completed with its conclusion, or in progress with none', async () => {
    const posted: unknown[] = [];
    const { fetch } = fakeFetch({ 'https://api.github.com/repos/t-d-d/askme-mcp/check-runs': (init: RequestInit | undefined) => { posted.push({ method: init?.method, body: JSON.parse(String(init?.body)) }); return { id: 1 }; } });
    const reader = githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch });
    await reader.checkRun({ name: 'governor', sha: 'b'.repeat(40), state: 'neutral', title: 'Waits for a person.', summary: 'Waits for a person. A person merges it.', url: PULL });
    await reader.checkRun({ name: 'governor', sha: 'b'.repeat(40), state: 'in_progress', title: 'Waits for gate.', summary: 'The review runs when gate ends.', url: PULL });
    assert.deepEqual(posted, [
      { method: 'POST', body: { name: 'governor', head_sha: 'b'.repeat(40), status: 'completed', conclusion: 'neutral', details_url: PULL, output: { title: 'Waits for a person.', summary: 'Waits for a person. A person merges it.' } } },
      { method: 'POST', body: { name: 'governor', head_sha: 'b'.repeat(40), status: 'in_progress', details_url: PULL, output: { title: 'Waits for gate.', summary: 'The review runs when gate ends.' } } },
    ]);
  });

  test('checkRun sends no Details link where it has no URL for one: GitHub refuses a link that is not a URL', async () => {
    const posted: unknown[] = [];
    const { fetch } = fakeFetch({ 'https://api.github.com/repos/t-d-d/askme-mcp/check-runs': (init: RequestInit | undefined) => { posted.push(JSON.parse(String(init?.body))); return { id: 1 }; } });
    await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch }).checkRun({ name: 'governor', sha: 'b'.repeat(40), state: 'success', title: 'Passes.', summary: 'Passes.', url: '' });
    assert.deepEqual(posted, [{ name: 'governor', head_sha: 'b'.repeat(40), status: 'completed', conclusion: 'success', output: { title: 'Passes.', summary: 'Passes.' } }]);
  });

  test('checkRun\'s refusal throws with its status: an installation without the Checks write answers 403', async () => {
    const { fetch } = fakeFetch({ 'https://api.github.com/repos/t-d-d/askme-mcp/check-runs': () => new Response('{"message":"Resource not accessible by integration"}', { status: 403, statusText: 'Forbidden' }) });
    await assert.rejects(githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch }).checkRun({ name: 'governor', sha: 'b'.repeat(40), state: 'success', title: 'Passes.', summary: 'Passes.', url: PULL }), (error: { status?: number }) => error.status === 403);
  });

  describe('ownCheck reads governor\'s own latest run of a name at a commit, with its title', () => {
    const SHA = 'c'.repeat(40);
    const APP = 77;
    const LIST = `https://api.github.com/repos/t-d-d/askme-mcp/commits/${SHA}/check-runs`;
    const run = (id: number, over: Record<string, unknown> = {}) => ({ id, name: 'governor', status: 'completed', conclusion: 'failure', app: { id: APP }, output: { title: `run ${id}` }, ...over });

    test('the newest run governor\'s App posted, red, green or pending, with its title; another App\'s run of the name is not governor\'s', async () => {
      const { fetch, calls } = fakeFetch({ [LIST]: { check_runs: [run(3, { app: { id: 5 } }), run(2), run(1, { conclusion: 'success' })] } });
      assert.deepEqual(await githubReader({ token: 't', repo: 't-d-d/askme-mcp', appId: APP, fetch }).ownCheck('governor', SHA), { state: 'red', title: 'run 2' });
      const read = new URL(calls[0]!.url);
      assert.equal(read.searchParams.get('check_name'), 'governor');
      assert.equal(read.searchParams.get('app_id'), String(APP));
      for (const [row, state] of [[run(4, { status: 'in_progress', conclusion: null }), 'pending'], [run(4, { conclusion: 'neutral' }), 'green']] as const) {
        const one = fakeFetch({ [LIST]: { check_runs: [run(1), row] } });
        assert.deepEqual(await githubReader({ token: 't', repo: 't-d-d/askme-mcp', appId: APP, fetch: one.fetch }).ownCheck('governor', SHA), { state, title: 'run 4' });
      }
    });

    test('none where governor has no run of the name there, or the reader does not know governor\'s App', async () => {
      const { fetch, calls } = fakeFetch({ [LIST]: { check_runs: [run(3, { app: { id: 5 } })] } });
      assert.equal(await githubReader({ token: 't', repo: 't-d-d/askme-mcp', appId: APP, fetch }).ownCheck('governor', SHA), null);
      assert.equal(await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch }).ownCheck('governor', SHA), null);
      assert.equal(calls.length, 1, 'a reader without the App reads nothing');
    });
  });

  test('ownCheckRuns reads every run of a name governor\'s App posted at a commit, newest first, each with when it completed', async () => {
    const SHA = 'c'.repeat(40);
    const APP = 77;
    const run = (id: number, over: Record<string, unknown> = {}) => ({ id, name: 'governor', status: 'completed', conclusion: 'failure', completed_at: `2026-09-26T0${id}:00:00Z`, app: { id: APP }, output: { title: `run ${id}` }, ...over });
    const { fetch, calls } = fakeFetch({ [`https://api.github.com/repos/t-d-d/askme-mcp/commits/${SHA}/check-runs`]: { check_runs: [run(1), run(3, { status: 'in_progress', conclusion: null, completed_at: null }), run(4, { app: { id: 5 } }), run(2, { conclusion: 'success' })] } });
    assert.deepEqual(await githubReader({ token: 't', repo: 't-d-d/askme-mcp', appId: APP, fetch }).ownCheckRuns('governor', SHA), [
      { state: 'pending', title: 'run 3', completedAt: '' },
      { state: 'green', title: 'run 2', completedAt: '2026-09-26T02:00:00Z' },
      { state: 'red', title: 'run 1', completedAt: '2026-09-26T01:00:00Z' },
    ]);
    const { searchParams } = new URL(calls[0]!.url);
    assert.deepEqual(['check_name', 'app_id', 'filter'].map((k) => searchParams.get(k)), ['governor', String(APP), 'all']);
    assert.deepEqual(await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch }).ownCheckRuns('governor', SHA), []);
    assert.equal(calls.length, 1, 'a reader without the App reads nothing');
  });

  describe('checkRun over a governor run already at the commit', () => {
    const SHA = 'b'.repeat(40);
    const APP = 77;
    const LIST = `https://api.github.com/repos/t-d-d/askme-mcp/commits/${SHA}/check-runs`;
    const POST = 'https://api.github.com/repos/t-d-d/askme-mcp/check-runs';
    const writes = (latest: unknown[]) => {
      const done: Array<{ method: string | undefined, url: string, body: unknown }> = [];
      const record = (init: RequestInit | undefined, url: string) => { done.push({ method: init?.method, url, body: JSON.parse(String(init?.body)) }); return { id: 9 }; };
      const { fetch, calls } = fakeFetch({ [LIST]: { total_count: latest.length, check_runs: latest }, [`${POST}/41`]: record, [POST]: record });
      return { reader: githubReader({ token: 't', repo: 't-d-d/askme-mcp', appId: APP, fetch }), done, calls };
    };
    const waiting = { id: 41, name: 'governor', status: 'in_progress', conclusion: null, app: { id: APP } };

    test('a verdict over governor\'s own waiting run updates that run and creates none', async () => {
      const { reader, done, calls } = writes([waiting]);
      await reader.checkRun({ name: 'governor', sha: SHA, state: 'success', title: 'Passes.', summary: 'Passes.', url: PULL });
      assert.deepEqual(done, [{ method: 'PATCH', url: `${POST}/41`, body: { status: 'completed', conclusion: 'success', details_url: PULL, output: { title: 'Passes.', summary: 'Passes.' } } }]);
      const read = new URL(calls[0]!.url);
      assert.equal(read.pathname, `/repos/t-d-d/askme-mcp/commits/${SHA}/check-runs`);
      assert.equal(read.searchParams.get('check_name'), 'governor');
      assert.equal(read.searchParams.get('filter'), 'latest');
      assert.equal(read.searchParams.get('app_id'), String(APP));
    });

    test('an update with no URL for a Details link sends none, as a new run does', async () => {
      const { reader, done } = writes([waiting]);
      await reader.checkRun({ name: 'governor', sha: SHA, state: 'failure', title: 'Fails.', summary: 'Fails.', url: '' });
      assert.deepEqual(done, [{ method: 'PATCH', url: `${POST}/41`, body: { status: 'completed', conclusion: 'failure', output: { title: 'Fails.', summary: 'Fails.' } } }]);
    });

    test('a waiting write over a waiting run updates it, so one waiting run remains', async () => {
      const { reader, done } = writes([waiting]);
      await reader.checkRun({ name: 'governor', sha: SHA, state: 'in_progress', title: 'Waits for ci.', summary: 'The review runs when ci ends.', url: PULL });
      assert.deepEqual(done, [{ method: 'PATCH', url: `${POST}/41`, body: { status: 'in_progress', details_url: PULL, output: { title: 'Waits for ci.', summary: 'The review runs when ci ends.' } } }]);
    });

    test('a completed run is a verdict and is never edited; with none at the commit, a new run is created', async () => {
      for (const latest of [[{ ...waiting, status: 'completed', conclusion: 'failure' }], []]) {
        const { reader, done } = writes(latest);
        await reader.checkRun({ name: 'governor', sha: SHA, state: 'success', title: 'Passes.', summary: 'Passes.', url: PULL });
        assert.deepEqual(done, [{ method: 'POST', url: POST, body: { name: 'governor', head_sha: SHA, status: 'completed', conclusion: 'success', details_url: PULL, output: { title: 'Passes.', summary: 'Passes.' } } }], JSON.stringify(latest));
      }
    });

    test('a governor run from another App is never updated', async () => {
      const { reader, done } = writes([{ ...waiting, app: { id: 5 } }]);
      await reader.checkRun({ name: 'governor', sha: SHA, state: 'success', title: 'Passes.', summary: 'Passes.', url: PULL });
      assert.deepEqual(done.map((d) => [d.method, d.url]), [['POST', POST]]);
      const bare = fakeFetch({ [LIST]: { check_runs: [waiting] }, [POST]: { id: 9 } });
      await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch: bare.fetch }).checkRun({ name: 'governor', sha: SHA, state: 'success', title: 'Passes.', summary: 'Passes.', url: PULL });
      assert.deepEqual(bare.calls.map((c) => [c.init?.method, c.url]), [['POST', POST]]);
    });

    test('a 403 on the read throws with its status, as one on the write does', async () => {
      const { fetch } = fakeFetch({ [LIST]: () => new Response('{"message":"Resource not accessible by integration"}', { status: 403, statusText: 'Forbidden' }) });
      await assert.rejects(githubReader({ token: 't', repo: 't-d-d/askme-mcp', appId: APP, fetch }).checkRun({ name: 'governor', sha: SHA, state: 'success', title: 'Passes.', summary: 'Passes.', url: PULL }), (error: { status?: number }) => error.status === 403);
    });
  });

  test('ensureLabel creates a label the repo lacks, and leaves one it has', async () => {
    const created: unknown[] = [];
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/t-d-d/askme-mcp/labels/claimed': new Response('{}', { status: 404, statusText: 'Not Found' }),
      'https://api.github.com/repos/t-d-d/askme-mcp/labels': (init: RequestInit | undefined) => { created.push(JSON.parse(String(init?.body))); return { name: 'claimed' }; },
      'https://api.github.com/repos/acme/factory/labels/workflow%3A%20under%20development': { name: 'workflow: under development' },
    });
    await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch }).ensureLabel('claimed');
    assert.equal((created[0] as { name: string }).name, 'claimed');
    assert.match((created[0] as { description: string }).description, /Claimed/);
    created.length = 0;
    await githubReader({ token: 't', repo: 't-d-d/askme-mcp', fetch }).ensureLabel('claimed', 'Added by a review');
    assert.equal((created[0] as { description: string }).description, 'Added by a review');
    created.length = 0;
    await githubReader({ token: 't', repo: 'acme/factory', fetch }).ensureLabel('workflow: under development');
    assert.deepEqual(created, []);
  });
});

describe('appInstallations', () => {
  test('lists each installation\'s account and the repos it was granted', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/app/installations': [{ id: 1, account: { login: 'acme' } }, { id: 2, account: { login: 't-d-d' } }],
      'https://api.github.com/app/installations/1/access_tokens': { token: 'ghs_1' },
      'https://api.github.com/app/installations/2/access_tokens': { token: 'ghs_2' },
      'https://api.github.com/installation/repositories': (init: RequestInit | undefined) => ({
        repositories: (init?.headers as Record<string, string>).authorization === 'Bearer ghs_1'
          ? [{ full_name: 'acme/factory' }]
          : [{ full_name: 't-d-d/askme-mcp' }, { full_name: 't-d-d/tagalong' }],
      }),
    });
    const listed = await appInstallations({ appId: '1', privateKeyPem: PEM, fetch, owners: ['acme', 't-d-d'] });
    assert.deepEqual(listed, [
      { account: 'acme', repos: ['acme/factory'] },
      { account: 't-d-d', repos: ['t-d-d/askme-mcp', 't-d-d/tagalong'] },
    ]);
    assert.ok(calls.some((c) => c.url.startsWith('https://api.github.com/app/installations?')));
  });

  test('an unlisted owner\'s installation gets no token and no repo read', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/app/installations': [{ id: 3, account: { login: 'stranger' } }],
    });
    assert.deepEqual(await appInstallations({ appId: '1', privateKeyPem: PEM, fetch, owners: ['acme'] }), [{ account: 'stranger', repos: [] }]);
    assert.ok(!calls.some((c) => c.url.includes('access_tokens') || c.url.includes('/installation/repositories')));
  });

  test('a suspended installation on a listed owner is listed with no repos and mints no token', async () => {
    const { fetch, calls } = fakeFetch({
      'https://api.github.com/app/installations': [
        { id: 1, account: { login: 'acme' } },
        { id: 2, account: { login: 't-d-d' }, suspended_at: '2026-10-01T00:00:00Z' },
      ],
      'https://api.github.com/app/installations/1/access_tokens': { token: 'ghs_1' },
      'https://api.github.com/app/installations/2/access_tokens': new Response('{}', { status: 403, statusText: 'Forbidden' }),
      'https://api.github.com/installation/repositories': { repositories: [{ full_name: 'acme/factory' }] },
    });
    assert.deepEqual(await appInstallations({ appId: '1', privateKeyPem: PEM, fetch, owners: ['acme', 't-d-d'] }), [
      { account: 'acme', repos: ['acme/factory'] },
      { account: 't-d-d', repos: [] },
    ]);
    assert.ok(!calls.some((c) => c.url.includes('/installations/2/')));
  });

  test('a listing GitHub refuses throws', async () => {
    const { fetch } = fakeFetch({ 'https://api.github.com/app/installations': new Response('{}', { status: 401, statusText: 'Unauthorized' }) });
    await assert.rejects(appInstallations({ appId: '1', privateKeyPem: PEM, fetch, owners: ['acme'] }), /401/);
  });
});

describe('githubReader: a close and its dependencies', () => {
  test('closure carries when the issue closed', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10': { number: 10, title: 'The parser', state: 'closed', state_reason: 'completed', closed_at: '2026-11-02T09:00:00Z' },
      'https://api.github.com/repos/acme/factory/issues/10/events': [],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.closure(10), { title: 'The parser', reason: 'completed', pr: null, closedAt: '2026-11-02T09:00:00Z' });
  });

  test('blocking names each ticket\'s repo, and reads no `Blocked until:` line', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/dependencies/blocking': [
        { number: 11, state: 'open', title: 'Waits', body: 'Blocked until: 3 days after #10 closes' },
        { number: 12, state: 'open', title: 'Plain', body: 'x' },
      ],
    });
    const reader = githubReader({ token: 't', repo: 'acme/factory', fetch });
    assert.deepEqual(await reader.blocking(10), [
      { number: 11, state: 'open', title: 'Waits', repo: 'acme/factory' },
      { number: 12, state: 'open', title: 'Plain', repo: 'acme/factory' },
    ]);
  });

  test('blockers carries each blocker\'s labels and close reason, which a line waiting for a label reads', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/dependencies/blocked_by': [
        { number: 3, state: 'closed', state_reason: 'completed', title: 'Shipped', labels: [{ name: 'deployed: prod' }] },
        { number: 4, state: 'closed', state_reason: 'not_planned', title: 'Dropped', labels: [] },
      ],
    });
    assert.deepEqual(await githubReader({ token: 't', repo: 'acme/factory', fetch }).blockers(10), [
      { number: 3, state: 'closed', title: 'Shipped', reason: 'completed', labels: ['deployed: prod'] },
      { number: 4, state: 'closed', title: 'Dropped', reason: 'not_planned', labels: [] },
    ]);
  });

  test('blockers reads every page of blocked_by', async () => {
    const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ number: from + i, state: 'closed', title: `B${from + i}` }));
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/dependencies/blocked_by': (_init: RequestInit | undefined, url: string) => (new URL(url).searchParams.get('page') === '2' ? rows(101, 20) : rows(1, 100)),
    });
    assert.equal((await githubReader({ token: 't', repo: 'acme/factory', fetch }).blockers(10)).length, 120);
  });

  test('blockers names a blocker\'s repo where GitHub says it', async () => {
    const { fetch } = fakeFetch({
      'https://api.github.com/repos/acme/factory/issues/10/dependencies/blocked_by': [
        { number: 3, state: 'open', title: 'Elsewhere', repository_url: 'https://api.github.com/repos/acme/tools' },
      ],
    });
    assert.deepEqual(await githubReader({ token: 't', repo: 'acme/factory', fetch }).blockers(10), [{ number: 3, state: 'open', title: 'Elsewhere', repo: 'acme/tools' }]);
  });

});
