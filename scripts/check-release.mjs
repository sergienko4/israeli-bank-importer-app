/**
 * Fails the build when the release workflows stop agreeing with the app or with
 * each other.
 *
 * A release attaches two APKs and publishes two updates, and nothing ties the
 * names and channels in the workflows to the ones the app asks for except this
 * check. Each mismatch it looks for builds, uploads and publishes without an
 * error: the app just never finds its APK, or the SMS build never receives an
 * update, and nobody notices until a phone does. The same goes for the guards
 * the release workflows carry: a job that builds whatever the tag names instead
 * of the verified commit, a `gh` step without a token, or a pull-request check
 * that can reach a signing key all run green.
 *
 * Rules, each reported by name:
 *   1. names       - uploaded, downloaded and guarded asset names equal the
 *                    constants the app looks them up by;
 *   2. channel     - the OTA matrix publishes the SMS build's update to the
 *                    channel its config asks for, and the standard one to the
 *                    channel EAS Build gives the standard APK;
 *   3. provenance  - every workflow that takes a release tag builds only the
 *                    commit verify-release-tag.yml resolved it to;
 *   4. token       - every `gh` or EAS command receives only its own token,
 *                    and Expo setup cannot export EXPO_TOKEN job-wide;
 *   5. isolation   - the pull-request build check can reach no secret;
 *   6. orchestration - release-please calls the SMS build only after the
 *                      standard APK and both OTA legs succeed;
 *   7. asset safety - both APK uploaders serialize by tag and run the same
 *                     fail-closed standard-first guard after every upload,
 *                     and standard replacement withdraws SMS before clobber;
 *   8. update lookup - the SMS build uses the paginated update-group lookup.
 *   9. build hygiene - the local builder removes its generated native project
 *                      on success, failure and interruption.
 *  10. signature profile - the builder compares every APK signing scheme, not
 *                          only the signing certificate.
 *  11. secret boundary - EAS CLI finishes before signing material exists, and
 *                        the builder receives no Expo token.
 *  12. secret delivery - every reusable call passes, by name, exactly the
 *                        secrets its callee declares and reads.
 *  13. release tooling - a release job runs security helpers from the workflow
 *                        revision, never from the tag it publishes.
 *
 * Usage:
 *   node scripts/check-release.mjs             # fixtures + the real check
 *   node scripts/check-release.mjs --fixtures  # fixtures only (local loop)
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';

import {
  parseApkSignatureProfile,
  isMissingSigningLineageError,
  sameSigningSchemes,
  signingSchemeArguments,
} from './apk-signature-profile.mjs';
import {
  branchFromChannelView,
  findMatchingUpdate,
  selfTest as findMatchingUpdateSelfTest,
} from './find-matching-update.mjs';
import { prepareStandardApkReplacement, runCommandToFile } from './standard-apk-replacement.mjs';
import { sanitizeEnv, selfTest as easEnvSelfTest } from './eas-env.mjs';
import { verifyIdentity, selfTest as verifyApkSelfTest } from './verify-standard-apk.mjs';
import { applyUpdatesUrl, selfTest as applyUpdatesUrlSelfTest } from './apply-updates-url.mjs';

/** The repository root, whatever directory the script is started from. */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Where the workflows live, relative to the root. */
const WORKFLOWS = '.github/workflows';

/** Where the composite actions live, relative to the root. */
const ACTIONS = '.github/actions';

/** The source that names both APK assets for the app. */
const RELEASE_CHECK = 'src/lib/releaseCheck.ts';

/** The EAS CLI version every release job must pin. */
const EAS_PIN = '27.11.0';

/** The helper that resolves the SMS channel's update branch. */
const FIND_MATCHING_UPDATE = 'scripts/find-matching-update.mjs';

/** The reusable workflow that resolves a release tag to a verified commit. */
const VERIFY = 'verify-release-tag.yml';

/** How a job calls {@link VERIFY}. */
const VERIFY_USES = `./${WORKFLOWS}/${VERIFY}`;

/** The workflow that attaches the standard APK. */
const STANDARD_WORKFLOW = 'release-apk.yml';

/** The workflow that attaches the SMS APK. */
const SMS_WORKFLOW = 'release-apk-sms.yml';

/** The shared action that protects older apps from the SMS APK. */
const APK_ORDER_ACTION = 'guard-apk-order';

/** The shared action that installs Node and the locked dependencies. */
const NODE_ACTION = 'setup-node';

/** The transactional helper that withdraws SMS before standard replacement. */
const STANDARD_REPLACEMENT = 'scripts/standard-apk-replacement.mjs';

/** The script that finds the matching EAS update across every result page. */
const UPDATE_LOOKUP = 'scripts/find-matching-update.mjs';

/** The local SMS APK builder that generates the Android project. */
const SMS_BUILD_SCRIPT = 'scripts/build-sms-apk.mjs';

/** Where a release job stages the tooling revision it did not build from. */
const TOOLING_PATH = '.release-tools';

/** The revision a release job takes its security helpers from. */
const TOOLING_REF = '${{ github.sha }}';

/** The step that copies the trusted helpers over the release tag's checkout. */
const TOOLING_STEP = 'Install the release tooling';

/** The helpers that must come from the tooling revision, not the release tag. */
const TOOLING_HELPERS = [
  'eas-env.mjs',
  'verify-standard-apk.mjs',
  'apply-updates-url.mjs',
  'find-matching-update.mjs',
  'standard-apk-replacement.mjs',
];

/** The CLI that compares two real APK signing profiles. */
const APK_SIGNATURE_CHECK = 'scripts/compare-apk-signatures.mjs';

/** The shared parser and unsupported-lineage classifier. */
const APK_SIGNATURE_PROFILE = 'scripts/apk-signature-profile.mjs';

/** The workflow that publishes the updates. */
const OTA_WORKFLOW = 'release-ota.yml';

/** The workflow that publishes each working branch as a preview update. */
const PREVIEW_WORKFLOW = 'preview-update.yml';

/** The workflow that deletes a preview update branch with its git branch. */
const CLEANUP_WORKFLOW = 'branch-cleanup.yml';

/** The environment every release update publish runs in. */
const PUBLISH_ENVIRONMENT = 'release-publishing';

/** The workflow that creates a release and calls each publisher. */
const RELEASE_WORKFLOW = 'release-please.yml';

/** The pull-request build check, which must stay away from every secret. */
const PR_CHECK = 'sms-apk-check.yml';

/** The scheduled workflow that may call {@link PR_CHECK} for an SDK refresh. */
const REFRESH_WORKFLOW = 'expo-sdk-refresh.yml';

/** The request header an Expo app names its update channel with. */
const CHANNEL_HEADER = 'expo-channel-name';

/** The EAS Build profile the standard APK is built with. */
const STANDARD_PROFILE = 'apk';

