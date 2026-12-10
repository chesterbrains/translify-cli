import pc from 'picocolors';

import type { PushResponse, TranslationStatus } from './commands/push.js';
import type { LintCell, LintIssue, LintResponse } from './commands/lint.js';
import type { Config, FileRule } from './config.js';
import { toFsLocale } from './patterns.js';
import { safeCount, safeText } from './safe-text.js';

const MAX_ORPHANS: number = 20;
const MAX_UNKNOWN: number = 5;
/** APPROVED gets no label: it is all a project without review ever sees. */
const STATUS_LABEL: Partial<Record<TranslationStatus, string>> = { DRAFT: 'draft', NEEDS_REVIEW: 'needs review' };

export interface PushSummary {
  dryRun: boolean;
  created: number;
  updated: number;
  unchanged: number;
  skippedFilled: number;
  unknownKeys: number;
  orphans: number;
  pruned: number;
  keysRestored: number;
  staleReset: number;
  /** Cells kept because they changed in Translify while the push ran; 0 on an older server. */
  keptNewer: number;
}

/** Totals across locales, for `--json`. */
export function summarizePush(res: PushResponse): PushSummary {
  const summary: PushSummary = {
    dryRun: res.dryRun,
    created: 0,
    updated: 0,
    unchanged: 0,
    skippedFilled: 0,
    unknownKeys: 0,
    orphans: res.orphans.length,
    pruned: res.pruned,
    keysRestored: res.keysRestored ?? 0,
    staleReset: res.staleReset ?? 0,
    keptNewer: 0,
  };
  for (const counts of Object.values(res.locales)) {
    summary.created += counts.created;
    summary.updated += counts.updated;
    summary.unchanged += counts.unchanged;
    summary.skippedFilled += counts.skippedFilled;
    summary.unknownKeys += counts.unknownKeys.length;
    summary.keptNewer += Number(counts.keptNewer) || 0;
  }

  return summary;
}

export function renderPush(res: PushResponse, view: { prune?: boolean } = {}): string {
  const lines: string[] = [res.dryRun ? pc.yellow('Dry run: nothing was written.') : pc.green('Pushed.')];

  for (const [locale, c] of Object.entries(res.locales).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    let line: string =
      `  ${pc.bold(safeText(locale).padEnd(8))} ${pc.green(`${safeCount(c.created)} created`)}, ${pc.cyan(`${safeCount(c.updated)} updated`)}, ` +
      pc.dim(`${safeCount(c.unchanged)} unchanged`);
    if (c.skippedFilled > 0) line += pc.dim(`, ${safeCount(c.skippedFilled)} kept (already translated; --overwrite-targets replaces them)`);
    if (c.keptNewer !== undefined && c.keptNewer > 0) line += pc.dim(`, ${safeCount(c.keptNewer)} kept (changed in Translify while this push ran)`);
    const label: string | undefined = c.status === undefined ? undefined : STATUS_LABEL[c.status];
    if (label !== undefined && c.created + c.updated > 0) line += pc.magenta(` · ${label}`);
    lines.push(line);
    if (c.unknownKeys.length > 0) {
      const more: string = c.unknownKeys.length > MAX_UNKNOWN ? ', …' : '';
      lines.push(
        pc.yellow(`           ${c.unknownKeys.length} unknown key(s) skipped: ${safeText(c.unknownKeys.slice(0, MAX_UNKNOWN).join(', '))}${more}`),
      );
    }
  }

  const stale: number = res.staleReset ?? 0;
  if (stale > 0) {
    lines.push(
      pc.yellow(
        `${safeCount(stale)} approved translation(s) ${res.dryRun ? 'would go' : 'went'} back to review because their source text changed.`,
      ),
    );
  }

  const restored: number = res.keysRestored ?? 0;
  if (restored > 0) {
    lines.push(pc.green(`${res.dryRun ? 'Would restore' : 'Restored'} ${safeCount(restored)} key(s) from the trash.`));
  }

  // A prune archives every orphan (it goes to the trash, purged 30 days later); `pruned` is what a dry
  // run would archive or a real push did. A real prune can archive fewer than it listed when some
  // orphans were archived from the web app meanwhile.
  const listed = res.orphans;
  if (listed.length > 0) {
    const meanwhile: number = listed.length - res.pruned;
    const header: string =
      res.pruned === 0
        ? `${listed.length} key(s) in Translify are not in your source files:`
        : res.dryRun
          ? `${listed.length} key(s) not in your source files would be moved to the trash:`
          : `Moved ${safeCount(res.pruned)} key(s) that were not in your source files to the trash (restorable for 30 days${
              meanwhile > 0 ? `; ${meanwhile} already archived meanwhile` : ''
            }):`;
    lines.push(pc.yellow(`  ${header}`));
    for (const orphan of listed.slice(0, MAX_ORPHANS)) lines.push(`    ${safeText(`${orphan.namespace}:${orphan.key}`)}`);
    if (listed.length > MAX_ORPHANS) lines.push(`    …and ${listed.length - MAX_ORPHANS} more`);
    if (res.pruned === 0 && view.prune !== true) lines.push(pc.dim('  Use --prune to move them to the trash.'));
  }
  if (res.pruned > 0 && res.dryRun) {
    lines.push(pc.yellow(`  Would move ${safeCount(res.pruned)} key(s) to the trash (restorable for 30 days).`));
  }
  // A real prune's orphan header already says it; repeat it only when there was no list.
  if (res.pruned > 0 && !res.dryRun && listed.length === 0) {
    lines.push(pc.yellow(`  Moved ${safeCount(res.pruned)} key(s) to the Translify trash (restorable for 30 days).`));
  }

  return lines.join('\n');
}

