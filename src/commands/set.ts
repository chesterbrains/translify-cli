import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { safeCount, safeText } from '../safe-text.js';
import type { Config, FileRule } from '../config.js';
import { pathContext } from '../context.js';
import { CliError, EXIT, type ExitCode } from '../errors.js';
import { BUSY, LOCK_DEFAULTS, lockPathFor, withFileLock, withFileLocks, type LockOptions, type StillHeld } from '../file-lock.js';
import { insideFolder, writeFileAtomic } from '../file-write.js';
import { isMissingRoute, MAX_RETRIES, RateLimitedError, retryDelayMs, type Api } from '../http.js';
import { patchJson, type PatchResult } from '../json-patch.js';
import { configNamespace } from '../namespace.js';
import { findFiles, pathFor, toTranslifyLocale, type Match, type PathContext } from '../patterns.js';
import { explainKeyError, KEY_ROUTES_UNSUPPORTED } from './get.js';
import type { LintIssue } from './lint.js';
import { WIRE_STATUS, type PushStatusFlag } from './push.js';

export interface SetResponse {
  namespace: string;
  key: string;
  locale: string;
  isSource: boolean;
  outcome: 'created' | 'updated' | 'unchanged';
  keyCreated: boolean;
  keyRestored: boolean;
  status: 'DRAFT' | 'NEEDS_REVIEW' | 'APPROVED';
  statusDowngraded: boolean;
  issueSeverity: 'ERROR' | 'WARNING' | null;
  issues: LintIssue[] | null;
  staleReset: number;
}

export interface FileOutcome {
  path: string | null;
  action: 'patched' | 'created' | 'unchanged' | 'skipped';
  reason?: string;
}

export interface SetOptions {
  namespace?: string;
  status?: PushStatusFlag;
  /** Commander sets this to false for `--no-write`. */
  write?: boolean;
  json?: boolean;
}

