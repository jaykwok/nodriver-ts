# Raw target sessions

[简体中文](zh-CN/raw-sessions.md)

Use `attach: 'none'` on `Browser.launch()` or `Browser.connect()` when your application owns page initialization, target tracking and CDP commands.

```ts
import { Browser } from 'nodriver-ts';

const browser = await Browser.launch({ attach: 'none', headless: true, detached: true });
try {
  const { targetId } = await browser.cdp.send('Target.createTarget', { url: 'about:blank' });
  const session = await browser.attachSession(targetId, { timeout: 5000 });
  const result = await session.send('Runtime.evaluate', { expression: '6 * 7' });
  console.log(result.result.value);
  await session.detach();
  const endpoint = await browser.release();
  // Persist endpoint for Browser.connect({ endpoint, attach: 'none' }).
} finally {
  await browser.close(); // After release, only disconnects.
}
```

## Attachment policies and readiness

| Policy          | Automatic page attachment                          | Explicit `newTab` / `attachTarget` |
| --------------- | -------------------------------------------------- | ---------------------------------- |
| `all` (default) | Existing pages, future pages and popups            | Allowed                            |
| `created`       | Pages created through this client and their popups | Allowed                            |
| `none`          | None; `tabs` stays empty                           | Rejected before sending CDP        |

`attachSession()` works with every policy and always creates a new, independent attachment; it does not deduplicate by target. In `none`, no page, popup or `Target.attachedToTarget` event ever creates a Tab or Frame.

In `none`, launch/connect is ready once the connection is open and `Browser.getVersion`, `Target.getBrowserContexts`, `Target.setDiscoverTargets({ discover: true })` and `Target.getTargets` have completed. It does not wait for a startup page and can return with no page targets. Track pages with `pageTargets` and root `Target.*` events, not `tabs`.

`none` skips the optional headless UA masking probe and overrides, and rejects an explicit `maskHeadless: true`; Chrome launch flags still apply. Each raw attach sends only `Target.attachToTarget({ targetId, flatten: true })`, never `Page.enable`, `Page.setLifecycleEventsEnabled`, `Target.setAutoAttach` or any `Runtime.*` command. Domain setup, screencast acknowledgements and teardown are up to you. The one exception is managed input: `inputScope()` runs and `keyboard.compose()` send `Page.enable` by default so that navigation interrupts input; `pageEvents: false` sends no `*.enable` command.

Launch/connect share one total initialization deadline (default 30 s) and the abort signal across endpoint discovery, version, contexts, target discovery/listing and automatic attachments. A failed launch closes its connection and cleans up its owned process; a failed connect only disconnects. Process cleanup has its own bounded termination waits and may outlast the deadline; a host hard crash still cannot run cleanup.

## Managed raw input

`browser.inputScope(session)` and `createInputScope(session)` share the connection's input queue with Tab input and standalone mouse/keyboard objects. Each `run()` manages held keys/buttons and explicit composition under one deadline/signal/guard, cleans up in reverse order and returns an `InputReport`. Scopes never activate the target. Direct `session.sendWith()` calls bypass this queue. See [input scopes, composition and cleanup](input.md) for the API and interruption contract.

## Bounded background presentation

`browser.presentationLease(session, options)` keeps a raw target observable for a short, bounded period through `Page.startScreencast` and `Page.stopScreencast`. The lease is independent of target focus, Runtime, input retry and unrelated connection work.

```ts
const lease = browser.presentationLease(session, {
  screencast: { format: 'jpeg', quality: 30, maxWidth: 320, maxHeight: 240 },
  maxDuration: 3000,
  maxFrames: 8,
  maxBytes: 2_000_000,
  maxInFlightAcks: 4,
});
try {
  await lease.start();
  // Perform background target work here.
} finally {
  const report = await lease.close();
  console.log(report.state, report.frames, report.acknowledgedFrames);
}
```

Defaults: 5 s duration, 16 frames offered for acknowledgement, 4 MiB of decoded frame bytes, 4 concurrent ACKs, a 2 s start deadline, a 1 s per-ACK deadline and a 2 s stop/ACK cleanup budget. Pass `untilClosed: true` to leave duration, frame and byte caps unbounded until `close()` (or pass `Infinity` / `null` for `maxDuration`, `maxFrames` or `maxBytes` individually; explicit finite caps still apply). Reaching a duration, frame, byte or ACK limit, or an ACK timing out, stops the lease and records the reason. `close()` is idempotent and waits for the stop command and the lease's own ACK work; other commands on the connection keep their own lifecycle. If the session disconnects, the report is `disconnected` and cleanup ends with the connection.

