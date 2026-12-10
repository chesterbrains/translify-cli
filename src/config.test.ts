import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { CONFIG_READ_RETRIES, CONFIG_READ_RETRY_MS, loadConfig } from './config.js';

const withConfig = async (content: unknown): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'tfy-'));
  await writeFile(join(root, 'translify.json'), typeof content === 'string' ? content : JSON.stringify(content));
  return root;
};

const base = { apiUrl: 'https://x/api', files: [{ pattern: 'l/{locale}/{namespace}.json', format: 'json' }] };

describe('loadConfig', () => {
  it('loads a valid config with defaults', async () => {
    const root = await withConfig(base);
    expect(await loadConfig(root)).toEqual({
      apiUrl: 'https://x/api',
      files: [{ pattern: 'l/{locale}/{namespace}.json', format: 'json', jsonStyle: 'nested' }],
      locales: {},
    });
  });

  it('names the offending field', async () => {
    const root = await withConfig({ apiUrl: 'https://x/api', files: [{ pattern: 'l/{namespace}.json', format: 'json' }] });
    await expect(loadConfig(root)).rejects.toThrow(/files\.0\.pattern.*\{locale\}/);
  });

  it('requires a namespace when the pattern has none, and always for ARB', async () => {
    const root = await withConfig({ apiUrl: 'https://x/api', files: [{ pattern: 'l/{locale}.arb', format: 'arb' }] });
    await expect(loadConfig(root)).rejects.toThrow(/namespace/);
    const arb = await withConfig({
      apiUrl: 'https://x/api',
      files: [{ pattern: 'l/{namespace}/{locale}.arb', format: 'arb' }],
    });
    await expect(loadConfig(arb)).rejects.toThrow(/files\.0\.namespace/);
  });

  it('accepts format android with a namespace and requires one', async () => {
    const ok = await withConfig({
      apiUrl: 'https://x/api',
      files: [{ pattern: 'res/values-{locale}/strings.xml', format: 'android', namespace: 'strings' }],
    });
    expect((await loadConfig(ok)).files[0]?.format).toBe('android');
    const bad = await withConfig({
      apiUrl: 'https://x/api',
      files: [{ pattern: 'res/{namespace}/values-{locale}/strings.xml', format: 'android' }],
    });
    await expect(loadConfig(bad)).rejects.toThrow(/files\.0\.namespace Android files need a fixed namespace/);
  });

  describe('loadConfig format strings/stringsdict', () => {
    it.each(['strings', 'stringsdict'])('accepts %s with a namespace', async (format) => {
      const ok = await withConfig({
        apiUrl: 'https://x/api',
        files: [{ pattern: `App/{locale}.lproj/Localizable.${format}`, format, namespace: 'localizable' }],
      });
      expect((await loadConfig(ok)).files[0]?.format).toBe(format);
    });

    it.each(['strings', 'stringsdict'])('refuses %s without a namespace', async (format) => {
      const bad = await withConfig({
        apiUrl: 'https://x/api',
        files: [{ pattern: `App/{locale}.lproj/Localizable.${format}`, format }],
      });
      await expect(loadConfig(bad)).rejects.toThrow(/files\.0\.namespace \.strings files need a fixed namespace/);
    });

    it.each(['strings', 'stringsdict'])('refuses {namespace} in a %s pattern', async (format) => {
      const bad = await withConfig({
        apiUrl: 'https://x/api',
        files: [{ pattern: `App/{locale}.lproj/{namespace}.${format}`, format, namespace: 'localizable' }],
      });
      await expect(loadConfig(bad)).rejects.toThrow(new RegExp(`files\\.0\\.pattern \\{namespace\\} does not apply to format "${format}"`));
    });

    it.each(['strings', 'stringsdict'])('refuses xliffDialect on %s', async (format) => {
      const bad = await withConfig({
        apiUrl: 'https://x/api',
        files: [{ pattern: `App/{locale}.lproj/Localizable.${format}`, format, namespace: 'localizable', xliffDialect: 'xcode' }],
      });
      await expect(loadConfig(bad)).rejects.toThrow(/files\.0\.xliffDialect only applies to format "xliff"/);
    });
  });

  it('rejects a malformed namespace', async () => {
    const root = await withConfig({
      apiUrl: 'https://x/api',
      files: [{ pattern: 'l/{locale}.xlf', format: 'xliff', namespace: 'Web App' }],
    });
    await expect(loadConfig(root)).rejects.toThrow(/files\.0\.namespace/);
  });

  it('rejects a locale map whose target is not a valid locale code', async () => {
    const root = await withConfig({ ...base, locales: { en_US: 'en_US' } });
    await expect(loadConfig(root)).rejects.toThrow(/locales\.en_US/);
  });

  it('keeps a valid locale map', async () => {
    const root = await withConfig({ ...base, locales: { en_US: 'en-US' } });
    expect((await loadConfig(root)).locales).toEqual({ en_US: 'en-US' });
  });

  it('refuses a key in the config', async () => {
    const root = await withConfig({ apiUrl: 'https://x/api', apiKey: 'sk_x', files: [] });
    await expect(loadConfig(root)).rejects.toThrow(/TRANSLIFY_SECRET_KEY/);
  });

  it('explains a missing file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tfy-'));
    await expect(loadConfig(root)).rejects.toThrow(/translify init/);
  });

  it('rejects a locale map with duplicate targets', async () => {
    const root = await withConfig({ ...base, locales: { en_US: 'en-US', en: 'en-US' } });
    await expect(loadConfig(root)).rejects.toThrow(/locales\.en.*en-US/);
  });

  it('rejects a map target that is another disk locale (chains)', async () => {
    const root = await withConfig({ ...base, locales: { en: 'en-GB', 'en-GB': 'fr' } });
    await expect(loadConfig(root)).rejects.toThrow(/locales\.en/);
  });

  it('rejects repeated placeholders', async () => {
    const root = await withConfig({
      apiUrl: 'https://x/api',
      files: [{ pattern: '{locale}/{locale}.json', format: 'json', namespace: 'a' }],
    });
    await expect(loadConfig(root)).rejects.toThrow(/files\.0\.pattern.*once/);
    const ns = await withConfig({
      apiUrl: 'https://x/api',
      files: [{ pattern: '{locale}/{namespace}/{namespace}.json', format: 'json' }],
    });
    await expect(loadConfig(ns)).rejects.toThrow(/files\.0\.pattern.*once/);
  });

  it('rejects unknown fields in a file rule', async () => {
    const root = await withConfig({
      apiUrl: 'https://x/api',
      files: [{ pattern: 'l/{locale}/{namespace}.json', format: 'json', jsonstyle: 'flat' }],
    });
    await expect(loadConfig(root)).rejects.toThrow(/files\.0/);
  });
});

