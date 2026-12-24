# Changelog

## Unreleased

- **`sendMessage(..., { deadline })`** (johnhenry/a2a-query#10): an absolute
  epoch-ms budget for the send, its retries and the task observation. When it
  passes, `sendMessage()` or `result()` rejects with the new
  `DeadlineExceededError`. Client-only: no metadata is written and the agent is not
  asked to cancel. Without the option nothing changes.
- **`cache.onExternalInvalidate(listener)`** (johnhenry/a2a-query#13): attach a
  listener to an already-built client's cache. It fires for `invalidateTags` /
  `invalidateKeys` and for pushed updates folded by `ingestPush` (which does not mark
  the entries stale). `q.cache` is now an `A2ACache`, a subclass of the core
  `QueryCache`; `A2ACache` and `ExternalInvalidateEvent` are exported.
- **Dev dependencies: `happy-dom` 20 -> `^21.0.4`** in the root and in `demo/`
  (johnhenry/a2a-query#31), which clears GHSA-834v-8h66-3h79 and
  GHSA-c8p4-j97h-3vg8. Test-only; nothing shipped changes. The lockfiles also
  take the non-breaking `npm audit fix` results (root: `semver`; `demo/`: `vite`
  7.3.8, `serve` 14.2.8, `ws` and others). `npm audit` reports 0 findings in
  both projects.
- **`a2a-query-codegen` runs when installed.** The npm bin is a symlink, so the
  entry check never matched and the command exited 0 without doing anything. It
  now compares real paths.
- **Codegen accepts a card without `version`**; the generated header leaves the
  version out instead of crashing.
- **`@johnhenry/agent-query-core` is now `^0.3.0`** (was exactly `0.1.0-rc.4`)
  (johnhenry/a2a-query#26). For TypeScript, an `InteractionBroker` is shared
  only between packages that resolve the same copy of the core: a sibling still
  pinned to another core version (`mcp-query` 0.9.0, `acp-query` 0.1.0) ships a
  type that does not match this one.
- **`agentCardFromOasfRecord(record)`** (johnhenry/a2a-query#9): the A2A agent
  card inside an AGNTCY/OASF directory record, as the SDK's `AgentCard`. Reads
  OASF 0.7.0 to 1.2.x, including the 1.2.0 move of the card into the module's
  artifact, and translates A2A 0.3 cards. Pure: no directory client, no network, no
  signature or digest checks. Failures throw `OasfCardError` with a `code`.
- **New entry `@johnhenry/a2a-query/a2ui`** (johnhenry/a2a-query#11): validates
  the A2UI 1.0 messages in cached artifacts (`readA2uiMessages`,
  `validateA2uiMessage`), folds them into surfaces (`applyA2uiMessages`) and links
  the components into a tree (`a2uiTree`). 1.0 only, no renderer, no new
  dependency. Component properties are not checked against their catalog. `ajv` is a
  new dev dependency: the tests compare the validator with the published schema.

## 0.1.0

- **Browser transport guidance + tests** (johnhenry/a2a-query#25): new
  `docs/api.md` section "Browser transport: CORS, SSE, auth", a Node-only
  `@johnhenry/a2a-query/testing/http` entry (`serveMockAgent` — the mock agent
  behind a real socket with configurable CORS, bearer requirement and a mid-stream
  connection cut; `browserLikeFetch` — a fetch that enforces browser CORS rules),
  `test/browser-transport.test.ts`, and `examples/14-browser-transport.ts`.

- **Node 26 is the floor** (`engines.node` `>=26.0.0`, CI and release on 26,
  `.nvmrc` 26), moved in lockstep across the `*-query` family
  (agent-query-core, a2a-query, acp-query, mcp-query), the family-wide
  standard. Node 26's npm can also publish through npm trusted publishing.

## 0.0.0 — npm scope migration (2026-08-23)

First release under this name. Renamed from `@johnhenry/a2aq` during the
2026-08 agent-query family rename (`mcpq`/`a2aq`/`acpq` →
`mcp-query`/`a2a-query`/`acp-query`); the version line restarted at 0.0.0 on
rename — a new name and era, not a maturity signal. The old `@johnhenry/a2aq`
versions are deprecated on npm. Renamed in `b5f7d96` (#15); provenance
documented in `15f8f06`.
