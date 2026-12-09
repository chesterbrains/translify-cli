import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { Config } from '../config.js';
import { CliError, EXIT } from '../errors.js';
import { lockPathFor, withFileLock } from '../file-lock.js';
import { runPull } from './pull.js';

const config: Config = {
  apiUrl: 'https://x/api',
  files: [
    { pattern: 'locales/{locale}/{namespace}.json', format: 'json', jsonStyle: 'flat' },
    { pattern: 'lib/l10n/app_{locale}.arb', format: 'arb', namespace: 'app' },
  ],
  locales: { en_US: 'en-US' },
};

const api = () => ({
  get: vi.fn(async (_path: string, query: Record<string, string>) =>
    query.format === 'json'
      ? { files: [{ locale: 'it', namespace: 'cart', format: 'json', content: '{\n  "a": "A"\n}\n' }], warnings: [] }
      : { files: [{ locale: 'en-US', namespace: 'app', format: 'arb', content: '{\n  "@@locale": "en-US"\n}\n' }], warnings: [] },
  ),
});

const tmp = (): Promise<string> => mkdtemp(join(tmpdir(), 'tfy-'));
const quiet = (): undefined => undefined;

describe('runPull', () => {
  it('requests each rule with its format and options, and writes mapped paths', async () => {
    const cwd = await tmp();
    const client = api();
    const code = await runPull({}, { cwd, config, api: client as never, out: quiet });

    expect(code).toBe(0);
    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', { format: 'json', jsonStyle: 'flat' });
    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', { format: 'arb', namespaces: 'app' });
    expect(await readFile(join(cwd, 'locales/it/cart.json'), 'utf8')).toBe('{\n  "a": "A"\n}\n');
    expect(await readFile(join(cwd, 'lib/l10n/app_en_US.arb'), 'utf8')).toContain('@@locale');
  });

  it('status reports drift with exit 1 and writes nothing', async () => {
    const cwd = await tmp();
    await mkdir(join(cwd, 'locales/it'), { recursive: true });
    await writeFile(join(cwd, 'locales/it/cart.json'), '{\n  "a": "old"\n}\n');
    const lines: string[] = [];

    const code = await runPull({ check: true }, { cwd, config, api: api() as never, out: (line) => lines.push(line) });

    expect(code).toBe(1);
    expect(lines.join('\n')).toMatch(/locales\/it\/cart\.json/);
    expect(lines.join('\n')).toMatch(/lib\/l10n\/app_en_US\.arb/);
    expect(await readFile(join(cwd, 'locales/it/cart.json'), 'utf8')).toContain('old');
    await expect(stat(join(cwd, 'lib'))).rejects.toThrow();
  });

  it('status exits 0 when files match byte for byte', async () => {
    const cwd = await tmp();
    await runPull({}, { cwd, config, api: api() as never, out: quiet });

    expect(await runPull({ check: true }, { cwd, config, api: api() as never, out: quiet })).toBe(0);
  });

  it('passes --from and narrows locale/namespace', async () => {
    const client = api();
    await runPull(
      { from: 'env:production', locale: 'en_US', namespace: 'cart' },
      { cwd: await tmp(), config, api: client as never, out: quiet },
    );

    expect(client.get).toHaveBeenCalledTimes(1);
    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', {
      format: 'json',
      jsonStyle: 'flat',
      from: 'env:production',
      locales: 'en-US',
      namespaces: 'cart',
    });
  });

  it('a second pull rewrites nothing and leaves the bytes identical', async () => {
    const cwd = await tmp();
    await runPull({}, { cwd, config, api: api() as never, out: quiet });
    const path = join(cwd, 'locales/it/cart.json');
    const before = await stat(path);
    const bytes = await readFile(path);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const lines: string[] = [];

    await runPull({}, { cwd, config, api: api() as never, out: (line) => lines.push(line) });

    expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
    expect(await readFile(path)).toEqual(bytes);
    expect(lines.join('\n')).toMatch(/Nothing to update/);
  });

  it('writes content as received, including CRLF', async () => {
    const cwd = await tmp();
    const client = {
      get: vi.fn(async () => ({ files: [{ locale: 'it', namespace: 'cart', format: 'json', content: '{\r\n}\r\n' }], warnings: [] })),
    };
    await runPull({}, { cwd, config: { ...config, files: [config.files[0]!] }, api: client as never, out: quiet });

    expect(await readFile(join(cwd, 'locales/it/cart.json'), 'utf8')).toBe('{\r\n}\r\n');
  });

  it('does not write namespaces claimed by a fixed-namespace rule (F20)', async () => {
    const cwd = await tmp();
    const client = {
      get: vi.fn(async (_p: string, q: Record<string, string>) => (q.format !== 'json' ? { files: [], warnings: [] } : {
        files: [
          { locale: 'it', namespace: 'cart', format: 'json', content: '{}\n' },
          { locale: 'it', namespace: 'app', format: 'json', content: '{}\n' },
          { locale: 'it', namespace: 'web', format: 'json', content: '{}\n' },
        ],
        warnings: [],
      })),
    };
    const cfg: Config = {
      ...config,
      files: [config.files[0]!, config.files[1]!, { pattern: 'xlf/{locale}.xlf', format: 'xliff', namespace: 'web' }],
    };
    const code = await runPull({}, { cwd, config: cfg, api: client as never, out: quiet });

    expect(code).toBe(0);
    await expect(stat(join(cwd, 'locales/it/cart.json'))).resolves.toBeDefined();
    await expect(stat(join(cwd, 'locales/it/app.json'))).rejects.toThrow();
    await expect(stat(join(cwd, 'locales/it/web.json'))).rejects.toThrow();
  });

  it('--namespace skips rules with a different fixed namespace and requests only X for {namespace} rules', async () => {
    const client = api();
    await runPull({ namespace: 'app' }, { cwd: await tmp(), config, api: client as never, out: quiet });

    expect(client.get).toHaveBeenCalledTimes(1);
    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', { format: 'arb', namespaces: 'app' });
  });

  it('prints server warnings and suggests flat for the nested conflict', async () => {
    const client = {
      get: vi.fn(async () => ({
        files: [],
        warnings: ['it/cart: nested JSON cannot hold both "a" and keys below it; use jsonStyle "flat"', 'other'],
      })),
    };
    const lines: string[] = [];
    const nested: Config = { ...config, files: [{ pattern: 'l/{locale}/{namespace}.json', format: 'json', jsonStyle: 'nested' }] };
    await runPull({}, { cwd: await tmp(), config: nested, api: client as never, out: (l) => lines.push(l) });

    expect(lines.filter((l) => l.startsWith('warning: '))).toHaveLength(2);
    expect(lines.join('\n')).toMatch(/"jsonStyle": "flat"/);
  });

  it('maps a server locale back to its disk locale', async () => {
    const cwd = await tmp();
    const client = { get: vi.fn(async () => ({ files: [{ locale: 'en-US', namespace: 'cart', format: 'json', content: '{}\n' }], warnings: [] })) };
    await runPull({}, { cwd, config: { ...config, files: [config.files[0]!] }, api: client as never, out: quiet });

    expect(await readFile(join(cwd, 'locales/en_US/cart.json'), 'utf8')).toBe('{}\n');
  });

  it('a path built from a server name with a control character is listed escaped', async () => {
    const cwd = await tmp();
    const client = { get: vi.fn(async () => ({ files: [{ locale: 'it', namespace: 'ca\x07rt', format: 'json', content: '{}\n' }], warnings: [] })) };
    const printed: string[] = [];
    await runPull({}, { cwd, config: { ...config, files: [config.files[0]!] }, api: client as never, out: (line) => printed.push(line) });

    expect(printed.join('\n')).toContain('  locales/it/ca\\x07rt.json (new)');
    expect(printed.join('\n')).not.toContain('\x07');
  });

  it('refuses a path that escapes the repo', async () => {
    const cwd = await tmp();
    const client = { get: vi.fn(async () => ({ files: [{ locale: 'it', namespace: '../../../evil', format: 'json', content: '{}\n' }], warnings: [] })) };

    await expect(
      runPull({}, { cwd, config: { ...config, files: [config.files[0]!] }, api: client as never, out: quiet }),
    ).rejects.toBeInstanceOf(CliError);
  });

  it('a folder whose name merely starts with two dots is inside the repo', async () => {
    const cwd = await tmp();
    const dotted: Config = { ...config, files: [{ pattern: '..locales/{locale}/{namespace}.json', format: 'json', jsonStyle: 'flat' }] };
    expect(await runPull({}, { cwd, config: dotted, api: api() as never, out: quiet })).toBe(EXIT.ok);
    expect(await readFile(join(cwd, '..locales/it/cart.json'), 'utf8')).toBe('{\n  "a": "A"\n}\n');
  });

  it('--json prints the raw responses and a summary', async () => {
    const lines: string[] = [];
    await runPull({ json: true, check: true }, { cwd: await tmp(), config, api: api() as never, out: (l) => lines.push(l) });

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!);
    expect(parsed.responses).toHaveLength(2);
    expect(parsed.summary.changed).toEqual(expect.arrayContaining(['locales/it/cart.json']));
  });

  it('refuses two server locales that back-map to one file, writing nothing', async () => {
    const cwd = await tmp();
    const client = {
      get: vi.fn(async () => ({
        files: [
          { locale: 'it', namespace: 'cart', format: 'json', content: '{}\n' },
          { locale: 'it-IT', namespace: 'cart', format: 'json', content: '{"a":"b"}\n' },
        ],
        warnings: [],
      })),
    };
    const cfg: Config = { ...config, files: [config.files[0]!], locales: { it: 'it-IT' } };

    await expect(runPull({}, { cwd, config: cfg, api: client as never, out: quiet })).rejects.toThrow(/it\/cart.*it-IT\/cart/);
    await expect(stat(join(cwd, 'locales'))).rejects.toThrow();
  });

  it('writes nothing when a later request fails', async () => {
    const cwd = await tmp();
    let calls = 0;
    const client = {
      get: vi.fn(async (_p: string, q: Record<string, string>) => {
        if (++calls === 2) throw new CliError(1, 'boom');
        return api().get('/cli/v1/pull', q);
      }),
    };

    await expect(runPull({}, { cwd, config, api: client as never, out: quiet })).rejects.toThrow('boom');
    await expect(stat(join(cwd, 'locales'))).rejects.toThrow();
  });

  it('names translify.json in the flat hint', async () => {
    const lines: string[] = [];
    const client = { get: vi.fn(async () => ({ files: [], warnings: ['nested JSON cannot hold both "a" and keys below it'] })) };
    await runPull({}, { cwd: await tmp(), config: { ...config, files: [config.files[0]!] }, api: client as never, out: (l) => lines.push(l) });

    expect(lines.join('\n')).toContain('translify.json');
    expect(lines.join('\n')).not.toContain('translify.config.json');
  });

  it('rewrites ARB @@locale to the disk locale, byte-stable across runs', async () => {
    const cwd = await tmp();
    const client = {
      get: vi.fn(async () => ({
        files: [{ locale: 'en-US', namespace: 'app', format: 'arb', content: '{\n  "@@locale": "en-US",\n  "hi": "Hi"\n}\n' }],
        warnings: [],
      })),
    };
    const only: Config = { ...config, files: [config.files[1]!] };
    await runPull({}, { cwd, config: only, api: client as never, out: quiet });
    const path = join(cwd, 'lib/l10n/app_en_US.arb');

    expect(await readFile(path, 'utf8')).toBe('{\n  "@@locale": "en_US",\n  "hi": "Hi"\n}\n');

    const lines: string[] = [];
    const before = await stat(path);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await runPull({ check: true }, { cwd, config: only, api: client as never, out: (l) => lines.push(l) })).toBe(0);
    await runPull({}, { cwd, config: only, api: client as never, out: quiet });
    expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
  });

  it('accepts the underscore @@locale form the server may already send', async () => {
    const cwd = await tmp();
    const client = {
      get: vi.fn(async () => ({
        files: [{ locale: 'en-US', namespace: 'app', format: 'arb', content: '{\n  "@@locale": "en_US"\n}\n' }],
        warnings: [],
      })),
    };
    const only: Config = { ...config, files: [config.files[1]!] };
    await runPull({}, { cwd, config: only, api: client as never, out: quiet });

    expect(await readFile(join(cwd, 'lib/l10n/app_en_US.arb'), 'utf8')).toBe('{\n  "@@locale": "en_US"\n}\n');
  });

  it('treats a CRLF + BOM checkout as unchanged: no drift, no write', async () => {
    const cwd = await tmp();
    await mkdir(join(cwd, 'locales/it'), { recursive: true });
    const path = join(cwd, 'locales/it/cart.json');
    await writeFile(path, '\uFEFF{\r\n  "a": "A"\r\n}\r\n');
    const before = await stat(path);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const only: Config = { ...config, files: [config.files[0]!] };

    expect(await runPull({ check: true }, { cwd, config: only, api: api() as never, out: quiet })).toBe(0);
    expect(await runPull({}, { cwd, config: only, api: api() as never, out: quiet })).toBe(0);
    expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
    expect(await readFile(path, 'utf8')).toContain('\r\n');
  });

  it('--only-approved asks every rule for approved text', async () => {
    const client = api();
    await runPull({ onlyApproved: true }, { cwd: await tmp(), config, api: client as never, out: quiet });

    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', { format: 'json', jsonStyle: 'flat', approvedOnly: 'true' });
    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', { format: 'arb', namespaces: 'app', approvedOnly: 'true' });
  });

  it('--only-approved also applies to status', async () => {
    const client = api();
    await runPull({ onlyApproved: true, check: true }, { cwd: await tmp(), config, api: client as never, out: quiet });

    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', { format: 'json', jsonStyle: 'flat', approvedOnly: 'true' });
  });

  it('--only-approved with an env: source exits 1 before any request', async () => {
    const client = api();
    const pending = runPull(
      { onlyApproved: true, from: 'env:production' },
      { cwd: await tmp(), config, api: client as never, out: quiet },
    );

    await expect(pending).rejects.toMatchObject({ exitCode: 1, message: expect.stringMatching(/--from working only/) });
    expect(client.get).not.toHaveBeenCalled();
  });

  it('--only-approved with an explicit --from working is allowed', async () => {
    const client = api();
    await runPull({ onlyApproved: true, from: 'working' }, { cwd: await tmp(), config, api: client as never, out: quiet });

    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', {
      format: 'json',
      jsonStyle: 'flat',
      from: 'working',
      approvedOnly: 'true',
    });
  });
});

