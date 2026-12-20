/**
 * A turn's deps as the turn tests build them, in the groups dispatch/turn.mjs
 * takes them in (its `Deps`). Each group and member is named, so tsc refuses a
 * fake under a group or name the turn does not take. The members' own types
 * stay loose.
 */

/** One repo's GitHub as the turn takes it (dispatch/turn.mjs `RepoGithub`). */
export type RepoFake = { token: () => Promise<string>; reader: () => Promise<any>; configFile: (path?: string) => Promise<string | null> };

/** A turn's deps in the groups it takes them in (dispatch/turn.mjs `Deps`), each fake loosely typed. */
export type TestDeps = {
  github: { owners: string[]; installations: any; fileReads?: any; repo: (repo: string) => RepoFake };
  anthropic: { sessions: any; archive: any; routines: any; environments?: any; uuid: any };
  parameters: { environmentAliases?: any };
  cli: { workspace: any; secret: any; launch: any; message: any; review?: any; refreshLogin?: any; probe: any; transcript?: any };
  state: { table: any; hooks: any };
  lane: { fires?: any; enqueue?: any; wake?: any };
  task: { claims?: any; unrecorded?: any; threw?: any };
  time: { now: any; sleep: any; launchTimeoutMs: number; messageTimeoutMs: number };
  limits: { cap: number; messageCeiling: number };
  log: any;
};

/**
 * {@link TestDeps} for a test that drives one path of the turn, and so leaves
 * out the members that path never reads. `log` is a member, not a group, so it
 * stays as it is. Every group is still named in full,
 * so a fake under the wrong group or a misspelt name still fails tsc.
 */
export type PathDeps = { [Group in keyof TestDeps]: Group extends 'log' ? TestDeps[Group] : Partial<TestDeps[Group]> };
