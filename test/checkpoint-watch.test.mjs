// The checkpoint-watch example against an in-process stand-in for the Evaluations API and the
// watched source. Synthetic data only; no network.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compare, parseConfig, Stop, tick } from '../examples/checkpoint-watch/checkpoint-watch.mjs';

const API = 'https://api.test';
const KEY = 'rlq_synthetic_test_key';
const ENV = 'math';
const rev = (letter) => letter.repeat(40);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refusal = (status, code) => json(status, { error: { code, message: code } });

/** The API as PARTNER_INTEGRATION describes it, plus a Hugging Face ref and a manifest. */
function world() {
  const w = {
    head: rev('a'),
    manifest: null,
    price: 2,
    clock: Date.parse('2026-01-01T00:00:00Z'),
    quotes: new Map(),
    evaluations: new Map(),
    byKey: new Map(),
    files: new Map(),
    calls: [],
    keySentElsewhere: [],
    quoteRefusal: null,
    orderRefusal: null,
    loseNextOrderAnswer: false,
    beforeOrder: null,
    failNext: null,
  };
  w.count = (prefix) => w.calls.filter((call) => call.startsWith(prefix)).length;
  w.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    w.calls.push(method + ' ' + url.host + url.pathname);
    if (url.origin !== API) {
      if (headers.has('authorization')) w.keySentElsewhere.push(url.href);
      if (url.href === 'https://huggingface.co/api/models/acme/small/revision/main') return json(200, { sha: w.head });
      if (url.href === 'https://manifest.test/head.json') return json(200, w.manifest);
      return json(404, {});
    }
    assert.equal(headers.get('authorization'), 'Bearer ' + KEY);
    if (w.failNext && w.failNext.test(method + ' ' + url.pathname)) {
      w.failNext = null;
      return refusal(503, 'unavailable');
    }
    if (method === 'POST' && url.pathname === '/api/v1/evaluations/quotes') {
      if (w.quoteRefusal) return refusal(w.quoteRefusal.status, w.quoteRefusal.code);
      const body = JSON.parse(init.body);
      const id = 'quote-' + (w.quotes.size + 1);
      w.quotes.set(id, { body, price: w.price });
      return json(201, {
        quote_id: id,
        price_usd: w.price,
        est_price_usd: w.price / 2,
        expires_at: new Date(w.clock + 86_400_000).toISOString(),
        model: { repo: body.model, revision: body.revision },
      });
    }
    if (method === 'POST' && url.pathname === '/api/v1/evaluations') {
      const body = JSON.parse(init.body);
      const key = headers.get('idempotency-key');
      assert.match(key, /^[A-Za-z0-9_-]{16,80}$/);
      assert.match(body.client_ref, /^[A-Za-z0-9][A-Za-z0-9._:/+=@-]{0,127}$/);
      if (w.beforeOrder) await w.beforeOrder({ body, key });
      if (w.orderRefusal) return refusal(w.orderRefusal.status, w.orderRefusal.code);
      let evaluation = w.byKey.get(key);
      let status = 200;
      if (evaluation && evaluation.quote_id !== body.quote_id) return refusal(409, 'idempotency_conflict');
      if (!evaluation) {
        const quote = w.quotes.get(body.quote_id);
        if (!quote) return refusal(410, 'quote_expired');
        status = 201;
        evaluation = {
          id: 'eval-' + (w.evaluations.size + 1),
          quote_id: body.quote_id,
          client_ref: body.client_ref,
          status: 'reserved',
          status_reason: null,
          price_usd: quote.price,
          refunded_usd: 0,
          complete: null,
          summary: null,
          files: [],
          model: { repo: quote.body.model, revision: quote.body.revision },
        };
        w.evaluations.set(evaluation.id, evaluation);
        w.byKey.set(key, evaluation);
      }
      if (w.loseNextOrderAnswer) {
        w.loseNextOrderAnswer = false;
        throw new TypeError('socket hang up');
      }
      return json(status, { evaluation });
    }
    if (method === 'GET' && url.pathname === '/api/v1/evaluations') {
      const q = url.searchParams;
      return json(200, {
        evaluations: [...w.evaluations.values()].filter(
          (e) => (!q.has('quote_id') || e.quote_id === q.get('quote_id')) && (!q.has('client_ref') || e.client_ref === q.get('client_ref')),
        ),
      });
    }
    const file = /^\/api\/v1\/evaluations\/([^/]+)\/files\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && file) {
      const bytes = w.files.get(file[1] + '/' + decodeURIComponent(file[2]));
      return bytes ? new Response(bytes) : refusal(404, 'not_found');
    }
    const one = /^\/api\/v1\/evaluations\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && one) {
      const evaluation = w.evaluations.get(one[1]);
      return evaluation ? json(200, { evaluation }) : refusal(404, 'not_found');
    }
    return refusal(404, 'not_found');
  };
  /** The service delivers: scores, a refund for unverified work, and the two receipts. */
  w.deliver = (id, value, ci95, { complete = true, refunded = 0.5, report } = {}) => {
    const evaluation = w.evaluations.get(id);
    const body = report ?? JSON.stringify({ schema: 'reliquary/eval-report/v2', eval_id: id, complete });
    w.files.set(id + '/report.json', body);
    w.files.set(id + '/manifest.json', '{}');
    Object.assign(evaluation, {
      status: 'delivered',
      status_reason: complete ? null : 'report_incomplete',
      complete,
      refunded_usd: refunded,
      finished_at: new Date(w.clock).toISOString(),
      summary: {
        complete,
        envs: { [ENV]: { n_problems: 10, samples: 2, expected_rows: 20, graded_rows: complete ? 20 : 12, 'pass@1': { value, ci95 }, complete } },
      },
      files: [
        // As the service does: manifest.json lists the digests and has none of its own.
        { name: 'manifest.json', size: 2, sha256: null, url: '/api/v1/evaluations/' + id + '/files/manifest.json' },
        { name: 'report.json', size: body.length, sha256: sha256(JSON.stringify({ schema: 'reliquary/eval-report/v2', eval_id: id, complete })), url: '/api/v1/evaluations/' + id + '/files/report.json' },
      ],
    });
  };
  return w;
}