describe('loadConfig xliffDialect', () => {
  it('accepts xliffDialect on xliff rules only', async () => {
    const ok = await withConfig({
      apiUrl: 'https://x/api',
      files: [{ pattern: 'l/{locale}.xlf', format: 'xliff', namespace: 'web', xliffDialect: 'angular' }],
    });
    expect((await loadConfig(ok)).files[0]).toMatchObject({ xliffDialect: 'angular' });

    const bad = await withConfig({
      apiUrl: 'https://x/api',
      files: [{ pattern: 'l/{locale}/{namespace}.json', format: 'json', xliffDialect: 'angular' }],
    });
    await expect(loadConfig(bad)).rejects.toThrow(/files\.0\.xliffDialect only applies to format "xliff"/);
  });
});

describe('loadConfig xliffDialect xcode', () => {
  it('requires xliffOriginal with xcode and refuses it elsewhere', async () => {
    const ok = await withConfig({
      apiUrl: 'https://x/api',
      files: [{ pattern: 'L/{locale}.xliff', format: 'xliff', namespace: 'ios', xliffDialect: 'xcode', xliffOriginal: 'Sources/App/Localizable.xcstrings' }],
    });
    expect((await loadConfig(ok)).files[0]).toMatchObject({ xliffDialect: 'xcode', xliffOriginal: 'Sources/App/Localizable.xcstrings' });

    const missing = await withConfig({ apiUrl: 'https://x/api', files: [{ pattern: 'L/{locale}.xliff', format: 'xliff', namespace: 'ios', xliffDialect: 'xcode' }] });
    await expect(loadConfig(missing)).rejects.toThrow(/files\.0\.xliffOriginal required with xliffDialect "xcode"/);

    const stray = await withConfig({
      apiUrl: 'https://x/api',
      files: [{ pattern: 'L/{locale}.xlf', format: 'xliff', namespace: 'web', xliffDialect: 'angular', xliffOriginal: 'x' }],
    });
    await expect(loadConfig(stray)).rejects.toThrow(/files\.0\.xliffOriginal only applies to xliffDialect "xcode"/);
  });
});