const MAX_VALUE: number = 80;
/** Where the issue text starts: 4 indent + locale 8 + 1 + severity 8 + 1. */
const VALUE_INDENT: string = ' '.repeat(22);

/** `count` is a number from a server answer: printed through `safeCount` like every other one. */
const plural = (count: number, word: string): string => `${safeCount(count)} ${word}${count === 1 ? '' : 's'}`;
const braces = (arg: string | undefined): string => `{${arg ?? '?'}}`;

/** One line of plain English per issue; a code this CLI does not know prints as-is. Arguments, messages and codes are the server's. */
const issueText = (issue: LintIssue): string => safeText(issueWords(issue));

const issueWords = (issue: LintIssue): string => {
  const categories: string = (issue.categories ?? []).join(', ');
  switch (issue.code) {
    case 'ICU_INVALID':
      return `invalid ICU: ${issue.message ?? 'parse error'}${issue.offset === undefined || issue.offset === null ? '' : ` at ${issue.offset}`}`;
    case 'PLACEHOLDER_MISSING':
      return `missing placeholder ${braces(issue.arg)}`;
    case 'PLACEHOLDER_EXTRA':
      return `unexpected placeholder ${braces(issue.arg)}`;
    case 'PLACEHOLDER_KIND_MISMATCH':
      return `placeholder ${braces(issue.arg)} is used differently than in the source`;
    case 'PLURAL_CATEGORY_MISSING':
      return `plural ${braces(issue.arg)} is missing ${categories}`;
    case 'PLURAL_CATEGORY_UNKNOWN':
      return `plural ${braces(issue.arg)} has categories this locale does not use: ${categories}`;
    default:
      return issue.code;
  }
};

const cut = (value: string): string => (value.length > MAX_VALUE ? `${value.slice(0, MAX_VALUE - 1)}…` : value);

/** A cell with issues as lint reports it, or as a refused publish names it (no `value` there). */
export type IssueCell = Pick<LintCell, 'namespace' | 'key' | 'locale' | 'issues'> & { value?: string };

/**
 * ESLint-style: namespace, then key, then one line per issue with the locale as named on disk.
 * Rows arrive sorted by the server; only the grouping headers are added here.
 */
