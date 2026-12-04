#!/usr/bin/env node
/**
 * Verifies the standard APK before it becomes the public release asset.
 *
 * The EAS build artifact is fetched from a URL the CLI prints. Nothing in the
 * old workflow checked its package name, version or signer before `gh release
 * upload --clobber` replaced the previous APK, so a substituted artifact would
 * become the release. This script reads the APK with `aapt2` and `apksigner`,
 * compares its identity with the EAS build metadata, and anchors the signer to
 * the previous release's APK (or an explicit digest).
 *
 * Usage:
 *   node scripts/verify-standard-apk.mjs --apk <file> --metadata <eas-build.json>
 *     [--anchor <previous.apk>] [--expected-version-name <x.y.z>]
 *     [--expected-signer-sha256 <hex>]
 *   node scripts/verify-standard-apk.mjs --apk <file> --anchor <previous.apk>
 *     [--expected-version-name <x.y.z>] [--expected-signer-sha256 <hex>]
 *   node scripts/verify-standard-apk.mjs --self-test
 *
 * Exit codes: 0 when every identity field matches, 1 otherwise, 2 on usage.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The package the app ships. */
export const EXPECTED_PACKAGE = 'com.sergienko4.israelibankimporter';

/**
 * Parses `aapt2 dump badging` output.
 *
 * @param {string} text - The command output.
 * @returns {{ packageName: string, versionCode: string, versionName: string } | null} The identity, or null when the line is missing.
 */
export function parseBadging(text) {
  const match = /package: name='([^']+)' versionCode='([^']+)' versionName='([^']+)'/u.exec(text);
  if (match === null) {
    return null;
  }
  return { packageName: match[1], versionCode: match[2], versionName: match[3] };
}

/**
 * Parses the first signer's SHA-256 digest from `apksigner verify --print-certs`.
 *
 * @param {string} text - The command output.
 * @returns {string | null} The lowercase digest, or null when absent.
 */
export function parseSignerSha256(text) {
  const digests = signerDigests(text);
  return digests.length === 0 ? null : digests[0];
}

/**
 * Parses every signer's SHA-256 digest.
 *
 * @param {string} text - `apksigner verify --print-certs` output.
 * @returns {string[]} Each lowercase digest.
 */
