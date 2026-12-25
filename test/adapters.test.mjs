import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { adapterRequests, generationRequests } from '@reliquary/api';
import { ApiClient } from '../dist/api.js';
import { loadConfig } from '../dist/config.js';
import { buildServer } from '../dist/server.js';
import { operations } from '../dist/tools.js';
import { workflowText } from '../dist/workflows.js';

const require = createRequire(import.meta.url);
const contract = name => require(`@reliquary/api${name}`);
const example = (spec, name) => structuredClone(spec.components.examples[name].value);
const adapters = contract('/adapters/openapi'), generation = contract('/openapi'), evaluations = contract('/evaluations/openapi');
const op = name => {
  const found = operations.find(operation => operation.name === 'reliquary_' + name);
  assert.ok(found, name);
  return found;
};
const ORDERS = 'rlq_' + '2'.repeat(48), EVALUATIONS = 'rlq_' + '3'.repeat(48);
const both = { RELIQUARY_ORDERS_KEY: ORDERS, RELIQUARY_EVALUATIONS_KEY: EVALUATIONS, RELIQUARY_ENABLE_WRITES: 'true' };
const config = loadConfig(both);
const key = 'stable_request_key_123456';
const ADAPTER = 'adp-00000000-0000-4000-8000-000000000001', OTHER = 'adp-00000000-0000-4000-8000-000000000009';
const list = example(adapters, 'adapterList');
const [uploading, ready] = list.data;
const page = data => ({ object: 'list', data, has_more: false, next_cursor: null });

