/**
 * Import this first in any test file that runs git on a temporary repo.
 *
 * A git hook runs its command with GIT_DIR set, and git obeys GIT_DIR and its
 * kin over the folder it runs in. A test that ran `git init` and
 * `git commit` in a temporary folder would then commit to the repo the tests
 * run in. Importing this module takes those variables out of process.env, so
 * the test's own git calls and the code it runs both act on the folder they
 * are given.
 *
 * The list is what `git rev-parse --local-env-vars` prints: the variables
 * git itself clears before it runs git in another repo.
 */

export const GIT_LOCAL_ENV: readonly string[] = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
];

for (const name of GIT_LOCAL_ENV) delete process.env[name];
