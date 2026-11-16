# Claude steer lifecycle

The pinned `@ai-sdk/harness 1.0.184` / `harness-claude-code 1.0.188` patches add an optional message ID to the existing steer/submit chain. Callers that omit it keep the upstream behavior. The Claude bridge forwards `command_lifecycle` through the existing `raw` stream event as `vgent-steer-lifecycle`.

Vgent keeps the accepted-but-not-started message actionable. Its server consumes `started` / `completed` events before forwarding later output, using the same ID as the queue, message bubble and manual-send endpoint. Merely resolving `experimental_steer()` does not imply application.

Both published runtime files and their source/types are patched. pnpm installs and desktop deployment apply these version-pinned patches; the bridge asset is included in the bootstrap recipe. Reassess these patches when upgrading either package, and remove them if upstream exposes equivalent identity and lifecycle support.

Validation: `engines/claude-steer.test.ts`, `queue-delivery.test.ts`, and `queue-durability.test.ts` cover receipt identity, reconnect, queued versus started, and late delivery/stop races without operating a user's live task.

Subscription quota is no longer patched in: since 1.0.188 the adapter forwards Claude Code's own `rate_limit_event` as a `raw` part. `server/src/engines/account-usage.ts` takes the quota out of it for the account cache and keeps the event out of the transcript; it still reads the `vgent-account-usage` shape an older bridge, attached to a turn frozen before the upgrade, would send.

# Claude question expiry

Claude Code's AskUserQuestion reaches the host through a PreToolUse hook in the bridge. Upstream registers that hook without a timeout, so the CLI gives up after its default ten minutes: Claude gets an error, finishes the turn, and the answer the user gives later goes to a bridge turn that no longer exists. The continuation then waits forever (thread stuck running, steers rejected), and the stale request left behind swallows the answer or keeps it buffered to auto-answer a later identical question.

The same two patches fix it at both ends:

