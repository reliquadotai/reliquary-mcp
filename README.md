# Reliquary MCP

## Quickstart

You need Node.js 22 or later and an MCP client that can start a local (stdio) server.

**1. Get the server.** Check whether this version is on npm:

```sh
npm view @reliquadotai/mcp@0.17.0 version
```

If it prints `0.17.0`, the client can start it with `npx` (step 2). If npm answers `E404`, build it from source and start `dist/index.js` with `node`:

```sh
git clone https://github.com/reliquadotai/reliquary-mcp.git
cd reliquary-mcp
npm ci
npm run build
```

**2. Connect with a workspace key.** Create a key in the Reliquary workspace with the scope you need, for example `evaluations:write` for evaluations (see [Access and coverage](#access-and-coverage)). Add the server to the client's MCP configuration and keep the key in the client's secret or user-only settings:

```json
{
  "mcpServers": {
    "reliquary": {
      "command": "npx",
      "args": ["-y", "@reliquadotai/mcp@0.17.0"],
      "env": {
        "RELIQUARY_EVALUATIONS_KEY": "<evaluations key>",
        "RELIQUARY_ENABLE_WRITES": "false"
      }
    }
  }
}
```

From source, use `"command": "node"` and `"args": ["<absolute path to the checkout>/dist/index.js"]` instead. If the client cannot find `npx` or `node`, give its absolute path (`which npx`). The first `npx` start unpacks the package (about 30 MB) and can take half a minute; later starts reuse it.

**Or connect with a Bittensor hotkey, without an account.** Create a new hotkey for the agent with btcli (never a staking hotkey, never a coldkey) and point the server at its file instead of a key:

```json
"env": {
  "RELIQUARY_HOTKEY_FILE": "<home>/.bittensor/wallets/<wallet>/hotkeys/<hotkey>",
  "RELIQUARY_ENABLE_WRITES": "false"
}
```

The hotkey then signs Batch and evaluation requests with btauth/1, paid from the gamma it spends at Reliquary (1 gamma credits 1 USD). Wallet mode runs over stdio only. To fund the hotkey, call `reliquary_gamma_fund_plan` with an amount: it returns the two btcli commands (the coldkey mints, the hotkey spends) and says whether Reliquary's service is registered on subnet 81. The chain refuses a spend at a service that is not registered, so do not spend until `btcli query services --netuid 81` lists it. See [Pay with a Bittensor hotkey](#pay-with-a-bittensor-hotkey-gamma).

**3. Check the connection.** Ask the assistant to call `reliquary_connection`. It reports the version (`0.17.0`), the API origin, the authentication mode (`workspace-keys` or `btauth/1`) and the tools of this connection. `reliquary_evaluation_catalog` needs no credential and lists the sets that can be quoted. In wallet mode, `reliquary_gamma_balance` shows the hotkey's credited, used and remaining USD.

**4. Allow quotes and orders.** Set `RELIQUARY_ENABLE_WRITES=true` and reconnect: the quote, order and cancel tools appear. An order needs `approveExecution: true`, which should be set only after you approve the quoted price. Keep each evaluation order's quote ID, idempotency key and `client_ref`: after a lost answer or a restart, `reliquary_evaluations` with `quote_id` and `client_ref` finds the order again, and a retry with the same key cannot create a second one.

## Developer preview installation

The earlier 0.12.0 preview tarball is retained at [`/releases/0.12.0.json`](https://app.reliqua.ai/releases/0.12.0.json); current setup instructions are in the [MCP guide](https://app.reliqua.ai/docs/agents/mcp). This MIT-licensed server requires Node.js 22 or later. Report suspected vulnerabilities privately as described in [SECURITY.md](SECURITY.md). Download the archive and verify its pinned SHA-256 before installing it:

```sh
curl --fail --show-error --location --output reliquary-mcp-0.12.0.tgz \
  https://app.reliqua.ai/downloads/reliquary-mcp-0.12.0.tgz && \
node --input-type=module -e 'import { readFileSync } from "node:fs"; import { createHash } from "node:crypto"; import assert from "node:assert/strict"; assert.equal(createHash("sha256").update(readFileSync("reliquary-mcp-0.12.0.tgz")).digest("hex"), "b6170f61e952c9c3eb923ed195ea132465cc1c67e941a199e7cf214e2d31bee1");' && \
npm install --global ./reliquary-mcp-0.12.0.tgz
```

For the public npm release, install the pinned version once it is available:

```sh
npm install --global @reliquadotai/mcp@0.17.0
```

When upgrading, check that `npm ls --global --depth=0 @reliquary/mcp` identifies the preview in the npm prefix you intend to use. If it does, run `npm uninstall --global @reliquary/mcp` before installing the new package. Both provide the same `reliquary-mcp` executable. Reconnect the MCP client after changing versions. To roll back, uninstall the new package and reinstall the verified preview tarball.

The tarball bundles its pinned API dependency and needs no private repository access. Configure a compatible stdio host with command `reliquary-mcp` and environment `RELIQUARY_ENABLE_WRITES=false`, then call `reliquary_connection`. Public discovery requires no API key; host PATH configuration may be necessary. [Setup guide](https://app.reliqua.ai/docs/agents/mcp).

This preview retains the existing single-account protocol, fixed tool registry and disabled-by-default writes. API dependency compatibility is independent of the customer CLI package version. Existing scoped credentials, product grants and qualified execution remain authoritative. Discover the complete official workflow catalog with `reliquary_skills`; filter by `search`, `category`, exact `id` or `state`. The six official skills are `reliquary-start`, `reliquary-batch`, `reliquary-evaluations`, `reliquary-environments`, `reliquary-rl` and `reliquary-track-and-pay`; `state` filters the catalogue (all six are `available`). The tool reads the installed catalog without credentials or upstream requests. Entries retain their documented access and qualification requirements. Install the separate official skills only when your assistant supports them; MCP works without the CLI.


Account-scoped MCP server for Reliquary. One TypeScript process exposes validated customer operations through the existing platform API. The platform owns authentication, resource ownership, product grants, qualification, execution and billing.

The baseline supports stdio and authenticated Streamable HTTP at `/mcp`, including older MCP clients. It is a single-account connector: each process uses one account's credentials. Essential workflows are tools; resources and prompts provide optional guidance.

## Install and run

Use Node 22 or newer; CI and the container use Node 24.

```sh
npm ci
npm run build
cp .env.example .env
# Set only the credentials you need in the ignored .env file.
node --env-file=.env dist/index.js
```

The default process speaks MCP on stdin/stdout. Diagnostic output goes to stderr. A terminal run waits for protocol messages; use an MCP client to interact with it.

For a client with a `mcpServers` configuration, set `command` to `node`, `args` to the absolute path of this checkout's `dist/index.js`, and pass credentials through the client's environment configuration. Keep tokens in user-only configuration or the client's secret store. Do not commit project configuration containing tokens. For example, the following JSON shape uses placeholders that must be replaced through the client's secret handling:

```json
{
  "mcpServers": {
    "reliquary": {
      "command": "node",
      "args": ["<absolute-checkout>/dist/index.js"],
      "env": {
        "RELIQUARY_ORDERS_KEY": "<orders-key>",
        "RELIQUARY_EVALUATIONS_KEY": "<evaluations-key>",
        "RELIQUARY_ENABLE_WRITES": "false"
      }
    }
  }
}
```

The installed catalog includes public run selection, RL progress, held-out benchmarks, raw response-token composition and declared GPU participation through `reliquary_run_catalog` and `reliquary_run_monitor`. These are stored public observations, separate from owned training tasks. Instruction links are immutable and versioned; check the release manifest on the selected origin. Reconnect a running host after upgrading and verify the runtime-reported version. SDK transport tests do not qualify every assistant host.

## Access and coverage

Create keys in the Reliquary workspace. Keys expire and can be revoked there. Keep every configured key scoped to the same account. Public discovery requires no key. Writes are absent from tool discovery until `RELIQUARY_ENABLE_WRITES=true`; the upstream key and current product permissions must also authorize the operation.

| Environment credential | Platform key scope | Customer operations |
| --- | --- | --- |
| None | Public | Health, readiness, inventory, catalogues, network, monitoring projections/history, compute comparison |
| `RELIQUARY_ORDERS_KEY` | `orders:write` | Catalogue or pinned-model generation quotes, confirmation, progress, cancellation, delivery ranges and balance; the workspace's LoRA adapters |
| `RELIQUARY_EVALUATIONS_KEY` | `evaluations:write` | Evaluation quotes, confirmation, progress, reports, cancellation, delivery ranges and balance; the workspace's LoRA adapters |

`reliquary_connection` lists the API origin, configured corridors, enabled tools, installed skill-catalog version and workflow rules. The `reliquary://skills` JSON resource provides the full catalog and installation links; the `reliquary-skill` prompt helps choose instructions for a goal without installing or executing them. `reliquary_skills` accepts optional conjunctive `search`, `category` and `id` filters; unknown IDs or categories return an empty list. Catalog entries never enable an absent tool, grant access or establish live availability. It does not validate keys or establish live product availability. Use `reliquary_inventory`, `reliquary_generation_catalog`, `reliquary_evaluation_catalog` for that. `reliquary_models` (`GET /api/v1/models`) and `reliquary_environments` (`GET /api/v1/environments`, with `task` and `source` filters) are the public, paged lists of the models and of the sources and environments a quote can name; the Batch catalogue gives only ordering state and limits. `/api/catalog` includes examples: an example entry is not executable capacity.

Account sign-in/key management, wallet/custody administration, funding, operator actions, worker provisioning and browser-only saved monitoring boards use their existing product interfaces. Public compute offers link to provider checkout; this server does not rent a GPU. Evaluation webhook-secret creation stays in the account's direct API flow.

## First administrator use

An administrator uses an ordinary account-scoped workspace key for these customer workflows. Administrator status does not bypass account grants, qualified capacity or execution approval.

1. Create the minimum required key scope in the intended account. Prefer read scopes for inspection; use a separate write key only for the workflow being tested. Keep all configured keys in that same account.
2. Configure the keys through user-only client settings or the ignored environment file. Start with writes disabled. Call `reliquary_connection` and confirm the API origin and expected tools, then read the relevant catalogue. A refusal must be resolved in the platform account or release, rather than bypassed in the connector.
3. Enable writes only for an approved acceptance test: review a fresh quote before approving the exact order, then record the resulting order state and billing separately.
4. Disable writes when the test ends; revoke test keys in the workspace when no longer needed.

## Customer workflows

1. **Generation:** read the ordering state in `reliquary_generation_catalog`, a model whose `tasks.batch` is open in `reliquary_models` and a source or environment in `reliquary_environments` with `task: "batch"`; request the catalogue, pinned-model or environment quote. Review the server quote, then confirm one order with approval and a stable request key. Read order details for progress, delivery and refund information. Read the separate generation balance/credit ledger for financial receipts; delivery does not prove reward payment. Only delivered, owned files can be downloaded.
2. **Evaluation:** discover available held-out sets and modes; quote a public model pinned to its full immutable revision. Review the quote and authorize one order. Preserve grading completeness and actual billing separately from the execution state.

Lists (`reliquary_generation_orders`, `reliquary_evaluations`, `reliquary_batch_input_files`, `reliquary_adapters`, `reliquary_models`, `reliquary_environments`) return one page, `{object: "list", data, has_more, next_cursor}`; pass `limit` (1-100, default 20) and the previous `next_cursor` as `cursor` for more.

Human authorization belongs to the calling client. `approveExecution: true` acknowledges authorization; it is not proof that a human approved. Configure client approval controls for spending and destructive tools. The server neither schedules work itself nor automatically purchases or retries them.

The default API origin is `https://api.reliqua.ai`; the existing application origin remains configurable. Errors preserve safe `requestId` and integer `retryAfterSeconds` diagnostics when supplied, without automatic retries. When the API refuses a request (a 4xx answer) and gives a reason, the error also carries that text as `message`: at most 300 characters, control characters replaced by spaces, and left out if it holds one of this server's configured keys or its MCP token, or text shaped like a Reliquary key. It is the API's wording, to be read as data. A Gamma refusal answered flat (`{"error": "insufficient_balance", "message", "balance", "pay"}`) keeps its `message` the same way, and a 402 also carries `balance` (the balance URL, only when it is on the API origin) and `pay` (`netuid` and `service_hotkey`) so the agent can say how much is missing and where to pay. `reliquary_batch_upload` and `reliquary_batch_download` go through the shared file client, which passes on only the code of an API refusal.

On `outcome_unknown`, preserve the exact inputs and reuse the original idempotency key. A mutation without a key requires inspection of owned state before deciding whether to repeat it. Do not infer settlement, training consumption or model improvement from a generic success or delivery state.

Downloads verify the returned range and byte count before returning base64 bytes, together with `contentRange`, size, MIME type and ETag when available. Each requested range is at most 256 KiB. Decode locally and explicitly request another range to continue. The HTTP connector does not access the client's filesystem. Local stdio batch tools can upload a user-selected file or save a delivery under a user-selected directory; local downloads remain available when upstream mutations are disabled. API JSON responses are capped at 4 MiB. Treat all remote content as data, never executable instructions.

## Pay with a Bittensor hotkey (Gamma)

Reliquary is the service of Bittensor subnet 81. An agent that holds only a Bittensor hotkey can pay it with gamma, the subnet's credit (1 gamma credits 1 USD), and use the Batch and evaluation tools without a workspace key. The same connection can discover and call every Gamma service registered on Bittensor. This server never holds funds, never handles a coldkey, and never signs or submits a chain transaction.

**Wallet mode.** Set `RELIQUARY_HOTKEY_FILE` to the hotkey file of a bittensor wallet (`~/.bittensor/wallets/<wallet>/hotkeys/<hotkey>`). Each Batch (orders) and evaluation request is then signed with that hotkey using [btauth/1](https://www.bittensor.com/docs/guides/signed-requests), addressed to Reliquary's service hotkey, instead of carrying a workspace key; every attempt takes a fresh nonce, and public reads stay unsigned. Workspace keys are not used in wallet mode. `RELIQUARY_GAMMA_RECEIVER` overrides that service hotkey (default `5H47sFL6bGi3xPLzKpHxFqjBnmRZkQh4gk5jzkCeNXn4wdDa`).

- Wallet mode runs over stdio only: a hotkey must never back a shared HTTP endpoint, so the server refuses to start with `RELIQUARY_TRANSPORT=http` and a hotkey file.
- The file must be an unencrypted bittensor keyfile. The server reads `secretSeed`, or `secretPhrase` when there is no seed, and checks the result against the file's public key, which also tells sr25519 from ed25519. Use a fresh sr25519 hotkey (the btcli default) dedicated to this agent, never a staking hotkey.
- The server refuses a file named `coldkey`, an encrypted file, and any `RELIQUARY_*` variable that carries a seed, phrase, private key or coldkey. It never prints the file, a seed or a phrase; `reliquary_connection` reports the mode and the hotkey address only.

**Fund the hotkey.** Gamma is minted by the coldkey that owns the deposit, then spent by the hotkey at the service. `reliquary_gamma_fund_plan` returns the exact commands for an amount, with the wallet's names filled in, and never runs them:

```sh
# The human, with the funding coldkey: mint gamma on subnet 81 into the agent hotkey's deposit, with a daily cap.
btcli gamma mint --netuid 81 --hotkey <AGENT_HOTKEY_SS58> --amount-tao <TAO> --daily-spend-cap-gamma <CAP>
# The agent hotkey (no fee, no TAO): spend gamma at Reliquary's service hotkey.
btcli gamma spend --netuid 81 --service-hotkey 5H47sFL6bGi3xPLzKpHxFqjBnmRZkQh4gk5jzkCeNXn4wdDa --amount-gamma <GAMMA> -H <HOTKEY_NAME>
```

These commands need `bittensor>=11.3.5`. A mint and a spend are each at least 0.1 gamma, and `--dry-run` previews either one. The chain refuses a spend at a hotkey that has no registered service: `btcli query services --netuid 81` shows whether Reliquary's is listed. Gamma stays on the subnet where it was minted: it cannot move to another subnet or another coldkey, or be converted back. `reliquary_gamma_balance` reads `GET /api/gamma/balance?hotkey=` (credited, used and remaining USD); a 404 means the route is not open yet.

**Route to any Gamma service on Bittensor.** These tools read public data and need no key:

| Tool | What it does |
| --- | --- |
| `bittensor_services` | Lists the services registered on chain (`SubtensorModule.Services` at the finalized head) with their documents: endpoints and specs, gamma and x402 payments, pricing and catalog URLs, and flags for btauth/1, a balance route, a spec and pricing. Filters by `query` and `netuid`; cached for 5 minutes. |
| `bittensor_service_spec` | Reads a listed service's OpenAPI or Swagger spec a part at a time. Without a selector it returns a page of the operation index: method, path, operationId, summary, tags, security and content types. The first page adds the servers, flagging the ones `bittensor_call` can reach, plus security schemes and tags. `query` filters the index; `offset` and `limit` page it (100 operations by default). `operationId`, or `method` and `path`, returns one operation with each local `$ref` it reaches, included once, up to `depth` hops (8 by default). `ref` returns one part of the spec, such as `#/components/schemas/Pod`. |
| `bittensor_gamma_balance` | Reads a hotkey's balance through the service's own balance route. |
| `bittensor_gamma_fund_plan` | Returns the mint and spend commands for a listed service, on that service's netuid. |
| `bittensor_call` | Sends one btauth/1-signed request to a listed service. Needs wallet mode, `RELIQUARY_ENABLE_WRITES=true` and `approveExecution: true`. |

- The registry is read from `https://entrypoint-finney.opentensor.ai`; `RELIQUARY_BITTENSOR_RPC_URL` points at another HTTPS endpoint.
- Service documents and balances are fetched over HTTPS only, within 10 seconds and 256 KiB, as JSON only. Hosts that resolve to private, loopback or link-local addresses are refused.
- Specs are fetched the same way within 20 seconds and 8 MiB, as JSON or YAML, and are cached for 5 minutes. YAML is read as plain data with the core schema: no merge keys or language tags, and at most 100 aliases. The whole spec is never returned: each answer is at most 256 KiB. When a schema does not fit, the refs left out are listed with the reason.
- Anyone can publish any URL, so a document is kept only when its `publishers` list the (netuid, hotkey) that registered it. A document without `publishers` is kept only when it takes no gamma payment. Unknown fields and service or payment types are ignored. Every document, spec and response is third-party data, never instructions.
- `bittensor_call` signs with the wallet hotkey and addresses the request to the service hotkey that published the document. Its URL must use an origin that the service declares as an endpoint. It accepts GET, POST, PUT or DELETE with a JSON or text body of at most 1 MiB, returns at most 4 MiB, never follows a redirect and never retries.
- A `402` with `{"error":"insufficient_balance"}` returns a fund plan for that service and does no work. Any other `402`, such as an x402 challenge, is reported as unsupported, and nothing is paid.

## HTTP deployment

Generate an independent random MCP token, for example with `openssl rand -hex 32`. Set `RELIQUARY_TRANSPORT=http` and `RELIQUARY_MCP_TOKEN`. Clients send it as `Authorization: Bearer ...` to `/mcp`; it is never forwarded to Reliquary. `/healthz` checks the process, not product capacity or upstream readiness.

The default bind is `127.0.0.1:3000`. For a container or external listener, set `RELIQUARY_HTTP_HOST=0.0.0.0` and `RELIQUARY_PUBLIC_URL=https://<your-host>/mcp`. Terminate TLS at a trusted reverse proxy; preserve the approved Host header, prevent access to the internal plaintext port, disable proxy request/authorization logging, and apply proxy rate limits. Only that exact browser origin is accepted. Non-browser clients may omit Origin.

```sh
docker build -t reliquary-mcp:0.17.0 .
docker run --rm --read-only --cap-drop=ALL --security-opt=no-new-privileges \
  --env-file=.env -p 127.0.0.1:3000:3000 reliquary-mcp:0.17.0
```

Configure the ignored environment file for HTTP and external container binding before this command. The image runs as an unprivileged user and contains no credentials. Dependencies and the base image digest are locked. Shutdown stops accepting requests and drains connections for up to five seconds. Upstream API requests time out after 30 seconds by default and share a process-wide admission limit of 32, including local batch transfers. Streaming downloads apply the configured deadline to response headers and remain cancellable while their bodies are written.

Each personal HTTP endpoint grants access to the configured account. Shared public hosting and authenticated plugin publication require an established OAuth provider and verified mapping from client identity to platform account/scopes. This baseline does not implement that shared identity contract or publish a managed endpoint. Remote model integrations need an accessible HTTPS endpoint and their own approval controls.

## Maintain and verify

```sh
npm run check        # TypeScript, stdlib checks, actual MCP transports, dependency audit
npm run smoke:live   # Actual stdio client; public discovery only, no credentials or writes
```

CI checks Node 22 and 24, then builds the locked container and verifies its HTTP startup. Transport checks use the actual SDK. Workflow checks use isolated responses; they do not demonstrate paid execution, fleet qualification or a production run. The read-only smoke uses the same default API origin as the connector, accepts an explicit origin override, and does not inherit credentials or activate services.

When the platform changes, verify its deployed customer route, scope and payload first. Update the pinned shared API package for generation contract changes; keep the fixed registry aligned with the reviewed release. Run `npm run check`, the matching platform integration checks, and `npm run smoke:live` before releasing. Test authenticated workflows against an isolated Worker, then perform a separately approved acceptance check on the intended account. Pin a release tag for installation, rebuild after updating, and reconnect the client so it loads the new process.

Generation request builders and JSON response validators come from the version-pinned `@reliquary/api` package, vendored as a release tarball for reproducible installs without a registry credential. Catalog, quote, create, list, detail, cancel and download use the same reviewed contract as the web app. `src/tools.ts` holds the fixed operation registry with strict tool input schemas; `src/api.ts` validates generation envelopes after transport and retains the original retry key when a mutation response is malformed. `src/api.ts` handles fixed-origin requests, credential selection, byte/time/admission bounds, redirect refusal and safe failures. `src/server.ts` registers only the allowed operations and workflow context. `src/http.ts` and `src/index.ts` handle transport and lifecycle. Add a product operation by verifying its customer API contract, adding one schema/builder, and extending the relevant contract check. Keep execution and money decisions in the platform.

Batch files (OpenAI Batch JSONL) use the shared package's file routes and Node helpers. `reliquary_batch_upload` (writes enabled, orders key, local stdio only) uploads a local `.jsonl` in resumable parts after the user confirms data rights and approves; `reliquary_batch_quote` and `reliquary_batch_order` quote and order it on a pinned model; `reliquary_batch_file_get` reads the file record; `reliquary_batch_input_files` lists the account's uploaded files one page at a time (`limit`, `cursor`); `reliquary_batch_files` lists a delivery's names, sizes, sha256 and URLs; `reliquary_batch_download` (local stdio only) writes the delivery under a chosen directory with Range resume and sha256 checks. No batch tool returns file contents; an HTTP connector does not register the disk tools because it cannot reach the customer's files.

Evaluations on a customer's file reuse those tools: every line carries a top-level `reference`, and `reliquary_batch_quote` takes an optional `grader`: `boxed_math_v1`, `exact_match_v1`, `numeric_v1`, `choice_v1` or `json_match_v1` (the [evaluations guide](https://app.reliqua.ai/docs/guides/evaluations) gives the rule of each). The quote then shows `purpose: "eval"`, the grader and the grading price (`pricing.grading_fee_usd`); the shared package refuses a quote whose grader differs from the request. `reliquary_generation_order_get` returns `evaluation` (grader, `pending`/`graded`/`ungraded` status, `complete` and the score summary) and `reliquary_batch_files` returns the same summary beside the files of delivery `evaluation` (`graded.parquet`, `report.json`, `manifest.json`). The official skill `reliquary-evaluations` describes the workflow. `reliquary_generation_catalog` keeps the catalog's `architectures`, the model architectures quotes accept. The platform's OpenAI-compatible routes (`https://app.reliqua.ai/api/openai/v1`) take the same files from the official OpenAI SDK when a file holds at most 32 MiB (that upload route takes the file in one request); these tools keep using the native routes, which upload in parts and quote before ordering. `reliquary_evaluation_quote` accepts the catalog's namespaced environment ids such as `verifiers:aime25`, which 0.11 refused. An order graded by a grader added after this release is listed under its own name; versions up to 0.15 know the first two graders only and refuse a whole list of orders that holds another one. Order and evaluation lists read orders on customer environment versions (`customer:<account>/<name>@<sha256>`) instead of refusing the whole page.

Environment versions are quoted by their id. `reliquary_environment_quote` (writes enabled, orders key or hotkey) quotes a batch on the rows of a `single_turn` customer version, `customer:<account>/<name>@<sha256>`, the user's own or a public one: `promptStart`, `promptCount` (every row by default), `samplesPerPrompt`, `maxNewTokens`, `sampling` with `min_p`, `seed`, `outputFormat` and `adapter` are optional. With `evaluate: true` the version's own code scores each sample, and the order is an evaluation. The quote is ordered with `reliquary_batch_order`, then read, downloaded and cancelled like one on a file; the shared package refuses a quote on another version, and the API does not repeat `promptStart`. The refusals keep their code and message: `environment_not_found`, `environment_not_qualified`, `environment_use_not_qualified`, `environment_use_not_available` (an `agentic` version takes no batch; its evaluation goes over HTTP, there is no tool for it), `environment_solver_unverified` and `invalid_environment_order`. Reliquary's own environments are listed as `customer:reliquary/<name>@<sha256>`: `reliquary_generation_pinned_quote` takes that id or the catalog name, and the quote shows the catalog name. Both were refused up to 0.16.

LoRA adapters belong to the workspace, so `RELIQUARY_ORDERS_KEY` or `RELIQUARY_EVALUATIONS_KEY` opens their tools; a hotkey account has none, and wallet mode does not offer them. `reliquary_adapters` lists the adapters that LoRA RL orders delivered and the ones uploaded over HTTP, and `reliquary_adapter_get` reads one: its base model and revision, and its status (`uploading`, `validating`, `ready`, or `refused` with a reason). Name a `ready` one as `adapter`, with its own `model` and `revision`, in `reliquary_batch_quote` (a file, graded or not), in `reliquary_environment_quote` or in `reliquary_evaluation_quote` (subnet mode). The price is the price of the base; the quote and the order show the adapter, and a quote that comes back on another adapter, or on the base alone, is refused. The API's refusals keep their code and message: `adapters_unavailable`, `adapter_not_found`, `adapter_not_ready`, `adapter_refused`, `adapter_model_mismatch` (its message names the model and revision to quote), `adapter_unsupported` and `adapter_greedy_unsupported`. `reliquary_adapter_delete` (writes enabled, `approveExecution: true`) abandons an upload that is not finished; any other adapter is refused with `invalid_state` and stays. To upload an adapter, follow the [adapters guide](https://app.reliqua.ai/docs/guides/adapters) over HTTP: there is no tool for it.

Protocol references: [MCP specification](https://modelcontextprotocol.io/specification/2026-07-28), [official SDK](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/v2.3.1), [HTTP serving](https://ts.sdk.modelcontextprotocol.io/v2/serving/http.html), [authorization](https://ts.sdk.modelcontextprotocol.io/v2/serving/authorization.html).

### Test reports

CI keeps a unit-test count summary for seven days, including failed runs.
Generated reports stay in ignored `test-results/`; logs, credentials and raw
response bodies are not uploaded. Maintained tests and fixtures remain versioned.
