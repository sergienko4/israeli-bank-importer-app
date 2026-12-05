/**
 * Fails the build when SMS auto-read is not actually wired into the manifest.
 *
 * The feature shipped once with correct Kotlin, correct JavaScript, and nothing
 * in the manifest to run either of them. Every gate passed: it typechecked, it
 * bundled, the tests were green, and the installed app could not read a message
 * because it had never asked for the permission and declared no receiver to be
 * handed one. The wiring lives in `app.config.ts`, which no test can import -
 * Expo transpiles that file alone and requires the result, so a relative import
 * of the app's own source cannot be resolved - and which nothing else reads.
 *
 * So the manifest Expo produces is checked here instead, in both directions the
 * build flag allows, because "the permission is absent" is the correct answer
 * for one of them and the bug for the other.
 *
 * The same file routes an auto-read build's updates to its own channel and lets
 * a build outside EAS set its versionCode, and neither has any other reader
 * before a release, so both are checked here too.
 *
 * Usage:
 *   node scripts/check-manifest.mjs
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** Lets the app be told a message arrived. Present only in an auto-read build. */
const RECEIVE_SMS = 'android.permission.RECEIVE_SMS';

/** Reading the message history. Must be refused in every build. */
const READ_SMS = 'android.permission.READ_SMS';

/** Lets the capture service outlive the freeze that follows the broadcast. */
const FOREGROUND_SERVICE = 'android.permission.FOREGROUND_SERVICE';

/** The receiver the system hands the broadcast to. */
const RECEIVER = 'expo.modules.otpsmsconsent.OtpSmsAutoReadReceiver';

/** The headless service that receiver starts. */
const SERVICE = 'expo.modules.otpsmsconsent.OtpSmsAutoReadService';

/**
 * The broadcast that reaches an app which is not running. Its presence is what
 * makes a code capturable with the app closed, so it is asserted by name.
 */
const SMS_RECEIVED = 'android.provider.Telephony.SMS_RECEIVED';

/**
 * The manifest meta that carries `updates.requestHeaders` into the binary. A
 * build made outside EAS Build has no other way to name its update channel.
 */
const REQUEST_HEADERS_META = 'expo.modules.updates.UPDATES_CONFIGURATION_REQUEST_HEADERS_KEY';

/** The channel an auto-read build asks for, kept apart from the standard one. */
const AUTO_READ_CHANNEL = 'production-sms';

/** The variable a build outside EAS sets its versionCode with. */
const VERSION_CODE_VARIABLE = 'ANDROID_VERSION_CODE';

/** Resolves packages and the config plugin from this script. */
const requireHere = createRequire(import.meta.url);

/** The config plugin that writes the backup rules the manifest must point at. */
const backupPlugin = requireHere('../plugins/withOtpStashBackupRules.js');

/** Expo's XML parser, the one prebuild reads resources with. */
const { XML } = requireHere('expo/config-plugins');

/**
 * The SharedPreferences files backup must leave behind, each named by the
 * Kotlin that opens it rather than by the plugin under test, so a rename on
 * either side fails here instead of quietly backing the file up again.
 */
const EXCLUDED_PREFERENCES = [
  [
    join(
      dirname(requireHere.resolve('expo-secure-store/package.json')),
      'android/src/main/java/expo/modules/securestore/SecureStoreModule.kt',
    ),
    'SHARED_PREFERENCES_NAME',
  ],
  [
    'modules/otp-sms-consent/android/src/main/java/expo/modules/otpsmsconsent/SmsStash.kt',
    'PREFS_NAME',
  ],
  [
    'modules/otp-sms-consent/android/src/main/java/expo/modules/otpsmsconsent/SmsExpectation.kt',
    'PREFS_NAME',
  ],
];

/**
 * Values the versionCode variable must refuse: zero, a leading zero, text, a
 * fraction, a negative, one past Play's 2100000000 limit, and the empty string
 * an unset workflow expression expands to.
 */
const INVALID_VERSION_CODES = ['0', '01', 'abc', '4.2', '-1', '2100000001', ''];

/**
 * Runs `expo config` with exactly the build variables given.
 *
 * @param {{ flag?: string, versionCode?: string, type?: string }} options - The
 *   value of `OTP_SMS_AUTOREAD` and of the versionCode variable, each left unset
 *   when omitted, which is how a release build resolves them, and the config
 *   type to print.
 * @returns {string} What the command printed.
 */
