import { safeText } from './safe-text.js';
import { CliError, EXIT, ONLY_APPROVED_NEEDS_WORKING, type ExitCode } from './errors.js';
import { USER_AGENT } from './version.js';

interface ErrorBody {
  code?: string;
  message?: string | string[];
  [extra: string]: unknown;
}

const NOT_JSON: unique symbol = Symbol('notJson');
/** How many times a 429 is waited out and the request sent again before giving up. */
export const MAX_RETRIES: number = 3;
const MAX_WAIT_MS: number = 60_000;
/** One request, not the whole command: a stalled server must not hang CI forever. */
export const REQUEST_TIMEOUT_MS: number = 180_000;
const UPGRADE: string =
  'npm i -g @chesterbrains/translify-cli@latest, or for the standalone binary: curl -fsSL https://github.com/chesterbrains/translify-cli/releases/latest/download/install.sh | sh';
const sleep = async (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Exit code by the body's `code` first; the status only decides for a code we do not know. */
export const CODE_EXIT: Record<string, ExitCode> = {
  VALIDATION_FAILED: EXIT.failed,
  LOCALE_NOT_FOUND: EXIT.failed,
  NAMESPACE_NOT_FOUND: EXIT.failed,
  JSON_STYLE_REQUIRES_JSON: EXIT.failed,
  BAD_REQUEST: EXIT.failed,
  ENVIRONMENT_NOT_FOUND: EXIT.failed,
  ENVIRONMENT_ARCHIVED: EXIT.failed,
  PROJECT_ARCHIVED: EXIT.failed,
  SECRET_KEY_IN_URL: EXIT.failed,
  KEY_INVALID: EXIT.auth,
  KEY_REVOKED: EXIT.auth,
  KEY_WRONG_KIND: EXIT.auth,
  SCOPE_MISSING: EXIT.auth,
  QUOTA_EXCEEDED: EXIT.quota,
  INTERNAL_ERROR: EXIT.network,
  DATABASE_ERROR: EXIT.network,
  PUSH_TOO_LARGE: EXIT.network,
  CLI_TOO_OLD: EXIT.network,
  ORPHANS_CHANGED: EXIT.failed,
  TRANSACTION_CONFLICT: EXIT.network,
  RATE_LIMITED: EXIT.network,
  REVIEW_DISABLED: EXIT.failed,
  APPROVED_ONLY_REQUIRES_WORKING: EXIT.failed,
  INVALID_CELLS: EXIT.issues,
  XLIFF_DIALECT_UNSUPPORTED: EXIT.issues,
  ANDROID_UNSUPPORTED: EXIT.issues,
  STRINGS_UNSUPPORTED: EXIT.issues,
  YAML_UNSUPPORTED: EXIT.issues,
  KEY_NOT_FOUND: EXIT.failed,
  NAMESPACE_AMBIGUOUS: EXIT.failed,
  NAMESPACE_REQUIRED: EXIT.failed,
  SOURCE_REQUIRED: EXIT.failed,
  KEY_ARCHIVED: EXIT.failed,
};

const exitFor = (status: number, code: string | undefined): ExitCode => {
  const byCode: ExitCode | undefined = code === undefined ? undefined : CODE_EXIT[code];
  if (byCode !== undefined) return byCode;
  if (status === 401 || status === 403) return EXIT.auth;
  if (status === 402) return EXIT.quota;
  if (status === 413 || status === 426 || status === 429 || status >= 500) return EXIT.network;

  return EXIT.failed;
};

/** A value from the server's answer, as text that is safe to print (see `safeText`). */
const shown = (value: unknown): string => safeText(String(value));

const list = (value: unknown): string => (Array.isArray(value) ? value.map(shown).join(', ') : shown(value));

const validationLines = (errors: unknown): string => {
  if (!Array.isArray(errors) || errors.length === 0) return '';

  return errors
    .map((raw: unknown): string => {
      const e: Record<string, unknown> = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
      const where: string = `${String(e.file ?? '?')}${e.line === undefined ? '' : `:${String(e.line)}`}`;

      // One row per line: a file name, key or reason holding a line break must not start a row of its own.
      return safeText(`${where}${e.key === undefined ? '' : ` ${String(e.key)}`}: ${String(e.reason ?? 'invalid')}`);
    })
    .join('\n');
};

const describeBody = (status: number, body: ErrorBody): string => {
  // The server's own words, shown on stderr: never let them drive the terminal.
  const text: string = safeText(Array.isArray(body.message) ? body.message.join('; ') : (body.message ?? ''));

  switch (body.code) {
    case 'KEY_INVALID':
      return 'The key was not recognised. Check TRANSLIFY_SECRET_KEY.';
    case 'KEY_REVOKED':
      return 'This key was revoked. Create a new secret key in Translify.';
    case 'KEY_WRONG_KIND':
      return 'This is not a secret key. The CLI needs an sk_ key.';
    case 'SCOPE_MISSING':
      return `This key lacks the ${shown(body.required)} scope. Create a key that has it.`;
    case 'QUOTA_EXCEEDED':
      return `Plan limit reached for ${shown(body.dimension)}: ${shown(body.current)} of ${shown(body.limit)} used.`;
    case 'PUSH_TOO_LARGE':
      return `Push too large (${shown(body.entries ?? body.bytes)} over the limit of ${shown(body.limit)}). Split it with --namespace.`;
    case 'CLI_TOO_OLD':
      return `This CLI is too old; ${shown(body.minimum)} or newer is required. Upgrade: ${UPGRADE}`;
    case 'VALIDATION_FAILED': {
      const lines: string = validationLines(body.errors);

      return lines === '' ? text || 'The push was rejected; nothing was written.' : `The push was rejected; nothing was written.\n${lines}`;
    }
    case 'LOCALE_NOT_FOUND':
      return `Unknown locale(s): ${list(body.locales)}. They are not enabled in this project.`;
    case 'NAMESPACE_NOT_FOUND':
      return `Unknown namespace(s): ${list(body.namespaces)}.`;
    case 'ORPHANS_CHANGED':
      return 'The orphans changed since the dry run (keys were added, removed, archived or restored meanwhile). Nothing was written. Run translify push --prune again to review the new list.';
    case 'REVIEW_DISABLED':
      return 'Review is off for this project, so --status draft or needs-review cannot be used. Turn on "Require review" in the project settings, or drop --status.';
    case 'APPROVED_ONLY_REQUIRES_WORKING':
      return ONLY_APPROVED_NEEDS_WORKING;
    case 'INVALID_CELLS':
      return `Publish refused: ${shown(body.total)} translation(s) with placeholder errors would go live. Nothing was published.`;
    case 'ANDROID_UNSUPPORTED':
      return `Pull refused: ${shown(body.total)} translation(s) cannot be written as Android strings.xml. Nothing was written.`;
    case 'YAML_UNSUPPORTED':
      return `Pull refused: ${shown(body.total)} translation(s) cannot be written as YAML. Nothing was written.`;
    case 'STRINGS_UNSUPPORTED':
      return `Pull refused: ${shown(body.total)} translation(s) cannot be written as iOS .strings/.stringsdict. Nothing was written.`;
    case 'XLIFF_DIALECT_UNSUPPORTED':
      return `Pull refused: ${shown(body.total)} translation(s) cannot be written as Angular XLIFF. Nothing was written.`;
    case 'TRANSACTION_CONFLICT':
      return 'The server hit a transaction conflict. Try again.';
    case 'RATE_LIMITED':
      return 'Rate limited by the server; gave up after retries. Try again shortly.';
    default:
      if (status >= 500) return `Translify server error (${status}). Try again shortly.`;
      if (status === 429) return 'Rate limited by the server; gave up after retries. Try again shortly.';

      return text || `HTTP ${status}${body.code === undefined ? '' : ` ${shown(body.code)}`}`;
  }
};

const explain = (status: number, body: ErrorBody): CliError =>
  new CliError(exitFor(status, body.code), describeBody(status, body), body, status);

/** Retry-After is delta-seconds or an HTTP date; anything else falls back to exponential backoff. Capped. */
export const retryDelayMs = (header: string | null, attempt: number, now: number = Date.now()): number => {
  let ms: number = 2 ** attempt * 1000;
  if (header !== null && header.trim() !== '') {
    const seconds: number = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) ms = seconds * 1000;
    else {
      const date: number = Date.parse(header);
      if (!Number.isNaN(date)) ms = Math.max(0, date - now);
    }
  }

  return Math.min(ms, MAX_WAIT_MS);
};

