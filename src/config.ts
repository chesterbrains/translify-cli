import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

import { CliError, EXIT } from './errors.js';

// Same shapes the BE validates, so a bad value fails here with a field path instead of as a 4xx.
const NAMESPACE = /^[a-z0-9-]+$/;
const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/** The two Symfony YAML dialects: legacy `%name%` + pipe plurals, and `+intl-icu` ICU verbatim. */
export const isSymfonyDialect = (dialect: string | undefined): boolean => dialect === 'symfony' || dialect === 'symfony-icu';

const fileRule = z
  .object({
    pattern: z
      .string()
      .min(1)
      .refine((value) => value.includes('{locale}'), { message: 'must contain {locale}' })
      .refine((value) => value.split('{locale}').length <= 2 && value.split('{namespace}').length <= 2, {
        message: 'may use each of {locale} and {namespace} only once',
      }),
    format: z.enum(['json', 'xliff', 'arb', 'android', 'strings', 'stringsdict', 'yaml']),
    namespace: z.string().regex(NAMESPACE, 'must be lowercase kebab-case').max(64).optional(),
    jsonStyle: z.enum(['nested', 'flat']).optional(),
    xliffDialect: z.enum(['angular', 'xcode']).optional(),
    xliffOriginal: z.string().min(1).max(512).optional(),
    yamlDialect: z.enum(['rails', 'symfony', 'symfony-icu']).optional(),
  })
  .strict()
  .superRefine((rule, ctx) => {
    const hasPlaceholder: boolean = rule.pattern.includes('{namespace}');
    const rails: boolean = rule.format === 'yaml' && rule.yamlDialect === 'rails';
    const symfony: boolean = rule.format === 'yaml' && isSymfonyDialect(rule.yamlDialect);
    if (rule.format === 'arb' && rule.namespace === undefined) {
      ctx.addIssue({ code: 'custom', path: ['namespace'], message: 'ARB files need a fixed namespace' });
    } else if (rule.format === 'android' && rule.namespace === undefined) {
      ctx.addIssue({ code: 'custom', path: ['namespace'], message: 'Android files need a fixed namespace' });
    } else if (rails && rule.namespace === undefined) {
      ctx.addIssue({ code: 'custom', path: ['namespace'], message: 'Rails YAML files need a fixed namespace' });
    } else if ((rule.format === 'strings' || rule.format === 'stringsdict') && rule.namespace === undefined) {
      ctx.addIssue({ code: 'custom', path: ['namespace'], message: '.strings files need a fixed namespace' });
    } else if (!hasPlaceholder && rule.namespace === undefined) {
      ctx.addIssue({ code: 'custom', path: ['namespace'], message: 'needed when the pattern has no {namespace}' });
    }
    if (hasPlaceholder && (rule.format === 'strings' || rule.format === 'stringsdict')) {
      ctx.addIssue({ code: 'custom', path: ['pattern'], message: `{namespace} does not apply to format "${rule.format}"` });
    }
    if (hasPlaceholder && rails) {
      ctx.addIssue({ code: 'custom', path: ['pattern'], message: '{namespace} does not apply to yamlDialect "rails"' });
    }
    if (rule.jsonStyle !== undefined && rule.format !== 'json' && !symfony) {
      ctx.addIssue({ code: 'custom', path: ['jsonStyle'], message: 'only applies to format "json" or a Symfony yamlDialect' });
    }
    if (rule.xliffDialect !== undefined && rule.format !== 'xliff') {
      ctx.addIssue({ code: 'custom', path: ['xliffDialect'], message: 'only applies to format "xliff"' });
    }
    if (rule.yamlDialect !== undefined && rule.format !== 'yaml') {
      ctx.addIssue({ code: 'custom', path: ['yamlDialect'], message: 'only applies to format "yaml"' });
    }
    if (rule.format === 'yaml' && rule.yamlDialect === undefined) {
      ctx.addIssue({ code: 'custom', path: ['yamlDialect'], message: 'required with format "yaml"' });
    }
    if (rule.xliffOriginal !== undefined && rule.xliffDialect !== 'xcode') {
      ctx.addIssue({ code: 'custom', path: ['xliffOriginal'], message: 'only applies to xliffDialect "xcode"' });
    }
    if (rule.xliffDialect === 'xcode' && rule.xliffOriginal === undefined) {
      ctx.addIssue({ code: 'custom', path: ['xliffOriginal'], message: 'required with xliffDialect "xcode"' });
    }
  })
  .transform((rule) => {
    if (rule.format === 'json') return { ...rule, jsonStyle: rule.jsonStyle ?? 'nested' };
    if (rule.format === 'yaml' && isSymfonyDialect(rule.yamlDialect)) {
      return { ...rule, jsonStyle: rule.jsonStyle ?? 'flat' };
    }

    return rule;
  });