async function bot(t, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'checkpoint-watch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const w = world();
  const raw = {
    api: API,
    watch: { kind: 'huggingface', repo: 'acme/small' },
    evaluation: { envs: [{ env: ENV, set_id: 'math-heldout-v1', problems: 10, samples: 2 }], max_new_tokens: 512 },
    limits: { max_usd_per_order: 5, max_usd_per_day: 8 },
    ...overrides,
  };
  const pass = async (extra = {}) => {
    const result = await tick(parseConfig(raw, dir), { key: KEY, fetch: w.fetch, now: () => w.clock, ...extra });
    return { ...result, names: result.events.map((e) => e.event) };
  };
  const state = async () => JSON.parse(await readFile(join(dir, 'checkpoint-watch.state.json'), 'utf8'));
  return { w, dir, raw, pass, state };
}

test('a new revision is quoted, ordered once, followed and becomes the reference', async (t) => {
  const { w, dir, pass, state } = await bot(t);
  assert.deepEqual((await pass()).names, ['approved', 'ordered', 'waiting']);
  assert.deepEqual((await pass()).names, ['waiting']);
  assert.equal(w.count('POST api.test/api/v1/evaluations/quotes'), 1);
  w.deliver('eval-1', 0.5, [0.4, 0.6]);
  const done = await pass();
  assert.deepEqual(done.names, ['delivered', 'idle']);
  assert.equal(done.regressed, false);
  const s = await state();
  assert.equal(s.pending, null);
  assert.equal(s.baseline.revision, rev('a'));
  assert.equal(s.orders[0].charged_usd, 1.5); // price_usd 2 - refunded_usd 0.5
  const folder = join(dir, 'reports', rev('a'));
  assert.match(await readFile(join(folder, 'comparison.md'), 'utf8'), /Not compared: this is the first checkpoint evaluated/);
  assert.equal(JSON.parse(await readFile(join(folder, 'report.json'), 'utf8')).eval_id, 'eval-1');
  assert.match(
    await readFile(join(folder, 'comparison.md'), 'utf8'),
    /`report\.json` \(SHA-256 checked\), `manifest\.json` \(no digest stated by the service\)/,
  );
  // Nothing more happens for the same revision.
  assert.deepEqual((await pass()).names, ['idle']);
  assert.equal(w.evaluations.size, 1);
  assert.deepEqual(w.keySentElsewhere, []);
});