/** A `gh` command at the start of a shell word, which is how a step runs it. */
const GH_COMMAND = /(?:^|[\s;&|(`])gh\s+[a-z]/mu;

/** An EAS command at the start of a shell word, which is how a step runs it. */
const EAS_COMMAND = /(?:^|[\s;&|(`])eas\s+[a-z]/mu;

/** The setup action that exports a supplied token to every later job step. */
const EXPO_ACTION = 'expo/expo-github-action@';

/** The exact workflow expression that provides the Expo credential. */
const EXPO_TOKEN_SECRET = '${{ secrets.EXPO_TOKEN }}';

/**
 * The secrets release-please passes to the SMS build: the Expo token and the
 * four signing secrets, which only the `release-signing` Environment holds.
 */
const SMS_SECRETS = [
  'ANDROID_KEYSTORE_BASE64',
  'ANDROID_KEYSTORE_PASSWORD',
  'ANDROID_KEY_ALIAS',
  'ANDROID_KEY_PASSWORD',
  'EXPO_TOKEN',
];

/** The secret every workflow, reusable or not, receives without being passed. */
const AUTOMATIC_SECRET = 'GITHUB_TOKEN';

/** Stands for a `secrets` read that names no one secret. */
const COMPUTED_SECRET_READ = '<computed secret>';

/** A file name ending in `.apk`, as it appears in a shell command. */
const APK_NAME = /(?<![\w.-])[\w-][\w.-]*\.apk(?![\w.-])/gu;

/** @type {string[]} */
const failures = [];

/**
 * Optional fixture overlay for {@link readText}. A path present here is read
 * from the map instead of the real repository, so a rule that inspects a script
 * can be tested without editing the tree.
 *
 * @type {Map<string, string> | null}
 */
let currentSources = null;

/**
 * Records a failure when a condition does not hold.
 *
 * @param {string} rule - The rule the condition belongs to.
 * @param {boolean} condition - What must be true.
 * @param {string} message - What is wrong when it is not.
 */
function check(rule, condition, message) {
  if (!condition) {
    failures.push(`[${rule}] ${message}`);
  }
}

// A `#` that starts a word, so it may open a comment. A `#` inside a word, such
// as `$#` or `a#b`, never does.
const COMMENT_START = /(?:^|[\s;&|()<>`])#/u;

/**
 * Joins a shell body's continued lines. A line ending in an odd run of
 * backslashes continues onto the next, as in the shell, while an even run is
 * an escaped backslash and the line ends there. A comment runs to its line end
 * even past a backslash, and without tracking quotes any word-initial `#` may
 * open one, so such a line ends there too and the result is ambiguous: the
 * shell joins it when that `#` was quoted.
 *
 * @param {string} run - A workflow step's shell body.
 * @param {string} glue - What replaces each backslash-newline the shell removes.
 * @returns {{ lines: string[], ambiguous: boolean }} The raw logical lines, and
 *   whether a line was ended where the shell may continue it.
 */
function joinContinuations(run, glue) {
  const lines = [];
  let pending = '';
  let ambiguous = false;
  for (const physical of run.split(/\r?\n/u)) {
    let slashes = 0;
    while (physical[physical.length - 1 - slashes] === '\\') {
      slashes += 1;
    }
    const continues = slashes % 2 === 1;
    if (continues && !COMMENT_START.test(physical)) {
      pending += `${physical.slice(0, -1)}${glue}`;
    } else {
      ambiguous ||= continues;
      lines.push(`${pending}${physical}`);
      pending = '';
    }
  }
  return { lines: pending === '' ? lines : [...lines, pending], ambiguous };
}

/**
 * Trims logical lines, collapses their inner blanks and drops empty ones.
 *
 * @param {string[]} lines - Raw logical lines.
 * @returns {string[]} The non-empty normalized lines.
 */
function tidyLines(lines) {
  return lines.map((line) => line.trim().replace(/[ \t]+/gu, ' ')).filter((line) => line !== '');
}

/**
 * Normalizes line continuations while preserving shell command boundaries. A
 * line that may end in a comment is kept apart, so an allow-list or exact
 * match fails closed when the shell would have joined it.
 *
 * @param {string} run - A workflow step's shell body.
 * @returns {string[]} Its non-empty logical lines.
 */
function logicalShellLines(run) {
  return tidyLines(joinContinuations(run, ' ').lines);
}

// Constructs whose extent a line-by-line scan cannot follow: a backtick
// substitution, `$[...]` arithmetic, a here-document, whose body and delimiter
// the shell reads apart from its command lines, `case`, whose patterns close
// parentheses they never opened, a `${ ...; }` or `${| ...; }` command
// substitution, whose comments close nothing, and an array subscript or
// compound array assignment, whose brackets hold a `)` or `#` that closes
// nothing and opens no comment.
const SPAN_UNREAD = /`|\$\[|<<|\$\{[\s|]|\w\[|=\(|(?<![\w.-])case(?![\w.-])/u;
const QUOTE_OPENERS = [
  ["$'", 'ansi'],
  ["'", 'quote'],
  ['"', 'dquote'],
];
// A parameter expansion, quoted or not, reads a process substitution as code
// the way it reads a command substitution.
const BRACE_SUBSTITUTIONS = [
  ['$(', 'code'],
  ['<(', 'code'],
  ['>(', 'code'],
];
// What each open construct can open in turn, a longer opener first. Code is
// the step body, a subshell or a `$(...)` substitution; a brace is a
// parameter expansion, quoted when it sits inside double quotes.
const SPAN_OPENERS = new Map([
  ['code', [...QUOTE_OPENERS, ['$(', 'code'], ['${', 'brace'], ['(', 'code']]],
  ['brace', [...QUOTE_OPENERS, ...BRACE_SUBSTITUTIONS, ['${', 'brace']]],
  [
    'dquote',
    [
      ['$(', 'code'],
      ['${', 'qbrace'],
    ],
  ],
  ['qbrace', [...BRACE_SUBSTITUTIONS, ['${', 'qbrace']]],
]);
const SPAN_CLOSERS = new Map([
  ['code', ')'],
  ['brace', '}'],
  ['qbrace', '}'],
  ['dquote', '"'],
  ['quote', "'"],
  ['ansi', "'"],
]);

/**
 * Whether a shell body holds a quote, substitution or parameter expansion
 * open across a line break, so the shell reads as one command what a
 * line-by-line read takes for two. The body is read with its continuations
 * joined, as the shell removes them. A construct this scan cannot follow
 * ({@link SPAN_UNREAD}) counts as open, as does a quote inside a quoted
 * parameter expansion, whose rules vary. A `#` at a line start or after a
 * blank opens a comment; any other `#` in code counts as open when the rest of
 * its line holds an opener, since whether it opens a comment depends on how
 * the shell tokenizes what comes before it. A construct still open where the
 * body ends is one the shell refuses to run.
 *
 * @param {string} run - A workflow step's shell body.
 * @returns {boolean} Whether a construct stays open across a line break.
 */
function spansLines(run) {
  const body = joinContinuations(run, '').lines.join('\n');
  if (SPAN_UNREAD.test(body)) {
    return true;
  }
  const stack = [];
  let wordStart = true;
  for (let at = 0; at < body.length; at += 1) {
    const kind = stack.at(-1) ?? 'code';
    const char = body[at];
    if (char === '\n' && stack.length > 0) {
      return true;
    }
    if (char === '\\' && kind !== 'quote') {
      at += 1;
    } else if (char === '#' && kind === 'code') {
      const end = body.indexOf('\n', at);
      const comment = body.slice(at, end < 0 ? body.length : end);
      if (!wordStart && SPAN_OPENERS.get('code')?.some(([text]) => comment.includes(text))) {
        return true;
      }
      at += comment.length - 1;
    } else if (kind === 'qbrace' && (char === "'" || char === '"')) {
      return true;
    } else {
      const opener = (SPAN_OPENERS.get(kind) ?? []).find(([text]) => body.startsWith(text, at));
      if (opener !== undefined) {
        stack.push(opener[1]);
        at += opener[0].length - 1;
      } else if (char === SPAN_CLOSERS.get(kind)) {
        stack.pop();
      }
    }
    wordStart = char === ' ' || char === '\t' || char === '\n';
  }
  return false;
}

/**
 * Accepts only the narrow shell forms used by credentialed EAS steps.
 *
 * @param {string} run - A workflow step's shell body.
 * @returns {boolean} Whether exactly one trusted EAS entry point runs.
 */
function expoTokenRunIsNarrow(run) {
  if (
    run.includes('|') ||
    run.includes('&') ||
    run.includes('$(') ||
    run.includes('`') ||
    /[<>]\(/u.test(run) ||
    run.includes(';')
  ) {
    return false;
  }
  const lines = logicalShellLines(run);
  const commands = lines.filter(
    (line) => line.startsWith('eas ') || line === `node ${UPDATE_LOOKUP}`,
  );
  return (
    commands.length === 1 &&
    lines.every((line) => {
      if (line === 'umask 077' || line === "MESSAGE=${HEAD_MESSAGE%%$'\\n'*}") {
        return true;
      }
      if (line === `node ${UPDATE_LOOKUP}`) {
        return true;
      }
      if (!line.startsWith('eas ')) {
        return false;
      }
      return true;
    })
  );
}

/**
 * Reads a file under the root.
 *
 * @param {string} path - The path relative to the root.
 * @returns {string | undefined} Its text, or `undefined` when it does not exist.
 */
function readText(path) {
  if (currentSources !== null && currentSources.has(path)) {
    return currentSources.get(path);
  }
  const full = join(ROOT, path);
  return existsSync(full) ? readFileSync(full, 'utf8') : undefined;
}

/**
 * Parses every workflow.
 *
 * @returns {Map<string, { text: string, doc: any }>} Each workflow by file name.
 */
function loadWorkflows() {
  const workflows = new Map();
  for (const name of readdirSync(join(ROOT, WORKFLOWS)).sort()) {
    if (/\.ya?ml$/u.test(name)) {
      const text = readFileSync(join(ROOT, WORKFLOWS, name), 'utf8');
      workflows.set(name, { text, doc: parse(text) });
    }
  }
  return workflows;
}

/**
 * Parses every composite action.
 *
 * @param {string} [root] - The repository root.
 * @returns {Map<string, any>} Each action by its directory under `.github/actions`.
 */
function loadActions(root = ROOT) {
  const actions = new Map();
  const base = join(root, ACTIONS);
  if (!existsSync(base)) {
    return actions;
  }
  for (const name of readdirSync(base).sort()) {
    // The runner reads action.yml whenever it exists and ignores action.yaml.
    const path = ['action.yml', 'action.yaml']
      .map((file) => join(base, name, file))
      .find((candidate) => existsSync(candidate));
    if (path !== undefined) {
      actions.set(name, parse(readFileSync(path, 'utf8')));
    }
  }
  return actions;
}

/**
 * The jobs of a workflow.
 *
 * @param {any} doc - The parsed workflow.
 * @returns {[string, any][]} Each job with its id.
 */
function jobsOf(doc) {
  return Object.entries(doc?.jobs ?? {});
}

/**
 * The `run:` bodies of a workflow, in order.
 *
 * @param {any} doc - The parsed workflow.
 * @returns {string[]} Every step's shell script.
 */
function runsOf(doc) {
  return jobsOf(doc).flatMap(([, job]) =>
    (job.steps ?? []).map((step) => step.run).filter((run) => typeof run === 'string'),
  );
}

/**
 * The steps of a workflow, in job and declaration order.
 *
 * @param {any} doc - The parsed workflow.
 * @returns {any[]} Every step.
 */
function stepsOf(doc) {
  return jobsOf(doc).flatMap(([, job]) => job.steps ?? []);
}

/**
 * The value a single capture group takes wherever a pattern matches.
 *
 * @param {string[]} texts - The texts to search.
 * @param {RegExp} pattern - A pattern with one capture group and the `g` flag.
 * @returns {string[]} Every captured value, in order.
 */
function captures(texts, pattern) {
  return texts.flatMap((text) => [...text.matchAll(pattern)].map((match) => match[1]));
}

/**
 * Reads a string constant from the app's source.
 *
 * @param {string} source - The source text.
 * @param {string} name - The exported constant.
 * @returns {string | undefined} Its value when it is declared exactly once.
 */
function constantOf(source, name) {
  const values = captures([source], new RegExp(`^export const ${name} = '([^']+)';$`, 'gmu'));
  return values.length === 1 ? values[0] : undefined;
}

/**
 * Reads a private string constant from a script.
 *
 * @param {string} source - The source text.
 * @param {string} name - The constant.
 * @returns {string | undefined} Its value when it is declared exactly once.
 */
function privateConstantOf(source, name) {
  const values = captures([source], new RegExp(`^const ${name} = '([^']+)';$`, 'gmu'));
  return values.length === 1 ? values[0] : undefined;
}

/**
 * Asserts rule 1: the asset names in the release workflows are the app's.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 * @param {Map<string, any>} actions - Every composite action.
 */
function checkNames(workflows, actions) {
  const rule = 'names';
  const source = readText(RELEASE_CHECK);
  const standard = source === undefined ? undefined : constantOf(source, 'STANDARD_APK_ASSET');
  const sms = source === undefined ? undefined : constantOf(source, 'SMS_APK_ASSET');
  check(rule, standard !== undefined, `${RELEASE_CHECK} should export STANDARD_APK_ASSET once`);
  check(rule, sms !== undefined, `${RELEASE_CHECK} should export SMS_APK_ASSET once`);
  if (standard === undefined || sms === undefined) {
    return;
  }
  // GitHub does not document release-asset ordering, so the SMS workflow
  // verifies the actual API response after upload. Keep name sorting safe too
  // as defense in depth for clients up to v0.2.12, which take the first APK.
  check(
    rule,
    standard < sms && standard.localeCompare(sms, 'en', { sensitivity: 'base' }) < 0,
    `${standard} should sort before ${sms}, preserving the standard-first fallback`,
  );

  const standardRuns = runsOf(workflows.get(STANDARD_WORKFLOW)?.doc);
  const smsRuns = runsOf(workflows.get(SMS_WORKFLOW)?.doc);
  const guardRuns = (actions.get(APK_ORDER_ACTION)?.runs?.steps ?? [])
    .map((step) => step.run)
    .filter((run) => typeof run === 'string');
  check(rule, workflows.has(STANDARD_WORKFLOW), `${WORKFLOWS}/${STANDARD_WORKFLOW} is missing`);
  check(rule, workflows.has(SMS_WORKFLOW), `${WORKFLOWS}/${SMS_WORKFLOW} is missing`);
  check(
    rule,
    actions.has(APK_ORDER_ACTION),
    `${ACTIONS}/${APK_ORDER_ACTION}/action.yml is missing`,
  );

  const expectOnly = (runs, pattern, want, what) => {
    const found = captures(runs, pattern);
    check(
      rule,
      found.length === 1 && found[0] === want,
      `${what} should be exactly ${want}, found ${JSON.stringify(found)}`,
    );
  };
  const upload = /gh release upload\s+\S+\s+(\S+)/gu;
  if (workflows.has(STANDARD_WORKFLOW)) {
    expectOnly(standardRuns, upload, standard, `${STANDARD_WORKFLOW} upload`);
  }
  if (workflows.has(SMS_WORKFLOW)) {
    expectOnly(smsRuns, upload, sms, `${SMS_WORKFLOW} upload`);
    const referencePatterns = captures(smsRuns, /--pattern\s+(\S+)/gu);
    check(
      rule,
      referencePatterns.length >= 1 && referencePatterns.every((value) => value === standard),
      `${SMS_WORKFLOW} reference download should be ${standard}, found ${JSON.stringify(referencePatterns)}`,
    );
  }
  if (actions.has(APK_ORDER_ACTION)) {
    expectOnly(
      guardRuns,
      /delete-asset\s+\S+\s+(\S+)/gu,
      sms,
      `${APK_ORDER_ACTION} withdrawn asset`,
    );
    expectOnly(guardRuns, /^\s*\*\/(\S+)\)/gmu, standard, `${APK_ORDER_ACTION} first-asset guard`);
  }
  const replacement = readText(STANDARD_REPLACEMENT);
  check(
    rule,
    replacement !== undefined && privateConstantOf(replacement, 'SMS_APK_ASSET') === sms,
    `${STANDARD_REPLACEMENT} should preserve exactly ${sms}`,
  );

  const known = new Set([standard, sms]);
  for (const name of [STANDARD_WORKFLOW, SMS_WORKFLOW, PR_CHECK]) {
    const found = new Set(
      runsOf(workflows.get(name)?.doc).flatMap((run) => run.match(APK_NAME) ?? []),
    );
    for (const asset of found) {
      check(
        rule,
        known.has(asset),
        `${name} names ${asset}, which is neither ${standard} nor ${sms}`,
      );
    }
  }
  for (const asset of new Set(guardRuns.flatMap((run) => run.match(APK_NAME) ?? []))) {
    check(
      rule,
      known.has(asset),
      `${APK_ORDER_ACTION} names ${asset}, which is neither ${standard} nor ${sms}`,
    );
  }
}

/**
 * Resolves the public app config with the SMS flag set or unset.
 *
 * @param {string | undefined} flag - The value of `OTP_SMS_AUTOREAD`, or
 *   `undefined` to leave it unset.
 * @returns {any} The public config.
 */
function publicConfig(flag) {
  const env = { ...process.env };
  // Deleted rather than left alone, so a developer's exported build values
  // cannot change what is checked.
  delete env.OTP_SMS_AUTOREAD;
  delete env.ANDROID_VERSION_CODE;
  if (flag !== undefined) {
    env.OTP_SMS_AUTOREAD = flag;
  }
  // Run through node directly: npx resolves to a .cmd on Windows, which cannot
  // be spawned without a shell.
  const cli = createRequire(import.meta.url).resolve('expo/bin/cli');
  return JSON.parse(
    execFileSync(process.execPath, [cli, 'config', '--type', 'public', '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    }),
  );
}

/**
 * Asserts rule: the EAS CLI has a fixed identity and the update lookup uses the
 * injected binary. `latest` and ranges let the registry choose executable code
 * in a job that holds `EXPO_TOKEN`; a bare `eas` also bypasses the pin.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 */
function checkEasCli(workflows, actions) {
  const rule = 'eas-pin';
  const installsEasCli = (text) => {
    // Splitting at a quoted `#` would hide an install the shell joins, and so
    // would a construct held open across lines, so this deny check also reads
    // the continuations removed as the shell removes them and, for a step that
    // holds a construct open or continues a line that may end in a comment, the
    // whole step as one line with every continuation removed.
    const joined = text.replace(/\\\r?\n/gu, '');
    const shell = joinContinuations(text, '');
    const spans = shell.ambiguous || spansLines(text);
    const oneLine = spans ? [joined.replace(/\r?\n/gu, ' ')] : [];
    return [text, shell.lines.join('\n'), ...oneLine].some((view) =>
      logicalShellLines(view).some((line) =>
        /\b(?:npx|bunx|pnpx|npm|pnpm|yarn|bun|volta)\b[^\n]*\beas-cli\b/u.test(line),
      ),
    );
  };
  const localActionText = (uses) => {
    if (typeof uses !== 'string' || !uses.startsWith('./.github/actions/')) return '';
    const name = uses.slice('./.github/actions/'.length);
    const actionSource =
      readText(`${ACTIONS}/${name}/action.yml`) ?? readText(`${ACTIONS}/${name}/action.yaml`);
    if (actionSource === undefined) return '';
    try {
      return (parse(actionSource)?.runs?.steps ?? [])
        .map((step) => `${String(step.uses ?? '')}\n${String(step.run ?? '')}`)
        .join('\n');
    } catch {
      return '';
    }
  };
  for (const name of actions?.keys() ?? []) {
    const actionSource =
      readText(`${ACTIONS}/${name}/action.yml`) ?? readText(`${ACTIONS}/${name}/action.yaml`);
    if (actionSource === undefined) {
      continue;
    }
    let steps = [];
    try {
      steps = parse(actionSource)?.runs?.steps ?? [];
    } catch {
      steps = [];
    }
    check(
      rule,
      !steps.some(
        (step) =>
          typeof step.uses === 'string' &&
          step.uses.toLowerCase().startsWith('expo/expo-github-action'),
      ),
      `${name} must not use the EAS action inside a composite`,
    );
  }
  const source = readText(FIND_MATCHING_UPDATE);
  check(
    rule,
    source !== undefined &&
      source.includes('process.env.EAS_BIN') &&
      source.includes('EAS_BIN is not set') &&
      source.includes('isAbsolute') &&
      source.includes('absolute path'),
    `${FIND_MATCHING_UPDATE} should require EAS_BIN and resolve the binary from it`,
  );
  check(
    rule,
    source === undefined || !source.includes("execFileSync('eas'"),
    `${FIND_MATCHING_UPDATE} should not hard-code the eas binary`,
  );

  for (const [name, entry] of workflows) {
    for (const step of stepsOf(entry.doc)) {
      const text = `${String(step.run ?? '')}\n${localActionText(step.uses)}`;
      check(
        rule,
        !installsEasCli(text),
        `${name} must not install eas-cli outside expo/expo-github-action`,
      );
      if (
        typeof step.uses === 'string' &&
        step.uses.toLowerCase().startsWith('expo/expo-github-action')
      ) {
        const with_ = step.with ?? {};
        check(
          rule,
          with_['eas-version'] === EAS_PIN,
          `${name} eas-version should be ${EAS_PIN}, found ${JSON.stringify(with_['eas-version'])}`,
        );
        check(
          rule,
          with_['eas-cache'] === false,
          `${name} eas-cache should be false, found ${JSON.stringify(with_['eas-cache'])}`,
        );
        check(
          rule,
          with_.packager === 'npm',
          `${name} packager should be npm, found ${JSON.stringify(with_.packager)}`,
        );
      }
      if (typeof step.run === 'string' && step.run.includes('scripts/find-matching-update.mjs')) {
        check(
          rule,
          typeof step.env?.EAS_BIN === 'string' && step.env.EAS_BIN.length > 0,
          `${name} should set EAS_BIN for find-matching-update.mjs`,
        );
      }
    }
  }
}

/**
 * Asserts rule: the EAS environment is sanitized before the signer loads it.
 * The raw file carries NODE_OPTIONS/JAVA_TOOL_OPTIONS and unknown keys, so the
 * build must use the sanitized file and a workflow must run the sanitizer.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 */
function checkEnvSanitizer(workflows) {
  const rule = 'env-sanitizer';
  const cases = [
    ['public variable', 'EXPO_PUBLIC_API_URL=https://example.test\n', true],
    ['node options', 'NODE_OPTIONS=--require ./evil.js\n', false],
    ['java tool options', 'JAVA_TOOL_OPTIONS=-agentlib:jdwp\n', false],
    ['gradle options', 'GRADLE_OPTS=-I ./evil.gradle\n', false],
    ['path', 'PATH=/tmp/evil\n', false],
    ['android home', 'ANDROID_HOME=/tmp/evil\n', false],
    ['expo token', 'EXPO_TOKEN=secret\n', false],
    ['unknown key', 'DATABASE_URL=postgres://example\n', false],
  ];
  for (const [name, text, expected] of cases) {
    const result = sanitizeEnv(text);
    check(
      rule,
      result.ok === expected,
      `eas-env ${name} expected ok=${expected}, got ${result.ok}`,
    );
  }

  let sanitizerStep = false;
  for (const [name, entry] of workflows) {
    for (const step of stepsOf(entry.doc)) {
      if (typeof step.run !== 'string') {
        continue;
      }
      if (step.run.includes('scripts/eas-env.mjs')) {
        sanitizerStep = true;
      }
      if (step.run.includes('scripts/build-sms-apk.mjs')) {
        const match = /--env-file=["']?([^"'\s]+)/u.exec(step.run);
        check(
          rule,
          match === null || !match[1].endsWith('eas-production.env'),
          `${name} must load a sanitized EAS env file, not the raw eas-production.env`,
        );
      }
    }
  }
  check(rule, sanitizerStep, 'a workflow should run scripts/eas-env.mjs before build-sms-apk.mjs');
}

/**
 * Asserts rule: the standard APK's package, version and signer match the EAS
 * metadata and a trusted anchor before the SMS asset is withdrawn.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 */
function checkApkIdentity(workflows) {
  const rule = 'apk-identity';
  const metadata = [{ appBuildVersion: '42', appVersion: '1.2.3' }];
  const badging =
    "package: name='com.sergienko4.israelibankimporter' versionCode='42' versionName='1.2.3'";
  const signer = `Signer #1 certificate SHA-256 digest: ${'a'.repeat(64)}`;
  const cases = [
    ['valid identity', badging, signer, 'a'.repeat(64), 0],
    [
      'wrong package',
      badging.replace('com.sergienko4.israelibankimporter', 'com.example'),
      signer,
      'a'.repeat(64),
      1,
    ],
    [
      'wrong version code',
      badging.replace("versionCode='42'", "versionCode='43'"),
      signer,
      'a'.repeat(64),
      1,
    ],
    ['wrong signer', badging, signer, 'b'.repeat(64), 1],
    ['missing anchor', badging, signer, null, 1],
  ];
  for (const [name, badgingText, signerText, anchor, expectedFailures] of cases) {
    const failures = verifyIdentity({
      badging: badgingText,
      signers: signerText,
      metadata,
      expectedSignerSha256: anchor,
    });
    check(
      rule,
      failures.length === expectedFailures,
      `${name} expected ${expectedFailures} failure(s), got ${failures.length}`,
    );
  }

  const standardJobs = new Map(jobsOf(workflows.get(STANDARD_WORKFLOW)?.doc));
  const standardPublish = standardJobs.get('publish-apk');
  const steps = Array.isArray(standardPublish?.steps) ? standardPublish.steps : [];
  const allStandardSteps = stepsOf(workflows.get(STANDARD_WORKFLOW)?.doc);
  const verifyIndex = steps.findIndex(
    (step) => typeof step.run === 'string' && step.run.includes('scripts/verify-standard-apk.mjs'),
  );
  const prepareIndex = steps.findIndex(
    (step) =>
      typeof step.run === 'string' && step.run.includes('standard-apk-replacement.mjs --prepare'),
  );
  check(
    rule,
    verifyIndex >= 0 && prepareIndex >= 0 && verifyIndex < prepareIndex,
    `${STANDARD_WORKFLOW} should verify the APK identity before withdrawing the SMS APK`,
  );
  const verifyStep = steps[verifyIndex];
  check(
    rule,
    typeof verifyStep?.run === 'string' &&
      verifyStep.run.includes('--expected-version-name') &&
      (verifyStep.run.includes('--anchor') || verifyStep.run.includes('--expected-signer-sha256')),
    `${STANDARD_WORKFLOW} verifier should pass the tag version and an anchor or digest`,
  );
  check(
    rule,
    verifyStep?.['continue-on-error'] === undefined && verifyStep?.if === undefined,
    `${STANDARD_WORKFLOW} verifier must not be skipped or allowed to fail`,
  );
  const standardVerifyLines = logicalShellLines(verifyStep?.run ?? '');
  const expectedStandardVerify = [
    'APK="$RUNNER_TEMP/release-apk/israeli-bank-importer.apk"',
    'METADATA="$RUNNER_TEMP/release-apk/eas-build.json"',
    'APP_VERSION="${RELEASE_TAG#israeli-bank-importer-app-v}"',
    'if [ -f security/apk-signer.sha256 ]; then',
    'node scripts/verify-standard-apk.mjs --apk "$APK" --metadata "$METADATA" --expected-version-name "$APP_VERSION" --expected-signer-sha256 "$(cat security/apk-signer.sha256)"',
    'else',
    'node scripts/verify-standard-apk.mjs --apk "$APK" --metadata "$METADATA" --expected-version-name "$APP_VERSION" --anchor "$RUNNER_TEMP/anchor/israeli-bank-importer.apk"',
    'fi',
  ];
  check(
    rule,
    JSON.stringify(standardVerifyLines) === JSON.stringify(expectedStandardVerify),
    `${STANDARD_WORKFLOW} verifier should run the pinned command with the previous release anchor`,
  );
  const stageStep = allStandardSteps.find((step) => step.name === 'Stage the APK and EAS metadata');
  check(
    rule,
    typeof stageStep?.run === 'string' && stageStep.run.includes('eas-build.json'),
    `${STANDARD_WORKFLOW} should stage the EAS metadata for the verifier`,
  );
  check(
    rule,
    typeof verifyStep?.run === 'string' && verifyStep.run.includes('--metadata'),
    `${STANDARD_WORKFLOW} verifier should pass the EAS metadata`,
  );
  const anchorStep = steps.find((step) => step.name === 'Download the previous release anchor');
  check(
    rule,
    typeof anchorStep?.run === 'string' &&
      (anchorStep.run.includes('gh release list') ||
        anchorStep.run.includes('security/apk-signer.sha256')),
    `${STANDARD_WORKFLOW} should resolve a previous-release or committed signer anchor`,
  );
  const expectedAnchor = [
    'mkdir -p "$RUNNER_TEMP/anchor"',
    'if [ -f security/apk-signer.sha256 ]; then',
    'exit 0',
    'fi',
    'FOUND=false',
    'while IFS= read -r PREVIOUS_TAG; do',
    'if [ -z "$PREVIOUS_TAG" ] || [ "$PREVIOUS_TAG" = "$RELEASE_TAG" ]; then',
    'continue',
    'fi',
    `if gh release view "$PREVIOUS_TAG" --repo "$GITHUB_REPOSITORY" --json assets --jq '.assets[] | select(.name=="israeli-bank-importer.apk" and .state=="uploaded") | .name' | grep -q .; then`,
    'gh release download "$PREVIOUS_TAG" --repo "$GITHUB_REPOSITORY" --pattern israeli-bank-importer.apk --dir "$RUNNER_TEMP/anchor"',
    'FOUND=true',
    'break',
    'fi',
    `done <<< "$(gh release list --repo "$GITHUB_REPOSITORY" --limit 100 --exclude-drafts --exclude-pre-releases --json tagName --jq '.[].tagName')"`,
    'if [ "$FOUND" != "true" ]; then',
    'echo "::error::No previous release APK and no security/apk-signer.sha256; add the committed signer digest (owner Q9)."',
    'exit 1',
    'fi',
  ];
  check(
    rule,
    typeof anchorStep?.run === 'string' &&
      JSON.stringify(logicalShellLines(anchorStep.run)) === JSON.stringify(expectedAnchor),
    `${STANDARD_WORKFLOW} anchor lookup should pin the command, skip a release without a completed APK, and exclude the current tag`,
  );
  const smsJobs = new Map(jobsOf(workflows.get(SMS_WORKFLOW)?.doc));
  const publishSteps = Array.isArray(smsJobs.get('publish')?.steps)
    ? smsJobs.get('publish').steps
    : [];
  const smsVerifyIndex = publishSteps.findIndex(
    (step) => typeof step.run === 'string' && step.run.includes('scripts/verify-standard-apk.mjs'),
  );
  const smsUploadIndex = publishSteps.findIndex(
    (step) => typeof step.run === 'string' && step.run.includes('gh release upload'),
  );
  check(
    rule,
    smsVerifyIndex >= 0 && smsUploadIndex >= 0 && smsVerifyIndex < smsUploadIndex,
    `${SMS_WORKFLOW} publish should verify the SMS APK identity before upload`,
  );
  const smsVerify = publishSteps[smsVerifyIndex];
  check(
    rule,
    typeof smsVerify?.run === 'string' &&
      smsVerify.run.includes('--expected-version-name') &&
      (smsVerify.run.includes('--anchor') || smsVerify.run.includes('--expected-signer-sha256')),
    `${SMS_WORKFLOW} verifier should pass the tag version and an anchor or digest`,
  );
  check(
    rule,
    smsVerify?.['continue-on-error'] === undefined && smsVerify?.if === undefined,
    `${SMS_WORKFLOW} verifier must not be skipped or allowed to fail`,
  );
  const smsVerifyLines = logicalShellLines(smsVerify?.run ?? '');
  const expectedSmsVerify = [
    'APP_VERSION="${RELEASE_TAG#israeli-bank-importer-app-v}"',
    'node scripts/verify-standard-apk.mjs --apk "$RUNNER_TEMP/sms-apk/israeli-bank-importer.sms.apk" --anchor "$RUNNER_TEMP/anchor/israeli-bank-importer.apk" --expected-version-name "$APP_VERSION"',
  ];
  check(
    rule,
    JSON.stringify(smsVerifyLines) === JSON.stringify(expectedSmsVerify),
    `${SMS_WORKFLOW} verifier should run the pinned command with the standard APK anchor`,
  );
  const digestIndex = publishSteps.findIndex(
    (step) =>
      step.env?.EXPECTED === '${{ needs.build-apk-sms.outputs.sha256 }}' &&
      typeof step.run === 'string' &&
      step.run.includes('sha256sum'),
  );
  check(
    rule,
    digestIndex >= 0 && digestIndex < smsUploadIndex,
    `${SMS_WORKFLOW} publish should check the downloaded SMS APK digest before upload`,
  );
  const expectedDigest = [
    'set -euo pipefail',
    'actual="$(sha256sum "$RUNNER_TEMP/sms-apk/israeli-bank-importer.sms.apk" | cut -d\' \' -f1)"',
    'if [ -z "$EXPECTED" ] || [ "$actual" != "$EXPECTED" ]; then',
    'echo "::error::The downloaded SMS APK does not match the digest built by build-apk-sms"',
    'exit 1',
    'fi',
  ];
  check(
    rule,
    publishSteps[digestIndex]?.['continue-on-error'] === undefined &&
      publishSteps[digestIndex]?.if === undefined,
    `${SMS_WORKFLOW} digest comparison must not be skipped or allowed to fail`,
  );
  check(
    rule,
    typeof publishSteps[digestIndex]?.run === 'string' &&
      JSON.stringify(logicalShellLines(publishSteps[digestIndex].run)) ===
        JSON.stringify(expectedDigest),
    `${SMS_WORKFLOW} should pin the digest comparison and fail on a mismatch`,
  );
  const smsUploads = publishSteps.filter(
    (step) =>
      typeof step.run === 'string' &&
      step.run.includes('gh release upload') &&
      step.run.includes('israeli-bank-importer.sms.apk'),
  );
  check(rule, smsUploads.length === 1, `${SMS_WORKFLOW} should have one SMS upload step`);
  const smsUpload = smsUploads[0];
  check(
    rule,
    smsUpload?.if === undefined && smsUpload?.['continue-on-error'] === undefined,
    `${SMS_WORKFLOW} upload must not be conditional or allowed to fail`,
  );
  const expectedSmsUpload = [
    'cd "$RUNNER_TEMP/sms-apk"',
    'gh release upload "$RELEASE_TAG" israeli-bank-importer.sms.apk --repo "$GITHUB_REPOSITORY" --clobber',
  ];
  check(
    rule,
    typeof smsUpload?.run === 'string' &&
      JSON.stringify(logicalShellLines(smsUpload.run)) === JSON.stringify(expectedSmsUpload),
    `${SMS_WORKFLOW} should upload the digest-checked SMS APK from its checked directory`,
  );
  for (const [jobId, expected] of [
    ['build-apk-sms', "needs.prepare.outputs.run == 'true'"],
    ['verify-update', "needs.build-apk-sms.outputs.run == 'true'"],
    ['publish', "needs.build-apk-sms.outputs.run == 'true'"],
  ]) {
    const job = smsJobs.get(jobId);
    check(
      rule,
      job !== undefined && job.if === expected && job?.['continue-on-error'] === undefined,
      `${SMS_WORKFLOW} ${jobId} job should keep its pinned if and not be allowed to fail`,
    );
  }
  const standardPublishSteps = steps;
  const withdraws = standardPublishSteps.filter(
    (step) =>
      typeof step.run === 'string' && step.run.includes('standard-apk-replacement.mjs --prepare'),
  );
  const attaches = standardPublishSteps.filter(
    (step) =>
      typeof step.run === 'string' &&
      step.run.includes('gh release upload') &&
      step.run.includes('israeli-bank-importer.apk'),
  );
  check(
    rule,
    withdraws.length === 1 && attaches.length === 1,
    `${STANDARD_WORKFLOW} should have one withdraw and one upload step`,
  );
  const withdraw = withdraws[0];
  const attach = attaches[0];
  check(
    rule,
    withdraw?.if === undefined &&
      withdraw?.['continue-on-error'] === undefined &&
      attach?.if === undefined &&
      attach?.['continue-on-error'] === undefined,
    `${STANDARD_WORKFLOW} withdraw and upload must not be conditional or allowed to fail`,
  );
  const expectedStandardUpload = [
    'cd "$RUNNER_TEMP/release-apk"',
    'gh release upload "$RELEASE_TAG" israeli-bank-importer.apk --repo "$GITHUB_REPOSITORY" --clobber',
  ];
  check(
    rule,
    typeof attach?.run === 'string' &&
      JSON.stringify(logicalShellLines(attach.run)) === JSON.stringify(expectedStandardUpload),
    `${STANDARD_WORKFLOW} should upload the verified APK from its verified directory`,
  );
  check(
    rule,
    standardPublish?.if === "needs.build-apk.outputs.run == 'true'" &&
      standardPublish?.['continue-on-error'] === undefined,
    `${STANDARD_WORKFLOW} publish job should run only for a built APK and not be allowed to fail`,
  );
  const standardBuild = standardJobs.get('build-apk');
  check(
    rule,
    standardBuild !== undefined &&
      standardBuild.if === undefined &&
      standardBuild?.['continue-on-error'] === undefined,
    `${STANDARD_WORKFLOW} build job should not be conditional or allowed to fail`,
  );
}

/**
 * Asserts rule: the update URL is validated against the committed project id
 * and applied by a reviewed helper, not trusted from the CLI's app.json.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 */
function checkUpdatesUrl(workflows) {
  const rule = 'updates-url';
  const projectId = '8b836925-a070-474f-a29f-226041d8b1e8';
  const config = { expo: { extra: { eas: { projectId } } } };
  const cases = [
    ['valid', config, `https://u.expo.dev/${projectId}`, true],
    ['wrong project', config, 'https://u.expo.dev/00000000-0000-0000-0000-000000000000', false],
    ['http', config, `http://u.expo.dev/${projectId}`, false],
    ['missing id', { expo: {} }, `https://u.expo.dev/${projectId}`, false],
  ];
  for (const [name, value, url, expected] of cases) {
    let ok = true;
    try {
      applyUpdatesUrl(value, url);
    } catch {
      ok = false;
    }
    check(rule, ok === expected, `${name} expected ok=${expected}, got ${ok}`);
  }

  const steps = stepsOf(workflows.get(SMS_WORKFLOW)?.doc);
  check(
    rule,
    steps.some(
      (step) => typeof step.run === 'string' && step.run.includes('scripts/apply-updates-url.mjs'),
    ),
    `${SMS_WORKFLOW} should apply the update URL with scripts/apply-updates-url.mjs`,
  );

  // The runtime fingerprint hashes eas.json byte for byte, and the
  // production-sms update is published from a workspace `eas update:configure`
  // edited. The signing build cannot run the CLI, so it applies the same edit,
  // and the prepare job proves the CLI made no other.
  const smsJobs = new Map(jobsOf(workflows.get(SMS_WORKFLOW)?.doc));
  const stepsOfJob = (job) => (Array.isArray(job?.steps) ? job.steps : []);
  const buildSteps = stepsOfJob(smsJobs.get('build-apk-sms'));
  const applyIndex = buildSteps.findIndex(
    (step) => typeof step.run === 'string' && step.run.includes('scripts/apply-updates-url.mjs'),
  );
  const smsBuildIndex = buildSteps.findIndex(
    (step) => step.name === 'Build the SMS APK (Gradle on this runner)',
  );
  const applyStep = buildSteps[applyIndex];
  check(
    rule,
    applyStep !== undefined &&
      applyStep.if === undefined &&
      applyStep['continue-on-error'] === undefined &&
      JSON.stringify(logicalShellLines(applyStep.run)) ===
        JSON.stringify([
          'node scripts/apply-updates-url.mjs --app-json app.json --url "$(cat "$RUNNER_TEMP/sms-eas-env/updates-url.txt")" --eas-json eas.json',
        ]),
    `${SMS_WORKFLOW} build-apk-sms should give eas.json the channels eas update:configure writes`,
  );
  check(
    rule,
    applyIndex >= 0 && applyIndex < smsBuildIndex,
    `${SMS_WORKFLOW} build-apk-sms should apply the update config before the SMS build`,
  );
  const prepareSteps = stepsOfJob(smsJobs.get('prepare'));
  const configureIndex = prepareSteps.findIndex(
    (step) => typeof step.run === 'string' && step.run.includes('eas update:configure'),
  );
  const parityIndex = prepareSteps.findIndex(
    (step) => step.name === 'Check the signing build gets the same eas.json',
  );
  const parityStep = prepareSteps[parityIndex];
  check(
    rule,
    configureIndex >= 0 &&
      parityIndex > configureIndex &&
      parityStep.if === "steps.guard.outputs.run == 'true'" &&
      parityStep['continue-on-error'] === undefined &&
      typeof parityStep.run === 'string' &&
      JSON.stringify(logicalShellLines(parityStep.run)) ===
        JSON.stringify([
          'git show HEAD:eas.json > "$RUNNER_TEMP/eas.expected.json"',
          'node scripts/apply-updates-url.mjs --eas-json "$RUNNER_TEMP/eas.expected.json"',
          'if ! cmp -s eas.json "$RUNNER_TEMP/eas.expected.json"; then',
          'echo "::error::eas update:configure changed eas.json in a way the signing build does not, so the SMS APK runtime would not match the production-sms update."',
          'diff -u "$RUNNER_TEMP/eas.expected.json" eas.json || true',
          'exit 1',
          'fi',
        ]),
    `${SMS_WORKFLOW} prepare should prove eas update:configure wrote the eas.json the signing build applies`,
  );
}

const EAS_ENTRY = String.raw`(?:"?\$\{?EAS_BIN\}?"?|eas(?:-cli)?)`;
const SHELL_WORD = /(?:[^\s"'\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+/gu;
const UNSAFE_SHELL = /[;&|`#]|[$<>]\(/u;
const EAS_NAME = String.raw`(?:eas(?:-cli)?|"\$(?:EAS_BIN|\{EAS_BIN\})")`;
// An EAS command name, wherever it sits on a line once quotes are gone.
const EAS_WORD = new RegExp(String.raw`(?<![\w.-])${EAS_ENTRY}(?![\w.-])`, 'u');
const WORD_END = '(?=[\\s;|&()<>`]|$)';
// A value the shell passes on as one word: single-quoted, double-quoted, or a
// literal with nothing to expand, split or glob.
const ONE_WORD = /^(?:'[^']*'|"[^"\\`]*"|[\w./:%+,=@-]+)$/u;
// An expansion that yields several words, or a name chosen at run time, even
// inside double quotes. A nested `${...[@]}` still matches at its own `${`,
// and stopping at `$` keeps the scan linear.
const MANY_WORDS = /\$(?:@|\{[^}$]*[@!])/u;
const PREVIEW_FLAGS = new Map([
  ['--branch', true],
  ['--message', true],
  ['--platform', true],
  ['--environment', true],
  ['--non-interactive', false],
]);

/**
 * The commands a step's shell body runs, one per logical line. A
 * backslash-newline is removed the way the shell removes it, and comment
 * lines are kept: a comment that names a command fails closed rather than
 * being trusted or skipped. A continued line that may end in a comment cannot
 * be read, because a quoted `#` would join what a comment splits.
 *
 * @param {string} run - A workflow step's shell body.
 * @returns {string[] | null} Its logical command lines, or `null` when a line
 *   may end in a comment the shell could continue.
 */
function codeLines(run) {
  const { lines, ambiguous } = joinContinuations(run, '');
  return ambiguous ? null : tidyLines(lines);
}

/**
 * Splits a command line into its raw shell words, quotes kept.
 *
 * @param {string} line - One logical command line.
 * @returns {string[] | null} Its words, or `null` when a quote is left open.
 */
function shellWords(line) {
  return line.replace(SHELL_WORD, '').trim() === '' ? (line.match(SHELL_WORD) ?? []) : null;
}

/**
 * Whether the shell passes a flag value on as exactly one word that cannot be
 * read as a flag. An unquoted expansion is split and globbed into words of its
 * own, any of which could be a flag, so it fails closed.
 *
 * @param {string} value - The raw shell word, quotes kept.
 * @returns {boolean} Whether it is one plain value.
 */
function singleValue(value) {
  return (
    ONE_WORD.test(value) && !MANY_WORDS.test(value) && !value.replace(/^["']/u, '').startsWith('-')
  );
}

/**
 * Whether a publish line can reach only `preview/<branch>`. It must be one
 * plain `eas update` call through a quoted or literal command name, whose
 * every argument is a known flag with a value the shell keeps as one word,
 * and exactly one `--branch "preview/$BRANCH"`; anything else fails closed.
 *
 * @param {string} line - One logical command line.
 * @returns {boolean} Whether it publishes only under the preview namespace.
 */
function previewPublishOnly(line) {
  const words = shellWords(line);
  if (words === null || UNSAFE_SHELL.test(line) || words[1] !== 'update') {
    return false;
  }
  const flags = new Map();
  for (let index = 2; index < words.length; index += 1) {
    const flag = words[index];
    if (!PREVIEW_FLAGS.has(flag) || flags.has(flag)) {
      return false;
    }
    const value = PREVIEW_FLAGS.get(flag) ? (words[index + 1] ?? '') : '';
    if (PREVIEW_FLAGS.get(flag) && !singleValue(value)) {
      return false;
    }
    index += PREVIEW_FLAGS.get(flag) ? 1 : 0;
    flags.set(flag, value);
  }
  return (
    new RegExp(`^${EAS_NAME}$`, 'u').test(words[0]) && flags.get('--branch') === '"preview/$BRANCH"'
  );
}

/**
 * Whether a command line runs an EAS subcommand. Redirections, assignments and
 * substitutions can sit anywhere between the command name and its subcommand,
 * so any subcommand word after an EAS command name counts, and quotes and
 * backslashes, which only rejoin words, are dropped first.
 *
 * @param {string} line - One logical command line.
 * @param {string} subcommand - The EAS subcommand, as a regular expression.
 * @returns {boolean} Whether the line may run that subcommand.
 */
function runsEas(line, subcommand) {
  const text = line.replace(/["'\\]/gu, '');
  const at = text.search(EAS_WORD);
  return (
    at >= 0 && new RegExp(String.raw`(?<![\w.-])${subcommand}${WORD_END}`, 'u').test(text.slice(at))
  );
}

/**
 * The run steps a workflow step executes, read through the local composite
 * actions it calls, so a command an action runs is judged in the calling job.
 * A local action this check cannot read as a composite, a reference that names
 * no repository, such as a container image, or an Expo sub-action, which runs
 * EAS commands of its own, comes back as its reference so the caller fails
 * closed.
 *
 * @param {any} step - A workflow or composite step.
 * @param {Map<string, any>} actions - Every local action, by directory.
 * @param {Set<string>} seen - Local actions already expanded.
 * @returns {(any | string)[]} Each run step, or a reference it cannot read.
 */
function namespaceSteps(step, actions, seen = new Set()) {
  const uses = typeof step?.uses === 'string' ? step.uses.trim() : '';
  if (uses === '') {
    return typeof step?.run === 'string' ? [step] : [];
  }
  if (!/^\.[/\\]/u.test(uses)) {
    // The ref follows the `@`; the runner rejects a reference with a second one.
    const at = uses.lastIndexOf('@');
    const target = (at > 0 ? uses.slice(0, at) : uses).toLowerCase();
    const path = target.split(/[/\\]/u).filter((part) => part !== '' && part !== '.');
    const expo = path.length > 2 && `${path.slice(0, 2).join('/')}@` === EXPO_ACTION;
    return expo || !/^[\w.-]+[/\\][\w.-]/u.test(target) ? [uses] : [];
  }
  const path = uses.split(/[/\\]/u).filter((part) => part !== '' && part !== '.');
  const name = path.length === 3 && path[0] === '.github' && path[1] === 'actions' ? path[2] : '';
  const action = actions.get(name);
  if (action?.runs?.using !== 'composite') {
    return [uses];
  }
  if (seen.has(name)) {
    return [];
  }
  seen.add(name);
  const steps = Array.isArray(action.runs.steps) ? action.runs.steps : [];
  return steps.flatMap((inner) => namespaceSteps(inner, actions, seen));
}

/**
 * Whether a shell body names an EAS command anywhere, quotes and backslashes
 * dropped. Each line is read from its own start and joined to the lines it
 * continues onto, since a line the shell does not continue, such as a
 * here-document delimiter, may end in a backslash too.
 *
 * @param {string} run - A workflow step's shell body.
 * @returns {boolean} Whether an EAS command name appears in it.
 */
function mentionsEas(run) {
  const lines = run.split(/\r?\n/u);
  let next = '';
  for (let at = lines.length - 1; at >= 0; at -= 1) {
    const line = lines[at];
    let slashes = 0;
    while (line[line.length - 1 - slashes] === '\\') {
      slashes += 1;
    }
    const bare = line.replace(/["'\\]/gu, '');
    const read = slashes % 2 === 1 ? `${bare}${next}` : bare;
    if (EAS_WORD.test(read)) {
      return true;
    }
    // A name that starts on the line above reaches no further into this one.
    next = read.slice(0, 16);
  }
  return false;
}

/**
 * A run step's command lines for the namespace check. It fails closed where it
 * cannot tell how the shell splits them: a continued line that may end in a
 * comment, or a step naming EAS that holds a quote, substitution or
 * here-document open across lines, whose subcommand another line could hold.
 *
 * @param {string} rule - The rule the failures belong to.
 * @param {string} where - The workflow and job the step runs in.
 * @param {string} run - The step's shell body.
 * @returns {string[]} Its logical command lines, or none it cannot read.
 */
function namespaceCode(rule, where, run) {
  const code = codeLines(run);
  check(
    rule,
    code !== null,
    `${where} continues a line that may end in a comment, which the release namespace check cannot read`,
  );
  check(
    rule,
    !(mentionsEas(run) && spansLines(run)),
    `${where} holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read`,
  );
  return code ?? [];
}

/**
 * Asserts the release-namespace boundary. Previews publish only under
 * `preview/<branch>` and cleanup deletes only there, so a git branch named
 * after a release channel can neither publish to nor delete that channel's
 * update branch. Every other publish runs inside {@link PUBLISH_ENVIRONMENT}.
 * Each command line is judged on its own, so a comment satisfies nothing and
 * a second command cannot hide behind the first; a subcommand anywhere after an
 * EAS command name counts, whatever quotes, redirections or assignments sit
 * between them. A local composite action's commands are judged in the job that
 * calls it, and an action this check cannot read, or an Expo sub-action, fails
 * closed, as does a line break it cannot place: a continued line that may end
 * in a comment, or a quote, substitution or here-document a step naming EAS
 * holds open across lines. This guards reviewed workflows against drift; it is
 * not a shell sandbox, and a command assembled from variables, expansions or
 * `eval` is not recognized.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 * @param {Map<string, any>} actions - Every local action, by directory.
 */
function checkReleaseNamespace(workflows, actions) {
  const rule = 'release namespace';
  const deleteLine = new RegExp(
    String.raw`^${EAS_NAME} branch:delete "\$BRANCH"(?: --[\w-]+)*$`,
    'u',
  );
  const lines = [];
  for (const [name, entry] of workflows) {
    for (const [jobId, job] of jobsOf(entry.doc)) {
      const steps = Array.isArray(job?.steps) ? job.steps : [];
      for (const step of steps.flatMap((top) => namespaceSteps(top, actions))) {
        if (typeof step === 'string') {
          check(
            rule,
            false,
            `${name} job ${jobId} runs ${step}, whose commands the release namespace check cannot read`,
          );
        } else {
          const code = namespaceCode(rule, `${name} job ${jobId}`, step.run);
          lines.push(...code.map((line) => ({ name, jobId, job, step, code, line })));
        }
      }
    }
  }
  const gated = (job) =>
    (typeof job.environment === 'string' ? job.environment : job.environment?.name) ===
    PUBLISH_ENVIRONMENT;

  const publishes = lines.filter(({ line }) => runsEas(line, 'update'));
  for (const { name, jobId, job, line } of publishes) {
    check(
      rule,
      previewPublishOnly(line) || gated(job),
      `${name} job ${jobId} publishes an update outside preview/<branch> and ${PUBLISH_ENVIRONMENT}`,
    );
  }
  const previews = publishes.filter(({ name }) => name === PREVIEW_WORKFLOW);
  check(
    rule,
    previews.length > 0 &&
      previews.every(
        ({ step, line }) =>
          previewPublishOnly(line) && step.env?.BRANCH === '${{ github.ref_name }}',
      ),
    `every ${PREVIEW_WORKFLOW} publish should target only preview/<branch>`,
  );
  const releases = publishes.filter(({ name }) => name === OTA_WORKFLOW);
  // Presence needs a line that runs `eas update`, so a comment that only
  // names it cannot stand in for the publish.
  const runsUpdate = new RegExp(String.raw`^${EAS_ENTRY}\s+update${WORD_END}`, 'u');
  check(
    rule,
    releases.some(({ line }) => runsUpdate.test(line.replace(/["'\\]/gu, '').trim())) &&
      releases.every(({ job }) => gated(job)),
    `every ${OTA_WORKFLOW} publish should run inside ${PUBLISH_ENVIRONMENT}`,
  );

  const deletes = lines.filter(({ line }) => runsEas(line, 'branch:delete'));
  for (const { name, jobId, step, code, line } of deletes) {
    check(
      rule,
      code.length === 1 &&
        deleteLine.test(line) &&
        step.env?.BRANCH === 'preview/${{ github.event.ref }}',
      `${name} job ${jobId} deletes an update branch outside preview/<branch>`,
    );
  }
  check(
    rule,
    deletes.some(({ name }) => name === CLEANUP_WORKFLOW),
    `${CLEANUP_WORKFLOW} should delete the preview update branch`,
  );
}

/**
 * Asserts rule 2: each update reaches the channel its APK listens on.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 */
function checkChannel(workflows) {
  const rule = 'channel';
  const smsChannel = publicConfig('1').updates?.requestHeaders?.[CHANNEL_HEADER];
  const defaultChannel = publicConfig(undefined).updates?.requestHeaders?.[CHANNEL_HEADER];
  check(
    rule,
    typeof smsChannel === 'string',
    `the OTP_SMS_AUTOREAD=1 config should set ${CHANNEL_HEADER}`,
  );
  check(
    rule,
    defaultChannel === undefined,
    `the default config should not set ${CHANNEL_HEADER}, which EAS Build sets for the standard APK`,
  );
  const easJson = readText('eas.json');
  const standardChannel =
    easJson === undefined ? undefined : JSON.parse(easJson).build?.[STANDARD_PROFILE]?.channel;
  check(
    rule,
    typeof standardChannel === 'string',
    `eas.json build.${STANDARD_PROFILE}.channel should be set`,
  );

  const ota = workflows.get(OTA_WORKFLOW)?.doc;
  const legs = jobsOf(ota).flatMap(([, job]) => job.strategy?.matrix?.include ?? []);
  const smsLegs = legs.filter((leg) => leg.autoread === '1');
  const standardLegs = legs.filter((leg) => leg.autoread !== '1');
  check(
    rule,
    smsLegs.length === 1 && smsLegs[0].channel === smsChannel && smsLegs[0].platform === 'android',
    `${OTA_WORKFLOW} should have one Android leg with autoread '1' on ${smsChannel}, found ${JSON.stringify(smsLegs)}`,
  );
  check(
    rule,
    standardLegs.length === 1 &&
      standardLegs[0].channel === standardChannel &&
      standardLegs[0].platform === 'all' &&
      standardLegs[0].autoread === '',
    `${OTA_WORKFLOW} should have one all-platform leg with an empty autoread on ${standardChannel}, found ${JSON.stringify(standardLegs)}`,
  );
  // The matrix only matters if the publish command reads it.
  const publish = jobsOf(ota)
    .flatMap(([, job]) => job.steps ?? [])
    .filter((step) => typeof step.run === 'string' && /\beas update\s/u.test(step.run));
  check(
    rule,
    publish.length === 1 &&
      publish[0].env?.CHANNEL === '${{ matrix.channel }}' &&
      publish[0].env?.OTP_SMS_AUTOREAD === '${{ matrix.autoread }}' &&
      publish[0].run.includes('--channel "$CHANNEL"'),
    `${OTA_WORKFLOW} should publish once, with --channel "$CHANNEL" and CHANNEL and OTP_SMS_AUTOREAD from the matrix`,
  );
  // The lookup must follow the channel embedded in the APK. EAS supports
  // remapping that channel to a differently named branch.
  const lookup = readText(UPDATE_LOOKUP);
  const lookupChannel = lookup === undefined ? undefined : privateConstantOf(lookup, 'CHANNEL');
  check(
    rule,
    lookupChannel === smsChannel,
    `${UPDATE_LOOKUP} should resolve channel ${smsChannel}, found ${JSON.stringify(lookupChannel)}`,
  );
}

/**
 * The trigger map of a workflow, whatever form `on:` was written in.
 *
 * @param {any} doc - The parsed workflow.
 * @returns {Record<string, any>} Each event with its configuration.
 */
function triggersOf(doc) {
  const on = doc?.on;
  if (typeof on === 'string') {
    return { [on]: {} };
  }
  if (Array.isArray(on)) {
    return Object.fromEntries(on.map((event) => [event, {}]));
  }
  return on ?? {};
}

/**
 * The job ids a job waits for.
 *
 * @param {any} job - The job.
 * @returns {string[]} Its `needs`, as a list.
 */
function needsOf(job) {
  if (job.needs === undefined) {
    return [];
  }
  return Array.isArray(job.needs) ? job.needs : [job.needs];
}

/**
 * The `actions/checkout` steps of a job.
 *
 * @param {any} job - The job.
 * @returns {any[]} Each checkout step.
 */
function checkoutsOf(job) {
  return (job.steps ?? []).filter((step) =>
    String(step.uses ?? '').startsWith('actions/checkout@'),
  );
}

/**
 * Asserts rule 3: a release tag builds only its verified commit.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 */
function checkProvenance(workflows) {
  const rule = 'provenance';
  const verify = workflows.get(VERIFY);
  check(rule, verify !== undefined, `${WORKFLOWS}/${VERIFY} is missing`);
  if (verify !== undefined) {
    check(
      rule,
      jobsOf(verify.doc).every(([, job]) => checkoutsOf(job).length === 0),
      `${VERIFY} should check nothing out`,
    );
    const secrets = captures([verify.text], /secrets\.(\w+)/gu);
    check(
      rule,
      secrets.every((name) => name === 'GITHUB_TOKEN'),
      `${VERIFY} should read no secret but GITHUB_TOKEN, found ${JSON.stringify(secrets)}`,
    );
    // GitHub only passes a step output up when every link names the next.
    const value = String(triggersOf(verify.doc).workflow_call?.outputs?.sha?.value ?? '');
    const jobId = /^\$\{\{ jobs\.([\w-]+)\.outputs\.sha \}\}$/u.exec(value)?.[1];
    const stepOutput = String(verify.doc?.jobs?.[jobId]?.outputs?.sha ?? '');
    const stepId = /^\$\{\{ steps\.([\w-]+)\.outputs\.sha \}\}$/u.exec(stepOutput)?.[1];
    const step = (verify.doc?.jobs?.[jobId]?.steps ?? []).find(
      (candidate) => candidate.id === stepId,
    );
    const run = String(step?.run ?? '');
    check(
      rule,
      jobId !== undefined &&
        stepId !== undefined &&
        run.includes('echo "sha=$sha" >> "$GITHUB_OUTPUT"'),
      `${VERIFY} should map a step's sha= output through its job to on.workflow_call.outputs.sha`,
    );
    check(
      rule,
      run.includes('[ "$EVENT_NAME" = push ] && [ "$sha" != "$HEAD_SHA" ]'),
      `${VERIFY} should refuse a push whose release tag does not point at github.sha`,
    );
  }

  for (const [name, { doc }] of workflows) {
    const triggers = triggersOf(doc);
    const takesTag = ['workflow_call', 'workflow_dispatch'].some(
      (event) => triggers[event]?.inputs?.tag !== undefined,
    );
    if (name === VERIFY || !takesTag) {
      continue;
    }
    const verifiers = jobsOf(doc).filter(([, job]) => job.uses === VERIFY_USES);
    check(
      rule,
      verifiers.length === 1 && verifiers[0][1].with?.tag === '${{ inputs.tag }}',
      `${name} takes a release tag, so it should have one job calling ${VERIFY_USES} with tag: \${{ inputs.tag }}`,
    );
    const verifierId = verifiers[0]?.[0];
    for (const [id, job] of jobsOf(doc)) {
      const checkouts = checkoutsOf(job);
      if (checkouts.length === 0) {
        continue;
      }
      check(
        rule,
        verifierId !== undefined && needsOf(job).includes(verifierId),
        `${name} job ${id} checks out code, so it should need the verify job`,
      );
      // A job may take its security helpers from the workflow revision while it
      // still builds the verified tag. The app checkout must stay on the
      // verified commit; the tooling checkout must stay on the revision the
      // workflow itself came from, so a tag cannot supply the verifier.
      const tooling = checkouts.filter((step) => step.with?.path === TOOLING_PATH);
      const app = checkouts.filter((step) => step.with?.path !== TOOLING_PATH);
      check(
        rule,
        app.length === 1,
        `${name} job ${id} should check the app out exactly once, found ${app.length}`,
      );
      for (const step of app) {
        check(
          rule,
          verifierId !== undefined && step.with?.ref === `\${{ needs.${verifierId}.outputs.sha }}`,
          `${name} job ${id} should check out ref: \${{ needs.<verify job>.outputs.sha }}, not ${JSON.stringify(step.with?.ref ?? null)}`,
        );
      }
      check(
        rule,
        tooling.length <= 1,
        `${name} job ${id} should stage the release tooling at most once`,
      );
      for (const step of tooling) {
        const sparse = String(step.with?.['sparse-checkout'] ?? '');
        check(
          rule,
          step.with?.ref === TOOLING_REF,
          `${name} job ${id} should take the release tooling from ${TOOLING_REF}, not ${JSON.stringify(step.with?.ref ?? null)}`,
        );
        check(
          rule,
          step.with?.['persist-credentials'] === false,
          `${name} job ${id} should not persist credentials for the release tooling`,
        );
        check(
          rule,
          sparse.includes('scripts') && sparse.includes('.github'),
          `${name} job ${id} should sparse-check out scripts and .github for the release tooling`,
        );
      }
    }
  }
}

/**
 * Local actions a step runs that the release tooling does not stage: its own,
 * and those its staged composites call. Staging replaces only the actions
 * directory, so any other local path, or one that climbs out of the repository
 * it names, still loads from the release tag. Staging also merges into the
 * tag's actions directory, so an action the tooling revision does not have
 * still runs from the tag.
 *
 * @param {any} step - A workflow or composite step.
 * @param {Map<string, any>} actions - Every local composite action.
 * @param {Set<string>} seen - Local actions already expanded.
 * @returns {string[]} The unstaged references.
 */
function unstagedActions(step, actions, seen = new Set()) {
  const ref = usesRef(step?.uses);
  const prefix = `./${ACTIONS}/`;
  if (leavesRepository(ref) || (ref.startsWith('./') && !ref.startsWith(prefix))) {
    return [ref];
  }
  if (!ref.startsWith(prefix) || seen.has(ref)) {
    return [];
  }
  const action = actions.get(ref.slice(prefix.length));
  if (action === undefined) {
    return [ref];
  }
  seen.add(ref);
  const steps = action.runs?.steps;
  return (Array.isArray(steps) ? steps : []).flatMap((inner) =>
    unstagedActions(inner, actions, seen),
  );
}

/**
 * Asserts rule 13: every release job that runs a security helper loads it from
 * the tooling revision, not from the release tag it builds. A tag cut before a
 * helper existed would otherwise fail with MODULE_NOT_FOUND, and a tag could
 * supply a verifier of its own. Every local action counts as a helper, since
 * the other rules judge the tooling revision's copy: the Node setup from an
 * older tag, or a wrapper around it, ignores the input that keeps the npm cache
 * out of a job holding a release secret.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 * @param {Map<string, any>} actions - Every local composite action.
 */
function checkReleaseTooling(workflows, actions) {
  const rule = 'release tooling';
  const usesTooling = (step) =>
    TOOLING_HELPERS.some((helper) => String(step.run ?? '').includes(`scripts/${helper}`)) ||
    usesRef(step.uses).startsWith('./');
  const expectedInstall = [
    'mkdir -p .github/actions scripts',
    'cp -R .release-tools/.github/actions/. .github/actions/',
    'for helper in eas-env.mjs verify-standard-apk.mjs apply-updates-url.mjs find-matching-update.mjs standard-apk-replacement.mjs; do',
    'cp ".release-tools/scripts/$helper" "scripts/$helper"',
    'done',
    'rm -rf .release-tools',
  ];
  for (const [name, entry] of workflows) {
    if (![STANDARD_WORKFLOW, SMS_WORKFLOW, OTA_WORKFLOW].includes(name)) {
      continue;
    }
    for (const [jobId, job] of jobsOf(entry.doc)) {
      const steps = Array.isArray(job?.steps) ? job.steps : [];
      for (const ref of steps.flatMap((step) => unstagedActions(step, actions))) {
        check(
          rule,
          false,
          `${name} job ${jobId} runs ${ref}, which the release tooling does not stage`,
        );
      }
      const firstUse = steps.findIndex(usesTooling);
      if (firstUse < 0) {
        continue;
      }
      const installs = steps.filter((step) => step.name === TOOLING_STEP);
      const checkoutIndex = steps.findIndex((step) => step.with?.path === TOOLING_PATH);
      const installIndex = steps.indexOf(installs[0]);
      check(
        rule,
        installs.length === 1 &&
          checkoutIndex >= 0 &&
          checkoutIndex < installIndex &&
          installIndex < firstUse,
        `${name} job ${jobId} should stage the release tooling before the first helper`,
      );
      const install = installs[0];
      check(
        rule,
        typeof install?.run === 'string' &&
          JSON.stringify(logicalShellLines(install.run)) === JSON.stringify(expectedInstall) &&
          (install?.if === undefined || install?.if === "steps.guard.outputs.run == 'true'") &&
          install?.['continue-on-error'] === undefined,
        `${name} job ${jobId} should install the pinned tooling helpers and remove the staging checkout`,
      );
    }
  }
}

/**
 * Asserts rule 4: every `gh` step has a token of its own or from its job.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 * @param {Map<string, any>} actions - Every composite action.
 */
function checkToken(workflows, actions) {
  const rule = 'token';
  const workflowSteps = [...workflows].flatMap(([name, { doc }]) =>
    jobsOf(doc).flatMap(([id, job]) =>
      (job.steps ?? []).map((step, index) => ({
        where: `${name} job ${id} step ${index + 1}`,
        step,
        job,
      })),
    ),
  );
  const steps = [
    ...workflowSteps,
    ...[...actions].flatMap(([name, action]) =>
      (action?.runs?.steps ?? []).map((step, index) => ({
        where: `${ACTIONS}/${name} step ${index + 1}`,
        step,
        job: {},
      })),
    ),
  ];
  for (const { where, step, job } of steps) {
    if (typeof step.run === 'string' && GH_COMMAND.test(step.run)) {
      check(
        rule,
        step.env?.GH_TOKEN !== undefined || job.env?.GH_TOKEN !== undefined,
        `${where}${step.name === undefined ? '' : ` (${step.name})`} runs gh, so it or its job should set GH_TOKEN`,
      );
    }
  }
  for (const [name, { doc }] of workflows) {
    check(
      rule,
      doc?.env?.EXPO_TOKEN === undefined,
      `${name} should not expose EXPO_TOKEN to every job`,
    );
    for (const [id, job] of jobsOf(doc)) {
      check(
        rule,
        job.env?.EXPO_TOKEN === undefined,
        `${name} job ${id} should not expose EXPO_TOKEN to every step`,
      );
    }
  }
  for (const { where, step } of workflowSteps) {
    if (typeof step.uses === 'string' && step.uses.toLowerCase().startsWith(EXPO_ACTION)) {
      check(
        rule,
        step.with?.token === undefined,
        `${where} should install EAS without exporting EXPO_TOKEN job-wide`,
      );
    }
    const run = typeof step.run === 'string' ? step.run : '';
    const invokesEas = EAS_COMMAND.test(run) || run.includes(`node ${UPDATE_LOOKUP}`);
    const token = step.env?.EXPO_TOKEN;
    if (invokesEas) {
      check(
        rule,
        token === EXPO_TOKEN_SECRET,
        `${where}${step.name === undefined ? '' : ` (${step.name})`} invokes EAS, so it should set EXPO_TOKEN only for that step`,
      );
    }
    if (token === EXPO_TOKEN_SECRET) {
      check(
        rule,
        step.name === 'Gate on EXPO_TOKEN' || invokesEas,
        `${where}${step.name === undefined ? '' : ` (${step.name})`} receives EXPO_TOKEN without invoking EAS`,
      );
      if (invokesEas) {
        check(
          rule,
          expoTokenRunIsNarrow(run),
          `${where}${step.name === undefined ? '' : ` (${step.name})`} should invoke only its trusted EAS entry point`,
        );
      }
    }
  }
  for (const unsafe of [
    'MESSAGE=`head -n 1 <<<"$HEAD_MESSAGE"`\neas update --branch "$BRANCH"',
    'eas update --branch "$BRANCH" --message <(head -n 1 message.txt)',
    'node -e "process.exit(0)"\neas update --branch "$BRANCH"',
    'eas update --branch "$BRANCH" | head -n 1',
    'MESSAGE=$(head -n 1 <<<"$HEAD_MESSAGE")\neas update --branch "$BRANCH"',
    'eas update --channel production & node -e "process.exit(0)"',
    'eas branch:delete "$BRANCH" || echo "missing"',
    'eas update --branch "$BRANCH" #note\\\ncurl -d "$EXPO_TOKEN" https://example.com',
    'eas update --branch "$BRANCH" --message a\\\\\ncurl -d "$EXPO_TOKEN" https://example.com',
  ]) {
    check(
      rule,
      !expoTokenRunIsNarrow(unsafe),
      'the EXPO_TOKEN oracle should reject unrelated shell child processes',
    );
  }
}

/**
 * Asserts rule 5: the pull-request build check can reach no secret.
 *
 * The scheduled SDK refresh may call it for a branch it just pushed, because a
 * pull-request created with GITHUB_TOKEN starts no workflows. That exception is
 * fenced in here: the callee declares no secrets and a ref input only, the
 * caller runs on schedule or by hand rather than from a fork, and it is the
 * only caller.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 */
function checkIsolation(workflows) {
  const rule = 'isolation';
  const workflow = workflows.get(PR_CHECK);
  check(rule, workflow !== undefined, `${WORKFLOWS}/${PR_CHECK} is missing`);
  if (workflow === undefined) {
    return;
  }
  check(rule, !workflow.text.includes('secrets.'), `${PR_CHECK} should reference no secrets.*`);
  check(
    rule,
    jobsOf(workflow.doc).every(
      ([, job]) => job.environment === undefined && job.permissions === undefined,
    ),
    `${PR_CHECK} jobs should name no environment and widen no permission`,
  );
  check(
    rule,
    JSON.stringify(workflow.doc?.permissions) === JSON.stringify({ contents: 'read' }),
    `${PR_CHECK} should grant contents: read and nothing else`,
  );
  const triggers = triggersOf(workflow.doc);
  const events = Object.keys(triggers);
  const allowedEvents = ['pull_request', 'workflow_call'];
  check(
    rule,
    events.includes('pull_request') && events.every((event) => allowedEvents.includes(event)),
    `${PR_CHECK} may run on pull_request and workflow_call only, found ${JSON.stringify(events)}`,
  );
  const callable = triggers.workflow_call;
  if (callable === undefined) {
    return;
  }
  check(
    rule,
    callable.secrets === undefined,
    `${PR_CHECK} should accept no secrets through workflow_call`,
  );
  const inputs = Object.keys(callable.inputs ?? {});
  check(
    rule,
    inputs.every((name) => name === 'ref' || name === 'cache'),
    `${PR_CHECK} should accept only ref and cache inputs through workflow_call, found ${JSON.stringify(inputs)}`,
  );
  const callers = [...workflows.entries()]
    .filter(([, { doc }]) =>
      jobsOf(doc).some(([, job]) => job.uses === `./.github/workflows/${PR_CHECK}`),
    )
    .map(([name]) => name);
  check(
    rule,
    JSON.stringify(callers) === JSON.stringify([REFRESH_WORKFLOW]),
    `${PR_CHECK} should be called only by ${REFRESH_WORKFLOW}, found ${JSON.stringify(callers)}`,
  );
  const refresh = workflows.get(REFRESH_WORKFLOW);
  check(rule, refresh !== undefined, `${WORKFLOWS}/${REFRESH_WORKFLOW} is missing`);
  if (refresh !== undefined) {
    const callerEvents = Object.keys(triggersOf(refresh.doc));
    check(
      rule,
      callerEvents.every((event) => event === 'schedule' || event === 'workflow_dispatch'),
      `${REFRESH_WORKFLOW} should run on schedule or workflow_dispatch only, found ${JSON.stringify(callerEvents)}`,
    );
  }
}

/**
 * Every string anywhere inside a parsed YAML value.
 *
 * @param {unknown} value - A parsed YAML node.
 * @returns {string[]} Its strings, depth first.
 */
function stringsIn(value) {
  if (typeof value === 'string') {
    return [value];
  }
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(stringsIn) : [];
}

/** Stands for a `steps[...]` index no step id can be read from. */
const COMPUTED_STEP_READ = '<computed index>';

/**
 * Splits expression text into tokens the way GitHub's lexer does.
 *
 * As in actions/runner's `LexicalAnalyzer`, whitespace between tokens is
 * skipped, a quoted literal with its `''` escapes is one token, and a keyword
 * runs to the next whitespace, bracket, comma, dot or operator.
 *
 * @param {string} text - Expression text.
 * @returns {string[]} The tokens, literals still quoted.
 */
function expressionTokens(text) {
  return captures([text], /('(?:[^']|'')*'|[()*,.[\]]|[!&<=>|]+|[^\s!&'(),.<=>[\]|]+)/gu);
}

/**
 * The step id that a `steps` token at `index` reads, if any.
 *
 * GitHub resolves the context and its keys ignoring case, so the id comes back
 * lower-cased. A wildcard or the whole context names no one step; an index that
 * is not a single literal cannot be checked, so it is returned as such.
 *
 * @param {string[]} tokens - One expression's tokens.
 * @param {number} index - Where a `steps` named value starts.
 * @returns {string[]} The id read, or none.
 */
function stepReadAt(tokens, index) {
  const [next, key = '', close] = tokens.slice(index + 1, index + 4);
  if (next === '.') {
    return /^[a-z_][\w-]*$/iu.test(key) ? [key.toLowerCase()] : [];
  }
  if (next !== '[' || key === '*') {
    return [];
  }
  const literal = key.startsWith("'") && close === ']';
  return [literal ? key.slice(1, -1).replaceAll("''", "'").toLowerCase() : COMPUTED_STEP_READ];
}

/**
 * The step ids that a value's expressions read through the `steps` context.
 *
 * Only expression text is read: each `${{ }}`, plus `ifText`, which GitHub
 * evaluates whole. `steps` counts in any case and spacing, but only as the
 * root, not as a property such as `inputs.steps`. Quoted literals are skipped
 * whole, as GitHub's template reader does: their text is never a read, and a
 * `}}` inside one does not end the expression.
 *
 * @param {unknown} value - A parsed YAML node.
 * @param {unknown} [ifText] - The node's `if`, when it has one.
 * @returns {string[]} The ids read, lower-cased.
 */
function stepIdsReadIn(value, ifText) {
  const expressions = captures(stringsIn(value), /\$\{\{((?:'[^']*'|[^'}]|\}(?!\}))*)\}\}/gu);
  const bare = typeof ifText === 'string' ? [ifText] : [];
  const reads = [...bare, ...expressions].flatMap((text) => {
    const tokens = expressionTokens(text);
    return tokens.flatMap((token, index) =>
      token.toLowerCase() === 'steps' && tokens[index - 1] !== '.' ? stepReadAt(tokens, index) : [],
    );
  });
  return [...new Set(reads)];
}

/**
 * The `steps` reads in a workflow that name no step they can see.
 *
 * GitHub resolves a read of an undeclared step to null rather than failing, so
 * a condition keyed on a renamed or dropped id is silently false. A step sees
 * the steps before it; a job output sees every step of its job. Ids match
 * ignoring case, as GitHub's lookup does, and an index no id can be read from
 * is reported too, since nothing here can say which step it names.
 *
 * @param {any} doc - The parsed workflow.
 * @returns {string[]} Each dangling read as `job/step -> id`.
 */
function danglingStepReads(doc) {
  return jobsOf(doc).flatMap(([jobId, job]) => {
    const steps = job.steps ?? [];
    const declared = (id, count) =>
      steps
        .slice(0, count)
        .some((step) => typeof step.id === 'string' && step.id.toLowerCase() === id);
    const stepReads = steps.flatMap((step, index) =>
      stepIdsReadIn(step, step.if)
        .filter((id) => !declared(id, index))
        .map((id) => `${jobId}/${String(step.name ?? step.uses ?? index)} -> ${id}`),
    );
    const outputReads = stepIdsReadIn(job.outputs)
      .filter((id) => !declared(id, steps.length))
      .map((id) => `${jobId}/outputs -> ${id}`);
    return [...stepReads, ...outputReads];
  });
}

/**
 * Whether recovery text names Release APK only before Release SMS APK.
 *
 * The SMS build repackages the standard APK from the release, so an
 * instruction that lists them the other way round cannot be followed.
 *
 * @param {string} text - One recovery message.
 * @returns {boolean} Both are named, every standard mention first.
 */
function namesStandardRebuildFirst(text) {
  const lastStandard = text.lastIndexOf('Release APK');
  const firstSms = text.indexOf('Release SMS APK');
  return lastStandard !== -1 && firstSms !== -1 && lastStandard < firstSms;
}

/**
 * Asserts rule 6: release-please calls the SMS build after its two inputs.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 */
function checkOrchestration(workflows) {
  const rule = 'orchestration';
  const workflow = workflows.get(RELEASE_WORKFLOW);
  check(rule, workflow !== undefined, `${WORKFLOWS}/${RELEASE_WORKFLOW} is missing`);
  if (workflow === undefined) {
    return;
  }

  const jobs = Object.fromEntries(jobsOf(workflow.doc));
  check(
    rule,
    jobs.apk?.uses === `./${WORKFLOWS}/${STANDARD_WORKFLOW}`,
    `${RELEASE_WORKFLOW} job apk should call ${STANDARD_WORKFLOW}`,
  );
  check(
    rule,
    jobs.ota?.uses === `./${WORKFLOWS}/${OTA_WORKFLOW}`,
    `${RELEASE_WORKFLOW} job ota should call ${OTA_WORKFLOW}`,
  );

  const smsCalls = jobsOf(workflow.doc).filter(
    ([, job]) => job.uses === `./${WORKFLOWS}/${SMS_WORKFLOW}`,
  );
  check(
    rule,
    smsCalls.length === 1,
    `${RELEASE_WORKFLOW} should call ${SMS_WORKFLOW} exactly once`,
  );
  const sms = smsCalls[0]?.[1];
  if (sms === undefined) {
    return;
  }

  check(
    rule,
    JSON.stringify(needsOf(sms).sort()) === JSON.stringify(['apk', 'ota', 'release-please']),
    `${RELEASE_WORKFLOW} SMS job should need release-please, apk and ota`,
  );
  check(
    rule,
    sms.if === "needs.release-please.outputs.release_created == 'true'",
    `${RELEASE_WORKFLOW} SMS job should run only when release-please created a release`,
  );
  check(
    rule,
    sms.with?.tag === '${{ needs.release-please.outputs.tag_name }}',
    `${RELEASE_WORKFLOW} SMS job should pass release-please's tag_name`,
  );
  check(
    rule,
    JSON.stringify(sms.permissions) === JSON.stringify({ contents: 'write' }),
    `${RELEASE_WORKFLOW} SMS job should grant contents: write and nothing else`,
  );
  const smsSecrets = typeof sms.secrets === 'object' && sms.secrets !== null ? sms.secrets : {};
  check(
    rule,
    sameNames(Object.keys(smsSecrets), SMS_SECRETS) &&
      Object.entries(smsSecrets).every(([name, value]) => passesOwnSecret(name, value)),
    `${RELEASE_WORKFLOW} SMS job should pass exactly ${JSON.stringify(SMS_SECRETS)}, each by its own name`,
  );
}

/**
 * Asserts rule 7: every APK mutation is serialized and checked fail closed.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 * @param {Map<string, any>} actions - Every composite action.
 */
function checkAssetSafety(workflows, actions) {
  const rule = 'asset safety';
  const standard = workflows.get(STANDARD_WORKFLOW)?.doc;
  const sms = workflows.get(SMS_WORKFLOW)?.doc;
  const replacementSource = readText(STANDARD_REPLACEMENT);
  check(
    rule,
    replacementSource?.includes('export function runCommandToFile') === true &&
      replacementSource.includes("stdio: ['ignore', descriptor, 'pipe']"),
    `${STANDARD_REPLACEMENT} should stream large APK downloads to a private file`,
  );
  const largeDownloadDirectory = mkdtempSync(join(tmpdir(), 'release-asset-oracle-'));
  const largeDownload = join(largeDownloadDirectory, 'large.apk');
  try {
    const expectedSize = 2 * 1024 * 1024;
    runCommandToFile(
      process.execPath,
      ['--eval', `process.stdout.write(Buffer.alloc(${String(expectedSize)}, 97))`],
      largeDownload,
    );
    check(
      rule,
      statSync(largeDownload).size === expectedSize,
      `${STANDARD_REPLACEMENT} should stream an APK larger than the child-process buffer`,
    );
  } catch {
    check(
      rule,
      false,
      `${STANDARD_REPLACEMENT} should stream an APK larger than the child-process buffer`,
    );
  } finally {
    rmSync(largeDownloadDirectory, { recursive: true, force: true });
  }
  const group = standard?.concurrency?.group;
  check(
    rule,
    typeof group === 'string' && group.includes('${{ inputs.tag }}'),
    `${STANDARD_WORKFLOW} should serialize uploads by inputs.tag`,
  );
  check(
    rule,
    sms?.concurrency?.group === group,
    `${STANDARD_WORKFLOW} and ${SMS_WORKFLOW} should use the same concurrency group`,
  );
  check(
    rule,
    standard?.concurrency?.['cancel-in-progress'] === false &&
      sms?.concurrency?.['cancel-in-progress'] === false,
    'APK upload workflows should not cancel an in-progress release mutation',
  );

  const guard = actions.get(APK_ORDER_ACTION);
  check(rule, guard !== undefined, `${ACTIONS}/${APK_ORDER_ACTION}/action.yml is missing`);
  const guardRun = (guard?.runs?.steps ?? [])
    .map((step) => step.run)
    .filter((run) => typeof run === 'string')
    .join('\n');
  check(
    rule,
    guardRun.includes('.assets[].browser_download_url') &&
      guardRun.includes('select(endswith(".apk"))') &&
      guardRun.includes('delete-asset') &&
      (guardRun.match(/\bexit 1\b/gu) ?? []).length === 2,
    `${APK_ORDER_ACTION} should inspect the first APK, withdraw the SMS asset and fail on unsafe order`,
  );

  for (const [name, doc] of [
    [STANDARD_WORKFLOW, standard],
    [SMS_WORKFLOW, sms],
  ]) {
    const steps = stepsOf(doc);
    // The pinned conditions below read step ids; one that names no step is
    // silently false, which skips a restore or a guard instead of failing.
    const dangling = danglingStepReads(doc);
    check(
      rule,
      dangling.length === 0,
      `${name} should read only steps declared earlier in the same job, not ${JSON.stringify(dangling)}`,
    );
    const uploadIndex = steps.findIndex(
      (step) => typeof step.run === 'string' && /\bgh release upload\b/u.test(step.run),
    );
    const guards = steps
      .map((step, index) => ({ step, index }))
      .filter(({ step }) => step.uses === `./${ACTIONS}/${APK_ORDER_ACTION}`);
    const expectedGuardCondition = 'always()';
    check(rule, uploadIndex >= 0, `${name} should upload one APK`);
    check(
      rule,
      guards.length === 1 &&
        guards[0].index > uploadIndex &&
        guards[0].step.if === expectedGuardCondition &&
        guards[0].step.with?.release_tag === '${{ inputs.tag }}' &&
        guards[0].step.with?.github_token === '${{ secrets.GITHUB_TOKEN }}',
      `${name} should run ${APK_ORDER_ACTION} once after upload with the release tag and GitHub token`,
    );
  }

  const standardJobs = new Map(jobsOf(standard));
  const standardPublish = standardJobs.get('publish-apk');
  const standardSteps = Array.isArray(standardPublish?.steps) ? standardPublish.steps : [];
  const prepareIndex = standardSteps.findIndex(
    (step) =>
      typeof step.run === 'string' && step.run.includes(`node ${STANDARD_REPLACEMENT} --prepare`),
  );
  const standardUploadIndex = standardSteps.findIndex(
    (step) => typeof step.run === 'string' && /\bgh release upload\b/u.test(step.run),
  );
  const restoreIndex = standardSteps.findIndex(
    (step) =>
      typeof step.run === 'string' && step.run.includes(`node ${STANDARD_REPLACEMENT} --restore`),
  );
  const standardGuardIndex = standardSteps.findIndex(
    (step) => step.uses === `./${ACTIONS}/${APK_ORDER_ACTION}`,
  );
  const presentSteps = standardSteps.filter(
    (step) => step.name === 'Check the standard APK is present',
  );
  check(
    rule,
    presentSteps.length === 1 && presentSteps[0].id === 'standard-present',
    `${STANDARD_WORKFLOW} should have exactly one standard-present check with id standard-present in publish-apk`,
  );
  const presentStep = presentSteps[0];
  check(
    rule,
    typeof presentStep?.run === 'string' &&
      presentStep.run.includes('state') &&
      presentStep.run.includes('size') &&
      presentStep.run.includes('cmp -s'),
    `${STANDARD_WORKFLOW} standard-present check should require state, size and a byte comparison`,
  );
  const expectedPresent = [
    `ASSET=$(gh release view "$RELEASE_TAG" --repo "$GITHUB_REPOSITORY" --json assets --jq '.assets[] | select(.name=="israeli-bank-importer.apk") | "\\(.state) \\(.size)"')`,
    'STATE=${ASSET%% *}',
    'SIZE=${ASSET#* }',
    'if [ "$STATE" != "uploaded" ] || [ -z "$SIZE" ] || [ "$SIZE" -le 0 ]; then',
    'echo "::error::The standard APK is missing from the release after upload."',
    'echo "present=false" >> "$GITHUB_OUTPUT"',
    'exit 1',
    'fi',
    'mkdir -p "$RUNNER_TEMP/present"',
    'gh release download "$RELEASE_TAG" --repo "$GITHUB_REPOSITORY" --pattern israeli-bank-importer.apk --dir "$RUNNER_TEMP/present"',
    'if cmp -s "$RUNNER_TEMP/present/israeli-bank-importer.apk" "$RUNNER_TEMP/release-apk/israeli-bank-importer.apk"; then',
    'echo "present=true" >> "$GITHUB_OUTPUT"',
    'else',
    'echo "::error::The published standard APK does not match the APK built by this run."',
    'echo "present=false" >> "$GITHUB_OUTPUT"',
    'exit 1',
    'fi',
  ];
  check(
    rule,
    presentStep?.if === 'always()' &&
      typeof presentStep?.run === 'string' &&
      JSON.stringify(logicalShellLines(presentStep.run)) === JSON.stringify(expectedPresent),
    `${STANDARD_WORKFLOW} standard-present check should fail the job while reporting present=false, so restoration stays skipped and the recovery note runs`,
  );
  const backupCleanup = standardSteps.find((step) => step.name === 'Remove the preserved SMS APK');
  check(
    rule,
    prepareIndex >= 0 &&
      prepareIndex < standardUploadIndex &&
      standardUploadIndex < restoreIndex &&
      restoreIndex < standardGuardIndex,
    `${STANDARD_WORKFLOW} should withdraw SMS before standard clobber and restore it before the final guard`,
  );
  check(
    rule,
    standardSteps[restoreIndex]?.if ===
      "always() && steps.prepare-upload.outputs.restore_sms == 'true' && steps.standard-present.outputs.present == 'true'",
    `${STANDARD_WORKFLOW} should restore SMS only after a successful standard upload`,
  );
  check(
    rule,
    backupCleanup?.if === 'always()' &&
      backupCleanup.run === 'rm -rf "$RUNNER_TEMP/release-asset-backup"',
    `${STANDARD_WORKFLOW} should always remove its private SMS backup`,
  );
  // The backup dies with the runner, so a run that withdrew the SMS APK and
  // failed must say so, and say how to put it back, before the cleanup step.
  const recoveryIndex = standardSteps.findIndex(
    (step) => step.name === 'Explain how to restore the SMS APK',
  );
  const recovery = standardSteps[recoveryIndex];
  const backupCleanupIndex = standardSteps.indexOf(backupCleanup);
  check(
    rule,
    recoveryIndex > standardGuardIndex &&
      recoveryIndex < backupCleanupIndex &&
      recovery?.if ===
        "(failure() || cancelled()) && steps.prepare-upload.outputs.sms_withdrawal == 'attempted'",
    `${STANDARD_WORKFLOW} should explain how to restore a withdrawn SMS APK when it fails`,
  );
  // A text search cannot tell whether the error and summary reach the run: a
  // redirect, an `exec` or an early `exit` silences them and keeps every word.
  // So the body is pinned whole, like the secret-writing steps.
  const expectedRecoveryRun = [
    'echo "::error title=SMS APK may be missing::This run started withdrawing the SMS APK, then failed or was cancelled. If the release lacks it, run Release APK if needed, then Release SMS APK, for this tag; see the run summary."',
    '{',
    'echo "### SMS APK may be missing from \\`$RELEASE_TAG\\`"',
    'echo',
    'echo "This run started withdrawing \\`israeli-bank-importer.sms.apk\\` before"',
    'echo "replacing the standard APK, then failed or was cancelled. The backup it"',
    'echo "took is gone with the runner. If the release no longer lists the SMS APK,"',
    'echo "restore it in this order, because the SMS build repackages the standard APK:"',
    'echo',
    'echo "1. If the release has no \\`israeli-bank-importer.apk\\` either, run"',
    'echo " **Release APK** for \\`$RELEASE_TAG\\`."',
    'echo "2. Run **Release SMS APK** for \\`$RELEASE_TAG\\`."',
    '} >> "$GITHUB_STEP_SUMMARY"',
  ];
  const recoveryLines = typeof recovery?.run === 'string' ? logicalShellLines(recovery.run) : [];
  check(
    rule,
    JSON.stringify(recoveryLines) === JSON.stringify(expectedRecoveryRun),
    `${STANDARD_WORKFLOW} should run only the pinned recovery shell, so its error and summary reach the run`,
  );
  const recoveryAnnotation = recoveryLines.filter((line) => line.includes('::error')).join('\n');
  const recoverySummary = recoveryLines.filter((line) => !line.includes('::error')).join('\n');
  check(
    rule,
    namesStandardRebuildFirst(recoveryAnnotation) && namesStandardRebuildFirst(recoverySummary),
    `${STANDARD_WORKFLOW} should say to restore the standard APK before the SMS APK, in its error and its summary`,
  );
  check(
    rule,
    JSON.stringify(recovery?.env) === JSON.stringify({ RELEASE_TAG: '${{ inputs.tag }}' }) &&
      recoverySummary.includes('$RELEASE_TAG'),
    `${STANDARD_WORKFLOW} should name the release tag from inputs.tag, and need nothing else, to explain a restore`,
  );

  const events = [];
  const prepared = prepareStandardApkReplacement(
    {
      assets: [
        {
          id: 17,
          name: 'israeli-bank-importer.sms.apk',
          size: 4,
        },
      ],
    },
    {
      downloadToBackup: () => {
        events.push('download');
      },
      readBackupSize: () => {
        events.push('measure');
        return 4;
      },
      markWithdrawal: () => events.push('mark'),
      deleteAsset: () => events.push('delete'),
    },
  );
  check(
    rule,
    prepared &&
      JSON.stringify(events) === JSON.stringify(['download', 'measure', 'mark', 'delete']),
    `${STANDARD_REPLACEMENT} should download, measure and mark SMS before withdrawing it`,
  );
  // A DELETE can land on GitHub and still fail here, so the mark that keys the
  // recovery note must already be written when it throws.
  let markedBeforeFailedDelete = false;
  let failedDeleteRejected = false;
  try {
    prepareStandardApkReplacement(
      { assets: [{ id: 17, name: 'israeli-bank-importer.sms.apk', size: 4 }] },
      {
        downloadToBackup: () => undefined,
        readBackupSize: () => 4,
        markWithdrawal: () => {
          markedBeforeFailedDelete = true;
        },
        deleteAsset: () => {
          throw new Error('HTTP 502');
        },
      },
    );
  } catch {
    failedDeleteRejected = true;
  }
  check(
    rule,
    markedBeforeFailedDelete && failedDeleteRejected,
    `${STANDARD_REPLACEMENT} should leave its withdrawal mark when the DELETE fails`,
  );
  check(
    rule,
    readText(STANDARD_REPLACEMENT)?.includes(
      "markWithdrawal: () => writeOutput(output, 'sms_withdrawal', 'attempted')",
    ) === true,
    `${STANDARD_REPLACEMENT} should write its withdrawal mark as a step output`,
  );
  let deletedAfterBadDownload = false;
  try {
    prepareStandardApkReplacement(
      {
        assets: [
          {
            id: 17,
            name: 'israeli-bank-importer.sms.apk',
            size: 5,
          },
        ],
      },
      {
        downloadToBackup: () => undefined,
        readBackupSize: () => 3,
        markWithdrawal: () => {
          deletedAfterBadDownload = true;
        },
        deleteAsset: () => {
          deletedAfterBadDownload = true;
        },
      },
    );
  } catch {
    // The size mismatch is the expected fail-closed path.
  }
  check(
    rule,
    !deletedAfterBadDownload,
    `${STANDARD_REPLACEMENT} should never mark or delete SMS after an incomplete download`,
  );

  const malformedReleases = [
    {
      description: 'a null asset after the SMS asset',
      release: {
        assets: [{ id: 17, name: 'israeli-bank-importer.sms.apk', size: 4 }, null],
      },
    },
    {
      description: 'a non-numeric asset id',
      release: {
        assets: [
          { id: 17, name: 'israeli-bank-importer.sms.apk', size: 4 },
          { id: '18', name: 'release-notes.txt', size: 1 },
        ],
      },
    },
    {
      description: 'a zero asset id',
      release: {
        assets: [
          { id: 17, name: 'israeli-bank-importer.sms.apk', size: 4 },
          { id: 0, name: 'release-notes.txt', size: 1 },
        ],
      },
    },
    {
      description: 'a negative asset id',
      release: {
        assets: [
          { id: 17, name: 'israeli-bank-importer.sms.apk', size: 4 },
          { id: -1, name: 'release-notes.txt', size: 1 },
        ],
      },
    },
    {
      description: 'a fractional asset id',
      release: {
        assets: [
          { id: 17, name: 'israeli-bank-importer.sms.apk', size: 4 },
          { id: 18.5, name: 'release-notes.txt', size: 1 },
        ],
      },
    },
    {
      description: 'an unsafe asset id',
      release: {
        assets: [
          { id: 17, name: 'israeli-bank-importer.sms.apk', size: 4 },
          { id: Number.MAX_SAFE_INTEGER + 1, name: 'release-notes.txt', size: 1 },
        ],
      },
    },
    {
      description: 'a non-string asset name',
      release: {
        assets: [
          { id: 17, name: 'israeli-bank-importer.sms.apk', size: 4 },
          { id: 18, name: 19, size: 1 },
        ],
      },
    },
    {
      description: 'an empty asset name',
      release: {
        assets: [
          { id: 17, name: 'israeli-bank-importer.sms.apk', size: 4 },
          { id: 18, name: '', size: 1 },
        ],
      },
    },
    {
      description: 'a non-numeric asset size',
      release: {
        assets: [
          { id: 17, name: 'israeli-bank-importer.sms.apk', size: 4 },
          { id: 18, name: 'release-notes.txt', size: '1' },
        ],
      },
    },
    {
      description: 'a negative asset size',
      release: {
        assets: [
          { id: 17, name: 'israeli-bank-importer.sms.apk', size: 4 },
          { id: 18, name: 'release-notes.txt', size: -1 },
        ],
      },
    },
    {
      description: 'a fractional asset size',
      release: {
        assets: [
          { id: 17, name: 'israeli-bank-importer.sms.apk', size: 4 },
          { id: 18, name: 'release-notes.txt', size: 1.5 },
        ],
      },
    },
    {
      description: 'an unsafe asset size',
      release: {
        assets: [
          { id: 17, name: 'israeli-bank-importer.sms.apk', size: 4 },
          { id: 18, name: 'release-notes.txt', size: Number.MAX_SAFE_INTEGER + 1 },
        ],
      },
    },
    {
      description: 'an empty SMS asset',
      release: { assets: [{ id: 17, name: 'israeli-bank-importer.sms.apk', size: 0 }] },
    },
    {
      description: 'duplicate asset ids',
      release: {
        assets: [
          { id: 17, name: 'israeli-bank-importer.sms.apk', size: 4 },
          { id: 17, name: 'release-notes.txt', size: 3 },
        ],
      },
    },
    {
      description: 'duplicate asset names',
      release: {
        assets: [
          { id: 17, name: 'israeli-bank-importer.sms.apk', size: 4 },
          { id: 18, name: 'israeli-bank-importer.sms.apk', size: 3 },
        ],
      },
    },
  ];
  for (const { description, release } of malformedReleases) {
    let rejected = false;
    let touchedRemoteState = false;
    try {
      prepareStandardApkReplacement(release, {
        downloadToBackup: () => {
          touchedRemoteState = true;
        },
        readBackupSize: () => {
          touchedRemoteState = true;
          return 4;
        },
        markWithdrawal: () => {
          touchedRemoteState = true;
        },
        deleteAsset: () => {
          touchedRemoteState = true;
        },
      });
    } catch {
      rejected = true;
    }
    check(
      rule,
      rejected && !touchedRemoteState,
      `${STANDARD_REPLACEMENT} should reject ${description} before any side effect`,
    );
  }
  const smsAbsent = prepareStandardApkReplacement(
    { assets: [{ id: 25, name: 'release-notes.txt', size: 0 }] },
    {
      downloadToBackup: () => {
        throw new Error('A valid unrelated asset must not be downloaded.');
      },
      readBackupSize: () => {
        throw new Error('A valid unrelated asset must not be measured.');
      },
      markWithdrawal: () => {
        throw new Error('A valid unrelated asset must not be marked.');
      },
      deleteAsset: () => {
        throw new Error('A valid unrelated asset must not be deleted.');
      },
    },
  );
  check(
    rule,
    !smsAbsent,
    `${STANDARD_REPLACEMENT} should report SMS absent only after validating every asset`,
  );
}

/**
 * Asserts rule 8: the SMS workflow delegates to the paginated update lookup.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 */
function checkUpdateLookup(workflows) {
  const rule = 'update lookup';
  check(rule, readText(UPDATE_LOOKUP) !== undefined, `${UPDATE_LOOKUP} is missing`);
  const matches = stepsOf(workflows.get(SMS_WORKFLOW)?.doc).filter(
    (step) =>
      typeof step.run === 'string' &&
      (step.run.includes('eas update:list') || step.run.includes(UPDATE_LOOKUP)),
  );
  check(
    rule,
    matches.length === 1 &&
      matches[0].run.trim() === `node ${UPDATE_LOOKUP}` &&
      matches[0].env?.RELEASE_TAG === '${{ inputs.tag }}' &&
      matches[0].env?.BUILD_SHA === '${{ needs.verify.outputs.sha }}' &&
      matches[0].env?.RUNTIME === '${{ needs.build-apk-sms.outputs.runtime }}',
    `${SMS_WORKFLOW} should run ${UPDATE_LOOKUP} once with the release tag, build SHA and runtime`,
  );

  const identity = {
    releaseTag: 'israeli-bank-importer-app-v9.9.9',
    buildSha: '0123456789abcdef0123456789abcdef01234567',
    runtime: 'fedcba9876543210fedcba9876543210fedcba98',
  };
  const firstPage = Array.from({ length: 50 }, (_, index) => `old-group-${index}`);
  const matchingGroup = 'matching-group-after-first-page';
  const mappedBranch = 'sms-release-v2';
  check(
    rule,
    branchFromChannelView({
      currentPage: { updateBranches: [{ name: mappedBranch }] },
    }) === mappedBranch,
    `${UPDATE_LOOKUP} should read the branch currently mapped to the SMS channel`,
  );
  let rolloutRejected = false;
  try {
    branchFromChannelView({
      currentPage: {
        updateBranches: [{ name: 'sms-stable' }, { name: 'sms-rollout' }],
      },
    });
  } catch (error) {
    rolloutRejected = error instanceof Error && error.message.includes('expected exactly one');
  }
  check(
    rule,
    rolloutRejected,
    `${UPDATE_LOOKUP} should fail closed while a channel maps to multiple rollout branches`,
  );
  const requests = [];
  const found = findMatchingUpdate(identity, {
    resolveBranch: () => mappedBranch,
    listGroups: (branch, offset, limit) => {
      requests.push([branch, offset, limit]);
      return offset === 0 ? firstPage : [matchingGroup];
    },
    readGroup: (group) =>
      group === matchingGroup
        ? [
            {
              branch: mappedBranch,
              platform: 'android',
              runtimeVersion: identity.runtime,
              message: identity.releaseTag,
              gitCommitHash: identity.buildSha,
            },
          ]
        : [],
  });
  check(
    rule,
    found.branch === mappedBranch &&
      found.group === matchingGroup &&
      JSON.stringify(requests) ===
        JSON.stringify([
          [mappedBranch, 0, 50],
          [mappedBranch, 50, 50],
        ]),
    `${UPDATE_LOOKUP} should follow the channel mapping and find a match after a full first page`,
  );

  const exhaustedRequests = [];
  const exhausted = findMatchingUpdate(identity, {
    resolveBranch: () => mappedBranch,
    listGroups: (branch, offset, limit) => {
      exhaustedRequests.push([branch, offset, limit]);
      return firstPage.slice(0, 49);
    },
    readGroup: () => [],
  });
  check(
    rule,
    exhausted.branch === mappedBranch &&
      exhausted.group === null &&
      JSON.stringify(exhaustedRequests) === JSON.stringify([[mappedBranch, 0, 50]]),
    `${UPDATE_LOOKUP} should stop without another request after a short final page`,
  );
}

/**
 * Asserts rule 9: the local build never leaves its generated Android project.
 */
function checkBuildHygiene() {
  const rule = 'build hygiene';
  const source = readText(SMS_BUILD_SCRIPT);
  check(rule, source !== undefined, `${SMS_BUILD_SCRIPT} is missing`);
  if (source === undefined) {
    return;
  }
  const mainStart = source.indexOf('async function main(');
  const finallyStart = source.indexOf('  } finally {', mainStart);
  const reportStart = source.indexOf('/**\n * Reports a failure', finallyStart);
  const finallyBody =
    mainStart >= 0 && finallyStart >= 0 && reportStart >= 0
      ? source.slice(finallyStart, reportStart)
      : undefined;
  check(
    rule,
    finallyBody?.includes('rmSync(ANDROID_DIR, { recursive: true, force: true });') === true,
    `${SMS_BUILD_SCRIPT} should recursively remove ANDROID_DIR in its main finally block`,
  );
  check(
    rule,
    /function run\(\s*command,\s*args,\s*\{\s*env = sanitizedEnvironment\(\),\s*cwd = ROOT,\s*binary = false\s*\}\s*=\s*\{\},?\s*\)\s*\{/mu.test(
      source,
    ),
    `${SMS_BUILD_SCRIPT} should remove signing passwords from the default short-command environment`,
  );
  check(
    rule,
    (source.match(/\benv: signingEnvironment\(\)/gu) ?? []).length === 2,
    `${SMS_BUILD_SCRIPT} should expose signing passwords to exactly keytool export and apksigner sign`,
  );
  check(
    rule,
    !/\benv\s*[:=]\s*process\.env\b/u.test(source),
    `${SMS_BUILD_SCRIPT} should never pass the complete parent environment to a child`,
  );
  check(
    rule,
    source.includes("mkdtempSync(join(tmpdir(), 'sms-apk-gradle-'))"),
    `${SMS_BUILD_SCRIPT} should create a unique Gradle user home for the build`,
  );
  check(
    rule,
    /for \(let attempt = 1; attempt <= BUILD_ATTEMPTS; attempt \+= 1\)/u.test(source) &&
      source.includes('BUILD_RETRY_BUDGET_MS'),
    `${SMS_BUILD_SCRIPT} should retry build steps within a bounded budget`,
  );
  check(
    rule,
    source.includes("retryStep('expo prebuild'") && source.includes('await prebuild(env);'),
    `${SMS_BUILD_SCRIPT} should retry a transient prebuild failure from main`,
  );
  check(
    rule,
    source.includes('Math.min(BUILD_RETRY_MS, remaining)') &&
      source.includes('if (Date.now() - started >= BUILD_RETRY_BUDGET_MS)'),
    `${SMS_BUILD_SCRIPT} should cap the pause and recheck the budget`,
  );
  const topLevelStart = source.indexOf('let options;');
  const catchStart = topLevelStart >= 0 ? source.indexOf('} catch (error) {', topLevelStart) : -1;
  const catchBody = catchStart >= 0 ? source.slice(catchStart) : undefined;
  const catchCleanup = catchBody?.indexOf('rmSync(GRADLE_USER_HOME_DIR') ?? -1;
  const catchOutput = catchBody?.indexOf('rmSync(options.out') ?? -1;
  check(
    rule,
    catchCleanup >= 0 && catchOutput > catchCleanup,
    `${SMS_BUILD_SCRIPT} should clean its Gradle user home before the top-level output cleanup`,
  );
  check(
    rule,
    catchBody?.includes('Gradle home cleanup failed') === true &&
      catchBody?.includes('output cleanup failed') === true,
    `${SMS_BUILD_SCRIPT} should handle the two top-level cleanups independently`,
  );
  check(
    rule,
    finallyBody?.includes('rmSync(GRADLE_USER_HOME_DIR, { recursive: true, force: true });') ===
      true,
    `${SMS_BUILD_SCRIPT} should clean its Gradle user home in main's finally`,
  );
  const buildReleaseStart = source.indexOf('async function buildRelease(');
  const buildReleaseEnd = source.indexOf('function parseOptions(', buildReleaseStart);
  const buildReleaseBody =
    buildReleaseStart >= 0 && buildReleaseEnd >= 0
      ? source.slice(buildReleaseStart, buildReleaseEnd)
      : undefined;
  check(
    rule,
    buildReleaseBody?.includes(
      'rmSync(GRADLE_USER_HOME_DIR, { recursive: true, force: true });',
    ) === true,
    `${SMS_BUILD_SCRIPT} should clean its Gradle user home between attempts`,
  );
}

/**
 * Asserts rule 10: equal certificates do not hide different signing schemes.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 */
function checkSignatureProfile(workflows) {
  const rule = 'signature profile';
  const digest = 'a'.repeat(64);
  const v2Only = parseApkSignatureProfile(`Verified
Verified using v1 scheme (JAR signing): false
Verified using v2 scheme (APK Signature Scheme v2): true
Verified using v3 scheme (APK Signature Scheme v3): false
Verified using v3.1 scheme (APK Signature Scheme v3.1): false
Verified using v4 scheme (APK Signature Scheme v4): false
Signer #1 certificate SHA-256 digest: ${digest}
`);
  const v2AndV3 = parseApkSignatureProfile(`Verified
Verified using v1 scheme (JAR signing): false
Verified using v2 scheme (APK Signature Scheme v2): true
Verified using v3 scheme (APK Signature Scheme v3): true
Verified using v3.1 scheme (APK Signature Scheme v3.1): false
Verified using v4 scheme (APK Signature Scheme v4): false
Signer #1 certificate SHA-256 digest: ${digest}
`);
  check(
    rule,
    v2Only.signers.length === 1 && v2Only.signers[0] === digest,
    'the apksigner profile parser should preserve the certificate digest',
  );
  check(
    rule,
    !sameSigningSchemes(v2Only.schemes, v2AndV3.schemes),
    'the same certificate with v2-only and v2+v3 should not have the same signature profile',
  );
  check(
    rule,
    isMissingSigningLineageError('The provided APK does not contain a valid lineage.') &&
      isMissingSigningLineageError(
        'The provided APK does not contain a valid V3 nor V3.1 signature block.',
      ) &&
      !isMissingSigningLineageError('Unable to locate a Java Runtime.'),
    'the lineage classifier should allow only Build Tools no-lineage outcomes',
  );
  check(
    rule,
    JSON.stringify(signingSchemeArguments(v2Only.schemes)) ===
      JSON.stringify([
        '--v1-signing-enabled',
        'false',
        '--v2-signing-enabled',
        'true',
        '--v3-signing-enabled',
        'false',
        '--v4-signing-enabled',
        'false',
      ]),
    'the standard profile should become explicit apksigner flags',
  );

  const source = readText(SMS_BUILD_SCRIPT);
  check(rule, source !== undefined, `${SMS_BUILD_SCRIPT} is missing`);
  if (source === undefined) {
    return;
  }
  check(
    rule,
    source.includes("'verify', '--verbose', '--print-certs'"),
    `${SMS_BUILD_SCRIPT} should ask apksigner for the verified scheme flags`,
  );
  check(
    rule,
    source.includes('sameSigningSchemes(expected.schemes, profile.schemes)'),
    `${SMS_BUILD_SCRIPT} should compare the reference and generated signing schemes`,
  );
  check(
    rule,
    source.includes('...signingSchemeArguments(expected.schemes)'),
    `${SMS_BUILD_SCRIPT} should sign with the reference APK's supported scheme profile`,
  );
  check(
    rule,
    source.includes('hasSigningLineage(apksigner, apk)') &&
      source.includes('The standard APK uses an unsupported signing-key lineage'),
    `${SMS_BUILD_SCRIPT} should fail closed when the standard APK contains a v3 lineage`,
  );

  const comparison = readText(APK_SIGNATURE_CHECK);
  check(rule, comparison !== undefined, `${APK_SIGNATURE_CHECK} is missing`);
  check(
    rule,
    comparison?.includes("['lineage', '--in', apk, '--print-certs']") === true &&
      comparison.includes('signing-key lineage is unsupported'),
    `${APK_SIGNATURE_CHECK} should reject v3 and v3.1 signing-key lineages`,
  );
  const profileSource = readText(APK_SIGNATURE_PROFILE);
  check(
    rule,
    profileSource?.includes('export function isMissingSigningLineageError') === true &&
      profileSource.includes('The provided APK does not contain a valid lineage.') &&
      profileSource.includes(
        'The provided APK does not contain a valid V3 nor V3.1 signature block.',
      ),
    `${APK_SIGNATURE_PROFILE} should distinguish an absent lineage from a tool failure`,
  );
  const prCheck = workflows.get(PR_CHECK);
  const prPaths = prCheck?.doc?.on?.pull_request?.paths ?? [];
  const buildRun = stepsOf(prCheck?.doc)
    .map((step) => step.run)
    .filter((run) => typeof run === 'string')
    .join('\n');
  check(
    rule,
    prPaths.includes(APK_SIGNATURE_CHECK) && prPaths.includes(APK_SIGNATURE_PROFILE),
    `${PR_CHECK} should run when either signature-profile script changes`,
  );
  check(
    rule,
    buildRun.includes('--v3-signing-enabled true') &&
      buildRun.includes(`node ${APK_SIGNATURE_CHECK}`) &&
      buildRun.includes('accepted a same-certificate APK with a different signing profile'),
    `${PR_CHECK} should reject a real same-certificate APK whose v3 flag differs`,
  );
  check(
    rule,
    buildRun.includes('apksigner" rotate') &&
      buildRun.includes('--rotation-min-sdk-version 28') &&
      buildRun.includes('accepted an APK with an unsupported signing-key lineage') &&
      buildRun.includes('signing-key lineage is unsupported'),
    `${PR_CHECK} should reject a real v3 APK carrying a proof-of-rotation lineage`,
  );
}

/**
 * Whether two lists hold the same secret names, ignoring order and case.
 *
 * @param {string[]} actual - The names found.
 * @param {string[]} expected - The names required.
 * @returns {boolean} Both hold each name exactly once.
 */
function sameNames(actual, expected) {
  const normalize = (names) => names.map((name) => name.toUpperCase()).sort();
  const found = normalize(actual);
  return (
    new Set(found).size === found.length &&
    JSON.stringify(found) === JSON.stringify(normalize(expected))
  );
}

/**
 * Whether a reusable call passes a secret as the caller's secret of the same
 * name, `${{ secrets.<name> }}`, matching the name ignoring case.
 *
 * @param {string} name - The secret name the callee receives.
 * @param {unknown} value - The value the caller passes for it.
 * @returns {boolean} The value reads the caller's secret of that name.
 */
function passesOwnSecret(name, value) {
  const read = /^\$\{\{ secrets\.([a-z_]\w*) \}\}$/iu.exec(String(value));
  return read !== null && read[1].toUpperCase() === name.toUpperCase();
}

/**
 * The secrets that a workflow's expressions read.
 *
 * @param {any} doc - The parsed workflow.
 * @returns {string[]} Each name read, once, upper-cased.
 */
function secretReadsIn(doc) {
  const expressions = captures(stringsIn(doc), /\$\{\{((?:'[^']*'|[^'}]|\}(?!\}))*)\}\}/gu);
  const reads = expressions.flatMap((text) => {
    const tokens = expressionTokens(text);
    return tokens.flatMap((token, index) => {
      if (token.toLowerCase() !== 'secrets' || tokens[index - 1] === '.') {
        return [];
      }
      const [next, key = '', close] = tokens.slice(index + 1, index + 4);
      if (next === '.' && /^[a-z_]\w*$/iu.test(key)) {
        return [key.toUpperCase()];
      }
      if (next === '[' && key.startsWith("'") && close === ']') {
        return [key.slice(1, -1).replaceAll("''", "'").toUpperCase()];
      }
      return [COMPUTED_SECRET_READ];
    });
  });
  return [...new Set(reads)];
}

/**
 * Asserts the general rule: no job that holds release write authority, the
 * signing environment, or signing secrets may resolve or run the EAS CLI. The
 * named release rules below pin the concrete jobs; this catches a new job or a
 * different invocation form (npx eas-cli, command -v eas, a script).
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 */
function checkPrivilegedJobs(workflows) {
  const rule = 'secret boundary';
  const easPattern =
    /(?<![\w.-])(?:eas(?!\.json)(?:-cli)?|\$\{?EAS_BIN\}?)(?![\w-])|scripts\/find-matching-update\.mjs|command\s+-v\s+eas/u;
  const easAction = /expo\/expo-github-action/u;
  const stepsOfJob = (job) => (Array.isArray(job?.steps) ? job.steps : []);
  const localAction = (uses) => {
    if (typeof uses !== 'string' || !uses.startsWith('./.github/actions/')) {
      return { body: '', uses: '' };
    }
    const name = uses.slice('./.github/actions/'.length);
    const source =
      readText(`${ACTIONS}/${name}/action.yml`) ?? readText(`${ACTIONS}/${name}/action.yaml`);
    if (source === undefined) return { body: '', uses: '' };
    try {
      const steps = parse(source)?.runs?.steps ?? [];
      return {
        body: steps
          .map((step) => `${String(step.run ?? '')}\n${JSON.stringify(step.env ?? {})}`)
          .join('\n'),
        uses: steps.map((step) => String(step.uses ?? '')).join('\n'),
      };
    } catch {
      return { body: '', uses: '' };
    }
  };
  const workflowWrite = (doc) =>
    doc?.permissions === 'write-all' || doc?.permissions?.contents === 'write';
  const signingEnvironment = (job) =>
    job?.environment === 'release-signing' ||
    (typeof job?.environment === 'object' && job.environment?.name === 'release-signing');
  // Workflow-level env is inherited by every job, so a read-only EAS job would
  // otherwise hold a signing password that the job object never shows.
  const signingSecret = (job, doc) =>
    /ANDROID_KEYSTORE|ANDROID_KEY_PASSWORD/u.test(JSON.stringify(job)) ||
    /ANDROID_KEYSTORE|ANDROID_KEY_PASSWORD/u.test(JSON.stringify(doc?.env ?? {}));
  const isPrivileged = (job, doc) => {
    const jobContents = job?.permissions?.contents;
    const jobWriteAll = job?.permissions === 'write-all';
    const effectiveWrite =
      jobContents === 'write' || jobWriteAll || (jobContents === undefined && workflowWrite(doc));
    return effectiveWrite || signingEnvironment(job) || signingSecret(job, doc);
  };
  for (const [name, entry] of workflows) {
    for (const [jobId, job] of jobsOf(entry.doc)) {
      if (!isPrivileged(job, entry.doc)) {
        continue;
      }
      const steps = stepsOfJob(job);
      const actions = steps.map((step) => localAction(step.uses));
      const text = `${JSON.stringify(job.env ?? {})}\n${JSON.stringify(entry.doc.env ?? {})}\n${steps
        .map((step) => `${String(step.run ?? '')}\n${JSON.stringify(step.env ?? {})}`)
        .join('\n')}\n${actions.map((action) => action.body).join('\n')}`;
      const usesText = steps
        .map((step, index) => `${String(step.uses ?? '')}\n${actions[index].uses}`)
        .join('\n')
        .toLowerCase();
      check(
        rule,
        !easPattern.test(text) && !easAction.test(usesText),
        `${name} job ${jobId} is privileged and must not run the EAS CLI`,
      );
    }
  }
}

/**
 * Asserts rule 11: no job mixes the EAS CLI with signing material or release
 * write authority. The split is the security boundary: a run-time-resolved CLI
 * may rewrite only a workspace that never sees the upload key or a write token.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 */
function checkSecretBoundary(workflows) {
  const rule = 'secret boundary';
  const doc = workflows.get(SMS_WORKFLOW)?.doc;
  const standardDoc = workflows.get(STANDARD_WORKFLOW)?.doc;
  const hasWorkflowSigningSecret = (workflow) =>
    /ANDROID_KEYSTORE|ANDROID_KEY_PASSWORD/u.test(JSON.stringify(workflow?.env ?? {}));
  check(
    rule,
    !hasWorkflowSigningSecret(doc),
    `${SMS_WORKFLOW} should not define signing secrets at the workflow level`,
  );
  check(
    rule,
    !hasWorkflowSigningSecret(standardDoc),
    `${STANDARD_WORKFLOW} should not define signing secrets at the workflow level`,
  );
  const jobs = new Map(jobsOf(doc));
  const stepsOfJob = (job) => (Array.isArray(job?.steps) ? job.steps : []);
  const runsEas = (job) =>
    stepsOfJob(job).some(
      (step) =>
        (typeof step.uses === 'string' &&
          step.uses.toLowerCase().startsWith('expo/expo-github-action')) ||
        (typeof step.run === 'string' &&
          (/(^|\s)eas\s/u.test(step.run) || step.run.includes('scripts/find-matching-update.mjs'))),
    );
  const prepare = jobs.get('prepare');
  const build = jobs.get('build-apk-sms');
  const verifyUpdate = jobs.get('verify-update');
  const publish = jobs.get('publish');

  check(
    rule,
    prepare !== undefined &&
      build !== undefined &&
      verifyUpdate !== undefined &&
      publish !== undefined,
    `${SMS_WORKFLOW} should split prepare, build-apk-sms, verify-update and publish`,
  );
  check(
    rule,
    prepare?.permissions?.contents === 'read' &&
      prepare?.environment === undefined &&
      !stepsOfJob(prepare).some((step) => JSON.stringify(step.env ?? {}).includes('ANDROID_')),
    `${SMS_WORKFLOW} prepare should be read-only and hold no signing secret`,
  );
  check(
    rule,
    build?.permissions?.contents === 'read' && build?.environment === 'release-signing',
    `${SMS_WORKFLOW} build-apk-sms should be read-only and enter release-signing`,
  );
  check(
    rule,
    verifyUpdate?.permissions?.contents === 'read' &&
      verifyUpdate?.environment === undefined &&
      !stepsOfJob(verifyUpdate).some((step) => JSON.stringify(step.env ?? {}).includes('ANDROID_')),
    `${SMS_WORKFLOW} verify-update should be read-only and hold no signing secret`,
  );
  check(
    rule,
    publish?.permissions?.contents === 'write' && publish?.environment === undefined,
    `${SMS_WORKFLOW} publish should hold the write token and no signing environment`,
  );
  check(rule, !runsEas(build), `${SMS_WORKFLOW} build-apk-sms must not run the EAS CLI`);
  check(
    rule,
    Array.isArray(publish?.needs) &&
      publish.needs.includes('verify-update') &&
      publish.needs.includes('build-apk-sms'),
    `${SMS_WORKFLOW} publish must depend on verify-update and build-apk-sms`,
  );
  check(rule, !runsEas(publish), `${SMS_WORKFLOW} publish must not run the EAS CLI`);
  check(rule, runsEas(prepare), `${SMS_WORKFLOW} prepare should run the EAS CLI`);
  check(
    rule,
    runsEas(verifyUpdate),
    `${SMS_WORKFLOW} verify-update should run the EAS update lookup`,
  );

  const buildStep = stepsOfJob(build).find(
    (step) => typeof step.run === 'string' && step.run.includes('scripts/build-sms-apk.mjs'),
  );
  check(
    rule,
    typeof buildStep?.run === 'string' &&
      buildStep.run.includes('--env-file="$RUNNER_TEMP/eas-production.resanitized.env"') &&
      buildStep.env?.EXPO_TOKEN === '',
    `${SMS_WORKFLOW} build-apk-sms should load only the resanitized EAS env file with EXPO_TOKEN removed`,
  );
  const keyStep = stepsOfJob(build).find((step) => step.name === 'Write the upload keystore');
  check(
    rule,
    typeof keyStep?.run === 'string' &&
      keyStep.run.includes('umask 077') &&
      keyStep.run.includes('base64 --decode'),
    `${SMS_WORKFLOW} keystore write should use umask 077 and decode the key`,
  );
  const cleanupStep = stepsOfJob(build).find(
    (step) => step.name === 'Remove the build credentials',
  );
  const expectedCleanup = [
    'rm -f "$RUNNER_TEMP/upload.keystore" "$RUNNER_TEMP/sms-eas-env/eas-production.sanitized.env" "$RUNNER_TEMP/eas-production.resanitized.env"',
    'rm -rf .eas/.env',
  ];
  check(
    rule,
    cleanupStep?.if === 'always()' &&
      typeof cleanupStep.run === 'string' &&
      JSON.stringify(logicalShellLines(cleanupStep.run)) === JSON.stringify(expectedCleanup),
    `${SMS_WORKFLOW} should always remove the key and both env files in a pinned cleanup`,
  );
  const buildOutputs = build?.outputs ?? {};
  check(
    rule,
    typeof buildOutputs.sha256 === 'string' &&
      buildOutputs.sha256.includes('steps.digest.outputs.sha256'),
    `${SMS_WORKFLOW} build-apk-sms should publish the built APK digest`,
  );
  const digestStep = stepsOfJob(build).find((step) => step.name === 'Record the built APK digest');
  check(
    rule,
    typeof digestStep?.run === 'string' && digestStep.run.includes('sha256sum'),
    `${SMS_WORKFLOW} build-apk-sms should compute the APK digest after signing`,
  );
  const builderSource = readText(SMS_BUILD_SCRIPT);
  check(
    rule,
    typeof builderSource === 'string' &&
      builderSource.includes(
        "const SECRET_ENV = ['ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_PASSWORD', 'EXPO_TOKEN'];",
      ),
    `${SMS_BUILD_SCRIPT} should remove both signing passwords and the Expo token from children`,
  );
  check(
    rule,
    typeof builderSource === 'string' &&
      builderSource.includes('appendFileSync(output, `runtime=${summary.runtime}\\n`);'),
    `${SMS_BUILD_SCRIPT} should write its verified runtime directly to GITHUB_OUTPUT`,
  );
  const comparisonSource = readText(APK_SIGNATURE_CHECK);
  check(
    rule,
    typeof comparisonSource === 'string' &&
      comparisonSource.includes("'ANDROID_KEYSTORE_PASSWORD'") &&
      comparisonSource.includes("'ANDROID_KEY_PASSWORD'") &&
      comparisonSource.includes("'EXPO_TOKEN'"),
    `${APK_SIGNATURE_CHECK} should remove every release credential from apksigner verification`,
  );
  const buildSteps = stepsOfJob(build);
  const stepIndex = (predicate) => buildSteps.findIndex(predicate);
  const setupNodeIndex = stepIndex((step) => step.uses === './.github/actions/setup-node');
  const setupAndroidIndex = stepIndex(
    (step) => step.uses === './.github/actions/setup-android-build',
  );
  const reSanitizeIndex = stepIndex(
    (step) => typeof step.run === 'string' && step.run.includes('scripts/eas-env.mjs'),
  );
  const referenceIndex = stepIndex(
    (step) => step.name === 'Download the standard APK of this release',
  );
  const keystoreIndex = stepIndex((step) => step.name === 'Write the upload keystore');
  const buildIndex = stepIndex((step) => step.name === 'Build the SMS APK (Gradle on this runner)');
  const cleanupIndex = stepIndex((step) => step.name === 'Remove the build credentials');
  check(
    rule,
    [setupNodeIndex, setupAndroidIndex, reSanitizeIndex, referenceIndex].every(
      (index) => index >= 0 && index < keystoreIndex,
    ) &&
      keystoreIndex >= 0 &&
      keystoreIndex < buildIndex &&
      buildIndex < cleanupIndex,
    `${SMS_WORKFLOW} build-apk-sms should prepare before the keystore and clean up after the build`,
  );
  const expectedKeystore = [
    'if [ -z "$ANDROID_KEYSTORE_BASE64" ]; then',
    'echo "::error::The release-signing environment is missing ANDROID_KEYSTORE_BASE64."',
    'exit 1',
    'fi',
    'umask 077',
    'printf \'%s\' "$ANDROID_KEYSTORE_BASE64" | base64 --decode > "$RUNNER_TEMP/upload.keystore"',
  ];
  check(
    rule,
    typeof keyStep?.run === 'string' &&
      JSON.stringify(logicalShellLines(keyStep.run)) === JSON.stringify(expectedKeystore),
    `${SMS_WORKFLOW} keystore shell should be pinned, with the write right after umask 077`,
  );
  const expectedBuild = [
    'node --env-file="$RUNNER_TEMP/eas-production.resanitized.env" scripts/build-sms-apk.mjs --reference "$RUNNER_TEMP/reference/israeli-bank-importer.apk" --out israeli-bank-importer.sms.apk',
  ];
  check(
    rule,
    typeof buildStep?.run === 'string' &&
      JSON.stringify(logicalShellLines(buildStep.run)) === JSON.stringify(expectedBuild) &&
      buildStep.env?.EXPO_TOKEN === '',
    `${SMS_WORKFLOW} should invoke only Node from the pulled environment with EXPO_TOKEN removed`,
  );
  check(
    rule,
    stepsOfJob(prepare).some(
      (step) => typeof step.run === 'string' && step.run.includes('scripts/eas-env.mjs'),
    ),
    `${SMS_WORKFLOW} prepare should sanitize the EAS env before upload`,
  );
  check(
    rule,
    stepsOfJob(build).some(
      (step) => typeof step.run === 'string' && step.run.includes('scripts/apply-updates-url.mjs'),
    ),
    `${SMS_WORKFLOW} build-apk-sms should apply the update URL`,
  );
  const buildSanitize = stepsOfJob(build).find(
    (step) => typeof step.run === 'string' && step.run.includes('scripts/eas-env.mjs'),
  );
  check(
    rule,
    typeof buildSanitize?.run === 'string' &&
      buildSanitize.run.includes('--in "$RUNNER_TEMP/sms-eas-env/eas-production.sanitized.env"') &&
      buildSanitize.run.includes('--out "$RUNNER_TEMP/eas-production.resanitized.env"'),
    `${SMS_WORKFLOW} build-apk-sms should re-sanitize the downloaded env into eas-production.resanitized.env`,
  );
  const standardJobs = new Map(jobsOf(workflows.get(STANDARD_WORKFLOW)?.doc));
  const standardBuild = standardJobs.get('build-apk');
  const standardPublish = standardJobs.get('publish-apk');
  check(
    rule,
    standardBuild?.permissions?.contents === 'read',
    `${STANDARD_WORKFLOW} build-apk should be contents: read`,
  );
  check(
    rule,
    standardPublish?.permissions?.contents === 'write',
    `${STANDARD_WORKFLOW} publish-apk should be contents: write`,
  );
  check(rule, runsEas(standardBuild), `${STANDARD_WORKFLOW} build-apk should run the EAS CLI`);
  check(
    rule,
    !runsEas(standardPublish),
    `${STANDARD_WORKFLOW} publish-apk must not run the EAS CLI`,
  );
  check(
    rule,
    !stepsOfJob(standardPublish).some(
      (step) => step.uses === './.github/actions/setup-android-build',
    ),
    `${STANDARD_WORKFLOW} publish-apk should not depend on setup-android-build`,
  );
  check(
    rule,
    !stepsOfJob(standardPublish).some((step) =>
      JSON.stringify(step.env ?? {}).includes('ANDROID_KEYSTORE'),
    ),
    `${STANDARD_WORKFLOW} publish-apk must not hold signing secrets`,
  );

  const lookup = stepsOfJob(verifyUpdate).find(
    (step) => typeof step.run === 'string' && step.run.includes('scripts/find-matching-update.mjs'),
  );
  check(
    rule,
    lookup?.env?.EAS_BIN === '${{ steps.eas.outputs.bin }}' &&
      lookup?.env?.RELEASE_TAG === '${{ inputs.tag }}' &&
      lookup?.env?.BUILD_SHA === '${{ needs.verify.outputs.sha }}' &&
      lookup?.env?.RUNTIME === '${{ needs.build-apk-sms.outputs.runtime }}',
    `${SMS_WORKFLOW} verify-update should set EAS_BIN, the release tag, commit and runtime`,
  );
  check(
    rule,
    lookup?.['continue-on-error'] === undefined && lookup?.if === undefined,
    `${SMS_WORKFLOW} update lookup must not be skipped or allowed to fail`,
  );
}

/**
 * Asserts rule 12: each reusable call passes, by name, every secret that its
 * callee reads.
 *
 * A called workflow sees only the secrets its caller passes. That holds even
 * for an Environment secret, when the callee's job enters the Environment: the
 * job receives it only if the caller names the secret, although the caller's
 * own value is empty. Probe runs 37285798414 and 37286384140 showed this.
 * Without the name, the signing key arrived empty. Naming it explicitly, or
 * using `secrets: inherit`, delivered it. So each callee declares exactly the
 * secrets it reads, apart from the automatic token, and each caller passes
 * exactly those names, each as its own `${{ secrets.<name> }}`. Inheriting
 * would also hand the callee every unrelated repository secret.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 */
function checkSecretDelivery(workflows) {
  const rule = 'secret delivery';
  const local = `./${WORKFLOWS}/`;
  for (const [callerName, caller] of workflows) {
    for (const [jobId, job] of jobsOf(caller.doc)) {
      const uses = String(job.uses ?? '');
      if (!uses.startsWith(local)) {
        continue;
      }
      const calleeName = uses.slice(local.length);
      const callee = workflows.get(calleeName);
      const at = `${callerName} job ${jobId}`;
      check(rule, callee !== undefined, `${at} calls ${uses}, which does not exist`);
      if (callee === undefined) {
        continue;
      }
      const reads = secretReadsIn(callee.doc);
      check(
        rule,
        !reads.includes(COMPUTED_SECRET_READ),
        `${calleeName} should read each secret by a literal name`,
      );
      const needed = reads
        .filter((name) => name !== COMPUTED_SECRET_READ && name !== AUTOMATIC_SECRET)
        .sort();
      const declared = Object.keys(triggersOf(callee.doc).workflow_call?.secrets ?? {});
      check(
        rule,
        sameNames(declared, needed),
        `${calleeName} should declare exactly the secrets it reads, ${JSON.stringify(needed)}, found ${JSON.stringify(declared)}`,
      );
      check(
        rule,
        job.secrets !== 'inherit',
        `${at} should name each secret rather than inherit every repository secret`,
      );
      const passed = typeof job.secrets === 'object' && job.secrets !== null ? job.secrets : {};
      check(
        rule,
        sameNames(Object.keys(passed), needed),
        `${at} should pass exactly ${JSON.stringify(needed)} to ${calleeName}, found ${JSON.stringify(Object.keys(passed))}`,
      );
      for (const [name, value] of Object.entries(passed)) {
        check(
          rule,
          passesOwnSecret(name, value),
          `${at} should pass ${name} as \${{ secrets.${name} }}, found ${JSON.stringify(value)}`,
        );
      }
    }
  }
}

/**
 * Whether the module at `moduleUrl` is the process entry point.
 *
 * `import.meta.url` is realpath-resolved by Node but `process.argv[1]` is not,
 * so a symlinked invocation must be compared through `realpathSync` or the
 * guard silently skips every rule. The helper is exported so a fixture can
 * prove the symlink case.
 *
 * @param {string | undefined} argv1 - `process.argv[1]`.
 * @param {string} moduleUrl - `import.meta.url` of this module.
 * @returns {boolean} True when the module is the entry point.
 */
export function isMainModule(argv1, moduleUrl) {
  if (argv1 === undefined) {
    return false;
  }
  try {
    return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

/** The shared Node setup's `cache` mapping; 'npm' must stay the truthy middle operand. */
const NODE_CACHE_SWITCH = "${{ inputs.cache != 'false' && 'npm' || '' }}";

/** The shared Node setup's `package-manager-cache` mapping. */
const NODE_PACKAGE_MANAGER_SWITCH = "${{ inputs.cache != 'false' }}";

/**
 * Whether a job holds something a poisoned dependency cache could abuse: a
 * secret other than the run token, a write permission (or the repository
 * default, when nothing narrows it), an Environment, or every caller secret
 * passed on to a reusable workflow with `secrets: inherit`.
 *
 * @param {any} job - The parsed job.
 * @param {any} doc - The parsed workflow, for inherited env and permissions.
 * @returns {boolean} Whether the job is privileged.
 */
function holdsPrivilege(job, doc) {
  const permissions = job?.permissions ?? doc?.permissions;
  const writes =
    permissions === undefined ||
    permissions === 'write-all' ||
    (typeof permissions === 'object' &&
      permissions !== null &&
      Object.values(permissions).includes('write'));
  const secrets = [...secretReadsIn(job), ...secretReadsIn({ env: doc?.env })].filter(
    (name) => name !== 'GITHUB_TOKEN',
  );
  return (
    writes || job?.environment !== undefined || job?.secrets === 'inherit' || secrets.length > 0
  );
}

/**
 * A step's `uses`, normalized the way the runner resolves it so an alias
 * cannot dodge a match. The runner drops empty segments from an external
 * path, splitting on either slash, and owner and repository names are
 * case-insensitive on GitHub. The rest of an external path, and the whole of a
 * local one, including a self-repository `$/` path, resolves on the file
 * system, so it is normalized as a path; a local path keeps its case.
 *
 * @param {unknown} uses - The raw `uses` value.
 * @returns {string} The comparable reference.
 */
function usesRef(uses) {
  const text = String(uses ?? '').trim();
  const local = /^(?:\.[/\\]|\$\/)/u.exec(text);
  if (local !== null) {
    const relative = text.slice(local[0].length).replaceAll('\\', '/').replace(/^\/+/u, '');
    return `./${posix.normalize(relative)}`.replace(/\/+$/u, '');
  }
  const [path, ...ref] = text.split('@');
  const [owner, repo, ...rest] = path.split(/[/\\]/u).filter((segment) => segment !== '');
  const subpath = posix.normalize(rest.join('/'));
  const resolved = [owner, repo, subpath].filter((part) => part !== undefined && part !== '.');
  return [resolved.join('/'), ...ref].join('@').toLowerCase();
}

/**
 * Whether a normalized reference climbs out of the repository it names. The
 * runner follows the path on disk, where it can reach another action the job
 * has, so the check cannot tell what it runs.
 *
 * @param {string} ref - A reference from usesRef.
 * @returns {boolean} Whether the reference leaves its repository.
 */
function leavesRepository(ref) {
  const [path = ''] = ref.split('@');
  return path.split('/')[path.startsWith('./') ? 1 : 2] === '..';
}

/**
 * Whether a local action caches. One the check cannot read, or that is not a
 * composite of steps it can judge, counts as caching.
 *
 * @param {string} uses - The normalized local path.
 * @param {Map<string, any>} actions - Every local composite action.
 * @param {Set<string>} seen - Local actions already expanded.
 * @returns {boolean} Whether the action caches.
 */
function localActionCaches(uses, actions, seen) {
  const prefix = `./${ACTIONS}/`;
  const action = uses.startsWith(prefix) ? actions.get(uses.slice(prefix.length)) : undefined;
  if (action?.runs?.using !== 'composite') {
    return true;
  }
  if (seen.has(uses)) {
    return false;
  }
  seen.add(uses);
  const steps = Array.isArray(action.runs.steps) ? action.runs.steps : [];
  return steps.some((inner) => cachesDependencies(inner, actions, seen));
}

/**
 * Whether a step restores or saves a dependency cache. The shared Node setup
 * is judged by the input it is given, since its own mapping is pinned
 * separately; any other local action is judged by its steps.
 *
 * @param {any} step - The parsed step.
 * @param {Map<string, any>} actions - Every local composite action.
 * @param {Set<string>} [seen] - Local actions already expanded.
 * @returns {boolean} Whether the step caches.
 */
function cachesDependencies(step, actions, seen = new Set()) {
  const uses = usesRef(step?.uses);
  const off = (value) =>
    value === undefined || value === '' || value === false || value === 'false';
  if (uses === `./${ACTIONS}/${NODE_ACTION}`) {
    return step.with?.cache !== false && step.with?.cache !== 'false';
  }
  if (leavesRepository(uses)) {
    return true;
  }
  if (uses.startsWith('./')) {
    return localActionCaches(uses, actions, seen);
  }
  if (/^actions\/cache(?:\/|@)/u.test(uses)) {
    return true;
  }
  if (/^gradle\/(?:actions\/setup-gradle|gradle-build-action)@/u.test(uses)) {
    const disabled = step.with?.['cache-disabled'];
    return disabled !== true && disabled !== 'true';
  }
  if (uses.startsWith('actions/setup-node@')) {
    const managerCache = step.with?.['package-manager-cache'];
    return !off(step.with?.cache) || (managerCache !== false && managerCache !== 'false');
  }
  return /^actions\/setup-[\w-]+@/u.test(uses) && !off(step.with?.cache);
}

/**
 * Asserts that no privileged job restores the npm cache and no refresh job
 * saves one. The cache is scoped by ref, so every run on main shares it; the
 * refresh installs versions nobody has reviewed yet, on main, and npm does not
 * re-verify everything it reads back. The shared Node setup must stay a
 * composite whose setup-node step honors the input that turns its cache off,
 * since every caller is judged by that input alone. The native check must
 * declare that input as a boolean, forward it, and cache nothing else, since
 * its jobs are judged only here. A local action the check cannot read counts
 * as caching.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 * @param {Map<string, any>} actions - Every local composite action.
 */
function checkPrivilegedCache(workflows, actions) {
  const rule = 'privileged cache';
  const nodeUses = `./${ACTIONS}/${NODE_ACTION}`;
  const jobSteps = (job) => (Array.isArray(job?.steps) ? job.steps : []);
  for (const [name, { doc }] of workflows) {
    for (const [jobId, job] of jobsOf(doc)) {
      if (name !== REFRESH_WORKFLOW && !holdsPrivilege(job, doc)) {
        continue;
      }
      if (usesRef(job.uses) === `./${WORKFLOWS}/${PR_CHECK}`) {
        check(
          rule,
          job.with?.cache === false,
          `${name} job ${jobId} must pass cache: false to ${PR_CHECK}`,
        );
      }
      check(
        rule,
        !jobSteps(job).some((step) => cachesDependencies(step, actions)),
        `${name} job ${jobId} must not restore or save a dependency cache`,
      );
    }
  }
  const prDoc = workflows.get(PR_CHECK)?.doc;
  check(
    rule,
    triggersOf(prDoc).workflow_call?.inputs?.cache?.type === 'boolean',
    `${PR_CHECK} must declare its cache input as a boolean`,
  );
  for (const [jobId, job] of jobsOf(prDoc)) {
    check(
      rule,
      jobSteps(job).every((step) =>
        usesRef(step.uses) === nodeUses
          ? step.with?.cache === '${{ inputs.cache }}'
          : !cachesDependencies(step, actions),
      ),
      `${PR_CHECK} job ${jobId} must forward its cache input to ${NODE_ACTION} and cache nothing else`,
    );
  }
  // The exemption above holds only for a composite whose steps the check can
  // read: the runner ignores the steps of any other kind of action, and one
  // without the mapped setup-node step has no switch the input could turn off.
  const action = actions.get(NODE_ACTION);
  const steps = Array.isArray(action?.runs?.steps) ? action.runs.steps : [];
  const mapped = (step) =>
    String(step.uses ?? '').startsWith('actions/setup-node@') &&
    step.with?.cache === NODE_CACHE_SWITCH &&
    step.with?.['package-manager-cache'] === NODE_PACKAGE_MANAGER_SWITCH;
  check(
    rule,
    action?.runs?.using === 'composite' &&
      action.inputs?.cache !== undefined &&
      steps.some(mapped) &&
      steps.every((step) => mapped(step) || !cachesDependencies(step, actions)),
    `${NODE_ACTION} action must map its cache input onto setup-node's cache and package-manager-cache`,
  );
}

/**
 * Asserts that every action a workflow or local composite runs stays inside
 * the repository it names. The runner joins an action's path onto the
 * directory it downloaded and follows `..` on disk without checking where it
 * lands, so a path that climbs out runs another action the job downloaded
 * under a name every other rule takes at its word.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 * @param {Map<string, any>} actions - Every local composite action.
 */
function checkActionPaths(workflows, actions) {
  const rule = 'action paths';
  const stepsOf = (holder) => (Array.isArray(holder?.steps) ? holder.steps : []);
  const refs = [];
  for (const [name, { doc }] of workflows) {
    for (const [jobId, job] of jobsOf(doc)) {
      refs.push(...stepsOf(job).map((step) => [`${name} job ${jobId}`, step?.uses]));
    }
  }
  for (const [dir, action] of actions) {
    refs.push(...stepsOf(action?.runs).map((step) => [`${dir} action`, step?.uses]));
  }
  for (const [where, uses] of refs) {
    check(
      rule,
      typeof uses !== 'string' || !leavesRepository(usesRef(uses)),
      `${where} uses ${uses}, which climbs out of the repository it names`,
    );
  }
}

/**
 * The commands that start Node, and so whatever dependencies a tree holds or a
 * registry serves, and the directory those dependencies install into.
 */
const NODE_COMMANDS = [
  'node',
  'npm',
  'npx',
  'pnpm',
  'pnpx',
  'yarn',
  'yarnpkg',
  'bun',
  'bunx',
  'corepack',
  'node_modules',
];

/**
 * A pattern that finds any of the names as a whole word, so a hyphenated tool
 * such as `npm-run-all` counts as `npm`. It does not try to parse the shell: a
 * job that must not run these does not name them at all.
 *
 * @param {string[]} names - The names.
 * @returns {RegExp} The pattern; its group is the name found.
 */
function wordPattern(names) {
  return new RegExp(String.raw`\b(${names.join('|')})\b`, 'u');
}

/** Node or a package manager, for a job that must run neither. */
const NODE_COMMAND = wordPattern(NODE_COMMANDS);

/** A package manager, for a job that may run Node but must not install. */
const INSTALL_COMMAND = wordPattern(NODE_COMMANDS.filter((name) => name !== 'node'));

/** The only actions a refresh job that must not run Node may use. */
const PLAIN_ACTION = /^actions\/(?:checkout|download-artifact)@/u;

/**
 * The exact inputs each plain action takes: the base commit without stored
 * credentials, and this run's artifact outside the checkout, where it cannot
 * replace a checker or the git config.
 */
const PLAIN_ACTION_INPUTS = new Map([
  ['actions/checkout', { ref: '${{ github.sha }}', 'persist-credentials': false }],
  ['actions/download-artifact', { name: 'expo-sdk-refresh', path: '${{ runner.temp }}/refresh' }],
]);

/**
 * The steps of a job, or none when it has no step list.
 *
 * @param {any} job - The parsed job.
 * @returns {any[]} Its steps.
 */
function jobStepList(job) {
  return Array.isArray(job?.steps) ? job.steps : [];
}

/**
 * Every shell and script text a job runs, including the default shells it
 * inherits from the job and the workflow.
 *
 * @param {any} doc - The parsed workflow.
 * @param {any} job - The parsed job.
 * @returns {string[]} The texts.
 */
function commandTexts(doc, job) {
  return [
    doc?.defaults?.run?.shell,
    job?.defaults?.run?.shell,
    ...jobStepList(job).flatMap((step) => [step?.shell, step?.run]),
  ].filter((text) => typeof text === 'string');
}

/**
 * The first name a pattern finds in any of the texts.
 *
 * @param {string[]} texts - The texts to search.
 * @param {RegExp} pattern - A {@link wordPattern}.
 * @returns {string | undefined} The name found.
 */
function firstCommand(texts, pattern) {
  for (const text of texts) {
    const match = pattern.exec(text);
    if (match !== null) {
      return match[1];
    }
  }
  return undefined;
}

/**
 * Whether a step's inputs are exactly the expected ones, with no extra input.
 *
 * @param {unknown} inputs - The step's `with` block.
 * @param {Record<string, unknown>} expected - The pinned inputs.
 * @returns {boolean} Whether they match.
 */
function hasExactInputs(inputs, expected) {
  const actual = Object.entries(inputs ?? {});
  return (
    actual.length === Object.keys(expected).length &&
    actual.every(([key, value]) => Object.hasOwn(expected, key) && expected[key] === value)
  );
}

/**
 * Asserts that a refresh job uses no action beyond checkout and artifact
 * download, each with its pinned inputs: any other action, local or not, may
 * start Node.
 *
 * @param {string} where - The job, for the message.
 * @param {any} job - The parsed job.
 */
function checkPlainActions(where, job) {
  for (const step of jobStepList(job)) {
    if (step?.uses === undefined) {
      continue;
    }
    const ref = usesRef(step.uses);
    if (!PLAIN_ACTION.test(ref)) {
      check(
        'refresh split',
        false,
        `${where} may use only actions/checkout and actions/download-artifact, not ${step.uses}`,
      );
      continue;
    }
    const action = ref.slice(0, ref.indexOf('@'));
    const expected = PLAIN_ACTION_INPUTS.get(action) ?? {};
    const pinned = Object.entries(expected)
      .map(([key, value]) => `${key}: ${value}`)
      .join(', ');
    check(
      'refresh split',
      hasExactInputs(step.with, expected),
      `${where} must pass ${action} exactly ${pinned}`,
    );
  }
}

/**
 * Asserts that the refresh job's installs skip dependency install scripts:
 * the switch is set for the whole job and nothing turns it back off.
 *
 * @param {any} doc - The parsed workflow.
 * @param {any} job - The refresh job.
 */
function checkRefreshInstall(doc, job) {
  const where = `${REFRESH_WORKFLOW} job refresh`;
  check(
    'refresh split',
    String(job?.env?.npm_config_ignore_scripts) === 'true',
    `${where} must set npm_config_ignore_scripts: 'true' for the whole job`,
  );
  const envs = [doc?.env, job?.env, ...jobStepList(job).map((step) => step?.env)];
  const overrides = envs
    .flatMap((env) => Object.entries(env ?? {}))
    .filter(([key, value]) => /^npm_config_ignore[-_]scripts$/iu.test(key) && `${value}` !== 'true')
    .map(([key, value]) => `${key}: ${value}`);
  const switches = jobStepList(job)
    .flatMap((step) => [
      ...String(step?.run ?? '').matchAll(
        /(?:--)?ignore[-_]scripts(?:[ \t]+(["']?)false\1(?![\w-])|\S*)/giu,
      ),
    ])
    .map((match) => match[0])
    .filter((flag) => flag !== '--ignore-scripts');
  const found = [...overrides, ...switches];
  check(
    'refresh split',
    found.length === 0,
    `${where} turns install scripts back on: ${found.join(', ')}`,
  );
}

/** The patch every refresh check step reads, under strict shell options. */
const PATCH_START = ['set -euo pipefail', 'patch="$RUNNER_TEMP/refresh/refresh.patch"'];

/**
 * The guard verify and push both run before applying: no mode change, rename
 * or binary file, and exactly the two package files.
 */
const PATCH_GUARD = [
  'numstat="$(git apply --numstat "$patch")"',
  'if [ -n "$(git apply --summary "$patch")" ]; then',
  'echo "::error::The refresh patch must not change a mode or make a rename"',
  'git apply --summary "$patch"',
  'exit 1',
  'fi',
  String.raw`if printf '%s\n' "$numstat" | awk '$1 == "-" || $2 == "-" { found = 1 } END { exit !found }'; then`,
  'echo "::error::The refresh patch must not contain a binary file"',
  'exit 1',
  'fi',
  String.raw`paths="$(printf '%s\n' "$numstat" | cut -f3- | LC_ALL=C sort -u | tr '\n' ' ')"`,
  'if [ "$paths" != "package-lock.json package.json " ]; then',
  'echo "::error::The refresh patch must touch exactly package.json and package-lock.json"',
  String.raw`printf '%s\n' "$paths"`,
  'exit 1',
  'fi',
];

/**
 * The verify job's check step, line for line. Both checkers are copied out of
 * the tree before the patch can rewrite them, and the checksum push trusts is
 * published only after both copies pass.
 */
const VERIFY_SCRIPT = [
  ...PATCH_START,
  ...PATCH_GUARD,
  'tools="$(mktemp -d)"',
  'cp scripts/check-refresh-diff.mjs "$tools/checker.mjs"',
  'cp scripts/lint-lockfile.mjs "$tools/lockfile.mjs"',
  'git apply --check "$patch"',
  'git apply "$patch"',
  'node "$tools/checker.mjs"',
  'node "$tools/lockfile.mjs" --registry',
  String.raw`echo "patchSha=$(sha256sum "$patch" | cut -d' ' -f1)" >> "$GITHUB_OUTPUT"`,
];

/**
 * The push job's apply step, line for line: the patch must match verify's
 * checksum before the guard reads it, and only the two package files, as
 * regular text files, may be staged.
 */
const PUSH_APPLY_SCRIPT = [
  ...PATCH_START,
  'if [ -z "$EXPECTED" ]; then',
  'echo "::error::The verify job did not publish a patch checksum"',
  'exit 1',
  'fi',
  'echo "$EXPECTED  $patch" | sha256sum -c -',
  ...PATCH_GUARD,
  'git apply --check "$patch"',
  'git apply "$patch"',
  String.raw`status="$(git status --porcelain --untracked-files=all -z | tr '\0' '\n')"`,
  String.raw`changed="$(printf '%s\n' "$status" | sed 's/^...//' | LC_ALL=C sort -u | tr '\n' ' ')"`,
  'if [ "$changed" != "package-lock.json package.json " ]; then',
  'echo "::error::The applied refresh changed an unexpected file"',
  String.raw`printf '%s\n' "$status"`,
  'exit 1',
  'fi',
  'if [ -n "$(git diff --summary)" ]; then',
  'echo "::error::The applied refresh changed a file mode or made a rename"',
  'git diff --summary',
  'exit 1',
  'fi',
  'git add package.json package-lock.json',
  'raw="$(git diff --cached --raw)"',
  String.raw`if [ "$(printf '%s\n' "$raw" | wc -l)" -ne 2 ] || printf '%s\n' "$raw" | grep -qv '^:100644 100644 '; then`,
  'echo "::error::Both refreshed files must remain regular 100644 text files"',
  String.raw`printf '%s\n' "$raw"`,
  'exit 1',
  'fi',
  String.raw`if git diff --cached --numstat | awk '$1 == "-" || $2 == "-" { found = 1 } END { exit !found }'; then`,
  'echo "::error::The staged refresh must not contain a binary file"',
  'exit 1',
  'fi',
];

/** The checksum verify publishes, as a job that applies the patch reads it. */
const VERIFIED_SHA = '${{ needs.verify.outputs.patchSha }}';

/** The words of git's subcommands that apply a patch. */
const APPLY_WORD = /(?<![\w-])(?:apply|am)(?![\w-])/u;

/** The downloaded patch, by the runner folder it sits in or its file name. */
const PATCH_PATH = /runner[._]temp|refresh\.patch/iu;

/** The line that turns git hooks off for the rest of the job. */
const HOOKS_OFF = 'git config core.hooksPath /dev/null';

/** The git word, wherever a command may start with it. */
const GIT_WORD = /(?<![\w-])git(?![\w-])/gu;

/** The git subcommands that never run a hook. */
const HOOKLESS_GIT = new Set(['add', 'apply', 'config', 'diff', 'status']);

/**
 * Whether a shell line may apply a patch: it names git and an apply word
 * anywhere, so an option, a quote or extra spacing between them still counts.
 *
 * @param {string} line - One shell line.
 * @returns {boolean} Whether it may apply a patch.
 */
function mayApply(line) {
  return line.search(GIT_WORD) >= 0 && APPLY_WORD.test(line);
}

/**
 * Whether a shell line may apply or read the downloaded patch, through git or
 * any other tool.
 *
 * @param {string} line - One shell line.
 * @returns {boolean} Whether it may touch the patch.
 */
function mayTouchPatch(line) {
  return mayApply(line) || PATCH_PATH.test(line);
}

/**
 * Whether a shell line may run a git command that can fire a hook. Each git
 * call's first word must be a hookless subcommand; an option, a quote or
 * anything else the scan cannot read counts as a call that can.
 *
 * @param {string} line - One shell line.
 * @returns {boolean} Whether it may run a hook.
 */
function mayRunHook(line) {
  return [...line.matchAll(GIT_WORD)].some(
    (match) =>
      !HOOKLESS_GIT.has(
        line
          .slice(match.index + match[0].length)
          .trim()
          .split(/\s/u)[0],
      ),
  );
}

/**
 * A step's shell lines, trimmed and without blank lines but otherwise as
 * written: a pinned script must match its quoting and spacing exactly.
 *
 * @param {any} step - The parsed step.
 * @returns {string[]} Its lines, or none when it runs no shell.
 */
function scriptLines(step) {
  return typeof step?.run === 'string'
    ? step.run
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line !== '')
    : [];
}

/**
 * Where a step's shell body first departs from a pinned script.
 *
 * @param {any} step - The parsed step.
 * @param {string[]} script - The pinned lines.
 * @returns {string | undefined} The first difference, or `undefined` when the
 *   body is exactly the script.
 */
function scriptDifference(step, script) {
  const lines = scriptLines(step);
  const at = script.findIndex((line, index) => lines[index] !== line);
  if (at >= 0) {
    return `line ${at + 1} must be ${JSON.stringify(script[at])}, found ${JSON.stringify(lines[at] ?? null)}`;
  }
  return lines.length > script.length
    ? `line ${script.length + 1} ${JSON.stringify(lines[script.length])} is extra`
    : undefined;
}

/**
 * Whether a step always runs, in the default bash at the checkout root, and
 * fails its job when it fails.
 *
 * @param {any} doc - The parsed workflow.
 * @param {any} job - The parsed job.
 * @param {any} step - The parsed step.
 * @returns {boolean} Whether nothing skips it, swallows its failure, swaps its
 *   shell or moves it to another folder, where its relative paths would read
 *   other files.
 */
function runsStrictly(doc, job, step) {
  return (
    step?.if === undefined &&
    step?.['continue-on-error'] === undefined &&
    [step, job?.defaults?.run, doc?.defaults?.run].every(
      (scope) => scope?.shell === undefined && scope?.['working-directory'] === undefined,
    )
  );
}

/**
 * Asserts that the verify job checks the patch with the base commit's own
 * checkers and installs nothing, so no refreshed code can vouch for itself.
 *
 * @param {any} doc - The parsed workflow.
 * @param {any} job - The verify job.
 */
function checkRefreshVerify(doc, job) {
  const rule = 'refresh split';
  const where = `${REFRESH_WORKFLOW} job verify`;
  const command = firstCommand(commandTexts(doc, job), INSTALL_COMMAND);
  check(
    rule,
    command === undefined,
    `${where} runs ${command}, which loads the refreshed dependencies`,
  );
  checkPlainActions(where, job);
  const runs = jobStepList(job).filter((step) => step?.run !== undefined);
  check(rule, runs.length === 1, `${where} must run its checks in exactly one step`);
  const [step] = runs;
  const difference = scriptDifference(step, VERIFY_SCRIPT);
  check(
    rule,
    difference === undefined,
    `${where} must run exactly the reviewed check script: ${difference}`,
  );
  check(
    rule,
    runsStrictly(doc, job, step),
    `${where} must run its check step unconditionally, in bash, at the checkout root, and fail when it fails`,
  );
  check(
    rule,
    typeof step?.id === 'string' &&
      job?.outputs?.patchSha === `\${{ steps.${step.id}.outputs.patchSha }}`,
    `${where} must publish patchSha from its check step`,
  );
}

/**
 * Asserts that a job holding write access or a secret applies or reads the
 * patch only once verify has passed it, and only through the pinned apply
 * script, which checks it against verify's checksum first.
 *
 * @param {any} doc - The parsed workflow.
 * @param {string} where - The job, for the message.
 * @param {any} job - The parsed job.
 */
function checkVerifiedApply(doc, where, job) {
  const rule = 'refresh split';
  for (const step of jobStepList(job)) {
    if (!scriptLines(step).some((line) => mayTouchPatch(line))) {
      continue;
    }
    check(rule, needsOf(job).includes('verify'), `${where} applies the patch and must need verify`);
    check(
      rule,
      step.env?.EXPECTED === VERIFIED_SHA,
      `${where} must take EXPECTED from verify's patchSha`,
    );
    const difference = scriptDifference(step, PUSH_APPLY_SCRIPT);
    check(
      rule,
      difference === undefined,
      `${where} must apply the patch with exactly the reviewed script: ${difference}`,
    );
    check(
      rule,
      runsStrictly(doc, job, step),
      `${where} must run its apply step unconditionally, in bash, at the checkout root, and fail when it fails`,
    );
  }
}

/**
 * Asserts that a job holding write access or a secret turns git hooks off
 * before any git command that can run one, since a hook could start Node, and
 * that no line points them anywhere else. Each step turns them off itself: an
 * earlier step can be skipped by its condition, so it proves nothing.
 *
 * @param {string} where - The job, for the message.
 * @param {any} job - The parsed job.
 */
function checkHooksOff(where, job) {
  const rule = 'refresh split';
  for (const step of jobStepList(job)) {
    let off = false;
    for (const line of scriptLines(step)) {
      if (/hookspath/iu.test(line)) {
        check(rule, line === HOOKS_OFF, `${where} must point git hooks only at /dev/null: ${line}`);
        off ||= line === HOOKS_OFF;
      } else if (mayRunHook(line)) {
        check(rule, off, `${where} must disable git hooks in the same step before it runs ${line}`);
      }
    }
  }
}

/**
 * Asserts the SDK refresh's split. The refreshed dependencies are unreviewed
 * code, so only read-only jobs may start Node: the refresh job installs and
 * tests them with install scripts off, and the verify job re-checks the patch
 * with the base commit's checkers. A job holding write access or a secret runs
 * no Node or package manager, calls no workflow, and uses only checkout and
 * artifact download; the push job applies only the patch verify checksummed.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - Every workflow.
 */
function checkRefreshSplit(workflows) {
  const rule = 'refresh split';
  const doc = workflows.get(REFRESH_WORKFLOW)?.doc;
  const jobs = new Map(jobsOf(doc));
  for (const id of ['refresh', 'verify']) {
    const job = jobs.get(id);
    check(
      rule,
      job !== undefined && !holdsPrivilege(job, doc),
      `${REFRESH_WORKFLOW} job ${id} must exist and hold no write access, Environment or secret`,
    );
  }
  for (const [id, job] of jobs) {
    if (!holdsPrivilege(job, doc)) {
      continue;
    }
    const where = `${REFRESH_WORKFLOW} job ${id}`;
    check(
      rule,
      job.uses === undefined,
      `${where} holds write access or a secret and calls ${job.uses}`,
    );
    const command = firstCommand(commandTexts(doc, job), NODE_COMMAND);
    check(
      rule,
      command === undefined,
      `${where} holds write access or a secret and runs ${command}`,
    );
    checkPlainActions(where, job);
    checkVerifiedApply(doc, where, job);
    checkHooksOff(where, job);
  }
  check(
    rule,
    jobStepList(jobs.get('push')).some((step) => scriptLines(step).some((line) => mayApply(line))),
    `${REFRESH_WORKFLOW} job push must apply the patch in a step`,
  );
  checkRefreshInstall(doc, jobs.get('refresh'));
  checkRefreshVerify(doc, jobs.get('verify'));
}

/**
 * Runs every release rule against the real tree or an injected fixture.
 *
 * The rule functions close over the module-level {@link failures} and
 * {@link currentSources}, so this helper saves and restores them. That keeps
 * the CLI behavior identical while letting a fixture supply workflow maps and
 * script text.
 *
 * @param {{
 *   workflows?: Map<string, { text: string, doc: any }>,
 *   actions?: Map<string, any>,
 *   sources?: Map<string, string> | null,
 *   external?: boolean,
 * }} [input] - Fixture inputs; omitted to use the real tree.
 * @returns {string[]} Failures, each prefixed with its rule name.
 */
export function collectReleaseFailures({
  workflows = loadWorkflows(),
  actions = loadActions(),
  sources = null,
  external = true,
} = {}) {
  const savedFailures = failures.slice();
  const savedSources = currentSources;
  failures.length = 0;
  currentSources = sources;
  try {
    checkNames(workflows, actions);
    checkEasCli(workflows, actions);
    checkEnvSanitizer(workflows);
    checkApkIdentity(workflows);
    checkUpdatesUrl(workflows);
    checkReleaseNamespace(workflows, actions);
    checkPrivilegedJobs(workflows);
    if (external) {
      checkChannel(workflows);
    }
    checkProvenance(workflows);
    checkReleaseTooling(workflows, actions);
    checkToken(workflows, actions);
    checkIsolation(workflows);
    checkOrchestration(workflows);
    checkAssetSafety(workflows, actions);
    checkUpdateLookup(workflows);
    checkBuildHygiene();
    checkSignatureProfile(workflows);
    checkSecretBoundary(workflows);
    checkSecretDelivery(workflows);
    checkPrivilegedCache(workflows, actions);
    checkActionPaths(workflows, actions);
    checkRefreshSplit(workflows);
    return failures.slice();
  } finally {
    currentSources = savedSources;
    failures.length = 0;
    failures.push(...savedFailures);
  }
}

/**
 * Replaces text in one workflow and re-parses it. A fixture must update both
 * `text` and `doc`; several rules read the raw text.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - The fixture map.
 * @param {string} name - The workflow file name.
 * @param {string} from - Text to replace.
 * @param {string} to - Replacement text.
 * @returns {void}
 */
function replaceInWorkflow(workflows, name, from, to) {
  const entry = workflows.get(name);
  if (entry === undefined) {
    throw new Error(`fixture is missing ${name}`);
  }
  const text = entry.text.replaceAll(from, to);
  if (text === entry.text) {
    throw new Error(`fixture did not find ${JSON.stringify(from)} in ${name}`);
  }
  workflows.set(name, { text, doc: parse(text) });
}

/**
 * Moves one step of the SMS build job after another step.
 *
 * The order checks are conjuncts; only a fixture that moves a single real step
 * proves the conjunct is not dead. Re-serializing keeps the fixture readable
 * and lets the rule read the same parsed shape production uses.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - The fixture map.
 * @param {(step: any) => boolean} matcher - The step to move.
 * @param {(step: any) => boolean} after - The step to move it behind.
 * @returns {void}
 */
function moveBuildStep(workflows, matcher, after) {
  const entry = workflows.get(SMS_WORKFLOW);
  if (entry === undefined) {
    throw new Error(`fixture is missing ${SMS_WORKFLOW}`);
  }
  const doc = structuredClone(entry.doc);
  const steps = doc?.jobs?.['build-apk-sms']?.steps;
  if (!Array.isArray(steps)) {
    throw new Error('fixture is missing the SMS build steps');
  }
  const index = steps.findIndex(matcher);
  if (index < 0) {
    throw new Error('fixture did not find the step to move');
  }
  const [step] = steps.splice(index, 1);
  const target = steps.findIndex(after);
  if (target < 0) {
    throw new Error('fixture did not find the step to move behind');
  }
  steps.splice(target + 1, 0, step);
  const text = stringify(doc);
  workflows.set(SMS_WORKFLOW, { text, doc: parse(text) });
}

/**
 * Moves one step between jobs in a workflow.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - The fixture map.
 * @param {string} workflow - The workflow file name.
 * @param {string} fromJob - The job to take the step from.
 * @param {string} toJob - The job to put it in.
 * @param {(step: any) => boolean} matcher - The step to move.
 * @returns {void}
 */
function moveJobStep(workflows, workflow, fromJob, toJob, matcher) {
  const entry = workflows.get(workflow);
  if (entry === undefined) {
    throw new Error(`fixture is missing ${workflow}`);
  }
  const doc = structuredClone(entry.doc);
  const fromSteps = doc?.jobs?.[fromJob]?.steps;
  const toSteps = doc?.jobs?.[toJob]?.steps;
  if (!Array.isArray(fromSteps) || !Array.isArray(toSteps)) {
    throw new Error(`fixture is missing ${fromJob} or ${toJob}`);
  }
  const index = fromSteps.findIndex(matcher);
  if (index < 0) {
    throw new Error('fixture did not find the step to move');
  }
  const [step] = fromSteps.splice(index, 1);
  toSteps.push(step);
  const text = stringify(doc);
  workflows.set(workflow, { text, doc: parse(text) });
}

/**
 * Edits a cloned workflow document and re-serializes it.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - The fixture map.
 * @param {string} workflow - The workflow file name.
 * @param {(doc: any) => void} edit - Mutates the cloned document.
 * @returns {void}
 */
function editWorkflow(workflows, workflow, edit) {
  const entry = workflows.get(workflow);
  if (entry === undefined) {
    throw new Error(`fixture is missing ${workflow}`);
  }
  const doc = structuredClone(entry.doc);
  edit(doc);
  const text = stringify(doc);
  workflows.set(workflow, { text, doc: parse(text) });
}

/**
 * Adds a job that runs the shared Node setup with its cache left on.
 *
 * @param {Map<string, { text: string, doc: any }>} workflows - The fixture map.
 * @param {Record<string, unknown>} privilege - The job keys that grant privilege.
 * @param {Record<string, string>} [workflowEnv] - Env to add at workflow level.
 * @returns {void}
 */
function addCachedJob(workflows, privilege, workflowEnv = {}) {
  editWorkflow(workflows, 'ci.yml', (doc) => {
    doc.env = { ...(doc.env ?? {}), ...workflowEnv };
    doc.jobs.decoy = {
      'runs-on': 'ubuntu-latest',
      permissions: { contents: 'read' },
      ...privilege,
      steps: [{ uses: './.github/actions/setup-node' }],
    };
  });
}

/**
 * The parsed `actions/setup-node` step of the shared Node setup action.
 *
 * @param {Map<string, any>} actions - The fixture action map.
 * @returns {any} The step, for a fixture to mutate in place.
 */
function nodeSetupStep(actions) {
  const step = (actions.get(NODE_ACTION)?.runs?.steps ?? []).find((candidate) =>
    String(candidate.uses ?? '').startsWith('actions/setup-node@'),
  );
  if (step === undefined) {
    throw new Error(`fixture is missing the ${NODE_ACTION} setup step`);
  }
  return step;
}

/** The shared Node setup step with its npm cache turned off. */
const CACHE_OFF =
  "        uses: ./.github/actions/setup-node\n        with:\n          cache: 'false'\n";

/** The same step with the cache left at its default. */
const CACHE_ON = '        uses: ./.github/actions/setup-node\n';

/**
 * Declarative fixture table. Each case mutates a cloned tree and must add a
 * failure the real tree does not have. It runs on every `check:release`, so a
 * fixture cannot rot silently.
 *
 * @type {Array<{ name: string, rule: string, message: RegExp, mutate: (workflows: Map<string, { text: string, doc: any }>, actions: Map<string, any>, sources: Map<string, string>) => void }>}
 */
const FIXTURES = [
  {
    name: 'renamed standard APK asset',
    rule: 'names',
    message: /wrong\.apk/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, STANDARD_WORKFLOW, 'israeli-bank-importer.apk', 'wrong.apk');
    },
  },
  {
    name: 'removed standard asset constant',
    rule: 'names',
    message: /STANDARD_APK_ASSET/u,
    mutate(workflows, actions, sources) {
      const source = readText(RELEASE_CHECK);
      if (source === undefined) {
        throw new Error(`fixture is missing ${RELEASE_CHECK}`);
      }
      const mutated = source.replace('export const STANDARD_APK_ASSET', '// removed');
      if (mutated === source) {
        throw new Error(`fixture did not find STANDARD_APK_ASSET in ${RELEASE_CHECK}`);
      }
      sources.set(RELEASE_CHECK, mutated);
    },
  },
  {
    name: 'floating EAS CLI',
    rule: 'eas-pin',
    message: /latest/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        `eas-version: ${EAS_PIN}`,
        'eas-version: latest',
      );
    },
  },
  {
    name: 'ranged EAS CLI',
    rule: 'eas-pin',
    message: /\^27\.0\.0/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        `eas-version: ${EAS_PIN}`,
        'eas-version: ^27.0.0',
      );
    },
  },
  {
    name: 'EAS cache enabled',
    rule: 'eas-pin',
    message: /eas-cache/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, STANDARD_WORKFLOW, 'eas-cache: false', 'eas-cache: true');
    },
  },
  {
    name: 'missing packager',
    rule: 'eas-pin',
    message: /packager/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, STANDARD_WORKFLOW, '          packager: npm\n', '');
    },
  },
  {
    name: 'bare eas in update lookup',
    rule: 'eas-pin',
    message: /EAS_BIN/u,
    mutate(workflows, actions, sources) {
      const source = readText(FIND_MATCHING_UPDATE);
      if (source === undefined) {
        throw new Error(`fixture is missing ${FIND_MATCHING_UPDATE}`);
      }
      const mutated = source.replace('process.env.EAS_BIN', "'eas'");
      if (mutated === source) {
        throw new Error(`fixture did not find process.env.EAS_BIN in ${FIND_MATCHING_UPDATE}`);
      }
      sources.set(FIND_MATCHING_UPDATE, mutated);
    },
  },
  {
    name: 'raw EAS env file at the signer',
    rule: 'env-sanitizer',
    message: /sanitized|raw/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        'eas-production.resanitized.env',
        'eas-production.env',
      );
    },
  },
  {
    name: 'EAS inside a composite action used by a privileged job',
    rule: 'secret boundary',
    message: /must not run the EAS CLI/u,
    mutate(workflows, actions, sources) {
      const path = `${ACTIONS}/setup-node/action.yml`;
      const source = readText(path);
      if (source === undefined) {
        throw new Error(`fixture is missing ${path}`);
      }
      const mutated = source.replace(
        '    - name: Install dependencies',
        '    - name: Sneak the EAS CLI\n      shell: bash\n      run: eas whoami\n\n    - name: Install dependencies',
      );
      if (mutated === source) {
        throw new Error(`fixture did not find the install step in ${path}`);
      }
      sources.set(path, mutated);
    },
  },
  {
    name: 'EAS_BIN in a privileged job environment',
    rule: 'secret boundary',
    message: /must not run the EAS CLI/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        "          EXPO_TOKEN: ''\n",
        "          EXPO_TOKEN: ''\n          EAS_BIN: eas\n",
      );
    },
  },
  {
    name: 'pnpx runs an unpinned eas-cli',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: pnpx eas-cli@latest whoami\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'volta installs an unpinned eas-cli',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: volta install eas-cli@latest\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'bun adds an unpinned eas-cli',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: bun add -g eas-cli@latest\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'npm install with a flag before the subcommand',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: npm -g install eas-cli@latest\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'pnpm dlx with a leading flag',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: pnpm --silent dlx eas-cli@latest whoami\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'yarn global add eas-cli',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: yarn global add eas-cli@latest\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'bunx eas-cli',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: bunx eas-cli@latest whoami\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'continuation hides the eas-cli package',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: |\n          npx -y \\\n            eas-cli@latest whoami\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'a quoted "#" before a continuation hides the eas-cli package',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: |\n          npx -y 'a #' \\\n            eas-cli@latest whoami\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'a continuation inside a word hides the eas-cli package',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: |\n          npx -y eas-\\\n          cli@latest whoami\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'a quote held open across lines hides the eas-cli package',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        '      - run: |\n          npx -y "\n          " eas-cli@latest whoami\n      - if: steps.guard.outputs.run == \'true\'\n        name: Build Android APK (EAS cloud)',
      );
    },
  },
  {
    name: 'a continuation splits the opening of a parameter expansion before the eas-cli package',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: |\n          npx -y $\\\n          {X:+\n          } eas-cli@latest whoami\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'a construct split after a quoted "#" hides the eas-cli package',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: |\n          npx -y 'a #' $\\\n          [\n          1] eas-cli@latest whoami\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'a comment that ends in a backslash hides the eas-cli package behind an open quote',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: |\n          echo # \\\n          npx -y '\n          ' eas-cli@latest whoami #'\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'an array subscript inside a substitution hides the eas-cli package',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: |\n          declare -A a\n          npx -y $(a[ ) ]=1\n          ) eas-cli@latest whoami\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'a comment that ends in a backslash and a quoted "#" hide the eas-cli package',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: |\n          echo # \\\n          npx -y 'a #' $\\\n          {X:+\n          } eas-cli@latest whoami\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'an escaped backslash before a quoted command name hides the eas-cli package',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: |\n          echo \\\\\n          'npx' -y '\n          ' eas-cli@latest whoami #'\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'a process substitution inside a parameter expansion hides the eas-cli package',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: |\n          npx -y ${X:+<(echo }\n          )} eas-cli@latest whoami\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'a comment that ends in a backslash glues onto a split package runner',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: |\n          # x\\\n          np\\\n          x -y eas-cli@latest whoami\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'a continuation inside a word after a quoted "#" hides the eas-cli package',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: |\n          npx -y 'a #' eas-c\\\n          li@latest whoami\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'setup-node moved after the keystore',
    rule: 'secret boundary',
    message: /prepare before the keystore/u,
    mutate(workflows) {
      moveBuildStep(
        workflows,
        (step) => step.uses === './.github/actions/setup-node',
        (step) => step.name === 'Write the upload keystore',
      );
    },
  },
  {
    name: 'setup-android-build moved after the keystore',
    rule: 'secret boundary',
    message: /prepare before the keystore/u,
    mutate(workflows) {
      moveBuildStep(
        workflows,
        (step) => step.uses === './.github/actions/setup-android-build',
        (step) => step.name === 'Write the upload keystore',
      );
    },
  },
  {
    name: 're-sanitize moved after the keystore',
    rule: 'secret boundary',
    message: /prepare before the keystore/u,
    mutate(workflows) {
      moveBuildStep(
        workflows,
        (step) => typeof step.run === 'string' && step.run.includes('scripts/eas-env.mjs'),
        (step) => step.name === 'Write the upload keystore',
      );
    },
  },
  {
    name: 'reference download moved after the keystore',
    rule: 'secret boundary',
    message: /prepare before the keystore/u,
    mutate(workflows) {
      moveBuildStep(
        workflows,
        (step) => step.name === 'Download the standard APK of this release',
        (step) => step.name === 'Write the upload keystore',
      );
    },
  },
  {
    name: 'keystore moved after the build',
    rule: 'secret boundary',
    message: /prepare before the keystore/u,
    mutate(workflows) {
      moveBuildStep(
        workflows,
        (step) => step.name === 'Write the upload keystore',
        (step) => step.name === 'Build the SMS APK (Gradle on this runner)',
      );
    },
  },
  {
    name: 'keystore written before the build setup',
    rule: 'secret boundary',
    message: /prepare before the keystore/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '      - uses: ./.github/actions/setup-node\n',
        '      - name: Write the upload keystore\n        run: echo early\n      - uses: ./.github/actions/setup-node\n',
      );
    },
  },
  {
    name: 'cleanup moved before the build',
    rule: 'secret boundary',
    message: /clean up after the build/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '      - name: Build the SMS APK (Gradle on this runner)\n',
        '      - name: Remove the build credentials\n        run: echo early\n      - name: Build the SMS APK (Gradle on this runner)\n',
      );
    },
  },
  {
    name: 'cleanup loses the exact keystore path',
    rule: 'secret boundary',
    message: /pinned cleanup/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '"$RUNNER_TEMP/upload.keystore"',
        'upload.keystore',
      );
    },
  },
  {
    name: 'secret env keeps a signing password',
    rule: 'secret boundary',
    message: /both signing passwords/u,
    mutate(workflows, actions, sources) {
      const source = readText(SMS_BUILD_SCRIPT);
      if (source === undefined) {
        throw new Error(`fixture is missing ${SMS_BUILD_SCRIPT}`);
      }
      const mutated = source.replace(
        "'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_PASSWORD', 'EXPO_TOKEN'",
        "'ANDROID_KEYSTORE_PASSWORD', 'EXPO_TOKEN'",
      );
      if (mutated === source) {
        throw new Error('fixture did not find SECRET_ENV');
      }
      sources.set(SMS_BUILD_SCRIPT, mutated);
    },
  },
  {
    name: 'runtime is not written to GITHUB_OUTPUT',
    rule: 'secret boundary',
    message: /write its verified runtime/u,
    mutate(workflows, actions, sources) {
      const source = readText(SMS_BUILD_SCRIPT);
      if (source === undefined) {
        throw new Error(`fixture is missing ${SMS_BUILD_SCRIPT}`);
      }
      const mutated = source.replace('appendFileSync(output,', '// removed');
      if (mutated === source) {
        throw new Error('fixture did not find the runtime write');
      }
      sources.set(SMS_BUILD_SCRIPT, mutated);
    },
  },
  {
    name: 'apksigner keeps a release credential',
    rule: 'secret boundary',
    message: /remove every release credential/u,
    mutate(workflows, actions, sources) {
      const source = readText(APK_SIGNATURE_CHECK);
      if (source === undefined) {
        throw new Error(`fixture is missing ${APK_SIGNATURE_CHECK}`);
      }
      const mutated = source.replace("    'ANDROID_KEY_PASSWORD',\n", '');
      if (mutated === source) {
        throw new Error('fixture did not find the credential list');
      }
      sources.set(APK_SIGNATURE_CHECK, mutated);
    },
  },
  {
    name: 'keystore permissions widened after umask',
    rule: 'secret boundary',
    message: /pinned, with the write right after umask 077/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '          umask 077\n',
        '          umask 077\n          umask 022\n',
      );
    },
  },
  {
    name: 'signing step runs an extra command',
    rule: 'secret boundary',
    message: /invoke only Node from the pulled environment/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '            --out israeli-bank-importer.sms.apk\n',
        '            --out israeli-bank-importer.sms.apk\n          env > "$GITHUB_STEP_SUMMARY"\n',
      );
    },
  },
  {
    name: 'cleanup leaves the pulled EAS env',
    rule: 'secret boundary',
    message: /should always remove the key/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, SMS_WORKFLOW, '          rm -rf .eas/.env\n', '');
    },
  },
  {
    name: 'npx -y eas-cli outside the pinned action',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: npx -y eas-cli@latest whoami\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'eas-cli installed with a trailing flag',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: npm install eas-cli@latest -g\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'eas-cli inside a composite action',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows, actions, sources) {
      const path = `${ACTIONS}/setup-node/action.yml`;
      const source = readText(path);
      if (source === undefined) {
        throw new Error(`fixture is missing ${path}`);
      }
      const mutated = source.replace(
        '    - name: Install dependencies',
        '    - name: Install an unpinned CLI\n      shell: bash\n      run: npx eas-cli@latest whoami\n\n    - name: Install dependencies',
      );
      if (mutated === source) {
        throw new Error(`fixture did not find the install step in ${path}`);
      }
      sources.set(path, mutated);
    },
  },
  {
    name: 'EAS_BIN at the job level of a privileged job',
    rule: 'secret boundary',
    message: /must not run the EAS CLI/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '    name: Verify & attach SMS APK\n',
        '    name: Verify & attach SMS APK\n    env:\n      EAS_BIN: /usr/local/bin/eas\n',
      );
    },
  },
  {
    name: 'SMS build does not publish the APK digest',
    rule: 'secret boundary',
    message: /publish the built APK digest/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '      sha256: ${{ steps.digest.outputs.sha256 }}\n',
        '',
      );
    },
  },
  {
    name: 'unpinned eas-cli outside the pinned action',
    rule: 'eas-pin',
    message: /must not install eas-cli/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
        "      - run: npx --yes eas-cli@latest whoami\n      - if: steps.guard.outputs.run == 'true'\n        name: Build Android APK (EAS cloud)",
      );
    },
  },
  {
    name: 'SMS APK digest not bound to the build',
    rule: 'apk-identity',
    message: /downloaded SMS APK digest/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '          EXPECTED: ${{ needs.build-apk-sms.outputs.sha256 }}\n',
        '',
      );
    },
  },
  {
    name: 'build-apk-sms job if changed',
    rule: 'apk-identity',
    message: /build-apk-sms job should keep its pinned if/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        "    if: needs.prepare.outputs.run == 'true'\n",
        '    if: always()\n',
      );
    },
  },
  {
    name: 'build-apk-sms job allowed to fail',
    rule: 'apk-identity',
    message: /build-apk-sms job should keep its pinned if/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '  build-apk-sms:\n    name: Build & sign SMS APK\n',
        '  build-apk-sms:\n    name: Build & sign SMS APK\n    continue-on-error: true\n',
      );
    },
  },
  {
    name: 'build-apk job allowed to fail',
    rule: 'apk-identity',
    message: /build job should not be conditional or allowed to fail/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '  build-apk:\n    name: Build Android APK\n',
        '  build-apk:\n    name: Build Android APK\n    continue-on-error: true\n',
      );
    },
  },
  {
    name: 'build-apk job skipped',
    rule: 'apk-identity',
    message: /build job should not be conditional or allowed to fail/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '  build-apk:\n    name: Build Android APK\n',
        '  build-apk:\n    name: Build Android APK\n    if: false\n',
      );
    },
  },
  {
    name: 'verify-update job if changed',
    rule: 'apk-identity',
    message: /verify-update job should keep its pinned if/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        "    if: needs.build-apk-sms.outputs.run == 'true'\n",
        '    if: always()\n',
      );
    },
  },
  {
    name: 'publish job allowed to fail',
    rule: 'apk-identity',
    message: /publish job should keep its pinned if/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '  publish:\n    name: Verify & attach SMS APK\n',
        '  publish:\n    name: Verify & attach SMS APK\n    continue-on-error: true\n',
      );
    },
  },
  {
    name: 'standard-present moved out of publish',
    rule: 'asset safety',
    message: /exactly one standard-present check/u,
    mutate(workflows) {
      moveJobStep(
        workflows,
        STANDARD_WORKFLOW,
        'publish-apk',
        'build-apk',
        (step) => step.name === 'Check the standard APK is present',
      );
    },
  },
  {
    name: 'decoy id without the present step name',
    rule: 'asset safety',
    message: /exactly one standard-present check/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '      - name: Check the standard APK is present\n        id: standard-present\n',
        '      - name: Decoy present check\n        id: standard-present\n        run: echo present=true >> "$GITHUB_OUTPUT"\n      - name: Check the standard APK is present\n',
      );
    },
  },
  {
    name: 'decoy standard-present id',
    rule: 'asset safety',
    message: /exactly one standard-present check/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '      - name: Check the standard APK is present\n',
        '      - name: Check the standard APK is present\n        id: standard-present\n        run: echo present=true\n      - name: Check the standard APK is present\n',
      );
    },
  },
  {
    name: 'standard verifier moved out of publish',
    rule: 'apk-identity',
    message: /verify the APK identity/u,
    mutate(workflows) {
      moveJobStep(
        workflows,
        STANDARD_WORKFLOW,
        'publish-apk',
        'build-apk',
        (step) => step.name === 'Verify the standard APK identity',
      );
    },
  },
  {
    name: 'standard anchor moved out of publish',
    rule: 'apk-identity',
    message: /resolve a previous-release/u,
    mutate(workflows) {
      moveJobStep(
        workflows,
        STANDARD_WORKFLOW,
        'publish-apk',
        'build-apk',
        (step) => step.name === 'Download the previous release anchor',
      );
    },
  },
  {
    name: 'standard upload from the wrong directory',
    rule: 'apk-identity',
    message: /upload the verified APK/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        'cd "$RUNNER_TEMP/release-apk"',
        'cd "$RUNNER_TEMP"',
      );
    },
  },
  {
    name: 'SMS upload from the wrong directory',
    rule: 'apk-identity',
    message: /upload the digest-checked SMS APK/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, SMS_WORKFLOW, 'cd "$RUNNER_TEMP/sms-apk"', 'cd "$RUNNER_TEMP"');
    },
  },
  {
    name: 'standard attach renamed with if',
    rule: 'apk-identity',
    message: /withdraw and upload must not be conditional/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '      - name: Attach APK to the GitHub Release\n',
        '      - name: Upload the APK\n        if: always()\n',
      );
    },
  },
  {
    name: 'standard attach allowed to fail',
    rule: 'apk-identity',
    message: /withdraw and upload must not be conditional/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '      - name: Attach APK to the GitHub Release\n',
        '      - name: Attach APK to the GitHub Release\n        continue-on-error: true\n',
      );
    },
  },
  {
    name: 'SMS attach allowed to fail',
    rule: 'apk-identity',
    message: /upload must not be conditional/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '      - name: Attach the SMS APK to the GitHub Release\n',
        '      - name: Attach the SMS APK to the GitHub Release\n        continue-on-error: true\n',
      );
    },
  },
  {
    name: 'update lookup skipped with if false',
    rule: 'secret boundary',
    message: /update lookup must not be skipped/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '      - name: Check the matching update serves production-sms\n',
        '      - name: Check the matching update serves production-sms\n        if: false\n',
      );
    },
  },
  {
    name: 'verify-update job allowed to fail',
    rule: 'apk-identity',
    message: /verify-update job should keep its pinned if/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '  verify-update:\n    name: Verify the production-sms update\n',
        '  verify-update:\n    name: Verify the production-sms update\n    continue-on-error: true\n',
      );
    },
  },
  {
    name: 'standard publish job allowed to fail',
    rule: 'apk-identity',
    message: /publish job should run only for a built APK and not be allowed to fail/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '  publish-apk:\n',
        '  publish-apk:\n    continue-on-error: true\n',
      );
    },
  },
  {
    name: 'EAS action inside a composite',
    rule: 'eas-pin',
    message: /must not use the EAS action inside a composite/u,
    mutate(workflows, actions, sources) {
      const path = `${ACTIONS}/setup-node/action.yml`;
      const source = readText(path);
      if (source === undefined) {
        throw new Error(`fixture is missing ${path}`);
      }
      const mutated = source.replace(
        '    - name: Install dependencies',
        '    - uses: expo/expo-github-action@5273c2136bd09c2a341fe3340d3e767ce5a13015\n      with:\n        eas-version: latest\n\n    - name: Install dependencies',
      );
      if (mutated === source) {
        throw new Error(`fixture did not find the install step in ${path}`);
      }
      sources.set(path, mutated);
    },
  },
  {
    name: 'digest step skipped with if false',
    rule: 'apk-identity',
    message: /digest comparison must not be skipped/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '      - name: Check the SMS APK matches the built digest\n',
        '      - name: Check the SMS APK matches the built digest\n        if: false\n',
      );
    },
  },
  {
    name: 'standard verifier skipped with if false',
    rule: 'apk-identity',
    message: /verifier must not be skipped or allowed to fail/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '      - name: Verify the standard APK identity\n',
        '      - name: Verify the standard APK identity\n        if: false\n',
      );
    },
  },
  {
    name: 'digest step uses an expression to fail open',
    rule: 'apk-identity',
    message: /digest comparison must not be skipped/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '      - name: Check the SMS APK matches the built digest\n',
        '      - name: Check the SMS APK matches the built digest\n        continue-on-error: ${{ true }}\n',
      );
    },
  },
  {
    name: 'SMS verifier ignores failure with || true',
    rule: 'apk-identity',
    message: /pinned command with the standard APK anchor/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        'node scripts/verify-standard-apk.mjs',
        'node scripts/verify-standard-apk.mjs || true',
      );
    },
  },
  {
    name: 'SMS verifier repeats the anchor',
    rule: 'apk-identity',
    message: /pinned command with the standard APK anchor/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '--anchor "$RUNNER_TEMP/anchor/israeli-bank-importer.apk"',
        '--anchor "$RUNNER_TEMP/sms-apk/israeli-bank-importer.sms.apk" --anchor "$RUNNER_TEMP/anchor/israeli-bank-importer.apk"',
      );
    },
  },
  {
    name: 'anchor exclusion only in a comment',
    rule: 'apk-identity',
    message: /skip a release without a completed APK, and exclude the current tag/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '            if [ -z "$PREVIOUS_TAG" ] || [ "$PREVIOUS_TAG" = "$RELEASE_TAG" ]; then',
        '            # if [ -z "$PREVIOUS_TAG" ] || [ "$PREVIOUS_TAG" = "$RELEASE_TAG" ]; then\n            if [ -z "$PREVIOUS_TAG" ]; then',
      );
    },
  },
  {
    name: 'SMS upload always runs',
    rule: 'apk-identity',
    message: /upload must not be conditional/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '      - name: Attach the SMS APK to the GitHub Release\n',
        '      - name: Attach the SMS APK to the GitHub Release\n        if: always()\n',
      );
    },
  },
  {
    name: 'standard withdraw always runs',
    rule: 'apk-identity',
    message: /withdraw and upload must not be conditional/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '      - name: Preserve and withdraw the SMS APK\n',
        '      - name: Preserve and withdraw the SMS APK\n        if: always()\n',
      );
    },
  },
  {
    name: 'SMS publish job always runs',
    rule: 'apk-identity',
    message: /publish job should keep its pinned if/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        "    if: needs.build-apk-sms.outputs.run == 'true'\n",
        '    if: always()\n',
      );
    },
  },
  {
    name: 'update lookup allowed to fail',
    rule: 'secret boundary',
    message: /update lookup must not be skipped or allowed to fail/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '      - name: Check the matching update serves production-sms\n',
        '      - name: Check the matching update serves production-sms\n        continue-on-error: true\n',
      );
    },
  },
  {
    name: 'case-variant EAS action in a privileged job',
    rule: 'secret boundary',
    message: /privileged and must not run the EAS CLI/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '      - name: Verify the SMS APK identity\n',
        '      - uses: Expo/expo-github-action@5273c2136bd09c2a341fe3340d3e767ce5a13015\n      - name: Verify the SMS APK identity\n',
      );
    },
  },
  {
    name: 'case-variant EAS action in a composite used by the signer',
    rule: 'secret boundary',
    message: /privileged and must not run the EAS CLI/u,
    mutate(workflows, actions, sources) {
      const path = `${ACTIONS}/setup-node/action.yml`;
      const source = readText(path);
      if (source === undefined) {
        throw new Error(`fixture is missing ${path}`);
      }
      const mutated = source.replace(
        '    - name: Install dependencies',
        '    - uses: Expo/expo-github-action@5273c2136bd09c2a341fe3340d3e767ce5a13015\n      with:\n        eas-version: latest\n\n    - name: Install dependencies',
      );
      if (mutated === source) {
        throw new Error(`fixture did not find the install step in ${path}`);
      }
      sources.set(path, mutated);
    },
  },
  {
    name: 'digest step allowed to fail',
    rule: 'apk-identity',
    message: /digest comparison must not be skipped/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '      - name: Check the SMS APK matches the built digest\n',
        '      - name: Check the SMS APK matches the built digest\n        continue-on-error: true\n',
      );
    },
  },
  {
    name: 'SMS verifier allowed to fail',
    rule: 'apk-identity',
    message: /verifier must not be skipped or allowed to fail/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '      - name: Verify the SMS APK identity\n',
        '      - name: Verify the SMS APK identity\n        continue-on-error: true\n',
      );
    },
  },
  {
    name: 'SMS verifier skipped',
    rule: 'apk-identity',
    message: /verifier must not be skipped or allowed to fail/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '      - name: Verify the SMS APK identity\n',
        '      - name: Verify the SMS APK identity\n        if: false\n',
      );
    },
  },
  {
    name: 'SMS verifier anchors on itself',
    rule: 'apk-identity',
    message: /pinned command with the standard APK anchor/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '--anchor "$RUNNER_TEMP/anchor/israeli-bank-importer.apk"',
        '--anchor "$RUNNER_TEMP/sms-apk/israeli-bank-importer.sms.apk"',
      );
    },
  },
  {
    name: 'standard verifier allowed to fail',
    rule: 'apk-identity',
    message: /verifier must not be skipped or allowed to fail/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '      - name: Verify the standard APK identity\n',
        '      - name: Verify the standard APK identity\n        continue-on-error: true\n',
      );
    },
  },
  {
    name: 'standard verifier anchors on itself',
    rule: 'apk-identity',
    message: /pinned command with the previous release anchor/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '--anchor "$RUNNER_TEMP/anchor/israeli-bank-importer.apk"',
        '--anchor "$APK"',
      );
    },
  },
  {
    name: 'standard anchor can pick the current tag',
    rule: 'apk-identity',
    message: /skip a release without a completed APK, and exclude the current tag/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        'if [ -z "$PREVIOUS_TAG" ] || [ "$PREVIOUS_TAG" = "$RELEASE_TAG" ]; then',
        'if [ -z "$PREVIOUS_TAG" ]; then',
      );
    },
  },
  {
    name: 'case-variant EAS action escapes the pin',
    rule: 'eas-pin',
    message: /eas-version/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        'uses: expo/expo-github-action@',
        'uses: Expo/expo-github-action@',
      );
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        `eas-version: ${EAS_PIN}`,
        'eas-version: latest',
      );
    },
  },
  {
    name: 'digest mismatch no longer fails',
    rule: 'apk-identity',
    message: /pin the digest comparison/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '            echo "::error::The downloaded SMS APK does not match the digest built by build-apk-sms"\n            exit 1\n',
        '            echo "::error::The downloaded SMS APK does not match the digest built by build-apk-sms"\n            true\n',
      );
    },
  },
  {
    name: 'SMS verifier without the tag version',
    rule: 'apk-identity',
    message: /tag version/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '            --expected-version-name "$APP_VERSION"\n',
        '',
      );
    },
  },
  {
    name: 'missing APK identity verification',
    rule: 'apk-identity',
    message: /verify the APK identity/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        'node scripts/verify-standard-apk.mjs',
        'true #',
      );
    },
  },
  {
    name: 'EAS in the signing job',
    rule: 'secret boundary',
    message: /must not run the EAS CLI/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        'node --env-file=',
        'eas update:configure && node --env-file=',
      );
    },
  },
  {
    name: 'missing update URL helper',
    rule: 'updates-url',
    message: /apply the update URL/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, SMS_WORKFLOW, 'node scripts/apply-updates-url.mjs', 'true #');
    },
  },
  {
    name: 'SMS build without the update channels',
    rule: 'updates-url',
    message: /give eas\.json the channels/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, SMS_WORKFLOW, ' \\\n            --eas-json eas.json', '');
    },
  },
  {
    name: 'update config applied after the SMS build',
    rule: 'updates-url',
    message: /apply the update config before the SMS build/u,
    mutate(workflows) {
      moveBuildStep(
        workflows,
        (step) => step.name === 'Apply the validated update config',
        (step) => step.name === 'Build the SMS APK (Gradle on this runner)',
      );
    },
  },
  {
    name: 'eas.json parity check that never fails',
    rule: 'updates-url',
    message: /prove eas update:configure wrote the eas\.json/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        'if ! cmp -s eas.json',
        'if false && cmp -s eas.json',
      );
    },
  },
  {
    name: 'update config step skipped',
    rule: 'updates-url',
    message: /give eas\.json the channels/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '      - name: Apply the validated update config\n',
        '      - name: Apply the validated update config\n        if: false\n',
      );
    },
  },
  {
    name: 'update config step allowed to fail',
    rule: 'updates-url',
    message: /give eas\.json the channels/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '      - name: Apply the validated update config\n',
        '      - name: Apply the validated update config\n        continue-on-error: true\n',
      );
    },
  },
  {
    name: 'eas.json parity check allowed to fail',
    rule: 'updates-url',
    message: /prove eas update:configure wrote the eas\.json/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '        name: Check the signing build gets the same eas.json\n',
        '        name: Check the signing build gets the same eas.json\n        continue-on-error: true\n',
      );
    },
  },
  {
    name: 'eas.json parity check without the token gate',
    rule: 'updates-url',
    message: /prove eas update:configure wrote the eas\.json/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        "      - if: steps.guard.outputs.run == 'true'\n        name: Check the signing build gets the same eas.json\n",
        '      - if: always()\n        name: Check the signing build gets the same eas.json\n',
      );
    },
  },
  {
    name: 'eas.json parity check before update:configure',
    rule: 'updates-url',
    message: /prove eas update:configure wrote the eas\.json/u,
    mutate(workflows) {
      const entry = workflows.get(SMS_WORKFLOW);
      if (entry === undefined) {
        throw new Error(`fixture is missing ${SMS_WORKFLOW}`);
      }
      const doc = structuredClone(entry.doc);
      const steps = doc?.jobs?.prepare?.steps;
      const parity = steps?.findIndex(
        (step) => step.name === 'Check the signing build gets the same eas.json',
      );
      if (!Array.isArray(steps) || parity === undefined || parity < 0) {
        throw new Error('fixture did not find the eas.json parity check');
      }
      const [step] = steps.splice(parity, 1);
      const configure = steps.findIndex(
        (candidate) =>
          typeof candidate.run === 'string' && candidate.run.includes('eas update:configure'),
      );
      if (configure < 0) {
        throw new Error('fixture did not find eas update:configure');
      }
      steps.splice(configure, 0, step);
      const text = stringify(doc);
      workflows.set(SMS_WORKFLOW, { text, doc: parse(text) });
    },
  },
  {
    name: 'preview branch without the namespace',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        '--branch "preview/$BRANCH"',
        '--branch "$BRANCH"',
      );
    },
  },
  {
    name: 'preview publish that also names a channel',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        '--branch "preview/$BRANCH" --message',
        '--branch "preview/$BRANCH" --channel production --message',
      );
    },
  },
  {
    name: 'preview namespace only in comments',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, PREVIEW_WORKFLOW, '--branch "preview/$BRANCH" ', '');
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        '        run: |\n          MESSAGE=',
        '        run: |\n          # eas update --branch "preview/$BRANCH"\n          MESSAGE=',
      );
    },
  },
  {
    name: 'cleanup outside the preview namespace',
    rule: 'release namespace',
    message: /deletes an update branch outside preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        CLEANUP_WORKFLOW,
        'BRANCH: preview/${{ github.event.ref }}',
        'BRANCH: ${{ github.event.ref }}',
      );
    },
  },
  {
    name: 'cleanup deleting a named branch',
    rule: 'release namespace',
    message: /deletes an update branch outside preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        CLEANUP_WORKFLOW,
        'eas branch:delete "$BRANCH"',
        'eas branch:delete production',
      );
    },
  },
  {
    name: 'OTA publish without release-publishing',
    rule: 'release namespace',
    message: /every release-ota\.yml publish should run inside release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, OTA_WORKFLOW, '    environment: release-publishing\n', '');
    },
  },
  {
    name: 'a second OTA job without release-publishing',
    rule: 'release namespace',
    message: /every release-ota\.yml publish should run inside release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        OTA_WORKFLOW,
        '  publish-ota:\n',
        '  decoy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: eas update --channel production --non-interactive\n\n  publish-ota:\n',
      );
    },
  },
  {
    name: 'a channel publish in another workflow',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: eas update --channel production --non-interactive\n',
      );
    },
  },
  {
    name: 'preview publish moved into a script',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        'eas update --branch',
        'node scripts/publish.mjs --branch',
      );
    },
  },
  {
    name: 'OTA publish moved into a script',
    rule: 'release namespace',
    message: /every release-ota\.yml publish should run inside release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        OTA_WORKFLOW,
        'eas update --channel',
        'node scripts/publish.mjs --channel',
      );
    },
  },
  {
    name: 'OTA publish moved into a script behind a comment',
    rule: 'release namespace',
    message: /every release-ota\.yml publish should run inside release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        OTA_WORKFLOW,
        '          eas update --channel',
        '          # eas update moved into the script\n          node scripts/publish.mjs --channel',
      );
    },
  },
  {
    name: 'OTA publish moved into a script behind a trailing comment',
    rule: 'release namespace',
    message: /every release-ota\.yml publish should run inside release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        OTA_WORKFLOW,
        '          eas update --channel',
        '          : # eas update moved into the script\n          node scripts/publish.mjs --channel',
      );
    },
  },
  {
    name: 'cleanup delete moved into a script',
    rule: 'release namespace',
    message: /branch-cleanup\.yml should delete the preview update branch/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        CLEANUP_WORKFLOW,
        'eas branch:delete "$BRANCH"',
        'node scripts/delete.mjs "$BRANCH"',
      );
    },
  },
  {
    name: 'preview namespace only in an inline comment',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, PREVIEW_WORKFLOW, '--branch "preview/$BRANCH" ', '');
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        '--environment preview --non-interactive',
        '--environment preview --non-interactive # --branch "preview/$BRANCH"',
      );
    },
  },
  {
    name: 'a second preview publish without the namespace',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        '--environment preview --non-interactive',
        '--environment preview --non-interactive\n          eas update --message again --non-interactive',
      );
    },
  },
  {
    name: 'a preview publish chained to another command',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        '--environment preview --non-interactive',
        '--environment preview --non-interactive || true',
      );
    },
  },
  {
    name: 'a preview publish with a branch inside its message',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        '--branch "preview/$BRANCH" --message "${MESSAGE:-$GITHUB_SHA}"',
        '--message "x --branch "preview/$BRANCH" y"',
      );
    },
  },
  {
    name: 'a preview publish with an unknown flag',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        '--environment preview --non-interactive',
        '--environment preview --non-interactive --chan production',
      );
    },
  },
  {
    name: 'preview branch env already namespaced',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        'BRANCH: ${{ github.ref_name }}',
        'BRANCH: preview/${{ github.ref_name }}',
      );
    },
  },
  {
    name: 'a channel publish split across a continuation',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          eas \\\n            update --channel production --non-interactive\n',
      );
    },
  },
  {
    name: 'a channel publish through EAS_BIN',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: \'"$EAS_BIN" update --channel production --non-interactive\'\n',
      );
    },
  },
  {
    name: 'a channel publish with a quoted command name',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        "    runs-on: ubuntu-latest\n    steps:\n      - run: e'a's update --channel production --non-interactive\n",
      );
    },
  },
  {
    name: 'cleanup reassigning the branch first',
    rule: 'release namespace',
    message: /deletes an update branch outside preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        CLEANUP_WORKFLOW,
        'run: eas branch:delete "$BRANCH" --non-interactive',
        'run: |\n          BRANCH=production\n          eas branch:delete "$BRANCH" --non-interactive',
      );
    },
  },
  {
    name: 'a delete split across a continuation',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client deletes an update branch outside preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          eas \\\n            branch:delete production --non-interactive\n',
      );
    },
  },
  {
    name: 'preview message left open to word splitting',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        '--message "${MESSAGE:-$GITHUB_SHA}"',
        '--message ${MESSAGE:-$GITHUB_SHA}',
      );
    },
  },
  {
    name: 'preview message expanding to several words',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, PREVIEW_WORKFLOW, '"${MESSAGE:-$GITHUB_SHA}"', '"${ARGS[@]}"');
    },
  },
  {
    name: 'preview publish through an unquoted EAS_BIN',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        'eas update --branch',
        '$EAS_BIN update --branch',
      );
    },
  },
  {
    name: 'a channel publish behind an attached redirection',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: eas update>/dev/null --channel production --non-interactive\n',
      );
    },
  },
  {
    name: 'a channel publish with a redirection before its subcommand',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: eas 2>/dev/null update --channel production --non-interactive\n',
      );
    },
  },
  {
    name: 'a channel publish piped without a space',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: eas update|tee update.log\n',
      );
    },
  },
  {
    name: 'cleanup deleting production behind an attached redirection',
    rule: 'release namespace',
    message:
      /branch-cleanup\.yml job delete-update-branch deletes an update branch outside preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        CLEANUP_WORKFLOW,
        'eas branch:delete "$BRANCH"',
        'eas branch:delete>/dev/null production',
      );
    },
  },
  {
    name: 'cleanup through an unquoted EAS_BIN',
    rule: 'release namespace',
    message:
      /branch-cleanup\.yml job delete-update-branch deletes an update branch outside preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        CLEANUP_WORKFLOW,
        'eas branch:delete "$BRANCH"',
        '$EAS_BIN branch:delete "$BRANCH"',
      );
    },
  },
  {
    name: 'a delete piped without a space',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client deletes an update branch outside preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: eas branch:delete|tee delete.log\n',
      );
    },
  },
  {
    name: 'a quoted redirection sign before the command name',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: FOO=">" eas update --channel production --non-interactive\n',
      );
    },
  },
  {
    name: 'a here-string with a space before the subcommand',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: eas <<<"a b" update --channel production --non-interactive\n',
      );
    },
  },
  {
    name: 'a named descriptor redirection before the subcommand',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: eas {fd}>/dev/null update --channel production --non-interactive\n',
      );
    },
  },
  {
    name: 'a here-document marker before the subcommand',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: eas <<- EOF update --channel production --non-interactive\n',
      );
    },
  },
  {
    name: 'a process substitution before the subcommand',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: eas < <(true) update --channel production --non-interactive\n',
      );
    },
  },
  {
    name: 'a versioned package name before the subcommand',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: npx eas-cli@latest update --channel production --non-interactive\n',
      );
    },
  },
  {
    name: 'a delete behind a here-string with a space',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client deletes an update branch outside preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: eas <<<"a b" branch:delete production --non-interactive\n',
      );
    },
  },
  {
    name: 'a self-repository action reference',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client runs \$\/\.github\/actions\/setup-node, whose commands the release namespace check cannot read/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - uses: $/.github/actions/setup-node\n',
      );
    },
  },
  {
    name: 'a container action runs its own commands',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client runs docker:\/\/node:22, whose commands the release namespace check cannot read/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - uses: docker://node:22\n',
      );
    },
  },
  {
    name: 'a local action publishes from an ungated job',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a local action deletes a release branch',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client deletes an update branch outside preview\/<branch>/u,
    mutate(workflows, actions) {
      actions.set('drop-branch', {
        runs: {
          using: 'composite',
          steps: [{ run: 'eas branch:delete production --non-interactive', shell: 'bash' }],
        },
      });
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - uses: ./.github/actions/drop-branch\n',
      );
    },
  },
  {
    name: 'a local action that calls itself still has its publish judged',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows, actions) {
      actions
        .get('setup-node')
        .runs.steps.push(
          { uses: './.github/actions/setup-node' },
          { run: 'eas update --channel production --non-interactive', shell: 'bash' },
        );
    },
  },
  {
    name: 'a comment that ends in a backslash hides the next command',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ continues a line that may end in a comment, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: '# note\\\neas update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'an escaped backslash at a line end hides the next command',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'echo note\\\\\neas update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a publish that ends its step on a backslash',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas update --channel production --non-interactive \\',
        shell: 'bash',
      });
    },
  },
  {
    name: 'an EAS command line leaves a quote open onto the next',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas "--message=\n" update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a here-document delimiter that ends in a backslash hides the next command',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: "cat <\\\n<'x\\'\nx\\\neas update --channel production --non-interactive",
        shell: 'bash',
      });
    },
  },
  {
    name: 'a quote opened and closed on other lines hides an EAS subcommand',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'FOO="\n" eas "\n" update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a command substitution carries an EAS subcommand onto the next line',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'e\\\nas $(\necho update) --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a substitution inside a quote carries an EAS subcommand onto the next line',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas "$(echo "\n")" update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a backtick substitution carries a quoted EAS command onto the next line',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'e"a"s `\necho update` --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a case pattern closes a substitution that carries an EAS subcommand',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas $(case x in x)\necho update;; esac) --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a subshell inside a substitution carries an EAS subcommand onto the next line',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas $( (:)\necho update) --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'an escaped quote holds a double-quoted word open across lines',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas "\\"\n" update --channel production --non-interactive #"',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a $[ expression carries an EAS subcommand onto the next line',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas $[\n1] update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a "#" inside a word does not end an EAS command line',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas x#"\n" update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'an ANSI-C quote escapes its closing quote onto the next line',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: "eas $'\\'\n' update --channel production --non-interactive #'",
        shell: 'bash',
      });
    },
  },
  {
    name: 'a quote inside a parameter expansion holds it open across lines',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: "eas ${X:-'}'\\'\n} update --channel production --non-interactive",
        shell: 'bash',
      });
    },
  },
  {
    name: 'a quote inside a quoted parameter expansion holds it open across lines',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas "${X:-"}"\n}" update --channel production --non-interactive #"',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a "#" inside a word before a process substitution carries an EAS subcommand onto the next line',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas x#<(\n:) update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a continuation splits the EAS binary variable before a substitution',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: '"$\\\n{EAS_BIN}" $(\necho update) --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'an array subscript holds a closing parenthesis inside a substitution',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'declare -A a\neas $(a[ ) ]=1\n) update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a compound array assignment holds a closing parenthesis inside a substitution',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'declare -A a\neas $(a=( [ ) ]=1 )\n) update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a "#" inside an array subscript opens no comment',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: "declare -A a\na[ #'\n' ]=1; eas ${X:+'\n'} update --channel production --non-interactive # '",
        shell: 'bash',
      });
    },
  },
  {
    name: 'an input process substitution inside a parameter expansion holds its closing brace',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas ${X:+<(echo }\n)} update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'an output process substitution inside a parameter expansion holds its closing brace',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas ${X:+>(echo }\n)} update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'an input process substitution inside a quoted parameter expansion holds its closing brace',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas 2>"/dev/null${X:+<(echo }"\n" )}" update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'an output process substitution inside a quoted parameter expansion holds its closing brace',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas 2>"/dev/null${X:+>(echo }"\n" )}" update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a comment inside a substitution hides its closing parenthesis',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas $( # )\n) update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a comment after an operator hides a closing parenthesis',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas $(:;#)\n) update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a continuation splits the opening of a parameter expansion',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas $\\\n{X:+\n} update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a here-document delimiter that ends in a backslash hides a split EAS name',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: "cat <<'x\\'\nx\\\nea\\\ns update --channel production --non-interactive",
        shell: 'bash',
      });
    },
  },
  {
    name: 'a bash 5.3 command substitution hides a comment that closes it',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ holds a quote, substitution or here-document open across lines in a step that names EAS, which the release namespace check cannot read/u,
    mutate(workflows, actions) {
      actions.get('setup-node').runs.steps.push({
        run: 'eas ${ # }\n} update --channel production --non-interactive',
        shell: 'bash',
      });
    },
  },
  {
    name: 'a job runs a local action the namespace check cannot read',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client runs \.\/scripts\/publish, whose commands the release namespace check cannot read/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - uses: ./scripts/publish\n',
      );
    },
  },
  {
    name: 'a local JavaScript action hides its commands',
    rule: 'release namespace',
    message:
      /ci\.yml job [\w-]+ runs \.\/\.github\/actions\/setup-node, whose commands the release namespace check cannot read/u,
    mutate(workflows, actions) {
      Object.assign(actions.get('setup-node').runs, { using: 'node24', main: 'index.js' });
    },
  },
  {
    name: 'an Expo sub-action publishes the preview',
    rule: 'release namespace',
    message:
      /preview-update\.yml job publish-preview runs expo\/expo-github-action\/preview@5273c2136bd09c2a341fe3340d3e767ce5a13015, whose commands the release namespace check cannot read/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        '        run: eas update:configure --platform android --non-interactive\n',
        '        run: eas update:configure --platform android --non-interactive\n      - uses: expo/expo-github-action/preview@5273c2136bd09c2a341fe3340d3e767ce5a13015\n',
      );
    },
  },
  {
    name: 'an Expo sub-action whose path holds an @',
    rule: 'release namespace',
    message:
      /preview-update\.yml job publish-preview runs expo\/expo-github-action\/@preview@5273c2136bd09c2a341fe3340d3e767ce5a13015, whose commands the release namespace check cannot read/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        '        run: eas update:configure --platform android --non-interactive\n',
        '        run: eas update:configure --platform android --non-interactive\n      - uses: expo/expo-github-action/@preview@5273c2136bd09c2a341fe3340d3e767ce5a13015\n',
      );
    },
  },
  {
    name: 'a preview publish with a command in its message',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        '"${MESSAGE:-$GITHUB_SHA}"',
        '"$(eas update --channel production)"',
      );
    },
  },
  {
    name: 'a preview publish naming a second branch',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        '--branch "preview/$BRANCH"',
        '--branch production --branch "preview/$BRANCH"',
      );
    },
  },
  {
    name: 'a preview publish whose message is a flag',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        '"${MESSAGE:-$GITHUB_SHA}"',
        '--channel=production',
      );
    },
  },
  {
    name: 'a preview publish behind a quoted command name',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        'eas update --branch',
        '"e"as update --branch',
      );
    },
  },
  {
    name: 'a channel publish split inside its command name',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client publishes an update outside preview\/<branch> and release-publishing/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          ea\\\n          s update --channel production --non-interactive\n',
      );
    },
  },
  {
    name: 'a delete with a quoted command name',
    rule: 'release namespace',
    message:
      /development-build\.yml job build-development-client deletes an update branch outside preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'development-build.yml',
        '    runs-on: ubuntu-latest\n    steps:\n',
        "    runs-on: ubuntu-latest\n    steps:\n      - run: e'a's branch:delete production --non-interactive\n",
      );
    },
  },
  {
    name: 'cleanup chaining a delete before its own',
    rule: 'release namespace',
    message: /deletes an update branch outside preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        CLEANUP_WORKFLOW,
        'run: eas branch:delete "$BRANCH"',
        'run: eas branch:delete production; eas branch:delete "$BRANCH"',
      );
    },
  },
  {
    name: 'cleanup chaining a delete after its own',
    rule: 'release namespace',
    message: /deletes an update branch outside preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        CLEANUP_WORKFLOW,
        '"$BRANCH" --non-interactive',
        '"$BRANCH" --non-interactive; eas branch:delete production',
      );
    },
  },
  {
    name: 'a preview publish with a quoted subcommand',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        'eas update --branch',
        "eas 'update' --branch",
      );
    },
  },
  {
    name: 'a preview publish whose quote runs onto the next line',
    rule: 'release namespace',
    message: /every preview-update\.yml publish should target only preview\/<branch>/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        PREVIEW_WORKFLOW,
        '"${MESSAGE:-$GITHUB_SHA}" \\',
        '"${MESSAGE:-$GITHUB_SHA}\n          " --channel production \\',
      );
    },
  },
  {
    name: 'restore without a verified standard APK',
    rule: 'asset safety',
    message: /restore SMS only after/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        "steps.standard-present.outputs.present == 'true'",
        'true',
      );
    },
  },
  {
    name: 'EAS in the standard publish job',
    rule: 'secret boundary',
    message: /publish-apk must not run the EAS CLI/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        'node scripts/verify-standard-apk.mjs',
        'eas update:configure && node scripts/verify-standard-apk.mjs',
      );
    },
  },
  {
    name: 'npx eas-cli in the signing job',
    rule: 'secret boundary',
    message: /must not run the EAS CLI/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        'node --env-file=',
        'npx --yes eas-cli@latest env:pull && node --env-file=',
      );
    },
  },
  {
    name: 'npx eas-cli in the standard publish job',
    rule: 'secret boundary',
    message: /must not run the EAS CLI/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        'node scripts/verify-standard-apk.mjs',
        'npx --yes eas-cli@latest whoami && node scripts/verify-standard-apk.mjs',
      );
    },
  },
  {
    name: 'setup-android-build in the standard publish job',
    rule: 'secret boundary',
    message: /should not depend on setup-android-build/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '- name: Ensure the APK tools',
        '- uses: ./.github/actions/setup-android-build\n      - name: Ensure the APK tools',
      );
    },
  },
  {
    name: 'standard-present without byte comparison',
    rule: 'asset safety',
    message: /state, size and a byte comparison/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, STANDARD_WORKFLOW, 'cmp -s', 'true');
    },
  },
  {
    name: 'verifier without the tag version',
    rule: 'apk-identity',
    message: /tag version/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, STANDARD_WORKFLOW, '--expected-version-name "$APP_VERSION"', '');
    },
  },
  {
    name: 'missing SMS publish verifier',
    rule: 'apk-identity',
    message: /verify the SMS APK identity/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, SMS_WORKFLOW, 'node scripts/verify-standard-apk.mjs', 'true #');
    },
  },
  {
    name: 'decoy build sanitizer',
    rule: 'secret boundary',
    message: /re-sanitize the downloaded env/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '--in "$RUNNER_TEMP/sms-eas-env/eas-production.sanitized.env"',
        '--in /dev/null',
      );
    },
  },
  {
    name: 'workflow-level write inherited by an EAS job',
    rule: 'secret boundary',
    message: /privileged and must not run the EAS CLI/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, 'preview-update.yml', '  contents: read', '  contents: write');
    },
  },
  {
    name: 'job-level signing secret next to EAS',
    rule: 'secret boundary',
    message: /privileged and must not run the EAS CLI/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '    runs-on: ubuntu-latest\n    permissions:\n      contents: read',
        '    runs-on: ubuntu-latest\n    env:\n      ANDROID_KEYSTORE_BASE64: ${{ secrets.ANDROID_KEYSTORE_BASE64 }}\n    permissions:\n      contents: read',
      );
    },
  },
  {
    name: 'publish without verify-update',
    rule: 'secret boundary',
    message: /publish must depend on verify-update/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        'needs: [verify, build-apk-sms, verify-update]',
        'needs: [verify, build-apk-sms]',
      );
    },
  },
  {
    name: 'signer loads the prepare env file',
    rule: 'secret boundary',
    message: /resanitized/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        'node --env-file="$RUNNER_TEMP/eas-production.resanitized.env"',
        'node --env-file="$RUNNER_TEMP/sms-eas-env/eas-production.sanitized.env"',
      );
    },
  },
  {
    name: 'keystore without umask',
    rule: 'secret boundary',
    message: /umask 077/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '          umask 077\n          printf',
        '          printf',
      );
    },
  },
  {
    name: 'cleanup skipped',
    rule: 'secret boundary',
    message: /always remove the key/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        'if: always()\n        run: |\n          rm -f "$RUNNER_TEMP/upload.keystore"',
        'if: false\n        run: |\n          rm -f "$RUNNER_TEMP/upload.keystore"',
      );
    },
  },
  {
    name: 'builder keeps EXPO_TOKEN',
    rule: 'secret boundary',
    message: /signing passwords and the Expo token/u,
    mutate(workflows, actions, sources) {
      const source = readText(SMS_BUILD_SCRIPT);
      if (source === undefined) {
        throw new Error(`fixture is missing ${SMS_BUILD_SCRIPT}`);
      }
      sources.set(SMS_BUILD_SCRIPT, source.replace("'EXPO_TOKEN'", "'NOT_EXPO_TOKEN'"));
    },
  },
  {
    name: 'missing previous anchor',
    rule: 'apk-identity',
    message: /previous-release or committed signer anchor/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, STANDARD_WORKFLOW, 'gh release list --repo', 'true #');
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        'security/apk-signer.sha256',
        'security/none',
      );
    },
  },
  {
    name: 'missing EAS metadata staging',
    rule: 'apk-identity',
    message: /stage the EAS metadata/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        'cp "$RUNNER_TEMP/eas-build.json" "$RUNNER_TEMP/release-apk/"',
        'true #',
      );
    },
  },
  {
    name: 'verifier without EAS metadata',
    rule: 'apk-identity',
    message: /pass the EAS metadata/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, STANDARD_WORKFLOW, '--metadata "$METADATA"', '');
    },
  },
  {
    name: 'write-all inherited by an EAS job',
    rule: 'secret boundary',
    message: /privileged and must not run the EAS CLI/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, 'preview-update.yml', '  contents: read', '  write-all');
    },
  },
  {
    name: 'find-matching-update in a privileged job',
    rule: 'secret boundary',
    message: /privileged and must not run the EAS CLI/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        'node scripts/verify-standard-apk.mjs',
        'node scripts/find-matching-update.mjs && node scripts/verify-standard-apk.mjs',
      );
    },
  },
  {
    name: 'workflow-level signing secret inherited by an EAS job',
    rule: 'secret boundary',
    message: /privileged and must not run the EAS CLI/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        'preview-update.yml',
        'permissions:\n  contents: read',
        'permissions:\n  contents: read\nenv:\n  ANDROID_KEYSTORE_PASSWORD: ${{ secrets.ANDROID_KEYSTORE_PASSWORD }}',
      );
    },
  },
  {
    name: 'workflow-level signing secret in the SMS release',
    rule: 'secret boundary',
    message: /should not define signing secrets at the workflow level/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        'permissions:\n  contents: read',
        'permissions:\n  contents: read\nenv:\n  ANDROID_KEYSTORE_PASSWORD: ${{ secrets.ANDROID_KEYSTORE_PASSWORD }}',
      );
    },
  },
  {
    name: 'standard-present succeeds when the asset is missing',
    rule: 'asset safety',
    message: /fail the job while reporting present=false/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '            echo "::error::The standard APK is missing from the release after upload."\n            echo "present=false" >> "$GITHUB_OUTPUT"\n            exit 1',
        '            echo "::error::The standard APK is missing from the release after upload."\n            echo "present=false" >> "$GITHUB_OUTPUT"\n            exit 0',
      );
    },
  },
  {
    name: 'standard-present succeeds on a byte mismatch',
    rule: 'asset safety',
    message: /fail the job while reporting present=false/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '            echo "::error::The published standard APK does not match the APK built by this run."\n            echo "present=false" >> "$GITHUB_OUTPUT"\n            exit 1',
        '            echo "::error::The published standard APK does not match the APK built by this run."\n            echo "present=false" >> "$GITHUB_OUTPUT"\n            exit 0',
      );
    },
  },
  {
    name: 'anchor ignores the asset state',
    rule: 'apk-identity',
    message: /skip a release without a completed APK/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, STANDARD_WORKFLOW, ' and .state=="uploaded"', '');
    },
  },
  {
    name: 'anchor stops at the first other tag',
    rule: 'apk-identity',
    message: /skip a release without a completed APK/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, STANDARD_WORKFLOW, '--limit 100', '--limit 1');
    },
  },
  {
    name: 'tooling checkout uses the release commit',
    rule: 'provenance',
    message: /take the release tooling from/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '          ref: ${{ github.sha }}\n          path: .release-tools',
        '          ref: ${{ needs.verify.outputs.sha }}\n          path: .release-tools',
      );
    },
  },
  {
    name: 'tooling checkout missing before a helper',
    rule: 'release tooling',
    message: /stage the release tooling before the first helper/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        SMS_WORKFLOW,
        '      - name: Check out the release tooling\n        # The update lookup is a trusted helper, not app code, so it comes from\n        # the workflow revision rather than from the release tag.\n        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n        with:\n          ref: ${{ github.sha }}\n          path: .release-tools\n          persist-credentials: false\n          sparse-checkout: |\n            scripts\n            .github\n',
        '',
      );
    },
  },
  {
    name: 'tooling installed after the keystore',
    rule: 'release tooling',
    message: /stage the release tooling before the first helper/u,
    mutate(workflows) {
      moveBuildStep(
        workflows,
        (step) => step.name === 'Install the release tooling',
        (step) => step.name === 'Write the upload keystore',
      );
    },
  },
  {
    name: 'tooling install body changed',
    rule: 'release tooling',
    message: /install the pinned tooling helpers/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        STANDARD_WORKFLOW,
        '          cp ".release-tools/scripts/$helper" "scripts/$helper"',
        '          cp "scripts/$helper" "scripts/$helper"',
      );
    },
  },
  {
    name: 'release job restores the npm cache',
    rule: 'privileged cache',
    message: /release-ota\.yml job publish-ota must not restore or save a dependency cache/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, OTA_WORKFLOW, CACHE_OFF, CACHE_ON);
    },
  },
  {
    name: 'sonar job restores the npm cache',
    rule: 'privileged cache',
    message: /ci\.yml job sonar must not restore or save a dependency cache/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, 'ci.yml', CACHE_OFF, CACHE_ON);
    },
  },
  {
    name: 'Environment job restores the npm cache',
    rule: 'privileged cache',
    message: /ci\.yml job decoy must not restore or save a dependency cache/u,
    mutate(workflows) {
      addCachedJob(workflows, { environment: 'staging' });
    },
  },
  {
    name: 'write job restores the npm cache',
    rule: 'privileged cache',
    message: /ci\.yml job decoy must not restore or save a dependency cache/u,
    mutate(workflows) {
      addCachedJob(workflows, { permissions: { contents: 'read', 'pull-requests': 'write' } });
    },
  },
  {
    name: 'write-all job restores the npm cache',
    rule: 'privileged cache',
    message: /ci\.yml job decoy must not restore or save a dependency cache/u,
    mutate(workflows) {
      addCachedJob(workflows, { permissions: 'write-all' });
    },
  },
  {
    name: 'job with the default token restores the npm cache',
    rule: 'privileged cache',
    message: /ci\.yml job decoy must not restore or save a dependency cache/u,
    mutate(workflows) {
      addCachedJob(workflows, {});
      editWorkflow(workflows, 'ci.yml', (doc) => {
        delete doc.permissions;
        delete doc.jobs.decoy.permissions;
      });
    },
  },
  {
    name: 'secret job restores the npm cache',
    rule: 'privileged cache',
    message: /ci\.yml job decoy must not restore or save a dependency cache/u,
    mutate(workflows) {
      addCachedJob(workflows, { env: { NPM_TOKEN: "${{ secrets['NPM_TOKEN'] }}" } });
    },
  },
  {
    name: 'workflow secret reaches a cached job',
    rule: 'privileged cache',
    message: /ci\.yml job decoy must not restore or save a dependency cache/u,
    mutate(workflows) {
      addCachedJob(workflows, {}, { NPM_TOKEN: '${{ secrets.NPM_TOKEN }}' });
    },
  },
  {
    name: 'privileged job restores a cache directly',
    rule: 'privileged cache',
    message: /release-ota\.yml job publish-ota must not restore or save a dependency cache/u,
    mutate(workflows) {
      editWorkflow(workflows, OTA_WORKFLOW, (doc) => {
        doc.jobs['publish-ota'].steps.push({
          uses: 'actions/cache/restore@0057852bfaa89a56745cba8c7296529d2fc39830',
          with: { path: '~/.npm', key: 'npm' },
        });
      });
    },
  },
  {
    name: 'privileged job caches through another local action',
    rule: 'privileged cache',
    message: /release-apk-sms\.yml job build-apk-sms must not restore or save a dependency cache/u,
    mutate(workflows, actions) {
      actions.get('setup-android-build').runs.steps.push({
        uses: 'actions/setup-java@c1e323688fd81a25caa38c78aa6df2d33d3e20d9',
        with: { distribution: 'temurin', 'java-version': '17', cache: 'gradle' },
      });
    },
  },
  {
    name: 'refresh setup restores the npm cache',
    rule: 'privileged cache',
    message: /expo-sdk-refresh\.yml job refresh must not restore or save a dependency cache/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.refresh.steps.find((candidate) =>
          String(candidate.uses ?? '').startsWith('actions/setup-node@'),
        );
        step.with.cache = 'npm';
      });
    },
  },
  {
    name: 'refresh setup keeps the package-manager cache',
    rule: 'privileged cache',
    message: /expo-sdk-refresh\.yml job refresh must not restore or save a dependency cache/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        '          package-manager-cache: false\n',
        '',
      );
    },
  },
  {
    name: 'refresh setup-node behind a trailing slash restores the npm cache',
    rule: 'privileged cache',
    message: /expo-sdk-refresh\.yml job refresh must not restore or save a dependency cache/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.refresh.steps.find((candidate) =>
          String(candidate.uses ?? '').startsWith('actions/setup-node@'),
        );
        step.uses = step.uses.replace('actions/setup-node@', 'actions/setup-node/@');
        step.with.cache = 'npm';
      });
    },
  },
  {
    name: 'refresh setup-node behind a dot segment restores the npm cache',
    rule: 'privileged cache',
    message: /expo-sdk-refresh\.yml job refresh must not restore or save a dependency cache/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.refresh.steps.find((candidate) =>
          String(candidate.uses ?? '').startsWith('actions/setup-node@'),
        );
        step.uses = step.uses.replace('actions/setup-node@', 'actions/setup-node/.@');
        step.with.cache = 'npm';
      });
    },
  },
  {
    name: 'refresh sets up Gradle through a parent segment',
    rule: 'privileged cache',
    message: /expo-sdk-refresh\.yml job refresh must not restore or save a dependency cache/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.refresh.steps.push({
          uses: 'gradle/actions/wrapper/../setup-gradle@0057852bfaa89a56745cba8c7296529d2fc39830',
        });
      });
    },
  },
  {
    name: 'refresh runs an action from outside the repository it names',
    rule: 'privileged cache',
    message: /expo-sdk-refresh\.yml job refresh must not restore or save a dependency cache/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.refresh.steps.push({
          uses: 'octo/tool/../../actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830',
        });
      });
    },
  },
  {
    name: 'refresh restores a cache behind a backslash',
    rule: 'privileged cache',
    message: /expo-sdk-refresh\.yml job refresh must not restore or save a dependency cache/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.refresh.steps.push({
          uses: 'actions\\cache@0057852bfaa89a56745cba8c7296529d2fc39830',
          with: { path: '~/.npm', key: 'npm' },
        });
      });
    },
  },
  {
    name: 'refresh sets up Gradle behind a doubled slash',
    rule: 'privileged cache',
    message: /expo-sdk-refresh\.yml job refresh must not restore or save a dependency cache/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.refresh.steps.push({
          uses: 'gradle//actions/setup-gradle/@0057852bfaa89a56745cba8c7296529d2fc39830',
        });
      });
    },
  },
  {
    name: 'release job reaches the Node setup as a self-repository path',
    rule: 'privileged cache',
    message: /release-ota\.yml job publish-ota must not restore or save a dependency cache/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        OTA_WORKFLOW,
        CACHE_OFF,
        '        uses: $/.github/actions/setup-node\n',
      );
    },
  },
  {
    name: 'release job reaches the Node setup through backslashes',
    rule: 'privileged cache',
    message: /release-ota\.yml job publish-ota must not restore or save a dependency cache/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        OTA_WORKFLOW,
        CACHE_OFF,
        '        uses: .\\.github\\actions\\setup-node\n',
      );
    },
  },
  {
    name: 'refresh calls the native check through a doubled slash with the cache on',
    rule: 'privileged cache',
    message: /expo-sdk-refresh\.yml job native must pass cache: false/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        '    uses: ./.github/workflows/sms-apk-check.yml\n',
        '    uses: .//.github/workflows/sms-apk-check.yml\n',
      );
      replaceInWorkflow(workflows, REFRESH_WORKFLOW, '      cache: false\n', '');
    },
  },
  {
    name: 'refresh calls the native check with the cache on',
    rule: 'privileged cache',
    message: /expo-sdk-refresh\.yml job native must pass cache: false/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, REFRESH_WORKFLOW, '      cache: false\n', '');
    },
  },
  {
    name: 'native check ignores its cache input',
    rule: 'privileged cache',
    message: /sms-apk-check\.yml job build-apk-sms must forward its cache input/u,
    mutate(workflows) {
      editWorkflow(workflows, PR_CHECK, (doc) => {
        const step = doc.jobs['build-apk-sms'].steps.find(
          (candidate) => candidate.uses === `./${ACTIONS}/${NODE_ACTION}`,
        );
        delete step.with;
      });
    },
  },
  {
    name: 'node setup inverts the cache switch',
    rule: 'privileged cache',
    message: /setup-node action must map its cache input/u,
    mutate(workflows, actions) {
      nodeSetupStep(actions).with.cache = "${{ inputs.cache == 'false' && '' || 'npm' }}";
    },
  },
  {
    name: 'node setup keeps the package-manager cache',
    rule: 'privileged cache',
    message: /setup-node action must map its cache input/u,
    mutate(workflows, actions) {
      delete nodeSetupStep(actions).with['package-manager-cache'];
    },
  },
  {
    name: 'node setup adds a cache step',
    rule: 'privileged cache',
    message: /setup-node action must map its cache input/u,
    mutate(workflows, actions) {
      actions.get(NODE_ACTION).runs.steps.push({
        uses: 'actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830',
        with: { path: '~/.npm', key: 'npm' },
      });
    },
  },
  {
    name: 'node setup swaps in a cache action',
    rule: 'privileged cache',
    message: /setup-node action must map its cache input/u,
    mutate(workflows, actions) {
      nodeSetupStep(actions).uses = 'actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830';
    },
  },
  {
    name: 'node setup drops its cache input',
    rule: 'privileged cache',
    message: /setup-node action must map its cache input/u,
    mutate(workflows, actions) {
      delete actions.get(NODE_ACTION).inputs.cache;
    },
  },
  {
    name: 'node setup becomes a JavaScript action',
    rule: 'privileged cache',
    message: /setup-node action must map its cache input/u,
    mutate(workflows, actions) {
      // The runner ignores the steps of a non-composite action, so the mapped
      // step left behind proves nothing about what the action runs.
      Object.assign(actions.get(NODE_ACTION).runs, { using: 'node24', main: 'index.js' });
    },
  },
  {
    name: 'node setup drops its setup-node step',
    rule: 'privileged cache',
    message: /setup-node action must map its cache input/u,
    mutate(workflows, actions) {
      const { runs } = actions.get(NODE_ACTION);
      runs.steps = runs.steps.filter(
        (step) => !String(step.uses ?? '').startsWith('actions/setup-node@'),
      );
    },
  },
  {
    name: 'standard build runs the Node setup from the tag',
    rule: 'release tooling',
    message:
      /release-apk\.yml job build-apk should stage the release tooling before the first helper/u,
    mutate(workflows) {
      editWorkflow(workflows, STANDARD_WORKFLOW, (doc) => {
        const job = doc.jobs['build-apk'];
        job.steps = job.steps.filter(
          (step) => !String(step.name ?? '').endsWith('release tooling'),
        );
      });
    },
  },
  // The runner resolves each of these to the shared Node setup in the tag.
  ...[
    ['a trailing slash', `./${ACTIONS}/${NODE_ACTION}/`],
    ['a dot segment', `./${ACTIONS}/./${NODE_ACTION}`],
    ['backslashes and a dot segment', `.\\${ACTIONS.replaceAll('/', '\\')}\\.\\${NODE_ACTION}`],
    ['a self-repository path', `$/${ACTIONS}/${NODE_ACTION}`],
    ['a path through the parent', `./../israeli-bank-importer-app/${ACTIONS}/${NODE_ACTION}`],
  ].map(([alias, uses]) => ({
    name: `standard build names the tag Node setup with ${alias}`,
    rule: 'release tooling',
    message:
      /release-apk\.yml job build-apk should stage the release tooling before the first helper/u,
    mutate(workflows) {
      editWorkflow(workflows, STANDARD_WORKFLOW, (doc) => {
        const job = doc.jobs['build-apk'];
        job.steps = job.steps.filter(
          (step) => !String(step.name ?? '').endsWith('release tooling'),
        );
        const setup = job.steps.find((step) => step.uses === `./${ACTIONS}/${NODE_ACTION}`);
        setup.uses = uses;
      });
    },
  })),
  {
    name: 'standard build runs a local Node wrapper before staging the tooling',
    rule: 'release tooling',
    message:
      /release-apk\.yml job build-apk should stage the release tooling before the first helper/u,
    mutate(workflows, actions) {
      // The cache rule reads this wrapper from the tooling revision; the tag's
      // copy, and the Node setup it calls, are what would run.
      actions.set('wrap-node', {
        runs: {
          using: 'composite',
          steps: [{ uses: `./${ACTIONS}/${NODE_ACTION}`, with: { cache: 'false' } }],
        },
      });
      editWorkflow(workflows, STANDARD_WORKFLOW, (doc) => {
        doc.jobs['build-apk'].steps.splice(2, 0, { uses: `./${ACTIONS}/wrap-node` });
      });
    },
  },
  {
    name: 'standard build runs a local action the tooling does not stage',
    rule: 'release tooling',
    message:
      /release-apk\.yml job build-apk runs \.\/scripts\/setup-node, which the release tooling does not stage/u,
    mutate(workflows) {
      editWorkflow(workflows, STANDARD_WORKFLOW, (doc) => {
        const setup = doc.jobs['build-apk'].steps.find(
          (step) => step.uses === `./${ACTIONS}/${NODE_ACTION}`,
        );
        setup.uses = './scripts/setup-node';
      });
    },
  },
  {
    name: 'a staged action calls a local action the tooling does not stage',
    rule: 'release tooling',
    message:
      /release-apk\.yml job build-apk runs \.\/scripts\/node-cache, which the release tooling does not stage/u,
    mutate(workflows, actions) {
      actions.get(NODE_ACTION).runs.steps.push({ uses: './scripts/node-cache' });
    },
  },
  {
    name: 'standard build runs an action only the tag has',
    rule: 'release tooling',
    message:
      /release-apk\.yml job build-apk runs \.\/\.github\/actions\/tag-only, which the release tooling does not stage/u,
    mutate(workflows) {
      editWorkflow(workflows, STANDARD_WORKFLOW, (doc) => {
        doc.jobs['build-apk'].steps.push({ uses: './.github/actions/tag-only' });
      });
    },
  },
  {
    name: 'a staged action that calls itself still reports what it runs',
    rule: 'release tooling',
    message:
      /release-apk\.yml job build-apk runs \.\/scripts\/node-cache, which the release tooling does not stage/u,
    mutate(workflows, actions) {
      actions
        .get(NODE_ACTION)
        .runs.steps.push(
          { uses: `./.github/actions/${NODE_ACTION}` },
          { uses: './scripts/node-cache' },
        );
    },
  },
  {
    name: 'standard build reaches past an external action into the workspace',
    rule: 'release tooling',
    message:
      /release-apk\.yml job build-apk runs octo\/tool\/\.\.\/\.\.\/\.\.\/\.\.\/repo\/repo\/scripts\/setup@0057852bfaa89a56745cba8c7296529d2fc39830, which the release tooling does not stage/u,
    mutate(workflows) {
      editWorkflow(workflows, STANDARD_WORKFLOW, (doc) => {
        doc.jobs['build-apk'].steps.splice(5, 0, {
          uses: 'octo/tool/../../../../repo/repo/scripts/setup@0057852bfaa89a56745cba8c7296529d2fc39830',
        });
      });
    },
  },
  {
    name: 'update publish runs the Node setup from the tag',
    rule: 'release tooling',
    message:
      /release-ota\.yml job publish-ota should stage the release tooling before the first helper/u,
    mutate(workflows) {
      editWorkflow(workflows, OTA_WORKFLOW, (doc) => {
        const job = doc.jobs['publish-ota'];
        job.steps = job.steps.filter(
          (step) => !String(step.name ?? '').endsWith('release tooling'),
        );
      });
    },
  },
  {
    name: 'native check restores a cache of its own',
    rule: 'privileged cache',
    message:
      /sms-apk-check\.yml job build-apk-sms must forward its cache input to setup-node and cache nothing else/u,
    mutate(workflows) {
      editWorkflow(workflows, PR_CHECK, (doc) => {
        doc.jobs['build-apk-sms'].steps.push({
          uses: 'actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830',
          with: { path: '~/.gradle/caches', key: 'gradle' },
        });
      });
    },
  },
  {
    name: 'native check drops its cache input',
    rule: 'privileged cache',
    message: /sms-apk-check\.yml must declare its cache input as a boolean/u,
    mutate(workflows) {
      editWorkflow(workflows, PR_CHECK, (doc) => {
        delete doc.on.workflow_call.inputs.cache;
      });
    },
  },
  {
    name: 'native check takes its cache input as text',
    rule: 'privileged cache',
    message: /sms-apk-check\.yml must declare its cache input as a boolean/u,
    mutate(workflows) {
      editWorkflow(workflows, PR_CHECK, (doc) => {
        doc.on.workflow_call.inputs.cache.type = 'string';
      });
    },
  },
  {
    name: 'privileged job names the cache action in capitals',
    rule: 'privileged cache',
    message: /release-ota\.yml job publish-ota must not restore or save a dependency cache/u,
    mutate(workflows) {
      editWorkflow(workflows, OTA_WORKFLOW, (doc) => {
        doc.jobs['publish-ota'].steps.push({
          uses: 'Actions/Cache@0057852bfaa89a56745cba8c7296529d2fc39830',
          with: { path: '~/.npm', key: 'npm' },
        });
      });
    },
  },
  {
    name: 'privileged job sets up Gradle with its cache',
    rule: 'privileged cache',
    message: /release-apk-sms\.yml job build-apk-sms must not restore or save a dependency cache/u,
    mutate(workflows) {
      editWorkflow(workflows, SMS_WORKFLOW, (doc) => {
        doc.jobs['build-apk-sms'].steps.push({
          uses: 'gradle/actions/setup-gradle@ac638b010cf58a27ee6c972d7336334ccaf61c96',
        });
      });
    },
  },
  {
    name: 'privileged job runs a local action the check cannot read',
    rule: 'privileged cache',
    message: /release-ota\.yml job publish-ota must not restore or save a dependency cache/u,
    mutate(workflows) {
      editWorkflow(workflows, OTA_WORKFLOW, (doc) => {
        doc.jobs['publish-ota'].steps.push({ uses: `./${ACTIONS}/unvetted` });
      });
    },
  },
  {
    name: 'privileged job runs a JavaScript local action',
    rule: 'privileged cache',
    message: /release-ota\.yml job publish-ota must not restore or save a dependency cache/u,
    mutate(workflows, actions) {
      actions.set('script-helper', { runs: { using: 'node24', main: 'index.js' } });
      editWorkflow(workflows, OTA_WORKFLOW, (doc) => {
        doc.jobs['publish-ota'].steps.push({ uses: `./${ACTIONS}/script-helper` });
      });
    },
  },
  {
    name: 'an unprivileged job reaches the Expo setup through checkout',
    rule: 'action paths',
    message:
      /ci\.yml job build uses actions\/checkout\/\.\.\/\.\.\/\.\.\/expo\/expo-github-action\/5273c2136bd09c2a341fe3340d3e767ce5a13015@3d3c42e5aac5ba805825da76410c181273ba90b1, which climbs out of the repository it names/u,
    mutate(workflows) {
      editWorkflow(workflows, 'ci.yml', (doc) => {
        doc.jobs.build.steps.push({
          uses: 'actions/checkout/../../../expo/expo-github-action/5273c2136bd09c2a341fe3340d3e767ce5a13015@3d3c42e5aac5ba805825da76410c181273ba90b1',
          with: { 'eas-version': 'latest' },
        });
      });
    },
  },
  {
    name: 'a composite action reaches the Expo setup through checkout',
    rule: 'action paths',
    message:
      /setup-android-build action uses actions\/checkout\/\.\.\/\.\.\/\.\.\/expo\/expo-github-action\/5273c2136bd09c2a341fe3340d3e767ce5a13015@3d3c42e5aac5ba805825da76410c181273ba90b1, which climbs out of the repository it names/u,
    mutate(workflows, actions) {
      actions.get('setup-android-build').runs.steps.push({
        uses: 'actions/checkout/../../../expo/expo-github-action/5273c2136bd09c2a341fe3340d3e767ce5a13015@3d3c42e5aac5ba805825da76410c181273ba90b1',
      });
    },
  },
  {
    name: 'refresh job gains write access',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job refresh must exist and hold no write access, Environment or secret/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.refresh.permissions = { contents: 'write' };
      });
    },
  },
  {
    name: 'refresh job reads a secret',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job refresh must exist and hold no write access, Environment or secret/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.refresh.steps.find((candidate) => candidate.id === 'check');
        step.env = { EXPO_TOKEN: '${{ secrets.EXPO_TOKEN }}' };
      });
    },
  },
  {
    name: 'verify job gains write access',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must exist and hold no write access, Environment or secret/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.verify.permissions = { contents: 'write' };
      });
    },
  },
  {
    name: 'verify job is gone',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must exist and hold no write access, Environment or secret/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        delete doc.jobs.verify;
      });
    },
  },
  // Each name the rule must reject in a job holding write access or a secret.
  ...[
    'node',
    'npm',
    'npx',
    'pnpm',
    'pnpx',
    'yarn',
    'yarnpkg',
    'bun',
    'bunx',
    'corepack',
    'node_modules',
  ].map((command) => ({
    name: `push job runs ${command}`,
    rule: 'refresh split',
    message: new RegExp(
      String.raw`expo-sdk-refresh\.yml job push holds write access or a secret and runs ${command}$`,
      'u',
    ),
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.splice(2, 0, { run: `set -e\nCI=1 ${command} --version` });
      });
    },
  })),
  {
    name: 'open-pr job runs npm by path through env',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job open-pr holds write access or a secret and runs npm$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs['open-pr'].steps.unshift({ run: '/usr/bin/env /usr/local/bin/npm --version' });
      });
    },
  },
  {
    name: 'push job runs a hyphenated npm tool',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job push holds write access or a secret and runs npm$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.splice(2, 0, { run: 'npm-run-all --version' });
      });
    },
  },
  {
    name: 'push step runs under a node shell',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job push holds write access or a secret and runs node$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.splice(2, 0, { shell: 'node {0}', run: 'process.exit(0)' });
      });
    },
  },
  {
    name: 'open-pr job defaults to a node shell',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job open-pr holds write access or a secret and runs node$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs['open-pr'].defaults = { run: { shell: 'node {0}' } };
      });
    },
  },
  {
    name: 'the refresh workflow defaults to a node shell',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job push holds write access or a secret and runs node$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.defaults = { run: { shell: 'node {0}' } };
      });
    },
  },
  {
    name: 'push job sets up Node',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push may use only actions\/checkout and actions\/download-artifact, not actions\/setup-node@/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.splice(2, 0, {
          uses: 'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1',
          with: { 'node-version': '22', 'package-manager-cache': false },
        });
      });
    },
  },
  {
    name: 'push job runs a local action',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push may use only actions\/checkout and actions\/download-artifact, not \.\/\.github\/actions\/setup-node$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.splice(2, 0, { uses: `./${ACTIONS}/${NODE_ACTION}` });
      });
    },
  },
  {
    name: 'verify job runs a local action',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify may use only actions\/checkout and actions\/download-artifact, not \.\/\.github\/actions\/setup-node$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.verify.steps.splice(2, 0, { uses: `./${ACTIONS}/${NODE_ACTION}` });
      });
    },
  },
  {
    name: 'verify downloads the artifact into the checkout',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must pass actions\/download-artifact exactly name: expo-sdk-refresh, path: \$\{\{ runner\.temp \}\}\/refresh$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        delete doc.jobs.verify.steps.find((step) =>
          String(step.uses).startsWith('actions/download-artifact@'),
        ).with.path;
      });
    },
  },
  {
    name: 'push downloads the artifact over the checkout',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must pass actions\/download-artifact exactly name: expo-sdk-refresh, path: \$\{\{ runner\.temp \}\}\/refresh$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.find((step) =>
          String(step.uses).startsWith('actions/download-artifact@'),
        ).with.path = '.';
      });
    },
  },
  {
    name: 'push downloads the artifact of another run',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must pass actions\/download-artifact exactly name: expo-sdk-refresh, path: \$\{\{ runner\.temp \}\}\/refresh$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        Object.assign(
          doc.jobs.push.steps.find((step) =>
            String(step.uses).startsWith('actions/download-artifact@'),
          ).with,
          {
            'run-id': '1',
            'github-token': '${{ github.token }}',
          },
        );
      });
    },
  },
  {
    name: 'verify checks out another ref',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must pass actions\/checkout exactly ref: \$\{\{ github\.sha \}\}, persist-credentials: false$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.verify.steps.find((step) =>
          String(step.uses).startsWith('actions/checkout@'),
        ).with.ref = 'main';
      });
    },
  },
  {
    name: 'push keeps its checkout credentials',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must pass actions\/checkout exactly ref: \$\{\{ github\.sha \}\}, persist-credentials: false$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        delete doc.jobs.push.steps.find((step) => String(step.uses).startsWith('actions/checkout@'))
          .with['persist-credentials'];
      });
    },
  },
  {
    name: 'push checks out with no inputs',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must pass actions\/checkout exactly ref: \$\{\{ github\.sha \}\}, persist-credentials: false$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        delete doc.jobs.push.steps.find((step) => String(step.uses).startsWith('actions/checkout@'))
          .with;
      });
    },
  },
  {
    name: 'native check gains write access',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job native holds write access or a secret and calls \.\/\.github\/workflows\/sms-apk-check\.yml$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.native.permissions = { contents: 'write' };
      });
    },
  },
  {
    name: 'verify job installs the refreshed tree',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job verify runs npm, which loads the refreshed dependencies$/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        '          node "$tools/lockfile.mjs" --registry\n',
        '          npm ci --ignore-scripts\n          node "$tools/lockfile.mjs" --registry\n',
      );
    },
  },
  {
    name: 'refresh drops the job-wide install-script switch',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job refresh must set npm_config_ignore_scripts: 'true' for the whole job/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        delete doc.jobs.refresh.env.npm_config_ignore_scripts;
      });
    },
  },
  {
    name: 'a refresh step turns install scripts back on',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job refresh turns install scripts back on: NPM_CONFIG_IGNORE_SCRIPTS: false$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.refresh.steps.find((candidate) => candidate.id === 'check');
        step.env = { NPM_CONFIG_IGNORE_SCRIPTS: 'false' };
      });
    },
  },
  {
    name: 'a refresh step writes install scripts back on for later steps',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job refresh turns install scripts back on: IGNORE_SCRIPTS=false'$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.refresh.steps.splice(2, 0, {
          run: `echo 'NPM_CONFIG_IGNORE_SCRIPTS=false' >> "$GITHUB_ENV"`,
        });
      });
    },
  },
  {
    name: 'the refresh workflow turns install scripts back on',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job refresh turns install scripts back on: NPM_CONFIG_IGNORE_SCRIPTS: false$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.env = { NPM_CONFIG_IGNORE_SCRIPTS: 'false' };
      });
    },
  },
  {
    name: 'the refresh job sets install scripts both ways',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job refresh turns install scripts back on: npm_config_ignore-scripts: false$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.refresh.env['npm_config_ignore-scripts'] = 'false';
      });
    },
  },
  {
    name: 'a refresh step passes install scripts false as a separate word',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job refresh turns install scripts back on: --ignore-scripts false$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.refresh.steps.push({ run: 'npm ci --ignore-scripts false' });
      });
    },
  },
  {
    name: 'a refresh step passes install scripts false quoted',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job refresh turns install scripts back on: --ignore-scripts "false"$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.refresh.steps.push({ run: 'npm ci --ignore-scripts "false"' });
      });
    },
  },
  {
    name: 'verify runs the checker from the refreshed tree',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run exactly the reviewed check script: line 24 must be "node \\"\$tools\/checker\.mjs\\"", found "node scripts\/check-refresh-diff\.mjs"$/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        'node "$tools/checker.mjs"',
        'node scripts/check-refresh-diff.mjs',
      );
    },
  },
  {
    name: 'verify never copies the checker aside',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run exactly the reviewed check script: line 20 must be "cp scripts\/check-refresh-diff\.mjs \\"\$tools\/checker\.mjs\\"", found "cp scripts\/lint-lockfile\.mjs/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        '          cp scripts/check-refresh-diff.mjs "$tools/checker.mjs"\n',
        '',
      );
    },
  },
  {
    name: 'verify copies its checkers into the downloaded artifact folder',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run exactly the reviewed check script: line 19 must be "tools=\\"\$\(mktemp -d\)\\"", found "cp scripts\/check-refresh-diff\.mjs \\"\$RUNNER_TEMP\/refresh\/checker\.mjs\\""$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.verify.steps.find((candidate) => candidate.run?.includes('$tools'));
        step.run = step.run
          .replace('tools="$(mktemp -d)"\n', '')
          .replaceAll('"$tools/', '"$RUNNER_TEMP/refresh/');
      });
    },
  },
  {
    name: 'verify copies its checkers after applying the patch',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run exactly the reviewed check script: line 20 must be "cp scripts\/check-refresh-diff\.mjs \\"\$tools\/checker\.mjs\\"", found "git apply --check \\"\$patch\\""$/u,
    mutate(workflows) {
      const copies =
        '          cp scripts/check-refresh-diff.mjs "$tools/checker.mjs"\n' +
        '          cp scripts/lint-lockfile.mjs "$tools/lockfile.mjs"\n';
      const apply = '          git apply --check "$patch"\n          git apply "$patch"\n';
      replaceInWorkflow(workflows, REFRESH_WORKFLOW, `${copies}${apply}`, `${apply}${copies}`);
    },
  },
  {
    name: 'verify skips the lockfile lint',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run exactly the reviewed check script: line 25 must be "node \\"\$tools\/lockfile\.mjs\\" --registry", found "echo/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        '          node "$tools/lockfile.mjs" --registry\n',
        '',
      );
    },
  },
  {
    name: 'verify lints the lockfile without the registry',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run exactly the reviewed check script: line 25 must be "node \\"\$tools\/lockfile\.mjs\\" --registry", found "node \\"\$tools\/lockfile\.mjs\\""$/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        'node "$tools/lockfile.mjs" --registry',
        'node "$tools/lockfile.mjs"',
      );
    },
  },
  {
    name: 'verify lints the lockfile before applying the patch',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run exactly the reviewed check script: line 20 must be "cp scripts\/check-refresh-diff\.mjs \\"\$tools\/checker\.mjs\\"", found "node \\"\$tools\/lockfile\.mjs\\" --registry"$/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        '          node "$tools/lockfile.mjs" --registry\n',
        '',
      );
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        '          cp scripts/check-refresh-diff.mjs',
        '          node "$tools/lockfile.mjs" --registry\n          cp scripts/check-refresh-diff.mjs',
      );
    },
  },
  {
    name: 'verify lints the lockfile with the patched tree linter',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run exactly the reviewed check script: line 25 must be "node \\"\$tools\/lockfile\.mjs\\" --registry", found "node scripts\/lint-lockfile\.mjs --registry"$/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        'node "$tools/lockfile.mjs"',
        'node scripts/lint-lockfile.mjs',
      );
    },
  },
  {
    name: 'verify publishes no checksum of the patch',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run exactly the reviewed check script: line 26 must be "echo \\"patchSha=\$\(sha256sum/u,
    mutate(workflows) {
      replaceInWorkflow(workflows, REFRESH_WORKFLOW, 'sha256sum "$patch"', 'md5sum "$patch"');
    },
  },
  {
    name: 'verify lets the checker fail',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run exactly the reviewed check script: line 24 must be "node \\"\$tools\/checker\.mjs\\"", found "node \\"\$tools\/checker\.mjs\\" \|\| true"$/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        'node "$tools/checker.mjs"\n',
        'node "$tools/checker.mjs" || true\n',
      );
    },
  },
  {
    name: 'verify copies the checker only in a comment',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run exactly the reviewed check script: line 1 must be "set -euo pipefail", found "# cp scripts\/check-refresh-diff\.mjs/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.verify.steps.find((candidate) => candidate.id === 'check');
        const copy = 'cp scripts/check-refresh-diff.mjs "$tools/checker.mjs"\n';
        step.run = `# ${copy}${step.run.replace(copy, '')}`;
      });
    },
  },
  {
    name: 'verify runs its checks in a second step',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job verify must run its checks in exactly one step$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.verify.steps.find((candidate) => candidate.id === 'check');
        const checks = 'node "$tools/checker.mjs"\nnode "$tools/lockfile.mjs" --registry\n';
        step.run = step.run.replace(checks, '');
        doc.jobs.verify.steps.push({ run: checks });
      });
    },
  },
  {
    name: 'verify lets its check step fail',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run its check step unconditionally, in bash, at the checkout root, and fail when it fails$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.verify.steps.find((candidate) => candidate.id === 'check');
        step['continue-on-error'] = true;
      });
    },
  },
  {
    name: 'verify runs its check step only on a first attempt',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run its check step unconditionally, in bash, at the checkout root, and fail when it fails$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.verify.steps.find((candidate) => candidate.id === 'check');
        step.if = "github.run_attempt == '1'";
      });
    },
  },
  {
    name: 'verify runs its check step under sh',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run its check step unconditionally, in bash, at the checkout root, and fail when it fails$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.verify.steps.find((candidate) => candidate.id === 'check');
        step.shell = 'sh {0}';
      });
    },
  },
  {
    name: 'verify defaults to sh',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run its check step unconditionally, in bash, at the checkout root, and fail when it fails$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.verify.defaults = { run: { shell: 'sh {0}' } };
      });
    },
  },
  {
    name: 'the refresh workflow defaults to sh',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run its check step unconditionally, in bash, at the checkout root, and fail when it fails$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.defaults = { run: { shell: 'sh {0}' } };
      });
    },
  },
  {
    name: 'verify runs its check step in the artifact folder',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run its check step unconditionally, in bash, at the checkout root, and fail when it fails$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.verify.steps.find((candidate) => candidate.id === 'check');
        step['working-directory'] = '${{ runner.temp }}/refresh';
      });
    },
  },
  {
    name: 'push defaults to the artifact folder',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must run its apply step unconditionally, in bash, at the checkout root, and fail when it fails$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.defaults = { run: { 'working-directory': '${{ runner.temp }}/refresh' } };
      });
    },
  },
  {
    name: 'the refresh workflow defaults to the artifact folder',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run its check step unconditionally, in bash, at the checkout root, and fail when it fails$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.defaults = { run: { 'working-directory': '${{ runner.temp }}/refresh' } };
      });
    },
  },
  {
    name: 'verify publishes patchSha from another step',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job verify must publish patchSha from its check step$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.verify.outputs.patchSha = '${{ steps.other.outputs.patchSha }}';
      });
    },
  },
  {
    name: 'verify drops its path allow-list',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run exactly the reviewed check script: line 14 must be "if \[ \\"\$paths\\" != \\"package-lock\.json package\.json \\" \]; then", found "if false; then"$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.verify.steps.find((candidate) => candidate.id === 'check');
        step.run = step.run.replace(
          'if [ "$paths" != "package-lock.json package.json " ]; then',
          'if false; then',
        );
      });
    },
  },
  {
    name: 'verify publishes the checksum before its checks',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run exactly the reviewed check script: line 24 must be "node \\"\$tools\/checker\.mjs\\"", found "echo \\"patchSha=/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.verify.steps.find((candidate) => candidate.id === 'check');
        const lines = step.run.trimEnd().split('\n');
        const sha = lines.pop();
        lines.splice(-2, 0, sha);
        step.run = `${lines.join('\n')}\n`;
      });
    },
  },
  {
    name: 'verify loosens its shell options',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run exactly the reviewed check script: line 1 must be "set -euo pipefail", found "set -uo pipefail"$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.verify.steps.find((candidate) => candidate.id === 'check');
        step.run = step.run.replace('set -euo pipefail', 'set -uo pipefail');
      });
    },
  },
  {
    name: 'verify applies the patch before its guard',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run exactly the reviewed check script: line 3 must be "numstat=.*", found "git apply \\"\$patch\\""$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.verify.steps.find((candidate) => candidate.id === 'check');
        const start = 'patch="$RUNNER_TEMP/refresh/refresh.patch"\n';
        step.run = step.run.replace(start, `${start}git apply "$patch"\n`);
      });
    },
  },
  {
    name: 'verify runs a command after its checks',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job verify must run exactly the reviewed check script: line 27 "git checkout -- \." is extra$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.verify.steps.find((candidate) => candidate.id === 'check');
        step.run = `${step.run}git checkout -- .\n`;
      });
    },
  },
  {
    name: 'push does not wait for verify',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job push applies the patch and must need verify$/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        '    needs: [refresh, verify]\n',
        '    needs: refresh\n',
      );
    },
  },
  {
    name: 'push checks a checksum the refresh job wrote',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job push must take EXPECTED from verify's patchSha$/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        'EXPECTED: ${{ needs.verify.outputs.patchSha }}',
        'EXPECTED: ${{ needs.refresh.outputs.patchSha }}',
      );
    },
  },
  {
    name: 'push never checks the checksum',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must apply the patch with exactly the reviewed script: line 7 must be "echo \\"\$EXPECTED {2}\$patch\\" \| sha256sum -c -", found "numstat=/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        '          echo "$EXPECTED  $patch" | sha256sum -c -\n',
        '',
      );
    },
  },
  {
    name: 'push applies the patch before checking its checksum',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must apply the patch with exactly the reviewed script: line 7 must be "echo \\"\$EXPECTED {2}\$patch\\" \| sha256sum -c -", found "numstat=/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.push.steps.find((candidate) => candidate.env?.EXPECTED !== undefined);
        const sum = 'echo "$EXPECTED  $patch" | sha256sum -c -\n';
        step.run = `${step.run.replace(sum, '')}${sum}`;
      });
    },
  },
  {
    name: 'push checks the patch against a sums file',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must apply the patch with exactly the reviewed script: line 7 must be "echo \\"\$EXPECTED {2}\$patch\\" \| sha256sum -c -", found "sha256sum -c \\"\$RUNNER_TEMP\/refresh\/sums\\""$/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        'echo "$EXPECTED  $patch" | sha256sum -c -',
        'sha256sum -c "$RUNNER_TEMP/refresh/sums"',
      );
    },
  },
  {
    name: 'push checks the checksum only in a comment',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must apply the patch with exactly the reviewed script: line 7 must be "echo \\"\$EXPECTED {2}\$patch\\" \| sha256sum -c -", found "# echo/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        'echo "$EXPECTED  $patch" | sha256sum -c -',
        '# echo "$EXPECTED  $patch" | sha256sum -c -',
      );
    },
  },
  {
    name: 'push drops its path allow-list',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must apply the patch with exactly the reviewed script: line 19 must be "if \[ \\"\$paths\\" != \\"package-lock\.json package\.json \\" \]; then", found "if false; then"$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.push.steps.find((candidate) => candidate.env?.EXPECTED !== undefined);
        step.run = step.run.replace(
          'if [ "$paths" != "package-lock.json package.json " ]; then',
          'if false; then',
        );
      });
    },
  },
  {
    name: 'push applies a second patch in another step',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must apply the patch with exactly the reviewed script: line 2 must be "patch=\\"\$RUNNER_TEMP\/refresh\/refresh\.patch\\"", found "git apply \\"\$RUNNER_TEMP\/refresh\/other\.patch\\""$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.splice(3, 0, {
          env: { EXPECTED: '${{ needs.verify.outputs.patchSha }}' },
          run: 'set -euo pipefail\ngit apply "$RUNNER_TEMP/refresh/other.patch"\n',
        });
      });
    },
  },
  {
    name: 'push applies another patch with a wide gap',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job push must take EXPECTED from verify's patchSha$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.push({ run: 'git  apply "$RUNNER_TEMP/refresh/other.patch"\n' });
      });
    },
  },
  {
    name: 'push applies another patch through git -c',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job push must take EXPECTED from verify's patchSha$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.push({
          run: 'git -c core.whitespace=nowarn apply "$RUNNER_TEMP/refresh/other.patch"\n',
        });
      });
    },
  },
  {
    name: 'push applies another patch through a quoted git',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job push must take EXPECTED from verify's patchSha$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.push({ run: '"git" apply "$RUNNER_TEMP/refresh/other.patch"\n' });
      });
    },
  },
  {
    name: 'push applies the patch with patch(1)',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job push must take EXPECTED from verify's patchSha$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.push({ run: 'patch -p1 < "$RUNNER_TEMP/refresh/refresh.patch"\n' });
      });
    },
  },
  {
    name: 'push copies the patch out through runner.temp',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job push must take EXPECTED from verify's patchSha$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.push({ run: 'cp "${{ runner.temp }}/refresh/x" fix.diff\n' });
      });
    },
  },
  {
    name: 'push applies the patch with git am',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job push must take EXPECTED from verify's patchSha$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.push({
          env: { PATCH: '${{ runner.temp }}/refresh/refresh.patch' },
          run: 'git config core.hooksPath /dev/null\ngit am "$PATCH"\n',
        });
      });
    },
  },
  {
    name: 'push reads the patch by its file name',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job push must take EXPECTED from verify's patchSha$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.push({
          run: 'cd /home/runner/work/_temp/refresh\ncat refresh.patch\n',
        });
      });
    },
  },
  {
    name: 'push lists the downloaded artifact folder',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job push must take EXPECTED from verify's patchSha$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.push({ run: 'ls -la "$RUNNER_TEMP/refresh"\n' });
      });
    },
  },
  {
    name: 'push lets its apply step fail',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must run its apply step unconditionally, in bash, at the checkout root, and fail when it fails$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.push.steps.find((candidate) => candidate.env?.EXPECTED !== undefined);
        step['continue-on-error'] = true;
      });
    },
  },
  {
    name: 'push applies the patch under sh',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must run its apply step unconditionally, in bash, at the checkout root, and fail when it fails$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.push.steps.find((candidate) => candidate.env?.EXPECTED !== undefined);
        step.shell = 'sh {0}';
      });
    },
  },
  {
    name: 'push no longer applies the patch',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job push must apply the patch in a step$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps = doc.jobs.push.steps.filter(
          (candidate) => candidate.env?.EXPECTED === undefined,
        );
      });
    },
  },
  {
    name: 'open-pr applies the patch too',
    rule: 'refresh split',
    message: /expo-sdk-refresh\.yml job open-pr applies the patch and must need verify$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.push.steps.find((candidate) => candidate.env?.EXPECTED !== undefined);
        doc.jobs['open-pr'].steps.unshift(structuredClone(step));
      });
    },
  },
  {
    name: 'push commits with git hooks enabled',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must disable git hooks in the same step before it runs git switch -c "\$branch"$/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        'git config core.hooksPath /dev/null',
        'git config core.hooksPath .husky/_',
      );
    },
  },
  {
    name: 'push points git hooks at the tree in lower case',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must point git hooks only at \/dev\/null: git config core\.hookspath \.husky$/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        'git config core.hooksPath /dev/null',
        'git config core.hookspath .husky',
      );
    },
  },
  {
    name: 'push disables git hooks only after committing',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must disable git hooks in the same step before it runs git switch -c "\$branch"$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        const step = doc.jobs.push.steps.find((candidate) => candidate.id === 'push');
        const hooks = 'git config core.hooksPath /dev/null\n';
        step.run = `${step.run.replace(hooks, '')}${hooks}`;
      });
    },
  },
  {
    name: 'push disables git hooks only in a comment',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must disable git hooks in the same step before it runs git switch -c "\$branch"$/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        'git config core.hooksPath /dev/null',
        '# git config core.hooksPath /dev/null',
      );
    },
  },
  {
    name: 'push amends a commit before disabling git hooks',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must disable git hooks in the same step before it runs git commit --amend --no-edit$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.splice(3, 0, { run: 'git commit --amend --no-edit' });
      });
    },
  },
  {
    name: 'push points git hooks back at the tree for one commit',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must point git hooks only at \/dev\/null: git -c core\.hooksPath=\.husky commit -m/u,
    mutate(workflows) {
      replaceInWorkflow(
        workflows,
        REFRESH_WORKFLOW,
        "git commit -m 'chore(deps): refresh",
        "git -c core.hooksPath=.husky commit -m 'chore(deps): refresh",
      );
    },
  },
  {
    name: 'push runs git in a later step than the one that disables hooks',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job push must disable git hooks in the same step before it runs git tag refresh$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.push.steps.push({ run: 'git tag refresh' });
      });
    },
  },
  {
    name: 'open-pr pushes with git hooks on',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job open-pr must disable git hooks in the same step before it runs git push origin HEAD$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs['open-pr'].steps.unshift({ run: 'git push origin HEAD' });
      });
    },
  },
  {
    name: 'open-pr commits through git -c with git hooks on',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job open-pr must disable git hooks in the same step before it runs git -c user\.name=x commit --allow-empty -m x$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs['open-pr'].steps.unshift({ run: 'git -c user.name=x commit --allow-empty -m x' });
      });
    },
  },
  {
    name: 'open-pr resets with git hooks on',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job open-pr must disable git hooks in the same step before it runs git reset --hard$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs['open-pr'].steps.unshift({ run: 'git reset --hard' });
      });
    },
  },
  {
    name: 'open-pr pushes through a quoted git with git hooks on',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job open-pr must disable git hooks in the same step before it runs "git" push origin HEAD$/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs['open-pr'].steps.unshift({ run: '"git" push origin HEAD' });
      });
    },
  },
  {
    name: 'a refresh job passes every secret to a remote workflow',
    rule: 'refresh split',
    message:
      /expo-sdk-refresh\.yml job extra holds write access or a secret and calls octo\/tools\/\.github\/workflows\/x\.yml@/u,
    mutate(workflows) {
      editWorkflow(workflows, REFRESH_WORKFLOW, (doc) => {
        doc.jobs.extra = {
          needs: 'push',
          permissions: { contents: 'read' },
          uses: 'octo/tools/.github/workflows/x.yml@0123456789abcdef0123456789abcdef01234567',
          secrets: 'inherit',
        };
      });
    },
  },
];