export function signerDigests(text) {
  return [...text.matchAll(/Signer #\d+ certificate SHA-256 digest: ([0-9a-f]{64})/giu)].map(
    (match) => match[1].toLowerCase(),
  );
}

/**
 * Reads the version fields from an `eas build --json` file.
 *
 * @param {unknown} metadata - The parsed JSON array.
 * @returns {{ versionCode: string, versionName: string } | null} The expected versions, or null when absent.
 */
export function parseEasMetadata(metadata) {
  if (
    !Array.isArray(metadata) ||
    metadata.length === 0 ||
    typeof metadata[0] !== 'object' ||
    metadata[0] === null
  ) {
    return null;
  }
  const build = metadata[0];
  const versionCode = build.appBuildVersion ?? build.versionCode;
  const versionName = build.appVersion ?? build.versionName;
  if (versionCode === undefined || versionName === undefined) {
    return null;
  }
  return { versionCode: String(versionCode), versionName: String(versionName) };
}

/**
 * Compares an APK's parsed identity with the expected identity.
 *
 * @param {{
 *   badging: string,
 *   signers: string,
 *   metadata: unknown,
 *   expectedSignerSha256?: string | null,
 *   expectedVersionName?: string | null,
 * }} input - The parsed outputs and metadata.
 * @returns {string[]} Failures; empty when every field matches.
 */
export function verifyIdentity({
  badging,
  signers,
  metadata,
  expectedSignerSha256 = null,
  expectedVersionName = null,
}) {
  const failures = [];
  const identity = parseBadging(badging);
  if (identity === null) {
    failures.push('could not parse aapt2 badging output');
    return failures;
  }
  if (identity.packageName !== EXPECTED_PACKAGE) {
    failures.push(`package is ${identity.packageName}, expected ${EXPECTED_PACKAGE}`);
  }
  const expected = parseEasMetadata(metadata);
  if (expected === null) {
    failures.push('EAS metadata has no appBuildVersion/appVersion');
  } else {
    if (identity.versionCode !== expected.versionCode) {
      failures.push(`versionCode is ${identity.versionCode}, expected ${expected.versionCode}`);
    }
    if (identity.versionName !== expected.versionName) {
      failures.push(`versionName is ${identity.versionName}, expected ${expected.versionName}`);
    }
  }
  if (expectedVersionName !== null && identity.versionName !== expectedVersionName) {
    failures.push(`versionName is ${identity.versionName}, expected tag ${expectedVersionName}`);
  }
  const digests = signerDigests(signers);
  if (digests.length !== 1) {
    failures.push(`expected exactly one signer, found ${String(digests.length)}`);
  } else if (expectedSignerSha256 === null || expectedSignerSha256 === '') {
    failures.push('no signer anchor was provided');
  } else if (!/^[0-9a-f]{64}$/iu.test(expectedSignerSha256)) {
    failures.push('the signer anchor is not a SHA-256 digest');
  } else if (digests[0] !== expectedSignerSha256.toLowerCase()) {
    failures.push(`signer is ${digests[0]}, expected ${expectedSignerSha256.toLowerCase()}`);
  }
  return failures;
}

/**
 * Runs the verifier against a table of fixture identities.
 *
 * @returns {void}
 */
export function selfTest() {
  const metadata = [{ appBuildVersion: '42', appVersion: '1.2.3' }];
  const badging =
    "package: name='com.sergienko4.israelibankimporter' versionCode='42' versionName='1.2.3'";
  const signer = `Signer #1 certificate SHA-256 digest: ${'a'.repeat(64)}`;
  const cases = [
    ['valid identity', badging, signer, metadata, 'a'.repeat(64), 0],
    [
      'wrong package',
      badging.replace('com.sergienko4.israelibankimporter', 'com.example'),
      signer,
      metadata,
      'a'.repeat(64),
      1,
    ],
    [
      'wrong version code',
      badging.replace("versionCode='42'", "versionCode='43'"),
      signer,
      metadata,
      'a'.repeat(64),
      1,
    ],
    ['wrong signer', badging, signer, metadata, 'b'.repeat(64), 1],
    ['missing signer anchor', badging, signer, metadata, null, 1],
    ['malformed badging', 'not an apk', signer, metadata, 'a'.repeat(64), 1],
    [
      'two signers',
      badging,
      `${signer}\nSigner #2 certificate SHA-256 digest: ${'b'.repeat(64)}`,
      metadata,
      'a'.repeat(64),
      1,
    ],
    ['wrong tag version', badging, signer, metadata, 'a'.repeat(64), 1],
    ['invalid anchor', badging, signer, metadata, 'not-a-digest', 1],
  ];
  for (const [name, badgingText, signerText, metadataValue, anchor, expectedFailures] of cases) {
    const failures = verifyIdentity({
      badging: badgingText,
      signers: signerText,
      metadata: metadataValue,
      expectedSignerSha256: anchor,
      expectedVersionName: name === 'wrong tag version' ? '9.9.9' : null,
    });
    if (failures.length !== expectedFailures) {
      throw new Error(
        `self-test ${JSON.stringify(name)} expected ${expectedFailures} failure(s), got ${failures.length}: ${failures.join('; ')}`,
      );
    }
  }
  console.log(`verify-standard-apk self-test: ${cases.length} cases passed.`);
}

/**
 * Finds an Android build-tool by name.
 *
 * @param {string} name - `aapt2` or `apksigner`.
 * @returns {string} The absolute tool path.
 */
function findBuildTool(name) {
  const home = process.env.ANDROID_HOME;
  if (home === undefined || home === '') {
    throw new Error('ANDROID_HOME is not set');
  }
  const tools = join(home, 'build-tools');
  if (!existsSync(tools)) {
    throw new Error(`No build-tools under ${tools}`);
  }
  const versions = readdirSync(tools)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .reverse();
  for (const version of versions) {
    const candidate = join(tools, version, name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Could not find ${name} under ${tools}`);
}

/**
 * Reads the signer digest of an existing APK.
 *
 * @param {string} apk - The APK path.
 * @returns {string} The SHA-256 digest.
 */
function signerOf(apk) {
  const output = execFileSync(findBuildTool('apksigner'), ['verify', '--print-certs', apk], {
    encoding: 'utf8',
  });
  const digest = parseSignerSha256(output);
  if (digest === null) {
    throw new Error(`Could not read the signer of ${apk}`);
  }
  return digest;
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
  const value = (name) => {
    const index = args.indexOf(name);
    if (index < 0) return undefined;
    if (args.lastIndexOf(name) !== index) {
      console.error(`${name} must be given once`);
      process.exitCode = 2;
      return null;
    }
    const next = args[index + 1];
    if (next === undefined || next.startsWith('--')) {
      console.error(`${name} needs a value`);
      process.exitCode = 2;
      return null;
    }
    return next;
  };
  const apk = value('--apk');
  const metadataPath = value('--metadata');
  const anchor = value('--anchor');
  const expectedSigner = value('--expected-signer-sha256');
  const expectedVersionName = value('--expected-version-name');
  if (process.exitCode === 2) return;
  if (!apk || (!metadataPath && !anchor)) {
    console.error(
      'usage: node scripts/verify-standard-apk.mjs --apk <file> (--metadata <json> | --anchor <apk>) [--anchor <apk>] [--expected-version-name <x.y.z>] [--expected-signer-sha256 <hex>] | --self-test',
    );
    process.exitCode = 2;
    return;
  }
  let metadata;
  if (metadataPath !== undefined) {
    metadata = JSON.parse(readFileSync(metadataPath, 'utf8'));
  } else {
    const anchorIdentity = parseBadging(
      execFileSync(findBuildTool('aapt2'), ['dump', 'badging', anchor], { encoding: 'utf8' }),
    );
    if (anchorIdentity === null) {
      throw new Error(`Could not read the identity of ${anchor}`);
    }
    metadata = [
      { appBuildVersion: anchorIdentity.versionCode, appVersion: anchorIdentity.versionName },
    ];
  }
  const badging = execFileSync(findBuildTool('aapt2'), ['dump', 'badging', apk], {
    encoding: 'utf8',
  });
  const signers = execFileSync(findBuildTool('apksigner'), ['verify', '--print-certs', apk], {
    encoding: 'utf8',
  });
  const anchorDigest = anchor === undefined ? null : signerOf(anchor);
  const failures = verifyIdentity({
    badging,
    signers,
    metadata,
    expectedSignerSha256: expectedSigner || anchorDigest,
    expectedVersionName: expectedVersionName ?? null,
  });
  if (failures.length > 0) {
    console.error(`The standard APK did not match its release identity:\n${failures.join('\n')}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Verified ${apk}: package, version and signer match.`);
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
    console.error(`Could not verify the standard APK: ${error.message}`);
    process.exitCode = 1;
  }
}