test('the next checkpoint is compared with the previous one, and a regression is flagged', async (t) => {
  const { w, dir, pass } = await bot(t);
  await pass();
  w.deliver('eval-1', 0.6, [0.5, 0.7]);
  await pass();
  w.head = rev('b');
  await pass();
  w.deliver('eval-2', 0.3, [0.2, 0.4]);
  const done = await pass();
  assert.equal(done.regressed, true);
  const text = await readFile(join(dir, 'reports', rev('b'), 'comparison.md'), 'utf8');
  assert.match(text, /\| math \| 60\.0 % \(50\.0 % to 70\.0 %\) \| 30\.0 % \(20\.0 % to 40\.0 %\) \| -30\.0 pts \| regressed \|/);
  const saved = JSON.parse(await readFile(join(dir, 'reports', rev('b'), 'comparison.json'), 'utf8'));
  assert.equal(saved.previous.revision, rev('a'));
  // Overlapping intervals are not called a change.
  w.head = rev('c');
  await pass();
  w.deliver('eval-3', 0.35, [0.25, 0.45]);
  assert.equal((await pass()).regressed, false);
  assert.match(await readFile(join(dir, 'reports', rev('c'), 'comparison.md'), 'utf8'), /no clear change/);
});

test('compare reads intervals, not point estimates', () => {
  const s = (value, ci95) => ({ envs: { [ENV]: { 'pass@1': { value, ci95 } } } });
  assert.equal(compare(s(0.5, [0.4, 0.6]), s(0.7, [0.61, 0.8]))[0].verdict, 'improved');
  assert.equal(compare(s(0.5, [0.4, 0.6]), s(0.45, [0.35, 0.55]))[0].verdict, 'no clear change');
  assert.equal(compare(s(0.5, [0.4, 0.6]), s(0.2, [0.1, 0.39]))[0].verdict, 'regressed');
  assert.equal(compare({ envs: {} }, s(0.2, [0.1, 0.3]))[0].verdict, 'no previous score');
  assert.equal(compare(s(0.5), s(0.2))[0].verdict, 'no interval');
});

test('a quote above the per-order limit is never ordered and not quoted again on every pass', async (t) => {
  const { w, pass, raw } = await bot(t);
  w.price = 5.01;
  const first = await pass();
  assert.deepEqual(first.names, ['over_limit']);
  assert.equal(first.events[0].limit, 'max_usd_per_order');
  assert.deepEqual((await pass()).names, ['deferred']);
  assert.equal(w.count('POST api.test/api/v1/evaluations/quotes'), 1);
  assert.equal(w.count('POST api.test/api/v1/evaluations'), 1); // the quote only
  assert.equal(w.evaluations.size, 0);
  // Raising the limit is a decision: the bot asks again at once and orders.
  raw.limits = { max_usd_per_order: 6, max_usd_per_day: 8 };
  assert.deepEqual((await pass()).names, ['approved', 'ordered', 'waiting']);
});

test('the daily limit counts what the last 24 hours cost, charges after refunds', async (t) => {
  const { w, pass } = await bot(t);
  w.price = 4;
  await pass();
  w.deliver('eval-1', 0.5, [0.4, 0.6], { refunded: 0 });
  await pass(); // 4 charged
  w.head = rev('b');
  await pass();
  w.deliver('eval-2', 0.5, [0.4, 0.6], { refunded: 3 });
  await pass(); // 1 charged: 5 in all
  w.head = rev('c');
  const blocked = await pass();
  assert.deepEqual(blocked.names, ['over_limit']); // 5 + 4 > 8
  assert.equal(blocked.events[0].limit, 'max_usd_per_day');
  assert.equal(blocked.events[0].spent_24h_usd, 5);
  assert.equal(w.evaluations.size, 2);
  w.clock += 25 * 3_600_000; // the earlier orders age out
  assert.deepEqual((await pass()).names, ['approved', 'ordered', 'waiting']);
});