`screencast` passes `format`, `quality`, `maxWidth`, `maxHeight` and `everyNthFrame` to `Page.startScreencast`; Chrome's defaults apply to omitted fields. Finite durations and timeouts accept up to 2147483647 ms, the Node.js timer limit. Starting a lease on an ended session rejects directly with the session's `closeReason`: `SessionEndedError` if that target/session ended, or `DisconnectedError` if the browser connection closed.

A session has at most one active presentation lease; a lease that is still idle can start after the current one closes. Frames that arrive while a lease is `starting` count against the same frame, byte and ACK limits as frames received while it is `active`. Do not call `Page.startScreencast` or `Page.stopScreencast` directly on a session while a lease is active.

The report keeps the lease outcome (`state`) separate from cleanup (`cleanup`). `state` is `active`, `stopped`, `timed-out` (a limit or ACK timeout ended the lease), `failed` or `disconnected`. `cleanup` is `pending`, `completed`, `timed-out` (ACK work remained when the cleanup budget ran out), `failed` or `disconnected`. `reason` records why the lease ended; when `Page.stopScreencast` fails, `reason` is kept, `state` becomes `failed` and the error is added to `cleanupErrors`. The report also counts offered, acknowledged and dropped frames, encoded bytes, ACK errors and cleanup errors, and `inFlightAcks` holds the ACKs still outstanding at close. After `close()` resolves, the report is a stable snapshot. Screencast ACKs are reported separately from input actions. Background throttling remains up to Chrome and the operating system.

## Isolated worlds without `Runtime.enable`

`createIsolatedWorld(session, options?)` and `evaluateIsolated(session, fn, arg?, options?)` evaluate expressions or functions in a cached `Page.createIsolatedWorld` context without ever sending `Runtime.enable`, `Page.enable` or `DOM.enable`, and never fall back to the page's main world. `frameId` defaults to `targetId` (`session.targetId` on a `TargetSession`, or `options.targetId`), and `worldName` must be non-empty when specified (defaults to a random UUID).

Choose `scope` and `verification` to match your session model:

- `scope: 'session'` (default) caches per `Session` and defaults to `verification: 'strict'`, which binds a V8 `RemoteObjectId` handle for `globalThis`, verifies it against both the frame's main world (`DOM.describeNode` + `DOM.resolveNode`, without enabling `DOM`) and a re-query of `(frameId, worldName)`, and runs warm evaluations in 1 round trip via `Runtime.callFunctionOn` (or a guard-checked `Runtime.evaluate` when `executionTimeout` or `disableBreaks` is set).
- `scope: 'target'` shares cached worlds on `session.connection` by `(targetId, frameId, worldName, grantUniversalAccess, verification)` so applications that attach and detach a fresh `TargetSession` per operation reuse the document's isolated world without recreating it:
  - `verification: 'guard'` (default for `scope: 'target'`) touches zero `DOM.*` commands and zero main-world objects: on cold bind (for `evaluate()`, `context()` and `run()` alike), it binds a temporary `globalThis` handle, re-confirms `(frameId, worldName)` via `Page.createIsolatedWorld`, stamps a single non-enumerable random token onto that verified handle via `Runtime.callFunctionOn` and releases the temporary handle (4 round trips once per document), then verifies that token read-only in 1 round trip on subsequent `TargetSession`s so a numeric `executionContextId` reused across a process swap fails closed (`isContextGone(error) === true`) without writing properties or running user code in the wrong world.
  - `verification: 'none'` sends zero `DOM.*` commands, writes zero global properties and passes string expressions to `Runtime.evaluate` verbatim without wrapper code: 2 round trips on cold `evaluate()`, 1 round trip on warm `evaluate()`, and **0 round trips** on warm `world.context()` / `world.run()` (for example to pass `executionContextId` directly to `DOM.resolveNode`).
  - Calling `world.dispose()` on a `scope: 'target'` wrapper stops only that wrapper's pending waits without clearing the shared target cache; evict entries explicitly with `world.invalidate(staleContextId?)` or `invalidateIsolatedWorlds(connection, { targetId?, frameId?, worldName? })`. Passive target-cache cleanup listens to `Target.targetDestroyed` and `Target.targetCrashed` on `connection.root` (delivered automatically when `Target.setDiscoverTargets` is enabled, as in `Browser.launch()` / `Browser.connect()`; on a bare `Connection` without target discovery, rely on `isContextGone` recovery or `invalidateIsolatedWorlds()`).

