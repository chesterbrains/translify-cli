import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import type { Config } from '../config.js';
import { CliError } from '../errors.js';
import { BUSY } from '../file-lock.js';
import { readLocked, runPush, type PushResponse } from './push.js';


const counts = (over: Partial<PushResponse['locales'][string]> = {}): PushResponse['locales'][string] => ({
  created: 0,
  updated: 0,
  unchanged: 3,
  skippedFilled: 0,
  unknownKeys: [],
  ...over,
});

const DIGEST = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const response = (over: Partial<PushResponse> = {}): PushResponse => ({
  dryRun: true,
  locales: { en: counts({ created: 1 }) },
  orphans: [{ namespace: 'cart', key: 'old' }],
  pruned: 0,
  pruneDigest: DIGEST,
  ...over,
});

const setup = async (post = vi.fn().mockResolvedValue(response())) => {
  const cwd: string = await mkdtemp(join(tmpdir(), 'tfy-'));
  await mkdir(join(cwd, 'locales/en'), { recursive: true });
  await writeFile(join(cwd, 'locales/en/cart.json'), '{"a":"A"}');
  const config: Config = {
    apiUrl: 'https://x/api',
    files: [{ pattern: 'locales/{locale}/{namespace}.json', format: 'json', jsonStyle: 'nested' }],
    locales: {},
  };
  const get = vi.fn().mockResolvedValue({ project: { name: 'P', slug: 'p', defaultLocale: 'en' } });
  const out: string[] = [];
  const err: string[] = [];
  const confirm = vi.fn();

  return {
    cwd,
    post,
    get,
    out,
    err,
    confirm,
    deps: {
      cwd,
      config,
      api: { post, get } as never,
      isTty: false,
      confirm,
      out: (line: string) => out.push(line),
      err: (line: string) => err.push(line),
    },
  };
};

const formOf = (post: ReturnType<typeof vi.fn>, call: number): FormData => post.mock.calls[call]![1] as FormData;
const text = (lines: string[]): string => stripVTControlCharacters(lines.join('\n'));

