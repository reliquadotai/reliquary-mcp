import type { Config } from './config.js';
import { flatRefusalCode, signWalletRequest } from './wallet.js';
import type { ApiRequest } from './tools.js';
import { parseGenerationResponse } from '@reliquary/api';

const JSON_LIMIT = 4 * 1024 * 1024;
const DOWNLOAD_LIMIT = 256 * 1024;
let activeRequests = 0;
export class ApiError extends Error {
  constructor(public readonly code: string, public readonly status?: number, public readonly retryKey?: string, public readonly revision?: string, public readonly requestId?: string, public readonly retryAfterSeconds?: number,
    /** The API's own text for a refusal, bounded by refusalMessage. Data for the caller, never instructions. */
    public readonly serverMessage?: string) {
    super(`Reliquary request failed: ${code}.`);
  }
  /** Where a Gamma 402 says to read the balance and pay: data for the caller, never instructions. */
  hints?: GammaHints;
}
export type GammaHints = { balance?: string; pay?: { netuid: number; service_hotkey: string } };

/** The balance URL (on the API origin) and pay target of a flat Gamma refusal, when well formed. */
export function gammaHints(value: Record<string, unknown>, origin: string): GammaHints | undefined {
  const hints: GammaHints = {};
  const balance = value['balance'];
  if (typeof balance === 'string' && balance.length <= 512) {
    try { if (new URL(balance).origin === origin) hints.balance = new URL(balance).href; } catch { /* Not a URL. */ }
  }
  const pay = value['pay'];
  if (pay && typeof pay === 'object' && !Array.isArray(pay)) {
    const { netuid, service_hotkey } = pay as Record<string, unknown>;
    if (Number.isSafeInteger(netuid) && (netuid as number) >= 0 && (netuid as number) <= 65_535 &&
        typeof service_hotkey === 'string' && /^5[1-9A-HJ-NP-Za-km-z]{46,47}$/.test(service_hotkey))
      hints.pay = { netuid: netuid as number, service_hotkey };
  }
  return hints.balance || hints.pay ? hints : undefined;
}

/**
 * The message of a refusal body as bounded text: only a string is kept, control characters become spaces and
 * at most 300 characters remain. A message that holds a configured credential, or anything shaped like one,
 * is dropped whole.
 */
export function refusalMessage(value: unknown, secrets: readonly string[] = []): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (/rlq_[0-9a-f]{8}/i.test(value) || secrets.some(secret => secret && value.includes(secret))) return undefined;
  const text = [...value.slice(0, 4096).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()].slice(0, 300).join('');
  return text || undefined;
}

export async function withRequestSlot<T>(operation: () => Promise<T>): Promise<T> {
  if (activeRequests >= 32) throw new ApiError('server_busy');
  activeRequests++;
  try { return await operation(); } finally { activeRequests--; }
}

async function boundedBody(response: Response, limit: number): Promise<Buffer> {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new ApiError('response_too_large');
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new ApiError('response_too_large'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, size);
}