export interface SetDeps {
  cwd: string;
  config: Config;
  api: Api;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Undefined when stdin is a terminal. */
  readStdin: (() => Promise<string>) | undefined;
  /** Lock timings for the locks around the request and the local patch; the defaults outside tests. */
  lock?: LockOptions;
  /** Test seam: the lock itself. */
  withLock?: typeof withFileLock;
  /** Test seam: the locks held across the request. */
  withLocks?: typeof withFileLocks;
  /** Test seam: the wait before a rate-limited request is sent again. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The file for a cell: (a) a file already matched on disk, whatever its format; else (b) the first json rule that
 * can produce a path; else (c) the first rule of any format that can; else undefined.
 */
export function targetFile(
  matches: Match[],
  config: Config,
  context: PathContext,
  locale: string,
  namespace: string,
): { path: string; rule: FileRule; exists: boolean } | undefined {
  const existing: Match | undefined = matches.find((m) => m.locale === locale && m.namespace === namespace);
  if (existing !== undefined) return { path: existing.path, rule: existing.rule, exists: true };

  // A namespace a fixed-namespace rule owns is not also written by a `{namespace}` rule (as in pull).
  const claimed: Set<string> = new Set(config.files.flatMap((rule) => (rule.namespace === undefined ? [] : [rule.namespace])));
  const covers = (rule: FileRule): boolean =>
    rule.namespace === namespace || (rule.namespace === undefined && rule.pattern.includes('{namespace}') && !claimed.has(namespace));
  const rule: FileRule | undefined = config.files.find((r) => r.format === 'json' && covers(r)) ?? config.files.find(covers);

  return rule === undefined ? undefined : { path: pathFor(rule, locale, namespace, config, context), rule, exists: false };
}

const verbOf = (res: SetResponse): string =>
  res.keyCreated ? 'Created' : res.keyRestored ? 'Restored' : res.outcome === 'unchanged' ? 'Unchanged' : 'Updated';

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What sits on the key's path: the key itself held as a non-text value (usually an object of other keys), or a value above it. */
const clash = (path: string, at: string | undefined, key: string): string =>
  at === key
    ? `${path} has "${key}" as something other than a text entry (usually an object holding other keys), and a nested JSON file cannot also keep "${key}" as a key`
    : `${path} holds a value at "${at}", and a nested JSON file cannot keep "${key}" beside it`;

const skippedLine = (patch: { reason: 'invalid' | 'blocked' | 'ambiguous'; at?: string }, path: string, key: string): string => {
  switch (patch.reason) {
    case 'invalid':
      return `${path} is not valid JSON; run \`translify pull\` to sync the file.`;
    case 'blocked':
      return `${clash(path, patch.at, key)}; nothing written locally. Set "jsonStyle": "flat" on this files rule to keep both.`;
    case 'ambiguous':
      return `${path} has "${patch.at}" more than once; fix the file, then run \`translify pull\`.`;
  }
};

/** The files on disk and what their patterns need, looked up once and shared by the check and the patch. */
interface Located {
  context: PathContext;
  matches: Match[];
}

/** The locale as the files on disk spell it, when the request and the files differ in case only. */
const caseOnDisk = (matches: Match[], locale: string): string =>
  matches.find((m) => m.locale.toLowerCase() === locale.toLowerCase())?.locale ?? locale;

const locate = async (deps: SetDeps): Promise<Located> => {
  const context: PathContext = await pathContext(deps.config, deps.api);

  return { context, matches: await findFiles(deps.config, deps.cwd, context) };
};

const readIfPresent = async (absolute: string): Promise<string | undefined> => {
  try {
    return await readFile(absolute, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;

    return undefined;
  }
};

const refusedLine = (patch: { reason: 'invalid' | 'blocked' | 'ambiguous'; at?: string }, path: string, key: string): string => {
  const tail = 'Nothing was sent to Translify and nothing was written.';
  const noWrite = 'pass --no-write to update Translify only';
  switch (patch.reason) {
    case 'invalid':
      return `${path} is not valid JSON. ${tail} Fix the file or run \`translify pull\`, or ${noWrite}.`;
    case 'blocked':
      return `${clash(path, patch.at, key)}. ${tail} Set "jsonStyle": "flat" on this files rule to keep both, or ${noWrite}.`;
    case 'ambiguous':
      return `${path} has "${patch.at}" more than once. ${tail} Fix the file, or ${noWrite}.`;
  }
};

/** A read and patch of the file: its result, or the error the read threw. */
type Judged = { patch: PatchResult } | { error: unknown };

const judgeOnce = async (absolute: string, key: string, value: string, style: 'nested' | 'flat'): Promise<Judged> => {
  try {
    return { patch: patchJson(await readIfPresent(absolute), key, value, style) };
  } catch (error) {
    return { error };
  }
};

/**
 * The patch the file would get, read without the lock. Another `set` may be writing the file at this very moment:
 * a file with a second hard link is written in place, so a reader can catch it empty or half written for as long as
 * that writer is paused, and on Windows a file being replaced is briefly unreadable. A file that looks broken or
 * cannot be read is therefore read once more under its lock, which `set` and `pull` hold while they write, and that
 * answer stands (TRLIFY-299, TRLIFY-312). Other writers (an editor) take no lock and are not waited for. This lock is
 * released right after the read; `runSet` then takes it again for the request (pre-flight → lock(s) → re-judge →
 * request → patch → release), so a refusal found here costs no wait for the request. `BUSY` when it could not be had
 * in time; a lock that cannot be set up at all (temp folder full or read-only) keeps the unlocked answer; a read that
 * fails under the lock throws.
 */
async function judge(
  absolute: string,
  key: string,
  value: string,
  style: 'nested' | 'flat',
  deps: Pick<SetDeps, 'withLock' | 'lock'>,
): Promise<PatchResult | typeof BUSY> {
  const unlocked: Judged = await judgeOnce(absolute, key, value, style);
  if ('patch' in unlocked && (unlocked.patch.action !== 'skipped' || unlocked.patch.reason !== 'invalid')) return unlocked.patch;

  let locked: Judged | typeof BUSY;
  try {
    locked = await (deps.withLock ?? withFileLock)(absolute, async () => judgeOnce(absolute, key, value, style), deps.lock);
  } catch {
    locked = unlocked;
  }
  if (locked === BUSY) return BUSY;
  if ('error' in locked) throw locked.error;

  return locked.patch;
}

/**
 * Throw the refusal for this answer about the file, if it is one; with `--json` the `file` outcome (`response: null`)
 * goes to stdout first, so a script reads the reason the same way as after a write. Shared by the pre-flight and the
 * re-check under the lock, so both refuse in the same words.
 */
function refuseIfBlocked(judged: Judged | typeof BUSY, path: string, key: string, namespace: string | undefined, json: boolean, deps: SetDeps): void {
  if (judged === BUSY) {
    if (json) deps.out(JSON.stringify({ response: null, file: { path, action: 'skipped', reason: 'busy' } }));
    throw new CliError(
      EXIT.failed,
      `${path} is being written by another translify process. Nothing was sent to Translify and nothing was written. Try again, or pass --no-write to update Translify only.`,
    );
  }
  if ('error' in judged) {
    // A folder at that path, no permission: the patch after the write would fail the same way.
    if (json) deps.out(JSON.stringify({ response: null, file: { path, action: 'skipped', reason: 'io' } }));
    throw new CliError(
      EXIT.failed,
      `Could not read ${path}: ${message(judged.error)}. Nothing was sent to Translify and nothing was written. Fix the file, or pass --no-write to update Translify only.`,
    );
  }
  const patch: PatchResult = judged.patch;
  if (patch.action === 'skipped') {
    const file: FileOutcome = { path, action: 'skipped', reason: patch.reason };
    if (json) deps.out(JSON.stringify({ response: null, file }));
    // The file was picked as the only one for the locale; the key may live in a namespace with no file here.
    const guessed: string = namespace === undefined ? ` If "${key}" belongs to another namespace, name it with --namespace.` : '';
    throw new CliError(EXIT.failed, refusedLine(patch, path, key) + guessed);
  }
}

/** What the pre-flight found: the files on disk, the files to lock across the request, and the one file it judged. */
interface Checked {
  located: Located | undefined;
  /**
   * Absolute paths locked from before the request until the local patch is written: the target when the pre-flight
   * knows it and it is JSON; else every JSON file of the locale, since only the server's answer names the one to
   * patch; `[]` when there is nothing to lock (no rule, another format, a lookup that failed).
   */
  lockPaths: string[];
  /** The file the pre-flight judged, judged again once its lock is held. */
  target?: { path: string; absolute: string; style: 'nested' | 'flat' };
}

const NOTHING_CHECKED: Checked = { located: undefined, lockPaths: [] };

/**
 * Before the request: refuse when the local JSON file could not take the entry, so the server and the file never
 * end up out of step. Runs the same patcher as the write, in memory. Anything it cannot judge (no rule, another
 * format, a namespace only the server can name with several files to choose from) is left to `patchLocal`, which
 * reports after the write as before; a lookup that fails says so on stderr and the write goes ahead unchecked.
 * Also names the files `runSet` locks across the request.
 */
async function preflight(
  key: string,
  value: string,
  sentLocale: string,
  namespace: string | undefined,
  json: boolean,
  deps: SetDeps,
): Promise<Checked> {
  let located: Located;
  try {
    located = await locate(deps);
  } catch (error) {
    deps.err(`Could not check the local file before sending (${message(error)}); continuing without the check.`);

    return NOTHING_CHECKED;
  }
  // As `patchLocal` spells it, so both name the same file and the patch finds its lock already held.
  const locale: string = caseOnDisk(located.matches, sentLocale);
  let target: { path: string; rule: FileRule } | undefined;
  if (namespace !== undefined) target = targetFile(located.matches, deps.config, located.context, locale, namespace);
  else {
    const candidates: Match[] = located.matches.filter((m) => m.locale === locale);
    target = candidates.length === 1 ? candidates[0] : undefined;
    if (candidates.length > 1) {
      const lockPaths: string[] = candidates.flatMap((m) => {
        const absolute: string | undefined = m.rule.format === 'json' ? insideFolder(deps.cwd, m.path) : undefined;

        return absolute === undefined ? [] : [absolute];
      });

      return { located, lockPaths };
    }
  }
  if (target === undefined || target.rule.format !== 'json') return { located, lockPaths: [] };
  const absolute: string | undefined = insideFolder(deps.cwd, target.path);
  if (absolute === undefined) return { located, lockPaths: [] };
  const path: string = target.path;
  const style: 'nested' | 'flat' = target.rule.jsonStyle ?? 'nested';
  let judged: Judged | typeof BUSY;
  try {
    const patch: PatchResult | typeof BUSY = await judge(absolute, key, value, style, deps);
    judged = patch === BUSY ? BUSY : { patch };
  } catch (error) {
    judged = { error };
  }
  refuseIfBlocked(judged, path, key, namespace, json, deps);

  return { located, lockPaths: [absolute], target: { path, absolute, style } };
}

/**
 * Patch the local file after the server accepted the write; every local problem is an outcome, never a throw. A
 * file whose lock `runSet` already holds (`heldLock`, compared by lock file, so any spelling of a held file counts)
 * is patched under that lock: the lock is not re-entrant, so taking it again would wait the timeout out and report
 * busy. Any other file is patched under its own lock.
 */
async function patchLocal(
  res: SetResponse,
  value: string,
  sent: { locale: string; namespace: string | undefined },
  deps: SetDeps,
  known: Located | undefined,
  heldLock?: { locks: Set<string>; held: StillHeld },
): Promise<{ file: FileOutcome; line: string }> {
  let path: string | null = null;
  try {
    // Case aside: a server that spells the code differently (`pt-br`) still answered for the locale that was asked.
    if (res.locale.toLowerCase() !== sent.locale.toLowerCase() || (sent.namespace !== undefined && res.namespace !== sent.namespace)) {
      return {
        file: { path: null, action: 'skipped', reason: 'mismatch' },
        line: `The server answered for ${res.locale}/${res.namespace}, not what was asked; nothing written locally.`,
      };
    }
    const { context, matches }: Located = known ?? (await locate(deps));
    const locale: string = caseOnDisk(matches, sent.locale);
    const target = targetFile(matches, deps.config, context, locale, res.namespace);
    if (target === undefined) {
      return {
        file: { path: null, action: 'skipped', reason: 'no-rule' },
        line: `No files rule covers ${res.locale}/${res.namespace}; nothing written locally.`,
      };
    }
    path = target.path;
    if (target.rule.format !== 'json') {
      return {
        file: { path, action: 'skipped', reason: 'format' },
        line: `Local patching is not supported for ${target.rule.format} yet; run \`translify pull\` to sync the file.`,
      };
    }

    const absolute: string | undefined = insideFolder(deps.cwd, path);
    if (absolute === undefined) {
      return {
        file: { path: null, action: 'skipped', reason: 'outside' },
        line: `Refusing to write ${path}: it resolves outside the project directory.`,
      };
    }
    const file: string = path;
    const style: 'nested' | 'flat' = target.rule.jsonStyle ?? 'nested';
    // Read, patch and write under the file's lock: two `set` commands at once would otherwise both read the old
    // text and the last writer would drop the other's entry.
    const patchUnder = async (held: StillHeld): Promise<{ file: FileOutcome; line: string } | typeof BUSY> => {
      const patch: PatchResult = patchJson(await readIfPresent(absolute), res.key, value, style);
      if (patch.action === 'skipped') return { file: { path: file, action: 'skipped', reason: patch.reason }, line: skippedLine(patch, file, res.key) };
      if (patch.action === 'unchanged') return { file: { path: file, action: 'unchanged' }, line: `${file} already up to date.` };

      await mkdir(dirname(absolute), { recursive: true });
      // A waiter takes over a lock held too long (this process was suspended, the disk stalled): its text is newer.
      if (!(await held())) return BUSY;
      await writeFileAtomic(absolute, patch.text, { sweep: true, sync: true });

      return { file: { path: file, action: patch.action }, line: `${patch.action === 'created' ? 'Created' : 'Updated'} ${file}.` };
    };
    const done =
      heldLock !== undefined && heldLock.locks.has(await lockPathFor(absolute))
        ? await patchUnder(heldLock.held)
        : await (deps.withLock ?? withFileLock)(absolute, patchUnder, deps.lock);
    if (done === BUSY) {
      return {
        file: { path, action: 'skipped', reason: 'busy' },
        line: `${path} is being written by another translify process; nothing written locally. Run \`translify pull\` to sync the file.`,
      };
    }

    return done;
  } catch (error) {
    return {
      file: { path, action: 'skipped', reason: 'io' },
      line: path === null ? `Could not locate the local file: ${message(error)}` : `Could not write ${path}: ${message(error)}`,
    };
  }
}

/**
 * Write one cell on the server, then into the local JSON file. Order: pre-flight (an unlocked check that refuses
 * early) → the file lock(s) → the target judged again under them → the request → the local patch → release. Holding
 * the lock across the request is what keeps a `push` that runs meanwhile from undoing this write (TRLIFY-314): `push`
 * takes the server's time before it reads a file, and reads it under its lock, so it either read the file before this
 * lock was taken (the request then lands after its time and the server keeps it) or after it was released (the file
 * already holds the entry). A live holder is waited for up to `LOCK_DEFAULTS.waitMs` (a whole request and then
 * some); a lock still not had then sends the request unlocked, and the patch tries the lock once more without waiting
 * again and reports the file busy when it is still taken. A lock that cannot be set up at all sends the request
 * unlocked too. A 429 writes nothing, so it is never waited out while holding the lock: the lock is released, the
 * wait honours Retry-After, and the next try takes the lock and judges the file again (`MAX_RETRIES` as for any
 * request). `--no-write` and files that are not patched take no lock.
 */
export async function runSet(key: string, locale: string, value: string, opts: SetOptions, deps: SetDeps): Promise<ExitCode> {
  let text: string = value;
  if (value === '-') {
    if (deps.readStdin === undefined) {
      throw new CliError(EXIT.failed, 'Reading the value from stdin (-) needs piped input, e.g. `echo "text" | translify set <key> <locale> -`.');
    }
    text = (await deps.readStdin()).replace(/\r?\n$/, '');
  }
  if (text === '') {
    throw new CliError(EXIT.failed, 'An empty value is refused: clearing a translation is not supported. Clear it in Translify.');
  }

  const namespace: string | undefined = configNamespace(deps.config, opts.namespace);
  const sentLocale: string = toTranslifyLocale(locale, deps.config);
  const body: Record<string, string> = { key, locale: sentLocale, value: text };
  if (namespace !== undefined) body.namespace = namespace;
  if (opts.status !== undefined) body.status = WIRE_STATUS[opts.status];

  const json: boolean = opts.json === true;
  const checked: Checked = opts.write === false ? NOTHING_CHECKED : await preflight(key, text, sentLocale, namespace, json, deps);
  const sent = { locale: sentLocale, namespace };

  const send = async (): Promise<SetResponse> => {
    try {
      return await deps.api.put<SetResponse>('/cli/v1/translation', body, { retryRateLimit: false });
    } catch (error) {
      // Waited out by the loop below, with the lock released.
      if (error instanceof RateLimitedError) throw error;
      if (isMissingRoute(error)) throw new CliError(EXIT.failed, KEY_ROUTES_UNSUPPORTED);
      throw explainKeyError(error, key);
    }
  };
  type Done = { res: SetResponse; local: { file: FileOutcome; line: string | undefined } };
  const unlocked = async (patchDeps: SetDeps): Promise<Done> => {
    const res: SetResponse = await send();
    if (opts.write === false) return { res, local: { file: { path: null, action: 'skipped', reason: 'no-write' }, line: undefined } };

    return { res, local: await patchLocal(res, text, sent, patchDeps, checked.located) };
  };
  const once = async (): Promise<Done> => {
    if (checked.lockPaths.length === 0) return unlocked(deps);
    let entered = false;
    let done: Done | typeof BUSY;
    try {
      // Before the lock: a failure here is a lock that cannot be set up, and the request goes unlocked.
      const locks: Set<string> = new Set(await Promise.all(checked.lockPaths.map((path) => lockPathFor(path))));
      done = await (deps.withLocks ?? withFileLocks)(
        checked.lockPaths,
        async (held): Promise<Done> => {
          entered = true;
          // The file may have changed since the unlocked check; under the lock its answer stands.
          const target = checked.target;
          if (target !== undefined) refuseIfBlocked(await judgeOnce(target.absolute, key, text, target.style), target.path, key, namespace, json, deps);
          const res: SetResponse = await send();

          return { res, local: await patchLocal(res, text, sent, deps, checked.located, { locks, held }) };
        },
        deps.lock,
      );
    } catch (error) {
      // A refusal, a failed or rate-limited request propagates; a lock that could not be set up sends the request unlocked.
      if (entered) throw error;

      return unlocked(deps);
    }
    if (done !== BUSY) return done;

    // A live holder kept the lock for the whole wait: the request goes unlocked, and the patch only tries once more.
    return unlocked({ ...deps, lock: { ...(deps.lock ?? LOCK_DEFAULTS), waitMs: 0 } });
  };

  const sleep = deps.sleep ?? ((ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)));
  let done: Done;
  for (let attempt = 0; ; attempt += 1) {
    try {
      done = await once();
      break;
    } catch (error) {
      if (!(error instanceof RateLimitedError) || attempt >= MAX_RETRIES) throw error;
      await sleep(retryDelayMs(error.retryAfter, attempt));
    }
  }
  const { res, local }: Done = done;

  if (json) {
    deps.out(JSON.stringify({ response: res, file: local.file }));

    return EXIT.ok;
  }

  deps.out(safeText(`${verbOf(res)} ${res.key} (${res.locale}) in namespace ${res.namespace}. Status: ${res.status.toLowerCase().replaceAll('_', '-')}.`));
  if (res.staleReset > 0) deps.out(`${safeCount(res.staleReset)} approved translation(s) moved back to needs-review.`);
  if (res.statusDowngraded) deps.out('Requested approved, landed needs-review: the translation has placeholder errors.');
  for (const issue of res.issues ?? []) {
    const detail: string = issue.arg !== undefined ? ` ${issue.arg}` : issue.categories !== undefined && issue.categories.length > 0 ? ` ${issue.categories.join(', ')}` : '';
    deps.out(safeText(`warning: placeholder ${issue.severity.toLowerCase()}: ${issue.code}${detail}`));
  }
  // The line may name the server's locale, namespace, or a path built from them.
  if (local.line !== undefined) deps.out(safeText(local.line));

  return EXIT.ok;
}
