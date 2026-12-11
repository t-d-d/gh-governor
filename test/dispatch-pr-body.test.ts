/**
 * The PR body's grammar: the tickets a body closes, the owners its
 * Verification table and Left for later name, and the marker a review's
 * comment ends with. Pure and config-free: the review, the conflict turn
 * and the coverage plan import it, and none of them reads a file: a
 * review's lists are the repo's settings.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { bodyDigest, closingTickets, foreignClosings, lastReview, namedOwners, proseClosings, reviewMarker } from '../dispatch/pr-body.mjs';

const REPO = 'acme/factory';
const HEAD = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const MOVED = 'ffffffffffffffffffffffffffffffffffffffff';
const BODY = 'Closes #748\n\nAdds the review fire.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\nhttps://claude.ai/code/session_01OWNER';
const ROOT = new URL('..', import.meta.url);

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

type Thread = { id: number; body: string; created_at: string; ours: boolean };

const marked = (text: string, head = HEAD, body = BODY) => `${text}\n\n${reviewMarker(head, bodyDigest(body))}`;

describe('the PR body\'s grammar', () => {
  test('closingTickets reads every closing keyword on a top line, once each, and nothing else', () => {
    assert.deepEqual(closingTickets('Closes #748'), [748]);
    assert.deepEqual(closingTickets('fixes #1, resolves #2 and Closed #1.\n\nRefs #3. See #4.'), [1, 2]);
    assert.deepEqual(closingTickets('Nothing here #12'), []);
    // GitHub reads a colon after the keyword too.
    assert.deepEqual(closingTickets('Closes: #748'), [748]);
    assert.deepEqual(closingTickets('FIXES:#7 and Resolves:  #8'), [7, 8]);
    // GitHub closes this repository's issue by its URL or owner/repo#N too;
    // another repository's issue is none of this one's.
    assert.deepEqual(closingTickets(`Closes https://github.com/${REPO}/issues/9 and fixes ${REPO}#10`, REPO), [9, 10]);
    assert.deepEqual(closingTickets('Closes https://github.com/other/repo/issues/9 and fixes other/repo#10', REPO), []);
  });

  test('closingTickets reads only the `Closes #N` lines at the top of the body, and on each only its leading run of references', () => {
    // Blank lines and a list marker aside, the top ends at the first line
    // that is not all references.
    assert.deepEqual(closingTickets('\nCloses #1\r\n- Closes #2\n\nCloses #3, closes #4\nAdds it.\n\nCloses #5'), [1, 2, 3, 4]);
    assert.deepEqual(closingTickets('Adds it.\n\nCloses #1'), []);
    // A hard-wrapped paragraph's next line is prose, whatever it opens with.
    assert.deepEqual(closingTickets('Closes #877\n\nThe marker is gone. #853\nfixed #840, but a later PR re-added it.'), [877]);
    // A line holding anything but references is below the top, its own
    // references included, and so is every line after it.
    assert.deepEqual(closingTickets('Closes #877\n\nFixed #840 in #853, but a later PR re-added it.'), [877]);
    assert.deepEqual(closingTickets('Closes #1; the old code fixed #2 before it regressed.\nCloses #3'), []);
    assert.deepEqual(closingTickets('Closes #1 (the review fire).\nCloses #2'), []);
  });

  test('an HTML comment holding no closing reference renders as nothing, so it does not end the top', () => {
    // The PR template's comments left in, and a subscribe line above the top.
    const body = '<!-- governor:subscribe https://claude.ai/code/session_01ABC events=comments -->\n<!-- The diff is the record.\n     Strip these comments. -->\n\n<!-- Closes #N on this line when the PR finishes an issue -->\nCloses #1\nCloses #2 <!-- the review fire -->\n\n## Outcome';
    assert.deepEqual(closingTickets(body), [1, 2]);
    assert.deepEqual(proseClosings(body), []);
    // One holding a closing reference is text GitHub may read: it ends the top.
    assert.deepEqual(closingTickets('<!-- fixes #3 -->\nCloses #1'), []);
    assert.deepEqual(proseClosings('<!-- fixes #3 -->\nCloses #1').map((r) => r.number), [3, 1]);
  });

  test('a closing keyword in code is read like any other: nothing says GitHub skips it', () => {
    const body = 'Closes #1\n\nThe regex now matches `fixes #2` only on its own line.\n\n```\nfixes #3\n```';
    assert.deepEqual(closingTickets(body), [1]);
    assert.deepEqual(proseClosings(body).map((r) => r.number), [2, 3]);
  });

  test('foreignClosings reads each closing reference to another repo\'s issue, at the top or below it, once each, as written', () => {
    const url = 'https://github.com/other/repo/issues/9';
    assert.deepEqual(foreignClosings(`Closes ${url}\nfixes Other/Repo#10\n\nIt also closes other/repo#9 and fixes ${REPO}#5 and #6.`, REPO), [
      { repo: 'other/repo', number: 9, text: `Closes ${url}` },
      { repo: 'Other/Repo', number: 10, text: 'fixes Other/Repo#10' },
    ]);
    assert.deepEqual(foreignClosings(`Closes #1 and fixes ${REPO}#2 and resolves https://github.com/${REPO.toUpperCase()}/issues/3`, REPO), []);
    assert.deepEqual(foreignClosings('Closes other/repo#9'), [], 'without this repo, nothing reads as another\'s');
  });

  test('proseClosings reads each closing reference below the top lines, once each, as written, a ticket the top closes included', () => {
    assert.deepEqual(proseClosings('Closes #1\n\n#9 fixed #2, and this fixes #3 and fixes #2.\nIt also Closes #1.'), [{ number: 2, text: 'fixed #2' }, { number: 3, text: 'fixes #3' }, { number: 1, text: 'Closes #1' }]);
    assert.deepEqual(proseClosings('Closes #1; the old code fixed #2 before it regressed.'), [{ number: 1, text: 'Closes #1' }, { number: 2, text: 'fixed #2' }]);
    assert.deepEqual(proseClosings('Closes #877\n\nFixed #840 in #853.'), [{ number: 840, text: 'Fixed #840' }]);
    assert.deepEqual(proseClosings('Closes #1\n\nSee #2.'), []);
    assert.deepEqual(proseClosings(`It fixes ${REPO}#5 and fixes other/repo#6.`, REPO), [{ number: 5, text: `fixes ${REPO}#5` }]);
  });

  test('namedOwners reads the Verification table\'s Green at cells and each Left for later line\'s leading number', () => {
    const body = [
      'Closes #1. Builds on #2.',
      '## Verification',
      '| Criterion | Answered by | Green at |',
      '| --- | --- | --- |',
      '| a | after #3 | merge |',
      '| b | nothing | #4 |',
      '',
      '| Receipt | Seen in |',
      '|---|---|',
      '| a scrape | #13 |',
      '',
      '### Beyond the ticket',
      '| Check | Green at | Note |',
      '|:-|:-:|-|',
      '| sweep | **#5** | see #6 |',
      '',
      '**Beyond the ticket**',
      '| Check | Green at |',
      '|---|---|',
      '| log | #14 |',
      '',
      '### Criteria, continued',
      '| Criterion | Answered by | Green at |',
      '|---|---|---|',
      '| c | nothing | #15 |',
      '## Left for later',
      '- #7 the prod run, after #8.',
      '* **#9** waits.',
      '1. #10 too.',
      '- Declined: nothing to own, see #11.',
      '## Notes',
      '| x | Green at |',
      '|---|---|',
      '| y | #12 |',
    ].join('\n');
    // A second table's Green at numbers are owners of no criterion, kept apart, and a table with no Green at column names no owner.
    assert.deepEqual(namedOwners(body), { verification: [4, 15], beyond: [5, 14], later: [7, 9, 10] });
    assert.deepEqual(namedOwners('Closes #1'), { verification: [], beyond: [], later: [] });
  });

  test('namedOwners leaves out the second table under either label a pr-description skill gives it', () => {
    const body = (label: string) => ['## Verification', '| Criterion | Answered by | Green at |', '|---|---|---|', '| a | nothing | #4 |', '', label, '| Check | Answered by | Green at |', '|---|---|---|', '| a log sweep | the weekly sweep | #40 |'].join('\n');
    for (const label of ['Beyond the issue', '**Beyond the issue**', 'Beyond the ticket']) {
      assert.deepEqual(namedOwners(body(label)).verification, [4], label);
      assert.deepEqual(namedOwners(body(label)).beyond, [40], label);
    }
    assert.deepEqual(namedOwners(body('More criteria')).verification, [4, 40], 'any other line gates as before');
    assert.deepEqual(namedOwners(body('More criteria')).beyond, []);
  });

  test('namedOwners takes the label to cover the one table under it: a table after the second table names owners of criteria again', () => {
    const table = (owner: string) => ['| Criterion | Answered by | Green at |', '|---|---|---|', `| a | nothing | ${owner} |`];
    const body = ['## Verification', ...table('#4'), '', 'Beyond the issue', '', ...table('#40'), '', ...table('#50')].join('\n');
    assert.deepEqual(namedOwners(body), { verification: [4, 50], beyond: [40], later: [] });
    const receipts = ['## Verification', ...table('#4'), '', 'Beyond the issue', '| Receipt | Seen in |', '|---|---|', '| a scrape | #13 |', '', ...table('#50')].join('\n');
    assert.deepEqual(namedOwners(receipts), { verification: [4, 50], beyond: [], later: [] }, 'a second table with no Green at column names none, and still ends the label');
  });

  test('namedOwners reads no label inside an HTML comment or a code fence, so every table under it names owners of criteria', () => {
    const table = (owner: string) => ['| Criterion | Answered by | Green at |', '|---|---|---|', `| a | nothing | ${owner} |`];
    const quiet = [
      ['<!--', 'Beyond the issue', '-->'],
      ['<!-- a note', 'Beyond the issue', 'ends here -->'],
      ['```', 'Beyond the issue', '```'],
      ['~~~md', '**Beyond the issue**', '~~~'],
      ['````', '```', 'Beyond the issue', '````'],
    ];
    for (const lines of quiet) {
      const body = ['## Verification', ...table('#4'), '', ...lines, ...table('#40')].join('\n');
      assert.deepEqual(namedOwners(body), { verification: [4, 40], beyond: [], later: [] }, lines.join(' / '));
    }
    const after = ['## Verification', ...table('#4'), '', '<!--', 'a note', '-->', 'Beyond the issue', ...table('#40')].join('\n');
    assert.deepEqual(namedOwners(after).beyond, [40], 'a label after the comment closes is a label');
    const fenced = ['## Verification', ...table('#4'), '', '```', 'x', '```', 'Beyond the issue', ...table('#40')].join('\n');
    assert.deepEqual(namedOwners(fenced).beyond, [40], 'a label after the fence closes is a label');
    const span = ['## Verification', ...table('#4'), '', 'The marker starts `<!--` and ends the body.', '', 'Beyond the issue', ...table('#40')].join('\n');
    assert.deepEqual(namedOwners(span).beyond, [40], 'a comment opener in a code span opens no comment');
  });

  test('namedOwners reads no table, heading or Left for later line inside an HTML comment or a code fence', () => {
    const table = (owner: string) => ['| Criterion | Answered by | Green at |', '|---|---|---|', `| a | nothing | ${owner} |`];
    const commented = ['## Verification', ...table('#4'), '', 'Beyond the issue', '<!--', ...table('#123'), '-->', ...table('#40')].join('\n');
    assert.deepEqual(namedOwners(commented), { verification: [4], beyond: [40], later: [] }, 'a commented table is no table, and the label waits for the real one');
    const fencedTable = ['## Verification', ...table('#4'), '', '```md', ...table('#123'), '```'].join('\n');
    assert.deepEqual(namedOwners(fencedTable).verification, [4], 'a fenced example table names no owner');
    const shell = ['## Verification', '```bash', '# run the sweep', 'npm run sweep', '```', ...table('#12'), '## Left for later', '<!--', '- #7 an example line', '-->', '- #9 the real one'].join('\n');
    assert.deepEqual(namedOwners(shell), { verification: [12], beyond: [], later: [9] }, 'a fenced # line ends no section, and a commented line owns nothing');
  });

  test('namedOwners reads the rest of a line a comment shares, and opens no comment or fence that a code span holds', () => {
    const table = (owner: string) => ['| Criterion | Answered by | Green at |', '|---|---|---|', `| a | nothing | ${owner} |`];
    const trailing = ['## Verification <!-- one row per criterion -->', ...table('#4'), '| b | x | #5 | <!-- n -->', '| c | x | #6 |', '## Left for later <!-- issues -->', '- #7 x <!-- why -->'].join('\n');
    assert.deepEqual(namedOwners(trailing), { verification: [4, 5, 6], beyond: [], later: [7] }, 'a comment that closes on its line hides only itself');
    const spans = [
      'The marker starts ``<!-- governor`` here.',
      'A fence is written ```js` x ``` inline.',
      '```js` x',
    ];
    for (const line of spans) {
      const body = ['## Verification', line, ...table('#4'), '## Left for later', '- #7 x'].join('\n');
      assert.deepEqual(namedOwners(body), { verification: [4], beyond: [], later: [7] }, line);
    }
    // A comment spans lines only where a line opens with it; any other opener hides text only to a closer on its line.
    const bare = ['## Verification', 'The marker starts <!-- governor and ends there.', ...table('#4'), '| b | x | #5 <!-- a |', '| c | x | #6 --> |', '## Left for later', '- #7 x'].join('\n');
    assert.deepEqual(namedOwners(bare), { verification: [4, 5, 6], beyond: [], later: [7] }, 'an opener mid-line with no closer on its line hides nothing');
  });

  test('namedOwners finds a fence inside a list item, and a line indented past the fence closes nothing', () => {
    const listed = ['## Left for later', '1. #7 x', '    ```', '    - #8 example', '    ```', '- #9 z'].join('\n');
    assert.deepEqual(namedOwners(listed).later, [7, 9]);
    const deep = ['## Left for later', '```', '- #8 example', '    ```', '- #10 still code', '```', '- #9 z'].join('\n');
    assert.deepEqual(namedOwners(deep).later, [9]);
    const table = (owner: string) => ['| Criterion | Answered by | Green at |', '|---|---|---|', `| a | nothing | ${owner} |`];
    assert.deepEqual(namedOwners(['## Verification', ...table('#4'), '', '## Beyond the issue ##', ...table('#40')].join('\n')).beyond, [40], 'a heading label may close with its own run of #');
  });

  test('namedOwners reads the label as a heading at any level without leaving the Verification section, and takes only the table directly under it', () => {
    const table = (owner: string) => ['| Criterion | Answered by | Green at |', '|---|---|---|', `| a | nothing | ${owner} |`];
    for (const label of ['## Beyond the issue', '# Beyond the ticket', '### Beyond the issue']) {
      const body = ['## Verification', ...table('#4'), '', label, '', ...table('#40'), '## Left for later', '- #7 x'].join('\n');
      assert.deepEqual(namedOwners(body), { verification: [4], beyond: [40], later: [7] }, label);
    }
    const prose = ['## Verification', ...table('#4'), '', 'Beyond the issue', 'Nothing beyond the issue this time.', '', ...table('#40')].join('\n');
    assert.deepEqual(namedOwners(prose), { verification: [4, 40], beyond: [], later: [] }, 'prose between the label and a table ends the label');
  });

  test('namedOwners takes the label only as a line of its own, so prose that uses the words leaves every table gating', () => {
    const table = (owner: string) => ['| Criterion | Answered by | Green at |', '|---|---|---|', `| a | nothing | ${owner} |`];
    const above = ['## Verification', 'Checks beyond the issue\'s criteria are in the second table.', ...table('#4')].join('\n');
    assert.deepEqual(namedOwners(above).verification, [4], 'a sentence above the first table');
    const between = ['## Verification', ...table('#4'), '', 'Not checked: the phone, which is beyond the issue\'s reach.', '', ...table('#40')].join('\n');
    assert.deepEqual(namedOwners(between).verification, [4, 40], 'a sentence between two tables');
    const comment = ['## Verification', '<!-- A check beyond the issue goes in a second table labelled "Beyond the issue". -->', ...table('#4')].join('\n');
    assert.deepEqual(namedOwners(comment).verification, [4], 'a template comment left in the body');
    for (const label of ['### Beyond the issue', '**Beyond the issue**', '*Beyond the ticket*', 'Beyond the issue:', '**Beyond the issue:**', '  beyond the issue  ']) {
      assert.deepEqual(namedOwners(['## Verification', ...table('#4'), '', label, ...table('#40')].join('\n')).verification, [4], label);
    }
    for (const label of ['**Beyond the issue (#12)**', '### Beyond the issue: checks this adds', `Beyond the issue${'*'.repeat(50000)}x`]) {
      assert.deepEqual(namedOwners(['## Verification', ...table('#4'), '', label, ...table('#40')].join('\n')).verification, [4, 40], `other words on the label's line: ${label.slice(0, 40)}`);
    }
  });

  test('lastReview is the newest comment of the dispatcher\'s App carrying a marker, its text without it', () => {
    const thread: Thread[] = [
      { id: 1, body: marked('Old.', MOVED), created_at: 'a', ours: true },
      { id: 2, body: 'A remark.', created_at: 'b', ours: false },
      { id: 3, body: marked('New.'), created_at: 'c', ours: true },
      { id: 4, body: 'Another bot, no marker.', created_at: 'd', ours: true },
    ];
    assert.deepEqual(lastReview(thread), { id: 3, text: 'New.' });
    assert.equal(lastReview([]), null);
  });

  test('a marker may carry the digest of what the model read, which lastReview leaves out: the review reads its verdict from the state table', () => {
    const read = 'c'.repeat(64);
    const body = `New.\n\n${reviewMarker(HEAD, bodyDigest(BODY), read)}`;
    assert.ok(body.endsWith(`<!-- governor:pr-review ${HEAD} ${sha256(BODY)} ${read} -->`));
    assert.deepEqual(lastReview([{ id: 3, body, created_at: 'c', ours: true }]), { id: 3, text: 'New.' });
  });


  test('the grammar reads no config, nor does any module importing it for the grammar alone; the checklist reads its lists from the repo\'s settings, never a file', () => {
    const script = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const read = fs.readFileSync;
      fs.readFileSync = (path, ...rest) => {
        if (/(pr-review|dispatch)[.]json$|SKILL[.]md$/.test(String(path))) throw new Error('read ' + path);
        return read(path, ...rest);
      };
      syncBuiltinESMExports();
      const body = await import(${JSON.stringify(new URL('dispatch/pr-body.mjs', ROOT).href)});
      body.closingTickets('Closes #1'); body.closedBy('fixes #2'); body.proseClosings('x\\n\\nfixes #3'); body.namedOwners('## Left for later\\n\\n- #4 x');
      body.lastReview([{ id: 1, body: body.reviewMarker('a'.repeat(40), body.bodyDigest('b')), created_at: 'a', ours: true }]);
      for (const m of ['labels', 'conflicts', 'coverage', 'review', 'checklist']) await import(new URL('dispatch/' + m + '.mjs', ${JSON.stringify(ROOT.href)}).href);
      process.stdout.write('imported');
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.equal(out, 'imported');
  });
});