`evaluate()` and `evaluateIsolated()` forward `silent`, `disableBreaks`, `throwOnSideEffect`, `userGesture` and `executionTimeout` when defined (omitting unset flags; `throwOnSideEffect: true` also rejects layout-inducing DOM getters in V8, and `userGesture: true` triggers synthetic user activation). Pass `onEvent(event, info)` (`'created' | 'create-failed' | 'recovered'`) on `IsolatedWorldOptions` or per call to observe cold creations, failures and post-context-loss recoveries. Both `isContextGone(error)` and `isFrameGone(error)` are exported from the root entry point, and `StaleElementError` carries an optional structured `reason` (`'node-detached' | 'frame-detached' | 'context-gone' | 'world-mismatch' | 'disposed'`) so callers can distinguish detached frames, detached nodes, world mismatches and disposed worlds without parsing messages (disable automatic replay with `retryOnContextGone: false`). Internal cold-start commands are bounded (at most `Math.min(connection.timeout, Math.max(callerTimeout ?? 0, 10_000))`), and `world.dispose()` cancels in-flight cold-start commands for `scope: 'session'` worlds. `context()` and `run()` return or pass a point-in-time numeric `executionContextId` valid only while that document/renderer lives, and `run()` bounds both setup and awaiting its callback by `timeout` and `signal` (pre-aborted signals send no CDP commands and cancellation during setup never starts the callback).

### Managed object groups and batched node calls

- `createObjectGroup(session, name?)` returns an `ObjectGroupScope` (`AsyncDisposable`) whose `release(options?)` sends `Runtime.releaseObjectGroup` (1 s default caller timeout, applied even when only `signal` is given; the underlying wire send is capped at `Math.min(connection.timeout, Math.max(waitTimeout, 5000))` so retries are not stalled behind a 30 s wire wait) and sets `released = true` only once Chrome confirms it or the session closes. Pre-aborted calls send no CDP command; concurrent callers share one in-flight wire release while each caller's `timeout` and `signal` settle only its own wait without aborting sibling waiters. Use `await group.release(options)` directly whenever you need observable confirmation (and error propagation) that remote release succeeded.
- `world.withObjectGroup(task, options?)` combines `world.run()` with a fresh `ObjectGroupScope`, queuing background group release on the connection on normal return, error, `contextGone` retry, `world.dispose()`, timeout or abort without extending caller deadlines. Because background cleanup suppresses release errors, `connection.drain()` waits only until those cleanup commands have settled on the wire, not that every remote release succeeded.
- `world.callOnNodes(backendNodeIds, fn, arg?, options?)` resolves `backendNodeIds` into the isolated world in chunks (`chunkSize`, default `128`), executes synchronous `fn(element, arg, shadow)` across each chunk in one `Runtime.callFunctionOn` call (never enabling `DOM`, `Runtime` or `Page`, defining `fn` in a scope free of wrapper local bindings so bare page globals resolve cleanly, and compatible with `throwOnSideEffect: true`), and queues background object-group release on the connection without extending caller deadlines (plus releasing late `DOM.resolveNode` handles on abort/timeout; `connection.drain()` waits for wire settlement, not release success). Pass `includeClosedShadow: true` (and optionally pre-discovered `discovered`, `includeOpen`, or `rootBackendNodeId`) to discover/resolve closed shadow roots once per attempt and inject a frozen read-only `BrowserClosedShadowLookup` as the third argument to `fn(element, arg, shadow)` with zero `globalThis` writes. `async` functions and Promise-returning callbacks are rejected with `TypeError` (both at the TypeScript type level and at runtime, suppressing unhandled rejections for returned native `Promise`s). Automatic context-loss retry runs only when zero callback invocations are confirmed (pre-call failures or earlier chunks whose resolved nodes were all detached); once a `Runtime.callFunctionOn` has been dispatched and fails with an uncertain outcome such as `Execution context was destroyed`, the error is surfaced instead of replaying callbacks. `skipMissingNodes` (default `true`) governs `DOM.resolveNode` misses (`true` returns `{ ok: false, backendNodeId, stale: true }`, `false` throws `StaleElementError`); independently, `requireConnected` (default `true`) governs already-resolved nodes with `isConnected === false` (`true` returns `stale: true` even when `skipMissingNodes: false`, `false` invokes `fn` on disconnected nodes as well).

### Multi-frame pools and fan-out

