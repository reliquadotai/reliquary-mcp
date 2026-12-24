#!/usr/bin/env node
// Checkpoint watch: a reference bot for the Reliquary Evaluations API.
//
// Each pass it reads which model revision a source points at (a Hugging Face ref, or a field of a
// JSON manifest). When the revision is new it asks for a quote, orders the evaluation if the quoted
// price fits the spending limits, follows it to delivery and compares the scores with the previous
// checkpoint's. One evaluation at a time; a revision is evaluated once per evaluation setting.
//
//   export RELIQUARY_EVALUATIONS_KEY=rlq_...        (an evaluations:write key)
//   node checkpoint-watch.mjs tick --config watch.json            one pass, for cron or CI
//   node checkpoint-watch.mjs tick --config watch.json --dry-run  quote only, nothing is ordered
//   node checkpoint-watch.mjs run  --config watch.json --interval 300
//
// No dependencies; Node.js 22 or later. README.md describes the configuration and the state file.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const USER_AGENT = 'reliquary-checkpoint-watch/0.1';
const TIMEOUT_MS = 30_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const REVISION = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/;
const TERMINAL = new Set(['delivered', 'cancelled', 'failed']);
// Refusals that place nothing and can clear by themselves: the same order is sent again later.
const WAIT = new Set(['insufficient_balance', 'order_limit', 'evaluations_unavailable']);

/** The next pass tries again: a timeout, a network error, 408, 429 or a server error. */
export class RetryLater extends Error {}
/** A person has to change something: the configuration, the key or the account's access. */
export class Stop extends Error {}

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const enc = encodeURIComponent;
const round6 = (usd) => Math.round(usd * 1e6) / 1e6;
const iso = (ms) => new Date(ms).toISOString();
const canonical = (value) =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, canonical(value[key])]),
        )
      : value;

// ---- Configuration ------------------------------------------------------------------------------

const localHost = (url) => ['localhost', '127.0.0.1'].includes(url.hostname);
function httpsUrl(value, name) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Stop('config: ' + name + ' is not a URL');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && localHost(url)))
    throw new Stop('config: ' + name + ' must use https');
  return url;
}

/** Validates a configuration object; relative paths resolve against baseDir. */
export function parseConfig(raw, baseDir = '.', env = {}) {
  const fail = (message) => {
    throw new Stop('config: ' + message);
  };
  const int = (value, name, min, max) =>
    Number.isInteger(value) && value >= min && value <= max
      ? value
      : fail(name + ' must be an integer from ' + min + ' to ' + max);
  if (!raw || typeof raw !== 'object') fail('expected a JSON object');
  const api = httpsUrl(raw.api ?? env.RELIQUARY_API_URL ?? 'https://api.reliqua.ai', 'api').origin;

  const w = raw.watch ?? fail('watch is required');
  let watch;
  if (w.kind === 'huggingface') {
    if (!REPO.test(w.repo ?? '')) fail('watch.repo must be "owner/name"');
    const ref = w.ref ?? 'main';
    if (typeof ref !== 'string' || !/^[\w./-]{1,200}$/.test(ref)) fail('watch.ref is not a ref name');
    watch = { kind: 'huggingface', repo: w.repo, ref };
  } else if (w.kind === 'manifest') {
    const url = httpsUrl(w.url, 'watch.url').href;
    if (typeof w.revision_path !== 'string' || !w.revision_path) fail('watch.revision_path is required');
    if (w.repo !== undefined && !REPO.test(w.repo)) fail('watch.repo must be "owner/name"');
    if (w.repo === undefined && (typeof w.repo_path !== 'string' || !w.repo_path))
      fail('a manifest watch needs repo or repo_path');
    watch = { kind: 'manifest', url, revision_path: w.revision_path, repo: w.repo, repo_path: w.repo_path };
  } else fail('watch.kind must be "huggingface" or "manifest"');

  const e = raw.evaluation ?? fail('evaluation is required');
  if (!Array.isArray(e.envs) || e.envs.length < 1 || e.envs.length > 8) fail('evaluation.envs needs 1 to 8 entries');
  const envs = e.envs.map((item, i) => {
    const at = 'evaluation.envs[' + i + ']';
    if (typeof item?.env !== 'string' || !item.env) fail(at + '.env is required');
    // Scores are only comparable on the same frozen set, so the set is always named.
    if (typeof item.set_id !== 'string' || !item.set_id) fail(at + '.set_id is required');
    return {
      env: item.env,
      set_id: item.set_id,
      problems: int(item.problems, at + '.problems', 1, 5000),
      samples: int(item.samples, at + '.samples', 1, 64),
    };
  });
  const evaluation = {
    envs,
    max_new_tokens: int(e.max_new_tokens, 'evaluation.max_new_tokens', 16, 131072),
    thinking: e.thinking === undefined ? false : e.thinking,
    ...(e.sampling === undefined ? {} : { sampling: e.sampling }),
    ...(e.mode === undefined ? {} : { mode: e.mode }),
  };
  if (typeof evaluation.thinking !== 'boolean') fail('evaluation.thinking must be true or false');
  if (e.sampling !== undefined && (typeof e.sampling !== 'object' || e.sampling === null))
    fail('evaluation.sampling must be an object');

  // No default: a bot that orders without a ceiling is a configuration mistake.
  const usd = (value, name) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fail(name + ' must be a positive number');
  const limits = {
    max_usd_per_order: usd(raw.limits?.max_usd_per_order, 'limits.max_usd_per_order'),
    max_usd_per_day: usd(raw.limits?.max_usd_per_day, 'limits.max_usd_per_day'),
  };
  return {
    api,
    watch,
    evaluation,
    limits,
    state: resolve(baseDir, raw.state ?? 'checkpoint-watch.state.json'),
    reports: resolve(baseDir, raw.reports ?? 'reports'),
  };
}

