import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { safeCount, safeText } from '../safe-text.js';
import type { Config } from '../config.js';
import type { ExitCode } from '../errors.js';
import type { Api } from '../http.js';
import type { Match, PathContext, WhoamiAnswer } from '../patterns.js';
import { pathContext } from '../context.js';
import { CliError, EXIT } from '../errors.js';
import { BUSY, withFileLock, type LockOptions } from '../file-lock.js';
import { findFiles } from '../patterns.js';
import { renderPush, summarizePush } from '../render.js';

export interface PushOptions {
  dryRun?: boolean;
  overwriteTargets?: boolean;
  prune?: boolean;
  yes?: boolean;
  namespace?: string;
  json?: boolean;
  /** Keep running and push source-locale files when they change (`runWatch`). */
  watch?: boolean;
  /** With `watch`: the quiet period in milliseconds, as typed. */
  debounce?: string;
  /** Status target cells land in. Omitted → the server decides from the project's review setting. */
  status?: PushStatusFlag;
}

export const PUSH_STATUSES = ['draft', 'needs-review', 'approved'] as const;
export type PushStatusFlag = (typeof PUSH_STATUSES)[number];
export type TranslationStatus = 'DRAFT' | 'NEEDS_REVIEW' | 'APPROVED';

export const WIRE_STATUS: Record<PushStatusFlag, TranslationStatus> = {
  draft: 'DRAFT',
  'needs-review': 'NEEDS_REVIEW',
  approved: 'APPROVED',
};

export interface LocaleCounts {
  created: number;
  updated: number;
  unchanged: number;
  skippedFilled: number;
  unknownKeys: string[];
  /** Cells kept because they changed in Translify at or after `since`, while this push ran. Absent on an older server. */
  keptNewer?: number;
  /** Status the cells written for this locale landed in. Absent on an older server. */
  status?: TranslationStatus;
}

/** The BE's push response; the same shape for a dry run and a real push. */
export interface PushResponse {
  dryRun: boolean;
  locales: Record<string, LocaleCounts>;
  /** Keys in the pushed namespaces that no source file names. A prune archives every one of them (they go to the trash). */
  orphans: Array<{ namespace: string; key: string }>;
  /** Orphans a prune archived (a dry run: would archive). */
  pruned: number;
  /** Archived keys a source file named, restored from the trash in place. Absent on an older server. */
  keysRestored?: number;
  /** Existing keys whose description or metadata the push changed; their cells may all be unchanged. Absent on an older server. */
  keysUpdated?: number;
  /** Approved targets demoted to needs-review because this push changed their source. Absent on an older server. */
  staleReset?: number;
  /** Hex SHA-256 of the orphans; a confirmed prune sends it back. Absent on an older server. */
  pruneDigest?: string;
  /** Non-blocking notes from the server (e.g. an XLIFF <file original> that differs from the rule). Absent when none. */
  warnings?: string[];
}

export interface PushDeps {
  cwd: string;
  config: Config;
  api: Api;
  isTty: boolean;
  confirm: (question: string) => Promise<boolean>;
  /** stdout: the result. */
  out: (line: string) => void;
  /** stderr: hints, refusals, and the preview when stdout carries JSON. */
  err: (line: string) => void;
  /** Lock timings for reading files; the defaults outside tests. */
  lock?: LockOptions;
  /** Test seam: the lock itself. */
  withLock?: typeof withFileLock;
}

export interface Upload {
  match: Match;
  field: string;
  /** Copied into a plain ArrayBuffer: `File` does not accept a pooled Buffer's type. */
  bytes: Uint8Array<ArrayBuffer>;
}

export const PUSH_PATH: string = '/cli/v1/push';
const MAX_FILES: number = 500;

/** One form field per file (`file0`, `file1`, …): the server matches by field, never by filename. */
export const buildForm = (uploads: Upload[], opts: PushOptions, dryRun: boolean, prune: boolean,
  pruneDigest?: string,
  since?: string,
): FormData => {
  const form: FormData = new FormData();
  form.set(
    'manifest',
    JSON.stringify(
      uploads.map(({ field, match }) => ({
        field,
        path: match.path,
        format: match.rule.format,
        locale: match.locale,
        namespace: match.namespace,
        ...(match.rule.format === 'xliff' && match.rule.xliffDialect !== undefined ? { dialect: match.rule.xliffDialect } : {}),
        ...(match.rule.format === 'xliff' && match.rule.xliffOriginal !== undefined ? { original: match.rule.xliffOriginal } : {}),
        ...(match.rule.format === 'yaml' && match.rule.yamlDialect !== undefined
          ? {
              dialect: match.rule.yamlDialect,
              ...(match.rule.yamlDialect === 'rails' && match.diskLocale !== undefined ? { fileLocale: match.diskLocale } : {}),
            }
          : {}),
      })),
    ),
  );
  form.set('dryRun', String(dryRun));
  form.set('overwriteTargets', String(opts.overwriteTargets === true));
  form.set('prune', String(prune));
  if (pruneDigest !== undefined) form.set('pruneDigest', pruneDigest);
  // Only a server that answered `now` knows the field; an older one refuses unknown body fields.
  if (since !== undefined) form.set('since', since);
  // No default on the wire: the server resolves an absent status from the project's review setting.
  if (opts.status !== undefined) form.set('status', WIRE_STATUS[opts.status]);
  for (const { field, match, bytes } of uploads) form.append(field, new File([bytes], match.path));

  return form;
};