`createIsolatedWorldPool(session, options?)` (`IsolatedWorldPool`) caches one `IsolatedWorld` per `frameId` on a session (reusing the connection-level cache across ephemeral `TargetSession`s when `scope: 'target'`). For repeated polling on a session, reuse one `IsolatedWorldPool` (or pass `scope: 'target'` with an explicit `worldName`), because repeated session-scoped `evaluateAcrossFrames()` calls without a `worldName` create a fresh world name each time. `pool.evaluateAll(frameIds, fn, arg?, options?)` and the one-shot `evaluateAcrossFrames(session, frameIds, fn, arg?, options?)`—along with closed-shadow counterparts `pool.withClosedShadowRoots(frameId, fn, arg?, options?)`, `pool.withClosedShadowRootsAll(frameIds, fn, arg?, options?)` and `withClosedShadowRootsAcrossFrames(session, frameIds, fn, arg?, options?)` (supporting per-frame `discoveredByFrame` and `nodeBackendIdsByFrame`)—fan out under one shared `timeout`/`signal` and optional `concurrency` cap, returning per-frame `{ status: 'ok', frameId, value } | { status: 'detached', frameId, error: StaleElementError } | { status: 'error', frameId, error }` outcomes: `status: 'detached'` is reported only when the protocol reports the frame itself is gone (`No frame for/with given id`), while transient/exhausted execution-context errors (such as `Execution context was destroyed` during navigation) and script exceptions stay `status: 'error'` so callers do not drop still-mounted frames.

### Closed Shadow DOM live read-only discovery

`world.discoverClosedShadowRoots(options?)` (and standalone `discoverClosedShadowRoots(world, options?)`) scans the frame's DOM via a single read-only `DOM.describeNode({ objectId, depth: -1, pierce: true })` (iteratively traversing the node tree without call-stack recursion) without sending `DOM.enable`, `Runtime.enable`, `Page.enable` or `DOM.getDocument`, skipping child `contentDocument` frames and user-agent shadow roots while traversing open shadow roots so nested closed shadow roots are found too (`includeOpen: true` includes open author shadow roots, and `rootBackendNodeId` scopes to a subtree).

`world.withClosedShadowRoots(fn, arg?, options?)` (and standalone `withClosedShadowRoots(world, fn, arg?, options?)`) resolves the discovered closed shadow roots—plus any optional `options.nodeBackendIds`—into a single temporary `ObjectGroupScope`, invokes `fn(shadow, arg, nodes)` with a frozen read-only `BrowserClosedShadowLookup` (`roots`, `hosts` `WeakMap<Element, ShadowRoot>`, `slots` `WeakMap<Node, HTMLSlotElement>` built via non-flattened `slot.assignedNodes()`, `shadowRootOf()`, `assignedSlotOf()`, W3C flat-tree `composedParent()` excluding unslotted light-DOM children and populated `<slot>` fallbacks, and `isInComposedTree()`) and the frozen positional `nodes` array (`null` for missing nodes), and releases the object group in O(1). It writes zero properties to `globalThis` (fully compatible with `verification: 'none'`) and accepts `{ discovered }` to reuse an earlier discovery without another `DOM.describeNode` roundtrip.

### Background-tab-safe frame commit wait

`waitForFrame(session, options?)` awaits `frames` (default `1`) animation-frame commits inside an isolated world (reusing `options.world` or `options.worldPool` when provided) with zero `*.enable` commands and zero `globalThis` writes. When `document.visibilityState === 'visible'` it runs a bounded `requestAnimationFrame` capped by `rafTimeoutMs` (default `Math.max(50, frames * 40)` ms, preventing hangs in minimized or occluded windows); when hidden it falls back to a bounded timer (`hiddenDelayMs`, default `16` ms), returning `{ mode: 'raf' | 'hidden-timer' | 'raf-timeout', frames, visibilityState, elapsedMs }`. For a plain session, supply the owning frame ID. By default, repeated calls on one session reuse a private world name per frame, including calls to `inspectScrollContext()`. Use it inside `Mouse.wheel({ onNotch })` (before `await ctx.pace()`) so Blink commits scroll offsets and `scroll`-event DOM mutations before the next hit test.

## Cross-frame native hit testing and scroll context

`hitTestPoint(session, x, y, options?)` runs a zero-`*.enable` native CDP hit test (`DOM.getNodeForLocation` + `DOM.describeNode`). In the default `'viewport'` coordinate space it converts viewport coordinates to page coordinates through `cssVisualViewport ?? cssLayoutViewport` (accounting for visual viewport `scale`; pass `layoutMetrics` to avoid repeated `Page.getLayoutMetrics` calls, or `coordinateSpace: 'page'` for page coordinates). The result reports `{ frameId, backendNodeId, pageX, pageY, nodeType, nodeName, tag, attributes, opaqueHost, wheelMutable }`, flagging embedded frame/plugin hosts (`iframe`, `frame`, `fencedframe`, `object`, `embed`, `portal`) as `opaqueHost: true` and `<input type="number"|"range">` as `wheelMutable: true`.

