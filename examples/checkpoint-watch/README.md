# Checkpoint watch

A reference bot for the Reliquary Evaluations API. It orders an evaluation each time a model
checkpoint changes, stays under a spending limit, and compares the new scores with the previous
checkpoint's. One file, no dependencies, Node.js 22 or later. Copy it and change it.

It is the loop a training team or a subnet runs by hand today: a new checkpoint appears, someone
asks whether it is better, someone orders the same held-out sets again and reads two reports side
by side.

## Run it

```sh
cp watch.example.json watch.json          # name your model, sets and limits
export RELIQUARY_EVALUATIONS_KEY=rlq_...  # an evaluations:write key of your workspace

node checkpoint-watch.mjs tick --config watch.json --dry-run   # quote only: nothing is ordered
node checkpoint-watch.mjs tick --config watch.json             # one pass
node checkpoint-watch.mjs run  --config watch.json --interval 300
```

`tick` does one pass and exits, which suits cron and CI. The platform advances orders once a
minute, so a pass every one to five minutes is enough. `run` repeats `tick` in one process. Add
`--fail-on-regression` to `tick` to exit with status 2 on the pass that finds a regression.

The key stays in the environment. It is sent to the API origin only, never to the watched source,
and it is not written to the state file or the reports.

The bot orders without asking each time. The two limits in the configuration are therefore the
approval: whoever sets them authorizes any order up to `max_usd_per_order`, and up to
`max_usd_per_day` in 24 hours. There is no default, and `--dry-run` shows the price first.

## What one pass does

1. If an evaluation is in flight, it reads its status. Until that one ends, nothing else is
   ordered: the bot runs one evaluation at a time.
2. It reads which revision the watched source points at. A revision already handled under the
   same evaluation settings is left alone.
3. It asks for a quote. `price_usd` is the most the order can cost.
4. It orders only if `price_usd` is within `max_usd_per_order`, and if `price_usd` plus what the
   orders of the last 24 hours cost is within `max_usd_per_day`. Otherwise nothing is ordered and
   the reason is logged; it asks again when you change the limits, or later.
5. It saves the approval (quote, price, `Idempotency-Key`, `client_ref`) before sending the order.
   If the answer is lost, the next pass first asks the API whether the order exists, then sends
   the same request with the same key. The key is derived from the repository, the revision and
   the evaluation settings, so a retry or a second copy of the bot cannot place a second order.
6. On delivery it keeps `report.json` (only if its SHA-256 matches the one the evaluation
   states) and `manifest.json` (the service states no digest for it, and the report says so),
   writes `comparison.md` and `comparison.json`, and makes this checkpoint the reference for the
   next one.

Checkpoints that appear while an evaluation is running are skipped: the next pass after delivery
evaluates the newest one.

## Configuration

| Field                                                    | Meaning                                                                                                       |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `api`                                                    | API origin. Default `RELIQUARY_API_URL`, else `https://api.reliqua.ai`                                        |
| `watch.kind: "huggingface"`, `repo`, `ref`               | Follow a branch or tag of a Hugging Face model repository (default `main`)                                    |
| `watch.kind: "manifest"`, `url`, `revision_path`         | Follow a JSON document over https; `revision_path` is a dotted path to the full 40-character commit           |
| `watch.repo` or `watch.repo_path` (manifest)             | The repository, fixed or read from the document at a dotted path                                              |
| `evaluation.envs[]` (`env`, `set_id`, `problems`, `samples`) | What to run. `set_id` is required: scores are comparable only on the same frozen set                      |
| `evaluation.max_new_tokens`, `thinking`, `sampling`, `mode` | Sent with the quote as they are; see the Evaluations API reference                                         |
| `limits.max_usd_per_order`, `limits.max_usd_per_day`     | Required. There is no default ceiling                                                                         |
| `state`, `reports`                                       | Paths, relative to the configuration file. Defaults `checkpoint-watch.state.json` and `reports`               |

Read the sets offered now from the public catalog:

```sh
curl -s https://api.reliqua.ai/api/v1/evaluations/catalog
```

A manifest watch, for a publisher that announces its head in a JSON file:

```json
{ "kind": "manifest", "url": "https://example.org/head.json", "repo_path": "head.repo", "revision_path": "head.revision" }
```

## Reading the comparison

`comparison.md` has one row per set: the previous pass@1 with its 95 % interval, the new one, the
change in points, and a reading.

- **regressed** or **improved**: the two intervals do not overlap.
- **no clear change**: they overlap. More problems or more samples narrow the intervals.

Two checkpoints are compared only when both reports are complete and were ordered with the same
evaluation settings. An incomplete report is shown with its coverage and is never used as the
reference. After a change of settings, the next delivery starts a new reference.

## State and what the bot will not do

`checkpoint-watch.state.json` holds the reference checkpoint and its summary, the order in flight,
every order placed with what it cost, and the revisions already handled with their outcome.
Deleting a revision's entry under `handled` makes the bot look at it again: it finds the
evaluation already placed for that revision and settings instead of ordering a second one.

- It does not order again after a failed, cancelled or incomplete evaluation.
- It does not use webhooks: it polls, so it needs no public endpoint.
- It pays from the workspace balance of the key. It does not sign requests with a hotkey.
- A refusal that can clear by itself (`insufficient_balance`, `order_limit`,
  `evaluations_unavailable`) keeps the approved quote and sends the same order on later passes
  until the quote expires.
- A revision the service cannot evaluate (for example `model_unsupported`) is recorded and not
  asked again.

## Tests

`test/checkpoint-watch.test.mjs` runs the bot against an in-process stand-in for the API and the
watched source: `node --test test/checkpoint-watch.test.mjs` from the repository root.