describe('loadConfig format yaml', () => {
  const yaml = (extra: Record<string, unknown> = {}, pattern = 'config/locales/{locale}.yml') =>
    withConfig({ apiUrl: 'https://x/api', files: [{ pattern, format: 'yaml', namespace: 'rails', ...extra }] });

  it('accepts yaml with yamlDialect rails', async () => {
    expect((await loadConfig(await yaml({ yamlDialect: 'rails' }))).files[0]).toMatchObject({ format: 'yaml', yamlDialect: 'rails' });
  });

  it('requires yamlDialect with yaml and refuses it elsewhere', async () => {
    await expect(loadConfig(await yaml())).rejects.toThrow(/files\.0\.yamlDialect required with format "yaml"/);
    const stray = await withConfig({ apiUrl: 'https://x/api', files: [{ pattern: 'l/{locale}/{namespace}.json', format: 'json', yamlDialect: 'rails' }] });
    await expect(loadConfig(stray)).rejects.toThrow(/files\.0\.yamlDialect only applies to format "yaml"/);
  });

  it('refuses {namespace} in a yaml pattern', async () => {
    const wildcard = await yaml({ yamlDialect: 'rails', namespace: undefined }, 'config/locales/{namespace}.{locale}.yml');
    await expect(loadConfig(wildcard)).rejects.toThrow(/files\.0\.namespace Rails YAML files need a fixed namespace/);
    const both = await yaml({ yamlDialect: 'rails' }, 'config/locales/{namespace}.{locale}.yml');
    await expect(loadConfig(both)).rejects.toThrow(/files\.0\.pattern \{namespace\} does not apply to yamlDialect "rails"/);
  });

  it('refuses jsonStyle and xliffDialect on yaml, and a rule without {namespace} or namespace', async () => {
    await expect(loadConfig(await yaml({ yamlDialect: 'rails', jsonStyle: 'flat' }))).rejects.toThrow(/files\.0\.jsonStyle/);
    await expect(loadConfig(await yaml({ yamlDialect: 'rails', xliffDialect: 'angular' }))).rejects.toThrow(/files\.0\.xliffDialect/);
    await expect(loadConfig(await yaml({ yamlDialect: 'rails', namespace: undefined }))).rejects.toThrow(/files\.0\.namespace/);
  });

  it('accepts the Symfony dialects with {namespace} and defaults jsonStyle to flat', async () => {
    const plain = await yaml({ yamlDialect: 'symfony', namespace: undefined }, 'translations/{namespace}.{locale}.yaml');
    expect((await loadConfig(plain)).files[0]).toMatchObject({ yamlDialect: 'symfony', jsonStyle: 'flat' });
    const icu = await yaml({ yamlDialect: 'symfony-icu', namespace: undefined, jsonStyle: 'nested' }, 'translations/{namespace}+intl-icu.{locale}.yaml');
    expect((await loadConfig(icu)).files[0]).toMatchObject({ yamlDialect: 'symfony-icu', jsonStyle: 'nested' });
  });

  it('refuses a Symfony rule with neither {namespace} nor namespace, and jsonStyle on rails', async () => {
    await expect(loadConfig(await yaml({ yamlDialect: 'symfony', namespace: undefined }, 'translations/messages.{locale}.yaml'))).rejects.toThrow(
      /files\.0\.namespace needed when the pattern has no \{namespace\}/,
    );
    await expect(loadConfig(await yaml({ yamlDialect: 'rails', jsonStyle: 'flat' }))).rejects.toThrow(
      /files\.0\.jsonStyle only applies to format "json" or a Symfony yamlDialect/,
    );
  });
});

