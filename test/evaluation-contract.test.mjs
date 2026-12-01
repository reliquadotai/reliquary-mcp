import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { z } from 'zod';
import { operations } from '../dist/tools.js';

// The evaluation tools against the evaluation contract the packaged API client ships (published unchanged at
// /docs/evaluations.openapi.json, and with btauth/1 security at /api/gamma/evaluations.openapi.json).
const contract = createRequire(import.meta.url)('@reliquary/api/evaluations/openapi');
const schemas = contract.components.schemas;
const path = contract.paths;
const op = name => {
  const found = operations.find(operation => operation.name === 'reliquary_' + name);
  assert.ok(found, name);
  return found;
};
const json = name => z.toJSONSchema(op(name).schema);
const key = 'stable_request_key_123456';
const keys = object => Object.keys(object ?? {}).sort();

test('the evaluation tools take every field of the evaluation contract and require what it requires', () => {
  const quote = json('evaluation_quote');
  assert.deepEqual(keys(quote.properties), keys(schemas.QuoteInput.properties));
  for (const field of schemas.QuoteInput.required) assert.ok(quote.required.includes(field), field);
  const set = quote.properties.envs.items;
  assert.deepEqual(keys(set.properties), keys(schemas.SetSelection.properties));
  assert.deepEqual([...set.required].sort(), [...schemas.SetSelection.required].sort(), 'a set is always named by its set_id');
  // The order tool sends the contract's create fields except webhook_url, which an MCP client cannot receive.
  const order = json('evaluation_order');
  assert.deepEqual(keys(schemas.CreateInput.properties).filter(field => field !== 'webhook_url'),
    keys(order.properties).filter(field => !['idempotencyKey', 'approveExecution'].includes(field)));
  assert.deepEqual(keys(json('evaluations').properties), path['/api/v1/evaluations'].get.parameters.map(p => p.name).sort());
  assert.equal(path['/api/v1/evaluations/{evaluationId}/cancel'].post.requestBody.required, true);
  assert.deepEqual(op('evaluation_cancel').build({ id: 'eval-1', approveExecution: true }),
    { method: 'POST', path: '/api/v1/evaluations/eval-1/cancel', scope: 'evaluations', json: {} });
});

test('evaluation quotes name their sets and keep the episode bounds of the contract', () => {
  const input = { model: 'org/model', revision: 'a'.repeat(40), envs: [{ env: 'verifiers:aime25', set_id: 'set-1', problems: 10, samples: 1 }], max_new_tokens: 4096 };
  assert.throws(() => op('evaluation_quote').build({ ...input, envs: [{ env: 'verifiers:aime25', problems: 10, samples: 1 }] }), 'set_id is required');
  const episode = { ...input, thinking: true, model_access: 'public', harness: 'bash', max_turns: 48, max_episode_tokens: 65_536, episode_timeout_seconds: 3600, sampling: { seed: 7 } };
  assert.deepEqual(op('evaluation_quote').build(episode), { method: 'POST', path: '/api/v1/evaluations/quotes', scope: 'evaluations', json: episode });
  for (const change of [{ max_turns: 0 }, { max_turns: 49 }, { max_episode_tokens: 65_537 }, { episode_timeout_seconds: 3601 }, { model_access: 'shared' }, { harness: '' }, { harness: 'h'.repeat(201) }])
    assert.throws(() => op('evaluation_quote').build({ ...episode, ...change }), JSON.stringify(change));
});

test('an evaluation order carries a client reference that finds it again after a lost answer', () => {
  const order = { quote_id: 'quote-1', client_ref: 'agent:run/42@a+b=c', idempotencyKey: key, approveExecution: true };
  assert.deepEqual(op('evaluation_order').build(order), { method: 'POST', path: '/api/v1/evaluations', scope: 'evaluations',
    json: { quote_id: 'quote-1', client_ref: 'agent:run/42@a+b=c' }, headers: { 'Idempotency-Key': key } });
  assert.deepEqual(op('evaluation_order').build({ ...order, client_ref: undefined }).json, { quote_id: 'quote-1' });
  for (const client_ref of ['-leading', 'x'.repeat(129), 'with space', ''])
    assert.throws(() => op('evaluation_order').build({ ...order, client_ref }), client_ref);
  assert.deepEqual(op('evaluations').build({}), { path: '/api/v1/evaluations', scope: 'evaluations' });
  const found = op('evaluations').build({ quote_id: 'quote-1', client_ref: 'agent:run/42@a+b=c' });
  assert.equal(found.path, '/api/v1/evaluations?quote_id=quote-1&client_ref=agent%3Arun%2F42%40a%2Bb%3Dc');
  assert.deepEqual(Object.fromEntries(new URL(found.path, 'https://api.example').searchParams), { quote_id: 'quote-1', client_ref: 'agent:run/42@a+b=c' });
  assert.throws(() => op('evaluations').build({ quote_id: 'not a quote' }));
});