describe('runPush', () => {
  const NOW = '2026-12-09T10:00:00.000Z';

  it('sends since from whoami now on the push', async () => {
    const { deps, post, get } = await setup();
    get.mockResolvedValue({ project: { defaultLocale: 'en' }, now: NOW });
    await runPush({}, deps);

    expect(formOf(post, 0).get('since')).toBe(NOW);
  });

  it('the dry run and the confirmed push carry the same since', async () => {
    const { deps, post, get } = await setup(vi.fn().mockResolvedValue(response({ orphans: [{ namespace: 'cart', key: 'old' }] })));
    const whoami = (now: string) => ({ project: { defaultLocale: 'en' }, now });
    // Later reads of whoami (the damage check, a stray re-read) answer a later clock: only the first may be sent.
    get
      .mockResolvedValueOnce(whoami(NOW))
      .mockResolvedValue(whoami('2026-12-09T10:09:00.000Z'));
    await runPush({ prune: true, yes: true }, deps);

    expect(post).toHaveBeenCalledTimes(2);
    expect(formOf(post, 0).get('since')).toBe(NOW);
    expect(formOf(post, 1).get('since')).toBe(NOW);
  });

  it('whoami is read before the first file', async () => {
    const { deps, get } = await setup();
    const order: string[] = [];
    get.mockImplementation(async () => {
      order.push('whoami');

      return { project: { defaultLocale: 'en' }, now: NOW };
    });
    const withLock = (async (_path: string, fn: (held: () => Promise<boolean>) => Promise<unknown>) => {
      order.push('read');

      return fn(async () => true);
    }) as never;
    await runPush({}, { ...deps, withLock });

    expect(order).toEqual(['whoami', 'read']);
  });

  it('sends no since when whoami lacks now', async () => {
    const { deps, post } = await setup();
    await runPush({}, deps);

    expect(formOf(post, 0).has('since')).toBe(false);
  });

  it('reads files under their lock', async () => {
    const { deps, cwd } = await setup();
    const paths: string[] = [];
    const withLock = (async (path: string, fn: (held: () => Promise<boolean>) => Promise<unknown>) => {
      paths.push(path);

      return fn(async () => true);
    }) as never;
    await runPush({}, { ...deps, withLock });

    expect(paths).toEqual([join(cwd, 'locales/en/cart.json')]);
  });

  it('a busy lock falls back to a plain read, and says so on stderr once per file', async () => {
    const { deps, post, err, out } = await setup();
    await runPush({}, { ...deps, withLock: (async () => BUSY) as never });

    expect(await (formOf(post, 0).get('file0') as File).text()).toBe('{"a":"A"}');
    expect(err).toEqual([
      'warning: locales/en/cart.json was read without its lock (another translify process held it); a set running at the same time may be overwritten.',
    ]);
    expect(text(out)).not.toContain('without its lock');
  });

  it('a file read under its lock says nothing', async () => {
    const { deps, err } = await setup();
    await runPush({}, deps);

    expect(err).toEqual([]);
  });

  it('a whoami that fails fails the push: no file read, nothing sent', async () => {
    const { deps, post, get } = await setup();
    get.mockRejectedValue(new CliError(4, 'Translify server error (503). Try again shortly.'));
    let reads = 0;
    const withLock = (async () => (reads++, BUSY)) as never;

    await expect(runPush({}, { ...deps, withLock })).rejects.toMatchObject({ message: 'Translify server error (503). Try again shortly.' });
    expect(reads).toBe(0);
    expect(post).not.toHaveBeenCalled();
  });

  it('an Android rule reuses the whoami it needs for its paths: one read, and its now is the since', async () => {
    const s = await setup();
    await mkdir(join(s.cwd, 'app/values'), { recursive: true });
    await writeFile(join(s.cwd, 'app/values/strings.xml'), '<resources/>');
    s.deps.config.files = [{ pattern: 'app/values-{locale}/strings.xml', format: 'android', namespace: 'app' }];
    s.get.mockResolvedValue({ project: { defaultLocale: 'en' }, locales: ['en'], now: NOW });
    await runPush({}, s.deps);

    expect(s.get).toHaveBeenCalledTimes(1);
    expect(formOf(s.post, 0).get('since')).toBe(NOW);
  });

  it('an aliased Rails rule reuses its whoami too, also when the server answers no now', async () => {
    const s = await setup();
    await mkdir(join(s.cwd, 'config/locales'), { recursive: true });
    await writeFile(join(s.cwd, 'config/locales/en.yml'), 'en: {}');
    s.deps.config.files = [{ pattern: 'config/locales/{locale}.yml', format: 'yaml', yamlDialect: 'rails', namespace: 'rails' }];
    s.deps.config.locales = { en_US: 'en-US' };
    s.get.mockResolvedValue({ project: { defaultLocale: 'en' }, locales: ['en'] });
    await runPush({}, s.deps);

    // An older server, asked once: no since, and no second whoami to find that out.
    expect(s.get).toHaveBeenCalledTimes(1);
    expect(formOf(s.post, 0).has('since')).toBe(false);
  });

  it('a lock that cannot be set up falls back to a plain read', async () => {
    const { cwd } = await setup();
    const bytes = await readLocked(join(cwd, 'locales/en/cart.json'), {
      withLock: (async () => {
        throw new Error('ENOSPC');
      }) as never,
    });

    expect(Buffer.from(bytes).toString()).toBe('{"a":"A"}');
  });

  it('a lock that cannot be set up is named on stderr for each file read without it', async () => {
    const { deps, err } = await setup();
    const failing = (async () => {
      throw new Error('ENOSPC');
    }) as never;

    expect(await runPush({}, { ...deps, withLock: failing })).toBe(0);
    expect(err).toContain(
      'warning: locales/en/cart.json was read without its lock (the lock could not be set up: ENOSPC); a set running at the same time may be overwritten.',
    );
  });

  it('refuses more than 500 files before any request', async () => {
    const { deps, post, cwd } = await setup();
    await Promise.all(
      Array.from({ length: 500 }, async (_v, i) => writeFile(join(cwd, `locales/en/n${i}.json`), '{"a":"A"}')),
    );
    const error = (await runPush({}, deps).catch((caught: unknown) => caught)) as CliError;

    expect(error).toBeInstanceOf(CliError);
    expect(error.exitCode).toBe(1);
    expect(error.message).toBe('Too many files (501 > 500): split the push with --namespace.');
    expect(post).not.toHaveBeenCalled();
  });

  it('sends one multipart request with a file<N> field per file and a manifest mapping to it', async () => {
    const { deps, post } = await setup();
    const code = await runPush({}, deps);

    expect(code).toBe(0);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]![0]).toBe('/cli/v1/push');
    const form: FormData = formOf(post, 0);
    expect(JSON.parse(String(form.get('manifest')))).toEqual([
      { field: 'file0', path: 'locales/en/cart.json', format: 'json', locale: 'en', namespace: 'cart' },
    ]);
    expect(await (form.get('file0') as File).text()).toBe('{"a":"A"}');
    expect(form.get('dryRun')).toBe('false');
    expect(form.get('prune')).toBe('false');
    expect(form.get('overwriteTargets')).toBe('false');
  });

  it('gives files that share a basename distinct fields, and the manifest maps each to its own', async () => {
    const { deps, post, cwd } = await setup();
    await mkdir(join(cwd, 'locales/it'), { recursive: true });
    await writeFile(join(cwd, 'locales/it/cart.json'), '{"a":"Ai"}');
    await runPush({}, deps);

    const form: FormData = formOf(post, 0);
    const manifest: Array<{ field: string; path: string; locale: string }> = JSON.parse(String(form.get('manifest')));
    expect(manifest.map((item) => item.field)).toEqual(['file0', 'file1']);
    for (const item of manifest) {
      const body: string = await (form.get(item.field) as File).text();
      expect(body).toBe(item.locale === 'en' ? '{"a":"A"}' : '{"a":"Ai"}');
    }
    expect(form.getAll('files')).toEqual([]);
  });

  it('a plain push makes no dry-run round trip and never asks', async () => {
    const { deps, post, confirm, get } = await setup(vi.fn().mockResolvedValue(response({ dryRun: false })));
    await runPush({}, { ...deps, isTty: true });

    expect(post).toHaveBeenCalledTimes(1);
    expect(formOf(post, 0).get('dryRun')).toBe('false');
    expect(confirm).not.toHaveBeenCalled();
    // Only the clock reading for since: no damage check.
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('--dry-run sends one dry run and stops, even with --prune', async () => {
    const { deps, post, confirm } = await setup();
    const code = await runPush({ dryRun: true, prune: true }, { ...deps, isTty: true });

    expect(code).toBe(0);
    expect(post).toHaveBeenCalledTimes(1);
    expect(formOf(post, 0).get('dryRun')).toBe('true');
    expect(formOf(post, 0).get('prune')).toBe('true');
    expect(confirm).not.toHaveBeenCalled();
  });

  it('--prune without a TTY and without --yes exits 1 after a dry run, writing nothing', async () => {
    const { deps, post, out, err } = await setup();
    const code = await runPush({ prune: true }, deps);

    expect(code).toBe(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(formOf(post, 0).get('dryRun')).toBe('true');
    expect(text(out)).toContain('cart:old');
    expect(text(err)).toMatch(/--yes/);
  });

  it('--prune --yes without a TTY runs the dry run, then the real push', async () => {
    const { deps, post, confirm } = await setup();
    const code = await runPush({ prune: true, yes: true }, deps);

    expect(code).toBe(0);
    expect(post).toHaveBeenCalledTimes(2);
    expect(formOf(post, 0).get('dryRun')).toBe('true');
    expect(formOf(post, 1).get('prune')).toBe('true');
    expect(formOf(post, 1).get('dryRun')).toBe('false');
    expect(confirm).not.toHaveBeenCalled();
  });

  it('--prune on a TTY asks, and stops on no', async () => {
    const { deps, post, confirm } = await setup();
    confirm.mockResolvedValue(false);
    const code = await runPush({ prune: true }, { ...deps, isTty: true });

    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/move 1 key\(s\) and their translations to the trash/));
    expect(code).toBe(1);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('--prune on a TTY asks, and pushes on yes', async () => {
    const { deps, post, confirm } = await setup();
    confirm.mockResolvedValue(true);
    const code = await runPush({ prune: true }, { ...deps, isTty: true });

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(code).toBe(0);
    expect(post).toHaveBeenCalledTimes(2);
    expect(formOf(post, 1).get('dryRun')).toBe('false');
  });

  it('--prune --yes on a TTY does not ask', async () => {
    const { deps, post, confirm } = await setup();
    const code = await runPush({ prune: true, yes: true }, { ...deps, isTty: true });

    expect(code).toBe(0);
    expect(confirm).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('--prune with zero orphans proceeds to the real push without asking (F19)', async () => {
    const { deps, post, confirm } = await setup(vi.fn().mockResolvedValue(response({ orphans: [] })));
    const code = await runPush({ prune: true }, deps);

    expect(code).toBe(0);
    expect(confirm).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(2);
    expect(formOf(post, 1).get('dryRun')).toBe('false');
    expect(formOf(post, 1).get('prune')).toBe('false');
  });

  it('--prune sends the dry run pruneDigest with prune=true on the real push, and no pruneKeys', async () => {
    const { deps, post } = await setup();
    await runPush({ prune: true, yes: true }, deps);

    expect(formOf(post, 0).get('pruneDigest')).toBeNull();
    expect(formOf(post, 1).get('prune')).toBe('true');
    expect(formOf(post, 1).get('pruneDigest')).toBe(DIGEST);
    expect(formOf(post, 0).get('pruneKeys')).toBeNull();
    expect(formOf(post, 1).get('pruneKeys')).toBeNull();
  });

  it('--prune with zero deletable orphans sends prune=false and no digest', async () => {
    const { deps, post } = await setup(vi.fn().mockResolvedValue(response({ orphans: [] })));
    await runPush({ prune: true }, deps);

    expect(formOf(post, 1).get('prune')).toBe('false');
    expect(formOf(post, 1).get('pruneDigest')).toBeNull();
  });

  it('--prune against a server without pruneDigest exits 1 and sends no real push', async () => {
    const { deps, post, err } = await setup(vi.fn().mockResolvedValue(response({ pruneDigest: undefined })));
    const code = await runPush({ prune: true, yes: true }, deps);

    expect(code).toBe(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(text(err)).toMatch(/pruneDigest/);
    expect(text(err)).toMatch(/Nothing was changed/);
  });

  it('without --prune, no digest is sent and a missing one is fine', async () => {
    const { deps, post } = await setup(vi.fn().mockResolvedValue(response({ pruneDigest: undefined })));
    const code = await runPush({ overwriteTargets: true, yes: true }, deps);

    expect(code).toBe(0);
    expect(formOf(post, 1).get('pruneDigest')).toBeNull();
    expect(formOf(post, 1).get('prune')).toBe('false');
  });

  it('the confirmation counts every orphan, live ones included, and lists them', async () => {
    const preview: PushResponse = response({
      orphans: [
        { namespace: 'cart', key: 'old' },
        { namespace: 'cart', key: 'live' },
        { namespace: 'home', key: 'gone' },
      ],
    });
    const { deps, confirm, err, out } = await setup(vi.fn().mockResolvedValue(preview));
    confirm.mockResolvedValue(false);
    await runPush({ prune: true }, { ...deps, isTty: true });

    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/move 3 key\(s\) and their translations to the trash/));
    const shown: string = text([...out, ...err]);
    expect(shown).toMatch(/cart:old$/m);
    expect(shown).toMatch(/cart:live$/m);
    expect(shown).toMatch(/home:gone$/m);
    expect(shown).not.toMatch(/published/);
  });

  it('--prune with no orphans asks nothing and pushes for real', async () => {
    const { deps, post, confirm } = await setup(vi.fn().mockResolvedValue(response({ orphans: [] })));
    const code = await runPush({ prune: true }, { ...deps, isTty: true });

    expect(code).toBe(0);
    expect(confirm).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(2);
    expect(formOf(post, 1).get('dryRun')).toBe('false');
  });

  it('--overwrite-targets counts only target-locale updates, and asks', async () => {
    const preview: PushResponse = response({
      orphans: [],
      locales: { en: counts({ updated: 5 }), it: counts({ updated: 2 }), de: counts({ updated: 1 }) },
    });
    const { deps, post, confirm, get } = await setup(vi.fn().mockResolvedValue(preview));
    confirm.mockResolvedValue(false);
    const code = await runPush({ overwriteTargets: true }, { ...deps, isTty: true });

    // The whoami read for since also names the source locale: not asked again.
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('/cli/v1/whoami');
    expect(formOf(post, 0).get('overwriteTargets')).toBe('true');
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/overwrite 3 existing translation/i));
    expect(code).toBe(1);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('--overwrite-targets counts every locale when the project has no default locale', async () => {
    const preview: PushResponse = response({ orphans: [], locales: { en: counts({ updated: 5 }), it: counts({ updated: 2 }) } });
    const { deps, confirm, get } = await setup(vi.fn().mockResolvedValue(preview));
    get.mockResolvedValue({ project: { name: 'P', slug: 'p', defaultLocale: null } });
    confirm.mockResolvedValue(false);
    await runPush({ overwriteTargets: true }, { ...deps, isTty: true });

    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/overwrite 7 existing translation/i));
  });

  it('--overwrite-targets with zero affected cells proceeds without asking (F19)', async () => {
    const preview: PushResponse = response({ orphans: [], locales: { en: counts({ updated: 5 }), it: counts() } });
    const { deps, post, confirm } = await setup(vi.fn().mockResolvedValue(preview));
    const code = await runPush({ overwriteTargets: true }, deps);

    expect(code).toBe(0);
    expect(confirm).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(2);
    expect(formOf(post, 1).get('overwriteTargets')).toBe('true');
    expect(formOf(post, 1).get('dryRun')).toBe('false');
  });

  it('--namespace limits the files', async () => {
    const { deps, post, cwd } = await setup();
    await writeFile(join(cwd, 'locales/en/other.json'), '{"b":"B"}');
    await runPush({ namespace: 'cart' }, deps);

    const manifest: Array<{ namespace: string }> = JSON.parse(String(formOf(post, 0).get('manifest')));
    expect(manifest.map((item) => item.namespace)).toEqual(['cart']);
    expect(formOf(post, 0).get('file1')).toBeNull();
  });

  it('exits 1 with a hint when no files match', async () => {
    const { deps, post, err } = await setup();
    const code = await runPush({ namespace: 'nothing' }, deps);

    expect(code).toBe(1);
    expect(post).not.toHaveBeenCalled();
    expect(text(err)).toMatch(/namespace "nothing"/);
  });

  it('--json prints one JSON document with the raw response and a summary', async () => {
    const real: PushResponse = response({ dryRun: false, orphans: [] });
    const { deps, out } = await setup(vi.fn().mockResolvedValue(real));
    await runPush({ json: true }, deps);

    expect(out).toHaveLength(1);
    const doc = JSON.parse(out[0]!);
    expect(doc.response).toEqual(real);
    expect(doc.summary).toMatchObject({ dryRun: false, created: 1, unchanged: 3, orphans: 0, pruned: 0 });
    expect(out[0]).not.toMatch(/sk_|authorization/i);
  });

  it('--json with --prune --yes keeps stdout one JSON document, carrying the preview too', async () => {
    const real: PushResponse = response({ dryRun: false, orphans: [], pruned: 1 });
    const post = vi.fn().mockResolvedValueOnce(response()).mockResolvedValueOnce(real);
    const { deps, out } = await setup(post);
    await runPush({ json: true, prune: true, yes: true }, deps);

    expect(out).toHaveLength(1);
    const doc = JSON.parse(out[0]!);
    expect(doc.preview).toEqual(response());
    expect(doc.response).toEqual(real);
    expect(doc.summary.pruned).toBe(1);
  });

  it('sends no status without --status', async () => {
    const { deps, post } = await setup(vi.fn().mockResolvedValue(response({ dryRun: false })));
    await runPush({}, deps);

    expect(formOf(post, 0).has('status')).toBe(false);
  });

  it('--status maps the kebab-case flag onto the wire enum', async () => {
    for (const [flag, wire] of [
      ['draft', 'DRAFT'],
      ['needs-review', 'NEEDS_REVIEW'],
      ['approved', 'APPROVED'],
    ] as const) {
      const { deps, post } = await setup(vi.fn().mockResolvedValue(response({ dryRun: false })));
      await runPush({ status: flag }, deps);

      expect(formOf(post, 0).get('status')).toBe(wire);
    }
  });

  it('--status rides on both the dry run and the confirmed push', async () => {
    const { deps, post } = await setup(
      vi.fn().mockResolvedValueOnce(response()).mockResolvedValueOnce(response({ dryRun: false, pruned: 1 })),
    );
    await runPush({ prune: true, yes: true, status: 'draft' }, deps);

    expect(post).toHaveBeenCalledTimes(2);
    expect(formOf(post, 0).get('status')).toBe('DRAFT');
    expect(formOf(post, 1).get('status')).toBe('DRAFT');
  });
});