function runExpoConfig({ flag, versionCode, type = 'introspect' }) {
  const env = { ...process.env };
  // Deleted rather than left alone: a developer with either variable exported
  // would otherwise silently check something other than what ships.
  delete env.OTP_SMS_AUTOREAD;
  delete env.ANDROID_VERSION_CODE;
  if (flag !== undefined) {
    env.OTP_SMS_AUTOREAD = flag;
  }
  if (versionCode !== undefined) {
    env.ANDROID_VERSION_CODE = versionCode;
  }

  // Expo's CLI is run through node directly: npx resolves to a .cmd on Windows,
  // which cannot be spawned without a shell.
  return execFileSync(
    process.execPath,
    [createRequire(import.meta.url).resolve('expo/bin/cli'), 'config', '--type', type, '--json'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env },
  );
}

/**
 * Resolves the app config the way a build does.
 *
 * `introspect` is the type that runs the config plugins, so the manifest it
 * returns is the one prebuild would write. Any other type would report the
 * config's intent rather than its result, which is the gap this exists to close.
 *
 * @param {string | undefined} flag - The value of `OTP_SMS_AUTOREAD`, or
 *   `undefined` to leave it unset, which is how a release build resolves it.
 * @returns {object} The introspected config.
 */
function resolveConfig(flag) {
  return JSON.parse(runExpoConfig({ flag }));
}

/**
 * The Android manifest from an introspected config.
 *
 * @param {object} config - The introspected config.
 * @returns {object} The manifest's root node.
 */
function manifestOf(config) {
  return config._internal.modResults.android.manifest.manifest;
}

/**
 * The names of a manifest node's entries of one kind.
 *
 * @param {object} node - The node holding them.
 * @param {string} kind - The child element name, such as `receiver`.
 * @returns {string[]} Every `android:name` declared, in order.
 */
function names(node, kind) {
  return (node[kind] ?? []).map((entry) => entry.$['android:name']);
}

/**
 * The value of one `meta-data` entry on the application node.
 *
 * @param {object} config - The introspected config.
 * @param {string} name - The entry's `android:name`.
 * @returns {string[]} The value of every entry with that name, in order.
 */
function metaValues(config, name) {
  return (manifestOf(config).application[0]['meta-data'] ?? [])
    .filter((entry) => entry.$['android:name'] === name)
    .map((entry) => entry.$['android:value']);
}

/**
 * Whether a string is JSON naming exactly the auto-read channel.
 *
 * @param {string} value - The meta's value.
 * @returns {boolean} True when it parses to that one header and nothing else.
 */
function namesAutoReadChannel(value) {
  try {
    const headers = JSON.parse(value);
    return Object.keys(headers).length === 1 && headers['expo-channel-name'] === AUTO_READ_CHANNEL;
  } catch {
    return false;
  }
}

/** Collected failures, reported together so one run shows every problem. */
const failures = [];

/**
 * Records a failure unless the condition holds.
 *
 * @param {boolean} condition - What must be true.
 * @param {string} description - What was expected, phrased for a reader.
 */
function check(condition, description) {
  if (!condition) {
    failures.push(description);
  }
}

/**
 * Asserts the manifest of an opt-in build, which may capture codes.
 *
 * @param {object} config - The introspected config.
 */