- Bridge runtime (`@ai-sdk/harness` `src/bridge/index.ts` + `dist/bridge/index.{js,d.ts}`, and its bundled copy in `harness-claude-code` `dist/bridge/index.mjs`): `BridgeTurn.requestToolResult` takes an optional `abortSignal`. When it aborts, the request is withdrawn and its `toolCallId` remembered as expired; a `tool-result` for an expired id is dropped — never buffered, never handed to another request's `matches` — and the bridge emits a `raw` `vgent-tool-result-expired` event naming it, so the host can still deliver that answer.
- Claude bridge (`harness-claude-code` `src/bridge/index.ts` + `dist/bridge/index.mjs`): the hook passes the SDK's `signal` to `requestToolResult`, returning at once when the CLI stops waiting. The timeout itself is upstream's `questionTimeoutMs` setting since 1.0.188; `engines/src/claude-code.ts` sets it to a day (`ClaudeCodeEngineOptions.questionTimeoutMs` overrides it). The patch's own `HARNESS_QUESTION_TIMEOUT_SECONDS` is gone.
- Adapter session (`harness-claude-code` `src/claude-code-harness.ts` + `dist/index.js`): `createSession` tracks whether the bridge holds an open turn (opened by every `start`; closed by any turn's `finish` / `error`, an abort it sends, or the channel closing; on attach it takes the bridge hello's `state`, so a turn that ended while no host was attached counts as ended). `doContinueTurn` against an ended turn (on an open channel) collects the continuation's tool results and approvals and sends one `start` in the same conversation whose prompt tells Claude, in English, what came back (question texts and chosen labels, other tool results as JSON, approvals). A result the bridge reports expired goes the same way once the turn that gave up on it finishes. Until the new turn's `stream-start`, a `finish` (the ended turn's, or its replay after an attach) does not end the continuation, and that turn's own question error results are not forwarded over the user's answer. A turn wired on an already-closed channel fails at once. The late `start` has a new start id, so events the bridge still tags with the ended turn's id no longer reach the continuation; `buildLateStart` repeats the field list of upstream's two `start` builders and has to follow them on an upgrade. The adapter exports `__createClaudeCodeSessionForTesting` for the tests. The patched `dist` files drop their `sourceMappingURL`, since the maps no longer match.

Validation: `engines/claude-code-question.test.ts` drives the real bridge runtime over a WebSocket (abort withdraws, late result dropped and reported, no mis-delivery), checks that the bundled Claude bridge carries the fix, (over the harness's own key handshake, which replaced the bridge token in 1.0.184), and runs the adapter session against a scripted channel (in-time answer, answer after the turn ended, answer the bridge dropped mid-finish, attach replay, abort, closed channel). `VGENT_SMOKE=1 pnpm --filter @vgent/engines test claude-code-question.smoke` runs the real Claude Code with a five-second question timeout: an answer given in time, and one given after the question expired and the bridge turn ended; both must finish with the chosen color.

Upstream-worthy: the ignored hook `signal` and the unbounded `bufferedToolResults` / stale `pendingToolResults` are bugs in the published packages. Drop these hunks once upstream withdraws requests on the hook's signal, and has `doContinueTurn` handle a continuation whose bridge turn already ended.

# OpenCode apply_patch

`@ai-sdk/harness-opencode 1.0.187`, bridge only (`src/bridge/index.ts` + `dist/bridge/index.mjs`, the latter without its `sourceMappingURL`): `apply_patch` — what OpenCode gives GPT models in place of edit and write — goes on the wire as `edit`. Unmapped, the host did not know the tool, marked the call as an input error, and the approval answer for it was rejected as a malformed message.

The hold this patch used to carry for permission requests that arrived before their tool call is gone: since 1.0.171 the bridge sends the call before its approval request itself.

Validation: `engines/opencode.test.ts` checks that the bootstrap's bridge carries the mapping and no longer the hold. `VGENT_SMOKE=1 pnpm --filter @vgent/engines test opencode.smoke` runs real OpenCode on the machine's Codex login: one read turn, and one edit under `allow-reads` that must emit the call before its approval request and write the file once approved.

Upstream-worthy. Drop it when the bridge maps `apply_patch`.

# OpenCode input usage

The same pinned `harness-opencode 1.0.187` patch fixes `src/bridge/opencode-usage.ts` and its bundled `dist/bridge/index.mjs`. OpenCode's `Session.getUsage` (1.18.31 when this was found; the adapter pins 1.19.5 now and maps it the same way) has already removed cache reads and writes from `tokens.input`; the bridge incorrectly used that fresh-only number as the total and subtracted cache reads a second time. The mapping now sets `inputTokens.total = input + cache.read + cache.write` and `noCache = input`. Output still includes reasoning exactly once. Step sums and the session-difference fallback use the same mapping.

Both steps and totals carry `raw.vgentInputTokensIncludeCache` so the server can distinguish a corrected bridge from an older bridge still attached to a suspended turn. `message-usage.ts` converts those legacy streams and read-repairs saved OpenCode counts, with a per-usage `inputTokensIncludeCache` marker to make subsequent reads/writes idempotent. The originating run's engine takes precedence over the current thread's engine for forked history. The SDK can synthesize a total without `raw` when pausing for host input; the server inherits the preceding steps' marker for that total. Reads do not write task files or move sidebar activity; normal saves persist the repair.

Validation: `engines/opencode-usage.test.ts` executes the actual bootstrap bundle's usage modules, then the SDK and server conversions (high/low/zero cache hits, cache writes, reasoning, sums and session differences). `server/message-usage.test.ts`, `store/store.test.ts`, and `web/features/composer/contextUsage.test.ts` cover legacy continuations, mixed/forked history, repeated persistence, context percentage and pricing using the observed 354 fresh / 114944 cached task. The read smoke also asserts the real runtime's input buckets sum to its total.

Upstream-worthy: the input mapping. On an adapter upgrade, recheck its mapping and the compatibility marker together; do not remove the legacy reader while affected task files can still exist.

# OpenCode retry status

The same pinned `harness-opencode 1.0.187` patch, bridge only (`src/bridge/index.ts` + `dist/bridge/index.mjs`): when OpenCode reports `session.status` `retry`, the bridge still writes its warning to stderr and now also emits a `raw` event `{ type: "vgent-retry", status }` carrying OpenCode's own status (`attempt`, `message`, `next`), in a prompt turn and in a compaction. Upstream's `emitWarning` is diagnostic-only, so the host had no way to know the engine was retrying and the page said 「思考中…」 for as long as it kept trying.

`server/src/engine-retry.ts` reads the event; `runs/turn.ts` takes it out of the engine stream and publishes a transient `data-retry` part, and takes it back when the engine produces anything again.

Validation: `engines/opencode.test.ts` checks that the bootstrap's bridge emits the event in both places; `server/src/engine-retry.test.ts` and the retry case in `runs.test.ts` cover the parsing, the transient part and the record staying clean; `web/src/lib/threadChats.test.ts` runs the part through the real `Chat`.

Upstream-worthy: a retry is something a host wants to show. Drop the hunks once the adapter surfaces it as a stream part of its own.
