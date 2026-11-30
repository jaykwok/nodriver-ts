# Changelog

All notable changes are recorded here. The project follows [Semantic Versioning](https://semver.org/); before 1.0, minor versions may contain breaking changes.

## 1.2.0 — 2026-11-30

### Breaking changes & migration

- `Browser.launch()` now defaults to `transport: 'pipe'` when `detached` is not enabled (binding no TCP debugging port, with `browser.endpoint === undefined`). When `detached: true` is passed, `transport` still defaults to `'websocket'`.
  - **Migration**: callers that read `browser.endpoint`, attach external tools via `Browser.connect({ endpoint })`, or hand off a browser with `browser.release()` should pass `transport: 'websocket'` (or `detached: true`) explicitly.
- `InputPolicy.pointerGrid` in `mode: 'human'` now defaults to `'auto'`, automatically quantizing pointer coordinates to the tab's physical device-pixel grid inferred from `Page.getLayoutMetrics` (`layoutViewport` vs `cssLayoutViewport`) with zero extra CDP round trips. Pass `pointerGrid: false` explicitly to disable quantization in human mode.
- `Element.fill()` now explicitly rejects non-text `<input>` types (`checkbox`, `radio`, `file`, `button`, `submit`, `reset`, `range`, `color`, `hidden`, `image`) with `ActionabilityError`, and `Element.select()` throws `ActionabilityError` listing available options when none of the requested values or visible labels match (instead of silently clearing the selection).
- MCP `snapshotMode: "interactive"` (the default for `snapshot: true` follow-up snapshots) now defaults to `includeBoxes: false` (omitting `@x,y WxH` boxes while keeping `offscreen` markers) for compact token output; use `browser_snapshot` (which still defaults to `includeBoxes: true`) or `snapshotMode: "viewport" | "full"` when coordinates are needed.
- `nodriver-mcp` CLI now rejects combining `--virtual-display` with `--headless` explicitly.
- MCP responses now emit monotonic session-scoped short aliases (`t1`, `t2`, ... for `tabId`, and `f1`, `f2`, ... for `frameId` and `parentId`, matching element refs `e1`, `e2`, ...) across all tools, `browser://state`, `browser://events`, snapshots, downloads and remote handoff status. Aliases are never reused after tabs close or after `browser_close` / `release()`.
  - **Backward-compatible input**: every MCP tool input still accepts both short aliases (`t1`/`f1`) and raw CDP target/frame IDs, resolving both to the same underlying tab/frame state.
  - **Migration**: clients that previously matched MCP `tabId` directly against raw CDP `targetId` (e.g. `browser.tabs.find((t) => t.id === tabId)`) should treat MCP `tabId`/`frameId` as opaque identifiers returned by MCP tools or resolve them via `BrowserMcpSession.tab(tabId)` / `resolveTabId(tabId)`.
- MCP navigation, snapshot and handoff completion results (`browser_open`, `browser_navigate`, `browser_history`, `browser_snapshot`, `browser_handoff`, `browser_handoff_wait`) now return compact tab info (including passively tracked `title` and `openerTabId`, without repeating `inputPolicy` and `lastInput` on every step). Full tab metadata including `inputPolicy` and `lastInput` remains available on `browser_tabs` and `browser://state`.
- `browser_scroll` now routes through the shared action lifecycle (`waitFor`, `snapshot`, `snapshotMode`, `snapshotRoot`, action summary) and accepts `ref` together with `direction`/`pages` or `deltaX`/`deltaY` to scroll a specific container (combining `ref` with pointer coordinates `x`/`y`, combining `direction` with non-zero `deltaX`/`deltaY`, or passing `pages` without `direction` is rejected with `TypeError`).

### MCP server & agent ergonomics

- Adds `browser_batch` (bringing default tools to **28**; `--toolset core` registers **26** core tools by omitting `browser_environment` and `browser_input_policy`; enabling all optional tools yields **32**): executes up to 20 deterministic UI steps (`fill`, `type`, `select`, `check`, `click`, `click_at`, `hover`, `press_key`, `scroll`, `wait`) in one round trip on the same document, stopping remaining steps immediately on navigation, JavaScript dialog, tab close or error and reporting exact `completedSteps`, `stoppedEarly` / `stopReason` and `stepResults` so completed steps are never replayed.
- Unified `snapshot: true` + `snapshotMode: "interactive" | "viewport" | "full" | "diff"` across actions (`browser_click`, `browser_click_at`, `browser_hover`, `browser_drag`, `browser_fill`, `browser_type`, `browser_press_key`, `browser_select`, `browser_check`, `browser_scroll`, `browser_batch`, `browser_upload`), navigation tools (`browser_open`, `browser_navigate`, `browser_history`), `browser_wait` and `browser_dialog`:
  - Follow-up snapshots after iframe actions automatically follow the target child frame and fall back to the main frame if the action triggered navigation or detached the iframe. When a popup tab self-closes after an action (such as an OAuth callback), `snapshot: true` automatically falls back to snapshotting its still-open opener tab.
  - `browser_dialog({ snapshot: true })` answers the dialog via the interrupt path first (forwarding `timeout`/`signal` cleanly) and then queues the follow-up snapshot behind any unblocked pending action so it observes settled page state without racing mid-transition.
- Incremental snapshots, landmarks, compact text renderers and parameterized resources:
  - `browser_snapshot` adds `diff: true` (and actions support `snapshotMode: "diff"`) to return compact structural deltas (`added`, `changed`, `removed`, `unchangedCount` plus `+`/`~`/`-` text lines) against the previous snapshot of the same frame and document generation, automatically falling back to a full snapshot on first call or cross-document navigation. Truncated snapshots include a `landmarks` navigation summary (`navigation`, `main`, `search`, `form`, `complementary`, `contentinfo`, `banner`, `region`) extracted from the full tree.
  - `interactiveOnly: true` preserves semantic feedback containers (`alert`, `alertdialog`, `status` and `aria-live="polite"|"assertive"` regions) together with their descendant `StaticText` messages so validation errors and toasts remain visible.
  - `browser_snapshot` adds `includeBoxes?: boolean` (default `true`; `false` omits `@x,y WxH` and sets `box: null` while keeping `offscreen` markers), clips subframe `viewportOnly` and `offscreen` checks against parent iframe viewports (`frameViewportClip`), includes document `title` and scroll position/percentage (`Viewport ... | Scroll y=.../... (...%)`), and eliminates N+1 `DOM.describeNode` password-masking round-trips by reusing `DOMSnapshot` attributes when present while failing closed to `DOM.describeNode` (and masking on failure) for any omitted node.
  - `browser_find`, `browser_network({ action: "read" })` and `browser_console({ action: "read" })` now render compact single-line text summaries while preserving full `structuredContent`.
  - Registers three parameterized MCP `ResourceTemplate`s (`browser://tabs/{tabId}/snapshot`, `browser://tabs/{tabId}/network`, `browser://tabs/{tabId}/console`) alongside the two static resources (`browser://state`, `browser://events`).
- Action waiting, downloads receipts, `openerTabId` and upgraded `browser_wait` / `browser_scroll` / `browser_find`:
  - Actions add `waitFor: "settle"`: waits for a short isolated-world `MutationObserver` + `PerformanceObserver('resource')` quiet window (zero `Runtime.enable`, zero `Network.enable`, interrupted immediately by dialogs or navigation) for SPA updates that do not trigger full loads.
  - Actions automatically include a `downloads` receipt array when any download starts on the tab during the action, and tabs opened by another tab expose compact `openerTabId` aliases in `browser_tabs` and action summaries.
  - Expanded `browser_wait`: supports `ref` (with already-detached/navigated refs immediately satisfying `state: "detached" | "hidden"`, while unknown/wrong-tab/wrong-frame refs still throw `StaleElementError`), `selector` (including `{ role, name?, exact? }`) with `state: "attached" | "visible" | "hidden" | "detached" | "enabled"` (keeping `visible` as a backward-compatible alias), O(N) password-safe visible `text` / `textGone` (with closed-shadow fallback), `url` substring/`*` glob, and `loadState: "domcontentloaded" | "load" | "networkidle"` (via passive `Page.lifecycleEvent`, without enabling `Network`, rejecting cleanly on subframe detach). Any open or mid-wait JavaScript dialog aborts waiting immediately and returns `{ matched: false, interruptedByDialog: true, dialog }`.
  - Upgraded `browser_scroll`: supports container scrolling (`ref` + `direction`/`pages` or `deltaX`/`deltaY`), inner SPA scroll-container detection and `scroll: 'dom'` handling when `ref` is omitted, optional `snapshotRoot` to scope follow-up snapshots to a container ref, axis-aware `inspectScrollContext()` traversal (walking past single-axis inner containers), explicit `ActionabilityError` refusal for offscreen containers (instead of silently scrolling the outer page), safe wheel-anchor selection via `hitTestPoint()`, `waitForFrame()` readback, and structured movement/boundary receipts (`moved`, `scrollLeft`, `scrollTop`, `scrollWidth`, `scrollHeight`, `clientWidth`, `clientHeight`, `atTop`, `atBottom`, `atLeft`, `atRight`).
  - Upgraded `browser_find`: adds `{ role, name?, exact? }` AX-tree queries with Chromium internal AX-role normalization (`option` matches `MenuListOption`/`ListBoxOption`, `combobox` matches `PopUpButton`; zero `Runtime.enable`), pre-limit `visible` and `enabled` filtering, `allFrames: true` (tolerating detached subframes mid-search), and batched per-frame `describeMany()` (one isolated-world call per frame and zero `Accessibility.getPartialAXTree` calls for role queries).
- `browser_evaluate` and MCP security hardening:
  - `browser_evaluate` accepts optional `ref` bound as `el` alongside `arg`, passing `el` via a stealth non-enumerable self-deleting `globalThis` getter (`__$<hex>`, zero `document.addEventListener`, `CustomEvent` or `"nodriver"` identifiers) with `ObjectGroupScope` cleanup, `isConnected` verification, frame consistency checks and the existing JSON size envelope.
  - `readState()` sanitizes corrupted JSON `SyntaxError`s into `corrupted state file` without echoing raw file bytes; HTTP `serveFetch` returns `400` on malformed `Host`/URL headers; remote handoff bounds `/input` body reads (5 s timeout), records short `displayTabId` in audit logs, and attaches `HandoffActiveError.handoffId`; HTTP modern factory skips per-POST listener churn (`skipResourceBroadcast`).
- Actionable tool errors & input ergonomics:
  - Tool errors now include `retryable` (marking deterministic contract errors like non-text `fill()`, uncheckable `setChecked()`, or non-`<select>` `select()` as `retryable: false` with concrete tool-switch `hint`s), `reason` (for `StaleElementError` / wrapped `InputActionError`), `causeError`, and concise `hint`. Failed `browser_click` calls run a bounded 500 ms `diagnoseObstruction()` probe (`inspectScrollContext` + `hitTestPoint` + closed shadow traversal, password-safe) and attach `obscuredBy` (with a clickable ref when obscured by an overlay) and `targetState` diagnostics (`disabled`, `visible`, `inViewport`).
  - `browser_click` and `browser_click_at` accept `modifiers?: ("Alt" | "Control" | "Meta" | "Shift")[]` (always released in reverse order in `finally`); `browser_press_key` accepts `repeat` (`1..20`, using the tab's seeded PRNG pause in human mode and reporting `completedRepeats` on partial failure without replaying); `browser_fill` adds `submit`; `browser_type` adds `replace` and `submit` (defaulting `waitFor` to `"auto"` when `submit: true`); `browser_input_policy` accepts `pointerGrid: "auto" | false | { scale, phase? }`; `browser_upload` runs through the shared action wrapper.
- Visual marks, network diagnostics and opt-in console observation:
  - `browser_screenshot` now supports `maxWidth` on unmarked viewport screenshots as well as `marks` (default `1280` when `marks` is set and `scale` is omitted, preventing 4x PNG overhead on 2x displays), reuses `deviceScaleFactor` cleanly, adds `includeFrames: true` to label visible elements across iframes clipped to each ancestor iframe viewport (`frameViewportClip`), and renders a compact single-line text legend alongside structured `legend`.
  - `browser_network` now records `requestId`, HTTP `method` and `Network.loadingFailed` failures (`failed`, `errorText`, `canceled`), adds `onlyErrors` and case-insensitive `resourceTypes` filters, and adds host opt-in `action: "body"` (`allowNetworkBody` / `--allow-network-body`, disabled by default and always refused in `readOnly` mode; pre-decode byte slicing for text/JSON only, UTF-8 safe byte cap defaulting to 32 KiB / max 128 KiB, with structured `binary-content`, `request-failed` and `evicted` responses).
  - Adds `browser_console` (read-only observation tool): uses `Log.enable` only by default (zero `Runtime.enable`) to capture browser/network/security/deprecation logs across the tab and dynamically attached OOPIFs with `levels`, `onlyErrors` and `filter` queries, releases `Runtime.RemoteObject` handles immediately, sends `Log.disable` on `stop`, preserves sticky `runtimeEnabled` across stop/restart once `includeRuntime: true` was enabled, and gates `includeRuntime: true` behind host opt-in `allowConsoleRuntime` (`--allow-console-runtime`, disabled in `readOnly` mode).

### Core library & raw sessions

- Exports, errors, browser lifecycle and stealth alignment:
  - Root entry point exports `FailedRequest`; `HandoffActiveError` adds structured `handoffId?: string`.
  - `maskHeadless: true` and `Tab.setEnvironment()` now synchronize UA/UA-CH/locale/timezone overrides across Dedicated, Shared and Service Workers (in addition to pages and OOPIFs); `locale` no longer implicitly rewrites `Accept-Language` unless `acceptLanguage` is explicitly configured; `benchmarks/audit-checks.ts` adds HTTP `Sec-CH-UA` / `Sec-CH-UA-Mobile` brand and mobile consistency checks.
  - `Browser.launch({ webRtcIPHandlingPolicy })` now also applies to new/empty persistent `userDataDir` profiles (still refusing non-empty existing profiles owned by the caller).
  - `BrowserProcess.captureDiagnostics()` awaits brief child-exit and stderr-flush windows so pipe-mode startup exits reliably include `exited: true`, `exitCode` and `stderr`; fixes a `startAttach` race in `Browser`; `windows-guardian.cs` waits infinitely (`0xFFFFFFFF`) once released instead of polling at 50 Hz; `XvfbSession` unrefs unbound child processes cleanly; `Network.route(RegExp)` extracts literal URL prefixes to narrow CDP Fetch glob patterns and narrows patterns again on `remove()`.
- Element flat-tree accuracy, `WaitOptions` coverage and human-mode interaction:
  - Composed-tree ancestor checks across `Element` (`isInComposedTree`, `labelToClick`, `localPoint`, `verifyOopifPoint`, `receivesPointer` and `unobscuredInSession`) and `withClosedShadowRoots()` now follow the W3C flat-tree specification (excluding unslotted light-DOM children of shadow hosts and fallback content inside populated `<slot>` elements), and `Element.unobscuredInSession()` falls back to zero-`DOM.enable` / zero-`DOM.getDocument` closed Shadow DOM discovery when the target lies inside a closed shadow root. `DOM` queries skip detached shadow roots cleanly and tolerate closed roots that vanish mid-scan; `DOMSnapshot` bounds-checks `childDocumentIndex`; `hitTestPoint()` uses exact floor rounding, skips closed-shadow discovery when `includeClosedShadow: false`, and resolves `Text` node slots safely.
  - `Tab.handleDialog()`, `Tab.screenshot()`, `Element.describe()`, `Element.focus()`, `Element.upload()`, `Element.screenshot()`, `Element.select()` and new `Locator.select()` all accept `WaitOptions` (`{ timeout, signal }`).
  - `Element.screenshot()` captures the unclipped border box via `DOM.getBoxModel` (falling back to `DOM.getContentQuads` on `-32601`); `Element.fill('')` clears non-empty values via `Backspace`; `Element.setChecked()` supports ARIA checkables (`role="checkbox"|"radio"|"switch"|"menuitemcheckbox"|"menuitemradio"`); `Element.select()` matches by option value or visible label, reports available options (or combobox guidance) in `ActionabilityError`, and uses real keyboard `ArrowDown`/`ArrowUp` navigation in `human` mode.
  - `Element.wheelIntoView()` uses the resolved inner `scrollArea` coordinates and `canScrollX`/`canScrollY`/`scrollerClippedOut` checks, traverses closed Shadow DOM `<slot>` chains to find the target's outer scroll container and visible clipped `scrollArea`, checks wheel-target safety both before each round and between consecutive physical wheel notches via `Mouse.wheel({ onNotch })` (refreshing closed shadow root discovery between rounds and inside `onNotch` after `waitForFrame` + `ctx.pace()` so dynamically attached closed-shadow overlays/scroll containers created on scroll are detected immediately, avoiding `<input type="number"|"range">`, opaque frame hosts, mid-batch overlays, cross-frame targets and unrelated local scroll containers under the active `Element.send()` / `commandTimeout` budget), relocates the pointer to a safe anchor inside the target's scroll area when needed, and skips wheeling in favor of `DOM.scrollIntoViewIfNeeded` if no safe anchor is available.
  - `Element.hitTest()` now converts viewport coordinates using `cssVisualViewport ?? cssLayoutViewport` (accounting for visual viewport `scale`) instead of `cssLayoutViewport` alone.
- Human input model and per-notch wheel callbacks:
  - Human-mode motion adds natural viewport edge entry on `Mouse.place()`, automatic `pointerGrid: 'auto'` DPR quantization, a secondary 18–26 Hz micro-tremor harmonic with non-uniform sample cadence jitter on auto-timed paths, discrete device-pixel micro-slip during presses, full sequential press/release chains for `clickCount > 1` (e.g. double-clicks send `clickCount: 1` then `clickCount: 2`), curved Bézier trajectories for `Mouse.drag()`, and `unmodifiedText` on shifted `Keyboard` `char` events.
  - `Mouse.wheel()` (`MouseWheelOptions`) adds symmetric per-notch callback `onNotch(index, context)` (`MouseWheelNotchContext`: `{ deltaX, deltaY, remaining, remainingX, remainingY, pace(ms?) }`): awaits each acknowledged wheel packet, splits by `notchPlan` with 0 ms delay in `instant` mode as well when `wheelNotch` is configured, skips trailing pauses on the final notch, stops cleanly with `status: 'completed'` when returning `false`, and integrates with `InputScope.run()` pacing, deadlines, abort signals and cleanup.
- Zero-`*.enable` raw-session primitives and pre-send guard preset:
  - `IsolatedWorld`, `IsolatedWorldPool` and the root entry point add `discoverClosedShadowRoots()`, `withClosedShadowRoots()`, `pool.withClosedShadowRoots()`, `pool.withClosedShadowRootsAll()` and `withClosedShadowRootsAcrossFrames()` (`ClosedShadowDiscovery`, `ClosedShadowRootEntry`, `BrowserClosedShadowLookup`, `WithClosedShadowRootsAllOptions`, `WithClosedShadowRootsAcrossFramesOptions`): frame-scoped iterative (stack-safe on arbitrarily deep DOM trees) `DOM.describeNode({ objectId, depth: -1, pierce: true })` discovery (zero `*.enable`, zero `DOM.getDocument`, skipping child `contentDocument` frames and user-agent shadow roots while traversing open shadow roots to find nested closed roots), injecting a frozen read-only `WeakMap`-backed lookup (`roots`, `hosts`, non-flattened `slots`, `shadowRootOf()`, `assignedSlotOf()`, `composedParent()`, `isInComposedTree()`) with zero `globalThis` writes (fully compatible with `verification: 'none'`), O(1) `ObjectGroupScope` release and optional `{ discovered }` / `discoveredByFrame` reuse. `withClosedShadowRoots()` also accepts `nodeBackendIds` (resolved in the same `ObjectGroupScope` and passed as a frozen positional `nodes` third argument), and `IsolatedWorld.callOnNodes()` adds `includeClosedShadow` / `discovered` to inject `shadow: BrowserClosedShadowLookup` as the third argument (discovering and resolving closed roots once across chunks).
  - Root entry point exports background-tab-safe `waitForFrame(session, options?)` (`WaitForFrameOptions`, `WaitForFrameResult`): awaits `frames` animation-frame commits in an isolated world with zero `*.enable` / zero `globalThis` writes using bounded `requestAnimationFrame` (`rafTimeoutMs`) when visible and a bounded timer (`hiddenDelayMs`) when hidden, designed for `Mouse.wheel({ onNotch })` readback without hanging in background or occluded windows.
  - Root entry point exports zero-`*.enable` `hitTestPoint(session, x, y, options?)` and `inspectScrollContext(session, target, options?)` (`HitTestResult`, `ScrollContextInfo`, `ScrollContainerInfo`, `ViewportRect`, `OpaqueFrameHostTag`): native `DOM.getNodeForLocation` + `DOM.describeNode` hit-testing with visual-viewport conversion, opaque embedded frame/plugin host and wheel-mutable control detection, plus per-frame isolated-world scroll container inspection with stable `scrollContainer.backendNodeId` (resolved in the same `ObjectGroupScope`), `includeSelf?: boolean` (default `true`; pass `false` to find the outer container that scrolls a scrollable target into view), cross-same-origin-frame ancestor overflow & closed-`<slot>` viewport clipping (respecting `position: fixed` containing blocks and viewport-propagated `<html>`/`<body>`), and optional pre-discovered `discovered` closed-shadow reuse.
  - `DOMSnapshotDocumentView` adds lazy O(1) reverse-indexed `ownerNode` and `parentDocument` getters symmetric to `DOMSnapshotNodeView.childDocument`.
  - Root entry point exports `READ_ONLY_BLOCKED_COMMANDS` (`Runtime.enable`, `Debugger.enable`, `Page.addScriptToEvaluateOnNewDocument`), `createCommandGuard(options?)`, `composeBeforeSend(...guards)` and `CommandBlockedError` for pre-wire `ConnectionOptions.beforeSend` enforcement with zero wire debt.
  - Updates English and Simplified Chinese guides (`docs/mcp.md`, `docs/raw-sessions.md`, `docs/input.md`, `docs/api.md`, `docs/environment.md`, `docs/support.md`, `docs/mcp-http.md`, `docs/pi.md`, `README.md` and `docs/zh-CN/` / `README.zh-CN.md` counterparts).

## 1.1.3 — 2026-11-24

- Protocol, connection draining, crash lifecycle and target attachment hardening:
  - `Connection.drain(options?: DrainOptions)` and `Browser.drain(options?: DrainOptions)` accept `detached?: 'ignore' | 'throw'` (default `'ignore'`) so unanswered requests from already detached, destroyed or crashed sessions no longer hang `drain()` until timeout; detached requests move into a bounded FIFO retention table (`Connection.detachedUnansweredCount`, capped at 512, dropping late-reply closures while preserving `observe.onResponse` late correlation and active `InputAction` ledger tracking).
  - Adds session-scoped draining via `Connection.drainSession(sessionId, options?)` and `Session.drain(options?)` so concurrent tabs/sessions can drain independently without cross-session head-of-line blocking.
  - Plain high-level `Tab` sessions now retire pre-crash pending and unanswered requests on `Inspector.targetCrashed` / `Target.targetCrashed` without invalidating the session, keeping navigation recovery (`tab.goto()`) intact while pairing dual-channel crash notifications by generation and `Target.setDiscoverTargets` sequence boundaries (across reverse notification order, recovery commits, discovery toggles, overlapping requests and failed commands) and deduplicating `NavigationWatcher`, `FrameManager` and MCP crash listeners via `Session.crashed`.
  - `Browser.attachTarget()` and `Browser.openPage()` now give concurrent callers independent deadlines/signals while sharing one in-flight attach (including while `tab.initialize()` is still running), and cancel + detach late `Target.attachToTarget` replies via `Connection.attachPlainSession()` / `cleanupAttachment()` when the last explicit waiter exits.
- Zero-`*.enable` raw-session utilities, structured errors and snapshot decoding:
  - `getNodeEventListeners()` switches `{ backendNodeId }` targets strictly to O(1) bulk cleanup via the internal `ObjectGroupScope` (`Runtime.releaseObjectGroup`, zero per-listener or late-resolve `Runtime.releaseObject` commands), adds `types?: readonly string[]` event-type allowlist filtering, and adds `releaseHandles?: 'each' | 'none'` (applying only to direct `{ objectId }` targets; default `'each'`).
  - `StaleElementError` adds structured `reason?: StaleElementReason` (`'node-detached' | 'frame-detached' | 'context-gone' | 'world-mismatch' | 'disposed'`) across frame, element, query, input, isolated-world and MCP paths, and the root entry point exports `isFrameGone(error)` (cycle-safe `cause`-chain inspection matching `reason === 'frame-detached'` and Chrome's `No frame for/with given id` errors).
  - `parseDOMSnapshot()` adds `omitEmptyStyles?: boolean`, non-isotropic `cssScale?: number | { readonly x: number; readonly y: number }` (exposing `cssScaleX` / `cssScaleY`), unified `DOMSnapshotNodeView.formValue` (`inputValue ?? textValue`, preserving `''`), and lazy O(1) snapshot-wide `DOMSnapshotView.findNodeByBackendId(backendNodeId)`.
  - `ObjectGroupScope.release()` bounds underlying wire release commands (`Math.min(connection.timeout, Math.max(waitTimeout, 5000))`), and `IsolatedWorld` bounds cold-start commands (`Math.min(connection.timeout, Math.max(callerTimeout ?? 0, 10_000))`) while cancelling in-flight `scope: 'session'` cold starts immediately on `dispose()` with single late-reply object-group cleanup.
  - `setWindowState(..., { waitForState: true })` and `Tab.windowBounds(..., { waitForState: true })` consistently report `TimeoutError('Timed out waiting for windowState "..."')` on deadline expiry.
- DOM queries, locators, browser context, launcher, MCP and testing ergonomics:
  - `{ text }` queries block `:disabled` and `aria-disabled="true"` controls with `pointer-events: none` from degrading to outer enabled wrapper containers while preserving enabled decorative children and case-insensitive excluded tag matching.
  - Unifies element visibility and disabled predicates across `queryAll({ visible: true })`, `Element.isVisible()`, `Locator.waitFor()` and MCP probes; adds batched `Locator.filter({ visible?, enabled? })`, aligns `Locator.isVisible()` with `Locator.waitFor({ state: 'visible' | 'hidden' })`, and adds `Tab.waitForLoadState()` / `Frame.waitForLoadState()`.
  - `findExecutable({ prefer, respectEnv? })` and `LaunchOptions.respectEnv` add opt-in `CHROME_PATH` precedence over `channel` / `prefer`, fix contradictory channel error hints and empty-path validation, and capture `process.env.CHROME_PATH` before async `access()` checks.
  - Adds read-only `BrowserContext.origins` / `Tab.origins` snapshots, `ClearSiteDataOptions.allKnown`, `excludeDomains` and `excludeOrigins` (case-insensitive & partitioned cookie matching, non-repoisoning `'blank'` visits, and retaining `context.origins` after partial clears until all origin-scoped storage types are cleared), `Browser.tabNavigated`, `TabScope.navigated`, `openerFrameId` popup tracking, and `TabScope.close(options?)`.
  - Unifies `ActionabilityError` on `Element.setChecked()` / `fill()` / `select()`, allows `Element.hover()` / `screenshot()` on visible disabled elements, keeps read-only probe group releases non-blocking during input actions, removes trailing key delay on the final segment of `Keyboard.type()`, validates navigation `waitUntil`, exports `isEncryptedState()` with fast empty-passphrase validation, throws `UnsupportedError` from `XvfbSession` on non-Linux, and hardens MCP (`describe()` forwarding caller timeout/signal, JSON 401 responses, dynamic PNG/JPEG handoff MIME, case-insensitive `Content-Type`, unified `toolError`, and socket lease retention).
  - `nodriver-ts/testing` adds `ScriptedChrome.commitNavigation()` (preserving subframe and nested-subframe `parentId` from `Page.frameAttached` or `options.parentId`), `ScriptedChrome.handleNavigation()`, `defaultBrowserContextId`, `openerFrameId`, and `ProtocolError(-32602)` on unknown `Target.closeTarget`.
  - Synchronizes English and Simplified Chinese documentation and unifies terminology and American English spelling across public guides.

## 1.1.2 — 2026-11-24

- Element actionability, frame lifecycle and `{ text }` query alignment:
  - `Element.scrollIntoView()` and `Element.screenshot()` normalize Chrome's `Node does not have a layout object` protocol error into `ActionabilityError` (preserving the original `ProtocolError` as `cause`); `Element.click()`, `Element.hover()` and `Element.clickablePoint()` wait inside their shared poll budget until the node gains a layout object and scrolls into view, and human-mode wheel scrolling skips wheeling while no layout box exists.
  - `Frame.context()` and `IsolatedWorld` normalize in-flight `No frame for/with given id` races into `StaleElementError` (with `ProtocolError` as `cause`), and `Element` state/DOM probes normalize both `DOM.resolveNode` missing-node errors and mid-read detachments into `StaleElementError` without misclassifying user script exceptions.
  - `{ text }` queries ignore `pointer-events: none` nodes and descendants when choosing the smallest clickable match.
  - OOPIF `Element.click()` and `Element.hover()` reuse the pointer arrival confirmed during polling (arming the hover probe right before the final move in a dedicated object group with late-reply cleanup) and always re-verify the actual press coordinate across ancestor frames and inside the OOPIF at `mouseDown` without repeating pointer movement.
- High-level `Locator`, element state probes, tab lifecycle events, launcher channels and test helpers:
  - `Locator` adds `waitFor({ state?: 'visible' | 'hidden' | 'attached' | 'detached' })`, `locator()`, `filter({ hasText?, has? })`, `first()`, `nth(index)` and `all()`, using streaming chunked isolated-world evaluation so `first()` / `nth()` and hidden checks stop early without resolving later chunks.
  - `Element` and `Locator` add `isVisible()`, `isEnabled()` and `isChecked()` backed by the same isolated-world visibility, disabled (`<fieldset disabled>`, `aria-disabled`) and checkable predicates as actions.
  - `Tab` adds `navigated` (`TabNavigationEvent`) and `onClose`, and `Browser` adds `tabClosed` (symmetric to `tabCreated`, emitting once per initialized tab after removal from `browser.tabs` while preserving `DisconnectedError` on attached child iframe sessions when the whole connection disconnects).
  - `findExecutable({ executablePath?, prefer? })` and `LaunchOptions.channel` support `'chrome' | 'edge' | 'chromium'` channel preference (plus Windows user-level `%LOCALAPPDATA%\Microsoft\Edge\Application\msedge.exe`), keeping stable installs ahead of Canary/SxS preview builds by default.
  - `nodriver-ts/testing` exports `createInputReport(overrides?)` and `InputReportOverrides`.
- Zero-`*.enable` raw-session utilities and window-state confirmation:
  - Root entry point exports `ObjectGroupScope` (`AsyncDisposable`), `createObjectGroup(session, name?)`, `IsolatedWorld.withObjectGroup(task, options?)`, and `IsolatedWorld.callOnNodes(backendNodeIds, fn, arg?, options?)` (`SyncNodeCallResult<T>`, `NodeCallResult<T>`): supports `'strict'` / `'guard'` / `'none'`, chunked resolution, zero lexical shadowing of page globals, `throwOnSideEffect: true`, compile-time & runtime `TypeError` rejection of async/Promise callbacks (taking over native rejected `Promise`s to prevent `unhandledRejection`), safe retry only when zero callback invocations are confirmed, independent per-caller `release()` deadlines/signals with late-confirmation wakeup and reentrancy deduplication, and non-blocking background cleanup queued on the connection.
  - Root entry point exports `parseDOMSnapshot(raw, { computedStyles?, cssScale? })`, `DOMSnapshotView`, `DOMSnapshotDocumentView`, `DOMSnapshotNodeView` and `DOMSnapshotRect` for lazy, zero-CDP decoding of `DOMSnapshot.captureSnapshot`.
  - Root entry point exports `IsolatedWorldPool`, `createIsolatedWorldPool(session, options?)` and `evaluateAcrossFrames(session, frameIds, fn, arg?, options?)` with optional `concurrency` cap, `scope: 'target'` cross-session reuse, and per-frame `detached` (only on frame-gone protocol errors) vs `error` isolation.
  - Root entry point exports `getNodeEventListeners(session, { objectId } | { backendNodeId }, { depth?, pierce?, world?, executionContextId?, timeout?, signal? })`: defaults to `DOM.resolveNode({ backendNodeId })` without `executionContextId` to inspect page main-world listeners with zero `*.enable`, optionally scopes to an `IsolatedWorld` or `executionContextId`, and queues releases for all handler handles (including late replies) and temporary object groups without exceeding caller deadlines.
  - Root entry point exports `setWindowState(cdp, targetId, bounds, options?)` and `WindowBoundsOptions`, and `Tab.windowBounds(bounds?, options?)` accepts `{ waitForState?, pollIntervalMs?, timeout?, signal? }` to optionally poll `Browser.getWindowBounds` until `bounds.windowState` settles.

## 1.1.1 — 2026-11-23

- `IsolatedWorld` and `evaluateIsolated()` add `scope?: 'session' | 'target'` (`'session'` default), `targetId`, `verification?: 'strict' | 'guard' | 'none'`, and lifecycle observer `onEvent(event, info)` (`'created' | 'create-failed' | 'recovered'`), plus root-exported `invalidateIsolatedWorlds(connection, filter?)`:
  - `scope: 'target'` shares cached worlds across ephemeral `TargetSession`s on the same `Connection`, defaults to `verification: 'guard'` (rejects `'strict'` with `TypeError`), passively evicts entries on `Target.targetDestroyed` / `Target.targetCrashed` and connection disconnect while pruning root listeners when empty, and keeps the shared target cache intact when an individual wrapper calls `dispose()`.
  - `verification: 'guard'` runs zero `DOM.*` commands and touches zero main-world objects: cold bind verifies a temporary `globalThis` handle and `(frameId, worldName)` before stamping a single non-enumerable guard token via `Runtime.callFunctionOn` and releasing the temporary group (for `evaluate()`, `context()` and `run()` alike); warm calls across new `TargetSession`s verify the token read-only in 1 roundtrip and fail closed with `isContextGone(error) === true` if a numeric `executionContextId` is reused across a renderer swap.
  - `verification: 'none'` writes zero global properties, sends string expressions verbatim to `Runtime.evaluate`, and serves warm `world.context()` / `world.run()` calls in 0 roundtrips.
  - `IsolatedEvaluateOptions` forwards `silent`, `disableBreaks`, `throwOnSideEffect` and `userGesture` when defined (omitted by default). Guarded `Runtime.evaluate` paths avoid `(0, eval)` for functions and `throwOnSideEffect: true` string expressions (preserving `#!` hashbangs, Annex B HTML comments, explicit `"use strict"` directives, default non-strict semantics and unshadowed globals), serialize arguments identically to CDP `CallArgument.value` (including sparse arrays and `toJSON(key)`), settle active `run()` callbacks and in-flight `evaluate()` commands immediately on `dispose()`, re-fetch the active registry slot when retrying after concurrent invalidation, and release both `result.objectId` and `exceptionDetails.exception.objectId` on normal and late/cancelled exceptions.
- `Keyboard.type()`, `Element.type()` and `Locator.type()` pass a third `KeyboardSegmentContext` argument (`{ next, pace(ms?) }`) to `onSegment(segment, index, context)`: `await context.pace()` runs that boundary's planned inter-key delay inside `onSegment` (through `action.pace()`, deducting readback time, counted in `InputReport.plannedMs`, consuming `keyDelay` at most once per segment, resolving in `0 ms` on the final segment, and skipping the post-callback delay) so focus and editor guards can run immediately before the next key is sent while cleanly releasing owned `Shift` on `return false` or throw.

## 1.1.0 — 2026-11-23

### Breaking changes & migration

- `SessionEndedError` and `DisconnectedError` are now mutually exclusive sibling subclasses of `NodriverError` (`SessionEndedError` no longer extends `DisconnectedError`, and `SessionEndedError.reason` narrows to `SessionEndReason = Exclude<EndReason, 'disconnected'>`):
  - Single-target/session terminations (`detach-requested`, `detached`, `target-destroyed`, `target-crashed`, browser-level missing-session errors) throw `SessionEndedError` directly.
  - Whole-connection disconnects (WebSocket, Pipe errors such as `EPIPE`, transport write failures and custom transport close errors) close the connection cleanly and normalize to `DisconnectedError` (preserving the raw transport error as `cause`) across all sessions, `drain()`, `PresentationLease.start()` and `InputScope` (while `TargetSession.ended` still resolves with `'disconnected'`). Local parameter serialization errors (`JSON.stringify`) propagate as their original error without closing the connection or being wrapped as `DisconnectedError`.
  - **Migration**: code that previously caught both with `instanceof DisconnectedError` should check `error instanceof DisconnectedError || error instanceof SessionEndedError` (or handle each separately). Managed input calls (`InputScope.run()`, `Mouse`, `Keyboard`) continue to throw `InputActionError` so callers retain `error.report` and `error.cleanup`, with the unwrapped `SessionEndedError` or `DisconnectedError` in `error.cause`.
- `InputScope.position` adds `placed: boolean` (`Readonly<{ x: number; y: number; placed: boolean }>`) to distinguish an unplaced pointer from one confirmed at `(0, 0)`.

### Features & fixes

- `InputReport` adds `finalPosition?: { x: number; y: number }` bound to the owning `InputScope`, `Tab` or `Mouse` when the action is created (including pre-aborted scopes with an initial `pointer` and `tab.keyboard` actions after `tab.mouse` moves; updated post-cleanup in settled reports and omitted when unplaced).
- `Keyboard.type()`, `Element.type()` and `Locator.type()` accept returning `false` (or resolving to `false`) from `onSegment(segment, index)` to end typing cleanly after the completed segment: any Shift acquired by `type()` is released immediately, remaining segments and the trailing delay are skipped, and `type()` resolves with `status: 'completed'`. JSDoc documents the Shift-release timing boundary before `onSegment`.
- `InputOptions.commandTimeout` (inherited by `InputScopeRunOptions`, `KeyboardTypeOptions`, `TypeOptions` and `ComposeOptions`) caps each individual CDP command independently of the total action/step `timeout`, narrowing across nested scope steps and applying to normal key/button releases (`keyUp` / `mouseReleased`) and explicit `ime.cancel()` probes/commands as well as presses, moves, wheels, drags and typing, while keeping the independent `cleanupTimeout` budget for interruption cleanup and late-reply draining.
- `PresentationLeaseOptions` supports explicit unbounded leases via `untilClosed: true` or passing `Infinity` / `null` to `maxDuration`, `maxFrames` and `maxBytes`, skipping the corresponding timer or caps until `close()`, `signal` abort or disconnect while keeping finite overflow checks intact.
- Root entry point exports `isContextGone(error)` plus `IsolatedWorld`, `createIsolatedWorld(session, options?)` and `evaluateIsolated(session, fn, arg?, options?)` for raw sessions without `Runtime.enable`, `Page.enable` or `DOM.enable`: verifies initial `globalThis` handle binding against both the frame's main world and the requested non-empty `worldName`, guards `executionTimeout` evaluations with a per-entry non-enumerable token so cross-process numeric `executionContextId` reuse can never bind to the main world or another named world, checks deadlines/signals before sending any CDP command or invoking `world.run()` callbacks, safely shares cold-start rebuilds across concurrent callers, shares the single rebuild retry across initial binding and execution on context loss (`retryOnContextGone: false` to disable replay), and never falls back to the main world.
- Explicit `ime.cancel()` failures during composition now record a page composition cleanup failure (preventing silent `completed` cleanup reports and blocking subsequent page input until recovered) without resending the cancel command.
- `ConnectionOptions.beforeSend(method, params, sessionId)` (forwarded by `Browser.launch()` and `Browser.connect()`) runs synchronously before a command is queued, serialized or sent over the transport; throwing rejects the command before it reaches the wire with zero wire debt, without invoking send observers, and without emitting orphan compensating `keyUp` / `mouseReleased` / composition-cancel commands when a press or initial update is rejected pre-wire.
- Root entry point exports `characterKey(char)`, `requiresShift(char)` and `CharacterKey` backed by the same physical-key lookup table as `Keyboard.type()`. `InputPolicy.keyDelay` and `KeyboardTypeOptions.keyDelay` also accept a `(previous, next, index) => number` callback (`KeyDelayFn`) fed into `action.pace()` and counted in `InputReport.plannedMs` (disabling digraph rollover so every pair invokes the callback).

## 1.0.1 — 2026-11-12

- `InputScope.position` exposes a read-only snapshot of the last acknowledged pointer coordinates, including moves answered during cancellation cleanup. Await `error.cleanup` before reading the settled position of an interrupted run.
- Keyboard, element and locator `type()` accept an awaited `onSegment(segment, index)` callback for reading back each completed grapheme or explicit segment before the next is sent. Physical typing reuses Shift across consecutive shifted characters, including callback waits, and releases it on completion or failure. Callback-enabled typing disables overlapping presses. The `KeyboardTypeOptions` type is exported.
- Public guides describe browser behavior, configuration and measurement scope directly, with matching English and Chinese terminology and unchanged documentation URLs.

## 1.0.0 — 2026-11-10

### Breaking changes

- A key that produces a character is sent as `rawKeyDown` followed by `char`, instead of a single `keyDown` with text, and `report.dispatched` counts both. A keydown handler that prevents the default still suppresses the character.
- `mouse.click()` no longer takes `beforePress`; a guard that handles the `mouseDown` checkpoint runs at the same point.
- The keyboard holds keys by their physical key: `press()` refuses a chord that names one key twice, such as `Control+ControlLeft`, and `up('ControlLeft')` releases a key pressed with `down('Control')`.
- Mouse actions reject a button other than `left`, `right`, `middle`, `back` or `forward` with a `TypeError`.
- Human-mode delays count from when the previous input was sent, not from when Chrome answered it: a reply that takes as long as the planned delay no longer adds to it. Pointer paths, presses, scrolling and typing therefore take about as long as planned rather than longer by every reply's latency.

### Input

- `ShiftLeft`/`ShiftRight`, `ControlLeft`/`ControlRight`, `AltLeft`/`AltRight`, `MetaLeft`/`MetaRight` and the numpad keys (`Numpad0`–`Numpad9`, `NumpadAdd`, `NumpadSubtract`, `NumpadMultiply`, `NumpadDivide`, `NumpadDecimal`, `NumpadEnter`) can be pressed by name. Their events set `KeyboardEvent.location`, and `Shift`, `Control`, `Alt` and `Meta`, which are the left keys, now report location 1 instead of 0. keydown, char and keyup describe a key alike. `keyDefinition()` returns `location`, and the `KeyDefinition` type is exported.
- `InputOptions.guard` receives an `InputCheckpoint` that says where the action is: before each move, wheel event, press, key or text, after a button press (`mousePressed`), and between a key's keydown and its character (`char`). A guard that stops after a press still releases the key or button. Each checkpoint calls the guard once; it used to run twice around some inputs. Element `type()` checks focus only where text goes in. See [guards](docs/input.md#guards).
- An input command that stays unanswered for `presentationRecovery` ms (250 by default) gets one `Page.captureScreenshot` through a session of its top-level page, which makes a page in a minimized window draw and deliver the input, also for input to an out-of-process frame and for raw input a scope callback sends on another connection. Input is never sent again, and commands left by a timed-out or cancelled action are recovered during cleanup. `report.presentationRecoveries` counts the requests; `presentationRecovery: false` turns it off, also in `browser_input_policy`. See [pages that draw no frames](docs/input.md#pages-that-draw-no-frames).
- An input scope keeps the pointer position Chrome acknowledged from one `run()` to the next, including moves answered while a cancelled run cleaned up, so a run moves on from where the previous one left the pointer instead of starting from (0, 0) or a new random point. The scope option `pointer` gives the position for the first run, such as `tab.mouse.position`.
- `lateMoves: 'skip'` drops a pointer path sample whose time has passed once the next one is due as well, so slow replies, as in a background window, do not stretch the path. The last point of a path and moves with a button held are always sent, as are presses, keys and wheel events. The default `'send'` sends every sample.
- `pointerGrid: { scale, phase? }` places the coordinates of moves, presses, releases and wheel events on the device pixel grid, and planned samples that would not move the pointer are not sent. `wheelNotch` makes each wheel event of `wheelProfile: 'wheel'` scroll one notch of the given size along one axis. Neither has a default; both are in `browser_input_policy`.
- Input reports count what was sent by kind in `sent` (moves, wheel events, presses, keys, characters, releases, text and composition), including raw input a scope callback sends, and add `skippedMoves`, `lateReplies` (replies that arrived after their caller stopped waiting), `plannedMs` and `actualMs`. The `InputSent` type is exported.

### CI

- The macOS regression and platform jobs use `macos-latest` to follow GitHub's latest stable image, without separate jobs pinned to older macOS versions.
- Windows and Linux regression runs collect API call traces and upload regenerated English and Chinese test maps. A Windows CI test checks input recovery in a minimized headful browser without replaying input or restoring the window.

## 0.9.1 — 2026-11-09

- A remote handoff waits for a stream its viewer disconnected from to stop before it opens the next one or ends: reconnecting during that stop no longer fails with "Presentation session already has an active lease", and other MCP tools run again only once the stream has stopped.
- `tab.setEnvironment()` calls apply one at a time; they used to interleave. `tab.setEnvironment(environment, { timeout, signal })` bounds waiting for earlier calls, the first read of the native values and every override; once the deadline or signal ends, no further override is sent. Cross-origin iframe sessions attaching during or after such a call get the configuration from before it, which `environmentState().requested` then reports. `alignEnvironment()` passes its deadline, so no override is sent after it returns.
- Scrolling an element into view in human mode stops the wheel at its 3 s limit also within a round of wheel events and after a slow `guard`, and Chrome scrolls the rest. A long round could run past the limit before.
- `element.scrollIntoView({ timeout, signal })` also bounds the geometry reads and the pauses between wheel rounds of human scrolling.

## 0.9.0 — 2026-11-09

### License

- nodriver-ts is now licensed under the Apache License 2.0. Earlier versions were released under AGPL-3.0-or-later.

### Breaking changes

- `clearSiteData()` failures other than refusing open tabs are `ClearSiteDataError`s, with the original error, such as a `TimeoutError`, as `cause`; they used to be thrown directly. A cookie set again during the call is also reported as `ClearSiteDataError`, which extends `NodriverError` as before.
- `TabScope.adopt(tab)` no longer owns popups the tab opened before it was adopted; popups it opens afterwards are owned as before. Whether a popup is owned is decided when Chrome reports it, by its opener's role at that moment, and roles belong to the page, so a page attached again keeps its role. `TabScopeCloseResult` has a `borrowed` list, and `closed` also lists tabs that did not finish opening through `scope.newTab()`.
- MCP snapshot lines carry each node's layout box, `@x,y WxH` in CSS pixels of the tab viewport, and `offscreen` for nodes outside the viewport, after a `Viewport WxH` line. Structured nodes have `box` (`{ x, y, width, height }` or null), and snapshots have `viewport`. Code that parses snapshot text needs to allow the new fields.
- `storageState()` takes an options object; `storageState(path)` becomes `storageState({ path })`. Its result has `version: 2`, and an export over `maxBytes` (64 MiB by default) fails with a `RangeError`.
- While a remote handoff runs, MCP tools other than `browser_tabs` and `browser_handoff_wait` fail at once with `HandoffActiveError`. `browser_handoff` takes `mode` and `resumeCondition`, and its schema still rejects unknown fields.
- `moveDuration`, `moveSteps` and `scrollSteps` have no default range: omitting them means automatic planning from the distance, the target and `wheelProfile`, and an explicit range replaces it. `inputBehavior.policy` and the `browser_input_policy` result include these fields only when they are set, and a seed plans different trajectories than in 0.8.0.
- `tab.setEnvironment({ acceptLanguage })` without a `userAgent` overrides Accept-Language alone, and Chrome keeps its own UA and UA-CH. It used to copy the page's UA and UA-CH into a UA override, which `environmentState().requested` reported.

### MCP

- `browser_handoff` has `mode: 'remote'`: with `remoteHandoff` (`--remote-handoff`), a user operates a tab through a one-time link to a loopback viewer, also in headless mode. The link goes through URL elicitation unless the host opts in to returning it. `browser_handoff_wait` waits for the end or cancels, `resumeCondition` ends it when the page reaches a URL or selector, and `browser://events` reports `handoff-*`. A handoff whose link is not opened within `tokenTtl` ends as `expired`.
- `browser_storage_state` takes `include` to save sessionStorage or IndexedDB. With `stateKey` (`--state-key-env`), state files are encrypted and plain files are refused.
- `browser_snapshot` takes `viewportOnly` to return only nodes visible in the viewport. Boxes come from one DOMSnapshot capture per snapshot; no page script runs.
- `browser_screenshot` takes `marks: 'interactive' | 'all'` to draw each visible node's box and ref on a PNG of the viewport, and returns a `legend` of `{ ref, role, name, box }`.
- `browser_input_policy` takes `wheelProfile`, and its description says which fields are planned when omitted.
- An invalid `inputPolicy` fails when the MCP manager is created, not when each lease opens a tab.
- `browser_snapshot` handles accessibility trees of any depth.

### Input

- The human policy plans Fitts-law move durations from the distance and the target size, cubic Bézier paths with minimum-jerk progress and fading motion noise, occasional overshoot and correction on long moves, truncated Gaussian landing points, an occasional 1 px held-pointer move during presses, bounded log-normal key intervals weighted by key distance, and limited rollover of lowercase digraphs. See [human motion planning](docs/input.md#human-motion-planning).
- `wheelProfile: 'trackpad' | 'wheel'` selects accelerating then decaying trackpad packets (the default) or equal wheel notches. Scrolling an element into view in human mode uses the wheel for up to 3 s, and Chrome scrolls the rest.
- `click()` and `hover()` aim at the part of the element inside the viewport, also when the element is larger than the viewport or partly scrolled out of it.
- A policy field set to `undefined` takes its default, as an omitted one does; it used to be rejected.
- In instant mode, `typing: 'keys'` types characters that need Shift without waiting after pressing it.

### Environment

- `Browser.launch({ nativeEnvironment: { timezone, locale } })` sets the timezone and language of the Chrome process on Linux, for a temporary or empty profile, and checks them in the document and in Dedicated, Shared and Service Workers before `launch()` returns. `autoAlignEnv` looks up the timezone through `proxyServer` from an endpoint the caller names, and `resolveProxyEnvironment()` runs that lookup alone. Nothing is emulated per target or patched in JavaScript. See [Native launch environment](docs/native-environment.md); the options are typed `NativeEnvironment` and `ProxyEnvironmentOptions`.
- `webRtcIPHandlingPolicy` is written to the profile preferences only, without the `--force-webrtc-ip-handling-policy` switch, and merged again after `prepareProfile` returns, so the hook cannot drop it.
- A field set to `undefined` in `tab.setEnvironment()` keeps its earlier value, as an omitted one does.
- `alignEnvironment()` stops applying the environment at its own timeout or signal.

### Pages and queries

- Navigation waits follow documents that replace the one being loaded before it reaches the awaited event, such as a sign-in page that submits a form or calls `location.replace()` while loading, and complete when one of them reaches the event, within the same deadline. Only the first navigation is sent, and the wait resolves with the URL of the document that completed it. Such a `goto(url, { waitUntil: 'domcontentloaded' })` used to time out although the final page had loaded.
- `Element.evaluate(fn, arg, { world, timeout, signal })` and `Element.withObject(fn, options)` run in the isolated world by default, or in the main world with `world: 'main'`, where they can read properties the page sets on DOM wrappers. Built-in probes always use the isolated world. Inside an input action, the timeout and signal apply together with the action's deadline. The options are typed `ElementEvaluateOptions`.
- `waitForFunction()` with an element handle as its argument throws `StaleElementError` once the handle's document has gone, instead of waiting out its timeout.
- `tab.goto()` to a URL that becomes a download reports the download, also when Chrome reports `net::ERR_ABORTED` with it.
- `queryAll()` running out of time while it describes its matches leaves no unhandled rejections.
- `fetch()` rejects an invalid `timeout` before sending the request, and accepts timeouts up to the maximum.

### Tabs

- `browser.newTab(url, context, options)`, `context.newTab(url, options)` and `scope.newTab(url, options)` take a `timeout` and `signal` that cover creating the tab, attaching it and the first navigation together. A tab that does not finish opening is closed, including one Chrome creates after the caller stopped waiting or after the connection's command timeout; once the deadline has passed or the signal has aborted, the call does not wait for that close. `scope.close()` waits for such tabs and reports them. One deadline, the connection's command timeout, covers the waiting and closing of `scope.close()`: a page not closed by then is reported as a `TimeoutError` in its `AggregateError` and closes in the background.
- `TabScope.borrow(tab)` lends the scope a tab that outlives it, such as a reused start page: popups it opens from now on close with the scope, and the tab itself stays open.

### State and storage

- `storageState({ include: ['sessionStorage', 'indexedDB'] })` also exports the sessionStorage of open tabs and IndexedDB databases with their structure and typed values. `restoreStorage(state, { sessionStorageTab })` restores them; replacing a database is refused while a tab shows its origin.
- `encryptState()` and `decryptState()` seal a state with AES-256-GCM, using a 32-byte key or a passphrase. `decryptState()` refuses a header whose scrypt parameters need more than four times the memory or work of its own, before deriving a key.
- `clearSiteData({ timeout, signal })` bounds the whole call. A call that stops, by timeout, abort or a failed step, throws `ClearSiteDataError`, whose `result` lists the cookies deleted, origins cleared and tabs handled so far. The request interception it sets on a tab stops when the call ends, also after it stops, and the Service Worker bypass is undone even when Chrome did not confirm it in time. A temporary tab the call opens is closed within its deadline, or after it returns once the deadline has passed. When undoing fails after the call has already failed, the call keeps its own error, so `cause` stays the original error, such as the abort reason.
- `storageState()` and `restoreStorage()` keep the error of a failed visit when their temporary tab cannot be closed either; the close failure used to replace it.

### Browser and process lifecycle

- `PresentationLease` takes `deliver`, which receives each frame and delays its acknowledgement until it settles, also when it throws.
- `Browser.launch({ virtualDisplay: true })` runs headful Chrome on its own Xvfb server on Linux, with MIT-MAGIC-COOKIE access control and no TCP listener. The server ends with the browser, also under the guardian of `supervised: true`, and `release()` refuses such a launch. `XvfbSession` runs one directly, and the MCP CLI has `--virtual-display`.
- Cleanup the library does after an operation failed or after its caller stopped waiting, such as closing a tab that did not finish opening, never replaces the operation's own error. When such cleanup fails, the failure is reported through `onError` and `browser.errors`.
- `prepareProfile(dir, options)` receives `temporary` and `empty` in its options (`ProfilePreparation`): whether the library created the profile for this launch, and whether the profile held nothing from earlier launches. `empty` is read under the profile lock and ignores only the library's lock files, `.nodriver.lock` and `.nodriver.lock.reclaim`.
- Under `supervised: true`, a `release()` the guardian refuses, such as after the browser has exited or for a browser on a virtual display, rejects that call only, and the guardian keeps supervising the browser.
- A profile lock left by an exited process whose PID the current process has reused, as PID 1 is after a container restarts, is replaced instead of reported as in use. Locks record the process start time for this.
- When the browser connection closes, the `ProxyForwarder` of each context created with its own `proxy` stops, because Chrome disposes the context with the connection.
- The pipe transport finds message boundaries with a native search instead of a byte-by-byte loop.

## 0.8.0 — 2026-11-07

### Breaking changes

- `setChecked()` failures are `InputActionError`s, as with `click()`, with the original error as `cause`; they used to be thrown directly.
- `ProtocolError.message` ends with the session the command was sent to, such as `[browser session]`. Compare `protocolMessage` instead of the whole message.

### Input

- `setChecked()` takes `InputOptions` and runs as one input action: the timeout, signal and guard cover reading the state, the click and waiting for the result, and no other input runs in between. It waits up to 1 s for the requested state instead of reading it once right after the click, and resolves to `{ changed, clicked }`. When a click at the control's center would not reach it, as with a native checkbox hidden behind a styled label, it clicks the control's first rendered `<label>`; it used to time out. `setChecked(false)` on a checked radio is refused before any input; it used to click and then fail. A disabled control, including one in a disabled `<fieldset>`, is waited for until it is enabled; neither it nor its label is clicked meanwhile.
- Default input policies: the `inputPolicy` option of `Browser.launch()`, `Browser.connect()` and `newContext()`, and `setDefaultInputPolicy()` on `Browser` and `BrowserContext`, apply a policy to tabs that open later, popups included. A context's default overrides the browser's, and `tab.setInputPolicy()` overrides both for one tab.
- `type(text, { replace: true })` selects the whole value first and types over it, for typing that replaces a value key by key; `fill()` still replaces it with one insertion.
- `InputReport.dispatched` counts the input commands an action sent that can change the page (presses, releases, keys, text and composition, including releases sent during cleanup), when they are sent rather than when Chrome acknowledges them. Moves and wheel scrolling are not counted.

### Pages and queries

- `tab.locator(selector)` and `frame.locator()` return a `Locator`, a query that runs again before each action, so `click`, `hover`, `fill`, `type`, `setChecked`, `text` and `attribute` reach the current element after a re-render. One timeout and signal cover finding the element and the action, reads included. `Element.text()`, `html()` and `attribute()` take `{ timeout, signal }`. An action whose element is replaced before it sends a press, key or text runs again on a new match; once such input was sent, its failure is reported and it is never repeated.
- `tab.fetch(url, options)` and `frame.fetch()` run `fetch()` in the frame's isolated world with the page's cookies, origin and network, and return the status, headers and body as text, JSON or base64 up to `maxBytes`. On timeout or abort, with any abort reason, the page request is aborted too, and `FetchCancelledError.aborted` tells whether that was confirmed or the request may have reached the server.

### State and storage

- `BrowserContext.clearSiteData({ domains, origins, types, openTabs })` deletes the cookies and storage (localStorage, sessionStorage, IndexedDB, Cache Storage, Service Workers) of some sites and keeps the rest of the context, for example to log out of one site while staying logged in to another. Origins match exactly, port included; cookies match by host or domain. Origins are collected before any tab changes, from committed frames, tab history and pages the client has not attached. Open tabs of a matching site, tabs that still hold its sessionStorage after navigating away, and pages of the context this client has not attached make it throw unless `openTabs` is `'close'` or `'blank'`; `'blank'` clears such sessionStorage by loading the origin in the tab with an empty, library-served document, and refuses unattached pages. The call covers the pages open when it starts, whether attached, still being attached or not attached, and leaves pages opened during the call alone. It reports the deleted cookies, the cleared origins and the handled tabs and pages, and throws if a matching cookie exists again afterwards. Its storage commands go to a page session, as Chrome refuses `Storage.clearDataForOrigin` on the browser session.

### Browser and process lifecycle

- `browser.attachTarget(id)` reconnects a page whose previous session detached while the page stayed open. It disposes the closed Tab and returns a new initialized Tab instead of returning the unusable cached object; concurrent calls share the new attachment. If this happens while `clearSiteData()` collects origins, it reads the new session's history as well and keeps origins already collected for the page.
- `browser.tabScope()` and `context.tabScope()` group the pages of one task in a shared browser: tabs opened through the scope, adopted tabs and their popups, transitively. `close()` closes them, including popups that open meanwhile or are still attaching, popups opened while `newTab(url)` loads its page, and a tab still opening through the scope, which it waits for and reports; other tabs and tabs released with `keep()` stay open.
- `Browser.launch({ prepareProfile })` calls a function with the profile directory before Chrome starts, to write or check files such as `Local State`: for a temporary profile after the library has prepared it, for a `userDataDir` while this process holds its lock. It runs before every launch, so a persistent profile is checked each time. It is bounded by the launch timeout, and a failure ends the launch. A persistent profile serves one browser at a time. The [API guide](docs/api.md#profiles) describes how a fixed profile relates to Chrome's Windows blank-password check; the library ships no settings for it.
- `updateProfileSettings(directory, { localState, preferences, profile })` merges settings into a profile's `Local State` and `Preferences`, keeping other keys, and reads each file back to check every given value. It refuses to rewrite a file that is not valid JSON. The check covers the files, not whether a browser version honours a setting.
- `Browser.close()` gives Chrome up to 10 s, up from 3 s, to exit after `Browser.close`. On Windows, a Chrome that is still running is then terminated directly instead of through `taskkill`, and Chrome's other processes exit with it. After terminating Chrome, `close()` waits up to 15 s, up from 5 s, before it reports that Chrome did not exit. Busy Windows hosts can take seconds both to shut Chrome down and to finish a terminated process, and such a close used to fail although Chrome was exiting.

### Protocol

- `ProtocolError` names the session a failed command was sent to: `sessionId`, `targetType` (`browser`, `page`, `iframe`, `worker` ...) and a suffix such as `[browser session]` or `[page session <id>]` at the end of the message. `protocolMessage` holds Chrome's message alone. A command sent to the wrong kind of session, which Chrome may answer only with `Internal error`, is now recognisable from the error.

### Tooling

- `ScriptedChrome.addPage({ openerId })` models a popup of a page.

## 0.7.0 — 2026-11-04

### Breaking changes

- MCP: `browser_storage_state` files move to `<state-dir>/<principal>/<name>.json` (`p-<sha256>` for principals outside `[a-z0-9_-]{1,64}`), so principals can no longer read or overwrite each other's states. To keep existing states, move `<state-dir>/<name>.json` into `<state-dir>/private/` (stdio and embedded servers without a binding) or `<state-dir>/local-operator/` (CLI HTTP and socket services).
- MCP: tools reject arguments they would ignore with a `TypeError`: `browser_environment` inspect with `environment`/`geoip`, `browser_drag` `to` with `toX`/`toY`, `browser_scroll` `ref` with non-zero deltas or coordinates, `browser_screenshot` `ref` with `fullPage`.
- A context created with `newContext({ proxy })` ends with the connection that created it. Its forwarder runs in the host process; such a context used to stay open in Chrome, pointing at a closed port.
- `PresentationLeaseReason` drops `'stop-failed'`: a failed `Page.stopScreencast` keeps the original `reason`, sets `state` to `failed` and records the error in `cleanupErrors`.
- `Observation.source` drops the unused `'explicit-configuration'`.
- The `after` field of the `alignEnvironment()` report is optional; see below.

### Input

- `click()`, `hover()` and `clickablePoint()` work on `<input>`, `<textarea>`, custom elements with a shadow root and buttons that contain shadow-DOM icons, which used to time out: hit tests ignore user-agent shadow DOM and follow the composed tree.
- A control inside a disabled `<fieldset>` counts as disabled; `click()` used to report success without a click event.
- Remote objects that die with their context or session count as released, so a click or typing that races a navigation no longer blocks managed input on the connection.
- While a JavaScript dialog is open on a page the action used, the cleanup budget pauses, because Chrome holds the replies to input until the dialog closes. Such a click no longer blocks managed input on the connection. The trace records `dialogWait`.
- A page that closes during an action takes its input state with it: requests it leaves unanswered and steps that fail because its session ended are not cleanup failures, and other failures on that page block no input. The trace records `pageClosed`.
- With Shift held through `keyboard.down('Shift')`, `type()` produces the given text: characters that need no Shift use `insertText`.
- Launched browsers select macOS editing commands by the host platform, so a Mac `userAgent` option no longer changes `Control+A` on other systems. Connected browsers use the user agent that `Browser.getVersion` reports.
- `Keyboard.compose()` and input scope `run()` accept `forceCancel: true` to cancel at the session's current focus during explicit cancellation and cleanup, including when focus moved during `compositionstart`. Updates and commits retain their original focus/document checks. Cleanup is armed only after the first update's focus checks pass. Away from the original editor, the cancel is sent only at an inspectable editor with a collapsed selection, because Chrome deletes selected text on an empty update without a composition.
- A composition that ended by itself, for example because focus left and came back, is cancelled only over a collapsed selection. The empty update used to delete a range selection and report success.
- Composing through an out-of-process frame's own session works; its focus check always failed.
- An explicit `executionContextId` is resolved to its global object once, before the first update, so a newer document that reuses the numeric ID is never probed.
- Input cleanup waits only for the action's own late replies (input commands, element preparation, raw commands issued from its callback on any connection, and the detach sent for an attach that answers late) instead of every pending command on the connection, so unrelated work on other tabs no longer delays cleanup or blocks managed input after `cleanupTimeout`. A connection the action used that closes with nothing outstanding is not a failure.
- `InputScope.recoverComposition()` lets callers acknowledge an inspected/restored page and clear its composition-only block across attachments and child frames without destroying the target. Recovery shares the input queue, sends no CDP commands, preserves failed cleanup reports, and refuses connection-wide failures or managed holds on that page.
- `InputActionError` and `InputBlockedError` extend `NodriverError`; `InputBlockedError` keeps the first cleanup failure as `cause`.

### Pages and queries

- `goto()` no longer completes before `load` or `networkidle` when the new document changes its URL with `history.replaceState()` or a hash; the change only updates the returned URL. `reload()` completes only with a new document, and `go()` completes a same-document history navigation only at the entry's URL.
- `tab.crashed` reports a crash of the page's own renderer, not of an out-of-process iframe, and a new main-frame document clears it, including after `goto()` or `go()`.
- `waitForSelector()` and `waitForFunction()` keep polling through the moment a navigation replaces the execution context.
- `addInitScript()` registers a script once per session, including new out-of-process frames that attach meanwhile, and a removal that overlaps a registration holds. A removal that failed can be retried.
- Closed shadow roots found by a query are cached until the DOM structure changes, so later queries on an unchanged document do not scan it again.
- `evaluate()`, `clickablePoint()` and `go()` share one deadline across their steps. `Frame.content()` runs in the isolated world. A failed evaluation releases its exception object, and `EvaluationError` includes a thrown primitive's value.
- `Tab.close()` can be retried after a failure, and a navigation wait on a closed session rejects instead of throwing synchronously.
- `Element.withObject()` passes an object group to its callback; objects created in the group are released with the handle.

### Browser and process lifecycle

- `handleSignals` closes every browser launched with it before the host terminates, and a host handler registered with `process.once()` counts as handling the signal.
- On macOS and Linux, Chrome launched without `detached` ends when the host exits, including through `process.exit()` or an uncaught exception. Its process group is signalled when Chrome exits, and `close()` no longer signals a group whose ID the system may have reused.
- `release()` rejects once Chrome has exited. In supervised mode, a request the helper refused or never received rejects and keeps ownership; `ReleaseUncertainError` is only for a request that was sent and not answered, and not for one that Chrome's exit overtook.
- A failed `Browser.close()` can be retried, including in supervised mode; `release()` stays refused once closing began.
- The supervision helper does not inherit `NODE_OPTIONS`, so a preload that writes to stdout cannot corrupt its protocol and end a healthy Chrome. On Windows, its private directory is removed with retries when it closes, and a supervised launch removes directories that earlier launches left behind after a release or a host crash, once their helper has exited and they are more than an hour old.
- A page that closes during the initial attach no longer fails `launch()` or `connect()`, and concurrent attaches no longer create duplicate context objects.
- A leftover `DevToolsActivePort` whose port is held by another HTTP service no longer fails launch. Losing the race for a stale profile lock raises `ProfileInUseError` instead of a bare `EEXIST`.
- Chrome's stderr is decoded across chunk boundaries, so startup diagnostics no longer corrupt multi-byte characters.

### Protocol

- `SessionEndedError`, `Session.closeReason` and WebSocket errors keep the error that caused them as `cause`. Errors thrown by `Session.disconnected` listeners reach `onError`.
- `TargetSession.detach()` succeeds without another command when Chrome no longer has the attachment, and an attach still queued when its target is destroyed is not cleaned up as if it had been sent.
- `attachSession()` ends a plain `Session` that a root listener created for the same attachment with `connection.session(id)`; it used to stop receiving events without closing.
- Deadlines use the monotonic clock. Fractional budgets are rounded up for APIs that accept only whole milliseconds.
- The root entry point exports the `EventHub`, `Listener` and `WaitOptions` types.
- `ScriptedChrome` answers like Chrome for unknown sessions and targets, and no longer repeats the method and data of a `ProtocolError` that a handler throws.

### Network and environment

- `alignEnvironment()` verifies the viewport on the main frame only, compares locale and timezone in canonical form (`fr-fr` matches `fr-FR`, `Asia/Kolkata` matches Chrome's `Asia/Calcutta`), and compares Accept-Language as ordered language tags without `;q=` weights; `expected` and `actual` keep the raw values.
- `alignEnvironment()` validates `inspect` options before applying anything. If the sample after applying fails or times out, the report is returned with a `verificationError`, an undefined `after` and every requested field `not-tested`; only the caller's `signal` rejects once overrides are applied.
- `diagnoseEnvironment()` spends one `timeout`/`signal` budget across all probes including fonts, detaches font-probe sessions within 1 s, rejects unusable probe options before sampling, and expires with `TimeoutError`. The alignment deadline is a `TimeoutError` too.
- `inspectEnvironment()` throws `StaleElementError` with Chrome's error as `cause` when the document goes away mid-sample.
- `setExtraHeaders()` rejects invalid header names and values with `TypeError` before sending; headers, cache and offline settings are kept only after Chrome accepts them.
- Each step of a new frame session's setup is attempted on its own. Refused Network and Fetch setup is reported through `onError` / `browser.errors`, and a refused environment override no longer costs the session its init scripts. Each `responses` subscription and `enable()` call retries a failed setup.
- A Route answer that Chrome refuses rejects with `ProtocolError` and reopens the route instead of leaving the request paused. Answers and auth replies for a request Chrome no longer holds resolve without reporting an error.
- A refused `route()` or `authenticate()` restores the previous routes or credentials on every session; Network operations skip sessions that close while they run.
- `route()` never reads or changes a RegExp's `lastIndex`; sticky patterns stay anchored at the start of the URL.
- `proxy` accepts `socks4a://` upstreams, which leave hostname resolution to the proxy.

### MCP

- An action that a JS dialog interrupts returns at once with `dialog` and `pending: true`. It keeps the lease and browser queues until it settles (bounded by its timeout and the operation deadline), and reports `action-completed` or `action-failed` in `browser://events`. The pool gives no new allocations to a browser whose input is blocked and closes it once unused.
- A failed follow-up snapshot returns the action result with `snapshotError`. A cancellation or deadline after the action ran reports a `TimeoutError` starting with `Action completed, but`.
- Snapshots stop at 20,000 nodes and report `capped: true`. Password values are masked whatever other attribute values say. Refs are evicted least recently used first.
- `lastInput` in `browser_tabs` carries only `action`, `status`, `events`, `completedSegments` and `cleanup`. Queue changes notify subscribers without `state` events in the log. Resource update notifications are coalesced over 25 ms.
- `browser_network` `clear` reports whether recording is active. Screenshot, select, upload, tab close and storage state honour the operation deadline and cancellation. `browser_upload` refuses names leaving its directory before touching the file system and hides host paths in errors.
- `browser_handoff` takes its first round through the operation queue, and a refused or expired handoff no longer sends the next click to a background tab.
- HTTP: `DELETE /leases/{id}` answers 500 when a release fails (cause through `onError`) and 404 for unknown leases. A failed body read keeps its cause. A failed `startBrowserMcpHttpServer()` closes only a manager it created. Closing continues past failures. Requests without a port are checked as port 80. Closing leases do not count against `maxLeases`. A failed compatibility initialize frees its session slot.
- The manager and pool close every browser even when one fails, and a browser that fails to close no longer keeps its pool slot. Socket options and paths are validated before connecting or creating the temporary directory, and handshake errors keep their `cause`.
- SDK transports are wrapped by an explicit decorator instead of being patched in place.

### Tooling

- Releases are published by a separate job that alone can request the npm OIDC token. It installs no dependencies and publishes, with `--ignore-scripts`, the tarball that the verification job built and tested.
- The release gate depends only on the regression and platform workflows on the tagged commit. It ignores pull-request runs, and the Chromium preview never blocks a release.
- The platform matrix tests Chrome for Testing one major version behind the current stable release, resolved at run time.
- `@types/node` is pinned to 24.19.2, matching `engines: >=24.22.0`, so type checks no longer accept APIs from later Node.js majors.
- `npm run test:mcp` runs every MCP unit test (`test/unit/mcp-*.test.ts`), including the action and state tests. The test map derives the public API from the package's entry points.
- Soak runs fail when a forbidden command is attempted, and `status.json` is replaced atomically. `bench:compare` reports `coldStart` and `coldStartMasked`. The unused `example` script is removed.

## 0.6.1 — 2026-11-01

- Unconfirmed composition cancellation blocks only its top-level page and child frames when all other cleanup and replies have settled and no managed keys/buttons remain held. Other pages keep using the connection. Only destruction of that top-level target clears its block; unknown ownership and other cleanup failures retain connection-wide blocking.
- Managed held keys and mouse buttons are tracked per top-level page: an acknowledged release through any attachment or destruction of the page clears the hold, avoiding unnecessary connection-wide blocking.
- `Keyboard.compose()` and input scopes accept `pageEvents: false`, which sends no `*.enable` command. Navigation then stops input only through the caller's signal; compositions still check focus and document before every step.
- Composition focus probes run in an isolated world instead of the page's main world, and no longer send `DOM.getDocument`, which implicitly enabled the DOM domain. `compose()` and input scope `run()` accept `executionContextId` to use the caller's own context.
- Composition requires an editable focus. The first `update()` fails with an `ActionabilityError` cause before any composition command unless the focus is a writable text input or textarea, or contenteditable content. Previously such a composition reported `completed` without inserting text.
- Composition follows focus into closed shadow roots, so a focus change between two inputs of one closed root is detected, and checks contenteditable content by its editing host. Focus in a cross-origin frame has unknown editability: composition proceeds and the report trace records `compositionFocusUnknown`.
- `PresentationLease` accepts `screencast` parameters (`format`, `quality`, `maxWidth`, `maxHeight`, `everyNthFrame`) for `Page.startScreencast`.
- Timeouts, durations and input `wait()` reject values above 2147483647 ms instead of firing after 1 ms.
- Starting a presentation lease on an ended session keeps the session's end reason as `cause`. Add `Session.closeReason` and `Connection.closeReason`.
- `keyDefinition()` rejects `Object.prototype` names such as `toString` instead of returning inherited functions.
- `handleSignals: true` re-raises SIGINT/SIGTERM after closing the owned Chrome when no other handler is registered, so the host terminates as it would by default.
- A failed `close()` of an owned browser can be retried; launch cleanup failures no longer replace the original startup error.
- `BrowserContext.close()` stops its proxy forwarder even when `Target.disposeBrowserContext` fails. A tab whose initialization fails is detached from Chrome.
- `Tab.addInitScript()` removes the script again when registration fails.
- MCP: the legacy transport answers `ping` during initialization; `POST /leases` answers 503 instead of 429 for non-capacity failures; idle sweeps no longer overlap.
- `nodriver-mcp` rejects an option whose value is missing, `--port` without the HTTP transport and `--socket-path` without the socket transport.

## 0.6.0 — 2026-10-30

- Apply one input deadline and cancellation signal to queueing, preparation and each effective CDP command. Expose prompt interruption snapshots and `InputActionError.cleanup`, with an independent cleanup budget and blocked input after unconfirmed cleanup. Inputs are never replayed.
- Element action preparation failures also use `InputActionError`; inspect `cause` for the original timeout, cancellation or actionability error.
- High-level input watches the target frame and its ancestors; unrelated iframe navigation or removal does not interrupt the action.
- Add explicit `Keyboard.compose()` with UTF-16 selections, update/commit/cancel, focus and document checks, and at most one commit attempt. Ordinary `type()` keeps its existing behavior.
- Add `Browser.inputScope()` and `createInputScope()` for raw target sessions, sharing the connection's Tab input queue, step budgets and guards, reverse-order resource release and structured partial results.
- Add bounded `Browser.presentationLease()` for background raw target presentation with frame, byte, duration and ACK limits, explicit stop cleanup and disconnect-aware reports. It never activates targets, enables Runtime or replays input.
- Presentation leases are exclusive per session, process frames received during startup, separate lease state from cleanup state, and freeze the final report with outstanding ACK counts when cleanup reaches its deadline.

## 0.5.0 — 2026-10-25

- Add event-driven `Connection.drain()` and `Browser.drain()` for pending requests, late replies and library attachment cleanup. Resolve only while connected and drained; reject distinctly on disconnect, timeout or abort. Drain never replays input.
- Add `getStartupDiagnostics(error)` with startup stage, total/stage elapsed time and available PID, exit status and bounded stderr, captured before failure cleanup. Preserve error types and caller cancellation identity. Plain detached stderr remains explicitly marked as discarded; supervised detached mode captures it.
- Add opt-in payload-free `observe.onPerformance` for connection queue, serialization, response wait, JSON parse, synchronous dispatch timings and UTF-8 message sizes, without another JSON parse.
- Add opt-in `supervised: true` with detached WebSocket launch: Windows Job Object or macOS/Linux process-group helper supervises Chrome until explicit release, retaining at most 16 KiB stderr before handoff. `ReleaseUncertainError` reports lost commit acknowledgements without killing potentially released browsers.

## 0.4.2 — 2026-10-24

- Maintenance release with CI and test-suite changes only; the API is the same as in 0.4.1.

## 0.4.1 — 2026-10-23

- Add payload-free `observe.onResponse` with correlated CDP request IDs and late-response status, plus `Connection.unansweredCount` for send attempts still awaiting replies after cancellation, timeout or session end. Existing `onSettle`, trace and `pendingCount` semantics are unchanged. See [raw sessions](docs/raw-sessions.md) for cleanup and disconnection boundaries.

## 0.4.0 — 2026-10-21

### Breaking changes

- Node.js ≥ 24.22.0 is required for package use, development and tests. Bun is no longer supported; the package uses Node.js HTTP and standard ESM throughout.
- `maskHeadless` defaults to `false`: headless Chrome keeps its native UA and Client Hints. Pass `maskHeadless: true` for the previous behavior. Masking changes only the page and Dedicated Workers, so Shared/Service Workers can disagree with it.
- Without an explicit seed, each input behavior picks a random seed once instead of using `1`. Pass `seed: 1` to keep the old repeatable sequence. Reconfiguring without a seed keeps the current stream, and input reports include the action-start PRNG state.

### Added

- Opt-in MCP 2025-11-25 / 2025-06-18 compatibility (`--mcp-compat`) on stdio and the HTTP `/mcp/compat` route, sharing the browser core, permissions and queues. The default `/mcp` entry point stays strict. Works with Pi 1.3.0's built-in MCP extension; see [agent compatibility](docs/agent-compatibility.md).
- `npm run bench:audit`, a browser comparison benchmark with checks for native fields, descriptors, Worker/request consistency and cleanup, plus a manual collector for physical-input baselines.
- `npm run bench:worker-environment`, which compares Worker startup configuration strategies across seven execution contexts.
- `npm run bench:handoff:manual`, an interactive collector for testing human handoff end to end.
- AX phase and queue benchmarks, and a Chrome Beta/Dev/Canary regression workflow.

### Fixed

- Font diagnostics run in independent temporary CDP sessions, so they no longer disable caller-owned DOM/CSS subscriptions.

## 0.3.0 — 2026-10-21

- Add `attach: 'none'` to launch/connect and independent `Browser.attachSession()` attachments without Tab/Frame initialization. Raw mode skips headless UA masking and rejects high-level Tab creation.
- Add `TargetSession.ended`, `endReason`, `detach()` and typed `SessionEndedError`. Detach, target destruction/crash and connection loss immediately reject pending requests and event waits and clear subscriptions.
- Cancelled attaches clean up late responses with independent bounded detach requests; unconfirmed cleanup disconnects the connection. Crash ends raw sessions; recovery requires reattachment.
- Apply a single initialization deadline and AbortSignal across endpoint discovery and the complete browser handshake, with owned-process cleanup on launch failure.
- Add payload-free synchronous send observation (`observe.onSend`) and correlated settlement (`onSettle`), preserving existing trace behavior.
- Extend ScriptedChrome with modeled detach and delayed attach replies. Add raw-session unit, real Chrome and built-package acceptance.

## 0.2.1 — 2026-10-21

- CI and platform workflows now run only Node.js, with source tests and package smoke tests. Runtime guidance and validation documentation focus on Node.js.
- Documentation under `docs/` is now in English; the Simplified Chinese versions move to `docs/zh-CN/` and ship in the package. `npm run test:map` writes both language versions of the API test map.

## 0.2.0 — 2026-10-20

- `Browser.launch()` accepts the same `trace` callback/boolean as `connect()`, including startup commands, duration, failures and cancellation.
- Add `nodriver-ts/testing`: `ScriptedChrome` provides a strict loopback CDP peer with startup replies, real Browser/Tab/Session objects, typed scripts, command records, target events, crashes and disconnection.
- Add `ProfileInUseError` for verified live controller/endpoint ownership and Windows Chrome's native `lockfile` sharing conflict, including browsers without a debugging port. Unlocked leftover files do not count as ownership; native Unix singleton inspection is not added.
- Add opt-in `detached: true` WebSocket launch and `Browser.release()` for handing Chrome to a later process, including on Windows. Release returns the endpoint, drops process ownership and signal hooks, removes the controller profile lock, and retains the profile; later close/disposal only disconnects. Pipe handoff and host-dependent proxy contexts are rejected. Detached launch discards stderr and documents the pre-release crash window.
- Without a `timeout`, `Browser.launch()` and `Browser.connect()` wait up to 30 seconds for Chrome to start or answer and complete the CDP handshake (was 15 s for launch, 10 s for connect and the WebSocket handshake). A first start on a fresh CI runner can exceed 15 seconds. The MCP server uses the same default for launching and for `--endpoint`, and its per-command deadline rises from 10 to 30 seconds; operations stay bounded by the operation deadline.

## 0.1.0 — 2026-10-20

First public release.

### Browser engine

- Drives Chrome, Chromium and Edge over CDP through WebSocket or Pipe, with typed commands and events from a pinned `devtools-protocol`. Every command and wait takes a `timeout` and an `AbortSignal`.
- Never sends `Runtime.enable`, `Runtime.addBinding`, `Console.enable` or `Debugger.enable`, and never falls back to them. The main world is found through the frame's document and `DOM.resolveNode`, with the result validated.
- Launches headful by default. In headless mode, `maskHeadless` removes "HeadlessChrome" from the UA string and UA client hints, and `AutomationControlled` is disabled so `navigator.webdriver` is natively `false`. Chrome's sandbox and site isolation stay on.
- Temporary and persistent profiles. Persistent profiles get a PID/hostname lock that reclaims stale locks. Close is idempotent and cleans up the process tree, and `Browser.connect()` can attach only to the tabs this client created.
- Same-process iframes, OOPIFs and nested OOPIFs each run in their own session, and handles are invalidated per document generation. BFCache, crashes and process swaps are handled.
- CSS, XPath and text queries pierce open and closed shadow roots. A query's `timeout` and `signal` bound every CDP request it makes.
- Browser contexts with per-context proxies, including authenticated HTTP(S) and SOCKS upstreams.
- Cookies, permissions, and storage snapshots. A snapshot covers the first-party localStorage of every origin the context's frames have used, including closed tabs. Restores run on an intercepted blank page, so sites are never contacted and redirects are never followed.
- Fetch-based routing and authentication. `Network.enable` is sent only when a feature needs it.
- Downloads with completion and cancellation, uploads, PNG/JPEG/WebP screenshots (full page or element), and PDF.
- `NODRIVER_TRACE=1` traces CDP commands (method, session, duration and error code) without logging parameters.

### Input and environment

- Clicks check visibility, stability and occlusion, including through parent frames, and are never replayed.
- An optional seeded `human` input policy adds pointer trajectories, key-event typing for US-layout characters and wheel scrolling. Other text goes through `insertText`. Input actions return an `InputReport`.
- On macOS, key events carry Chrome's editing commands, so `Meta+A`, `Meta+C/X/V/Z`, `Shift+Meta+Z` and the Alt/Meta arrow and delete chords act as they do on a physical keyboard.
- `inspectEnvironment()`, `diagnoseEnvironment()` and `alignEnvironment()` sample the environment, produce structured diagnostics and apply explicit, verified overrides. No external network access happens unless configured.

### MCP server

- One tool implementation serves stdio, loopback Streamable HTTP, local socket / Windows named pipe and in-memory transports. Only MCP 2026-07-28 is supported.
- 26 default tools, plus `browser_upload`, `browser_downloads` and `browser_storage_state`, which are restricted to host-configured directories.
- Short element refs from an indented accessibility snapshot. Actions return summaries covering navigation, new tabs and dialogs.
- Application-level leases that persist across requests and reconnects, with a pooled set of browsers. A download wait does not block the click that triggers it.
- `nodriver-mcp` CLI with launch, tool-surface and limit flags.

### Runtimes

- Node.js. The MCP HTTP server uses `node:http`.
- Windows, Linux (x64 and ARM64) and macOS (ARM64).

### Tooling

- The test suite uses `node:test` with `expect`. Node.js runs the TypeScript sources directly, so tests need no build step; CI covers Windows and Linux and checks the built package. npm is the package manager.
- `npm run test:map` regenerates [docs/test-map.md](docs/test-map.md), which maps each public member, exported function and MCP tool to the tests that call it.
- `npm run bench:compare` runs the same workload against Python nodriver 0.50.6 on the same machine.

Verified platforms and known limits are listed in [docs/support.md](docs/support.md).