function checkAutoReadBuild(config) {
  const manifest = manifestOf(config);
  const application = manifest.application[0];
  const permissions = names(manifest, 'uses-permission');
  const receivers = names(application, 'receiver');
  const services = names(application, 'service');

  check(
    config.extra?.otpSmsAutoRead === true,
    'extra.otpSmsAutoRead should be true when the build set OTP_SMS_AUTOREAD=1',
  );
  check(
    permissions.filter((name) => name === RECEIVE_SMS).length === 1,
    `${RECEIVE_SMS} should be requested exactly once`,
  );
  check(
    receivers.filter((name) => name === RECEIVER).length === 1,
    // Two declarations of one component fail the manifest merger, so this is
    // not merely untidy.
    `${RECEIVER} should be declared exactly once`,
  );
  check(
    services.filter((name) => name === SERVICE).length === 1,
    `${SERVICE} should be declared exactly once`,
  );
  check(
    permissions.includes(FOREGROUND_SERVICE),
    // Without it the service starts as an ordinary one, and Android freezes the
    // process before the code reaches the importer.
    `${FOREGROUND_SERVICE} should be requested, so the capture service can run in the foreground`,
  );

  const receiver = (application.receiver ?? []).find(
    (entry) => entry.$['android:name'] === RECEIVER,
  );
  const actions = (receiver?.['intent-filter'] ?? []).flatMap((filter) =>
    (filter.action ?? []).map((action) => action.$['android:name']),
  );
  check(
    actions.includes(SMS_RECEIVED),
    `the receiver should listen for ${SMS_RECEIVED}, which is what reaches a closed app`,
  );
  check(
    receiver?.$['android:exported'] === 'true',
    'the receiver should be exported, since the system is what delivers to it',
  );
  check(
    receiver?.$['android:permission'] === 'android.permission.BROADCAST_SMS',
    'the receiver should require BROADCAST_SMS, so only the system can reach it',
  );

  const service = (application.service ?? []).find((entry) => entry.$['android:name'] === SERVICE);
  check(
    service?.$['android:exported'] === 'false',
    // Only this app's own receiver ever starts it, and it acts on whatever body
    // it is handed. Exported, any app on the device could start it directly.
    'the service should not be exported, since only the receiver starts it',
  );
  check(
    service?.$['android:foregroundServiceType'] === 'shortService',
    // Android 14 refuses a foreground start for a service that declares no type.
    'the service should declare foregroundServiceType="shortService"',
  );

  const headers = metaValues(config, REQUEST_HEADERS_META);
  check(
    headers.length === 1 && namesAutoReadChannel(headers[0]),
    // Without it the binary asks for the standard channel and is offered
    // updates built for a different runtime, which it can never apply.
    `${REQUEST_HEADERS_META} should be declared once as {"expo-channel-name":"${AUTO_READ_CHANNEL}"}`,
  );
}

/**
 * Asserts the manifest of the default build, which ships without the permission.
 *
 * Play Protect refuses to install a sideloaded APK that declares an SMS
 * permission, so this is the build every release attaches.
 *
 * @param {object} config - The introspected config.
 */
function checkOptOutBuild(config) {
  const manifest = manifestOf(config);
  const permissions = names(manifest, 'uses-permission');

  check(
    config.extra?.otpSmsAutoRead === false,
    'extra.otpSmsAutoRead should be false by default, so the app hides the feature',
  );
  check(
    !permissions.includes(RECEIVE_SMS),
    `${RECEIVE_SMS} should be absent from the default build, which Play Protect would otherwise refuse to install`,
  );
  check(
    names(manifest.application[0], 'receiver').every((name) => name !== RECEIVER),
    'the receiver should be absent from the default build, so there is nothing to run',
  );
  check(
    names(manifest.application[0], 'service').every((name) => name !== SERVICE),
    'the service should be absent from the default build, so there is nothing to start',
  );
  check(
    metaValues(config, REQUEST_HEADERS_META).length === 0,
    `${REQUEST_HEADERS_META} should be absent from the default build, whose channel EAS Build sets`,
  );
}

/**
 * Reads one string constant from a Kotlin source.
 *
 * @param {string} file - The source, relative to the repository root.
 * @param {string} name - The constant's name.
 * @returns {string} Its value.
 * @throws Error when the source no longer declares it.
 */
function kotlinConstant(file, name) {
  const match = new RegExp(`const val ${name} = "([^"]+)"`).exec(readFileSync(file, 'utf8'));
  if (match === null) {
    throw new Error(
      `${file} no longer declares ${name}, so its backup exclusion cannot be checked`,
    );
  }
  return match[1];
}

/**
 * The preference files backup must leave behind, in declaration order.
 * @returns {string[]} Each file name, `.xml` suffix included.
 */
function excludedFiles() {
  return EXCLUDED_PREFERENCES.map(([file, name]) => `${kotlinConstant(file, name)}.xml`);
}

/**
 * Describes one include or exclude element as `domain:path`, the two
 * attributes Android matches a rule on.
 *
 * @param {unknown} element - The element as Expo's XML parser returns it.
 * @returns {string} The rule; an element without attributes reads as `undefined:undefined`.
 */
function ruleOf(element) {
  const attributes = typeof element === 'object' && element !== null ? element.$ : undefined;
  return `${attributes?.domain}:${attributes?.path}`;
}

/**
 * Asserts one backup section covers SharedPreferences and nothing else, less
 * exactly the excluded files.
 *
 * @param {unknown} section - The parsed section.
 * @param {string} label - The section, for the failure message.
 * @param {string[]} exclusions - The expected `sharedpref:<file>` rules, sorted.
 * @throws Error naming the first requirement that does not hold.
 */