describe('runPull xliffDialect', () => {
  const withXliff: Config = {
    apiUrl: 'https://x/api',
    files: [{ pattern: 'src/locale/messages.{locale}.xlf', format: 'xliff', namespace: 'web', xliffDialect: 'angular' }],
    locales: {},
  };

  it('forwards xliffDialect as dialect', async () => {
    const client = {
      get: vi.fn(async () => ({ files: [{ locale: 'it', namespace: 'web', format: 'xliff', content: '<xliff/>\n' }], warnings: [] })),
    };
    await runPull({}, { cwd: await tmp(), config: withXliff, api: client as never, out: quiet });

    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', { format: 'xliff', dialect: 'angular', namespaces: 'web' });
  });

  it('renders XLIFF_DIALECT_UNSUPPORTED like lint, exit 6, writes nothing', async () => {
    const cwd = await tmp();
    const body = {
      code: 'XLIFF_DIALECT_UNSUPPORTED',
      total: 2,
      cells: [
        { namespace: 'web', key: 'mixed', locale: 'en', reason: 'mixedIcu' },
        { namespace: 'web', key: 'price', locale: 'en', reason: 'formattedArg' },
      ],
    };
    const client = {
      get: vi.fn(async () => {
        throw new CliError(6, 'x', body);
      }),
    };

    const failure: unknown = await runPull({}, { cwd, config: withXliff, api: client as never, out: quiet }).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).exitCode).toBe(6);
    expect((failure as CliError).message).toMatch(/Pull refused: 2 translation\(s\)/);
    expect((failure as CliError).message).toMatch(/mixed/);
    expect((failure as CliError).message).toMatch(/text next to a plural or select/);
    expect((failure as CliError).message).toMatch(/number, date or time format/);
    await expect(stat(join(cwd, 'src'))).rejects.toThrow();
  });
});

