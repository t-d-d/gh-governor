/**
 * A turn's grouped deps (dispatch/turn.mjs `Deps`) from the flat names the
 * turn tests write their fakes under: `reader`, `launch`, `state` and the
 * rest. Each group reads the flat object when the turn asks, so a test that
 * swaps a fake after it built its harness is heard.
 *
 * A name the turn does not take throws, so a fake under a misspelt name is
 * never silently ignored. So does a missing time budget: no test runs a
 * turn without one.
 */

/** Every flat name, by the group the turn takes it in. */
const GROUPS = {
  github: ['owners', 'installations', 'configFile', 'githubToken', 'appId', 'reader', 'fileReads'],
  anthropic: ['sessions', 'archive', 'routines', 'environments', 'uuid'],
  cli: ['workspace', 'secret', 'launch', 'message', 'review', 'refreshLogin', 'probe', 'transcript'],
  state: ['state', 'hookTable'],
  lane: ['fires', 'enqueue'],
  task: ['claims', 'unrecorded', 'threw'],
  time: ['now', 'sleep', 'launchTimeoutMs', 'messageTimeoutMs'],
  limits: ['cap', 'messageCeiling'],
  log: ['log'],
} as const;

const KNOWN = new Set<string>(Object.values(GROUPS).flat());

type Flat = Record<string, any>;

/** An object whose each key reads `flat[name]` when read. */
const view = (flat: Flat, names: Record<string, string>) => {
  const out = {};
  for (const [key, name] of Object.entries(names)) Object.defineProperty(out, key, { enumerable: true, get: () => flat[name] });
  return out;
};

/** A fake the turn calls, read from `flat` at the call: one the test gave none of throws. */
const called = (flat: Flat, name: string) => (...args: unknown[]) => {
  const fake = flat[name];
  if (typeof fake !== 'function') throw new Error(`the test gives the turn no ${name}`);
  return fake(...args);
};

/**
 * The grouped deps over `flat`. `github.repo(repo)` mints the repo's token
 * once from the flat `githubToken`, builds its reader from that token, the
 * flat `appId` and `reader`, as the real one does, and reads its config
 * file through the flat `configFile` under the same token.
 */
export const turnDeps = (flat: Flat) => {
  const unknown = Object.keys(flat).filter((name) => !KNOWN.has(name));
  if (unknown.length > 0) throw new Error(`the turn takes no ${unknown.join(', ')}`);
  for (const budget of ['launchTimeoutMs', 'messageTimeoutMs']) {
    if (typeof flat[budget] !== 'number') throw new Error(`the test gives the turn no ${budget}: every turn runs under its time budgets`);
  }
  const token = called(flat, 'githubToken');
  return {
    github: {
      ...view(flat, { owners: 'owners', installations: 'installations', fileReads: 'fileReads' }),
      repo: (repo: string) => {
        let minted: Promise<string> | null = null;
        const tokenOf = () => (minted ??= token(repo));
        return {
          token: tokenOf,
          reader: async () => called(flat, 'reader')(await tokenOf(), await called(flat, 'appId')(), repo),
          configFile: async (path?: string) => called(flat, 'configFile')(repo, await tokenOf(), path),
        };
      },
    },
    anthropic: view(flat, { sessions: 'sessions', archive: 'archive', routines: 'routines', environments: 'environments', uuid: 'uuid' }),
    cli: view(flat, { workspace: 'workspace', secret: 'secret', launch: 'launch', message: 'message', review: 'review', refreshLogin: 'refreshLogin', probe: 'probe', transcript: 'transcript' }),
    state: view(flat, { table: 'state', hooks: 'hookTable' }),
    lane: view(flat, { fires: 'fires', enqueue: 'enqueue' }),
    task: view(flat, { claims: 'claims', unrecorded: 'unrecorded', threw: 'threw' }),
    time: view(flat, { now: 'now', sleep: 'sleep', launchTimeoutMs: 'launchTimeoutMs', messageTimeoutMs: 'messageTimeoutMs' }),
    limits: view(flat, { cap: 'cap', messageCeiling: 'messageCeiling' }),
    log: called(flat, 'log'),
  };
};