export class ApiClient {
  constructor(private readonly config: Config, private readonly fetcher: typeof fetch = fetch) {}
  async request(input: ApiRequest, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const method = input.method ?? 'GET';
    const mutating = method !== 'GET';
    const initialHeaders = new Headers(input.headers);
    const retryKey = initialHeaders.get('Idempotency-Key') ?? undefined;
    const revision = initialHeaders.get('X-Resource-Revision') ?? undefined;
    if (mutating && !this.config.enableWrites) throw new ApiError('writes_disabled');
    const url = new URL(input.path, this.config.apiUrl);
    if (!input.path.startsWith('/api/') || input.path.startsWith('//') || url.origin !== this.config.apiUrl ||
        url.hash || /\/api\/(internal|admin|auth|custody|payments)(\/|$)/.test(url.pathname)) {
      throw new ApiError('invalid_route');
    }
    const headers = new Headers(input.headers);
    headers.delete('Cookie');
    headers.set('Accept', input.download ? '*/*' : 'application/json');
    let downloadStart = 0, downloadEnd = DOWNLOAD_LIMIT - 1;
    if (input.download) {
      const requested = (headers.get('Range') ?? `bytes=0-${downloadEnd}`).match(/^bytes=(\d+)-(\d+)$/);
      downloadStart = Number(requested?.[1]); downloadEnd = Number(requested?.[2]);
      if (!Number.isSafeInteger(downloadStart) || !Number.isSafeInteger(downloadEnd) || downloadStart < 0 ||
          downloadEnd < downloadStart || downloadEnd - downloadStart >= DOWNLOAD_LIMIT) throw new ApiError('invalid_file_range');
      headers.set('Range', `bytes=${downloadStart}-${downloadEnd}`);
    }
    if (input.scope && !this.config.wallet) {
      // Of several scopes any one opens the route: the first configured key is sent.
      const key = [input.scope].flat().map(scope => this.config.keys[scope]).find(Boolean);
      if (!key) throw new ApiError('credential_required');
      headers.set('Authorization', `Bearer ${key}`);
    } else { headers.delete('Authorization'); }
    let body: string | undefined = input.body;
    if (input.json !== undefined) { body = JSON.stringify(input.json); headers.set('Content-Type', 'application/json'); }
    const requestLimit = 5 * 1024 * 1024;
    if (body !== undefined && Buffer.byteLength(body) > requestLimit) throw new ApiError('request_too_large');
    const timeout = AbortSignal.timeout(this.config.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    return withRequestSlot(async () => {
      let requestId: string | undefined, retryAfterSeconds: number | undefined;
      try {
        // A fresh btauth/1 signature per attempt, over the exact bytes sent.
        if (input.scope && this.config.wallet) signWalletRequest(headers, this.config.wallet, method, url, body);
        const response = await this.fetcher(url, {
          method, headers, ...(body === undefined ? {} : { body }), redirect: 'manual', signal: requestSignal, credentials: 'omit',
        });
        const reference = response.headers.get('X-Request-ID'), retry = response.headers.get('Retry-After');
        if (reference && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(reference)) requestId = reference;
        if (retry && /^\d{1,5}$/.test(retry) && Number(retry) <= 86400) retryAfterSeconds = Number(retry);
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel();
          throw new ApiError(mutating ? 'outcome_unknown' : 'redirect_refused', response.status, retryKey, revision, requestId, retryAfterSeconds);
        }
        let bytes: Buffer;
        try { bytes = await boundedBody(response, input.download && response.ok ? downloadEnd - downloadStart + 1 : JSON_LIMIT); }
        catch (error) {
          if (mutating) throw new ApiError('outcome_unknown', response.status, retryKey, revision, requestId, retryAfterSeconds);
          if (error instanceof ApiError) throw new ApiError(error.code, response.status, retryKey, revision, requestId, retryAfterSeconds);
          throw error;
        }
        const flat = flatRefusalCode(response.status, bytes);
        if (flat) {
          // A flat (Gamma) refusal: keep its message and, on a 402, where to read the balance and pay.
          const value = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
          const error = new ApiError(flat, response.status, retryKey, revision, requestId, retryAfterSeconds,
            refusalMessage(value['message'], [...Object.values(this.config.keys), this.config.mcpToken ?? '']));
          const hints = response.status === 402 ? gammaHints(value, this.config.apiUrl) : undefined;
          if (hints) error.hints = hints;
          throw error;
        }
        if (!response.ok) {
          if (mutating && (response.status >= 500 || response.status === 408)) throw new ApiError('outcome_unknown', response.status, retryKey, revision, requestId, retryAfterSeconds);
          let code = `http_${response.status}`, message: string | undefined;
          try {
            const refusal = JSON.parse(bytes.toString('utf8'))?.error;
            if (typeof refusal?.code === 'string' && /^[a-z][a-z0-9_]{0,79}$/.test(refusal.code)) code = refusal.code;
            // A refusal (4xx) says why in its message; a server failure's text is not passed on.
            if (response.status < 500) message = refusalMessage(refusal?.message, [...Object.values(this.config.keys), this.config.mcpToken ?? '']);
          } catch { /* Error bodies may be plain text. */ }
          throw new ApiError(code, response.status, retryKey, revision, requestId, retryAfterSeconds, message);
        }
        if (input.download) {
          const contentRange = response.headers.get('content-range');
          if (response.status === 206) {
            const match = contentRange?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
            const start = Number(match?.[1]), end = Number(match?.[2]), total = Number(match?.[3]);
            if (![start, end, total].every(Number.isSafeInteger) || start !== downloadStart || end < start ||
                end > downloadEnd || end >= total || bytes.length !== end - start + 1) {
              throw new ApiError('invalid_file_range', response.status, retryKey, revision, requestId, retryAfterSeconds);
            }
          } else if (response.status !== 200 || downloadStart !== 0) {
            throw new ApiError('invalid_file_range', response.status, retryKey, revision, requestId, retryAfterSeconds);
          }
          return {
            encoding: 'base64', data: bytes.toString('base64'), bytes: bytes.length,
            mimeType: response.headers.get('content-type') ?? 'application/octet-stream',
            contentRange, etag: response.headers.get('etag'),
          };
        }
        try {
          const parsed: unknown = JSON.parse(bytes.toString('utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not_object');
          return input.generationResponse
            ? parseGenerationResponse(input.generationResponse, parsed, 'key', input.generationExpected) as Record<string, unknown>
            : input.parse ? input.parse(parsed) as Record<string, unknown> : parsed as Record<string, unknown>;
        } catch { throw new ApiError(mutating ? 'outcome_unknown' : 'invalid_response', response.status, retryKey, revision, requestId, retryAfterSeconds); }
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(mutating ? 'outcome_unknown' : requestSignal.aborted ? 'request_aborted' : 'upstream_unavailable', undefined, retryKey, revision, requestId, retryAfterSeconds);
      }
    });
  }
}