test('the approval is on disk before the order is sent', async (t) => {
  const { w, pass, state } = await bot(t);
  let seen = null;
  // What a process killed right after sending would leave behind.
  w.beforeOrder = async ({ body, key }) => {
    const onDisk = (await state()).pending;
    seen = { quote: onDisk.quote_id === body.quote_id, key: onDisk.idempotency_key === key, ref: onDisk.client_ref === body.client_ref, id: onDisk.evaluation_id };
  };
  await pass();
  assert.deepEqual(seen, { quote: true, key: true, ref: true, id: null });
});

test('a lost answer to the order is reconciled, never ordered twice', async (t) => {
  const { w, pass, state } = await bot(t);
  w.loseNextOrderAnswer = true; // the service placed it; the bot never saw the answer
  assert.deepEqual((await pass()).names, ['approved', 'retry_later']);
  const saved = await state();
  assert.equal(saved.pending.evaluation_id, null);
  assert.deepEqual((await pass()).names, ['found', 'waiting']); // asked first, nothing sent again
  assert.equal(w.count('POST api.test/api/v1/evaluations'), 2); // one quote, one order
  assert.equal(w.evaluations.size, 1);
  assert.equal((await state()).pending.evaluation_id, 'eval-1');
  assert.equal((await state()).orders.length, 1);
});

test('an order that never reached the service is sent again with the same key', async (t) => {
  const { w, pass } = await bot(t);
  w.failNext = /^POST \/api\/v1\/evaluations$/;
  assert.deepEqual((await pass()).names, ['approved', 'retry_later']);
  assert.equal(w.evaluations.size, 0);
  assert.deepEqual((await pass()).names, ['ordered', 'waiting']);
  assert.equal(w.evaluations.size, 1);
  assert.equal(w.byKey.size, 1);
  assert.equal(w.count('POST api.test/api/v1/evaluations/quotes'), 1);
});

test('two copies of the bot on one revision place one order', async (t) => {
  const a = await bot(t);
  const b = await bot(t);
  b.w.fetch = a.w.fetch; // same service, separate state files
  const pass = (which) => tick(parseConfig(which.raw, which.dir), { key: KEY, fetch: a.w.fetch, now: () => a.w.clock });
  await pass(a);
  const second = await pass(b);
  assert.deepEqual(second.events.map((e) => e.event), ['approved', 'found', 'waiting']);
  assert.equal(a.w.evaluations.size, 1);
  assert.equal((await a.state()).pending.evaluation_id, (await b.state()).pending.evaluation_id);
});

test('a short balance keeps the approved quote and tries the same order later', async (t) => {
  const { w, pass } = await bot(t);
  w.orderRefusal = { status: 402, code: 'insufficient_balance' };
  assert.deepEqual((await pass()).names, ['approved', 'blocked']);
  assert.deepEqual((await pass()).names, ['blocked']);
  assert.equal(w.count('POST api.test/api/v1/evaluations/quotes'), 1);
  w.orderRefusal = null;
  assert.deepEqual((await pass()).names, ['ordered', 'waiting']);
  assert.equal(w.evaluations.size, 1);
});

test('a blocked order gives way to a newer checkpoint', async (t) => {
  const { w, pass, state } = await bot(t);
  w.orderRefusal = { status: 409, code: 'order_limit' };
  await pass();
  w.head = rev('b');
  w.orderRefusal = null;
  // The old quote is first tried once more (it is still approved), then the head has moved on.
  const names = (await pass()).names;
  assert.deepEqual(names, ['ordered', 'waiting']);
  assert.equal((await state()).pending.revision, rev('a'));
  const { w: w2, pass: pass2, state: state2 } = await bot(t);
  w2.orderRefusal = { status: 409, code: 'order_limit' };
  await pass2();
  w2.head = rev('b');
  assert.deepEqual((await pass2()).names, ['blocked', 'superseded', 'approved', 'blocked']);
  assert.equal((await state2()).pending.revision, rev('b'));
  assert.equal(w2.evaluations.size, 0);
});