describe('runPull xliffDialect xcode', () => {
  const withXcode: Config = {
    apiUrl: 'https://x/api',
    files: [{ pattern: 'Localization/{locale}.xliff', format: 'xliff', namespace: 'ios', xliffDialect: 'xcode', xliffOriginal: 'Sources/App/Localizable.xcstrings' }],
    locales: {},
  };

  it('forwards dialect and original', async () => {
    const client = {
      get: vi.fn(async () => ({ files: [{ locale: 'it', namespace: 'ios', format: 'xliff', content: '<xliff/>\n' }], warnings: [] })),
    };
    await runPull({}, { cwd: await tmp(), config: withXcode, api: client as never, out: quiet });

    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', {
      format: 'xliff',
      dialect: 'xcode',
      original: 'Sources/App/Localizable.xcstrings',
      namespaces: 'ios',
    });
  });

  it('renders the Xcode refusal reasons', async () => {
    const body = {
      code: 'XLIFF_DIALECT_UNSUPPORTED',
      total: 2,
      cells: [
        { namespace: 'ios', key: 'a', locale: 'en', reason: 'exactMatch' },
        { namespace: 'ios', key: 'b', locale: 'it', reason: 'shapeMismatch' },
      ],
    };
    const client = {
      get: vi.fn(async () => {
        throw new CliError(6, 'x', body);
      }),
    };
    const failure: unknown = await runPull({}, { cwd: await tmp(), config: withXcode, api: client as never, out: quiet }).catch((e: unknown) => e);

    expect((failure as CliError).exitCode).toBe(6);
    expect((failure as CliError).message).toMatch(/Pull refused: 2 translation\(s\) cannot be written as XLIFF for xcode/);
    expect((failure as CliError).message).toMatch(/exact match .* offset/);
    expect((failure as CliError).message).toMatch(/not the same shape/);
  });
});

describe('runPull format android', () => {
  const withAndroid: Config = {
    apiUrl: 'https://x/api',
    files: [{ pattern: 'res/values-{locale}/strings.xml', format: 'android', namespace: 'strings' }],
    locales: {},
  };
  const xml = (locale: string) => ({ locale, namespace: 'strings', format: 'android', content: '<resources/>\n' });

  it('asks whoami once for the default locale and writes values/ and qualifiers', async () => {
    const cwd = await tmp();
    const client = {
      get: vi.fn(async (path: string) =>
        path === '/cli/v1/whoami'
          ? { project: { defaultLocale: 'en' } }
          : { files: [xml('en'), xml('pt-BR'), xml('sr-Latn')], warnings: [] },
      ),
    };
    await runPull({}, { cwd, config: withAndroid, api: client as never, out: quiet });

    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', { format: 'android', namespaces: 'strings' });
    expect(client.get.mock.calls.filter(([path]) => path === '/cli/v1/whoami')).toHaveLength(1);
    for (const dir of ['values', 'values-pt-rBR', 'values-b+sr+Latn']) {
      expect(await readFile(join(cwd, `res/${dir}/strings.xml`), 'utf8')).toBe('<resources/>\n');
    }
  });

  it('renders ANDROID_UNSUPPORTED like the dialect refusal, exit 6', async () => {
    const body = { code: 'ANDROID_UNSUPPORTED', total: 1, cells: [{ namespace: 'strings', key: 'k', locale: 'en', reason: 'arrayGap' }] };
    const client = {
      get: vi.fn(async (path: string) => {
        if (path === '/cli/v1/whoami') return { project: { defaultLocale: 'en' } };
        throw new CliError(6, 'x', body);
      }),
    };

    const failure = (await runPull({}, { cwd: await tmp(), config: withAndroid, api: client as never, out: quiet }).catch((e: unknown) => e)) as CliError;

    expect(failure.exitCode).toBe(6);
    expect(failure.message).toMatch(/Android strings\.xml/);
    expect(failure.message).toMatch(/not contiguous from \.0/);
  });
});

describe('runPull format yaml', () => {
  const rails = (locales: Record<string, string> = {}): Config => ({
    apiUrl: 'https://x/api',
    files: [{ pattern: 'config/locales/{locale}.yml', format: 'yaml', yamlDialect: 'rails', namespace: 'rails' }],
    locales,
  });
  const yml = (locale: string) => ({ locale, namespace: 'rails', format: 'yaml', content: 'a: b\n' });

  it('sends dialect=rails and fileLocales for an aliased locale', async () => {
    const cwd = await tmp();
    const client = { get: vi.fn(async () => ({ files: [yml('en-US')], warnings: [] })) };
    await runPull({}, { cwd, config: rails({ en_US: 'en-US' }), api: client as never, out: quiet });

    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', {
      format: 'yaml',
      dialect: 'rails',
      fileLocales: 'en-US:en_US',
      namespaces: 'rails',
    });
    expect(await readFile(join(cwd, 'config/locales/en_US.yml'), 'utf8')).toBe('a: b\n');
  });

  it('leaves the Rails pull request unchanged: format=yaml&dialect=rails, never jsonStyle', async () => {
    const client = { get: vi.fn(async () => ({ files: [], warnings: [] })) };
    const config: Config = rails();
    // A stray jsonStyle (the schema refuses it on Rails) must not reach the query either.
    config.files = [{ ...config.files[0]!, jsonStyle: 'flat' }];
    await runPull({}, { cwd: await tmp(), config, api: client as never, out: quiet });

    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', { format: 'yaml', dialect: 'rails', namespaces: 'rails' });
  });

  it('omits fileLocales when no locale is aliased', async () => {
    const client = { get: vi.fn(async () => ({ files: [], warnings: [] })) };
    await runPull({}, { cwd: await tmp(), config: rails(), api: client as never, out: quiet });

    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', { format: 'yaml', dialect: 'rails', namespaces: 'rails' });
  });

  it('renders YAML_UNSUPPORTED like the dialect refusal, exit 6', async () => {
    const body = { code: 'YAML_UNSUPPORTED', total: 1, cells: [{ namespace: 'rails', key: 'k', locale: 'en', reason: 'unsupportedIcu' }] };
    const client = { get: vi.fn(async () => { throw new CliError(6, 'x', body); }) };

    const failure = (await runPull({}, { cwd: await tmp(), config: rails(), api: client as never, out: quiet }).catch((e: unknown) => e)) as CliError;

    expect(failure.exitCode).toBe(6);
    expect(failure.message).toMatch(/Pull refused: 1 translation\(s\) cannot be written as Rails YAML/);
    expect(failure.message).toMatch(/a select, or other ICU/);
    expect(failure.message).not.toMatch(/select\)/);
  });

  it('explains a Rails arrayGap and exactMatch in terms that fit Rails', async () => {
    const body = {
      code: 'YAML_UNSUPPORTED',
      total: 2,
      cells: [
        { namespace: 'rails', key: 'days.1', locale: 'it', reason: 'arrayGap' },
        { namespace: 'rails', key: 'n', locale: 'ar', reason: 'exactMatch' },
      ],
    };
    const client = { get: vi.fn(async () => { throw new CliError(6, 'x', body); }) };

    const failure = (await runPull({}, { cwd: await tmp(), config: rails(), api: client as never, out: quiet }).catch((e: unknown) => e)) as CliError;

    expect(failure.message).toMatch(/a target list only partly translated \(Rails\)/);
    expect(failure.message).toMatch(/in Rails for a locale without a CLDR zero category/);
  });
});

