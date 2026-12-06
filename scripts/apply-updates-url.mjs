#!/usr/bin/env node
/**
 * Applies what `eas update:configure` writes to the checked-out project.
 *
 * `eas update:configure` writes `app.json` and `eas.json`, but the signing job
 * must not trust a workspace the CLI could have modified. This reviewed helper
 * validates the URL against the committed project id and writes only the
 * `updates.url` field, and gives `eas.json` the update channels the CLI adds.
 *
 * The runtime fingerprint hashes `eas.json` byte for byte, so the SMS APK only
 * matches the production-sms update, published from a configured workspace,
 * when its `eas.json` carries the same bytes.
 *
 * Usage:
 *   node scripts/apply-updates-url.mjs --app-json app.json --url <url> [--eas-json eas.json]
 *   node scripts/apply-updates-url.mjs --eas-json <file>
 *   node scripts/apply-updates-url.mjs --self-test
 */

import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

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
 * Gives every EAS build profile an update channel, as `eas update:configure`
 * does: a profile with no channel, or an empty one, gets its own name.
 *
 * @param {any} easJson - The parsed eas.json.
 * @returns {any} A new eas.json with a channel on every build profile.
 */
export function applyUpdateChannels(easJson) {
  if (!easJson?.build) {
    return easJson;
  }
  const build = {};
  for (const [name, profile] of Object.entries(easJson.build)) {
    if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) {
      throw new Error(`eas.json build profile ${JSON.stringify(name)} is not an object`);
    }
    build[name] = profile.channel ? { ...profile } : { ...profile, channel: name };
  }
  return { ...easJson, build };
}

/**
 * Serializes eas.json the way `eas update:configure` writes a JSON file.
 *
 * @param {any} easJson - The eas.json to write.
 * @returns {string} The file contents.
 */
export function formatEasJson(easJson) {
  return `${JSON.stringify(easJson, null, 2)}\n`;
}

/**
 * Reads the command line, refusing anything ambiguous: a flag without a value,
 * an empty value, an unknown flag, half of the URL pair, or `--self-test`
 * mixed with other work. The URL comes from another job, so a value that
 * reads as a flag must not change what the helper does.
 *
 * @param {string[]} argv - The arguments after the script path.
 * @returns {{ selfTest?: true, appJson?: string, url?: string, easJson?: string }}
 *   The requested work.
 */