test('an incomplete report is shown as such and never becomes the reference', async (t) => {
  const { w, dir, pass, state } = await bot(t);
  await pass();
  w.deliver('eval-1', 0.6, [0.5, 0.7]);
  await pass();
  w.head = rev('b');
  await pass();
  w.deliver('eval-2', 0.1, [0.0, 0.2], { complete: false });
  const done = await pass();
  assert.equal(done.regressed, false);
  assert.equal(done.events[0].complete, false);
  const text = await readFile(join(dir, 'reports', rev('b'), 'comparison.md'), 'utf8');
  assert.match(text, /\*\*incomplete report\*\*/);
  assert.match(text, /Not compared: this report is incomplete/);
  assert.match(text, /12 of 20/);
  assert.equal((await state()).baseline.revision, rev('a'));
  // It is not ordered again.
  assert.deepEqual((await pass()).names, ['idle']);
  assert.equal(w.evaluations.size, 2);
});

test('changed evaluation settings start a new reference instead of a comparison', async (t) => {
  const { w, dir, pass, raw } = await bot(t);
  await pass();
  w.deliver('eval-1', 0.6, [0.5, 0.7]);
  await pass();
  raw.evaluation = { ...raw.evaluation, max_new_tokens: 1024 };
  assert.deepEqual((await pass()).names, ['approved', 'ordered', 'waiting']); // same revision, new settings
  w.deliver('eval-2', 0.2, [0.1, 0.3]);
  const done = await pass();
  assert.equal(done.regressed, false);
  assert.match(await readFile(join(dir, 'reports', rev('a'), 'comparison.md'), 'utf8'), /the evaluation settings changed/);
});

test('a failed or cancelled evaluation is recorded, its reservation released, and not repeated', async (t) => {
  const { w, pass, state } = await bot(t);
  await pass();
  Object.assign(w.evaluations.get('eval-1'), { status: 'failed', status_reason: 'grading_timeout', refunded_usd: 2 });
  assert.deepEqual((await pass()).names, ['failed', 'idle']);
  const s = await state();
  assert.equal(s.orders[0].charged_usd, 0);
  assert.equal(Object.values(s.handled)[0].outcome, 'failed');
  assert.deepEqual((await pass()).names, ['idle']);
  assert.equal(w.evaluations.size, 1);
});

test('a revision the service cannot evaluate is recorded once; a wrong configuration stops', async (t) => {
  const { w, pass } = await bot(t);
  w.quoteRefusal = { status: 422, code: 'model_unsupported' };
  assert.deepEqual((await pass()).names, ['refused']);
  assert.deepEqual((await pass()).names, ['idle']);
  assert.equal(w.count('POST api.test/api/v1/evaluations/quotes'), 1);
  w.head = rev('b');
  w.quoteRefusal = { status: 400, code: 'unknown_env' };
  await assert.rejects(pass(), (error) => error instanceof Stop && /unknown_env/.test(error.message));
  w.quoteRefusal = { status: 403, code: 'permission_required' };
  await assert.rejects(pass(), (error) => error instanceof Stop && /permission_required/.test(error.message));
  w.quoteRefusal = { status: 429, code: 'rate_limited' };
  assert.deepEqual((await pass()).names, ['retry_later']);
});

test('a receipt whose SHA-256 does not match is not kept', async (t) => {
  const { w, dir, pass } = await bot(t);
  await pass();
  w.deliver('eval-1', 0.5, [0.4, 0.6], { report: '{"tampered":true}' });
  const done = await pass();
  assert.deepEqual(done.events.find((e) => e.event === 'file_skipped'), { event: 'file_skipped', name: 'report.json', reason: 'its SHA-256 does not match' });
  await assert.rejects(readFile(join(dir, 'reports', rev('a'), 'report.json')), { code: 'ENOENT' });
  assert.equal(JSON.parse(await readFile(join(dir, 'reports', rev('a'), 'manifest.json'), 'utf8')) instanceof Object, true);
});

test('a dry run quotes and decides, and changes nothing', async (t) => {
  const { w, pass, state } = await bot(t);
  const dry = await pass({ dryRun: true });
  assert.deepEqual(dry.names, ['would_order']);
  assert.equal(dry.events[0].price_usd, 2);
  assert.equal(w.evaluations.size, 0);
  await assert.rejects(state(), { code: 'ENOENT' });
  w.price = 9;
  assert.deepEqual((await pass({ dryRun: true })).names, ['over_limit']);
  await assert.rejects(state(), { code: 'ENOENT' });
});