describe('runPull format yaml refusal hints and fileLocales cap', () => {
  const rails = (locales: Record<string, string> = {}): Config => ({
    apiUrl: 'https://x/api',
    files: [{ pattern: 'config/locales/{locale}.yml', format: 'yaml', yamlDialect: 'rails', namespace: 'rails' }],
    locales,
  });
  const refuse = async (reasons: string[]): Promise<string> => {
    const body = {
      code: 'YAML_UNSUPPORTED',
      total: reasons.length,
      cells: reasons.map((reason, i) => ({ namespace: 'rails', key: `k${i}`, locale: 'en', reason })),
    };
    const client = { get: vi.fn(async () => { throw new CliError(6, 'x', body); }) };
    const failure = (await runPull({}, { cwd: await tmp(), config: rails(), api: client as never, out: quiet }).catch((e: unknown) => e)) as CliError;

    return failure.message;
  };

  it('hints per reason group, not the ICU hint for a list gap', async () => {
    const gap = await refuse(['arrayGap']);
    expect(gap).toMatch(/Translate every item of the list, or clear them all\./);
    expect(gap).not.toMatch(/Rewrite each key as plain text/);
  });

  it('hints invalidRaw and keyConflict', async () => {
    expect(await refuse(['invalidRaw'])).toMatch(/Fix the value so it is the same kind as the source \(true\/false, a number, a :symbol list\)\./);
    expect(await refuse(['keyConflict'])).toMatch(/Rename one of the keys: YAML cannot nest below a key that has a value\./);
  });

  it('keeps the ICU hint for ICU reasons, and prints each group once', async () => {
    const icu = await refuse(['unsupportedIcu']);
    expect(icu).toMatch(/Rewrite each key as plain text with placeholders or one plural, or move the key to a JSON rule\./);
    expect(icu).not.toMatch(/Translate every item/);
    const mixed = await refuse(['unsupportedIcu', 'arrayGap', 'arrayGap', 'keyConflict']);
    expect(mixed.match(/Translate every item/g)).toHaveLength(1);
    expect(mixed).toMatch(/Rewrite each key/);
    expect(mixed).toMatch(/Rename one of the keys/);
  });

  it('splits a pull whose aliases exceed the query budget into per-locale-group requests', async () => {
    const locales: Record<string, string> = {};
    for (let i = 0; i < 300; i++) locales[`en_${String(i).padStart(4, '0')}_LONGNAME`] = `en-${String(i).padStart(4, '0')}`;
    const cwd = await tmp();
    const client = {
      get: vi.fn(async (_path: string, query: Record<string, string>) => {
        const codes = query.locales === undefined ? ['en', 'en-0000', 'en-0299'] : query.locales.split(',');
        // The server answers with what was asked; a wrong-root file for another aliased locale must be dropped.
        return { files: codes.filter((c) => c === 'en' || c === 'en-0000' || c === 'en-0299').map((c) => ({ locale: c, namespace: 'rails', format: 'yaml', content: `${c}: {}\n` })), warnings: [] };
      }),
    };
    await runPull({}, { cwd, config: rails(locales), api: client as never, out: quiet });

    const queries = client.get.mock.calls.filter(([path]) => path === '/cli/v1/pull').map(([, q]) => q);
    expect(queries.length).toBeGreaterThan(2);
    for (const q of queries) expect((q.fileLocales ?? '').length).toBeLessThanOrEqual(1500);
    expect(queries.filter((q) => q.fileLocales === undefined && q.locales === undefined)).toHaveLength(1);
    expect(await readFile(join(cwd, 'config/locales/en.yml'), 'utf8')).toBe('en: {}\n');
    expect(await readFile(join(cwd, 'config/locales/en_0000_LONGNAME.yml'), 'utf8')).toBe('en-0000: {}\n');
    expect(await readFile(join(cwd, 'config/locales/en_0299_LONGNAME.yml'), 'utf8')).toBe('en-0299: {}\n');
  });

  it('sends only the aliases of locales the project has (whoami locales), the whole map for an older server', async () => {
    const config = rails({ en_US: 'en-US', pt_BR: 'pt-BR', de_DE: 'de-DE' });
    const modern = { get: vi.fn(async (path: string) => (path === '/cli/v1/whoami' ? { project: { defaultLocale: 'en' }, locales: ['en', 'en-US', 'de-DE'] } : { files: [], warnings: [] })) };
    await runPull({}, { cwd: await tmp(), config, api: modern as never, out: quiet });
    expect(modern.get).toHaveBeenCalledWith('/cli/v1/pull', expect.objectContaining({ fileLocales: 'en-US:en_US,de-DE:de_DE' }));

    const older = { get: vi.fn(async (path: string) => (path === '/cli/v1/whoami' ? { project: { defaultLocale: 'en' } } : { files: [], warnings: [] })) };
    await runPull({}, { cwd: await tmp(), config, api: older as never, out: quiet });
    expect(older.get).toHaveBeenCalledWith('/cli/v1/pull', expect.objectContaining({ fileLocales: 'en-US:en_US,pt-BR:pt_BR,de-DE:de_DE' }));
  });

  it('reports one merged response per rule for a split pull: accepted files only, warnings once', async () => {
    const locales: Record<string, string> = {};
    for (let i = 0; i < 300; i++) locales[`en_${String(i).padStart(4, '0')}_LONGNAME`] = `en-${String(i).padStart(4, '0')}`;
    const out: string[] = [];
    const client = {
      get: vi.fn(async (_path: string, query: Record<string, string>) => ({
        files: ['en', 'en-0000'].map((c) => ({ locale: c, namespace: 'rails', format: 'yaml', content: `${c}: {}\n` })).filter((f) => query.locales === undefined || query.locales.split(',').includes(f.locale)),
        warnings: ['same warning'],
      })),
    };
    await runPull({ json: true }, { cwd: await tmp(), config: rails(locales), api: client as never, out: (line) => out.push(line) });

    const { responses } = JSON.parse(out.join('')) as { responses: Array<{ files: Array<{ locale: string }>; warnings: string[] }> };
    expect(responses).toHaveLength(1);
    expect(responses[0]!.files.map((f) => f.locale).sort()).toEqual(['en', 'en-0000']);
    expect(responses[0]!.warnings).toEqual(['same warning']);
  });

  it('keeps one request when the pairs fit, and only the requested locale with --locale', async () => {
    const client = { get: vi.fn(async () => ({ files: [], warnings: [] })) };
    await runPull({ locale: 'en_US' }, { cwd: await tmp(), config: rails({ en_US: 'en-US', pt_BR: 'pt-BR' }), api: client as never, out: quiet });

    expect(client.get.mock.calls.filter(([path]) => path === '/cli/v1/pull')).toHaveLength(1);
    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', expect.objectContaining({ fileLocales: 'en-US:en_US', locales: 'en-US' }));
  });
});

describe('runPull format strings', () => {
  it('renders STRINGS_UNSUPPORTED like the dialect refusal, exit 6', async () => {
    const config: Config = {
      apiUrl: 'https://x/api',
      files: [{ pattern: 'App/{locale}.lproj/Localizable.stringsdict', format: 'stringsdict', namespace: 'localizable' }],
      locales: {},
    };
    const body = { code: 'STRINGS_UNSUPPORTED', total: 1, cells: [{ namespace: 'localizable', key: 'k', locale: 'en', reason: 'exactMatch' }] };
    const client = {
      get: vi.fn(async (path: string) => {
        if (path === '/cli/v1/whoami') return { project: { defaultLocale: 'en' } };
        throw new CliError(6, 'x', body);
      }),
    };

    const failure = (await runPull({}, { cwd: await tmp(), config, api: client as never, out: quiet }).catch((e: unknown) => e)) as CliError;

    expect(failure.exitCode).toBe(6);
    expect(failure.message).toMatch(/Pull refused: 1 translation\(s\) cannot be written as iOS \.strings\/\.stringsdict\. Nothing was written\./);
    expect(failure.message).toMatch(/exact match/);
    expect(failure.message).toContain('one plural (`=0` allowed; no `select`), or move the key to a JSON rule.');
    expect(failure.message).not.toContain('plural/select');
  });
});