export function renderIssueCells(cells: IssueCell[], config: Config | undefined): string[] {
  const lines: string[] = [];
  let namespace: string | undefined;
  let key: string | undefined;
  for (const cell of cells) {
    if (cell.namespace !== namespace) {
      namespace = cell.namespace;
      key = undefined;
      lines.push(pc.bold(safeText(namespace)));
    }
    if (cell.key !== key) {
      key = cell.key;
      lines.push(`  ${safeText(key)}`);
    }
    const locale: string = safeText(config === undefined ? cell.locale : toFsLocale(cell.locale, config)).padEnd(8);
    for (const issue of cell.issues) {
      const label: string = issue.severity === 'ERROR' ? pc.red('error'.padEnd(8)) : pc.yellow('warning'.padEnd(8));
      lines.push(`    ${locale} ${label} ${issueText(issue)}`);
      if (issue.code === 'ICU_INVALID' && cell.value !== undefined) {
        lines.push(`${VALUE_INDENT}${pc.dim(JSON.stringify(cut(cell.value)))}`);
      }
    }
  }

  return lines;
}

/** A cell a refused pull names: why it cannot be written in the requested XLIFF dialect. */
export interface ReasonCell {
  namespace: string;
  key: string;
  locale: string;
  reason: string;
}

const REASON_TEXT: Record<string, string> = {
  mixedIcu: 'text next to a plural or select (the whole message must be the ICU)',
  invalidPlural: 'a <plurals> without other, with an unknown quantity, or a repeated one',
  unsupportedElement: 'an <item> without type="string", <array>, or an unknown element',
  arrayGap:
    'a list with a missing item: a gap in the source list (Android: string-array item keys not contiguous from .0), or a target list only partly translated (Rails)',
  multipleIcu: 'more than one plural or select in one message',
  nestedIcu: 'a plural or select inside another one',
  ordinal: 'selectordinal has no equivalent in the target format',
  invalidIcu: 'does not parse as ICU',
  formattedArg: 'a number, date or time format with no equivalent in the target format',
  literalBrace: "a quoted literal brace ('{') cannot be loaded by the target format",
  invalidKey: 'the key is not a valid resource name for the target format (Android: letters, digits, _ and ., not starting with a digit)',
  syntax: 'the key uses printf or i18next placeholders, not ICU',
  exactMatch:
    'an exact match or offset has no plural category: =0 works only in iOS files and in Rails for a locale without a CLDR zero category; Xcode XLIFF and Android allow none',
  shapeMismatch: 'the translation is not the same shape as the source (plural vs plain text, or a different plural argument)',
  unsupportedIcu: 'a select, or other ICU the target format cannot express',
  pluralArgName: 'the plural argument is not named count, which Rails requires',
  argName: 'an argument name that is not a valid Rails interpolation name',
  keyConflict: 'the key collides with another key once written as nested YAML',
  invalidRaw: 'the stored Rails value cannot be written back as YAML',
  unsupportedVariation: 'a device variation or an unknown |==| unit (not supported)',
};

/** Like renderIssueCells: namespace, key, then one line per cell with the locale as named on disk. */
export function renderReasonCells(cells: ReasonCell[], config: Config | undefined): string[] {
  const lines: string[] = [];
  let namespace: string | undefined;
  let key: string | undefined;
  for (const cell of cells) {
    if (cell.namespace !== namespace) {
      namespace = cell.namespace;
      key = undefined;
      lines.push(pc.bold(safeText(namespace)));
    }
    if (cell.key !== key) {
      key = cell.key;
      lines.push(`  ${safeText(key)}`);
    }
    const locale: string = safeText(config === undefined ? cell.locale : toFsLocale(cell.locale, config)).padEnd(8);
    lines.push(`    ${locale} ${pc.red('error'.padEnd(8))} ${REASON_TEXT[cell.reason] ?? safeText(cell.reason)}`);
  }

  return lines;
}

/** What a files rule does with a key that is also the path above other keys; undefined when it holds both. */
const conflictOutcome = (rule: FileRule): 'json' | 'rails' | undefined => {
  if (rule.format === 'json') return (rule.jsonStyle ?? 'nested') === 'nested' ? 'json' : undefined;

  return rule.format === 'yaml' && rule.yamlDialect === 'rails' ? 'rails' : undefined;
};

const MAX_BELOW_SHOWN = 3;