Set `includeScrollContext: true` on `hitTestPoint()` (with an optional `worldPool` or `world`), or call `inspectScrollContext(session, { backendNodeId, frameId? }, options?)` directly, to inspect a node inside its **own** frame's isolated world without `*.enable` or `globalThis` writes: it returns `elementRect`, nearest scrollable composed container `scrollContainer` (including stable `backendNodeId` resolved inside the same `ObjectGroupScope` for direct container-identity comparison, `isDocument`, `overflowX`/`Y`, scroll dimensions, `canScrollX`/`Y`, `rect`), effective `viewportClip` and `containerViewportClip` (intersected across clipping composed ancestors in both the node's own frame and every accessible same-origin ancestor frame up to `window.top`, including parent-frame closed `<slot>` boundaries when `includeClosedShadow: true`, with `projectedAncestors` counting the frame offsets already included, and `reachedTopViewport` indicating projection into the top viewport), and optional `includeSelf?: boolean` (defaults to `true` so direct hits on scrollable `<div>`/`<textarea>` report themselves; pass `includeSelf: false` when querying which _outer_ container scrolls a scrollable target into view) plus pre-discovered `discovered` reuse (`hitTestPoint()` reuses a `ClosedShadowDiscovery` only when its `frameId` matches `hit.frameId`, and a bare entry array only when `options.world?.frameId === hit.frameId`, falling back to per-frame discovery on cross-frame hits).

## Lazy `DOMSnapshot` decoder

`parseDOMSnapshot(raw, { computedStyles?, cssScale?, omitEmptyStyles? })` wraps a raw `DOMSnapshot.captureSnapshot` response in a lazy, read-only `DOMSnapshotView` (`documents`, `rootDocument`, `documentByFrameId()`, O(1) `findNodeByBackendId()`) without issuing any CDP commands or enabling any domain. `cssScale` accepts either a positive uniform divisor or `{ x, y }` per-axis divisors (exposed as `cssScale`, `cssScaleX`, `cssScaleY`). Each `DOMSnapshotDocumentView` exposes `nodes()`, `node(index)`, `nodeByBackendId()`, and O(1) reverse-indexed `ownerNode` / `parentDocument` (symmetric to `DOMSnapshotNodeView.childDocument`), and each `DOMSnapshotNodeView` decodes strings, `attributes` / `attribute()`, rare fields (`shadowRootType`, `pseudoType`, `inputValue`, `textValue`, unified `formValue` returning `inputValue ?? textValue`, `inputChecked`, `optionSelected`, `isClickable`, `currentSourceURL`, `originURL`, `childDocument`), sparse layout boxes (`bounds`, `allBounds`, `offsetRect`, `scrollRect`, `clientRect`, scaled by `cssScale`) and `computedStyles` (`styles`, O(1) `style(name)`) on demand. By default (`omitEmptyStyles: false`), unpopulated Chrome style slots (`-1` or `''`) decode to empty strings (`''`), so numeric conversions like `Number(styles.opacity ?? '1')` would produce `0` unless empty strings are filtered; pass `{ omitEmptyStyles: true }` to omit empty style keys from `node.styles` and return `undefined` from `node.style(name)`.

## Event listener inspection without `*.enable`

`getNodeEventListeners(session, { objectId } | { backendNodeId }, { depth?, pierce?, world?, executionContextId?, releaseHandles?, types?, timeout?, signal? })` queries `DOMDebugger.getEventListeners` without enabling `DOM`, `Runtime`, `Page` or `Debugger`. Pass `types` (for example `['click', 'mousedown']`) to filter by event type while mapping results. For `{ backendNodeId }` targets, Blink places every returned `handler` / `originalHandler` into the input node's `objectGroup`, so cleanup always uses a single O(1) background `Runtime.releaseObjectGroup` with late-reply group cleanup (`releaseHandles` is ignored on `{ backendNodeId }` targets, so zero per-listener `Runtime.releaseObject` commands are sent even when scanning thousands of listeners with `depth: -1, pierce: true`). For direct `{ objectId }` targets, `releaseHandles` defaults to `'each'` (releasing each returned handle including on late replies); pass `releaseHandles: 'none'` when your `objectId` already belongs to your own temporary `ObjectGroupScope` so `await group.release()` releases everything in O(1). Because background cleanup suppresses release errors, `connection.drain()` waits only for those requests to settle on the wire; if you need observable release-error handling, resolve the node inside your own `ObjectGroupScope`, call `getNodeEventListeners(session, { objectId }, { releaseHandles: 'none' })`, and `await group.release()`.

