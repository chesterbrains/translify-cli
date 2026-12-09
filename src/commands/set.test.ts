import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Config } from '../config.js';
import { CliError, EXIT } from '../errors.js';
import { RateLimitedError } from '../http.js';
import { lockPathFor, withFileLock, withFileLocks } from '../file-lock.js';
import { runSet, targetFile, type SetDeps, type SetOptions, type SetResponse } from './set.js';

type Rule = { pattern: string; format: string; jsonStyle?: 'nested' | 'flat'; namespace?: string };
const rule = (over: Partial<Rule> = {}): Rule => ({ pattern: 'locales/{locale}/{namespace}.json', format: 'json', jsonStyle: 'nested', ...over });
const config = (files: Rule[] = [rule()], locales: Record<string, string> = {}): Config =>
  ({ apiUrl: 'http://x', files, locales }) as unknown as Config;

const res = (over: Partial<SetResponse> = {}): SetResponse => ({
  namespace: 'common',
  key: 'promo.title',
  locale: 'en',
  isSource: true,
  outcome: 'updated',
  keyCreated: false,
  keyRestored: false,
  status: 'APPROVED',
  statusDowngraded: false,
  issueSeverity: null,
  issues: null,
  staleReset: 0,
  ...over,
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'translify-set-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const write = async (path: string, text: string) => {
  await mkdir(dirname(join(dir, path)), { recursive: true });
  await writeFile(join(dir, path), text);
};
const read = (path: string) => readFile(join(dir, path), 'utf8');

const run = async (
  key: string,
  locale: string,
  value: string,
  opts: SetOptions,
  response: SetResponse,
  cfg: Config = config(),
  readStdin: SetDeps['readStdin'] = undefined,
) => {
  const put = vi.fn().mockResolvedValue(response);
  const out: string[] = [];
  const code = await runSet(key, locale, value, opts, {
    cwd: dir,
    config: cfg,
    api: { put, get: vi.fn() } as never,
    out: (l) => out.push(l),
    err: () => undefined,
    readStdin,
  });

  return { code, out, put };
};

const runFailing = (error: unknown, key: string, locale: string, value: string) =>
  runSet(key, locale, value, {}, {
    cwd: dir,
    config: config(),
    api: { put: vi.fn().mockRejectedValue(error), get: vi.fn() } as never,
    out: () => undefined,
    err: () => undefined,
    readStdin: undefined,
  });


describe('runSet', () => {
  it('a local read/write failure after the server accepted: exit 0, a skipped io outcome', async () => {
    await mkdir(join(dir, 'locales/en/common.json'), { recursive: true });
    const { code, out } = await run('promo.title', 'en', 'Hello', {}, res());
    expect(code).toBe(EXIT.ok);
    expect(out.at(-1)).toMatch(/^Could not write locales\/en\/common\.json:/);
    const json = await run('promo.title', 'en', 'Hello', { json: true }, res());
    expect(json.code).toBe(EXIT.ok);
    expect(JSON.parse(json.out[0]!).file).toEqual({ path: 'locales/en/common.json', action: 'skipped', reason: 'io' });
  });

  it('writes the server, then patches the one entry', async () => {
    await write('locales/en/common.json', '{\n  "promo": {\n    "title": "Old"\n  }\n}\n');
    const { code, out, put } = await run('promo.title', 'en', 'Limited offer', {}, res({ namespace: 'common' }));
    expect(code).toBe(EXIT.ok);
    // A 429 comes back at once: `set` waits it out itself, with the lock released.
    expect(put).toHaveBeenCalledWith('/cli/v1/translation', { key: 'promo.title', locale: 'en', value: 'Limited offer' }, { retryRateLimit: false });
    expect(await read('locales/en/common.json')).toBe('{\n  "promo": {\n    "title": "Limited offer"\n  }\n}\n');
    expect(out).toEqual(['Updated promo.title (en) in namespace common. Status: approved.', 'Updated locales/en/common.json.']);
  });

  it('a new key creates the file when there is none', async () => {
    const { out } = await run('promo.title', 'en', 'Hi', { namespace: 'shop' }, res({ namespace: 'shop', keyCreated: true, outcome: 'created' }));
    expect(await read('locales/en/shop.json')).toBe('{\n  "promo": {\n    "title": "Hi"\n  }\n}\n');
    expect(out).toEqual(['Created promo.title (en) in namespace shop. Status: approved.', 'Created locales/en/shop.json.']);
  });

  it('a refused request leaves the disk alone', async () => {
    await write('locales/it/common.json', '{}\n');
    const refusal = new CliError(EXIT.failed, 'x', { statusCode: 422, code: 'SOURCE_REQUIRED', defaultLocale: 'en' });
    await expect(runFailing(refusal, 'promo.title', 'it', 'Ciao')).rejects.toMatchObject({
      exitCode: EXIT.failed,
      message: "Key 'promo.title' does not exist. Set its source text (en) first.",
    });
    expect(await read('locales/it/common.json')).toBe('{}\n');
  });

  it('a server without the route says so', async () => {
    const missing = new CliError(EXIT.failed, 'x', { statusCode: 404 });
    await expect(runFailing(missing, 'k', 'en', 'v')).rejects.toMatchObject({ message: expect.stringContaining('does not support get and set') });
  });

  it('reports demotion, downgrade and issues', async () => {
    const { out } = await run(
      'promo.title',
      'fr',
      'Bonjour',
      { status: 'approved', write: false },
      res({
        locale: 'fr',
        isSource: false,
        status: 'NEEDS_REVIEW',
        statusDowngraded: true,
        issueSeverity: 'ERROR',
        issues: [{ code: 'MISSING_PLACEHOLDER', severity: 'ERROR', arg: 'name' }],
        staleReset: 2,
      }),
    );
    expect(out).toEqual([
      'Updated promo.title (fr) in namespace common. Status: needs-review.',
      '2 approved translation(s) moved back to needs-review.',
      'Requested approved, landed needs-review: the translation has placeholder errors.',
      'warning: placeholder error: MISSING_PLACEHOLDER name',
    ]);
  });

  it('--no-write leaves files alone and --json says why', async () => {
    const { out } = await run('k', 'en', 'v', { write: false, json: true }, res({ key: 'k' }));
    expect(JSON.parse(out[0]!).file).toEqual({ path: null, action: 'skipped', reason: 'no-write' });
    await expect(read('locales/en/common.json')).rejects.toThrow();
  });

  it('an unchanged outcome and a restored key name their verb', async () => {
    await write('locales/en/common.json', '{\n  "k": "v"\n}\n');
    const unchanged = await run('k', 'en', 'v', {}, res({ key: 'k', outcome: 'unchanged' }));
    expect(unchanged.out).toEqual(['Unchanged k (en) in namespace common. Status: approved.', 'locales/en/common.json already up to date.']);
    const restored = await run('k', 'en', 'v', { write: false }, res({ key: 'k', keyRestored: true }));
    expect(restored.out[0]).toBe('Restored k (en) in namespace common. Status: approved.');
  });

  const TAIL = 'Nothing was sent to Translify and nothing was written.';
  const BROKEN: [string, string, string, string][] = [
    ['a broken file', '{ "a": ', 'invalid', `locales/en/common.json is not valid JSON. ${TAIL} Fix the file or run \`translify pull\`, or pass --no-write to update Translify only.`],
    [
      'a blocked path',
      '{\n  "promo": "text"\n}\n',
      'blocked',
      `locales/en/common.json holds a value at "promo", and a nested JSON file cannot keep "promo.title" beside it. ${TAIL} Set "jsonStyle": "flat" on this files rule to keep both, or pass --no-write to update Translify only.`,
    ],
    [
      'an ambiguous path',
      '{"promo":{"a":"1"},"promo":{"b":"2"}}',
      'ambiguous',
      `locales/en/common.json has "promo" more than once. ${TAIL} Fix the file, or pass --no-write to update Translify only.`,
    ],
  ];

  it.each(BROKEN)('%s is refused before the request: nothing sent, file untouched, exit 1, --json names the reason', async (_name, text, reason, line) => {
    await write('locales/en/common.json', text);
    const put = vi.fn();
    const out: string[] = [];
    // The real lock, counted: only a file that looks broken is read again under it.
    const locked: string[] = [];
    const withLock = ((path: string, fn: never, options?: never) => (locked.push(path), withFileLock(path, fn, options))) as typeof withFileLock;
    const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: (l) => out.push(l), err: () => undefined, readStdin: undefined, withLock };
    const error = await runSet('promo.title', 'en', 'Hi', { json: true }, deps).catch((e: unknown) => e);
    expect(locked).toHaveLength(reason === 'invalid' ? 1 : 0);
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).exitCode).toBe(EXIT.failed);
    expect((error as CliError).message).toBe(`${line} If "promo.title" belongs to another namespace, name it with --namespace.`);
    expect(out).toEqual([JSON.stringify({ response: null, file: { path: 'locales/en/common.json', action: 'skipped', reason } })]);
    expect(put).not.toHaveBeenCalled();
    expect(await read('locales/en/common.json')).toBe(text);
  });

  type LockFn = (held: () => Promise<boolean>) => Promise<unknown>;

  it('a file torn by a writer is read again under the lock: the request goes ahead and the entry is written', async () => {
    // What a file written in place looks like halfway through (TRLIFY-299).
    await write('locales/en/common.json', '{ "a": ');
    const put = vi.fn().mockResolvedValue(res());
    const out: string[] = [];
    let calls = 0;
    const withLock = (async (path: string, fn: LockFn) => {
      // The writer finishes while this process waits for the lock.
      if (++calls === 1) await writeFile(path, '{\n  "a": "1"\n}\n');

      return fn(async () => true);
    }) as never;
    const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: (l) => out.push(l), err: () => undefined, readStdin: undefined, withLock };
    expect(await runSet('promo.title', 'en', 'Hi', {}, deps)).toBe(EXIT.ok);
    expect(put).toHaveBeenCalledOnce();
    // The pre-flight's re-read only: the patch runs under the lock held across the request, not a lock of its own.
    expect(calls).toBe(1);
    expect(JSON.parse(await read('locales/en/common.json'))).toEqual({ a: '1', promo: { title: 'Hi' } });
    expect(out.at(-1)).toBe('Updated locales/en/common.json.');
  });

  it('a file that cannot be read for a moment is read again under the lock: the request goes ahead', async () => {
    // A folder at the path makes the unlocked read fail (EISDIR), like a file being replaced on Windows.
    await mkdir(join(dir, 'locales/en/common.json'), { recursive: true });
    const put = vi.fn().mockResolvedValue(res());
    let calls = 0;
    const withLock = (async (path: string, fn: LockFn) => {
      if (++calls === 1) {
        await rm(path, { recursive: true });
        await writeFile(path, '{}\n');
      }

      return fn(async () => true);
    }) as never;
    const deps: SetDeps = { cwd: dir, config: config([rule({ namespace: 'common' })]), api: { put, get: vi.fn() } as never, out: () => undefined, err: () => undefined, readStdin: undefined, withLock };
    expect(await runSet('promo.title', 'en', 'Hi', {}, deps)).toBe(EXIT.ok);
    expect(put).toHaveBeenCalledOnce();
    expect(JSON.parse(await read('locales/en/common.json'))).toEqual({ promo: { title: 'Hi' } });
  });

  it('a lock that cannot be set up keeps the unlocked answer: a broken file is refused as invalid, not as a read error', async () => {
    await write('locales/en/common.json', '{ "a": ');
    const put = vi.fn();
    const withLock = (async () => {
      throw Object.assign(new Error("ENOSPC: no space left on device, open '/tmp/translify-501/x.lock'"), { code: 'ENOSPC' });
    }) as never;
    const deps: SetDeps = { cwd: dir, config: config([rule({ namespace: 'common' })]), api: { put, get: vi.fn() } as never, out: () => undefined, err: () => undefined, readStdin: undefined, withLock };
    const error = await runSet('promo.title', 'en', 'Hi', {}, deps).catch((e: unknown) => e);
    expect((error as CliError).message).toBe(
      'locales/en/common.json is not valid JSON. Nothing was sent to Translify and nothing was written. Fix the file or run `translify pull`, or pass --no-write to update Translify only.',
    );
    expect(put).not.toHaveBeenCalled();
  });

  it('a valid file takes no lock in the pre-flight, only the one held across the request', async () => {
    await write('locales/en/common.json', '{}\n');
    let calls = 0;
    let requestLocks = 0;
    const withLock = (async (_path: string, fn: LockFn) => (calls++, fn(async () => true))) as never;
    const withLocks = (async (_paths: string[], fn: LockFn) => (requestLocks++, fn(async () => true))) as never;
    const put = vi.fn().mockResolvedValue(res());
    const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: () => undefined, err: () => undefined, readStdin: undefined, withLock, withLocks };
    expect(await runSet('promo.title', 'en', 'Hi', {}, deps)).toBe(EXIT.ok);
    expect(calls).toBe(0);
    expect(requestLocks).toBe(1);
  });

  it('a broken-looking file whose lock is held past the wait: busy refusal, nothing sent, --json reason busy', async () => {
    await write('locales/en/common.json', '{ "a": ');
    const lock = await lockPathFor(join(dir, 'locales/en/common.json'));
    await writeFile(lock, 'other\n');
    try {
      const put = vi.fn();
      const out: string[] = [];
      const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: (l) => out.push(l), err: () => undefined, readStdin: undefined, lock: { waitMs: 50, staleMs: 60_000 } };
      const error = await runSet('promo.title', 'en', 'Hi', { json: true }, deps).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(EXIT.failed);
      // No --namespace hint: a busy file says nothing about which namespace the key is in.
      expect((error as CliError).message).toBe(
        'locales/en/common.json is being written by another translify process. Nothing was sent to Translify and nothing was written. Try again, or pass --no-write to update Translify only.',
      );
      expect(out).toEqual([JSON.stringify({ response: null, file: { path: 'locales/en/common.json', action: 'skipped', reason: 'busy' } })]);
      expect(put).not.toHaveBeenCalled();
      expect(await read('locales/en/common.json')).toBe('{ "a": ');
    } finally {
      await rm(lock, { force: true });
    }
  });

  it('the check covers both directions and a known namespace; a flat rule holds both keys', async () => {
    const pinned = config([rule({ namespace: 'common' })]);
    await write('locales/en/common.json', '{\n  "promo": {\n    "title": "x"\n  }\n}\n');
    const put = vi.fn();
    const out: string[] = [];
    const deps: SetDeps = { cwd: dir, config: pinned, api: { put, get: vi.fn() } as never, out: (l) => out.push(l), err: () => undefined, readStdin: undefined };
    const error = await runSet('promo', 'en', 'Hi', {}, deps).catch((e: unknown) => e);
    // The namespace is known, so no --namespace hint; without --json nothing goes to stdout.
    expect((error as CliError).message).toBe(
      'locales/en/common.json has "promo" as something other than a text entry (usually an object holding other keys), and a nested JSON file cannot also keep "promo" as a key. Nothing was sent to Translify and nothing was written. Set "jsonStyle": "flat" on this files rule to keep both, or pass --no-write to update Translify only.',
    );
    expect(out).toEqual([]);
    expect(put).not.toHaveBeenCalled();

    const flat = config([rule({ jsonStyle: 'flat' })]);
    await write('locales/en/common.json', '{\n  "promo": "text"\n}\n');
    const ok = await run('promo.title', 'en', 'Hi', {}, res(), flat);
    expect(ok.code).toBe(EXIT.ok);
    expect(JSON.parse(await read('locales/en/common.json'))).toEqual({ promo: 'text', 'promo.title': 'Hi' });
  });

  it('--no-write skips the check', async () => {
    await write('locales/en/common.json', '{"promo":"x"}');
    const { code, put } = await run('promo.title', 'en', 'Hi', { write: false }, res());
    expect(code).toBe(EXIT.ok);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('a namespace only the server can name, with several files for the locale, is not checked: the write stands, exit 0', async () => {
    await write('locales/en/common.json', '{"promo":"x"}');
    await write('locales/en/other.json', '{}');
    const { code, out, put } = await run('promo.title', 'en', 'Hi', {}, res());
    expect(code).toBe(EXIT.ok);
    expect(put).toHaveBeenCalledTimes(1);
    expect(out.at(-1)).toBe(
      'locales/en/common.json holds a value at "promo", and a nested JSON file cannot keep "promo.title" beside it; nothing written locally. Set "jsonStyle": "flat" on this files rule to keep both.',
    );
    const json = await run('promo.title', 'en', 'Hi', { json: true }, res());
    expect(JSON.parse(json.out[0]!).file).toEqual({ path: 'locales/en/common.json', action: 'skipped', reason: 'blocked' });
  });

  it.each(BROKEN)('%s that appears between the check and the write: the server write stands, exit 0', async (_name, text, reason) => {
    await write('locales/en/common.json', '{}\n');
    const put = vi.fn().mockImplementation(async () => {
      await write('locales/en/common.json', text);

      return res();
    });
    const out: string[] = [];
    const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: (l) => out.push(l), err: () => undefined, readStdin: undefined };
    expect(await runSet('promo.title', 'en', 'Hi', { json: true }, deps)).toBe(EXIT.ok);
    expect(JSON.parse(out[0]!).file).toEqual({ path: 'locales/en/common.json', action: 'skipped', reason });
    expect(await read('locales/en/common.json')).toBe(text);
  });

  it('many set commands at once on one file keep every entry', async () => {
    await write('locales/en/common.json', '{\n  "a": "1"\n}\n');
    const keys = Array.from({ length: 25 }, (_, index) => `k${String(index).padStart(2, '0')}.title`);
    const codes = await Promise.all(keys.map(async (key) => (await run(key, 'en', key, {}, res({ key }))).code));
    expect(codes.every((code) => code === EXIT.ok)).toBe(true);
    const file = JSON.parse(await read('locales/en/common.json')) as Record<string, { title: string } | string>;
    expect(Object.keys(file).sort()).toEqual(['a', ...keys.map((key) => key.split('.')[0]!)].sort());
    expect(await readdir(join(dir, 'locales/en'))).toEqual(['common.json']);
  });

  it('a file another process holds past the wait: the server write stands, a skipped busy outcome, exit 0', async () => {
    await write('locales/en/common.json', '{}\n');
    const lock = await lockPathFor(join(dir, 'locales/en/common.json'));
    await writeFile(lock, 'other\n');
    try {
      const out: string[] = [];
      const put = vi.fn().mockResolvedValue(res());
      const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: (l) => out.push(l), err: () => undefined, readStdin: undefined, lock: { waitMs: 50, staleMs: 60_000 } };
      expect(await runSet('promo.title', 'en', 'Hi', {}, deps)).toBe(EXIT.ok);
      expect(out.at(-1)).toBe('locales/en/common.json is being written by another translify process; nothing written locally. Run `translify pull` to sync the file.');
      expect(await runSet('promo.title', 'en', 'Hi', { json: true }, deps)).toBe(EXIT.ok);
      expect(JSON.parse(out.at(-1)!).file).toEqual({ path: 'locales/en/common.json', action: 'skipped', reason: 'busy' });
      expect(await read('locales/en/common.json')).toBe('{}\n');
    } finally {
      await rm(lock, { force: true });
    }
  });

  it('a file that cannot be read is refused before the request: nothing sent, exit 1, --json reason io', async () => {
    await mkdir(join(dir, 'locales/en/common.json'), { recursive: true });
    const put = vi.fn();
    const out: string[] = [];
    // The namespace is pinned, so the file is known although nothing on disk matches as a file.
    const deps: SetDeps = { cwd: dir, config: config([rule({ namespace: 'common' })]), api: { put, get: vi.fn() } as never, out: (l) => out.push(l), err: () => undefined, readStdin: undefined };
    const error = await runSet('promo.title', 'en', 'Hi', { json: true }, deps).catch((e: unknown) => e);
    expect((error as CliError).exitCode).toBe(EXIT.failed);
    expect((error as CliError).message).toMatch(/^Could not read locales\/en\/common\.json: .*Nothing was sent to Translify and nothing was written\. Fix the file, or pass --no-write to update Translify only\.$/);
    expect(out).toEqual([JSON.stringify({ response: null, file: { path: 'locales/en/common.json', action: 'skipped', reason: 'io' } })]);
    expect(put).not.toHaveBeenCalled();
  });

  describe('a rule that needs whoami (Android)', () => {
    const android = config([rule(), { pattern: 'app/values-{locale}/strings.xml', format: 'android' }]);
    const deps = (get: ReturnType<typeof vi.fn>, put: ReturnType<typeof vi.fn>, err: string[]): SetDeps => ({
      cwd: dir,
      config: android,
      api: { put, get } as never,
      out: () => undefined,
      err: (l) => err.push(l),
      readStdin: undefined,
    });

    it('asks whoami once for the check and the patch together', async () => {
      await write('locales/en/common.json', '{}\n');
      const get = vi.fn().mockResolvedValue({ project: { defaultLocale: 'en' }, locales: ['en'] });
      const put = vi.fn().mockResolvedValue(res());
      const err: string[] = [];
      expect(await runSet('promo.title', 'en', 'Hi', {}, deps(get, put, err))).toBe(EXIT.ok);
      expect(get).toHaveBeenCalledTimes(1);
      expect(err).toEqual([]);
      expect(JSON.parse(await read('locales/en/common.json'))).toEqual({ promo: { title: 'Hi' } });
    });

    it('a lookup that fails says the file was not checked, and the write goes ahead', async () => {
      await write('locales/en/common.json', '{"promo":"x"}');
      const get = vi.fn().mockRejectedValue(new Error('whoami down'));
      const put = vi.fn().mockResolvedValue(res());
      const err: string[] = [];
      expect(await runSet('promo.title', 'en', 'Hi', {}, deps(get, put, err))).toBe(EXIT.ok);
      expect(err).toEqual(['Could not check the local file before sending (whoami down); continuing without the check.']);
      expect(put).toHaveBeenCalledTimes(1);
      expect(await read('locales/en/common.json')).toBe('{"promo":"x"}');
    });
  });

  describe('the file lock is held across the request (TRLIFY-314)', () => {
    const exists = (path: string): Promise<boolean> =>
      access(path).then(
        () => true,
        () => false,
      );
    /** The real `withFileLocks`, recording the paths asked for and when the callback runs. */
    const recorder = (events: string[], asked: string[][], before?: () => Promise<void>): typeof withFileLocks =>
      (async (paths: string[], fn: (held: () => Promise<boolean>) => Promise<unknown>, options?: never) => {
        asked.push(paths);

        return withFileLocks(
          paths,
          async (held) => {
            await before?.();
            events.push('entered');
            try {
              return await fn(held);
            } finally {
              events.push('exited');
            }
          },
          options,
        );
      }) as typeof withFileLocks;

    it('the request is sent while the target file is locked', async () => {
      await write('locales/en/common.json', '{}\n');
      const events: string[] = [];
      const asked: string[][] = [];
      const put = vi.fn().mockImplementation(async () => (events.push('put'), res()));
      const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: () => undefined, err: () => undefined, readStdin: undefined, withLocks: recorder(events, asked) };
      expect(await runSet('promo.title', 'en', 'Hi', {}, deps)).toBe(EXIT.ok);
      expect(asked).toEqual([[join(dir, 'locales/en/common.json')]]);
      expect(events).toEqual(['entered', 'put', 'exited']);
      expect(JSON.parse(await read('locales/en/common.json'))).toEqual({ promo: { title: 'Hi' } });
    });

    it('the local patch under the held lock takes no second lock', async () => {
      await write('locales/en/common.json', '{}\n');
      const lock = await lockPathFor(join(dir, 'locales/en/common.json'));
      const out: string[] = [];
      let lockedDuringPut = false;
      const put = vi.fn().mockImplementation(async () => ((lockedDuringPut = await exists(lock)), res()));
      // A second lock on the same file would wait the 200 ms out and turn busy: the entry would not be written.
      const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: (l) => out.push(l), err: () => undefined, readStdin: undefined, lock: { waitMs: 200, staleMs: 60_000 } };
      expect(await runSet('promo.title', 'en', 'Hi', {}, deps)).toBe(EXIT.ok);
      expect(lockedDuringPut).toBe(true);
      expect(out.at(-1)).toBe('Updated locales/en/common.json.');
      expect(JSON.parse(await read('locales/en/common.json'))).toEqual({ promo: { title: 'Hi' } });
      expect(await exists(lock)).toBe(false);
    });

    it('without --namespace and several files, every JSON file of the locale is locked across the request', async () => {
      await write('locales/en/a.json', '{}\n');
      await write('locales/en/b.json', '{}\n');
      const locks: string[] = await Promise.all(['a', 'b'].map((ns) => lockPathFor(join(dir, `locales/en/${ns}.json`))));
      const events: string[] = [];
      const asked: string[][] = [];
      let lockedDuringPut: boolean[] = [];
      const put = vi.fn().mockImplementation(async () => {
        events.push('put');
        lockedDuringPut = await Promise.all(locks.map(exists));

        return res({ namespace: 'b' });
      });
      const out: string[] = [];
      const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: (l) => out.push(l), err: () => undefined, readStdin: undefined, withLocks: recorder(events, asked) };
      expect(await runSet('promo.title', 'en', 'Hi', {}, deps)).toBe(EXIT.ok);
      expect(asked).toHaveLength(1);
      expect([...asked[0]!].sort()).toEqual([join(dir, 'locales/en/a.json'), join(dir, 'locales/en/b.json')]);
      expect(events).toEqual(['entered', 'put', 'exited']);
      expect(lockedDuringPut).toEqual([true, true]);
      expect(out.at(-1)).toBe('Updated locales/en/b.json.');
      expect(await read('locales/en/a.json')).toBe('{}\n');
      expect(JSON.parse(await read('locales/en/b.json'))).toEqual({ promo: { title: 'Hi' } });
      expect(await Promise.all(locks.map(exists))).toEqual([false, false]);
    });

    it('one busy candidate: the request goes unlocked and the file is reported busy', async () => {
      await write('locales/en/a.json', '{}\n');
      await write('locales/en/b.json', '{}\n');
      const lock = await lockPathFor(join(dir, 'locales/en/a.json'));
      await writeFile(lock, 'other\n');
      try {
        const out: string[] = [];
        const put = vi.fn().mockResolvedValue(res({ namespace: 'a' }));
        const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: (l) => out.push(l), err: () => undefined, readStdin: undefined, lock: { waitMs: 50, staleMs: 60_000 } };
        expect(await runSet('promo.title', 'en', 'Hi', { json: true }, deps)).toBe(EXIT.ok);
        expect(put).toHaveBeenCalledOnce();
        expect(JSON.parse(out[0]!).file).toEqual({ path: 'locales/en/a.json', action: 'skipped', reason: 'busy' });
        expect(await read('locales/en/a.json')).toBe('{}\n');
        // The other candidate's lock was released when the first could not be had.
        expect(await exists(await lockPathFor(join(dir, 'locales/en/b.json')))).toBe(false);
      } finally {
        await rm(lock, { force: true });
      }
    });

    it('a file that became invalid before the lock is refused under the lock, nothing sent', async () => {
      await write('locales/en/common.json', '{}\n');
      const put = vi.fn();
      const out: string[] = [];
      const events: string[] = [];
      const withLocks = recorder(events, [], () => write('locales/en/common.json', '{ "a": '));
      const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: (l) => out.push(l), err: () => undefined, readStdin: undefined, withLocks };
      const error = await runSet('promo.title', 'en', 'Hi', { json: true }, deps).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(EXIT.failed);
      expect((error as CliError).message).toBe(
        'locales/en/common.json is not valid JSON. Nothing was sent to Translify and nothing was written. Fix the file or run `translify pull`, or pass --no-write to update Translify only. If "promo.title" belongs to another namespace, name it with --namespace.',
      );
      expect(out).toEqual([JSON.stringify({ response: null, file: { path: 'locales/en/common.json', action: 'skipped', reason: 'invalid' } })]);
      expect(events).toEqual(['entered', 'exited']);
      expect(put).not.toHaveBeenCalled();
      expect(await read('locales/en/common.json')).toBe('{ "a": ');
      expect(await exists(await lockPathFor(join(dir, 'locales/en/common.json')))).toBe(false);
    });

    it('a locale typed in another case than its folder is checked and locked as that folder\'s file', async () => {
      await write('locales/pt-BR/common.json', '{"promo":"x"}');
      const put = vi.fn();
      const asked: string[][] = [];
      const withLocks = recorder([], asked);
      const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: () => undefined, err: () => undefined, readStdin: undefined, withLocks };
      const error = await runSet('promo.title', 'pt-br', 'Oi', {}, deps).catch((e: unknown) => e);
      expect((error as CliError).message).toMatch(/^locales\/pt-BR\/common\.json holds a value at "promo"/);
      expect(put).not.toHaveBeenCalled();

      await write('locales/pt-BR/common.json', '{}\n');
      put.mockResolvedValue(res({ locale: 'pt-BR' }));
      expect(await runSet('promo.title', 'pt-br', 'Oi', {}, deps)).toBe(EXIT.ok);
      expect(asked).toEqual([[join(dir, 'locales/pt-BR/common.json')]]);
      expect(JSON.parse(await read('locales/pt-BR/common.json'))).toEqual({ promo: { title: 'Oi' } });
    });

    const rateLimited = (retryAfter: string | null): RateLimitedError =>
      new RateLimitedError(new CliError(EXIT.network, 'Rate limited by the server; gave up after retries. Try again shortly.', { code: 'RATE_LIMITED' }, 429), retryAfter);

    it('a 429 is waited out with the lock released, honouring Retry-After; the retry takes the lock again and the write lands', async () => {
      await write('locales/en/common.json', '{}\n');
      const lock = await lockPathFor(join(dir, 'locales/en/common.json'));
      const lockedDuringPut: boolean[] = [];
      const put = vi.fn().mockImplementation(async () => {
        lockedDuringPut.push(await exists(lock));
        if (put.mock.calls.length === 1) throw rateLimited('2');

        return res();
      });
      const slept: number[] = [];
      let takenByAnother: unknown;
      // Another process takes the lock while this set waits: it must get it at once.
      const sleep = async (ms: number): Promise<void> => {
        slept.push(ms);
        takenByAnother = await withFileLock(join(dir, 'locales/en/common.json'), async () => 'taken', { waitMs: 0, staleMs: 60_000 });
      };
      const out: string[] = [];
      const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: (l) => out.push(l), err: () => undefined, readStdin: undefined, sleep };
      expect(await runSet('promo.title', 'en', 'Hi', {}, deps)).toBe(EXIT.ok);
      expect(put).toHaveBeenCalledTimes(2);
      expect(slept).toEqual([2000]);
      expect(takenByAnother).toBe('taken');
      expect(lockedDuringPut).toEqual([true, true]);
      expect(out.at(-1)).toBe('Updated locales/en/common.json.');
      expect(JSON.parse(await read('locales/en/common.json'))).toEqual({ promo: { title: 'Hi' } });
    });

    it('a file broken during the wait after a 429 is refused on the retry, nothing more sent', async () => {
      await write('locales/en/common.json', '{}\n');
      const put = vi.fn().mockRejectedValue(rateLimited('0'));
      const sleep = async (): Promise<void> => write('locales/en/common.json', '{ "a": ');
      const deps: SetDeps = { cwd: dir, config: config([rule({ namespace: 'common' })]), api: { put, get: vi.fn() } as never, out: () => undefined, err: () => undefined, readStdin: undefined, sleep };
      const error = await runSet('promo.title', 'en', 'Hi', {}, deps).catch((e: unknown) => e);
      expect((error as CliError).message).toMatch(/^locales\/en\/common\.json is not valid JSON\. Nothing was sent/);
      expect(put).toHaveBeenCalledOnce();
    });

    it('still rate limited after every retry: today\'s error, the file untouched, the lock released', async () => {
      await write('locales/en/common.json', '{}\n');
      const put = vi.fn().mockRejectedValue(rateLimited(null));
      const slept: number[] = [];
      const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: () => undefined, err: () => undefined, readStdin: undefined, sleep: async (ms) => void slept.push(ms) };
      const error = await runSet('promo.title', 'en', 'Hi', {}, deps).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(EXIT.network);
      expect((error as CliError).message).toBe('Rate limited by the server; gave up after retries. Try again shortly.');
      // The first request and three retries, as the client retries any other request.
      expect(put).toHaveBeenCalledTimes(4);
      expect(slept).toEqual([1000, 2000, 4000]);
      expect(await read('locales/en/common.json')).toBe('{}\n');
      expect(await exists(await lockPathFor(join(dir, 'locales/en/common.json')))).toBe(false);
    });

    it('a request lock not had in time: the patch tries once more without a second wait', async () => {
      await write('locales/en/common.json', '{}\n');
      const lock = await lockPathFor(join(dir, 'locales/en/common.json'));
      await writeFile(lock, 'other\n');
      try {
        const waits: number[] = [];
        const withLock = ((path: string, fn: never, options?: { waitMs: number; staleMs: number }) => (waits.push(options?.waitMs ?? -1), withFileLock(path, fn, options))) as typeof withFileLock;
        const out: string[] = [];
        const put = vi.fn().mockResolvedValue(res());
        const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: (l) => out.push(l), err: () => undefined, readStdin: undefined, withLock, lock: { waitMs: 300, staleMs: 60_000 } };
        expect(await runSet('promo.title', 'en', 'Hi', { json: true }, deps)).toBe(EXIT.ok);
        expect(waits).toEqual([0]);
        expect(JSON.parse(out[0]!).file).toEqual({ path: 'locales/en/common.json', action: 'skipped', reason: 'busy' });
      } finally {
        await rm(lock, { force: true });
      }
    });

    it('a lock that cannot be set up for the request: the request goes ahead unlocked and the file is patched', async () => {
      await write('locales/en/common.json', '{}\n');
      const put = vi.fn().mockResolvedValue(res());
      const withLocks = (async () => {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }) as never;
      const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: () => undefined, err: () => undefined, readStdin: undefined, withLocks };
      expect(await runSet('promo.title', 'en', 'Hi', {}, deps)).toBe(EXIT.ok);
      expect(put).toHaveBeenCalledOnce();
      expect(JSON.parse(await read('locales/en/common.json'))).toEqual({ promo: { title: 'Hi' } });
    });

    it('a request that fails under the lock propagates as before and releases the lock', async () => {
      await write('locales/en/common.json', '{}\n');
      const lock = await lockPathFor(join(dir, 'locales/en/common.json'));
      const put = vi.fn().mockRejectedValue(new CliError(EXIT.failed, 'x', { statusCode: 422, code: 'SOURCE_REQUIRED', defaultLocale: 'en' }));
      const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: () => undefined, err: () => undefined, readStdin: undefined };
      await expect(runSet('promo.title', 'en', 'Hi', {}, deps)).rejects.toMatchObject({ message: "Key 'promo.title' does not exist. Set its source text (en) first." });
      expect(put).toHaveBeenCalledOnce();
      expect(await exists(lock)).toBe(false);
    });

    it('--no-write takes no lock', async () => {
      await write('locales/en/common.json', '{}\n');
      let locksTaken = 0;
      const withLocks = (async (_paths: never, fn: (held: () => Promise<boolean>) => Promise<unknown>) => (locksTaken++, fn(async () => true))) as never;
      const withLock = (async (_path: never, fn: (held: () => Promise<boolean>) => Promise<unknown>) => (locksTaken++, fn(async () => true))) as never;
      const put = vi.fn().mockResolvedValue(res());
      const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: () => undefined, err: () => undefined, readStdin: undefined, withLocks, withLock };
      expect(await runSet('promo.title', 'en', 'Hi', { write: false }, deps)).toBe(EXIT.ok);
      expect(put).toHaveBeenCalledOnce();
      expect(locksTaken).toBe(0);
    });
  });

  it('a set that lost its lock while patching (it was stalled) writes nothing and reports busy', async () => {
    await write('locales/en/common.json', '{}\n');
    const out: string[] = [];
    const put = vi.fn().mockResolvedValue(res());
    // The locks held across the request ran the patch, but a waiter took one over meanwhile: held() answers false.
    const withLocks = (async (_paths: string[], fn: (held: () => Promise<boolean>) => Promise<unknown>) => fn(async () => false)) as never;
    const deps: SetDeps = { cwd: dir, config: config(), api: { put, get: vi.fn() } as never, out: (l) => out.push(l), err: () => undefined, readStdin: undefined, withLocks };
    expect(await runSet('promo.title', 'en', 'Hi', { json: true }, deps)).toBe(EXIT.ok);
    expect(JSON.parse(out[0]!).file).toEqual({ path: 'locales/en/common.json', action: 'skipped', reason: 'busy' });
    expect(await read('locales/en/common.json')).toBe('{}\n');
  });

  it('a locale typed in another case than the files on disk patches the existing file', async () => {
    await write('locales/pt-BR/common.json', '{}\n');
    const { out } = await run('promo.title', 'pt-br', 'Oi', {}, res({ locale: 'pt-BR' }));
    expect(out.at(-1)).toBe('Updated locales/pt-BR/common.json.');
    expect(await readdir(join(dir, 'locales'))).toEqual(['pt-BR']);
  });

  it('a server that spells the locale in another case still gets its file patched; a file named with leading dots is inside the project', async () => {
    const cfg = config([rule({ pattern: '..locales/{locale}/{namespace}.json' })]);
    await write('..locales/pt-BR/common.json', '{}\n');
    const { code, out } = await run('promo.title', 'pt-BR', 'Oi', {}, res({ locale: 'pt-br' }), cfg);
    expect(code).toBe(EXIT.ok);
    expect(out.at(-1)).toBe('Updated ..locales/pt-BR/common.json.');
    expect(JSON.parse(await read('..locales/pt-BR/common.json'))).toEqual({ promo: { title: 'Oi' } });
  });

  it('a response path that resolves outside the project is refused: no read, no write', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'translify-outer-'));
    const inner = join(parent, 'project');
    await mkdir(inner);
    const put = vi.fn().mockResolvedValue(res({ namespace: '../../evil' }));
    const out: string[] = [];
    try {
      const code = await runSet('promo.title', 'en', 'Hi', { json: false }, {
        cwd: inner,
        config: config([rule({ pattern: '{namespace}/{locale}.json' })]),
        api: { put, get: vi.fn() } as never,
        out: (l) => out.push(l),
        err: () => undefined,
        readStdin: undefined,
      });
      expect(code).toBe(EXIT.ok);
      expect(out.at(-1)).toBe('Refusing to write ../../evil/en.json: it resolves outside the project directory.');
      expect(await readdir(parent)).toEqual(['project']);
      expect(await readdir(inner)).toEqual([]);

      out.length = 0;
      await runSet('promo.title', 'en', 'Hi', { json: true }, {
        cwd: inner,
        config: config([rule({ pattern: '{namespace}/{locale}.json' })]),
        api: { put, get: vi.fn() } as never,
        out: (l) => out.push(l),
        err: () => undefined,
        readStdin: undefined,
      });
      expect(JSON.parse(out[0]!).file).toEqual({ path: null, action: 'skipped', reason: 'outside' });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it('a response for another locale or namespace than asked touches nothing', async () => {
    const wrongLocale = await run('promo.title', 'en', 'Hi', {}, res({ locale: 'de' }));
    expect(wrongLocale.out.at(-1)).toBe('The server answered for de/common, not what was asked; nothing written locally.');
    const wrongNamespace = await run('promo.title', 'en', 'Hi', { namespace: 'shop', json: true }, res({ namespace: 'common' }));
    expect(JSON.parse(wrongNamespace.out[0]!).file).toEqual({ path: null, action: 'skipped', reason: 'mismatch' });
    await expect(read('locales/de/common.json')).rejects.toThrow();
    await expect(read('locales/en/common.json')).rejects.toThrow();
  });

  it('a plural issue lists its categories', async () => {
    const { out } = await run(
      'k',
      'ru',
      'v',
      { write: false },
      res({ locale: 'ru', issues: [{ code: 'PLURAL_MISSING', severity: 'WARNING', categories: ['few', 'many'] }] }),
    );
    expect(out).toContain('warning: placeholder warning: PLURAL_MISSING few, many');
  });

  it('a non-JSON rule gets the pull hint; no rule at all says so', async () => {
    const xliff = config([{ pattern: 'i18n/{locale}.xlf', format: 'xliff', namespace: 'common' }]);
    expect((await run('k', 'en', 'v', {}, res(), xliff)).out.at(-1)).toBe(
      'Local patching is not supported for xliff yet; run `translify pull` to sync the file.',
    );
    const other = config([{ pattern: 'l/{locale}.json', format: 'json', jsonStyle: 'nested', namespace: 'other' }]);
    expect((await run('k', 'en', 'v', { namespace: 'common' }, res(), other)).out.at(-1)).toBe(
      'No files rule covers en/common; nothing written locally.',
    );
  });

  it('--json prints response and file; flags map onto the request; an alias locale is mapped both ways', async () => {
    const cfg = config([{ pattern: 'locales/{locale}.json', format: 'json', jsonStyle: 'flat', namespace: 'app' }], { fr_FR: 'fr' });
    const { out, put } = await run('k', 'fr_FR', 'v', { status: 'needs-review', json: true }, res({ namespace: 'app', key: 'k', locale: 'fr', isSource: false }), cfg);
    expect(put).toHaveBeenCalledWith('/cli/v1/translation', { key: 'k', locale: 'fr', value: 'v', namespace: 'app', status: 'NEEDS_REVIEW' }, { retryRateLimit: false });
    expect(JSON.parse(out[0]!).file).toEqual({ path: 'locales/fr_FR.json', action: 'created' });
    expect(out).toHaveLength(1);
  });

  it('value from stdin; a terminal stdin and an empty value are refused before any request', async () => {
    const piped = await run('k', 'en', '-', { write: false }, res(), undefined, async () => 'from a pipe\n');
    expect(piped.put.mock.calls[0]![1]).toMatchObject({ value: 'from a pipe' });
    const refusedPut = vi.fn();
    const refuse = (value: string) =>
      runSet('k', 'en', value, {}, { cwd: dir, config: config(), api: { put: refusedPut, get: vi.fn() } as never, out: () => undefined, err: () => undefined, readStdin: undefined });
    await expect(refuse('-')).rejects.toMatchObject({ exitCode: EXIT.failed, message: expect.stringContaining('needs piped input') });
    await expect(refuse('')).rejects.toMatchObject({ exitCode: EXIT.failed, message: expect.stringContaining('empty value') });
    expect(refusedPut).not.toHaveBeenCalled();
  });

  it('a file lookup that throws after the 200 is a skipped io outcome, exit 0', async () => {
    await write('a/en.json', '{}');
    await write('b/en.json', '{}');
    const cfg = config([
      { pattern: 'a/{locale}.json', format: 'json', namespace: 'common' },
      { pattern: 'b/{locale}.json', format: 'json', namespace: 'common' },
    ]);
    const { code, out } = await run('k', 'en', 'v', { json: true }, res({ key: 'k' }), cfg);
    expect(code).toBe(EXIT.ok);
    expect(JSON.parse(out[0]!).file).toMatchObject({ path: null, action: 'skipped', reason: 'io' });
  });
});