describe('runPull format yaml, Symfony dialects', () => {
  const symfony: Config = {
    apiUrl: 'https://x/api',
    files: [{ pattern: 'translations/{namespace}.{locale}.yaml', format: 'yaml', yamlDialect: 'symfony', jsonStyle: 'flat' }],
    locales: { en_US: 'en-US' },
  };

  it('sends dialect and jsonStyle, no fileLocales or namespaces, and writes one file per namespace', async () => {
    const cwd = await tmp();
    const client = {
      get: vi.fn(async () => ({
        files: [
          { locale: 'en-US', namespace: 'messages', format: 'yaml', content: 'a: b\n' },
          { locale: 'en-US', namespace: 'validators', format: 'yaml', content: 'c: d\n' },
        ],
        warnings: [],
      })),
    };
    await runPull({}, { cwd, config: symfony, api: client as never, out: quiet });

    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', { format: 'yaml', dialect: 'symfony', jsonStyle: 'flat' });
    expect(await readFile(join(cwd, 'translations/messages.en_US.yaml'), 'utf8')).toBe('a: b\n');
    expect(await readFile(join(cwd, 'translations/validators.en_US.yaml'), 'utf8')).toBe('c: d\n');
  });

  it('names Symfony YAML in a refusal and hints at a literal pipe', async () => {
    const body = { code: 'YAML_UNSUPPORTED', total: 1, cells: [{ namespace: 'messages', key: 'k', locale: 'en', reason: 'literalPipe' }] };
    const client = { get: vi.fn(async () => { throw new CliError(6, 'x', body); }) };

    const failure = (await runPull({}, { cwd: await tmp(), config: symfony, api: client as never, out: quiet }).catch((e: unknown) => e)) as CliError;

    expect(failure.exitCode).toBe(6);
    expect(failure.message).toMatch(/Pull refused: 1 translation\(s\) cannot be written as Symfony YAML/);
    expect(failure.message).toMatch(/no literal "\|"/);
  });
});

describe('runPull, two wildcard Symfony rules', () => {
  const legacyRule = { pattern: 'translations/{namespace}.{locale}.yaml', format: 'yaml', yamlDialect: 'symfony', jsonStyle: 'flat' } as const;
  const icuRule = { pattern: 'translations/{namespace}+intl-icu.{locale}.yaml', format: 'yaml', yamlDialect: 'symfony-icu', jsonStyle: 'flat' } as const;
  const twoRules: Config = { apiUrl: 'https://x/api', files: [legacyRule, icuRule], locales: {} };

  /** The server: every namespace for every locale, or only `namespaces` when asked. */
  const server = (namespaces: string[]) => ({
    get: vi.fn(async (_path: string, query: Record<string, string>) => ({
      files: namespaces
        .filter((ns) => query.namespaces === undefined || query.namespaces.split(',').includes(ns))
        .flatMap((ns) => ['en', 'it'].map((locale) => ({ locale, namespace: ns, format: 'yaml', content: `${query.dialect}: ${ns}\n` }))),
      warnings: [],
    })),
  });

  const seed = async (cwd: string, files: string[]): Promise<void> => {
    await mkdir(join(cwd, 'translations'), { recursive: true });
    for (const file of files) await writeFile(join(cwd, 'translations', file), 'old: x\n');
  };

  const listing = async (cwd: string): Promise<string[]> => (await readdir(join(cwd, 'translations'))).sort();

  it('asks the ICU rule for everything, the legacy rule for its own domains, and writes each domain once', async () => {
    const cwd = await tmp();
    await seed(cwd, ['messages+intl-icu.en.yaml', 'validators.en.yaml']);
    const client = server(['messages', 'validators']);

    await runPull({}, { cwd, config: twoRules, api: client as never, out: quiet });

    expect(client.get).toHaveBeenCalledTimes(2);
    expect(client.get).toHaveBeenNthCalledWith(1, '/cli/v1/pull', { format: 'yaml', dialect: 'symfony-icu', jsonStyle: 'flat' });
    expect(client.get).toHaveBeenNthCalledWith(2, '/cli/v1/pull', { format: 'yaml', dialect: 'symfony', jsonStyle: 'flat', namespaces: 'validators' });
    expect(await listing(cwd)).toEqual(['messages+intl-icu.en.yaml', 'messages+intl-icu.it.yaml', 'validators.en.yaml', 'validators.it.yaml']);
    expect(await readFile(join(cwd, 'translations/messages+intl-icu.it.yaml'), 'utf8')).toBe('symfony-icu: messages\n');
    expect(await readFile(join(cwd, 'translations/validators.it.yaml'), 'utf8')).toBe('symfony: validators\n');
  });

  it('gives a domain with no file on disk to the first Symfony rule in files', async () => {
    const cwd = await tmp();
    await seed(cwd, ['messages+intl-icu.en.yaml']);
    const client = server(['messages', 'security']);

    await runPull({}, { cwd, config: twoRules, api: client as never, out: quiet });

    expect(client.get).toHaveBeenNthCalledWith(2, '/cli/v1/pull', { format: 'yaml', dialect: 'symfony', jsonStyle: 'flat', namespaces: 'security' });
    expect(await listing(cwd)).toEqual(['messages+intl-icu.en.yaml', 'messages+intl-icu.it.yaml', 'security.en.yaml', 'security.it.yaml']);

    // ICU rule first in files: the new domain is its, and the legacy rule has nothing to ask for.
    const icuFirst = await tmp();
    await seed(icuFirst, ['messages+intl-icu.en.yaml']);
    const other = server(['messages', 'security']);
    await runPull({}, { cwd: icuFirst, config: { ...twoRules, files: [icuRule, legacyRule] }, api: other as never, out: quiet });

    expect(other.get).toHaveBeenCalledTimes(1);
    expect(await listing(icuFirst)).toEqual(['messages+intl-icu.en.yaml', 'messages+intl-icu.it.yaml', 'security+intl-icu.en.yaml', 'security+intl-icu.it.yaml']);
  });

  it('refuses a domain on disk under both rules, naming both files, before any request', async () => {
    const cwd = await tmp();
    await seed(cwd, ['messages.en.yaml', 'messages+intl-icu.it.yaml']);
    const client = server(['messages']);

    const failure = (await runPull({}, { cwd, config: twoRules, api: client as never, out: quiet }).catch((e: unknown) => e)) as CliError;

    expect(failure).toBeInstanceOf(CliError);
    expect(failure.exitCode).toBe(1);
    expect(failure.message).toContain('translations/messages.en.yaml');
    expect(failure.message).toContain('translations/messages+intl-icu.it.yaml');
    expect(client.get).not.toHaveBeenCalled();
  });

  it('--namespace asks only the rule that owns it', async () => {
    const cwd = await tmp();
    await seed(cwd, ['messages+intl-icu.en.yaml', 'validators.en.yaml']);
    const client = server(['messages', 'validators']);

    await runPull({ namespace: 'validators' }, { cwd, config: twoRules, api: client as never, out: quiet });

    expect(client.get).toHaveBeenCalledTimes(1);
    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', { format: 'yaml', dialect: 'symfony', jsonStyle: 'flat', namespaces: 'validators' });
    expect(await listing(cwd)).toEqual(['messages+intl-icu.en.yaml', 'validators.en.yaml', 'validators.it.yaml']);
  });

  it('a single legacy wildcard rule asks without namespaces and writes every namespace', async () => {
    const cwd = await tmp();
    await seed(cwd, ['messages.en.yaml']);
    const client = server(['messages', 'validators']);

    await runPull({}, { cwd, config: { ...twoRules, files: [legacyRule] }, api: client as never, out: quiet });

    expect(client.get).toHaveBeenCalledTimes(1);
    expect(client.get).toHaveBeenCalledWith('/cli/v1/pull', { format: 'yaml', dialect: 'symfony', jsonStyle: 'flat' });
    expect(await listing(cwd)).toEqual(['messages.en.yaml', 'messages.it.yaml', 'validators.en.yaml', 'validators.it.yaml']);
  });

  it('keeps files order and moves the ICU rule only ahead of the other Symfony rules', async () => {
    const jsonRule = { pattern: 'locales/{locale}/{namespace}.json', format: 'json', jsonStyle: 'flat' } as const;
    const order = async (files: Config['files']): Promise<string[]> => {
      const cwd = await tmp();
      await seed(cwd, ['messages+intl-icu.en.yaml', 'validators.en.yaml']);
      const client = server(['messages', 'validators']);
      await runPull({}, { cwd, config: { ...twoRules, files }, api: client as never, out: quiet });

      return client.get.mock.calls.map((call) => call[1].dialect ?? call[1].format);
    };

    expect(await order([jsonRule, icuRule, legacyRule])).toEqual(['json', 'symfony-icu', 'symfony']);
    expect(await order([jsonRule, legacyRule, icuRule])).toEqual(['json', 'symfony-icu', 'symfony']);
  });

  it('prints a warning from the ICU rule only for the namespaces it owns', async () => {
    const cwd = await tmp();
    await seed(cwd, ['messages+intl-icu.en.yaml', 'validators.en.yaml']);
    const client = {
      get: vi.fn(async (_path: string, query: Record<string, string>) => ({
        files: [],
        warnings: query.dialect === 'symfony-icu' ? ['it/messages: icu note', 'it/validators: legacy note', 'general note'] : [],
      })),
    };
    const out: string[] = [];

    await runPull({}, { cwd, config: twoRules, api: client as never, out: (line: string) => out.push(line) });

    expect(out).toContain('warning: it/messages: icu note');
    expect(out).toContain('warning: general note');
    expect(out.join('\n')).not.toContain('legacy note');
  });

  it('finds the files of rules whose folder holds glob metacharacters', async () => {
    const cwd = await tmp();
    await mkdir(join(cwd, '(app)/translations'), { recursive: true });
    await writeFile(join(cwd, '(app)/translations/validators.en.yaml'), 'old: x\n');
    const icuApp = { ...icuRule, pattern: '(app)/translations/{namespace}+intl-icu.{locale}.yaml' };
    const legacyApp = { ...legacyRule, pattern: '(app)/translations/{namespace}.{locale}.yaml' };
    const client = server(['messages', 'validators']);

    await runPull({}, { cwd, config: { ...twoRules, files: [icuApp, legacyApp] }, api: client as never, out: quiet });

    // validators is on disk under the legacy rule, so the legacy rule owns it; messages goes to the first rule.
    expect(client.get).toHaveBeenNthCalledWith(2, '/cli/v1/pull', { format: 'yaml', dialect: 'symfony', jsonStyle: 'flat', namespaces: 'validators' });
    expect((await readdir(join(cwd, '(app)/translations'))).sort()).toEqual([
      'messages+intl-icu.en.yaml',
      'messages+intl-icu.it.yaml',
      'validators.en.yaml',
      'validators.it.yaml',
    ]);
  });

  it('without an ICU rule, two legacy rules ask for everything and write by ownership', async () => {
    const cwd = await tmp();
    await mkdir(join(cwd, 'app/translations'), { recursive: true });
    await writeFile(join(cwd, 'app/translations/validators.en.yaml'), 'old: x\n');
    const second = { ...legacyRule, pattern: 'app/translations/{namespace}.{locale}.yaml' };
    const client = server(['messages', 'validators']);

    await runPull({}, { cwd, config: { ...twoRules, files: [legacyRule, second] }, api: client as never, out: quiet });

    expect(client.get).toHaveBeenCalledTimes(2);
    for (const call of client.get.mock.calls) expect(call[1].namespaces).toBeUndefined();
    expect(await listing(cwd)).toEqual(['messages.en.yaml', 'messages.it.yaml']);
    expect((await readdir(join(cwd, 'app/translations'))).sort()).toEqual(['validators.en.yaml', 'validators.it.yaml']);
  });
});