export interface ReadLock {
  withLock?: typeof withFileLock;
  lock?: LockOptions;
  /** Told why, when the lock could not be set up at all and the file is read without it. */
  onUnavailable?: (reason: string) => void;
}

/** Thrown by `readLocked` when another process held the file's lock for the whole wait. */
export class LockBusyError extends Error {
  constructor() {
    super('another translify process holds its lock');
  }
}

/**
 * A file's bytes, read under its lock: a `set` holds it from before its request until its local write, so this
 * waits for that write instead of reading around it (TRLIFY-314). Throws `LockBusyError` when the lock was not had
 * in time, so the caller decides (push reads plainly and says so, watch skips the file this pass). A lock that cannot
 * be set up at all (temp folder full or read-only) reads the file plainly, as `set` then writes without one, and
 * `onUnavailable` is told why so the caller can say so.
 */
export const readLocked = async (absolute: string, deps: ReadLock = {}): Promise<Uint8Array<ArrayBuffer>> => {
  let locked: Uint8Array<ArrayBuffer> | typeof BUSY;
  let entered = false;
  try {
    locked = await (deps.withLock ?? withFileLock)(
      absolute,
      async () => {
        entered = true;

        return new Uint8Array(await readFile(absolute));
      },
      deps.lock,
    );
  } catch (error) {
    if (!entered) deps.onUnavailable?.(error instanceof Error ? error.message : String(error));

    return new Uint8Array(await readFile(absolute));
  }
  if (locked === BUSY) throw new LockBusyError();

  return locked;
};

/**
 * The matched files' bytes, each under the form field the manifest names. A file whose lock stayed busy is read
 * plainly and named in `unlocked`, in match order: a `set` holding it may land in Translify and then be overwritten.
 */
export const readUploads = async (
  matches: Match[],
  cwd: string,
  lock: ReadLock = {},
): Promise<{ uploads: Upload[]; unlocked: string[]; unavailable: Array<{ path: string; reason: string }> }> => {
  const busy: boolean[] = matches.map(() => false);
  const reasons: Array<string | undefined> = matches.map(() => undefined);
  const uploads: Upload[] = await Promise.all(
    matches.map(async (match, index) => {
      const absolute: string = join(cwd, match.path);
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        bytes = await readLocked(absolute, {
          ...lock,
          onUnavailable: (reason) => {
            reasons[index] = reason;
          },
        });
      } catch (error) {
        if (!(error instanceof LockBusyError)) throw error;
        busy[index] = true;
        bytes = new Uint8Array(await readFile(absolute));
      }

      return { match, field: `file${index}`, bytes };
    }),
  );

  return {
    uploads,
    unlocked: matches.filter((_, index) => busy[index]).map((match) => match.path),
    unavailable: matches.flatMap((match, index) => (reasons[index] === undefined ? [] : [{ path: match.path, reason: reasons[index] }])),
  };
};

/**
 * What a confirmed push would destroy, from its dry run. `updated` also counts
 * source-locale edits, which happen without the flag, so overwrites are the
 * target locales' `updated` only; the source locale comes from whoami.
 */
const describeDamage = (preview: PushResponse, opts: PushOptions, me: WhoamiAnswer): string[] => {
  const damage: string[] = [];
  // Every orphan is archived, live ones included: they keep serving until the next publish.
  const archivable: number = preview.orphans.length;
  if (opts.prune === true && archivable > 0) {
    damage.push(`move ${archivable} key(s) and their translations to the trash (restorable for 30 days in Translify)`);
  }
  if (opts.overwriteTargets === true) {
    // Null when the project has no default locale: then every locale's updates count.
    const defaultLocale: string | null = me.project?.defaultLocale ?? null;
    const overwritten: Array<[string, number]> = Object.entries(preview.locales)
      .filter(([locale, counts]) => locale !== defaultLocale && counts.updated > 0)
      .map(([locale, counts]) => [locale, counts.updated]);
    const total: number = overwritten.reduce((sum, [, count]) => sum + count, 0);
    if (total > 0) {
      // Locale codes and counts of the dry run's answer, shown in a question the user answers.
      const byLocale: string = overwritten.map(([locale, count]) => `${safeText(locale)}: ${safeCount(count)}`).join(', ');
      damage.push(`overwrite ${safeCount(total)} existing translation(s) (${byLocale})`);
    }
  }

  return damage;
};