function assertScope(section, label, exclusions) {
  const includes = (section?.include ?? []).map(ruleOf);
  if (includes.join() !== 'sharedpref:.') {
    throw new Error(`${label} should back up SharedPreferences only, not ${includes.join(', ')}`);
  }
  const excludes = (section?.exclude ?? []).map(ruleOf).sort();
  if (excludes.join() !== exclusions.join()) {
    throw new Error(`${label} should exclude ${exclusions.join(', ')}, not ${excludes.join(', ')}`);
  }
}

/**
 * Parses a rules document and returns the body of its root element.
 *
 * @param {string} xml - The document.
 * @param {string} root - The root element it should have.
 * @returns {Promise<unknown>} The root element's body, or `undefined` under any other root.
 */
async function rootOf(xml, root) {
  return (await XML.parseXMLAsync(xml))?.[root];
}

/**
 * Asserts the Android 12+ rules restrict both cloud backup and device transfer.
 *
 * @param {string} xml - The data-extraction rules document.
 * @param {string[]} exclusions - The expected `sharedpref:<file>` rules, sorted.
 * @throws Error naming the first requirement that does not hold.
 */
async function assertDataRules(xml, exclusions) {
  const rules = await rootOf(xml, 'data-extraction-rules');
  const sections = typeof rules === 'object' && rules !== null ? Object.keys(rules) : [];
  if (sections.sort().join() !== 'cloud-backup,device-transfer') {
    throw new Error(
      'the data extraction rules should have a cloud-backup and a device-transfer section and nothing else',
    );
  }
  for (const name of ['cloud-backup', 'device-transfer']) {
    if (rules[name].length !== 1) {
      throw new Error(`the data extraction rules should have one ${name} section`);
    }
    assertScope(rules[name][0], name, exclusions);
  }
}

/**
 * Names the file a manifest `@xml/` reference points at.
 * @param {string | undefined} reference - The attribute value.
 * @returns {string | undefined} The file name, or `undefined` for any other value.
 */
function resourceFile(reference) {
  const match = /^@xml\/(\w+)$/.exec(reference ?? '');
  return match === null ? undefined : `${match[1]}.xml`;
}

/**
 * Reads the generated document a manifest attribute points at.
 *
 * @param {Map<string, string>} files - The documents the plugin wrote, by file name.
 * @param {Record<string, string>} attributes - The application element's attributes.
 * @param {string} attribute - The attribute to follow.
 * @returns {string} The document.
 * @throws Error when the attribute names nothing the plugin wrote.
 */
function resourceOf(files, attributes, attribute) {
  const xml = files.get(resourceFile(attributes[attribute]) ?? '');
  if (xml === undefined) {
    throw new Error(
      `${attribute} should name a file the backup plugin writes, not ${attributes[attribute]}`,
    );
  }
  return xml;
}

/**
 * Checks the manifest attributes and the generated rules they point at keep the
 * stash out of backup and device transfer.
 *
 * @param {{ attributes: Record<string, string>, files: Map<string, string> }} backup - The application attributes and the written rule files.
 * @param {string[]} exclusions - The expected `sharedpref:<file>` rules, sorted.
 * @throws Error naming the first requirement that does not hold.
 */
async function assertBackup({ attributes, files }, exclusions) {
  if (attributes['android:allowBackup'] !== 'true') {
    throw new Error('backup should stay enabled for the rest of the app');
  }
  const full = await rootOf(
    resourceOf(files, attributes, 'android:fullBackupContent'),
    'full-backup-content',
  );
  assertScope(full, 'full-backup-content', exclusions);
  await assertDataRules(resourceOf(files, attributes, 'android:dataExtractionRules'), exclusions);
}

/**
 * Runs the backup plugin's file-writing step into a scratch project, the way
 * prebuild would, and reads back what it wrote.
 *
 * @returns {Promise<Map<string, string>>} Each generated resource by file name.
 */