Chromium scopes `DOMDebugger.getEventListeners` to the execution world of the passed `objectId`:

- To inspect **page main-world listeners**, pass `{ backendNodeId }` and **omit** both `world` and `executionContextId` (the default). The helper calls `DOM.resolveNode({ backendNodeId, objectGroup })` without `executionContextId` inside a temporary `ObjectGroupScope` to obtain a read-only main-world handle (still zero `*.enable` and zero JS execution in the main world).
- Pass `world` (`IsolatedWorld`) or `executionContextId` (or an isolated-world `{ objectId }`) only when you explicitly want listeners registered inside that execution world — an isolated-world handle returns only that isolated world's own listeners, not the page's main-world listeners.
- Missing nodes reject with `StaleElementError`.

## Window bounds and settled state

`setWindowState(cdp, targetId, bounds, { waitForState?, pollIntervalMs?, timeout?, signal? })` (and `tab.windowBounds(bounds?, options?)`) updates a target's browser window through the root browser CDP session. By default (`waitForState: false`), it performs a single `Browser.getWindowBounds` read-back. When `waitForState: true` and `bounds.windowState` is set, it polls `Browser.getWindowBounds` (every `pollIntervalMs`, default `50` ms, within a default `5000` ms timeout) until the OS window manager reports the target `windowState`.

## Session lifetime

`TargetSession` extends `Session` with `targetId`, `endReason`, `ended: Promise<EndReason>` and `detach({ signal?, timeout? })`. It inherits typed `send`, `sendWith`, `on`, `onAny`, `waitFor`, `id`, `closed` and `closeReason`.

The first terminal event wins, and `ended` resolves exactly once with one of these reasons:

| Reason             | Trigger                                                         |
| ------------------ | --------------------------------------------------------------- |
| `detach-requested` | This session's `detach()` was called                            |
| `detached`         | Chrome sent `Target.detachedFromTarget`                         |
| `target-destroyed` | Chrome sent `Target.targetDestroyed` first                      |
| `target-crashed`   | Chrome sent `Inspector.targetCrashed` or `Target.targetCrashed` |
| `disconnected`     | The CDP connection ended, including release/disconnect          |

`SessionEndedError` and `DisconnectedError` are distinct sibling subclasses of `NodriverError`:

- When a single target or session ends (`detach-requested`, `detached`, `target-destroyed`, `target-crashed`), pending requests, `waitFor`, subsequent commands/subscriptions and `PresentationLease.start()` reject directly with `SessionEndedError` (carrying `reason`, `targetId` and optional `sessionId`). Sibling attachments stay usable unless they share the destroyed/crashed target.
- When the browser CDP connection closes (`disconnected`, including WebSocket, Pipe `EPIPE` and custom transport close errors), pending and subsequent operations on all sessions reject directly with `DisconnectedError` (never `SessionEndedError`, with any raw transport error in `cause`), while `TargetSession.ended` still resolves with `'disconnected'`.
- Managed input actions (`InputScope.run()`, `Mouse`, `Keyboard`) always reject with `InputActionError` so callers keep `error.report` and `error.cleanup`, with the unwrapped `SessionEndedError` or `DisconnectedError` as `error.cause`.

Event subscriptions are removed on session end. Closing a target can yield `detached` before `target-destroyed`, depending on Chrome's event order.

A crash ends the **library** lifetime even though Chrome would let the original CDP attachment reload and evaluate after a renderer crash: the raw session is closed and its attachment cleaned up. To recover, wait for the root `Target.targetCrashed` notification (the session-level one can arrive first), then attach again and send `Page.reload`. If the target crashes again, repeat recovery after the next root crash notification. High-level Tab crash/reload behavior is separate.

`detach()` ends the local lifetime synchronously, then awaits `Target.detachFromTarget`; repeated calls share one promise. A signal aborted before the call leaves the session open; aborting after the send does not reopen it and starts independent cleanup. If the session has already ended or Chrome no longer has the attachment, `detach()` succeeds without another command.

If a root `Target.attachedToTarget` listener calls `connection.session(id)` for an attachment that `attachSession()` is creating, it gets a plain `Session`. Once the attach completes, events go to the returned `TargetSession` and the plain `Session` ends: `closed` is true, `closeReason` says why, and its commands reject.

