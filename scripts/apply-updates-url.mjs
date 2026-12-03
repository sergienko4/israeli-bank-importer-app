#!/usr/bin/env node
/**
 * Applies the EAS update URL to the checked-out app config.
 *
 * `eas update:configure` writes `app.json`, but the signing job must not trust
 * a workspace the CLI could have modified. This reviewed helper validates the
 * URL against the committed project id and writes only the `updates.url` field.
 *
 * Usage:
 *   node scripts/apply-updates-url.mjs --app-json app.json --url <url>
 *   node scripts/apply-updates-url.mjs --self-test
 */

import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The only URL shape the app accepts. */
const UPDATE_URL = /^https:\/\/u\.expo\.dev\/([0-9a-f-]{36})$/u;

/**
 * Adds the update URL to an app config, refusing a URL for another project.
 *
 * @param {any} config - The parsed app.json.
 * @param {string} url - The URL from `eas update:configure`.
 * @returns {any} A new config with `expo.updates.url` set.
 */
export function applyUpdatesUrl(config, url) {
  const projectId = config?.expo?.extra?.eas?.projectId;
  if (typeof projectId !== 'string') {
    throw new Error('app.json has no expo.extra.eas.projectId');
  }
  const match = UPDATE_URL.exec(url);
  if (match === null) {
    throw new Error(
      `update URL must be https://u.expo.dev/<projectId>, got ${JSON.stringify(url)}`,
    );
  }
  if (match[1] !== projectId) {
    throw new Error(`update URL is for ${match[1]}, app.json says ${projectId}`);
  }
  return {
    ...config,
    expo: {
      ...config.expo,
      updates: {
        ...(config.expo.updates ?? {}),
        url,
      },
    },
  };
}

/**
 * Runs the helper against a fixture table.
 *
 * @returns {void}
 */
export function selfTest() {
  const projectId = '8b836925-a070-474f-a29f-226041d8b1e8';
  const config = { expo: { extra: { eas: { projectId } } } };
  const cases = [
    ['valid URL', config, `https://u.expo.dev/${projectId}`, true],
    ['wrong project', config, 'https://u.expo.dev/00000000-0000-0000-0000-000000000000', false],
    ['http', config, `http://u.expo.dev/${projectId}`, false],
    ['lookalike host', config, `https://u.expo.dev.evil.test/${projectId}`, false],
    ['missing project id', { expo: {} }, `https://u.expo.dev/${projectId}`, false],
  ];
  for (const [name, value, url, expected] of cases) {
    let ok = true;
    try {
      applyUpdatesUrl(value, url);
    } catch {
      ok = false;
    }
    if (ok !== expected) {
      throw new Error(`self-test ${JSON.stringify(name)} expected ok=${expected}, got ${ok}`);
    }
  }
  console.log(`apply-updates-url self-test: ${cases.length} cases passed.`);
}

/** @returns {void} */
function main() {
  const args = process.argv.slice(2);
  if (args.includes('--self-test')) {
    selfTest();
    return;
  }
  const value = (name) => {
    const index = args.indexOf(name);
    return index < 0 ? undefined : args[index + 1];
  };
  const appJson = value('--app-json');
  const url = value('--url');
  if (!appJson || !url) {
    console.error(
      'usage: node scripts/apply-updates-url.mjs --app-json <file> --url <url> | --self-test',
    );
    process.exitCode = 2;
    return;
  }
  const config = JSON.parse(readFileSync(appJson, 'utf8'));
  const updated = applyUpdatesUrl(config, url);
  writeFileSync(appJson, `${JSON.stringify(updated, null, 2)}\n`);
  console.log(`Applied ${url} to ${appJson}.`);
}

const isMain = (() => {
  if (process.argv[1] === undefined) {
    return false;
  }
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  try {
    main();
  } catch (error) {
    console.error(`Could not apply the update URL: ${error.message}`);
    process.exitCode = 1;
  }
}
