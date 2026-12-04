/**
 * A served repo's item in the hook table, as the receiver reads it
 * (dispatch/webhook/hook-table.mjs `item`). The task writes every attribute
 * each time it reads the file, so a test item holds them all: by default
 * the factory's, as the turn reads its file, with `over` in their place.
 */

import { readConfig, SWITCHES, turnsOn, type RepoConfig } from '../../dispatch/repo-config.mjs';
import { relayOf } from '../../dispatch/trust.mjs';
import { reviewLabelsOf } from '../../dispatch/issue-review.mjs';
import { filteredMeasures, limitedMeasures } from '../../dispatch/periodics.mjs';
import type { Known } from '../../dispatch/webhook/hook-table.mjs';
import { factoryFile } from './factory.ts';

const read = readConfig(factoryFile('.github/governor.json'));
if (!read.ok) throw new Error('the factory\'s config file does not read');
const CONFIG = read.config as RepoConfig;

/** The factory's item, each attribute in `over` in its place. */
export const hookItem = (over: Partial<Known> = {}): Known => ({
  switches: new Map(SWITCHES.map((name) => [name, turnsOn(CONFIG, name)])),
  ready: CONFIG.labels.ready,
  reviewLabels: reviewLabelsOf(CONFIG),
  relay: relayOf(CONFIG),
  claim: CONFIG.labels.claim,
  measures: limitedMeasures(CONFIG),
  filtered: filteredMeasures(CONFIG),
  ...over,
});