const configSchema = z
  .object({
    $schema: z.string().optional(),
    apiUrl: z.url(),
    files: z.array(fileRule),
    // filesystem locale -> Translify code; the target must already be a valid Translify locale
    locales: z.record(z.string(), z.string().regex(LOCALE, 'must be a locale code such as en-US')).default({}),
  })
  .strict()
  .superRefine((config, ctx) => {
    // The map must be a bijection that cannot chain, or pull and push disagree on a cell's file.
    const seen = new Map<string, string>();
    for (const [disk, code] of Object.entries(config.locales)) {
      const first: string | undefined = seen.get(code);
      if (first !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['locales', disk], message: `maps to ${code}, already the target of ${first}` });
      }
      seen.set(code, disk);
      if (code !== disk && Object.hasOwn(config.locales, code)) {
        ctx.addIssue({ code: 'custom', path: ['locales', disk], message: `target ${code} is itself a mapped disk locale` });
      }
    }
  });

export type Config = Omit<z.infer<typeof configSchema>, '$schema'>;
export type FileRule = Config['files'][number];
export type Format = FileRule['format'];

/** Reads of a torn or briefly locked `translify.json` before giving up (TRLIFY-315). */
export const CONFIG_READ_RETRIES: number = 3;
/** Wait between those reads. */
export const CONFIG_READ_RETRY_MS: number = 100;

const MISSING_CONFIG: string = 'No translify.json here. Run `translify init` to create one.';
const INVALID_CONFIG: string = 'translify.json is not valid JSON.';

export interface LoadConfigDeps {
  readText?: (path: string) => Promise<string>;
  wait?: (ms: number) => Promise<void>;
}

const errorCode = (error: unknown): unknown => (typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined);

/**
 * The parsed JSON of `translify.json`. `translify init` rewrites a hard-linked config in place (truncate, then
 * write), and on Windows a file being replaced is briefly unopenable: a command starting then would read it empty,
 * half written or not at all (TRLIFY-315). A torn read never parses, so a read that fails for any reason but a
 * missing file, or text that does not parse, is read again, up to `CONFIG_READ_RETRIES` times, `CONFIG_READ_RETRY_MS`
 * apart, before it fails with the message of its last failure. A missing file fails at once.
 */
async function readConfigJson(path: string, deps: LoadConfigDeps): Promise<unknown> {
  const readText = deps.readText ?? ((file: string) => readFile(file, 'utf8'));
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let message: string = INVALID_CONFIG;
  for (let attempt = 0; attempt <= CONFIG_READ_RETRIES; attempt++) {
    if (attempt > 0) await wait(CONFIG_READ_RETRY_MS);
    let raw: string;
    try {
      raw = await readText(path);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') throw new CliError(EXIT.failed, MISSING_CONFIG);
      message = MISSING_CONFIG;
      continue;
    }
    try {
      return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    } catch {
      message = INVALID_CONFIG;
    }
  }
  throw new CliError(EXIT.failed, message);
}

export async function loadConfig(cwd: string, deps: LoadConfigDeps = {}): Promise<Config> {
  const json: unknown = await readConfigJson(join(cwd, 'translify.json'), deps);

  if (typeof json === 'object' && json !== null && Object.keys(json).some((key) => /key|secret|token/i.test(key))) {
    throw new CliError(EXIT.failed, 'Never put a key in translify.json — set TRANSLIFY_SECRET_KEY or run `translify login`.');
  }

  const parsed = configSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new CliError(EXIT.failed, `translify.json: ${issue?.path.join('.')} ${issue?.message}`);
  }

  const { apiUrl, files, locales } = parsed.data;

  return { apiUrl, files, locales };
}