export function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'self-test': { type: 'boolean' },
      'app-json': { type: 'string' },
      url: { type: 'string' },
      'eas-json': { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  const appJson = values['app-json'];
  const url = values.url;
  const easJson = values['eas-json'];
  if (values['self-test']) {
    if (argv.length !== 1) {
      throw new Error('--self-test takes no other arguments');
    }
    return { selfTest: true };
  }
  if ([appJson, url, easJson].includes('')) {
    throw new Error('a flag was given an empty value');
  }
  if ((appJson === undefined) !== (url === undefined)) {
    throw new Error('--app-json and --url go together');
  }
  if (appJson === undefined && easJson === undefined) {
    throw new Error('nothing to apply');
  }
  return {
    ...(appJson === undefined ? {} : { appJson, url }),
    ...(easJson === undefined ? {} : { easJson }),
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

  // The bytes eas-cli 27.11.0 writes: a missing or empty channel becomes the
  // profile's name, appended after the profile's own keys.
  const configured = [
    '{',
    '  "cli": {',
    '    "version": ">= 12.0.0"',
    '  },',
    '  "build": {',
    '    "development": {',
    '      "developmentClient": true,',
    '      "distribution": "internal",',
    '      "channel": "development"',
    '    },',
    '    "preview": {',
    '      "distribution": "internal",',
    '      "channel": "preview"',
    '    },',
    '    "blank": {',
    '      "channel": "blank"',
    '    },',
    '    "e2e-test": {',
    '      "android": {',
    '        "buildType": "apk"',
    '      },',
    '      "channel": "e2e-test"',
    '    }',
    '  },',
    '  "submit": {',
    '    "production": {}',
    '  }',
    '}',
    '',
  ].join('\n');
  const channelCases = [
    [
      'adds the missing channels',
      '{"cli":{"version":">= 12.0.0"},"build":{"development":{"developmentClient":true,"distribution":"internal"},"preview":{"distribution":"internal","channel":"preview"},"blank":{"channel":""},"e2e-test":{"android":{"buildType":"apk"}}},"submit":{"production":{}}}',
      configured,
    ],
    ['leaves a configured file as it is', configured, configured],
    [
      'rewrites a file without build profiles',
      '{"cli":{"version":">= 12.0.0"}}',
      '{\n  "cli": {\n    "version": ">= 12.0.0"\n  }\n}\n',
    ],
    ['refuses a profile that is not an object', '{"build":{"apk":null}}', null],
  ];
  for (const [name, input, expected] of channelCases) {
    let output = null;
    try {
      output = formatEasJson(applyUpdateChannels(JSON.parse(input)));
    } catch {
      output = null;
    }
    if (output !== expected) {
      throw new Error(`self-test ${JSON.stringify(name)} wrote ${JSON.stringify(output)}`);
    }
  }

  const url = `https://u.expo.dev/${projectId}`;
  const argCases = [
    ['self-test alone', ['--self-test'], { selfTest: true }],
    ['URL only', ['--app-json', 'app.json', '--url', url], { appJson: 'app.json', url }],
    ['channels only', ['--eas-json', 'eas.json'], { easJson: 'eas.json' }],
    [
      'URL and channels',
      ['--app-json', 'app.json', '--url', url, '--eas-json', 'eas.json'],
      { appJson: 'app.json', url, easJson: 'eas.json' },
    ],
    ['a URL that reads as --self-test', ['--app-json', 'app.json', '--url', '--self-test'], null],
    ['self-test with other work', ['--self-test', '--eas-json', 'eas.json'], null],
    ['dangling --eas-json', ['--app-json', 'app.json', '--url', url, '--eas-json'], null],
    ['empty --eas-json', ['--eas-json', ''], null],
    ['URL without app.json', ['--url', url], null],
    ['app.json without URL', ['--app-json', 'app.json'], null],
    ['nothing to do', [], null],
    ['unknown flag', ['--eas-json', 'eas.json', '--force'], null],
    ['positional argument', ['eas.json'], null],
  ];
  for (const [name, argv, expected] of argCases) {
    let parsed = null;
    try {
      parsed = parseCliArgs(argv);
    } catch {
      parsed = null;
    }
    if (JSON.stringify(parsed) !== JSON.stringify(expected)) {
      throw new Error(`self-test ${JSON.stringify(name)} parsed ${JSON.stringify(parsed)}`);
    }
  }
  console.log(
    `apply-updates-url self-test: ${cases.length + channelCases.length + argCases.length} cases passed.`,
  );
}

/** @returns {void} */
function main() {
  let options;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error(
      'usage: node scripts/apply-updates-url.mjs [--app-json <file> --url <url>] [--eas-json <file>] | --self-test',
    );
    process.exitCode = 2;
    return;
  }
  if (options.selfTest) {
    selfTest();
    return;
  }
  const { appJson, url, easJson } = options;
  if (appJson !== undefined && url !== undefined) {
    const config = JSON.parse(readFileSync(appJson, 'utf8'));
    const updated = applyUpdatesUrl(config, url);
    writeFileSync(appJson, `${JSON.stringify(updated, null, 2)}\n`);
    console.log(`Applied ${url} to ${appJson}.`);
  }
  if (easJson !== undefined) {
    const configured = applyUpdateChannels(JSON.parse(readFileSync(easJson, 'utf8')));
    writeFileSync(easJson, formatEasJson(configured));
    console.log(`Applied the update channels to ${easJson}.`);
  }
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
    console.error(`Could not apply the update config: ${error.message}`);
    process.exitCode = 1;
  }
}