const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 200), [NOT_JSON]: true };
  }
};

/**
 * A 429 the caller handles itself (`retryRateLimit: false`). The server wrote nothing; `retryAfter` is its
 * Retry-After header, for `retryDelayMs`. The message is the one a 429 gives after the last retry.
 */
export class RateLimitedError extends CliError {
  constructor(
    base: CliError,
    readonly retryAfter: string | null,
  ) {
    super(base.exitCode, base.message, base.details, base.status);
  }
}

export interface SendOptions {
  /** False: a 429 throws `RateLimitedError` at once instead of being waited out and retried here. Default true. */
  retryRateLimit?: boolean;
}

export class Api {
  constructor(
    private readonly apiUrl: string,
    private readonly key: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async get<T>(path: string, query: Record<string, string> = {}): Promise<T> {
    const search: string = new URLSearchParams(query).toString();

    return this.send<T>(`${path}${search ? `?${search}` : ''}`, { method: 'GET' });
  }

  async post<T>(path: string, body: FormData | object): Promise<T> {
    return body instanceof FormData
      ? this.send<T>(path, { method: 'POST', body })
      : this.send<T>(path, {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
        });
  }

  async put<T>(path: string, body: object, options: SendOptions = {}): Promise<T> {
    return this.send<T>(
      path,
      {
        method: 'PUT',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      },
      options,
    );
  }

  private async send<T>(
    path: string,
    init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> },
    options: SendOptions = {},
  ): Promise<T> {
    const retryRateLimit: boolean = options.retryRateLimit !== false;
    const url: string = `${this.apiUrl.replace(/\/$/, '')}${path}`;
    const headers: Record<string, string> = {
      ...init.headers,
      authorization: `Bearer ${this.key}`,
      'user-agent': USER_AGENT,
      accept: 'application/json',
    };

    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await this.fetchImpl(url, { ...init, headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      } catch (error) {
        if (error instanceof Error && error.name === 'TimeoutError') {
          throw new CliError(EXIT.network, `Request to ${this.apiUrl} timed out after ${REQUEST_TIMEOUT_MS / 1000}s. Try again, or split the push with --namespace.`);
        }
        // The cause is dropped on purpose: it can carry the request URL or headers.
        throw new CliError(EXIT.network, `Could not reach ${this.apiUrl}. Check apiUrl and your connection.`);
      }

      if (response.status === 429 && retryRateLimit && attempt < MAX_RETRIES) {
        await sleep(retryDelayMs(response.headers.get('retry-after'), attempt));
        continue;
      }

      const text: string = await response.text();
      const body: unknown = text === '' ? {} : safeJson(text);
      if (response.ok) {
        if (typeof body === 'object' && body !== null && NOT_JSON in body) {
          throw new CliError(
            EXIT.network,
            `Unexpected non-JSON response from ${this.apiUrl}; check apiUrl in translify.json.`,
          );
        }

        return body as T;
      }

      const error: CliError = explain(response.status, (typeof body === 'object' && body !== null ? body : {}) as ErrorBody);
      if (response.status === 429 && !retryRateLimit) throw new RateLimitedError(error, response.headers.get('retry-after'));
      throw error;
    }
  }
}

/** Nest's own 404 for an unknown route has no `code`; every CLI error the server sends has one. */
export const isMissingRoute = (error: unknown): boolean => {
  if (!(error instanceof CliError) || typeof error.details !== 'object' || error.details === null) return false;
  const body = error.details as { statusCode?: unknown; code?: unknown };

  return body.statusCode === 404 && body.code === undefined;
};
