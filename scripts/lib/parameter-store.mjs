/**
 * Governor's five secrets, each a SecureString parameter in Parameter Store
 * under the account's default key, and the aws CLI calls the operator's
 * scripts and the deploy reach them with. No stack creates one:
 * CloudFormation writes only a String, which stores its value unencrypted.
 *
 * Node built-ins only: the scripts run from a bare checkout.
 */

/** Each parameter, by the short name the scripts take. */
export const PARAMETERS = Object.freeze({
  'claude-login': '/governor/claude-login',
  'github-app': '/governor/github-app',
  'session-log-writer': '/governor/session-log-writer',
  'webhook-secret': '/governor/webhook-secret',
  'hook-secret': '/governor/hook-secret',
});

/**
 * Read a parameter's value, decrypted, as the CLI's only output. The CLI
 * ends it with a newline, which the caller trims.
 *
 * @param {string} name
 */
export const getArgv = (name) => [
  'ssm', 'get-parameter', '--name', name, '--with-decryption', '--query', 'Parameter.Value', '--output', 'text',
];

/**
 * Ask for a parameter without reading its value: what a script runs to
 * learn whether its AWS identity reaches the parameter at all.
 *
 * @param {string} name
 */
export const reachArgv = (name) => ['ssm', 'get-parameter', '--name', name, '--query', 'Parameter.Name', '--output', 'text'];

/** What the CLI's stderr holds when the parameter does not exist yet. */
export const NOT_FOUND = /ParameterNotFound/;

/**
 * Write a parameter from a file, so the value never sits in an argument
 * list. Under `Intelligent-Tiering` AWS picks the tier by the value's size:
 * standard up to 4 KB, advanced above it. Without `overwrite` the CLI
 * refuses a parameter that exists, so a value others depend on is never
 * replaced by accident.
 *
 * @param {string} name
 * @param {string} file
 * @param {{ overwrite: boolean }} options
 */
export const putArgv = (name, file, { overwrite }) => [
  'ssm', 'put-parameter', '--name', name, '--type', 'SecureString', '--tier', 'Intelligent-Tiering',
  '--value', `file://${file}`, ...(overwrite ? ['--overwrite'] : []),
];