async function connect(settings, answer) {
  const seen = [];
  const api = new ApiClient(settings, async (url, init) => {
    seen.push({ method: init.method, path: url.pathname + url.search, auth: new Headers(init.headers).get('Authorization'), body: init.body && JSON.parse(init.body) });
    return answer(url, init);
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer(settings, api);
  await server.connect(serverTransport);
  const client = new Client({ name: 'adapters-test', version: '1.0.0' });
  await client.connect(clientTransport);
  return { client, seen, tools: async () => (await client.listTools()).tools, close: async () => { await client.close(); await server.close(); },
    call: async (name, args = {}) => { const result = await client.callTool({ name: 'reliquary_' + name, arguments: args }); return { error: result.isError ? result.structuredContent?.data.error ?? result.content : undefined, data: result.structuredContent?.data }; } };
}

test('either key opens the adapter tools; deleting also needs writes', async () => {
  const names = async env => {
    const session = await connect(loadConfig(env), () => { throw new Error('Listing the tools sends nothing.'); });
    try { return (await session.tools()).map(tool => tool.name).filter(name => name.startsWith('reliquary_adapter')); } finally { await session.close(); }
  };
  assert.deepEqual(await names({}), []);
  for (const env of [{ RELIQUARY_ORDERS_KEY: ORDERS }, { RELIQUARY_EVALUATIONS_KEY: EVALUATIONS }]) {
    assert.deepEqual(await names(env), ['reliquary_adapters', 'reliquary_adapter_get']);
    assert.deepEqual(await names({ ...env, RELIQUARY_ENABLE_WRITES: 'true' }), ['reliquary_adapters', 'reliquary_adapter_get', 'reliquary_adapter_delete']);
  }
  const session = await connect(config, () => { throw new Error('unused'); });
  try {
    const tools = Object.fromEntries((await session.tools()).map(tool => [tool.name, tool]));
    for (const name of ['reliquary_adapters', 'reliquary_adapter_get']) assert.equal(tools[name].annotations.readOnlyHint, true);
    assert.deepEqual([tools.reliquary_adapter_delete.annotations.readOnlyHint, tools.reliquary_adapter_delete.annotations.destructiveHint], [false, true]);
    const connection = (await session.call('connection')).data;
    for (const name of ['reliquary_adapters', 'reliquary_adapter_get', 'reliquary_adapter_delete']) assert.ok(connection.tools.includes(name), name);
  } finally { await session.close(); }
});

test('the adapter tools send the requests of the shared client, with whichever key is configured', async () => {
  const requests = adapterRequests();
  for (const [env, auth] of [[{ RELIQUARY_ORDERS_KEY: ORDERS }, ORDERS], [{ RELIQUARY_EVALUATIONS_KEY: EVALUATIONS }, EVALUATIONS], [both, ORDERS]]) {
    const session = await connect(loadConfig({ ...env, RELIQUARY_ENABLE_WRITES: 'true' }), (url, init) => Response.json(
      init.method === 'DELETE' ? example(adapters, 'adapterDeleted') : url.pathname === '/api/v1/adapters' ? { ...list, has_more: true, next_cursor: 'eyJhdCI6MX0' } : ready));
    try {
      const listed = await session.call('adapters');
      assert.deepEqual(listed.data, { ...list, has_more: true, next_cursor: 'eyJhdCI6MX0' });
      await session.call('adapters', { limit: 100, cursor: 'eyJhdCI6MX0' });
      assert.deepEqual((await session.call('adapter_get', { id: ready.id })).data, ready);
      assert.deepEqual((await session.call('adapter_delete', { id: uploading.id, approveExecution: true })).data, { object: 'adapter', id: uploading.id, deleted: true });
      const wanted = [requests.list(), requests.list({ limit: 100, cursor: 'eyJhdCI6MX0' }), requests.get(ready.id), requests.delete(uploading.id)];
      assert.deepEqual(session.seen, wanted.map(({ method = 'GET', path }) => ({ method, path, auth: `Bearer ${auth}`, body: undefined })));
      // Nothing leaves without an approval or with a malformed id.
      for (const args of [{ id: uploading.id }, { id: uploading.id, approveExecution: false }, { id: 'adp-1', approveExecution: true }, { id: `${uploading.id}/complete`, approveExecution: true }])
        assert.ok((await session.call('adapter_delete', args)).error, JSON.stringify(args));
      assert.ok((await session.call('adapter_get', { id: '../batches' })).error);
      assert.ok((await session.call('adapters', { limit: 101 })).error);
      assert.equal(session.seen.length, 4);
    } finally { await session.close(); }
  }
  await assert.rejects(new ApiClient(loadConfig({}), async () => { throw new Error('unused'); }).request(op('adapters').build({})), { code: 'credential_required' });
});

test('an adapter list keeps a status added later, and an answer about another adapter is refused', async () => {
  const later = { ...ready, status: 'archived', source: 'import' };
  const answers = { list: page([later]), get: { ...ready, id: OTHER }, delete: { object: 'adapter', id: OTHER, deleted: true } };
  const session = await connect(config, (url, init) => Response.json(init.method === 'DELETE' ? answers.delete : url.pathname === '/api/v1/adapters' ? answers.list : answers.get));
  try {
    assert.deepEqual((await session.call('adapters')).data.data, [later]);
    assert.equal((await session.call('adapter_get', { id: ADAPTER })).error.code, 'invalid_response');
    assert.equal((await session.call('adapter_delete', { id: ADAPTER, approveExecution: true })).error.code, 'outcome_unknown');
    answers.delete = { ok: true };
    assert.equal((await session.call('adapter_delete', { id: ADAPTER, approveExecution: true })).error.code, 'outcome_unknown');
  } finally { await session.close(); }
});

const file = example(generation, 'fileAdapterQuoteInput');
const fileArgs = { model: file.model, revision: file.revision, inputFileId: file.input_file_id, outputFormat: file.output_format, grader: file.grader, adapter: file.adapter };
const set = { ...example(evaluations, 'subnetQuoteInput'), adapter: ADAPTER };

test('a batch quote and its order carry the adapter', async () => {
  const quote = example(generation, 'fileAdapterQuote');
  const { scope, generationResponse, generationExpected, ...request } = op('batch_quote').build(fileArgs);
  assert.deepEqual(request, generationRequests('key').quote(file));
  assert.deepEqual([scope, generationResponse, generationExpected], ['orders', 'quote', { input: file }]);
  assert.ok(!Object.hasOwn(op('batch_quote').build({ ...fileArgs, adapter: undefined }).json, 'adapter'));

  const { deliveries, refunded_usd, ...listed } = { ...example(generation, 'keyFileEvaluationOrder'), adapter: ADAPTER };
  const order = { ...listed, deliveries, refunded_usd };
  let answer = quote;
  const session = await connect(config, (url, init) => Response.json(url.pathname.endsWith('/quotes') ? answer : url.pathname === '/api/v1/batches' && init.method === 'GET' ? page([listed]) : order));
  try {
    assert.equal((await session.call('batch_quote', fileArgs)).data.adapter, ADAPTER);
    assert.equal((await session.call('batch_order', { quoteId: quote.id, idempotencyKey: key, approveExecution: true })).data.adapter, ADAPTER);
    assert.equal((await session.call('generation_orders')).data.data[0].adapter, ADAPTER);
    assert.equal((await session.call('generation_order_get', { id: order.id })).data.adapter, ADAPTER);
    // A quote on another adapter, or on the base alone, is not the quote that was asked for.
    const { adapter: _adapter, ...base } = quote;
    for (answer of [{ ...quote, adapter: OTHER }, base]) assert.equal((await session.call('batch_quote', fileArgs)).error.code, 'outcome_unknown');
    const sent = session.seen.length;
    for (const adapter of ['adp-1', '', null, ADAPTER.toUpperCase()]) assert.ok((await session.call('batch_quote', { ...fileArgs, adapter })).error, String(adapter));
    assert.equal(session.seen.length, sent);
  } finally { await session.close(); }
});

test('an evaluation quote and its order carry the adapter', async () => {
  const { parse, ...request } = op('evaluation_quote').build(set);
  assert.deepEqual(request, { method: 'POST', path: '/api/v1/evaluations/quotes', scope: 'evaluations', json: set });
  assert.equal(typeof parse, 'function');
  const { adapter: _adapter, ...base } = set;
  assert.deepEqual(op('evaluation_quote').build(base), { ...request, json: base });

  const quote = { ...example(evaluations, 'subnetQuote'), adapter: ADAPTER };
  const order = { ...example(evaluations, 'order'), adapter: ADAPTER };
  let answer = quote;
  const session = await connect(config, (url, init) => Response.json(url.pathname.endsWith('/quotes') ? answer : url.pathname === '/api/v1/evaluations' && init.method === 'GET' ? page([order]) : order));
  try {
    assert.deepEqual((await session.call('evaluation_quote', set)).data, quote);
    assert.equal(session.seen[0].body.adapter, ADAPTER);
    assert.equal((await session.call('evaluation_order', { quote_id: quote.id, client_ref: 'run-1', idempotencyKey: key, approveExecution: true })).data.adapter, ADAPTER);
    assert.equal((await session.call('evaluations')).data.data[0].adapter, ADAPTER);
    assert.equal((await session.call('evaluation_get', { id: order.id })).data.adapter, ADAPTER);
    const { adapter: _quoted, ...baseQuote } = quote;
    for (answer of [{ ...quote, adapter: OTHER }, { ...quote, adapter: null }, baseQuote]) assert.equal((await session.call('evaluation_quote', set)).error.code, 'outcome_unknown');
    const sent = session.seen.length;
    for (const adapter of ['adp-1', '', null]) assert.ok((await session.call('evaluation_quote', { ...set, adapter })).error, String(adapter));
    assert.equal(session.seen.length, sent);
  } finally { await session.close(); }
});

test('each documented adapter refusal reaches the agent with its code, status and message', async () => {
  const order = { idempotencyKey: key, approveExecution: true };
  const cases = [
    ['batch_quote', fileArgs, { 400: ['adapter_model_mismatch', 'adapter_unsupported', 'invalid_adapter'], 404: ['adapter_not_found', 'adapters_unavailable'], 409: ['adapter_not_ready', 'adapter_refused'], 422: ['adapter_greedy_unsupported'] }],
    ['batch_order', { quoteId: 'quote-1', ...order }, { 404: ['adapters_unavailable'], 409: ['adapter_not_ready'] }],
    ['evaluation_quote', set, { 400: ['adapter_model_mismatch', 'invalid_adapter'], 404: ['adapter_not_found', 'adapters_unavailable'], 409: ['adapter_not_ready', 'adapter_refused'], 422: ['adapter_greedy_unsupported', 'adapter_unsupported'] }],
    ['evaluation_order', { quote_id: 'quote-1', ...order }, { 404: ['adapters_unavailable'], 409: ['adapter_not_ready'] }],
    ['adapters', {}, { 400: ['invalid_cursor'], 401: ['authentication_required'], 403: ['insufficient_scope'], 404: ['adapters_unavailable'] }],
    ['adapter_get', { id: ADAPTER }, { 403: ['insufficient_scope'], 404: ['adapters_unavailable', 'not_found'] }],
    ['adapter_delete', { id: ADAPTER, approveExecution: true }, { 404: ['adapters_unavailable', 'not_found'], 409: ['invalid_state'] }],
  ];
  let refusal;
  const session = await connect(config, () => Response.json({ error: { code: refusal.code, message: refusal.message } }, { status: refusal.status, headers: { 'X-Request-ID': 'request-1' } }));
  try {
    for (const [name, args, statuses] of cases)
      for (const [status, codes] of Object.entries(statuses))
        for (const code of codes) {
          refusal = { status: Number(status), code, message: `The adapter was trained on ${ready.model} at ${ready.revision}: quote that model and revision.` };
          const { error } = await session.call(name, args);
          assert.deepEqual(error, { code, status: Number(status), ...(args.idempotencyKey ? { idempotencyKey: key } : {}), requestId: 'request-1', message: refusal.message }, `${name} ${code}`);
        }
  } finally { await session.close(); }
});

test('the descriptions and the workflow text say where an adapter goes', () => {
  for (const name of ['batch_quote', 'evaluation_quote']) {
    assert.match(op(name).description, /the quote then shows that adapter/, name);
    assert.match(op(name).schema.shape.adapter.description, /ready one from reliquary_adapters/, name);
  }
  // The API refuses an adapter on a catalogue source and on a subnet environment: those tools take none.
  for (const name of ['generation_quote', 'generation_pinned_quote']) assert.ok(!Object.hasOwn(op(name).schema.shape, 'adapter'), name);
  assert.match(op('generation_pinned_quote').description, /reliquary_batch_quote, or evaluate it with reliquary_evaluation_quote/);
  const paragraph = workflowText.split('\n\n').find(part => part.startsWith('LoRA adapters:'));
  for (const needle of ['reliquary_adapters', 'reliquary_batch_quote', 'reliquary_evaluation_quote in subnet mode', 'adapter_not_ready', 'reliquary_adapter_delete', 'temperature above 0'])
    assert.ok(paragraph.includes(needle), needle);
});