/** The minimum number of fixture cases; guards against a vacuous table. */
const MIN_FIXTURES = 365;

/**
 * Proves the fixture harness can observe a broken rule and that the symlinked
 * CLI still runs. Runs in CI through the normal `check:release` gate.
 *
 * @returns {void}
 */
export function runFixtures() {
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL('./check-refresh-diff.mjs', import.meta.url)), '--self-test'],
    { stdio: 'inherit' },
  );
  easEnvSelfTest();
  findMatchingUpdateSelfTest();
  verifyApkSelfTest();
  applyUpdatesUrlSelfTest();
  if (FIXTURES.length < MIN_FIXTURES) {
    throw new Error(
      `fixture table must have at least ${MIN_FIXTURES} cases, found ${FIXTURES.length}`,
    );
  }
  const workflows = loadWorkflows();
  const actions = loadActions();
  const baseline = new Set(collectReleaseFailures({ workflows, actions, external: false }));

  for (const fixture of FIXTURES) {
    const fixtureWorkflows = structuredClone(workflows);
    const fixtureActions = structuredClone(actions);
    const fixtureSources = new Map();
    fixture.mutate(fixtureWorkflows, fixtureActions, fixtureSources);
    const observed = collectReleaseFailures({
      workflows: fixtureWorkflows,
      actions: fixtureActions,
      sources: fixtureSources,
      external: false,
    });
    const delta = observed.filter((failure) => !baseline.has(failure));
    const hit = delta.some(
      (failure) => failure.startsWith(`[${fixture.rule}]`) && fixture.message.test(failure),
    );
    if (!hit) {
      throw new Error(
        `fixture ${JSON.stringify(fixture.name)} did not add a [${fixture.rule}] failure; ` +
          `delta was ${JSON.stringify(delta)}`,
      );
    }
    console.log(`  - ${fixture.name} [${fixture.rule}]`);
  }

  checkManifestPrecedence();

  const real = fileURLToPath(import.meta.url);
  const dir = mkdtempSync(join(tmpdir(), 'check-release-symlink-'));
  try {
    const link = join(dir, 'check-release.mjs');
    if (isMainModule(join(dir, 'missing.mjs'), import.meta.url)) {
      throw new Error('a missing path must not count as the entry point');
    }
    try {
      symlinkSync(real, link);
    } catch (error) {
      if (error.code === 'EPERM') {
        console.warn('check-release fixtures: symlink check skipped (EPERM on this host).');
        return;
      }
      throw error;
    }
    if (!isMainModule(link, import.meta.url)) {
      throw new Error('a symlinked CLI path must still count as the entry point');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  console.log(
    `check-release fixtures: ${FIXTURES.length} rule case(s), the manifest order and the symlink guard passed.`,
  );
}

/**
 * Asserts that an action with both manifests loads the one the runner runs.
 * The runner reads `action.yml` whenever it exists, so a check that judged
 * `action.yaml` instead could pass a cache-safe copy while jobs run the other.
 *
 * @returns {void}
 */
function checkManifestPrecedence() {
  const root = mkdtempSync(join(tmpdir(), 'check-release-manifest-'));
  try {
    const dir = join(root, ACTIONS, 'both');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'action.yml'), 'runs:\n  using: composite\n  steps: []\n');
    writeFileSync(join(dir, 'action.yaml'), 'runs:\n  using: node24\n  main: index.js\n');
    if (loadActions(root).get('both')?.runs?.using !== 'composite') {
      throw new Error('an action with both manifests must load action.yml, as the runner does');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Runs the real check. Fixtures always run first; `--fixtures` stops after
 * them for a focused local loop.
 *
 * @returns {void}
 */
function main() {
  if (process.argv.includes('--fixtures') || process.argv.includes('--self-test')) {
    runFixtures();
    console.warn(
      '--fixtures skipped the real check; run `npm run check:release` without flags before committing.',
    );
    return;
  }
  const observed = collectReleaseFailures();
  if (observed.length > 0) {
    console.error(
      'The release workflows do not match the app or each other:\n' +
        observed.map((failure) => `  - ${failure}`).join('\n') +
        '\n\nNo individual compiler or workflow schema check proves these release invariants.',
    );
    process.exitCode = 1;
  }
  runFixtures();
  if (observed.length === 0) {
    console.log(
      'Release workflows agree with the app: asset names, update channels, the\n' +
        'preview namespace, tag provenance, gh tokens, pull-request isolation,\n' +
        'orchestration, asset safety, paginated update lookup, local build hygiene,\n' +
        'APK signature profiles, release-secret boundaries, secret delivery, the\n' +
        'privileged npm cache, action paths and the SDK refresh split all hold.',
    );
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`Could not check the release workflows: ${error.message}`);
    process.exitCode = 1;
  }
}