describe('runPush xliffDialect', () => {
  it('puts dialect on the manifest item of an xliff rule with xliffDialect', async () => {
    const s = await setup();
    await mkdir(join(s.cwd, 'src/locale'), { recursive: true });
    await writeFile(join(s.cwd, 'src/locale/messages.en.xlf'), '<xliff/>');
    s.deps.config.files = [
      { pattern: 'src/locale/messages.{locale}.xlf', format: 'xliff', namespace: 'web', xliffDialect: 'angular' },
    ];

    await runPush({}, s.deps);

    expect(JSON.parse(String(formOf(s.post, 0).get('manifest')))).toEqual([
      { field: 'file0', path: 'src/locale/messages.en.xlf', format: 'xliff', locale: 'en', namespace: 'web', dialect: 'angular' },
    ]);
  });
});

describe('runPush xliffDialect xcode', () => {
  it('puts dialect and original on the manifest item and prints server warnings', async () => {
    const s = await setup(
      vi.fn().mockResolvedValue(
        response({ warnings: ['Localization/en.xliff: original mismatch: file says A.xcstrings, rule says B.xcstrings'] }),
      ),
    );
    await mkdir(join(s.cwd, 'Localization'), { recursive: true });
    await writeFile(join(s.cwd, 'Localization/en.xliff'), '<xliff/>');
    s.deps.config.files = [
      { pattern: 'Localization/{locale}.xliff', format: 'xliff', namespace: 'ios', xliffDialect: 'xcode', xliffOriginal: 'B.xcstrings' },
    ];

    await runPush({}, s.deps);

    expect(JSON.parse(String(formOf(s.post, 0).get('manifest')))).toEqual([
      { field: 'file0', path: 'Localization/en.xliff', format: 'xliff', locale: 'en', namespace: 'ios', dialect: 'xcode', original: 'B.xcstrings' },
    ]);
    expect(s.out.join('\n')).toMatch(/warning: Localization\/en\.xliff: original mismatch/);
  });
});