## Cancelled attaches and bounded cleanup

An aborted or timed-out attach rejects immediately without affecting other attachments. If a successful response arrives later, the connection sends `Target.detachFromTarget` for that session ID with an independent 5 s deadline.

If no attach response arrives within 5 s of cancellation, or the cleanup detach (including the one after a failed `detach()`) cannot be confirmed within its own 5 s, the library disconnects the CDP connection. A protocol response saying the session is already gone counts as success. This exceptional closure ends **all** sessions on the connection, so no untracked attachment survives, and reports the cleanup failure through `onError`. Treat it as `connection_lost`; ordinary cancellation affects only the cancelled caller. Disconnecting does not kill a WebSocket browser; Pipe Chrome exits when its transport closes.

## Pre-send compliance guard (`beforeSend`)

`ConnectionOptions.beforeSend(method, params, sessionId)` (accepted by `new Connection()`, `Browser.launch()` and `Browser.connect()`) runs synchronously before a command is queued, serialized or sent over the transport. Throwing rejects that command before it reaches the wire, with zero pending/unanswered wire debt and without invoking `observe.onSend` / `onSettle` / `onPerformance`. Use it to enforce strict CDP boundaries across both application and internal library paths. It has zero overhead when omitted.

For an out-of-the-box read-only preset, pass `createCommandGuard(options?)` (which defaults to blocking `READ_ONLY_BLOCKED_COMMANDS`: `Runtime.enable`, `Debugger.enable`, `Page.addScriptToEvaluateOnNewDocument` with `CommandBlockedError`, and supports `blocked`, `extraBlocked`, `allow`, wildcard patterns `'Domain.*'` / `'*.method'` / `'*'`, and `onBlocked`), and combine multiple hooks with `composeBeforeSend(...guards)`.

## Observe sends, caller settlement and responses without recording payloads

```ts
const browser = await Browser.connect({
  endpoint,
  attach: 'none',
  observe: {
    onSend({ seq, method, sessionId, at }) {
      // Bind the application's current phase to this command here.
    },
    onSettle({ seq, durationMs, error }) {
      // The caller completed or failed; a cancelled command may still be running in Chrome.
    },
    onResponse({ seq, method, sessionId, at, durationMs, late, error }) {
      // A correlated response arrived, possibly after cancellation/timeout/session end.
    },
  },
});
```

`onSend` runs synchronously just before the transport's send method is called. `seq` is the connection's monotonically increasing CDP request ID (gaps are allowed), shared by all three callbacks. `at` is `performance.now()` in milliseconds. It records the send attempt; use `onResponse` to observe Chrome's reply. Sends made from inside an observer are queued to preserve transport invocation order. Observer exceptions are isolated. Keep callbacks short; aborting from a callback cannot unsend the observed attempt.

`onSettle` runs once per sent request when the caller's promise settles, in completion order. It reports the time since the send attempt and, on failure, the protocol error code or error name. A late response does not settle the caller again.

`onResponse` runs synchronously when a correlated response is processed. `sessionId` is the request's session ID, including for browser-level errors about detached sessions. `at` is the receive time from `performance.now()` and `durationMs` the send-to-response time. `late` means the request was already retired by cancellation, timeout, session end or send failure before the response arrived, regardless of whether the `onSettle` microtask has run. `error`, if present, is the CDP error code as a string. Duplicate or unknown responses are ignored; a session mismatch disconnects instead of acknowledging the command. No observer receives parameters, results or protocol error text.

For an ordinary response, `onResponse` runs before the asynchronous `onSettle`. Internal response processing and scheduling of cancelled-attach cleanup happen before `onResponse`. If a transport responds synchronously during a send, that cleanup send can still be queued: `pendingCount` includes it before `unansweredCount` does. `trace` callbacks run on completion; their shape and stderr output are independent of observers.

### Unanswered commands and bounded waiting

`connection.pendingCount` counts caller requests awaiting settlement, including queued sends. `connection.unansweredCount` counts active (non-detached) transport send attempts without a correlated response. After a sent command times out, for example, they can be `0` and `1`; the late response brings `unansweredCount` to zero without settling the caller again. The cleanup detach that a late reply to a cancelled attach triggers is counted too.