test('a manifest watch reads repository and revision from the document, and refuses a short commit', async (t) => {
  const watch = { kind: 'manifest', url: 'https://manifest.test/head.json', repo_path: 'head.repo', revision_path: 'head.revision' };
  const { w, pass } = await bot(t, { watch });
  w.manifest = { head: { repo: 'acme/round-7', revision: rev('d') } };
  assert.deepEqual((await pass()).names, ['approved', 'ordered', 'waiting']);
  assert.deepEqual(w.evaluations.get('eval-1').model, { repo: 'acme/round-7', revision: rev('d') });
  assert.deepEqual(w.keySentElsewhere, []);
  const other = await bot(t, { watch });
  other.w.manifest = { head: { repo: 'acme/round-7', revision: 'abc123' } };
  await assert.rejects(other.pass(), (error) => error instanceof Stop && /40-character commit/.test(error.message));
  assert.equal(other.w.count('POST api.test'), 0);
});

test('a checkpoint that appears while one is running waits; the newest is taken afterwards', async (t) => {
  const { w, pass } = await bot(t);
  await pass();
  w.head = rev('b');
  assert.deepEqual((await pass()).names, ['waiting']);
  w.head = rev('c');
  w.deliver('eval-1', 0.5, [0.4, 0.6]);
  assert.deepEqual((await pass()).names, ['delivered', 'approved', 'ordered', 'waiting']);
  assert.equal(w.evaluations.get('eval-2').model.revision, rev('c'));
  assert.equal(w.evaluations.size, 2);
});

test('removing a handled entry finds the evaluation already placed instead of ordering again', async (t) => {
  const { w, dir, pass, state } = await bot(t);
  await pass();
  w.deliver('eval-1', 0.5, [0.4, 0.6]);
  await pass();
  const s = await state();
  s.handled = {};
  await writeFile(join(dir, 'checkpoint-watch.state.json'), JSON.stringify(s));
  const again = await pass();
  assert.deepEqual(again.names, ['approved', 'found', 'delivered']);
  assert.equal(w.evaluations.size, 1);
  assert.equal((await state()).orders.length, 1); // still one ledger line, so the daily spend is not counted twice
  assert.match(await readFile(join(dir, 'reports', rev('a'), 'comparison.md'), 'utf8'), /already the reference/);
});

test('the configuration has no default ceiling and names its set', () => {
  const base = {
    watch: { kind: 'huggingface', repo: 'acme/small' },
    evaluation: { envs: [{ env: ENV, set_id: 's', problems: 1, samples: 1 }], max_new_tokens: 64 },
    limits: { max_usd_per_order: 1, max_usd_per_day: 1 },
  };
  assert.equal(parseConfig(base).api, 'https://api.reliqua.ai');
  assert.equal(parseConfig(base, '.', { RELIQUARY_API_URL: 'https://staging.example' }).api, 'https://staging.example');
  const bad = (change, pattern) => assert.throws(() => parseConfig({ ...base, ...change }), (e) => e instanceof Stop && pattern.test(e.message));
  bad({ limits: { max_usd_per_order: 1 } }, /max_usd_per_day/);
  bad({ limits: undefined }, /max_usd_per_order/);
  bad({ limits: { max_usd_per_order: 0, max_usd_per_day: 1 } }, /max_usd_per_order/);
  bad({ evaluation: { ...base.evaluation, envs: [{ env: ENV, problems: 1, samples: 1 }] } }, /set_id/);
  bad({ api: 'http://api.example' }, /https/);
  bad({ watch: { kind: 'manifest', url: 'http://example.org/x.json', revision_path: 'a', repo: 'a/b' } }, /https/);
  bad({ watch: { kind: 'huggingface', repo: 'no-owner' } }, /owner\/name/);
});

test('without a key nothing is read or sent', async (t) => {
  const { w } = await bot(t);
  await assert.rejects(tick(parseConfig({ api: API, watch: { kind: 'huggingface', repo: 'acme/small' }, evaluation: { envs: [{ env: ENV, set_id: 's', problems: 1, samples: 1 }], max_new_tokens: 64 }, limits: { max_usd_per_order: 1, max_usd_per_day: 1 } }), { fetch: w.fetch }), Stop);
  assert.equal(w.calls.length, 0);
});
