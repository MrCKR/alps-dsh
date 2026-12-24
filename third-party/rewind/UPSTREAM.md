# Rewind source provenance and local adaptations

- Upstream: https://github.com/gulagala001/dsh-undo-plugin
- Release/tag: `v0.1.16-dsh.0.2.2-rc.3`
- Commit: `ebef854d688e1e481abae04dbfb1a3f2ec8844b2`
- License: MIT, Copyright (c) 2026 gulagala001 and DeepSeek (upstream portions).
- Original notices are retained in `LICENSE`, `LICENSE.DSH`, and `THIRD_PARTY_NOTICES.md`.
- This directory is a reviewed local fork used by alps-dsh; it is not an independently installed upstream bundle.

## Kept upstream behavior

In-place append-only model-surface rewind; draft/attachment refill; reviewed, conflict-checked file restoration; undo of the latest rewind; rescue journal and crash recovery; storage ownership and garbage-collection locks; user-only confirmation; explicit incomplete-backup reporting.

## Local changes

1. Runtime routes use `/api/my-dsh-rewind/`, storage uses `$DSH_HOME/plugin-data/my-dsh/rewind-v1`, and maintenance-message/root-engine identities are local to alps-dsh.
2. Third-party writes through `appendPluginRecord()` were removed. Commit/recovery witnesses are empty `developer/message` records inside legal native step/turn brackets. Their source contains `kind: 'my-dsh-rewind'` and `rewindRecord` metadata. Empty content is omitted from derived model messages.
3. Commit event accounting and hidden maintenance steps include those brackets. Recovery preserves the full witness bracket boundary.
4. Incomplete backup gaps are persisted through the engine's existing error-change journal. Gap-save failure propagates, preventing an operation from proceeding without a durable failure record.
5. Client refresh watches the native empty developer commit receipt. Header registration uses a declaration-owned slot injection.
6. The Client is built against local Button/Tooltip/Modal adapters, with React/ReactDOM as the only browser externals. It does not import Harness Client component packages at runtime.
7. Host and Client lifecycles use alps-dsh's shared module switch. The unused upstream root-lease wrappers are not invoked or retained in the Client bundle.
8. `lib/format.mjs` stays a separately packaged runtime resource beside the upstream package manifest, preserving its relative metadata reads. A real installed-SDK import regression covers the final Host bundle as well as source-level engine tests.
9. Rewind confirmation shows only the question and actions in the normal case, retaining blocked plans and error feedback.
10. Surface replay keeps tool lifecycles together at the retained-prefix boundary. A changed historical tool result replays with the assistant call that advertised it and its sibling results, with fresh call IDs in the new step.
11. For DSH `0.3.0-rc.3` (`session-store-package`, `session-construction-data`, `webserver-auth`, and Cordis `4.2.1`), `src/conversation.mjs` replaces removed `Session.fromRestore`/`Session.create` with `foldSurface` + `validateSessionLog` from `@deepseek-ai/dsh-session-store` and `deriveEventMessage` from `@deepseek-ai/dsh-session`; `src/shared.mjs`, `src/index.mjs`, and `src/client/slot-decoration.mjs` replace removed `ctx.root` with `ctx[Context.root]` / `Symbol.for('cordis.root')`; `src/index.mjs` replaces removed `ctx.connection.requestRejection(req)` with `auth: 'required'` on `ctx.webServer.register(...)` (accepting the WebServer-authorized owner `peer` or falling back to `ctx.connection.admit(req)`); `lib/format.mjs` is rebuilt from installed `@deepseek-ai/dsh-session-format-catalog@0.3.0-rc.3` with `@deepseek-ai/dsh-session`, `@deepseek-ai/dsh-session-store`, `@deepseek-ai/dsh-llm`, and `@deepseek-ai/cordis` externalized; and `test/engine.test.mjs` constructs offline `Session` fixtures via `Session.fromData` + `ArraySessionData` + `checkSessionLog`.
12. Session-switch performance: read-only `/api/my-dsh-rewind/{state,candidates,attachment}` requests bypass `maintenance.run` owner-file fsyncs; `RewindEngine.getState` skips cold native session log reads when a session has no `hiddenRanges` or `internalRanges`; `RewindView`/`RewindStats`/`RewindFlow` pass host hooks and entries straight through when a session has no hidden ranges/turns/steps; and `Controls` scopes its `MutationObserver` to `[data-conversation-content]`, ignores mutations inside non-user/non-steering rows, coalesces scans via `requestAnimationFrame`, and aborts superseded state fetches.

The upstream's read-only legacy marker recognition remains for inspection. New production code emits no `plugin:` event records.

## Verification

The unmodified pinned engine passed 80 upstream tests against installed DSH `0.2.2-rc.3`. The locally adapted, namespaced copy also passed all 80, plus 7 strict-codec, cold-restore and fault-injection cases. Client integration has 7 isolated tests, including commit refresh, unmount cleanup and modal focus/keyboard semantics. All file mutations in these tests use disposable fixtures, never the user's sessions or project files.

The same Host suite was re-run unchanged against installed DSH `0.2.2-rc.5` and passed; the vendored engine needed no source change for that release, so `src/` and `lib/` still match the pinned upstream commit. Only the declared requirement range changed here: `engines.dsh` and the `dsh-session`/`dsh-llm` peers now read `>=0.2.2-rc.3 <0.2.3-0` instead of the single prerelease `0.2.2-rc.3`. The Host composes a bundle only when the declared range admits the running release, so the old pin made alps-dsh itself ineligible. The `version` field and the `devDependencies` still name the upstream release; they are metadata from the fork point, not runtime constraints.

Run the checked-in test commands described by the project README. Test success is not a claim that the real Electron interface was visually exercised.
