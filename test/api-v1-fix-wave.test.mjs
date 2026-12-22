import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { ApiClient, gammaHints } from '../dist/api.js';
import { loadConfig } from '../dist/config.js';
import { buildServer } from '../dist/server.js';
import { operations } from '../dist/tools.js';
import { workflowText } from '../dist/workflows.js';

const op = name => operations.find(value => value.name === 'reliquary_' + name);
const config = loadConfig({ RELIQUARY_ORDERS_KEY: 'rlq_' + '6'.repeat(48), RELIQUARY_ENABLE_WRITES: 'true' });
const REVISION = 'b968826d9c46dd6066d109eabc6255188de91218';
const CUSTOMER = `customer:6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f/support-tickets@${'a'.repeat(64)}`;
const SERVICE = '5H47sFL6bGi3xPLzKpHxFqjBnmRZkQh4gk5jzkCeNXn4wdDa';
const page = (data, next = null) => ({ object: 'list', data, has_more: next !== null, next_cursor: next });
const model = {
  object: 'model', id: 'qwen3-8b', label: 'Qwen3 8B', architecture: 'Qwen3ForCausalLM', params_b: { total: 8.2, active: 8.2 },
  bases: [{ repo: 'Qwen/Qwen3-8B', revision: REVISION }], tasks: { batch: 'open', eval: 'open', agentic: 'closed', rl_lora: 'closed', rl_full: 'closed' },
  prices: { batch: { input_usd_per_mtok: 0.03, output_usd_per_mtok: 0.12 } },
};