describe('loadConfig while init rewrites it', () => {
  const failure = (code: string): Error => Object.assign(new Error(code), { code });
  const reader = (answers: Array<string | Error>) => {
    const calls: string[] = [];
    const readText = async (path: string): Promise<string> => {
      calls.push(path);
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
      if (answer instanceof Error) throw answer;
      return answer as string;
    };
    const waits: number[] = [];
    const wait = async (ms: number): Promise<void> => {
      waits.push(ms);
    };
    return { calls, waits, deps: { readText, wait } };
  };
  const whole: string = JSON.stringify(base);

  it('a torn read is read again and loads', async () => {
    const r = reader(['', whole]);
    expect((await loadConfig('/p', r.deps)).apiUrl).toBe('https://x/api');
    expect(r.waits).toEqual([100]);
    expect(r.calls).toEqual(['/p/translify.json', '/p/translify.json']);
  });

  it('a whole config is read once, without waiting', async () => {
    const r = reader([whole]);
    await loadConfig('/p', r.deps);
    expect(r.waits).toEqual([]);
    expect(r.calls).toHaveLength(1);
  });

  it('a config with a BOM loads without waiting', async () => {
    const r = reader([`\ufeff${whole}`]);
    expect((await loadConfig('/p', r.deps)).apiUrl).toBe('https://x/api');
    expect(r.waits).toEqual([]);
  });

  it('a briefly unopenable file is read again', async () => {
    const r = reader([failure('EPERM'), whole]);
    expect((await loadConfig('/p', r.deps)).apiUrl).toBe('https://x/api');
    expect(r.waits).toEqual([100]);
  });

  it('an invalid file fails as before after three waits', async () => {
    const r = reader(['{"apiUrl":']);
    await expect(loadConfig('/p', r.deps)).rejects.toThrow('translify.json is not valid JSON.');
    expect(r.waits).toEqual([CONFIG_READ_RETRY_MS, CONFIG_READ_RETRY_MS, CONFIG_READ_RETRY_MS]);
    expect(r.calls).toHaveLength(CONFIG_READ_RETRIES + 1);
  });

  it('a file that stays unreadable fails as missing after three waits', async () => {
    const r = reader([failure('EACCES')]);
    await expect(loadConfig('/p', r.deps)).rejects.toThrow('No translify.json here. Run `translify init` to create one.');
    expect(r.waits).toEqual([CONFIG_READ_RETRY_MS, CONFIG_READ_RETRY_MS, CONFIG_READ_RETRY_MS]);
    expect(r.calls).toHaveLength(CONFIG_READ_RETRIES + 1);
  });

  it('the last failure names the message', async () => {
    const r = reader(['{', '{', '{', failure('EBUSY')]);
    await expect(loadConfig('/p', r.deps)).rejects.toThrow('No translify.json here.');
    const s = reader([failure('EBUSY'), failure('EBUSY'), failure('EBUSY'), '{']);
    await expect(loadConfig('/p', s.deps)).rejects.toThrow('translify.json is not valid JSON.');
  });

  it('a missing file fails at once', async () => {
    const r = reader([failure('ENOENT')]);
    await expect(loadConfig('/p', r.deps)).rejects.toThrow('No translify.json here. Run `translify init` to create one.');
    expect(r.waits).toEqual([]);
  });

  it('a file gone on a retry fails as missing', async () => {
    const r = reader(['', failure('ENOENT')]);
    await expect(loadConfig('/p', r.deps)).rejects.toThrow('No translify.json here.');
    expect(r.waits).toEqual([100]);
  });

  it('a schema error does not wait', async () => {
    const r = reader([JSON.stringify({ apiUrl: 'https://x/api' })]);
    await expect(loadConfig('/p', r.deps)).rejects.toThrow(/^translify\.json: files /);
    expect(r.waits).toEqual([]);
  });
});