describe('targetFile', () => {
  const ctx = {};

  it('prefers a file already on disk, whatever its format', () => {
    const xliff = { pattern: 'i18n/{locale}.xlf', format: 'xliff', namespace: 'common' } as never;
    const cfg = config([rule({ namespace: 'common' }), xliff]);
    const found = targetFile([{ path: 'i18n/en.xlf', locale: 'en', namespace: 'common', rule: xliff }], cfg, ctx, 'en', 'common');
    expect(found).toMatchObject({ path: 'i18n/en.xlf', exists: true });
  });

  it('else the first json rule, else any rule, else nothing', () => {
    const xliff = { pattern: 'i18n/{locale}.xlf', format: 'xliff', namespace: 'common' };
    expect(targetFile([], config([xliff, rule({ namespace: 'common' })]), ctx, 'en', 'common')).toMatchObject({ path: 'locales/en/common.json', exists: false });
    expect(targetFile([], config([xliff]), ctx, 'en', 'common')).toMatchObject({ path: 'i18n/en.xlf', exists: false });
    expect(targetFile([], config([xliff]), ctx, 'en', 'other')).toBeUndefined();
  });

  it('a wildcard rule does not cover a namespace a fixed rule claims', () => {
    const cfg = config([rule({ pattern: 'a/{locale}/{namespace}.json' }), rule({ pattern: 'b/{locale}.json', namespace: 'shop' })]);
    expect(targetFile([], cfg, ctx, 'en', 'shop')).toMatchObject({ path: 'b/en.json' });
    expect(targetFile([], cfg, ctx, 'en', 'misc')).toMatchObject({ path: 'a/en/misc.json' });
  });
});
