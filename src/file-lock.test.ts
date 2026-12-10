import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BUSY, cacheLockFolder, heartbeatOf, legacyLockPathFor, LOCK_DEFAULTS, lockFolder, lockPathFor, removeIfStale, withFileLock, withFileLocks } from './file-lock.js';
import { REQUEST_TIMEOUT_MS } from './http.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'translify-lock-'));
});
afterEach(async () => {
  // A test that froze the heartbeat and failed midway must not leave the next one without real timers.
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

describe('withFileLock', () => {
  it('runs one holder at a time and leaves nothing behind, in the project or the temp folder', async () => {
    const file = join(dir, 'en.json');
    let inside = 0;
    let most = 0;
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        withFileLock(file, async () => {
          most = Math.max(most, ++inside);
          await new Promise((done) => setTimeout(done, 2));
          inside--;

          return index;
        }),
      ),
    );
    expect(most).toBe(1);
    expect(results).toEqual(Array.from({ length: 20 }, (_, index) => index));
    expect(await readdir(dir)).toEqual([]);
    await expect(readFile(await lockPathFor(file))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('gives up with BUSY when a live lock outlasts the wait, and leaves that lock alone', async () => {
    const file = join(dir, 'en.json');
    const lock = await lockPathFor(file);
    await writeFile(lock, 'other\n');
    try {
      expect(await withFileLock(file, async () => 'ran', { waitMs: 60, staleMs: 60_000 })).toBe(BUSY);
      expect(await readFile(lock, 'utf8')).toBe('other\n');
    } finally {
      await rm(lock, { force: true });
    }
  });

  it('takes over a lock left by a dead process', async () => {
    const file = join(dir, 'en.json');
    const lock = await lockPathFor(file);
    await writeFile(lock, 'dead\n');
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    expect(await withFileLock(file, async () => 'ran', { waitMs: 1000, staleMs: 5000 })).toBe('ran');
    await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('releases the lock when the callback throws', async () => {
    const file = join(dir, 'en.json');
    await expect(
      withFileLock(file, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await withFileLock(file, async () => 'again')).toBe('again');
  });

  it('two spellings of one file share a lock; two files do not', async () => {
    await writeFile(join(dir, 'en.json'), '{}');
    expect(await lockPathFor(join(dir, 'en.json'))).toBe(await lockPathFor(join(dir, 'sub', '..', 'en.json')));
    expect(await lockPathFor(join(dir, 'en.json'))).not.toBe(await lockPathFor(join(dir, 'de.json')));
  });

  it('many waiters on one dead lock: still one holder at a time, and no takeover lock is left', async () => {
    const file = join(dir, 'en.json');
    const lock = await lockPathFor(file);
    await writeFile(lock, 'dead\n');
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    let inside = 0;
    let most = 0;
    const results = await Promise.all(
      Array.from({ length: 30 }, () =>
        withFileLock(
          file,
          async () => {
            most = Math.max(most, ++inside);
            await new Promise((done) => setTimeout(done, 1));
            inside--;

            return true;
          },
          { waitMs: 5000, staleMs: 2000 },
        ),
      ),
    );
    expect(results.every((result) => result === true)).toBe(true);
    expect(most).toBe(1);
    await expect(readFile(`${lock}.takeover`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a takeover lock left by a dead process does not block the takeover for good', async () => {
    const file = join(dir, 'en.json');
    const lock = await lockPathFor(file);
    const old = new Date(Date.now() - 60_000);
    for (const path of [lock, `${lock}.takeover`]) {
      await writeFile(path, 'dead\n');
      await utimes(path, old, old);
    }
    expect(await withFileLock(file, async () => 'ran', { waitMs: 2000, staleMs: 1000 })).toBe('ran');
    await expect(readFile(`${lock}.takeover`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('removeIfStale leaves the lock alone while another waiter holds the takeover, when the lock was replaced, and when it is fresh', async () => {
    const file = join(dir, 'en.json');
    const lock = await lockPathFor(file);
    const old = new Date(Date.now() - 60_000);
    try {
      // Another waiter is mid-takeover: this one must not touch the lock.
      await writeFile(lock, 'dead');
      await utimes(lock, old, old);
      await writeFile(`${lock}.takeover`, 'other waiter');
      await removeIfStale(lock, 'dead', 1000);
      expect(await readFile(lock, 'utf8')).toBe('dead');
      expect(await readFile(`${lock}.takeover`, 'utf8')).toBe('other waiter');
      await rm(`${lock}.takeover`);

      // The dead lock was already replaced by a new holder (another token), however old its date looks.
      await writeFile(lock, 'new holder');
      await utimes(lock, old, old);
      await removeIfStale(lock, 'dead', 1000);
      expect(await readFile(lock, 'utf8')).toBe('new holder');

      // Same token but refreshed since it was seen.
      await writeFile(lock, 'dead');
      await removeIfStale(lock, 'dead', 1000);
      expect(await readFile(lock, 'utf8')).toBe('dead');

      // Still the dead one: removed, and the takeover lock is released.
      await utimes(lock, old, old);
      await removeIfStale(lock, 'dead', 1000);
      await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(`${lock}.takeover`)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(lock, { force: true });
      await rm(`${lock}.takeover`, { force: true });
    }
  });

  it('a holder slower than the stale limit learns it lost the lock and does not release the new holder\'s', async () => {
    const file = join(dir, 'en.json');
    const lock = await lockPathFor(file);
    const timings = { waitMs: 2000, staleMs: 80 };
    // A stalled process does not beat: freeze the heartbeat's interval (sleeps and waits use setTimeout, still real).
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let secondEntered: (() => void) | undefined;
    const entered = new Promise<void>((done) => (secondEntered = done));
    let releaseSecond: (() => void) | undefined;
    const hold = new Promise<void>((done) => (releaseSecond = done));

    const slow = withFileLock(
      file,
      async (held) => {
        expect(await held()).toBe(true);
        await entered;

        return held();
      },
      timings,
    );
    await new Promise((done) => setTimeout(done, 120));
    const second = withFileLock(
      file,
      async (held) => {
        secondEntered?.();
        await hold;

        return held();
      },
      timings,
    );

    expect(await slow).toBe(false);
    // The slow holder has released by now; the lock on disk is still the second holder's.
    await utimes(lock, new Date(), new Date());
    expect(await readFile(lock, 'utf8')).not.toBe('');
    releaseSecond?.();
    expect(await second).toBe(true);
    vi.useRealTimers();
    await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a lock dated far in the future (the clock was set back) is abandoned too', async () => {
    const file = join(dir, 'en.json');
    const lock = await lockPathFor(file);
    await writeFile(lock, 'dead');
    const future = new Date(Date.now() + 3_600_000);
    await utimes(lock, future, future);
    expect(await withFileLock(file, async () => 'ran', { waitMs: 1000, staleMs: 500 })).toBe('ran');
  });

  it.skipIf(process.platform === 'win32')('the lock of a file under a symlinked folder is the same before and after its folders exist', async () => {
    await mkdir(join(dir, 'real'));
    await symlink(join(dir, 'real'), join(dir, 'locales'));
    const file = join(dir, 'locales', 'fr', 'common.json');
    const before = await lockPathFor(file);
    await mkdir(join(dir, 'locales', 'fr'));
    expect(await lockPathFor(file)).toBe(before);
    await writeFile(file, '{}');
    expect(await lockPathFor(file)).toBe(before);
    expect(await lockPathFor(join(dir, 'real', 'fr', 'common.json'))).toBe(before);
  });
});

describe('the heartbeat', () => {
  const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

  it('the lock stays fresh while fn runs longer than staleMs', async () => {
    const file = join(dir, 'en.json');
    // Wide margins: windows-latest runs this too, and a slow beat there must not read as a dead holder.
    const timings = { waitMs: 1200, staleMs: 1000, heartbeatMs: 50 };
    let entered: (() => void) | undefined;
    const inside = new Promise<void>((done) => (entered = done));
    const holder = withFileLock(
      file,
      async (held) => {
        entered?.();
        await wait(1500);

        return held();
      },
      timings,
    );
    await inside;
    expect(await withFileLock(file, async () => 'taken over', timings)).toBe(BUSY);
    expect(await holder).toBe(true);
  });

  it('the heartbeat stops after release', async () => {
    const file = join(dir, 'en.json');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const during = await withFileLock(file, async () => vi.getTimerCount(), { waitMs: 1000, staleMs: 500, heartbeatMs: 20 });
      expect(during).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    await expect(readFile(await lockPathFor(file))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('the heartbeat leaves a lock it no longer owns alone', async () => {
    const file = join(dir, 'en.json');
    const lock = await lockPathFor(file);
    const old = new Date(Date.now() - 60_000);
    try {
      const mtimes = await withFileLock(
        file,
        async () => {
          await writeFile(lock, 'someone else');
          await utimes(lock, old, old);
          const before = (await stat(lock)).mtimeMs;
          await wait(80);

          return [before, (await stat(lock)).mtimeMs];
        },
        { waitMs: 1000, staleMs: 500, heartbeatMs: 20 },
      );
      expect((mtimes as number[])[1]).toBe((mtimes as number[])[0]);
      expect(await readFile(lock, 'utf8')).toBe('someone else');
    } finally {
      await rm(lock, { force: true });
    }
  });
});

describe('lock timings', () => {
  it('a live holder is waited for as long as one request can take, plus a margin; a dead one still after 5 s', () => {
    expect(LOCK_DEFAULTS.waitMs).toBe(REQUEST_TIMEOUT_MS + 15_000);
    expect(LOCK_DEFAULTS.staleMs).toBe(5_000);
  });

  it('the heartbeat is kept at 10 ms or more and at most half of staleMs', () => {
    expect(heartbeatOf({ waitMs: 1, staleMs: 5_000 })).toBe(1_000);
    expect(heartbeatOf({ waitMs: 1, staleMs: 5_000, heartbeatMs: 4_000 })).toBe(2_500);
    expect(heartbeatOf({ waitMs: 1, staleMs: 5_000, heartbeatMs: 1 })).toBe(10);
    expect(heartbeatOf({ waitMs: 1, staleMs: 8, heartbeatMs: 50 })).toBe(10);
  });
});

describe('withFileLocks', () => {
  const files = (): string[] => ['a.json', 'b.json', 'c.json'].map((name) => join(dir, name));
  const exists = (path: string): Promise<boolean> =>
    stat(path).then(
      () => true,
      () => false,
    );
  afterEach(async () => {
    for (const file of files()) {
      const lock = await lockPathFor(file);
      const legacy = await legacyLockPathFor(file);
      for (const path of [lock, `${lock}.takeover`, legacy, `${legacy}.takeover`]) await rm(path, { force: true });
    }
  });

  /** The three files sorted by the path of their lock, the order the locks must be taken in. */
  const byLock = async (): Promise<{ file: string; lock: string }[]> =>
    (await Promise.all(files().map(async (file) => ({ file, lock: await lockPathFor(file) })))).sort((x, y) => (x.lock < y.lock ? -1 : 1));

  it('withFileLocks takes every lock in lock-path order and releases them', async () => {
    const sorted = await byLock();
    // The middle lock is busy for a while: by then the first must be taken and the last not yet.
    await writeFile(sorted[1].lock, 'busy for now');
    const paths = [...sorted.map((entry) => entry.file)].reverse();
    const run = withFileLocks(
      paths,
      async (held) => [await held(), ...(await Promise.all(sorted.map((entry) => readFile(entry.lock, 'utf8'))))],
      { waitMs: 5000, staleMs: 60_000, heartbeatMs: 20 },
    );
    // Poll for the first lock rather than sleep a fixed time: a slow runner may take longer to get there.
    for (let tries = 0; tries < 250 && !(await exists(sorted[0].lock)); tries += 1) await new Promise((done) => setTimeout(done, 20));
    expect(await exists(sorted[0].lock)).toBe(true);
    expect(await exists(sorted[2].lock)).toBe(false);
    await rm(sorted[1].lock);

    const during = (await run) as unknown[];
    expect(during[0]).toBe(true);
    expect(during.slice(1)).toEqual(sorted.map(() => expect.stringMatching(/^[0-9a-f]{32}$/)));
    for (const entry of sorted) expect(await exists(entry.lock)).toBe(false);
  });

  it('withFileLocks takes a file named through a symlinked folder once, as the same lock', async () => {
    await writeFile(join(dir, 'a.json'), '{}');
    // A junction needs no privilege on Windows; elsewhere the type is ignored.
    await symlink(dir, join(dir, 'alias'), 'junction');
    const twice = [join(dir, 'a.json'), join(dir, 'alias', 'a.json')];
    expect(await lockPathFor(twice[1]!)).toBe(await lockPathFor(twice[0]!));
    // Taken twice, the second would wait for the first and the call would answer BUSY.
    expect(await withFileLocks(twice, async (held) => held(), { waitMs: 200, staleMs: 60_000 })).toBe(true);
    expect(await exists(await lockPathFor(twice[0]!))).toBe(false);
  });

  it('withFileLocks returns BUSY when one lock is held elsewhere, and releases the ones it took', async () => {
    const sorted = await byLock();
    await writeFile(sorted[2].lock, 'held elsewhere');
    let ran = false;
    const result = await withFileLocks(
      files(),
      async () => {
        ran = true;
      },
      { waitMs: 60, staleMs: 60_000 },
    );
    expect(result).toBe(BUSY);
    expect(ran).toBe(false);
    expect(await exists(sorted[0].lock)).toBe(false);
    expect(await exists(sorted[1].lock)).toBe(false);
    expect(await readFile(sorted[2].lock, 'utf8')).toBe('held elsewhere');
  });

  it('withFileLocks held() is false once any lock was taken over', async () => {
    const sorted = await byLock();
    const result = await withFileLocks(files(), async (held) => {
      const before = await held();
      await writeFile(sorted[1].lock, 'a waiter took it over');

      return [before, await held()];
    });
    expect(result).toEqual([true, false]);
    // Not this run's token: left alone by the release, while the others are gone.
    expect(await readFile(sorted[1].lock, 'utf8')).toBe('a waiter took it over');
    expect(await exists(sorted[0].lock)).toBe(false);
    expect(await exists(sorted[2].lock)).toBe(false);
  });
});

describe('lockFolder', () => {
  it.skipIf(process.platform === 'win32')('is this user\'s own folder, closed to others, and holds the locks', async () => {
    const folder = await lockFolder(dir);
    expect(folder).toBe(join(dir, `translify-${process.getuid?.()}`));
    expect((await stat(folder)).mode & 0o777).toBe(0o700);
    expect(await lockFolder(dir)).toBe(folder);
    expect((await lockPathFor(join(dir, 'en.json'))).startsWith(`${await lockFolder()}`)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('a folder of that name that belongs to someone else, or is not a folder, sends the locks to the cache folder', async () => {
    const fallback = join(dir, 'cache', 'translify', 'locks');
    // Owned by this user, so not by uid 12345: to that user both folders are someone else's, and nothing is trusted.
    await mkdir(join(dir, 'translify-12345'));
    await expect(lockFolder(dir, 12345, join(dir, 'also-not-theirs'))).rejects.toThrow(/not a folder owned by this user/);
    await writeFile(join(dir, `translify-${process.getuid?.()}`), 'a file, not a folder');
    expect(await lockFolder(dir, process.getuid?.() ?? null, fallback)).toBe(fallback);
    expect((await stat(fallback)).mode & 0o777).toBe(0o700);
  });

  it('a passing error from the temp folder is not a reason to lock somewhere else', async () => {
    // A base that cannot exist: mkdir fails with ENOENT below a file... use a NUL byte, which every platform refuses outright.
    await expect(lockFolder(join(dir, 'bad\0name'), null, join(dir, 'fallback'))).rejects.toBeDefined();
    await expect(stat(join(dir, 'fallback'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(process.platform === 'win32')('closes a folder of its own that was left open to others', async () => {
    const folder = join(dir, `translify-${process.getuid?.()}`);
    await mkdir(folder);
    await chmod(folder, 0o777);
    expect(await lockFolder(dir)).toBe(folder);
    expect((await stat(folder)).mode & 0o777).toBe(0o700);
  });

  it('without a uid (Windows) the folder has a fixed name', async () => {
    expect(await lockFolder(dir, null)).toBe(join(dir, 'translify-locks'));
  });
});

describe('cacheLockFolder', () => {
  it('follows XDG_CACHE_HOME when absolute, LOCALAPPDATA on Windows, else ~/.cache', () => {
    expect(cacheLockFolder({ XDG_CACHE_HOME: join(dir, 'xdg') }, 'linux')).toBe(join(dir, 'xdg', 'translify', 'locks'));
    expect(cacheLockFolder({ XDG_CACHE_HOME: 'relative' }, 'linux')).toMatch(/[\\/]\.cache[\\/]translify[\\/]locks$/);
    expect(cacheLockFolder({ LOCALAPPDATA: join(dir, 'local') }, 'win32')).toBe(join(dir, 'local', 'translify', 'locks'));
    expect(cacheLockFolder({ LOCALAPPDATA: join(dir, 'local') }, 'linux')).toMatch(/[\\/]\.cache[\\/]translify[\\/]locks$/);
  });
});

describe('the lock CLI 0.13.4 used', () => {
  // These write into the real temp folder, where 0.13.4 kept its lock: never leave one behind, pass or fail.
  afterEach(async () => {
    const legacy = await legacyLockPathFor(join(dir, 'en.json'));
    await rm(legacy, { recursive: true, force: true });
    await rm(`${legacy}.takeover`, { force: true });
  });

  it('is held alongside the new one, so an older CLI waits; both are gone afterwards', async () => {
    const file = join(dir, 'en.json');
    const legacy = await legacyLockPathFor(file);
    const lock = await lockPathFor(file);
    expect(legacy).not.toBe(lock);
    const during = await withFileLock(file, async (held) => [await readFile(legacy, 'utf8'), await readFile(lock, 'utf8'), await held()]);
    expect(during).toEqual([expect.stringMatching(/^[0-9a-f]{32}$/), expect.stringMatching(/^[0-9a-f]{32}$/), true]);
    expect((during as string[])[0]).toBe((during as string[])[1]);
    await expect(readFile(legacy)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a live one held by an older CLI makes this version wait and give up BUSY, releasing its own lock', async () => {
    const file = join(dir, 'en.json');
    const legacy = await legacyLockPathFor(file);
    await writeFile(legacy, 'older cli');
    try {
      expect(await withFileLock(file, async () => 'ran', { waitMs: 60, staleMs: 60_000 })).toBe(BUSY);
      expect(await readFile(legacy, 'utf8')).toBe('older cli');
      await expect(readFile(await lockPathFor(file))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(legacy, { force: true });
    }
  });

  it('a dead one is taken over; one that cannot be used at all does not stop this version', async () => {
    const file = join(dir, 'en.json');
    const legacy = await legacyLockPathFor(file);
    await writeFile(legacy, 'dead');
    const old = new Date(Date.now() - 60_000);
    await utimes(legacy, old, old);
    expect(await withFileLock(file, async () => 'ran', { waitMs: 1000, staleMs: 500 })).toBe('ran');
    await expect(readFile(legacy)).rejects.toMatchObject({ code: 'ENOENT' });

    // A folder where the lock file should be: creating and reading it both fail.
    await mkdir(legacy);
    try {
      expect(await withFileLock(file, async (held) => held(), { waitMs: 1000, staleMs: 500 })).toBe(true);
    } finally {
      await rm(legacy, { recursive: true, force: true });
    }
  });

  it('waiting for an older CLI does not let this run\'s own lock grow stale', async () => {
    const file = join(dir, 'en.json');
    const legacy = await legacyLockPathFor(file);
    const lock = await lockPathFor(file);
    await writeFile(legacy, 'older cli');
    // The older CLI lets go after 150 ms, longer than the stale limit used here.
    setTimeout(() => void rm(legacy, { force: true }), 150);
    const age = await withFileLock(file, async () => Date.now() - (await stat(lock)).mtimeMs, { waitMs: 2000, staleMs: 100 });
    expect(age).toBeLessThan(100);
  });

  it('the older CLI\'s lock is refreshed while held, like the own one', async () => {
    const file = join(dir, 'en.json');
    const legacy = await legacyLockPathFor(file);
    const old = new Date(Date.now() - 60_000);
    const mtimes = await withFileLock(
      file,
      async () => {
        await utimes(legacy, old, old);
        const before = (await stat(legacy)).mtimeMs;
        await new Promise((done) => setTimeout(done, 200));

        return [before, (await stat(legacy)).mtimeMs];
      },
      { waitMs: 1000, staleMs: 500, heartbeatMs: 20 },
    );
    expect((mtimes as number[])[1]).toBeGreaterThan((mtimes as number[])[0]!);
  });

  it('losing it to an older CLI while stalled counts as losing the lock', async () => {
    const file = join(dir, 'en.json');
    const legacy = await legacyLockPathFor(file);
    const result = await withFileLock(file, async (held) => {
      await writeFile(legacy, 'older cli took over');

      return held();
    });
    expect(result).toBe(false);
    // Not this run's token any more, so the release leaves it alone.
    expect(await readFile(legacy, 'utf8')).toBe('older cli took over');
    await rm(legacy, { force: true });
  });
});