Cancellation and timeout do **not** remove unanswered commands. When a target session detaches, crashes or is destroyed while commands are in-flight, those commands move out of `unansweredCount` into a bounded FIFO retention map (`connection.detachedUnansweredCount`) so a vanished session never hangs `drain()` or leaks closures, while late browser-level errors still correlate `onResponse`. Transport write failures close the connection with `DisconnectedError`, clearing local bookkeeping and settling all sessions and `drain()` waiters (always check `closed` or the disconnection event). Pre-aborted requests, serialization failures, `beforeSend` rejections/aborts and queued requests cancelled before their send attempt add no debt. Entries hold only ID/method/session/timestamp metadata and remain until a response, session detach or connection closure, regardless of what history the application evicts. A peer that never replies on a live session can grow this metadata; stop issuing work, enforce your own cleanup deadline and disconnect if responses cannot be confirmed.

Connection closure clears the count without synthesizing responses, so always check `closed` or the disconnection event: after disconnect, zero reflects cleared bookkeeping. While open, the count can change as new commands are sent. Browser-side work may continue after a CDP reply. Serialize operation and cleanup ownership in the application before releasing it.

### Native drain

`await browser.drain({ timeout: 11000, signal, detached? })` delegates to `connection.drain()`. Without polling, it waits for pending and queued requests, active answerable wire attempts, abandoned attaches and library attachment cleanup, including the continuation that retries a failed detach. By default (`detached: 'ignore'`), unanswerable commands belonging to sessions that already detached do not block `drain()`; pass `{ detached: 'throw' }` to reject with `SessionEndedError` as soon as answerable debt reaches zero. To drain only one session without waiting on unrelated tabs sharing the same connection, call `await session.drain(options)` or `await connection.drainSession(sessionId, options)`. Synchronous observers and their queued sends run before the idle check.

| Outcome                                            | Result                                                              |
| -------------------------------------------------- | ------------------------------------------------------------------- |
| Open connection with all tracked work drained      | Resolves `void`                                                     |
| Already disconnected or disconnected while waiting | Rejects `DisconnectedError`, with the connection failure as `cause` |
| Deadline expires                                   | Rejects `TimeoutError`                                              |
| Signal aborts                                      | Rejects the signal's error reason                                   |

The timeout defaults to the connection's timeout. Each waiter has its own deadline and signal; timing out or cancelling a waiter does not cancel commands, retry input or disconnect, while library attachment cleanup keeps its own deadlines and can still disconnect on failure. Stop command producers first: drain is not a lock against later sends and does not await application promises, event waiters or all browser-side effects. A protocol error response settles the wire debt but does not turn the command's failure into success. A crashed target can leave commands that are never answered, so a drain deadline remains necessary.

```ts
// Stop/cancel the operation, then wait for its wire replies before detaching its session.
await browser.drain({ timeout: 11000 });
await session.detach({ timeout: 5000 });
await browser.drain({ timeout: 11000 });
```

### Optional performance observations

Set `observe.onPerformance(entry)` to receive payload-free measurements. This opt-in adds no JSON parse and stores no message body. `bytes` is the UTF-8 JSON message size, excluding WebSocket framing or pipe delimiters. All timestamps use `performance.now()`.

| Direction | Fields and measurement boundaries                                                                                                                                                                     |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `send`    | `seq`, `method`, `sessionId`, `at`, `bytes`; `queueMs` from entering the request queue to serialization start; `serializationMs` for JSON serialization                                               |
| `receive` | `kind` (`response`, `event`, `invalid`), `at`, `bytes`, `parseMs`, `dispatchMs`; correlated responses also include `seq`, `method`, `sessionId`, and `responseWaitMs` when that send was instrumented |

`responseWaitMs` runs from transport invocation (after `onSend`) to receive callback entry. It includes transport, network and Chrome time and cannot isolate Chrome execution. `dispatchMs` covers synchronous protocol processing and event/response callbacks, excluding the performance callback itself, Promise continuations such as `onSettle`, and asynchronous listener work. The queue in `queueMs` is the connection's reentrant send queue, not an application or input queue. Instrumentation and observers add overhead; these phases are not an end-to-end input latency breakdown.

Late responses keep their original `seq`; unknown and duplicate responses have no correlation fields. Callback exceptions are isolated. A synchronous transport may emit receive metrics before send metrics, so correlate by `seq`, not callback order. Sends rejected before serialization produce no metric. No entry includes payloads or protocol error text.

## Test support

`ScriptedChrome` from `nodriver-ts/testing` drives the same real objects: `(await ScriptedChrome.start()).connect({ attach: 'none' })`. It models independent attachments, `detachSession(id)`, `crashTarget(id)` and `destroyTarget(id)`. `attachReplyDelayMs` delays the attach reply after the attachment and its event exist, for cancelled-late-reply tests. Every command, including detaches, is recorded in `commands`.