export async function runPush(opts: PushOptions, deps: PushDeps): Promise<ExitCode> {
  const context: PathContext = await pathContext(deps.config, deps.api);
  // Before any file is read: an edit made in Translify from here on is newer than what these files hold. A failed
  // whoami fails the push (a silent push without since would drop that protection); one with no `now` is an older
  // server, which knows no since. The answer `pathContext` already read is reused, so an older server is asked once.
  const me: WhoamiAnswer = context.whoami ?? (await deps.api.get<WhoamiAnswer>('/cli/v1/whoami'));
  const since: string | undefined = typeof me.now === 'string' ? me.now : undefined;
  const matches: Match[] = (await findFiles(deps.config, deps.cwd, context)).filter(
    (match) => opts.namespace === undefined || match.namespace === opts.namespace,
  );
  if (matches.length === 0) {
    const scope: string = opts.namespace === undefined ? '' : ` for namespace "${opts.namespace}"`;
    deps.err(`No files matched the translify.json patterns${scope}.`);

    return EXIT.failed;
  }

  if (matches.length > MAX_FILES) {
    throw new CliError(EXIT.failed, `Too many files (${matches.length} > ${MAX_FILES}): split the push with --namespace.`);
  }

  const { uploads, unlocked, unavailable } = await readUploads(matches, deps.cwd, deps);
  for (const path of unlocked) {
    deps.err(`warning: ${safeText(path)} was read without its lock (another translify process held it); a set running at the same time may be overwritten.`);
  }
  for (const { path, reason } of unavailable) {
    deps.err(
      `warning: ${safeText(path)} was read without its lock (the lock could not be set up: ${safeText(reason)}); a set running at the same time may be overwritten.`,
    );
  }
  const show = (res: PushResponse, preview?: PushResponse): void => {
    if (opts.json !== true) for (const warning of res.warnings ?? []) deps.out(`warning: ${safeText(warning)}`);
    deps.out(
      opts.json === true
        ? JSON.stringify({ preview, response: res, summary: summarizePush(res) })
        : renderPush(res, { prune: opts.prune === true }),
    );
  };

  const destructive: boolean = opts.prune === true || opts.overwriteTargets === true;
  if (opts.dryRun === true || !destructive) {
    // Plain push or an explicit dry run: one request, nothing to confirm.
    show(await deps.api.post<PushResponse>(PUSH_PATH, buildForm(uploads, opts, opts.dryRun === true, opts.prune === true, undefined, since)));

    return EXIT.ok;
  }

  const preview: PushResponse = await deps.api.post<PushResponse>(PUSH_PATH, buildForm(uploads, opts, true, opts.prune === true, undefined, since));
  if (opts.prune === true && typeof preview.pruneDigest !== 'string') {
    deps.err(
      'This server cannot confirm a prune (its dry run returned no pruneDigest), so --prune would archive without a bound. ' +
        'Nothing was changed. Upgrade the Translify server, or push without --prune.',
    );

    return EXIT.failed;
  }
  const damage: string[] = describeDamage(preview, opts, me);

  // Nothing would be archived or overwritten: no question to ask (F19).
  if (damage.length > 0) {
    // With --json, stdout is reserved for the final document.
    (opts.json === true ? deps.err : deps.out)(renderPush(preview));
    const question: string = `This will ${damage.join(' and ')}. Continue?`;
    if (opts.yes !== true) {
      if (!deps.isTty) {
        deps.err(`${question}\nRefusing without a terminal; nothing was changed. Re-run with --yes to confirm.`);

        return EXIT.failed;
      }
      if (!(await deps.confirm(question))) {
        deps.err('Cancelled; nothing was changed.');

        return EXIT.failed;
      }
    }
  }

  // With orphans the real push sends the digest of the list the user confirmed: if the server's orphan
  // set differs it answers 409 ORPHANS_CHANGED and writes nothing. With none, there is nothing to prune.
  const prune: boolean = opts.prune === true && preview.orphans.length > 0;
  const res: PushResponse = await deps.api.post<PushResponse>(
    PUSH_PATH,
    buildForm(uploads, opts, false, prune, prune ? preview.pruneDigest : undefined, since),
  );
  show(res, preview);

  return EXIT.ok;
}
