import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { operations } from '../dist/tools.js';

const op = name => {
  const found = operations.find(operation => operation.name === 'reliquary_' + name);
  assert.ok(found, name);
  return found;
};
const key = 'stable_request_key_123456';
test('registry schemas are strict, convertible and named uniquely', () => {
  assert.equal(new Set(operations.map(o => o.name)).size, operations.length);
  for (const operation of operations) {
    assert.equal(operation.schema.type, 'object');
    assert.ok(z.toJSONSchema(operation.schema));
    assert.equal(operation.schema.safeParse({ unexpected: true }).success, false);
  }
});

test('spending and destructive operations require explicit approval', () => {
  const examples = {
    generation_order: { quote_id: 'quote-1', idempotencyKey: key }, evaluation_order: { quote_id: 'quote-1', idempotencyKey: key },
    batch_order: { quoteId: 'quote-1', idempotencyKey: key },
    generation_cancel: { id: 'order-1' }, evaluation_cancel: { id: 'eval-1' },
    adapter_delete: { id: 'adp-00000000-0000-4000-8000-000000000001' },
  };
  for (const operation of operations.filter(o => o.spend || o.destructive)) {
    const input = examples[operation.name.replace('reliquary_', '')];
    assert.ok(input, operation.name);
    assert.throws(() => operation.build(input));
    const approval = 'approveExecution';
    assert.throws(() => operation.build({ ...input, [approval]: false }));
    assert.ok(operation.build({ ...input, [approval]: true }));
  }
});

test('launches preserve stable keys and send only the exact approved payload', () => {
  for (const name of ['generation_order', 'evaluation_order']) {
    const operation = op(name);
    const input = { quote_id: 'quote-1', idempotencyKey: key, approveExecution: true };
    const request = operation.build(input);
    assert.equal(request.method, 'POST');
    assert.deepEqual(request.headers, { 'Idempotency-Key': key });
    assert.deepEqual(request.json, { quote_id: 'quote-1' });
    assert.deepEqual(operation.build(input), request);
    assert.throws(() => operation.build({ ...input, idempotencyKey: undefined }));
    assert.throws(() => operation.build({ ...input, idempotencyKey: 'short' }));
  }
});

test('quotes preserve reviewed inputs and backend sampling limits', () => {
  const input = { model: 'org/model', revision: 'a'.repeat(40), envs: [{ env: 'math', set_id: 'set-1', problems: 10, samples: 2 }],
    max_new_tokens: 1024, thinking: false, mode: 'subnet', sampling: { temperature: 0.6, top_p: 0.95, top_k: -1, seed: 3 } };
  assert.deepEqual(op('evaluation_quote').build(input), { method: 'POST', path: '/api/v1/evaluations/quotes', scope: 'evaluations', json: input });
  assert.throws(() => op('evaluation_quote').build({ ...input, sampling: { temperature: 2.1 } }));
  assert.throws(() => op('evaluation_quote').build({ ...input, revision: 'main' }));
  const generation = op('generation_pinned_quote');
  const pinned = { model: input.model, revision: input.revision, env: 'math', prompt_count: 10,
    samples_per_prompt: 2, max_new_tokens: 1024, thinking: false, sampling: { temperature: 0 } };
  assert.deepEqual({
    exclusiveMinimum: z.toJSONSchema(generation.schema).properties.sampling.properties.temperature.exclusiveMinimum,
    generationAcceptsZero: generation.schema.safeParse(pinned).success,
    evaluationAcceptsZero: op('evaluation_quote').schema.safeParse({ ...input, sampling: { temperature: 0 } }).success,
  }, { exclusiveMinimum: 0, generationAcceptsZero: false, evaluationAcceptsZero: true });
});

test('downloads bound byte ranges and reject path traversal', () => {
  for (const name of ['evaluation_download', 'generation_download']) {
    const input = name === 'evaluation_download' ? { id: 'eval-1', fileName: 'report.json' } : { orderId: 'order-1', deliveryId: 'dl-1', fileName: 'report.json' };
    assert.deepEqual(op(name).build(input).headers, { Range: 'bytes=0-262143' });
    assert.deepEqual(op(name).build({ ...input, offset: 100, maxBytes: 25 }).headers, { Range: 'bytes=100-124' });
    assert.throws(() => op(name).build({ ...input, maxBytes: 262_145 }));
    assert.throws(() => op(name).build({ ...input, offset: -1 }));
    assert.throws(() => op(name).build({ ...input, offset: Number.MAX_SAFE_INTEGER }));
    assert.throws(() => op(name).build({ ...input, [name === 'evaluation_download' ? 'id' : 'orderId']: '../private' }));
  }
  assert.throws(() => op('evaluation_download').build({ id: 'eval-1', fileName: '..' }));
  assert.throws(() => op('evaluation_download').build({ id: 'eval-1', fileName: 'dir/report.json' }));
});

test('monitoring accepts only published views and filters', () => {
  assert.equal(op('monitoring_history').build({ view: 'network', range: '7d' }).path, '/api/monitoring/history/network?range=7d');
  assert.throws(() => op('monitoring_history').build({ view: 'training', range: '7d' }));
  assert.throws(() => op('monitoring_analytics').build({ view: 'network', windows: '500' }));
  assert.throws(() => op('monitoring_analytics').build({ view: 'network', offset: 61 }));
  assert.throws(() => op('monitoring_analytics').build({ view: '../private' }));
});