describe('runPull file lock', () => {
  type LockFn = (held: () => Promise<boolean>) => Promise<unknown>;
  const BUSY_LINE = 'warning: locales/it/cart.json is being written by another translify process; not updated. Run `translify pull` again.';

  /** Hold the lock of `path` as another process would, for the length of `fn`. */
  const holding = async (path: string, fn: () => Promise<void>): Promise<void> => {
    const lock: string = await lockPathFor(path);
    await writeFile(lock, 'other\n');
    try {
      await fn();
    } finally {
      await rm(lock, { force: true });
    }
  };

  it('takes the lock of each written file, and only files that change are locked', async () => {
    const cwd = await tmp();
    await mkdir(join(cwd, 'locales/it'), { recursive: true });
    await writeFile(join(cwd, 'locales/it/cart.json'), '{\n  "a": "A"\n}\n');
    const locked: string[] = [];
    const withLock = ((path: string, fn: never, options?: never) => (locked.push(path), withFileLock(path, fn, options))) as typeof withFileLock;

    expect(await runPull({}, { cwd, config, api: api() as never, out: quiet, withLock })).toBe(EXIT.ok);
    expect(locked).toEqual([join(cwd, 'lib/l10n/app_en_US.arb')]);
  });

  it('status takes no lock', async () => {
    const withLock = vi.fn();

    expect(await runPull({ check: true }, { cwd: await tmp(), config, api: api() as never, out: quiet, withLock: withLock as never })).toBe(EXIT.failed);
    expect(withLock).not.toHaveBeenCalled();
  });

  it('a file whose lock is held past the wait is skipped and named; the others are written; exit 1', async () => {
    const cwd = await tmp();
    const busyPath = join(cwd, 'locales/it/cart.json');
    await holding(busyPath, async () => {
      const lines: string[] = [];
      const code = await runPull({}, { cwd, config, api: api() as never, out: (l) => lines.push(l), lock: { waitMs: 50, staleMs: 60_000 } });

      expect(code).toBe(EXIT.failed);
      await expect(stat(busyPath)).rejects.toThrow();
      expect(await readFile(join(cwd, 'lib/l10n/app_en_US.arb'), 'utf8')).toContain('@@locale');
      const text = lines.join('\n');
      expect(text).toContain(BUSY_LINE);
      expect(text).toContain('Updated:\n  lib/l10n/app_en_US.arb (new)');
      expect(text).not.toMatch(/^\s+locales\/it\/cart\.json/m);
    });
  });

  it('--json lists busy files apart from changed and created, and busy is [] when none', async () => {
    const cwd = await tmp();
    await holding(join(cwd, 'locales/it/cart.json'), async () => {
      const lines: string[] = [];
      expect(await runPull({ json: true }, { cwd, config, api: api() as never, out: (l) => lines.push(l), lock: { waitMs: 50, staleMs: 60_000 } })).toBe(EXIT.failed);
      const summary = JSON.parse(lines.at(-1)!).summary;

      expect(summary.busy).toEqual(['locales/it/cart.json']);
      expect(summary.created).toEqual(['lib/l10n/app_en_US.arb']);
      // `changed` is every file that drifted, new ones included, as before.
      expect(summary.changed).toEqual(['lib/l10n/app_en_US.arb']);
    });

    const lines: string[] = [];
    expect(await runPull({ json: true }, { cwd: await tmp(), config, api: api() as never, out: (l) => lines.push(l) })).toBe(EXIT.ok);
    expect(JSON.parse(lines.at(-1)!).summary.busy).toEqual([]);
  });

  it('a lock lost before the write counts as busy', async () => {
    const cwd = await tmp();
    const withLock = (async (_path: string, fn: LockFn) => fn(async () => false)) as never;
    const lines: string[] = [];

    expect(await runPull({}, { cwd, config, api: api() as never, out: (l) => lines.push(l), withLock })).toBe(EXIT.failed);
    await expect(stat(join(cwd, 'locales/it/cart.json'))).rejects.toThrow();
    await expect(stat(join(cwd, 'lib/l10n/app_en_US.arb'))).rejects.toThrow();
    expect(lines).toContain(BUSY_LINE);
    expect(lines.join('\n')).toContain('warning: lib/l10n/app_en_US.arb is being written by another translify process');
  });

  it('a lock that cannot be set up keeps the unlocked write', async () => {
    const cwd = await tmp();
    const withLock = (async () => {
      throw Object.assign(new Error('read-only'), { code: 'EROFS' });
    }) as never;

    expect(await runPull({}, { cwd, config, api: api() as never, out: quiet, withLock })).toBe(EXIT.ok);
    expect(await readFile(join(cwd, 'locales/it/cart.json'), 'utf8')).toBe('{\n  "a": "A"\n}\n');
    expect(await readFile(join(cwd, 'lib/l10n/app_en_US.arb'), 'utf8')).toContain('@@locale');
  });

  it('a write that fails under the lock fails the pull, and is not tried again unlocked', async () => {
    const cwd = await tmp();
    const target = join(cwd, 'locales/it/cart.json');
    // A folder where the file goes: the write fails inside the lock. The folder is gone right after, so an unlocked
    // second try would succeed and the pull would resolve: only a rethrow keeps the failure.
    await mkdir(target, { recursive: true });
    const withLock = ((path: string, fn: LockFn, options?: never) =>
      withFileLock(
        path,
        async (held) => {
          try {
            return await fn(held);
          } catch (error) {
            await rm(target, { recursive: true, force: true });
            throw error;
          }
        },
        options,
      )) as typeof withFileLock;

    await expect(runPull({}, { cwd, config, api: api() as never, out: quiet, withLock })).rejects.toThrow();
    await expect(stat(target)).rejects.toThrow();
  });

  it('a lock that cannot be checked before the write counts as busy', async () => {
    const cwd = await tmp();
    const withLock = (async (_path: string, fn: LockFn) =>
      fn(async () => {
        throw Object.assign(new Error('i/o error'), { code: 'EIO' });
      })) as never;
    const lines: string[] = [];

    expect(await runPull({}, { cwd, config, api: api() as never, out: (l) => lines.push(l), withLock })).toBe(EXIT.failed);
    await expect(stat(join(cwd, 'locales/it/cart.json'))).rejects.toThrow();
    expect(lines).toContain(BUSY_LINE);
  });

  it('when every change was busy it says nothing was updated, not that nothing needed it', async () => {
    const withLock = (async (_path: string, fn: LockFn) => fn(async () => false)) as never;
    const lines: string[] = [];

    await runPull({}, { cwd: await tmp(), config, api: api() as never, out: (l) => lines.push(l), withLock });
    expect(lines.at(-1)).toBe('Nothing updated.');
  });
});

