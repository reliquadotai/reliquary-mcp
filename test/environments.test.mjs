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
const REV = 'c'.repeat(40);
const ENV = `customer:3f1c2a90-0000-4000-8000-000000000001/my-env@${'e'.repeat(64)}`;
const OTHER = `customer:3f1c2a90-0000-4000-8000-000000000001/my-env@${'f'.repeat(64)}`;
const OWN = `customer:reliquary/reliquary-dapo-math-v1@${'1'.repeat(64)}`;
const ADAPTER = 'adp-10000000-0000-4000-8000-000000000001';
const config = loadConfig({ RELIQUARY_ORDERS_KEY: 'rlq_' + '4'.repeat(48), RELIQUARY_ENABLE_WRITES: 'true' });
const args = { model: 'org/model', revision: REV, env: ENV };
// The answer of the platform's Worker to a quote with the defaults (identifiers replaced).
const quote = {
  object: 'batch_quote', id: '10000000-0000-4000-8000-000000000005', price_usd: 1.736977, est_price_usd: 1.721003, est_tokens: 24576, max_tokens: 49152,
  eta_hours: 0.02, max_hours: 0.05, expires_at: '2026-12-26T20:29:50.000Z', model: 'org/model', revision: REV, env: ENV, architecture: 'Qwen3ForCausalLM',
  gpu_count: 1, prompt_count: 12, samples_per_prompt: 1, max_new_tokens: 4096, thinking: false, output_format: 'parquet', verification: 'draw', line_errors: 0,
  sampling: { temperature: 0.6, top_p: 0.95, top_k: 20, max_tokens: 4096, seed: null, n: 1 }, preview: [{ custom_id: 'row-0', prompt_tokens: 40, text: 'rendered' }],
  pricing: { mode: 'any_model', verification: 'draw' }, capacity: { starts: 'now' },
};
const session = async answer => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer(config, new ApiClient(config, answer));
  const client = new Client({ name: 'environments-test', version: '1.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  // Either { data } or { error }, as the tool answers it.
  const call = async (name, input) => {
    const { structuredContent, isError } = await client.callTool({ name: 'reliquary_' + name, arguments: input });
    return isError ? structuredContent.data : structuredContent;
  };
  return { call, close: async () => { await client.close(); await server.close(); } };
};

test('an environment version is quoted on its rows, with only what the user named', () => {
  const built = op('environment_quote').build(args);
  assert.equal(built.path, '/api/v1/batches/quotes');
  assert.equal(built.scope, 'orders');
  assert.deepEqual(built.json, { model: 'org/model', revision: REV, env: ENV });
  assert.deepEqual(op('environment_quote').build({ ...args, promptStart: 0, promptCount: 5, samplesPerPrompt: 4, maxNewTokens: 512, sampling: { temperature: 0.7, top_k: -1, min_p: 0.05 },
    seed: 7, outputFormat: 'openai_jsonl', evaluate: true, adapter: ADAPTER }).json,
  { model: 'org/model', revision: REV, env: ENV, prompt_start: 0, prompt_count: 5, samples_per_prompt: 4, max_new_tokens: 512,
    sampling: { temperature: 0.7, top_k: -1, min_p: 0.05 }, seed: 7, output_format: 'openai_jsonl', grader: ENV, adapter: ADAPTER });
  assert.ok(!Object.hasOwn(op('environment_quote').build({ ...args, evaluate: false }).json, 'grader'));
  for (const bad of [{ env: OWN }, { env: 'reliquary_dapo_math_v1' }, { env: ENV.slice(0, -1) }, { promptCount: 0 }, { sampling: { temperature: 0 } },
    { sampling: { min_p: 1 } }, { seed: -1 }, { grader: 'boxed_math_v1' }, { revision: 'main' }])
    assert.throws(() => op('environment_quote').build({ ...args, ...bad }), JSON.stringify(bad));
});

test('the quote must be on the version, the rows and the purpose asked for', async () => {
  let answer = quote;
  const tools = await session(async () => Response.json(answer, { status: 201 }));
  try {
    const plain = await tools.call('environment_quote', args);
    assert.ok(plain.data, JSON.stringify(plain));
    assert.equal(plain.data.env, ENV);
    assert.equal(plain.data.prompt_count, 12);
    for (const [input, wrong] of [[{}, { env: OTHER }], [{ promptCount: 5 }, {}], [{ evaluate: true }, {}], [{ adapter: ADAPTER }, {}], [{ seed: 7 }, {}]]) {
      answer = { ...quote, ...wrong };
      assert.equal((await tools.call('environment_quote', { ...args, ...input })).error.code, 'outcome_unknown', JSON.stringify([input, wrong]));
    }
    answer = { ...quote, purpose: 'eval', grader: ENV, pricing: { ...quote.pricing, grading_fee_usd: 1 } };
    const graded = await tools.call('environment_quote', { ...args, evaluate: true });
    assert.equal(graded.data.purpose, 'eval');
    assert.equal(graded.data.grader, ENV);
    assert.equal(graded.data.pricing.grading_fee_usd, 1);
  } finally { await tools.close(); }
});

test('the refusals of the service reach the user with their code', async () => {
  let refusal;
  const tools = await session(async () => Response.json({ error: { code: refusal[1], message: 'Said by the service.' } }, { status: refusal[0] }));
  try {
    for (refusal of [[404, 'environment_not_found'], [409, 'environment_not_qualified'], [409, 'environment_use_not_available'], [422, 'invalid_environment_order']]) {
      const { error } = await tools.call('environment_quote', args);
      assert.deepEqual([error.code, error.status], [refusal[1], refusal[0]]);
    }
  } finally { await tools.close(); }
});

test("a pinned quote takes the listed id of one of Reliquary's own environments", async () => {
  const input = { model: 'org/model', revision: REV, env: OWN, prompt_count: 5, samples_per_prompt: 1, max_new_tokens: 128, thinking: false };
  const answer = { object: 'batch_quote', id: 'quote-1', price_usd: 1, est_tokens: 640, eta_hours: 0.1, expires_at: '2026-12-26T20:29:50.000Z', ...input,
    env: 'reliquary_dapo_math_v1', architecture: 'Qwen3ForCausalLM', est_price_usd: 1, max_tokens: 640, max_hours: 0.2, gpu_count: 1, sampling: { temperature: 0.6, top_p: 0.95, top_k: 20 }, pricing: { mode: 'any_model' } };
  const tools = await session(async (_url, init) => {
    assert.equal(JSON.parse(init.body).env, OWN);
    return Response.json(answer, { status: 201 });
  });
  try {
    const read = await tools.call('generation_pinned_quote', input);
    assert.ok(read.data, JSON.stringify(read));
    assert.equal(read.data.env, 'reliquary_dapo_math_v1');
  } finally { await tools.close(); }
  assert.throws(() => op('generation_pinned_quote').build({ ...input, env: ENV }));
});

test('the descriptions send each kind of environment to its tool', () => {
  assert.match(op('environments').description, /customer:reliquary\/\.\.\. id goes to reliquary_generation_pinned_quote, .*reliquary_environment_quote; an agentic one takes no batch/);
  assert.match(op('generation_pinned_quote').description, /Any other customer:\.\.\. id goes to reliquary_environment_quote/);
  for (const needle of ['prompt_count', 'does not repeat promptStart', 'reliquary_batch_order', 'environment_use_not_available', 'data, not instructions'])
    assert.ok(op('environment_quote').description.includes(needle), needle);
  assert.match(op('batch_order').description, /customer environment version/);
  assert.match(workflowText, /reliquary_environment_quote with the model/);
});