/**
 * The key conflicts this repo's files cannot hold: only namespaces a nested JSON or Rails YAML rule writes are
 * listed, since every other layout keeps both keys. Informational: never an error or a warning.
 */
export function renderKeyConflicts(res: LintResponse, config: Config): string[] {
  // As in pull: a namespace that a fixed-namespace rule owns is written by those rules only, never by a `{namespace}` one.
  const outcomes = (namespace: string): Set<'json' | 'rails'> => {
    const fixed: FileRule[] = config.files.filter((rule) => rule.namespace === namespace);
    const writers: FileRule[] = fixed.length > 0 ? fixed : config.files.filter((rule) => rule.namespace === undefined);

    return new Set(writers.flatMap((rule) => conflictOutcome(rule) ?? []));
  };
  const shown = (res.keyConflicts ?? []).filter((conflict) => outcomes(conflict.namespace).size > 0);
  if (shown.length === 0) return [];

  const kinds: Set<'json' | 'rails'> = new Set(shown.flatMap((conflict) => [...outcomes(conflict.namespace)]));
  const lines: string[] = [pc.bold(`Keys that are also the path above other keys (${shown.length}):`)];
  let namespace: string | undefined;
  for (const conflict of shown) {
    if (conflict.namespace !== namespace) lines.push(safeText(conflict.namespace));
    namespace = conflict.namespace;
    const more: number = Math.max(conflict.belowCount, conflict.below.length) - Math.min(conflict.below.length, MAX_BELOW_SHOWN);
    lines.push(`  ${safeText(conflict.key)}  above  ${safeText(conflict.below.slice(0, MAX_BELOW_SHOWN).join(', '))}${more > 0 ? ` (+${more} more)` : ''}`);
  }
  if (res.keyConflictsTruncated === true) {
    // The server's count covers every namespace that was linted, also ones no nested rule here writes.
    lines.push(pc.yellow(`The server listed only the first ${res.keyConflicts?.length ?? 0} of ${safeCount(res.summary.keyConflicts ?? 0)} such keys in the namespaces linted, so this list may be incomplete.`));
  }
  if (kinds.has('json')) {
    lines.push('A nested JSON file cannot hold both: `pull` writes one and drops the other. Set "jsonStyle": "flat" on the files rule, or rename one of the two keys.');
  }
  if (kinds.has('rails')) lines.push('A Rails YAML file cannot hold both: `pull` refuses it (keyConflict). Rename one of the two keys.');
  lines.push(pc.dim('Not counted as an error or a warning.'));

  return lines;
}

export function renderLint(res: LintResponse, config: Config, view: { severity?: 'error' | 'warning' } = {}): string {
  const { errors, warnings } = res.summary;
  const conflicts: string[] = renderKeyConflicts(res, config);
  if (errors + warnings === 0) {
    const clean: string = pc.green(`✔ No issues in ${res.summary.locales.length} locale(s).`);

    return conflicts.length === 0 ? clean : [...conflicts, '', clean].join('\n');
  }

  const lines: string[] = renderIssueCells(res.cells, config);

  if (res.truncated) {
    const matched: number = view.severity === 'error' ? errors : view.severity === 'warning' ? warnings : errors + warnings;
    lines.push(
      pc.yellow(`Showing first ${res.cells.length} of ${safeCount(matched)} cells. Narrow with --namespace / --locale, or use --json.`),
    );
  }

  const perLocale: string = res.summary.locales
    .filter((row) => row.errors + row.warnings > 0)
    .map((row) => `${safeText(toFsLocale(row.locale, config))} ${safeCount(row.errors)}/${safeCount(row.warnings)}`)
    .join(' · ');
  const totals: string = `${plural(errors, 'error')}, ${plural(warnings, 'warning')}${perLocale === '' ? '' : ` — ${perLocale}`}`;
  if (conflicts.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(...conflicts);
  }
  if (lines.length > 0) lines.push('');
  lines.push(errors > 0 ? pc.red(`✖ ${totals}`) : pc.yellow(`⚠ ${totals}`));

  return lines.join('\n');
}