describe('runPull re-ask', () => {
  const SERVER = '{\n  "a": "A"\n}\n';
  const AGENT = '{\n  "a": "A",\n  "b": "B"\n}\n';
  const CHANGING = 'warning: locales/it/cart.json kept changing while pull was writing it; not updated. Run `translify pull` again.';
  const isReask = (q: Record<string, string>): boolean => q.format === 'json' && q.locales !== undefined && q.namespaces !== undefined;

  /** `api()` that answers a re-ask (a json query naming both locales and namespaces) with `reask`. */
  const reaskingApi = (reask: string | (() => never) | 'none') => {
    const base = api();

    return {
      get: vi.fn(async (path: string, q: Record<string, string>) => {
        if (!isReask(q)) return base.get(path, q);
        if (typeof reask === 'function') reask();

        return { files: reask === 'none' ? [] : [{ locale: 'it', namespace: 'cart', format: 'json', content: reask }], warnings: [] };
      }),
    };
  };
  const reasks = (client: { get: ReturnType<typeof vi.fn> }): Array<Record<string, string>> =>
    client.get.mock.calls.map((call) => call[1] as Record<string, string>).filter(isReask);

  /** A lock that lets `edit(path, call)` change the file right before pull takes it (call counted per file), as a set landing in the gap would. */
  const editingLock = (edit: (path: string, call: number) => Promise<void> | void) => {
    const calls = new Map<string, number>();

    return (async (path: string, fn: never, options?: never) => {
      const call = (calls.get(path) ?? 0) + 1;
      calls.set(path, call);
      await edit(path, call);

      return withFileLock(path, fn, options);
    }) as typeof withFileLock;
  };
  const onceOn = (target: string, text: string) => editingLock(async (path, call) => {
    if (path === target && call === 1) {
      await mkdir(join(target, '..'), { recursive: true });
      await writeFile(target, text);
    }
  });

  it('a JSON file a set patched during the pull is asked for again, and the answer is written', async () => {
    const cwd = await tmp();
    const cart = join(cwd, 'locales/it/cart.json');
    await mkdir(join(cwd, 'locales/it'), { recursive: true });
    await writeFile(cart, '{}\n');
    const client = reaskingApi(AGENT);

    expect(await runPull({}, { cwd, config, api: client as never, out: quiet, withLock: onceOn(cart, '{\n  "b": "B"\n}\n') })).toBe(EXIT.ok);
    expect(await readFile(cart, 'utf8')).toBe(AGENT);
    expect(client.get).toHaveBeenCalledTimes(3);
    expect(reasks(client)).toEqual([{ format: 'json', jsonStyle: 'flat', locales: 'it', namespaces: 'cart' }]);
  });

  it('a JSON file a set created during the pull is asked for again', async () => {
    const cwd = await tmp();
    const cart = join(cwd, 'locales/it/cart.json');
    const client = reaskingApi(AGENT);
    const lines: string[] = [];

    expect(await runPull({}, { cwd, config, api: client as never, out: (l) => lines.push(l), withLock: onceOn(cart, '{\n  "b": "B"\n}\n') })).toBe(EXIT.ok);
    expect(await readFile(cart, 'utf8')).toBe(AGENT);
    expect(reasks(client)).toHaveLength(1);
    expect(lines.join('\n')).toContain('  locales/it/cart.json (new)');
  });

  it('a hand edit during the pull is overwritten by the re-asked server text', async () => {
    const cwd = await tmp();
    const cart = join(cwd, 'locales/it/cart.json');
    const client = reaskingApi(SERVER);

    expect(await runPull({}, { cwd, config, api: client as never, out: quiet, withLock: onceOn(cart, 'hand\n') })).toBe(EXIT.ok);
    expect(await readFile(cart, 'utf8')).toBe(SERVER);
    expect(reasks(client)).toHaveLength(1);
  });

  it('a JSON file unchanged since it was read is written without asking again', async () => {
    const client = reaskingApi(AGENT);

    expect(await runPull({}, { cwd: await tmp(), config, api: client as never, out: quiet, withLock: editingLock(() => undefined) })).toBe(EXIT.ok);
    expect(client.get).toHaveBeenCalledTimes(2);
  });

  it('a re-asked file that already matches the disk is left as is and not reported', async () => {
    const cwd = await tmp();
    const cart = join(cwd, 'locales/it/cart.json');
    const lines: string[] = [];

    expect(await runPull({ json: true }, { cwd, config, api: reaskingApi(AGENT) as never, out: (l) => lines.push(l), withLock: onceOn(cart, AGENT) })).toBe(EXIT.ok);
    expect(await readFile(cart, 'utf8')).toBe(AGENT);
    const summary = JSON.parse(lines.at(-1)!).summary;
    expect(summary.changed).toEqual(['lib/l10n/app_en_US.arb']);
    expect(summary.created).toEqual(['lib/l10n/app_en_US.arb']);
    expect(summary.busy).toEqual([]);
  });

  it('a file that keeps changing is left alone after two re-asks: named, in summary.busy, exit 1; the other file is written', async () => {
    const cwd = await tmp();
    const cart = join(cwd, 'locales/it/cart.json');
    const keepChanging = () => editingLock(async (path, call) => {
      if (path !== cart) return;
      await mkdir(join(cart, '..'), { recursive: true });
      await writeFile(cart, `${call}\n`);
    });
    const client = reaskingApi(AGENT);
    const lines: string[] = [];

    expect(await runPull({}, { cwd, config, api: client as never, out: (l) => lines.push(l), withLock: keepChanging() })).toBe(EXIT.failed);
    expect(reasks(client)).toHaveLength(2);
    expect(lines).toContain(CHANGING);
    expect(await readFile(cart, 'utf8')).toBe('3\n');
    expect(await readFile(join(cwd, 'lib/l10n/app_en_US.arb'), 'utf8')).toContain('@@locale');

    const json: string[] = [];
    expect(await runPull({ json: true }, { cwd: await tmp(), config, api: reaskingApi(AGENT) as never, out: (l) => json.push(l), withLock: editingLock(async (path, call) => {
      if (!path.endsWith('cart.json')) return;
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, `${call}\n`);
    }) })).toBe(EXIT.failed);
    expect(JSON.parse(json.at(-1)!).summary.busy).toEqual(['locales/it/cart.json']);
  });

  it('a re-ask that fails leaves the file alone; the other file is written; exit 1', async () => {
    const cwd = await tmp();
    const cart = join(cwd, 'locales/it/cart.json');
    const client = reaskingApi(() => {
      throw new CliError(EXIT.network, 'down');
    });
    const lines: string[] = [];

    expect(await runPull({}, { cwd, config, api: client as never, out: (l) => lines.push(l), withLock: onceOn(cart, 'edit\n') })).toBe(EXIT.failed);
    expect(lines).toContain('warning: locales/it/cart.json changed while pull was writing it and could not be asked for again (down); not updated. Run `translify pull` again.');
    expect(await readFile(cart, 'utf8')).toBe('edit\n');
    expect(await readFile(join(cwd, 'lib/l10n/app_en_US.arb'), 'utf8')).toContain('@@locale');
  });

  it('a re-ask whose answer lacks the file leaves it alone', async () => {
    const cwd = await tmp();
    const cart = join(cwd, 'locales/it/cart.json');
    const lines: string[] = [];

    expect(await runPull({}, { cwd, config, api: reaskingApi('none') as never, out: (l) => lines.push(l), withLock: onceOn(cart, 'edit\n') })).toBe(EXIT.failed);
    expect(lines).toContain(
      'warning: locales/it/cart.json changed while pull was writing it and could not be asked for again (Translify no longer serves it); not updated. Run `translify pull` again.',
    );
    expect(await readFile(cart, 'utf8')).toBe('edit\n');
  });

  it('the re-ask carries --from and --only-approved', async () => {
    const env = reaskingApi(SERVER);
    let cwd = await tmp();
    await runPull({ from: 'env:production' }, { cwd, config, api: env as never, out: quiet, withLock: onceOn(join(cwd, 'locales/it/cart.json'), 'edit\n') });
    expect(reasks(env)).toEqual([{ format: 'json', jsonStyle: 'flat', from: 'env:production', locales: 'it', namespaces: 'cart' }]);

    const approved = reaskingApi(SERVER);
    cwd = await tmp();
    await runPull({ onlyApproved: true }, { cwd, config, api: approved as never, out: quiet, withLock: onceOn(join(cwd, 'locales/it/cart.json'), 'edit\n') });
    expect(reasks(approved)).toEqual([{ format: 'json', jsonStyle: 'flat', approvedOnly: 'true', locales: 'it', namespaces: 'cart' }]);
  });

  it('a non-JSON file changed during the pull is written without asking again', async () => {
    const cwd = await tmp();
    const arb = join(cwd, 'lib/l10n/app_en_US.arb');
    const client = reaskingApi(AGENT);

    expect(await runPull({}, { cwd, config, api: client as never, out: quiet, withLock: onceOn(arb, 'hand\n') })).toBe(EXIT.ok);
    expect(await readFile(arb, 'utf8')).toContain('@@locale');
    expect(client.get).toHaveBeenCalledTimes(2);
  });

  it('a set that patches the file after the server answered but before pull reads it is asked for again', async () => {
    const cwd = await tmp();
    const cart = join(cwd, 'locales/it/cart.json');
    await mkdir(join(cwd, 'locales/it'), { recursive: true });
    await writeFile(cart, '{}\n');
    const one: Config = { ...config, files: [config.files[0]!] };
    const client = {
      get: vi.fn(async (_p: string, q: Record<string, string>) => {
        if (isReask(q)) return { files: [{ locale: 'it', namespace: 'cart', format: 'json', content: AGENT }], warnings: [] };
        // The snapshot was taken before the set; the set's local patch lands while the answer travels.
        await writeFile(cart, '{\n  "b": "B"\n}\n');

        return { files: [{ locale: 'it', namespace: 'cart', format: 'json', content: SERVER }], warnings: [] };
      }),
    };

    expect(await runPull({}, { cwd, config: one, api: client as never, out: quiet })).toBe(EXIT.ok);
    expect(await readFile(cart, 'utf8')).toBe(AGENT);
    expect(reasks(client)).toHaveLength(1);
  });

  it('a re-asked answer equal to a CRLF or BOM file on disk counts as current', async () => {
    const cwd = await tmp();
    const cart = join(cwd, 'locales/it/cart.json');
    const crlf = `\uFEFF${AGENT.replace(/\n/g, '\r\n')}`;
    const lines: string[] = [];

    expect(await runPull({ json: true }, { cwd, config, api: reaskingApi(AGENT) as never, out: (l) => lines.push(l), withLock: onceOn(cart, crlf) })).toBe(EXIT.ok);
    expect(await readFile(cart, 'utf8')).toBe(crlf);
    expect(JSON.parse(lines.at(-1)!).summary.changed).toEqual(['lib/l10n/app_en_US.arb']);
  });

  it('a file deleted during the pull is asked for again and written', async () => {
    const cwd = await tmp();
    const cart = join(cwd, 'locales/it/cart.json');
    await mkdir(join(cwd, 'locales/it'), { recursive: true });
    await writeFile(cart, '{}\n');
    const client = reaskingApi(AGENT);
    const withLock = editingLock(async (path, call) => {
      if (path === cart && call === 1) await rm(cart, { force: true });
    });

    expect(await runPull({}, { cwd, config, api: client as never, out: quiet, withLock })).toBe(EXIT.ok);
    expect(reasks(client)).toHaveLength(1);
    expect(await readFile(cart, 'utf8')).toBe(AGENT);
  });

  it('the re-ask answer is picked by locale and namespace', async () => {
    const cwd = await tmp();
    const cart = join(cwd, 'locales/it/cart.json');
    const base = api();
    const client = {
      get: vi.fn(async (path: string, q: Record<string, string>) =>
        isReask(q)
          ? {
              files: [
                { locale: 'de', namespace: 'cart', format: 'json', content: 'wrong locale\n' },
                { locale: 'it', namespace: 'home', format: 'json', content: 'wrong namespace\n' },
                { locale: 'it', namespace: 'cart', format: 'json', content: AGENT },
              ],
              warnings: [],
            }
          : base.get(path, q),
      ),
    };

    expect(await runPull({}, { cwd, config, api: client as never, out: quiet, withLock: onceOn(cart, 'edit\n') })).toBe(EXIT.ok);
    expect(await readFile(cart, 'utf8')).toBe(AGENT);
  });

  it('--json responses carry the re-asked text that was written', async () => {
    const cwd = await tmp();
    const cart = join(cwd, 'locales/it/cart.json');
    const lines: string[] = [];

    await runPull({ json: true }, { cwd, config, api: reaskingApi(AGENT) as never, out: (l) => lines.push(l), withLock: onceOn(cart, 'edit\n') });
    const files = JSON.parse(lines.at(-1)!).responses.flatMap((res: { files: Array<{ namespace: string; content: string }> }) => res.files);
    expect(files.find((file: { namespace: string }) => file.namespace === 'cart').content).toBe(AGENT);
  });

  it('a busy file and a kept-changing file are named apart, both in summary.busy', async () => {
    const cwd = await tmp();
    const two: Config = { ...config, files: [config.files[0]!] };
    const client = {
      get: vi.fn(async (_p: string, q: Record<string, string>) =>
        isReask(q)
          ? { files: [{ locale: 'it', namespace: 'cart', format: 'json', content: AGENT }], warnings: [] }
          : {
              files: [
                { locale: 'it', namespace: 'cart', format: 'json', content: SERVER },
                { locale: 'it', namespace: 'home', format: 'json', content: SERVER },
              ],
              warnings: [],
            },
      ),
    };
    const home = join(cwd, 'locales/it/home.json');
    const homeLock = await lockPathFor(home);
    const held: string[] = [homeLock];
    await writeFile(homeLock, 'other\n');
    try {
      const withLock = editingLock(async (path, call) => {
        if (!path.endsWith('cart.json')) return;
        await mkdir(join(path, '..'), { recursive: true });
        await writeFile(path, `${call}\n`);
      });
      const lines: string[] = [];
      expect(await runPull({}, { cwd, config: two, api: client as never, out: (l) => lines.push(l), withLock, lock: { waitMs: 50, staleMs: 60_000 } })).toBe(EXIT.failed);
      const warnings = lines.filter((l) => l.startsWith('warning:'));
      expect(warnings).toEqual([
        CHANGING,
        'warning: locales/it/home.json is being written by another translify process; not updated. Run `translify pull` again.',
      ]);

      const json: string[] = [];
      await runPull({ json: true }, { cwd: await tmp(), config: two, api: client as never, out: (l) => json.push(l), withLock: editingLock(async (path, call) => {
        if (path.endsWith('home.json')) {
          const lock = await lockPathFor(path);
          held.push(lock);
          await writeFile(lock, 'other\n');
          return;
        }
        await mkdir(join(path, '..'), { recursive: true });
        await writeFile(path, `${call}\n`);
      }), lock: { waitMs: 50, staleMs: 60_000 } });
      expect(JSON.parse(json.at(-1)!).summary.busy).toEqual(['locales/it/cart.json', 'locales/it/home.json']);
    } finally {
      for (const lock of held) await rm(lock, { force: true });
    }
  });
});
