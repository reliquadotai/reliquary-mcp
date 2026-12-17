import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { ApiClient } from '../dist/api.js';
import { loadConfig } from '../dist/config.js';
import { buildServer } from '../dist/server.js';
import { operations } from '../dist/tools.js';
import { workflowText } from '../dist/workflows.js';

const op = name => operations.find(value => value.name === 'reliquary_' + name);
const token = 'rlq_' + '6'.repeat(48);
const config = loadConfig({ RELIQUARY_ORDERS_KEY: token, RELIQUARY_EVALUATIONS_KEY: 'rlq_' + '7'.repeat(48), RELIQUARY_ENABLE_WRITES: 'true' });
const FORBIDDEN = /^reliquary_(jobs?_|affine_|training_|resources?_)/;

test('no tool exposes jobs, Affine, training or saved resources', async () => {
  assert.deepEqual(operations.filter(value => FORBIDDEN.test(value.name)).map(value => value.name), []);
  const server = buildServer(config);
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const names = (await client.listTools()).tools.map(tool => tool.name);
  assert.deepEqual(names.filter(value => FORBIDDEN.test(value)), []);
  assert.ok(names.includes('reliquary_generation_orders'));
  await client.close();
});

test('the workflow text no longer describes removed products', () => {
  assert.doesNotMatch(workflowText, /reliquary_(job|affine|training|resource)/);
});

test('list tools take limit and cursor and return the v1 page', async () => {
  for (const [name, path, scope] of [['generation_orders', '/api/v1/batches', 'orders'], ['evaluations', '/api/v1/evaluations', 'evaluations']]) {
    assert.deepEqual(Object.keys(op(name).schema.shape).filter(value => ['limit', 'cursor'].includes(value)), ['limit', 'cursor']);
    assert.throws(() => op(name).schema.parse({ limit: 0 }));
    assert.throws(() => op(name).schema.parse({ limit: 101 }));
    let requested;
    const api = new ApiClient(config, async url => {
      requested = url;
      return Response.json({ object: 'list', data: [], has_more: false, next_cursor: null });
    });
    const request = op(name).build({ limit: 5 });
    assert.equal(request.path, `${path}?limit=5`);
    assert.equal(request.scope, scope);
    assert.deepEqual(await api.request(request), { object: 'list', data: [], has_more: false, next_cursor: null });
    assert.equal(requested.pathname + requested.search, `${path}?limit=5`);
    assert.equal(op(name).build({ limit: 5, cursor: 'abc_DEF-1' }).path, `${path}?limit=5&cursor=abc_DEF-1`);
    assert.equal(op(name).build({}).path, path);
  }
});

test('the evaluations list keeps its exact-match filters beside the page', () => {
  assert.equal(op('evaluations').build({ quote_id: 'q-1', client_ref: 'ref-1', limit: 2 }).path, '/api/v1/evaluations?quote_id=q-1&client_ref=ref-1&limit=2');
});

test('generation orders are read from unwrapped v1 bodies', async () => {
  const order = { object: 'batch', id: 'order-1', model: 'm', prompt_count: 1, samples_per_prompt: 1, max_new_tokens: 32, thinking: false, source: 's',
    status: 'queued', price_usd: 1, cancel_requested: false, status_reason: null, needs_attention: false, progress: null,
    created_at: '2030-01-01T00:00:00.000Z', updated_at: '2030-01-01T00:00:00.000Z', finished_at: null, refunded_usd: 0, deliveries: [] };
  const api = new ApiClient(config, async () => Response.json(order));
  const got = await api.request(op('generation_order_get').build({ id: 'order-1' }));
  assert.equal(got.id, 'order-1');
  assert.equal(got.object, 'batch');
});

test('batch downloads and files address /api/v1/batches', async () => {
  assert.equal(op('generation_download').build({ orderId: 'o1', deliveryId: 'd1', fileName: 'a.jsonl' }).path, '/api/v1/batches/o1/deliveries/d1/files/a.jsonl');
  assert.equal(op('batch_file_get').build({ fileId: 'file-abc' }).path, '/api/v1/files/file-abc');
});