async function writtenBackupRules() {
  const projectRoot = mkdtempSync(join(tmpdir(), 'backup-rules-'));
  try {
    const platformProjectRoot = join(projectRoot, 'android');
    const config = backupPlugin({ name: 'backup-rules', slug: 'backup-rules' });
    await config.mods.android.dangerous({
      ...config,
      modResults: {},
      modRequest: {
        projectRoot,
        platformProjectRoot,
        platform: 'android',
        modName: 'dangerous',
        introspect: false,
      },
    });
    const xmlDir = join(platformProjectRoot, 'app', 'src', 'main', 'res', 'xml');
    return new Map(
      readdirSync(xmlDir).map((file) => [file, readFileSync(join(xmlDir, file), 'utf8')]),
    );
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
}

/**
 * Proves the backup check refuses a manifest or rules that would leak, by
 * breaking the real resolved state one way at a time.
 *
 * @param {object} config - The introspected config whose manifest passed.
 * @param {Map<string, string>} files - The rule files the plugin wrote.
 * @param {string[]} exclusions - The expected `sharedpref:<file>` rules, sorted.
 */
async function checkBackupHarness(config, files, exclusions) {
  const attributes = manifestOf(config).application[0].$;
  const good = { attributes, files };
  const [secureStore, stash, window] = excludedFiles().map(
    (file) => `<exclude domain="sharedpref" path="${file}"/>`,
  );
  const dataFile = resourceFile(attributes['android:dataExtractionRules']) ?? '';
  const fullFile = resourceFile(attributes['android:fullBackupContent']) ?? '';
  const withAttribute = (name, value) => ({
    ...good,
    attributes: { ...attributes, [name]: value },
  });
  const withData = (change) => ({
    ...good,
    files: new Map([...files, [dataFile, change(files.get(dataFile) ?? '')]]),
  });
  const withFull = (change) => ({
    ...good,
    files: new Map([...files, [fullFile, change(files.get(fullFile) ?? '')]]),
  });

  const mustRefuse = [
    ['backup disabled', withAttribute('android:allowBackup', 'false')],
    ['data rules attribute missing', withAttribute('android:dataExtractionRules', undefined)],
    ['full-backup attribute missing', withAttribute('android:fullBackupContent', undefined)],
    [
      'data rules naming a file the plugin did not write',
      withAttribute('android:dataExtractionRules', '@xml/secure_store_data_extraction_rules'),
    ],
    ['stash missing from the data rules', withData((xml) => xml.replace(stash, ''))],
    ['SecureStore missing from the data rules', withData((xml) => xml.replace(secureStore, ''))],
    ['auto-read window missing from the full backup', withFull((xml) => xml.replace(window, ''))],
    [
      'an extra include broadens the scope',
      withData((xml) =>
        xml.replace('<cloud-backup>', '<cloud-backup>\n    <include domain="file" path="."/>'),
      ),
    ],
    [
      'an include split across lines',
      withData((xml) =>
        xml.replace(
          '<cloud-backup>',
          '<cloud-backup>\n    <include\n      domain="file"\n      path="."/>',
        ),
      ),
    ],
    ['an exclusion commented out', withData((xml) => xml.replace(stash, `<!-- ${stash} -->`))],
    [
      'an exclusion moved between sections',
      withData((xml) =>
        xml.replace(stash, '').replace('</device-transfer>', `${stash}\n  </device-transfer>`),
      ),
    ],
    [
      'device transfer dropped',
      withData((xml) => xml.replace(/<device-transfer>[\s\S]*<\/device-transfer>\n/, '')),
    ],
    [
      'an extra transfer section',
      withData((xml) =>
        xml.replace(
          '</data-extraction-rules>',
          '  <cross-platform-transfer platform="ios">\n    <include domain="sharedpref" path="."/>\n  </cross-platform-transfer>\n</data-extraction-rules>',
        ),
      ),
    ],
    [
      'a second cloud-backup section',
      withData((xml) =>
        xml.replace(
          '</data-extraction-rules>',
          '  <cloud-backup>\n    <include domain="file" path="."/>\n  </cloud-backup>\n</data-extraction-rules>',
        ),
      ),
    ],
    [
      'device transfer renamed',
      withData((xml) => xml.replaceAll('device-transfer>', 'cross-platform-transfer>')),
    ],
  ];
  for (const [label, fixture] of mustRefuse) {
    try {
      await assertBackup(fixture, exclusions);
      failures.push(`the backup fixture "${label}" should have been refused`);
    } catch {
      // Expected: the fixture is the leak this check exists to catch.
    }
  }
}

/**
 * Asserts the backup exclusion in one resolved build.
 *
 * @param {object} config - The introspected config.
 * @param {string} label - The build being described, for the failure message.
 * @param {Map<string, string>} files - The rule files the plugin wrote.
 * @param {string[]} exclusions - The expected `sharedpref:<file>` rules, sorted.
 * @returns {Promise<boolean>} Whether the build passed.
 */
async function checkBackupRules(config, label, files, exclusions) {
  try {
    await assertBackup({ attributes: manifestOf(config).application[0].$, files }, exclusions);
    return true;
  } catch (error) {
    failures.push(`${label}: ${error.message}`);
    return false;
  }
}

/**
 * Asserts what must hold however the build was configured.
 *
 * @param {object} config - The introspected config.
 * @param {string} label - The build being described, for the failure message.
 */
function checkBothBuilds(config, label) {
  const blocked = (manifestOf(config)['uses-permission'] ?? []).some(
    (entry) => entry.$['android:name'] === READ_SMS && entry.$['tools:node'] === 'remove',
  );
  check(blocked, `${READ_SMS} should be stripped from the ${label} build's merged manifest`);
  check(
    config.android?.versionCode === undefined,
    // EAS Build owns the number through remote versioning; a value here would
    // be one EAS never sees.
    `android.versionCode should be unset in the ${label} build when ${VERSION_CODE_VARIABLE} is`,
  );
}

/**
 * Asserts that the versionCode variable is taken when valid and refused
 * otherwise.
 *
 * A build outside EAS copies the number from the standard APK of the same
 * release, and Android installs one over the other only when it matches. A
 * value that is quietly dropped or truncated would build an APK that cannot be
 * installed over the one it belongs with, so every malformed value must stop
 * the build instead.
 */
function checkVersionCode() {
  for (const value of ['42', '2100000000']) {
    const config = JSON.parse(runExpoConfig({ flag: '1', versionCode: value, type: 'public' }));
    check(
      config.android?.versionCode === Number(value),
      `${VERSION_CODE_VARIABLE}=${value} should resolve to android.versionCode ${value}`,
    );
  }

  for (const value of INVALID_VERSION_CODES) {
    let refused = false;
    try {
      runExpoConfig({ flag: '1', versionCode: value, type: 'public' });
    } catch (error) {
      refused = String(error.stderr).includes(VERSION_CODE_VARIABLE);
    }
    check(
      refused,
      `${VERSION_CODE_VARIABLE}=${JSON.stringify(value)} should stop config resolution with an error naming the variable`,
    );
  }
}

try {
  // Plugins are applied over whatever manifest is already on disk, so a local
  // prebuild folder would answer for app.config.ts: leftovers from an earlier
  // run can supply a declaration this is meant to prove, and can keep one an
  // opted-out build must not have. The folder is gitignored and regenerated by
  // the next prebuild, and CI never has one, so it is refused rather than
  // worked around.
  if (existsSync('android')) {
    console.error(
      'A local android/ folder is present, so the resolved manifest would be\n' +
        'merged over it rather than built from this config alone.\n' +
        'Remove it and run this again - `npx expo prebuild` recreates it.',
    );
    process.exitCode = 1;
  } else {
    const exclusions = excludedFiles()
      .map((file) => `sharedpref:${file}`)
      .sort();
    const written = await writtenBackupRules();

    const shipped = resolveConfig(undefined);
    checkOptOutBuild(shipped);
    checkBothBuilds(shipped, 'default');
    const shippedBackup = await checkBackupRules(shipped, 'default', written, exclusions);

    const optIn = resolveConfig('1');
    checkAutoReadBuild(optIn);
    checkBothBuilds(optIn, 'opted-in');
    await checkBackupRules(optIn, 'opted-in', written, exclusions);

    checkVersionCode();
    if (shippedBackup) {
      await checkBackupHarness(shipped, written, exclusions);
    }

    if (failures.length > 0) {
      console.error(
        'The resolved Android manifest does not match what the app expects:\n' +
          failures.map((failure) => `  - ${failure}`).join('\n') +
          '\n\nThe wiring is in app.config.ts. An app built from this config would\n' +
          'ship broken, and no other check would notice.',
      );
      process.exitCode = 1;
    } else {
      console.log(
        'The resolved Android manifest wires up SMS auto-read in both build directions,\n' +
          `routes the auto-read build to ${AUTO_READ_CHANNEL}, ${VERSION_CODE_VARIABLE} is validated,\n` +
          'and the stash is excluded from backup and device transfer.',
      );
    }
  }
} catch (error) {
  console.error(`Could not resolve the app config to check it: ${error.message}`);
  process.exitCode = 1;
}