async function session(api) {
  const server = buildServer(config, api);
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

test('models and environments are public paged reads parsed by the shared package', async () => {
  const seen = [];
  const api = new ApiClient(config, async (url, init) => {
    seen.push([url.pathname + url.search, new Headers(init.headers).has('Authorization')]);
    if (url.pathname === '/api/v1/models') return Response.json(page([model], 'eyJrIjoicXdlbiJ9'));
    return Response.json(page([
      { object: 'environment', id: 'gsm8k', source: 'catalog', name: 'gsm8k', kind: 'single_turn', uses: ['batch'], batch: { pinned: null, catalog: [] } },
      { object: 'environment', id: CUSTOMER, source: 'customer', name: 'support-tickets', kind: null, uses: ['batch'] },
    ]));
  });
  const client = await session(api);
  try {
    const names = (await client.listTools()).tools.map(tool => tool.name);
    for (const name of ['reliquary_models', 'reliquary_environments', 'reliquary_batch_input_files']) assert.ok(names.includes(name), name);
    const models = await client.callTool({ name: 'reliquary_models', arguments: { limit: 1 } });
    assert.equal(models.structuredContent.data.data[0].tasks.batch, 'open');
    assert.deepEqual(models.structuredContent.data.data[0].params_b, { total: 8.2, active: 8.2 });
    assert.equal(models.structuredContent.data.next_cursor, 'eyJrIjoicXdlbiJ9');
    const envs = await client.callTool({ name: 'reliquary_environments', arguments: { task: 'batch', source: 'catalog', limit: 100, cursor: 'abc_DEF-1' } });
    assert.deepEqual(envs.structuredContent.data.data.map(e => e.id), ['gsm8k', CUSTOMER]);
    assert.equal(envs.structuredContent.data.data[1].kind, null);
    assert.deepEqual(seen, [['/api/v1/models?limit=1', false], ['/api/v1/environments?source=catalog&task=batch&limit=100&cursor=abc_DEF-1', false]]);
    assert.equal((await client.callTool({ name: 'reliquary_environments', arguments: { task: 'train' } })).isError, true);
    assert.equal(seen.length, 2);
  } finally { await client.close(); }
  assert.equal(op('models').scope, undefined);
  assert.equal(op('environments').build({}).path, '/api/v1/environments');
  // A malformed page is refused instead of passed through.
  const bad = new ApiClient(config, async () => Response.json(page([{ ...model, tasks: { batch: 'maybe' } }])));
  await assert.rejects(bad.request(op('models').build({})), error => error.code === 'invalid_response');
});

test('generation discovery text points at the model and environment lists', () => {
  assert.match(op('generation_catalog').description, /does not list models, sources or environments: use reliquary_models and reliquary_environments/);
  assert.doesNotMatch(op('generation_catalog').description, /Read qualified dataset generation models/);
  assert.match(op('generation_quote').description, /reliquary_models with tasks\.batch open/);
  assert.match(workflowText, /reliquary_models for a model whose tasks\.batch is open/);
  assert.doesNotMatch(workflowText, /Affine|CPU validation|private training/);
  for (const operation of operations) assert.doesNotMatch(operation.description, /tinker/i, operation.name);
});

test('the uploaded batch files list pages with limit and cursor', async () => {
  const file = { id: 'file-abc', object: 'file', bytes: 660, filename: 'eval.jsonl', purpose: 'batch', status: 'processed', created_at: '2026-11-09T11:43:22.000Z' };
  let requested;
  const api = new ApiClient(config, async url => { requested = url.pathname + url.search; return Response.json(page([file], 'eyJhdCI6MX0')); });
  const request = op('batch_input_files').build({ limit: 1, cursor: 'eyJhdCI6MX0' });
  assert.equal(request.scope, 'orders');
  const result = await api.request(request);
  assert.equal(requested, '/api/v1/files?purpose=batch&limit=1&cursor=eyJhdCI6MX0');
  assert.deepEqual([result.has_more, result.next_cursor, result.data[0].id], [true, 'eyJhdCI6MX0', 'file-abc']);
  assert.equal(op('batch_input_files').build({}).path, '/api/v1/files?purpose=batch');
  assert.throws(() => op('batch_input_files').build({ limit: 101 }));
});

test('an order list with a customer environment order is read, not refused', async () => {
  const order = {
    object: 'batch', id: 'order-cust', status: 'running', model: 'Qwen/Qwen3-8B', revision: REVISION, env: CUSTOMER, output_format: 'parquet',
    gpu_count: 1, prompt_count: 4, samples_per_prompt: 1, max_new_tokens: 512, thinking: false,
    sampling: { temperature: 0.7, top_p: 0.95, top_k: 20, max_tokens: 512, seed: null, n: 1 }, price_usd: 1, cancel_requested: false,
    status_reason: null, needs_attention: false, progress: null, created_at: '2026-12-14T10:00:00.000Z', updated_at: '2026-12-14T10:00:00.000Z', finished_at: null,
  };
  const api = new ApiClient(config, async () => Response.json(page([order])));
  assert.equal((await api.request(op('generation_orders').build({}))).data[0].env, CUSTOMER);
});

test('a flat Gamma 402 keeps its message, balance URL and pay target in the tool error', async () => {
  const flat = { error: 'insufficient_balance', message: 'This hotkey has no credit for this request. Spend SN81 gamma at the service hotkey.',
    balance: 'https://api.reliqua.ai/api/gamma/balance?hotkey=' + SERVICE, pay: { netuid: 81, service_hotkey: SERVICE } };
  const api = new ApiClient(config, async () => Response.json(flat, { status: 402 }));
  const client = await session(api);
  try {
    const result = await client.callTool({ name: 'reliquary_batch_order', arguments: { quoteId: 'quote-1', idempotencyKey: 'stable_request_key_123456', approveExecution: true } });
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent.data.error, {
      code: 'insufficient_balance', status: 402, idempotencyKey: 'stable_request_key_123456', message: flat.message, balance: flat.balance, pay: flat.pay,
    });
  } finally { await client.close(); }
  const origin = 'https://api.reliqua.ai';
  assert.equal(gammaHints({ balance: 'https://elsewhere.example/balance' }, origin), undefined);
  assert.equal(gammaHints({ pay: { netuid: 81, service_hotkey: 'not-a-hotkey' } }, origin), undefined);
  assert.deepEqual(gammaHints({ pay: { netuid: 81, service_hotkey: SERVICE } }, origin), { pay: { netuid: 81, service_hotkey: SERVICE } });
  // Another flat 4xx keeps its message but carries no payment hints.
  const other = new ApiClient(config, async () => Response.json({ ...flat, error: 'price_above_max' }, { status: 400 }));
  await assert.rejects(other.request(op('generation_orders').build({})), error => error.code === 'price_above_max' && error.serverMessage === flat.message && error.hints === undefined);
});
