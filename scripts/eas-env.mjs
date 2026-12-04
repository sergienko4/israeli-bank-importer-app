#!/usr/bin/env node
/**
 * Sanitizes the EAS environment file before a release step loads it.
 *
 * `eas env:pull` writes a file that `node --env-file` applies to the process.
 * Node honors `NODE_OPTIONS` from that file, and the SMS builder passes most of
 * its environment to Gradle and apksigner, so `JAVA_TOOL_OPTIONS` and
 * `_JAVA_OPTIONS` can reach the signer with the passwords. The file is
 * therefore treated as untrusted input: only public Expo variables are kept,
 * runtime-injection names and unknown keys are refused, and the sanitized file
 * is the only one the signer receives.
 *
 * Usage:
 *   node scripts/eas-env.mjs --in <raw> --out <sanitized>
 *   node scripts/eas-env.mjs --self-test
 *
 * Exit codes: 0 on success, 1 on a refused key or malformed line, 2 on usage.
 */

import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Keys that may reach the build. Extend only with a reviewed, non-secret name. */
const ALLOWED_NAMES = new Set([]);

/** The only allowed prefix. */
const ALLOWED_PREFIX = 'EXPO_PUBLIC_';

/** Names that change how Node, the JVM, Gradle, or the dynamic loader runs. */
const FORBIDDEN_NAMES = new Set([
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_EXTRA_CA_CERTS',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'GRADLE_OPTS',
  'PATH',
  'HOME',
  'EXPO_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
]);

/** Prefixes that change process, loader, JVM, Android, or Git behavior. */
const FORBIDDEN_PREFIXES = ['LD_', 'DYLD_', 'ANDROID_', 'ORG_GRADLE_PROJECT_', 'GIT_', 'GH_'];

/** The longest value the builder may receive. */
const MAX_VALUE_LENGTH = 8192;

/** Escape sequences Node would expand to a newline, tab, or carriage return. */
const ESCAPE_SEQUENCE = /\\[nrt]/u;

/** Values safe to write unquoted and re-read by Node's dotenv parser. */
const SAFE_VALUE = /^[A-Za-z0-9_./:@%+,-]*$/u;

/**
 * Whether a value contains a control character Node or Gradle must not see.
 *
 * @param {string} value - The variable value.
 * @returns {boolean} True when a control character other than a tab is present.
 */
function hasControlCharacter(value) {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code === undefined) {
      continue;
    }
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a key is allowed into the sanitized file.
 *
 * @param {string} name - The variable name.
 * @returns {boolean} True when the key is a public Expo variable or an allowlisted name.
 */
export function isAllowedKey(name) {
  if (FORBIDDEN_NAMES.has(name)) {
    return false;
  }
  if (FORBIDDEN_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    return false;
  }
  return name.startsWith(ALLOWED_PREFIX) || ALLOWED_NAMES.has(name);
}

/**
 * Parses one raw EAS env file. A malformed line, a duplicate, or a control
 * character is recorded as a rejection rather than silently kept.
 *
 * @param {string} text - The raw file.
 * @returns {{ values: Map<string, string>, rejected: string[] }} Parsed values and rejected keys/lines.
 */
export function parseEnv(text) {
  const values = new Map();
  const rejected = [];
  for (const [index, rawLine] of text.split(/\r?\n/u).entries()) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(line);
    if (match === null) {
      rejected.push(`malformed line at ${String(index + 1)}`);
      continue;
    }
    const name = match[1];
    let value = match[2];
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (values.has(name)) {
      rejected.push(`duplicate key: ${name}`);
      continue;
    }
    if (value.length > MAX_VALUE_LENGTH) {
      rejected.push(`value too long: ${name}`);
      continue;
    }
    if (hasControlCharacter(value) || ESCAPE_SEQUENCE.test(value)) {
      rejected.push(`control or escape character: ${name}`);
      continue;
    }
    if (!SAFE_VALUE.test(value)) {
      rejected.push(`unsafe value: ${name}`);
      continue;
    }
    values.set(name, value);
  }
  return { values, rejected };
}

/**
 * Sanitizes the raw env text. Any rejected key fails the whole file, so a
 * partially sanitized environment is never written.
 *
 * @param {string} text - The raw file.
 * @returns {{ ok: boolean, values: Map<string, string>, rejected: string[] }} The decision.
 */