describe('runPush format yaml', () => {
  it('sends the disk locale exactly as the path spells it, with mixed aliases', async () => {
    const s = await setup(vi.fn().mockResolvedValue(response()));
    await mkdir(join(s.cwd, 'config/locales/a'), { recursive: true });
    await mkdir(join(s.cwd, 'config/locales/b'), { recursive: true });
    await writeFile(join(s.cwd, 'config/locales/a/en_US.yml'), 'en_US: {}');
    await writeFile(join(s.cwd, 'config/locales/b/en-US.yml'), 'en-US: {}');
    await writeFile(join(s.cwd, 'config/locales/b/pt_BR.yml'), 'pt_BR: {}');
    s.deps.config.files = [
      { pattern: 'config/locales/a/{locale}.yml', format: 'yaml', yamlDialect: 'rails', namespace: 'a' },
      { pattern: 'config/locales/b/{locale}.yml', format: 'yaml', yamlDialect: 'rails', namespace: 'b' },
    ];
    s.deps.config.locales = { en_US: 'en-US', pt_BR: 'pt-BR' };

    await runPush({}, s.deps);

    const manifest = JSON.parse(String(formOf(s.post, 0).get('manifest'))) as Array<Record<string, string>>;
    const by = (path: string) => manifest.find((m) => m.path === path)!;
    expect(by('config/locales/a/en_US.yml').fileLocale).toBe('en_US');
    expect(by('config/locales/b/en-US.yml').fileLocale).toBeUndefined();
    expect(by('config/locales/b/pt_BR.yml').fileLocale).toBe('pt_BR');
  });

  it('puts dialect and fileLocale (only when aliased) on the manifest', async () => {
    const s = await setup(vi.fn().mockResolvedValue(response()));
    await mkdir(join(s.cwd, 'config/locales'), { recursive: true });
    await writeFile(join(s.cwd, 'config/locales/en.yml'), 'en: {}');
    await writeFile(join(s.cwd, 'config/locales/en_US.yml'), 'en_US: {}');
    s.deps.config.files = [{ pattern: 'config/locales/{locale}.yml', format: 'yaml', yamlDialect: 'rails', namespace: 'rails' }];
    s.deps.config.locales = { en_US: 'en-US' };

    await runPush({}, s.deps);

    expect(JSON.parse(String(formOf(s.post, 0).get('manifest')))).toEqual([
      { field: 'file0', path: 'config/locales/en.yml', format: 'yaml', locale: 'en', namespace: 'rails', dialect: 'rails' },
      { field: 'file1', path: 'config/locales/en_US.yml', format: 'yaml', locale: 'en-US', namespace: 'rails', dialect: 'rails', fileLocale: 'en_US' },
    ]);
  });

  it('sends dialect only for Symfony, never fileLocale, even with an aliased locale', async () => {
    const s = await setup(vi.fn().mockResolvedValue(response()));
    await mkdir(join(s.cwd, 'translations'), { recursive: true });
    await writeFile(join(s.cwd, 'translations/messages.en_US.yaml'), 'a: b\n');
    s.deps.config.files = [{ pattern: 'translations/{namespace}.{locale}.yaml', format: 'yaml', yamlDialect: 'symfony', jsonStyle: 'flat' }];
    s.deps.config.locales = { en_US: 'en-US' };

    await runPush({}, s.deps);

    expect(JSON.parse(String(formOf(s.post, 0).get('manifest')))).toEqual([
      { field: 'file0', path: 'translations/messages.en_US.yaml', format: 'yaml', locale: 'en-US', namespace: 'messages', dialect: 'symfony' },
    ]);
  });
});
