/**
 * The task's reads of its secrets, and its write of the login, in Parameter
 * Store. Each secret is a SecureString under the account's default key, which
 * `WithDecryption` reads with no KMS permission of the task's own. The
 * environment aliases are a String, which the same read returns as it is.
 */

import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';

/**
 * @param {Pick<import('@aws-sdk/client-ssm').SSMClient, 'send'>} client
 */
export const parameterStore = (client) => {
  /** @param {string} name */
  const read = async (name) =>
    (await client.send(new GetParameterCommand({ Name: name, WithDecryption: true }))).Parameter?.Value ?? '';
  return {
    /**
     * A parameter's value. One that is not there fails, by name.
     *
     * @param {string} name
     */
    get: async (name) => {
      try {
        return await read(name);
      } catch (error) {
        if (/** @type {Error} */ (error).name !== 'ParameterNotFound') throw error;
        throw new Error(`the parameter ${name} does not exist: the operator writes it once, as a SecureString`, { cause: error });
      }
    },
    /**
     * A parameter's value, or empty where the operator wrote none.
     *
     * @param {string} name
     */
    getOptional: async (name) => {
      try {
        return await read(name);
      } catch (error) {
        if (/** @type {Error} */ (error).name === 'ParameterNotFound') return '';
        throw error;
      }
    },
    /**
     * Put the refreshed login back over the old one. Under
     * `Intelligent-Tiering` AWS picks the tier by the login's size: standard
     * up to 4 KB, advanced above it.
     *
     * @param {string} name
     * @param {string} text
     */
    putLogin: async (name, text) => {
      await client.send(new PutParameterCommand({ Name: name, Value: text, Type: 'SecureString', Overwrite: true, Tier: 'Intelligent-Tiering' }));
    },
  };
};