export function sanitizeEnv(text) {
  const parsed = parseEnv(text);
  const rejected = [...parsed.rejected];
  for (const name of parsed.values.keys()) {
    if (!isAllowedKey(name)) {
      rejected.push(`not allowed: ${name}`);
    }
  }
  if (rejected.length > 0) {
    return { ok: false, values: new Map(), rejected };
  }
  return { ok: true, values: parsed.values, rejected: [] };
}

/**
 * Serializes sanitized values in the dotenv format `node --env-file` accepts.
 *
 * @param {Map<string, string>} values - The sanitized values.
 * @returns {string} The file text.
 */
export function serializeEnv(values) {
  const lines = [];
  for (const [name, value] of values) {
    if (!SAFE_VALUE.test(value)) {
      throw new Error(`refusing to serialize an unsafe value for ${name}`);
    }
    lines.push(`${name}=${value}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Runs the sanitizer against a table of malicious and benign inputs.
 *
 * @returns {void}
 */
export function selfTest() {
  const cases = [
    ['public variable', 'EXPO_PUBLIC_API_URL=https://example.test\n', true],
    ['node options', 'NODE_OPTIONS=--require ./evil.js\n', false],
    ['java tool options', 'JAVA_TOOL_OPTIONS=-agentlib:jdwp\n', false],
    ['java options', '_JAVA_OPTIONS=-Xmx1g\n', false],
    ['jdk java options', 'JDK_JAVA_OPTIONS=-Xmx1g\n', false],
    ['gradle options', 'GRADLE_OPTS=-I ./evil.gradle\n', false],
    ['gradle project property', 'ORG_GRADLE_PROJECT_x=1\n', false],
    ['loader preload', 'LD_PRELOAD=./evil.so\n', false],
    ['path', 'PATH=/tmp/evil\n', false],
    ['home', 'HOME=/tmp/evil\n', false],
    ['android home', 'ANDROID_HOME=/tmp/evil\n', false],
    ['expo token', 'EXPO_TOKEN=secret\n', false],
    ['unknown key', 'DATABASE_URL=postgres://example\n', false],
    ['duplicate', 'EXPO_PUBLIC_A=1\nEXPO_PUBLIC_A=2\n', false],
    ['newline value', 'EXPO_PUBLIC_A="a\\nb"\n', false],
    ['control character', 'EXPO_PUBLIC_A=a\u0001b\n', false],
    ['comment and blank', '# comment\n\nEXPO_PUBLIC_A=1\n', true],
    ['unsafe value', 'EXPO_PUBLIC_A="a b"\n', false],
    ['inline comment', 'EXPO_PUBLIC_A=a#b\n', false],
  ];
  for (const [name, text, expected] of cases) {
    const result = sanitizeEnv(text);
    if (result.ok !== expected) {
      throw new Error(
        `self-test ${JSON.stringify(name)} expected ok=${expected}, got ${result.ok}`,
      );
    }
  }
  console.log(`eas-env self-test: ${cases.length} cases passed.`);
}

/**
 * The CLI entry point.
 *
 * @returns {void}
 */
function main() {
  const args = process.argv.slice(2);
  if (args.includes('--self-test')) {
    selfTest();
    return;
  }
  const inputIndex = args.indexOf('--in');
  const outputIndex = args.indexOf('--out');
  if (inputIndex < 0 || outputIndex < 0 || !args[inputIndex + 1] || !args[outputIndex + 1]) {
    console.error('usage: node scripts/eas-env.mjs --in <raw> --out <sanitized> | --self-test');
    process.exitCode = 2;
    return;
  }
  const input = readFileSync(args[inputIndex + 1], 'utf8');
  const result = sanitizeEnv(input);
  if (!result.ok) {
    console.error(`The EAS environment was refused:\n${result.rejected.join('\n')}`);
    process.exitCode = 1;
    return;
  }
  writeFileSync(args[outputIndex + 1], serializeEnv(result.values), { mode: 0o600 });
  console.log(`Sanitized ${result.values.size} EAS environment variable(s).`);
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
    console.error(`Could not sanitize the EAS environment: ${error.message}`);
    process.exitCode = 1;
  }
}