export const configHash = (evaluation) => sha256(JSON.stringify(canonical(evaluation)));

// ---- The watched source: no key is ever sent here ----------------------------------------------

async function readJson(fetchFn, url) {
  let response;
  try {
    response = await fetchFn(url, {
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new RetryLater('watch: ' + url + ': ' + error.message);
  }
  if (response.status === 408 || response.status === 429 || response.status >= 500)
    throw new RetryLater('watch: ' + url + ' answered ' + response.status);
  if (!response.ok) throw new Stop('watch: ' + url + ' answered ' + response.status);
  try {
    return await response.json();
  } catch {
    throw new RetryLater('watch: ' + url + ' did not answer JSON');
  }
}

const at = (value, path) => path.split('.').reduce((v, key) => (v == null ? undefined : v[key]), value);

/** The repository and full commit the source points at now. */
export async function resolveTarget(watch, fetchFn) {
  let repo = watch.repo;
  let revision;
  if (watch.kind === 'huggingface') {
    const info = await readJson(fetchFn, 'https://huggingface.co/api/models/' + watch.repo + '/revision/' + enc(watch.ref));
    revision = info?.sha;
  } else {
    const manifest = await readJson(fetchFn, watch.url);
    revision = at(manifest, watch.revision_path);
    if (repo === undefined) repo = at(manifest, watch.repo_path);
  }
  if (typeof repo !== 'string' || !REPO.test(repo)) throw new Stop('watch: the source names no "owner/name" repository');
  if (typeof revision !== 'string' || !REVISION.test(revision))
    throw new Stop('watch: the source names no full 40-character commit');
  return { repo, revision };
}

// ---- The API: the key goes to the configured origin only ---------------------------------------

function createApi(api, key, fetchFn) {
  const send = async (method, path, { body, headers } = {}) => {
    let response;
    try {
      response = await fetchFn(api + path, {
        method,
        headers: {
          authorization: 'Bearer ' + key,
          accept: 'application/json',
          'user-agent': USER_AGENT,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new RetryLater(method + ' ' + path + ': ' + error.message);
    }
    if (response.status === 408 || response.status === 429 || response.status >= 500)
      throw new RetryLater(method + ' ' + path + ' answered ' + response.status);
    return response;
  };
  return {
    async json(method, path, options) {
      const response = await send(method, path, options);
      const json = await response.json().catch(() => null);
      const code = json?.error?.code ?? null;
      if (response.status === 401 || response.status === 403)
        throw new Stop(method + ' ' + path + ' answered ' + response.status + (code ? ' ' + code : ''));
      return { status: response.status, json, code };
    },
    async bytes(path) {
      const response = await send('GET', path);
      if (!response.ok) throw new Error('answered ' + response.status);
      return Buffer.from(await response.arrayBuffer());
    },
  };
}

// ---- State ---------------------------------------------------------------------------------------

const emptyState = () => ({ version: 1, baseline: null, pending: null, deferred: null, orders: [], handled: {} });

export async function loadState(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return emptyState();
    throw error;
  }
  const state = JSON.parse(text);
  if (state?.version !== 1) throw new Stop('state: ' + path + ' is not a version 1 state file');
  return { ...emptyState(), ...state };
}

async function saveState(path, state) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path + '.tmp', JSON.stringify(state, null, 2) + '\n');
  await rename(path + '.tmp', path);
}

/** What the orders of the last 24 hours cost: the final charge once known, else the reservation. */
export const spentSince = (state, since) =>
  round6(
    state.orders
      .filter((order) => Date.parse(order.placed_at) >= since)
      .reduce((sum, order) => sum + (order.charged_usd ?? order.price_usd), 0),
  );

// ---- Comparison ----------------------------------------------------------------------------------

/**
 * One row per environment of the new summary. "regressed" and "improved" mean the two 95 %
 * intervals of pass@1 do not overlap; everything else is "no clear change".
 */
export function compare(previous, current) {
  return Object.entries(current?.envs ?? {}).map(([env, now]) => {
    const before = previous?.envs?.[env];
    const a = before?.['pass@1'];
    const b = now?.['pass@1'];
    if (typeof a?.value !== 'number' || typeof b?.value !== 'number')
      return { env, previous: a ?? null, current: b ?? null, delta: null, verdict: 'no previous score' };
    let verdict = 'no clear change';
    if (!Array.isArray(a.ci95) || !Array.isArray(b.ci95)) verdict = 'no interval';
    else if (b.ci95[1] < a.ci95[0]) verdict = 'regressed';
    else if (b.ci95[0] > a.ci95[1]) verdict = 'improved';
    return { env, previous: a, current: b, delta: b.value - a.value, verdict };
  });
}

const pct = (value) => (typeof value === 'number' ? (value * 100).toFixed(1) + ' %' : 'n/a');
const score = (s) =>
  s && typeof s.value === 'number'
    ? pct(s.value) + (Array.isArray(s.ci95) ? ' (' + pct(s.ci95[0]) + ' to ' + pct(s.ci95[1]) + ')' : '')
    : 'n/a';
const short = (revision) => revision.slice(0, 12);

function renderReport({ pending, evaluation, baseline, comparison, notCompared, kept }) {
  const complete = evaluation.complete === true;
  const charged = round6(Number(evaluation.price_usd) - Number(evaluation.refunded_usd ?? 0));
  const lines = [
    '# ' + pending.repo + ' @ ' + short(pending.revision),
    '',
    '- Evaluation `' + evaluation.id + '`: delivered, ' + (complete ? 'complete report' : '**incomplete report**'),
    '- Charged $' + charged + ' of $' + evaluation.price_usd + ' reserved',
    '- Revision `' + pending.revision + '`',
  ];
  if (baseline)
    lines.push('- Previous checkpoint: `' + baseline.repo + ' @ ' + short(baseline.revision) + '` (evaluation `' + baseline.evaluation_id + '`)');
  lines.push('');
  if (comparison) {
    lines.push('| Set | Previous pass@1 | This checkpoint | Change | Reading |', '| --- | --- | --- | --- | --- |');
    for (const row of comparison)
      lines.push(
        '| ' + [row.env, score(row.previous), score(row.current),
          row.delta === null ? 'n/a' : (row.delta >= 0 ? '+' : '') + (row.delta * 100).toFixed(1) + ' pts', row.verdict].join(' | ') + ' |',
      );
    lines.push('', '"regressed" and "improved" mean the two 95 % intervals do not overlap.');
  } else {
    lines.push('Not compared: ' + notCompared + '.', '', '| Set | pass@1 | Rows graded |', '| --- | --- | --- |');
    for (const [env, s] of Object.entries(evaluation.summary?.envs ?? {}))
      lines.push('| ' + env + ' | ' + score(s?.['pass@1']) + ' | ' + (s?.graded_rows ?? '?') + ' of ' + (s?.expected_rows ?? '?') + ' |');
  }
  if (kept.length) lines.push('', 'Files kept beside this report: ' + kept.join(', ') + '.');
  return lines.join('\n') + '\n';
}

// ---- One pass ------------------------------------------------------------------------------------

/**
 * One pass. deps: key (required), fetch, now, log, dryRun. Returns {events, regressed}; throws Stop
 * when a person has to act. A RetryLater is caught here: the state is saved and the next pass
 * carries on from it.
 */
export async function tick(config, deps = {}) {
  if (!deps.key) throw new Stop('RELIQUARY_EVALUATIONS_KEY is not set');
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? Date.now;
  const dryRun = deps.dryRun === true;
  const api = createApi(config.api, deps.key, fetchFn);
  const state = await loadState(config.state);
  const out = { events: [], regressed: false };
  const note = (event, detail = {}) => {
    out.events.push({ event, ...detail });
    deps.log?.(event, detail);
  };
  const save = () => (dryRun ? undefined : saveState(config.state, state));
  const hash = configHash(config.evaluation);
  const ctx = { config, state, api, note, now, out };

  try {
    if (state.pending) {
      if (dryRun) return (note('pending', { revision: state.pending.revision, evaluation_id: state.pending.evaluation_id }), out);
      const step = await advance(ctx, false);
      await save();
      if (step === 'waiting') return out; // one evaluation at a time
    }

    const target = await resolveTarget(config.watch, fetchFn);
    const handledKey = target.repo + '@' + target.revision + '#' + hash.slice(0, 16);
    if (state.pending) {
      // A refused order (nothing placed, nothing reserved) for this checkpoint or an older one.
      if (state.pending.handled_key === handledKey) return out;
      note('superseded', { revision: state.pending.revision });
      state.pending = null;
    }
    if (state.handled[handledKey]) return (note('idle', { revision: target.revision }), out);
    const d = state.deferred;
    if (d && d.handled_key === handledKey && Date.parse(d.retry_after) > now() &&
      d.max_usd_per_order === config.limits.max_usd_per_order && d.max_usd_per_day === config.limits.max_usd_per_day)
      return (note('deferred', { revision: target.revision, reason: d.reason, retry_after: d.retry_after }), out);

    const quote = await api.json('POST', '/api/v1/evaluations/quotes', {
      body: { model: target.repo, revision: target.revision, ...config.evaluation },
    });
    if (quote.status === 409) throw new RetryLater('quote refused for now: ' + quote.code);
    if (quote.status === 422) {
      // This revision cannot be evaluated (unsupported, private, too long): it is not asked again.
      note('refused', { revision: target.revision, code: quote.code });
      if (!dryRun) state.handled[handledKey] = { outcome: 'refused', code: quote.code, at: iso(now()) };
      return (await save(), out);
    }
    if (quote.status !== 201 && quote.status !== 200)
      throw new Stop('quote refused: ' + quote.status + ' ' + (quote.code ?? '') + ' ' + (quote.json?.error?.message ?? ''));
    const price = Number(quote.json?.price_usd);
    if (!quote.json?.quote_id || !Number.isFinite(price) || price <= 0) throw new Stop('quote: unexpected answer');

    const spent = spentSince(state, now() - DAY_MS);
    const over = price > config.limits.max_usd_per_order ? 'max_usd_per_order'
      : round6(spent + price) > config.limits.max_usd_per_day ? 'max_usd_per_day' : null;
    if (over) {
      // Not ordered. Asked again when the limits change, or after a while (prices and spend move).
      const retryAfter = iso(now() + (over === 'max_usd_per_day' ? HOUR_MS : DAY_MS));
      note('over_limit', { revision: target.revision, limit: over, price_usd: price, spent_24h_usd: spent });
      state.deferred = { handled_key: handledKey, reason: over, price_usd: price, retry_after: retryAfter, ...config.limits };
      return (await save(), out);
    }
    if (dryRun) return (note('would_order', { revision: target.revision, price_usd: price, spent_24h_usd: spent }), out);

    const tag = sha256([target.repo, target.revision, hash].join('\n'));
    state.deferred = null;
    state.pending = {
      repo: target.repo,
      revision: target.revision,
      handled_key: handledKey,
      config_hash: hash,
      quote_id: quote.json.quote_id,
      price_usd: price,
      expires_at: quote.json.expires_at ?? iso(now() + DAY_MS),
      // Derived from what is ordered, so every retry and every concurrent pass sends the same key.
      idempotency_key: 'cw-' + tag.slice(0, 48),
      client_ref: ('cw:' + target.repo).slice(0, 105) + '@' + short(target.revision) + ':' + hash.slice(0, 8),
      evaluation_id: null,
      approved_at: iso(now()),
    };
    await save(); // before the order is sent: a crash here is reconciled on the next pass
    note('approved', { revision: target.revision, price_usd: price, quote_id: quote.json.quote_id });
    await advance(ctx, true);
    await save();
    return out;
  } catch (error) {
    if (!(error instanceof RetryLater)) throw error;
    note('retry_later', { reason: error.message });
    await save();
    return out;
  }
}

/** Moves the pending order one step. Returns 'waiting', 'blocked' or 'done'. */
async function advance(ctx, fresh) {
  const { state, api, note, now } = ctx;
  const p = state.pending;
  // placed: this pass's request created it. Otherwise it existed already and is only taken over.
  const adopt = (evaluation, placed) => {
    p.evaluation_id = evaluation.id;
    delete p.blocked;
    // One ledger line per evaluation, however often it is found again.
    if (!state.orders.some((order) => order.evaluation_id === evaluation.id))
      state.orders.push({
        evaluation_id: evaluation.id,
        revision: p.revision,
        price_usd: Number(evaluation.price_usd ?? p.price_usd),
        placed_at: iso(now()),
        charged_usd: null,
      });
    note(placed ? 'ordered' : 'found', { revision: p.revision, evaluation_id: evaluation.id, price_usd: p.price_usd });
  };
  const drop = (event, detail, handled) => {
    if (handled) state.handled[p.handled_key] = { ...handled, at: iso(now()) };
    state.pending = null;
    note(event, { revision: p.revision, ...detail });
    return 'done';
  };

  if (!p.evaluation_id) {
    // The approval was saved but the order's outcome is not known: ask before sending anything.
    const known = fresh ? null : await api.json('GET', '/api/v1/evaluations?quote_id=' + enc(p.quote_id) + '&client_ref=' + enc(p.client_ref));
    if (known?.json?.evaluations?.length) adopt(known.json.evaluations[0], false);
    else {
      if (Date.parse(p.expires_at) <= now()) return drop('quote_expired', {});
      const placed = await api.json('POST', '/api/v1/evaluations', {
        body: { quote_id: p.quote_id, client_ref: p.client_ref },
        headers: { 'idempotency-key': p.idempotency_key },
      });
      if ((placed.status === 200 || placed.status === 201) && placed.json?.evaluation?.id)
        adopt(placed.json.evaluation, placed.status === 201);
      else if (WAIT.has(placed.code)) {
        p.blocked = placed.code;
        note('blocked', { revision: p.revision, reason: placed.code });
        return 'blocked';
      } else if (placed.code === 'quote_expired') return drop('quote_expired', {});
      else {
        // quote_used or idempotency_conflict: another pass may have placed it. Never a new key.
        const mine = await api.json('GET', '/api/v1/evaluations?client_ref=' + enc(p.client_ref));
        const matches = mine.json?.evaluations ?? [];
        if (matches.length === 1) adopt(matches[0], false);
        else return drop('order_refused', { code: placed.code ?? String(placed.status) }, { outcome: 'order_refused', code: placed.code ?? String(placed.status) });
      }
    }
  }

  const view = await api.json('GET', '/api/v1/evaluations/' + enc(p.evaluation_id));
  const evaluation = view.json?.evaluation;
  if (view.status === 404) return drop('lost', { evaluation_id: p.evaluation_id }, { outcome: 'lost', evaluation_id: p.evaluation_id });
  if (!evaluation) throw new RetryLater('GET evaluation: unexpected answer ' + view.status);
  if (!TERMINAL.has(evaluation.status)) {
    note('waiting', { revision: p.revision, evaluation_id: evaluation.id, status: evaluation.status });
    return 'waiting';
  }
  const order = state.orders.find((item) => item.evaluation_id === evaluation.id);
  if (order) order.charged_usd = round6(Number(evaluation.price_usd) - Number(evaluation.refunded_usd ?? 0));
  if (evaluation.status !== 'delivered')
    return drop(evaluation.status, { evaluation_id: evaluation.id, reason: evaluation.status_reason },
      { outcome: evaluation.status, reason: evaluation.status_reason ?? null, evaluation_id: evaluation.id });
  return deliver(ctx, evaluation);
}

async function deliver(ctx, evaluation) {
  const { config, state, api, note, now, out } = ctx;
  const p = state.pending;
  const complete = evaluation.complete === true;
  const folder = join(config.reports, p.revision);
  await mkdir(folder, { recursive: true });

  // The receipts. report.json comes with a SHA-256 and is kept only if it matches; manifest.json
  // is the list of digests and the service states none for it, which the report says.
  const kept = [];
  for (const name of ['report.json', 'manifest.json']) {
    const file = (evaluation.files ?? []).find((item) => item.name === name);
    if (!file) continue;
    try {
      const bytes = await api.bytes('/api/v1/evaluations/' + enc(evaluation.id) + '/files/' + enc(name));
      if (file.sha256 && sha256(bytes) !== file.sha256) throw new Error('its SHA-256 does not match');
      await writeFile(join(folder, name), bytes);
      kept.push('`' + name + '` (' + (file.sha256 ? 'SHA-256 checked' : 'no digest stated by the service') + ')');
    } catch (error) {
      note('file_skipped', { name, reason: error.message });
    }
  }

  const baseline = state.baseline;
  let comparison = null;
  let notCompared = null;
  if (!baseline) notCompared = 'this is the first checkpoint evaluated';
  else if (baseline.evaluation_id === evaluation.id) notCompared = 'this evaluation is already the reference';
  else if (baseline.config_hash !== p.config_hash) notCompared = 'the evaluation settings changed since the previous checkpoint';
  else if (!complete) notCompared = 'this report is incomplete, so its scores are not final';
  else comparison = compare(baseline.summary, evaluation.summary);
  out.regressed = comparison?.some((row) => row.verdict === 'regressed') ?? false;

  const report = join(folder, 'comparison.md');
  await writeFile(report, renderReport({ pending: p, evaluation, baseline, comparison, notCompared, kept }));
  await writeFile(join(folder, 'comparison.json'),
    JSON.stringify({ repo: p.repo, revision: p.revision, evaluation_id: evaluation.id, complete, summary: evaluation.summary ?? null,
      previous: baseline ? { repo: baseline.repo, revision: baseline.revision, evaluation_id: baseline.evaluation_id } : null,
      comparison, not_compared: notCompared }, null, 2) + '\n');

  // Only a complete report becomes the reference for the next checkpoint.
  if (complete)
    state.baseline = { repo: p.repo, revision: p.revision, evaluation_id: evaluation.id, config_hash: p.config_hash,
      summary: evaluation.summary ?? null, delivered_at: evaluation.finished_at ?? iso(now()) };
  state.handled[p.handled_key] = { outcome: 'delivered', complete, evaluation_id: evaluation.id, at: iso(now()) };
  state.pending = null;
  note('delivered', { revision: p.revision, evaluation_id: evaluation.id, complete, regressed: out.regressed, report });
  return 'done';
}

// ---- Command line --------------------------------------------------------------------------------

const USAGE = 'usage: checkpoint-watch.mjs <tick|run> --config <file> [--dry-run] [--interval <seconds>] [--fail-on-regression]';

async function main(argv) {
  const [command, ...rest] = argv;
  const flag = (name) => rest.includes(name);
  const value = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  if (!['tick', 'run'].includes(command) || !value('--config')) {
    console.error(USAGE);
    return 64;
  }
  const path = resolve(value('--config'));
  const config = parseConfig(JSON.parse(await readFile(path, 'utf8')), dirname(path), process.env);
  const deps = {
    key: process.env.RELIQUARY_EVALUATIONS_KEY,
    dryRun: flag('--dry-run'),
    log: (event, detail) => console.log(new Date().toISOString() + ' ' + event + ' ' + JSON.stringify(detail)),
  };
  if (command === 'tick') {
    const result = await tick(config, deps);
    return result.regressed && flag('--fail-on-regression') ? 2 : 0;
  }
  const seconds = Number(value('--interval') ?? 300);
  if (!Number.isFinite(seconds) || seconds < 60) throw new Stop('--interval must be at least 60 seconds');
  for (;;) {
    await tick(config, deps);
    await new Promise((done) => setTimeout(done, seconds * 1000));
  }
}

// Run only when this file is the program; importing it (tests, your own code) runs nothing.
const isProgram = () => {
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false; // argv[1] is not a file: the module was imported
  }
};
if (isProgram())
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Stop ? 'stopped: ' + error.message : error);
      process.exit(1);
    },
  );
