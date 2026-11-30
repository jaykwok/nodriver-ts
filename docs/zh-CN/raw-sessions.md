# 原始 target session

[English](../raw-sessions.md)

如果由应用自己负责页面初始化、target 追踪和 CDP 命令，可在 `Browser.launch()` 或 `Browser.connect()` 上使用 `attach: 'none'`。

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
  // 保存 endpoint，之后用 Browser.connect({ endpoint, attach: 'none' }) 重连。
} finally {
  await browser.close(); // release 之后只断开连接。
}
```

## 策略与就绪

| 附加策略      | 自动接管页面                 | 显式 `newTab` / `attachTarget` |
| ------------- | ---------------------------- | ------------------------------ |
| `all`（默认） | 现有页面、后续页面及弹出页   | 允许                           |
| `created`     | 本客户端创建的页面及其弹出页 | 允许                           |
| `none`        | 不接管；`tabs` 始终为空      | 发送 CDP 前拒绝                |

任何策略下都能调用 `attachSession()`，每次都新建一个独立的附加实例，不按 target 去重。`none` 下，任何页面、弹出页或 `Target.attachedToTarget` 事件都不会创建 Tab 或 Frame。

`none` 下，连接建立且 `Browser.getVersion`、`Target.getBrowserContexts`、`Target.setDiscoverTargets({ discover: true })` 和 `Target.getTargets` 完成后，launch/connect 即告就绪。它不等待启动页，返回时可能没有任何页面 target。请用 `pageTargets` 和根 session 的 `Target.*` 事件追踪页面，而不是 `tabs`。

`none` 会跳过可选的 headless UA 伪装探测与覆盖，显式传入 `maskHeadless: true` 会被拒绝；Chrome 启动参数照常生效。每次原始附加只发送 `Target.attachToTarget({ targetId, flatten: true })`，不发送 `Page.enable`、`Page.setLifecycleEventsEnabled`、`Target.setAutoAttach` 或任何 `Runtime.*` 命令。域初始化、录屏帧 ACK 和收尾都由你负责。唯一的例外是托管输入：`inputScope()` 的 run 和 `keyboard.compose()` 默认发送 `Page.enable`，以便导航能中断输入；传入 `pageEvents: false` 则不发送任何 `*.enable` 命令。

launch/connect 在端点发现、版本、上下文、target 发现与列举以及自动附加各阶段共用一个总初始化期限（默认 30 秒）和同一个取消信号。launch 失败会关闭连接并清理自有进程；connect 失败只断开连接。进程清理有独立且有界的终止等待，可能超出该期限；宿主硬崩溃时仍无法执行清理。

## 托管原始输入

`browser.inputScope(session)` 和 `createInputScope(session)` 与 Tab 输入及独立的鼠标/键盘对象共用连接的输入队列。每次 `run()` 在同一个期限、取消信号和 `guard` 下管理按住的按键、按钮和显式 composition，按逆序清理，并返回 `InputReport`。作用域从不激活 target。直接调用 `session.sendWith()` 不经过该队列。接口与中断约定见[输入作用域、composition 与清理](input.md)。

## 有界后台呈现租约

`browser.presentationLease(session, options)` 通过 `Page.startScreencast` 和 `Page.stopScreencast`，在一段有界的短时间内保持原始 target 可观察。租约与 target 焦点、Runtime、输入重试以及连接上的其他工作互不影响。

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
  // 在这里执行后台 target 上的工作。
} finally {
  const report = await lease.close();
  console.log(report.state, report.frames, report.acknowledgedFrames);
}
```

默认值：总时长 5 秒、最多送出 16 帧待 ACK、4 MiB 解码后帧字节、4 个并发 ACK、启动期限 2 秒、每个 ACK 期限 1 秒，以及 2 秒的停止与 ACK 清理预算。传入 `untilClosed: true` 可取消默认的时长、帧数和字节上限，使租约一直持续到 `close()`（也可对 `maxDuration`、`maxFrames`、`maxBytes` 单独传入 `Infinity` 或 `null`；显式有限上限仍会生效）。达到时长、帧数、字节或 ACK 上限，或某个 ACK 超时，都会停止租约并记录原因。`close()` 幂等，会等待停止命令和该租约自己的 ACK 工作；连接上的其他命令按各自的生命周期运行。session 断开时，报告为 `disconnected`，清理随连接一起结束。

`screencast` 会把 `format`、`quality`、`maxWidth`、`maxHeight` 和 `everyNthFrame` 传给 `Page.startScreencast`，未指定的字段使用 Chrome 默认值。有限时长和超时最大为 2147483647 毫秒，即 Node.js 定时器的上限。在已结束的 session 上启动租约会直接以该 session 的 `closeReason` 拒绝：单标签/单 session 结束时抛出 `SessionEndedError`，浏览器连接断开时抛出 `DisconnectedError`。

一个 session 同一时间最多只有一个活动的呈现租约；仍处于 idle 的租约可以在当前租约关闭后启动。租约处于 `starting` 时收到的帧，与 `active` 阶段一样计入帧数、字节和 ACK 上限。租约活动期间，不要在同一个 session 上直接调用 `Page.startScreencast` 或 `Page.stopScreencast`。

报告把租约结果（`state`）与清理状态（`cleanup`）分开。`state` 为 `active`、`stopped`、`timed-out`（因某项上限或 ACK 超时而结束）、`failed` 或 `disconnected`。`cleanup` 为 `pending`、`completed`、`timed-out`（清理预算耗尽时仍有 ACK 未完成）、`failed` 或 `disconnected`。`reason` 记录租约结束的原因；`Page.stopScreencast` 失败时 `reason` 保持不变，`state` 变为 `failed`，错误记入 `cleanupErrors`。报告还统计送出、已确认和丢弃的帧数、编码字节、ACK 错误和清理错误，`inFlightAcks` 为关闭时仍未完成的 ACK 数。`close()` 返回后，报告是稳定的快照。screencast ACK 与输入动作分开统计。后台节流仍取决于 Chrome 和操作系统。

## 无 `Runtime.enable` 的隔离世界辅助

`createIsolatedWorld(session, options?)` 和 `evaluateIsolated(session, fn, arg?, options?)` 通过缓存 `Page.createIsolatedWorld` 在隔离世界中求值，从不发送 `Runtime.enable`、`Page.enable` 或 `DOM.enable`，也绝不回退到页面主世界。`frameId` 默认为 `targetId`（`TargetSession` 上取 `session.targetId`，或取 `options.targetId`），显式指定 `worldName` 时必须为非空字符串（默认使用随机 UUID）。

可按 session 复用模型选择 `scope` 与 `verification`：

- `scope: 'session'`（默认）按单个 `Session` 缓存，默认 `verification: 'strict'`：绑定 `globalThis` 的 V8 `RemoteObjectId` 句柄，首次绑定时通过 `DOM.describeNode` + `DOM.resolveNode`（不启用 `DOM` 域）及对 `(frameId, worldName)` 的幂等复查确认严格身份；热缓存以 1 次往返调用 `Runtime.callFunctionOn`（设置 `executionTimeout` 或 `disableBreaks` 时走带守卫令牌的 `Runtime.evaluate`）。
- `scope: 'target'` 在 `session.connection` 上按 `(targetId, frameId, worldName, grantUniversalAccess, verification)` 共享缓存，适合每次操作新建并 `detach` 临时 `TargetSession` 的宿主跨 session 直接复用文档上的隔离世界：
  - `verification: 'guard'`（`scope: 'target'` 默认）：零 `DOM.*` 调用、零主世界触碰；首次冷绑定（无论入口是 `evaluate()`、`context()` 还是 `run()`）先绑定临时 `globalThis` 句柄、再通过 `Page.createIsolatedWorld` 复查 `(frameId, worldName)` 匹配，随后通过 `Runtime.callFunctionOn` 向已确认句柄写入单个不可枚举随机令牌并释放临时句柄（每个文档冷绑定 4 次往返），后续新 `TargetSession` 热缓存仅需 1 次往返只读核对令牌，即使在冷绑定窗口或跨进程导航复用数字 `executionContextId` 时也能安全拒绝（`isContextGone(error) === true`），不会向错误世界写入属性或执行用户代码。
  - `verification: 'none'`：零 `DOM.*` 调用、零全局属性写入，字符串表达式原样传给 `Runtime.evaluate`（不套任何包壳）：冷启动 `evaluate()` 2 次往返，热缓存 `evaluate()` 1 次往返，热缓存 `world.context()` / `world.run()` **0 次往返**（可直接把数字 `executionContextId` 传给 `DOM.resolveNode`）。
  - 在 `scope: 'target'` 包装实例上调用 `world.dispose()` 仅终止该实例自身的挂起等待，**不会**清空连接级共享缓存；显式淘汰请调用 `world.invalidate(staleContextId?)` 或 `invalidateIsolatedWorlds(connection, { targetId?, frameId?, worldName? })`。连接级缓存被动监听 `connection.root` 上的 `Target.targetDestroyed` 与 `Target.targetCrashed`（依赖连接已开启 `Target.setDiscoverTargets`，`Browser.launch()` / `Browser.connect()` 默认已开启；若直接使用未开启 discovery 的裸 `Connection`，则由 `isContextGone` 自动恢复或 `invalidateIsolatedWorlds()` 回收）。

`evaluate()` 与 `evaluateIsolated()` 按需透传 `silent`、`disableBreaks`、`throwOnSideEffect`、`userGesture` 与 `executionTimeout`（为 `undefined` 时不发送；注意 V8 在 `throwOnSideEffect: true` 下对触发 layout 的 DOM getter 同样会报错，`userGesture: true` 会触发合成用户激活）。可通过 `IsolatedWorldOptions` 或单次调用的 `onEvent(event, info)`（`'created' | 'create-failed' | 'recovered'`）观测首次创建、创建失败与上下文丢失后的恢复重建。根入口同时导出 `isContextGone(error)` 与 `isFrameGone(error)`，且 `StaleElementError` 携带可选结构化字段 `reason`（`'node-detached' | 'frame-detached' | 'context-gone' | 'world-mismatch' | 'disposed'`），便于不靠消息字符串区分 frame 分离、节点脱离、世界不匹配与实例已释放（可通过 `retryOnContextGone: false` 关闭自动重试）。内部冷启动命令带有有界超时上限（`Math.min(connection.timeout, Math.max(callerTimeout ?? 0, 10_000))`），且 `scope: 'session'` 实例在 `dispose()` 时会取消仍在途的冷启动命令。`context()` 与 `run()` 返回或传入的数字 `executionContextId` 仅在当前文档与渲染进程存活期间有效；`run()` 同时以 `timeout` 和 `signal` 约束准备阶段与回调等待（预先中止的信号不发任何 CDP 命令，准备阶段中止不启动回调）。

### 托管对象组与节点批量调用

- `createObjectGroup(session, name?)` 返回实现 `AsyncDisposable` 的 `ObjectGroupScope`，`release(options?)` 发送 `Runtime.releaseObjectGroup`（默认调用方超时 1 秒，仅传 `signal` 时同样生效；底层 wire 请求上限为 `Math.min(connection.timeout, Math.max(waitTimeout, 5000))`，避免首轮超时后后续重试被 30 秒旧请求卡住），仅在 Chrome 确认释放或 session 关闭后将 `released` 置为 `true`；发送前中止不发送任何 CDP 命令；多个并发调用方共享同一条在途释放请求，但各自的 `timeout` 与 `signal` 仅结算自身等待，不会中止其他等待者。需要可观测释放成功与错误传播的场景，请直接管理 `ObjectGroupScope` 并 `await group.release(options)`。
- `world.withObjectGroup(task, options?)` 将 `world.run()` 与全新的 `ObjectGroupScope` 结合，在正常返回、抛错、`contextGone` 重试、`world.dispose()`、超时或中止时立即在连接上登记后台释放请求而不突破调用方预算。由于后台清理会吞掉释放协议错误，`connection.drain()` 仅等待这些清理请求在线上结算，不保证远端释放均已成功。
- `world.callOnNodes(backendNodeIds, fn, arg?, options?)` 按批（`chunkSize`，默认 `128`）解析 `backendNodeIds` 并在每个批次仅发一次 `Runtime.callFunctionOn` 执行同步回调 `fn(element, arg, shadow)`（零 `DOM`/`Runtime`/`Page` 域启用、将 `fn` 定义在不含任何包装器局部绑定的全局词法作用域中、兼容 `throwOnSideEffect: true`），并在连接上立即登记每批对象组及超时/中止后迟到 `DOM.resolveNode` 句柄的后台释放而不延长调用方超时（`connection.drain()` 仅确认清理请求在线上结算，不证明远端释放成功）。传入 `includeClosedShadow: true`（可选配合预发现的 `discovered`、`includeOpen` 或 `rootBackendNodeId`）时，每次尝试仅发现并解析一次闭合 Shadow Root，并将冻结的只读 `BrowserClosedShadowLookup` 作为第三参注入 `fn(element, arg, shadow)`，全程零 `globalThis` 写入。`async` 函数或返回 Promise/thenable 的回调会在类型与运行时均被 `TypeError` 拒绝（对返回的原生 rejected `Promise` 也会先接管拒绝，避免在目标世界遗留 `unhandledRejection`）。上下文失效自动重试仅发生在已确认用户回调执行零次时（调用前上下文/句柄查找失败、守卫不匹配，或前序分片已解析节点全部已脱离）；一旦 `Runtime.callFunctionOn` 已发出且以执行结果不确定的错误失败（如 `Execution context was destroyed`），则直接保留原错误而不重放回调。两个节点状态选项相互独立：`skipMissingNodes`（默认 `true`）控制 `DOM.resolveNode` 解析失败的节点（`true` 返回 `{ ok: false, backendNodeId, stale: true }`，`false` 抛出 `StaleElementError`）；`requireConnected`（默认 `true`）控制已成功解析但 `isConnected === false` 的节点（`true` 时即使 `skipMissingNodes: false` 仍返回 `stale: true`，`false` 时对已脱离节点同样执行 `fn`）。

### 多 frame 隔离世界池与并发扇出

`createIsolatedWorldPool(session, options?)`（`IsolatedWorldPool`）在单个 session 上按 `frameId` 缓存 `IsolatedWorld`（`scope: 'target'` 时跨临时 `TargetSession` 复用连接级缓存）。对于持续轮询场景，请优先复用同一个 `IsolatedWorldPool`（或使用 `scope: 'target'` 并固定 `worldName`），避免在默认 session 作用域下反复调用 `evaluateAcrossFrames()` 每次新建不同名称的隔离世界。`pool.evaluateAll(frameIds, fn, arg?, options?)` 与一次性调用 `evaluateAcrossFrames(session, frameIds, fn, arg?, options?)`——以及对应的闭合 Shadow 批量接口 `pool.withClosedShadowRoots(frameId, fn, arg?, options?)`、`pool.withClosedShadowRootsAll(frameIds, fn, arg?, options?)` 与 `withClosedShadowRootsAcrossFrames(session, frameIds, fn, arg?, options?)`（支持按帧传入 `discoveredByFrame` 与 `nodeBackendIdsByFrame`）——在同一个总 `timeout`/`signal` 和可选 `concurrency` 上限下并发扇出，按 frame 返回 `{ status: 'ok', frameId, value } | { status: 'detached', frameId, error: StaleElementError } | { status: 'error', frameId, error }`：仅当协议明确报告 frame 不存在或已卸载（`No frame for/with given id`）时返回 `status: 'detached'`，导航期间重试耗尽的上下文错误（如 `Execution context was destroyed`）与脚本异常均保留为 `status: 'error'`，避免调用方误删仍挂载的活跃 frame。

### 闭合 Shadow DOM 实时只读发现

`world.discoverClosedShadowRoots(options?)`（及独立函数 `discoverClosedShadowRoots(world, options?)`）通过单次只读 `DOM.describeNode({ objectId, depth: -1, pierce: true })`（采用显式栈迭代遍历，极深 DOM 树也不会触发栈溢出）扫描当前帧的 DOM，不发送 `DOM.enable`、`Runtime.enable`、`Page.enable` 或 `DOM.getDocument`；遍历时跳过子 iframe 的 `contentDocument` 与浏览器内部 `user-agent` Shadow Root，同时会穿透开放 Shadow Root 以发现嵌套其中的闭合 Shadow Root（传 `includeOpen: true` 可同时包含开放作者 Shadow Root，传 `rootBackendNodeId` 可限定到子树）。

`world.withClosedShadowRoots(fn, arg?, options?)`（及独立函数 `withClosedShadowRoots(world, fn, arg?, options?)`）在同一个临时 `ObjectGroupScope` 中一并解析已发现的闭合 Shadow Root 以及可选的 `options.nodeBackendIds`，向 `fn(shadow, arg, nodes)` 传入冻结的只读 `BrowserClosedShadowLookup`（包含 `roots`、`hosts` `WeakMap<Element, ShadowRoot>`、基于非展平 `slot.assignedNodes()` 构建的 `slots` `WeakMap<Node, HTMLSlotElement>`，以及 `shadowRootOf()`、`assignedSlotOf()`、遵循 W3C flat-tree 语义并排除未入槽轻 DOM 子节点及已填充 `<slot>` 回退内容的 `composedParent()`、`isInComposedTree()`）和与 `nodeBackendIds` 一一对应的冻结节点数组 `nodes`（缺失或已脱离的节点为 `null`），结束后以 O(1) 批量释放对象组。全程对 `globalThis` 零写入（完全兼容 `verification: 'none'`），也支持传入 `{ discovered }` 直接复用前一次发现结果而不再发 `DOM.describeNode`。

### 后台标签安全的帧提交等待

`waitForFrame(session, options?)` 在隔离世界中等待 `frames`（默认 `1`）次动画帧提交（支持复用 `options.world` 或 `options.worldPool`），零 `*.enable`、零 `globalThis` 写入。页面处于 `document.visibilityState === 'visible'` 时使用受 `rafTimeoutMs`（默认 `Math.max(50, frames * 40)` ms）约束的有界 `requestAnimationFrame`（避免在最小化或被遮挡窗口中永久挂起）；页面隐藏时回退为有界定时器（`hiddenDelayMs`，默认 `16` ms），返回 `{ mode: 'raf' | 'hidden-timer' | 'raf-timeout', frames, visibilityState, elapsedMs }`。普通会话需要提供所属帧的 ID。同一会话中的连续调用默认在每个帧复用私有世界名称，`inspectScrollContext()` 也使用该名称。适合与 `Mouse.wheel({ onNotch })` 配合（在 `await ctx.pace()` 之前调用），让 Blink 先提交滚动偏移与 `scroll` 事件触发的 DOM 变更再执行下一刻度的命中复核。

## 跨帧原生命中测试与滚动上下文

`hitTestPoint(session, x, y, options?)` 执行零 `*.enable` 的原生 CDP 命中测试（`DOM.getNodeForLocation` + `DOM.describeNode`）。默认 `'viewport'` 坐标系下使用 `cssVisualViewport ?? cssLayoutViewport`（并结合视觉视口 `scale`）将视口坐标换算为页面坐标（可传 `layoutMetrics` 复用布局指标以省去往返，或传 `coordinateSpace: 'page'` 直接传页面坐标）。结果返回 `{ frameId, backendNodeId, pageX, pageY, nodeType, nodeName, tag, attributes, opaqueHost, wheelMutable }`，将嵌入式帧/插件宿主（`iframe`、`frame`、`fencedframe`、`object`、`embed`、`portal`）标为 `opaqueHost: true`，将 `<input type="number"|"range">` 标为 `wheelMutable: true`。

在 `hitTestPoint()` 上启用 `includeScrollContext: true`（可配合 `worldPool` 或 `world`），或直接调用 `inspectScrollContext(session, { backendNodeId, frameId? }, options?)`，会在命中节点**自身** `frameId` 的隔离世界中零 `*.enable`、零 `globalThis` 写入地读取其 `elementRect`、最近的可滚动组合容器 `scrollContainer`（在同一个 `ObjectGroupScope` 内解析出稳定的 `backendNodeId` 以便直接比较容器归属，返回 `isDocument`、`overflowX`/`Y`、滚动尺寸、`canScrollX`/`Y`、`rect`），以及穿过本帧与所有可访问同源祖先帧中裁剪祖先（含 `includeClosedShadow: true` 时的父帧闭合 `<slot>` 边界）及 `frameElement` 链求交得到的 `viewportClip` / `containerViewportClip`（`projectedAncestors` 表示已计入的祖先帧层数，`reachedTopViewport` 表示是否已投影到顶层视口）；并支持 `includeSelf?: boolean`（默认 `true`，直接命中可滚 `<div>`/`<textarea>` 时返回其自身；传入 `includeSelf: false` 可查询将某个可滚目标滚入视口的外层滚动容器）及预发现的 `discovered` 复用（`hitTestPoint()` 仅在 `ClosedShadowDiscovery.frameId === hit.frameId` 或传入裸数组且 `options.world?.frameId === hit.frameId` 时复用，跨帧命中时自动按命中帧重新发现）。

## 惰性 `DOMSnapshot` 解码器

`parseDOMSnapshot(raw, { computedStyles?, cssScale?, omitEmptyStyles? })` 将原始 `DOMSnapshot.captureSnapshot` 响应包装为惰性、只读的 `DOMSnapshotView`（`documents`、`rootDocument`、`documentByFrameId()`、O(1) `findNodeByBackendId()`），不发送任何 CDP 命令，也不启用任何域。`cssScale` 支持等比正数或非等比 `{ x, y }`（分别暴露为 `cssScale`、`cssScaleX`、`cssScaleY`）。`DOMSnapshotDocumentView` 提供 `nodes()`、`node(index)`、`nodeByBackendId()` 以及与 `DOMSnapshotNodeView.childDocument` 对称的 O(1) 反向索引 `ownerNode` 与 `parentDocument`；`DOMSnapshotNodeView` 按需解码字符串表、`attributes` / `attribute()`、稀疏字段（`shadowRootType`、`pseudoType`、`inputValue`、`textValue`、统一返回 `inputValue ?? textValue` 的 `formValue`、`inputChecked`、`optionSelected`、`isClickable`、`currentSourceURL`、`originURL`、`childDocument`）、稀疏布局框（`bounds`、`allBounds`、`offsetRect`、`scrollRect`、`clientRect`，按 `cssScale` 缩放）以及 `computedStyles`（`styles` 与 O(1) `style(name)`）。默认（`omitEmptyStyles: false`）会将 Chrome 中未填充的计算样式槽位（`-1` 或 `''`）解为空串 `''`（例如 `Number(styles.opacity ?? '1')` 会得到 `0`）；传入 `{ omitEmptyStyles: true }` 可从 `node.styles` 中省略空串键并让 `node.style(name)` 返回 `undefined`，便于直接配合 `??` 做默认值回退。

## 无 `*.enable` 的事件监听器查询

`getNodeEventListeners(session, { objectId } | { backendNodeId }, { depth?, pierce?, world?, executionContextId?, releaseHandles?, types?, timeout?, signal? })` 直接调用 `DOMDebugger.getEventListeners` 而不启用 `DOM`、`Runtime`、`Page` 或 `Debugger`。传入 `types`（例如 `['click', 'mousedown']`）可在映射阶段按事件类型白名单过滤。对 `{ backendNodeId }` 目标，Blink 会把返回的每个 `handler` / `originalHandler` 自动放入输入节点所在的 `objectGroup`，因此始终通过单次后台 `Runtime.releaseObjectGroup` 完成 O(1) 批量释放并保留迟到回包组清理（`releaseHandles` 在 `{ backendNodeId }` 路径上会被忽略，即使以 `depth: -1, pierce: true` 扫描数千监听器也是零条逐个 `Runtime.releaseObject`）。对直接传入的 `{ objectId }` 目标，`releaseHandles` 默认为 `'each'`（逐个释放返回句柄，含迟到响应）；若传入的 `objectId` 已归属调用方管理的临时 `ObjectGroupScope`，可传 `releaseHandles: 'none'` 由外层组统一 O(1) 释放。由于后台清理会吞掉释放协议错误，`connection.drain()` 仅等待这些请求在线上结算，不证明远端资源一定释放成功；如需显式观测释放结果，请自行通过 `ObjectGroupScope` 解析 `objectId` 后调用 `getNodeEventListeners(session, { objectId }, { releaseHandles: 'none' })` 再 `await group.release()`。

Chromium 会按传入 `objectId` 所属的执行世界来限定 `DOMDebugger.getEventListeners` 的返回范围：

- 查询**页面主世界监听器**时，请传 `{ backendNodeId }` 并**省略** `world` 与 `executionContextId`（默认行为）。辅助函数会在临时 `ObjectGroupScope` 中调用无 `executionContextId` 的 `DOM.resolveNode({ backendNodeId, objectGroup })`，取得主世界只读句柄（同样零 `*.enable`、不在主世界执行任何脚本）。
- 仅在需要查询某个隔离世界自身注册的监听器时才传入 `world`（`IsolatedWorld`）、`executionContextId` 或隔离世界 `objectId`——隔离世界句柄只会返回该隔离世界自身的监听器，不包含页面主世界的监听器。
- 节点不存在时抛出 `StaleElementError`。

## 窗口状态与落定确认

`setWindowState(cdp, targetId, bounds, { waitForState?, pollIntervalMs?, timeout?, signal? })`（及 `tab.windowBounds(bounds?, options?)`）通过浏览器根 CDP session 更新目标窗口的尺寸与状态。默认（`waitForState: false`）只做一次 `Browser.getWindowBounds` 读回；设置 `waitForState: true` 且指定 `bounds.windowState` 时，会按 `pollIntervalMs`（默认 `50` 毫秒）在预算内（默认 `5000` 毫秒）轮询 `Browser.getWindowBounds`，直到操作系统窗口管理器报告目标 `windowState` 已落定。

## 生命周期

`TargetSession` 继承 `Session`，新增 `targetId`、`endReason`、`ended: Promise<EndReason>` 和 `detach({ signal?, timeout? })`，并沿用有类型的 `send`、`sendWith`、`on`、`onAny`、`waitFor`、`id`、`closed` 和 `closeReason`。

最先到达的终止事件生效，`ended` 只 resolve 一次，原因为以下之一：

| 原因               | 触发条件                                                        |
| ------------------ | --------------------------------------------------------------- |
| `detach-requested` | 调用了本 session 的 `detach()`                                  |
| `detached`         | Chrome 发出 `Target.detachedFromTarget`                         |
| `target-destroyed` | Chrome 先发出 `Target.targetDestroyed`                          |
| `target-crashed`   | Chrome 发出 `Inspector.targetCrashed` 或 `Target.targetCrashed` |
| `disconnected`     | CDP 连接结束，包括 release/disconnect                           |

`SessionEndedError` 与 `DisconnectedError` 是 `NodriverError` 下互斥的两个同级子类：

- 单个 target 或 session 结束时（`detach-requested`、`detached`、`target-destroyed`、`target-crashed`），待响应请求、`waitFor`、后续命令与订阅以及 `PresentationLease.start()` 都直接以 `SessionEndedError` 拒绝（带有 `reason`、`targetId` 和可选 `sessionId`）。其他附加实例仍可使用，除非它们属于同一个已销毁/崩溃的 target。
- 整个浏览器 CDP 连接断开时（`disconnected`，包括 WebSocket、Pipe 的 `EPIPE` 及自定义传输层关闭错误），所有 session 上的待响应和后续操作都统一以 `DisconnectedError` 拒绝（保留原始传输错误为 `cause`，不会抛 `SessionEndedError`），同时 `TargetSession.ended` 仍以 `'disconnected'` resolve。
- 托管输入动作（`InputScope.run()`、`Mouse`、`Keyboard`）外层始终抛出 `InputActionError` 以保留 `error.report` 和 `error.cleanup`，其 `error.cause` 直接为未再包装的 `SessionEndedError` 或 `DisconnectedError`。

session 结束时事件订阅随之移除。关闭 target 时，Chrome 可能先发出 `detached` 再发出 `target-destroyed`，取决于事件顺序。

崩溃会结束**库**层面的生命周期，尽管 Chrome 允许原 CDP 附加实例在渲染进程崩溃后继续 reload 和 evaluate：原始 session 会被关闭，其附加实例也会被清理。要恢复，先等待根 session 的 `Target.targetCrashed` 通知（session 级的崩溃通知可能更早到达），再重新附加并发送 `Page.reload`。如果 target 再次崩溃，在收到下一次根 session 崩溃通知后重新执行恢复。高层 Tab 的崩溃/reload 行为与此无关。

`detach()` 同步结束本地生命周期，再等待 `Target.detachFromTarget`；重复调用共用同一个 Promise。调用前取消信号已中止时 session 保持打开；发送后再中止不会重新打开 session，而是启动独立清理。如果 session 已经结束，或 Chrome 已不再持有该附加实例，`detach()` 直接成功，不再发送命令。

如果根级 `Target.attachedToTarget` 监听器为 `attachSession()` 正在创建的附加实例调用 `connection.session(id)`，得到的是普通 `Session`。附加完成后，事件改发给返回的 `TargetSession`，普通 `Session` 随之结束：`closed` 为 true，`closeReason` 说明原因，其命令会被拒绝。

## 取消与迟到响应

附加中止或超时会立即拒绝，不影响其他附加实例。如果之后仍收到成功响应，连接会以独立的 5 秒期限为该 session ID 发送 `Target.detachFromTarget`。

如果取消后 5 秒内没有收到附加响应，或者清理用的分离命令（包括 `detach()` 失败后的那次）在其独立的 5 秒内无法确认，库会断开 CDP 连接。协议响应表明 session 已不存在时视为成功。这种异常关闭会结束该连接上的**所有** session，确保没有无法追踪的附加实例残留，并通过 `onError` 报告清理失败。请按 `connection_lost` 处理；普通取消只影响被取消的调用方。断开连接不会终止 WebSocket 浏览器；Pipe Chrome 会在传输关闭时退出。

## 发送前合规拦截（`beforeSend`）

`ConnectionOptions.beforeSend(method, params, sessionId)`（`new Connection()`、`Browser.launch()` 和 `Browser.connect()` 均支持）在命令入队、序列化和写入传输层之前同步执行。若抛出异常，该命令在发上 wire 之前即被拒绝，不产生 pending/unanswered 计数，也不会触发 `observe.onSend` / `onSettle` / `onPerformance`。适合在应用路径与库内部路径上统一强制执行 CDP 合规边界；未配置时零运行时开销。

如需开箱即用的只读防检测护栏，可直接传入 `createCommandGuard(options?)`（默认拦截 `READ_ONLY_BLOCKED_COMMANDS`：`Runtime.enable`、`Debugger.enable`、`Page.addScriptToEvaluateOnNewDocument` 并抛出 `CommandBlockedError`，支持 `blocked`、`extraBlocked`、`allow`、`'Domain.*'` / `'*.method'` / `'*'` 通配符及 `onBlocked` 回调），并可用 `composeBeforeSend(...guards)` 串联多个钩子。

## 发送、调用结算与响应观察（不记录载荷）

```ts
const browser = await Browser.connect({
  endpoint,
  attach: 'none',
  observe: {
    onSend({ seq, method, sessionId, at }) {
      // 在这里把应用当前的阶段与该命令关联。
    },
    onSettle({ seq, durationMs, error }) {
      // 调用方已完成或失败；已取消的命令可能仍在 Chrome 中执行。
    },
    onResponse({ seq, method, sessionId, at, durationMs, late, error }) {
      // 收到匹配的响应，可能发生在取消、超时或 session 结束之后。
    },
  },
});
```

`onSend` 在调用传输层的发送方法之前同步执行。`seq` 是连接内单调递增的 CDP 请求 ID（允许有空隙），三个回调使用同一个值。`at` 是 `performance.now()` 的毫秒值。它记录发送尝试；Chrome 的回复通过 `onResponse` 观察。观察回调中发起的发送会排队，以保持传输层的调用顺序。观察回调的异常会被隔离。回调应保持简短；在回调中中止也无法撤回已观察到的发送尝试。

`onSettle` 在调用方的 Promise 结算时对每个已发送的请求执行一次，按完成顺序触发，提供从发送尝试起算的耗时，失败时提供协议错误码或错误名。迟到的响应不会让调用方再次结算。

`onResponse` 在处理匹配的响应时同步执行。`sessionId` 是请求的 session ID，浏览器级返回的、关于已分离 session 的错误也是如此。`at` 是收到响应时的 `performance.now()`，`durationMs` 是从发送到响应的耗时。`late` 表示响应到达前，请求已因取消、超时、session 结束或发送失败而退出等待，与 `onSettle` 微任务是否已运行无关。`error` 存在时是字符串形式的 CDP 错误码。重复或未知的响应会被忽略；session 不匹配时会断开连接，而不是确认该命令。所有观察回调都拿不到参数、结果或协议错误文本。

对于普通响应，`onResponse` 先于异步的 `onSettle` 执行。内部响应处理以及取消附加的清理调度都在 `onResponse` 之前完成。如果传输层在发送期间同步返回响应，该清理发送可能仍在排队：此时 `pendingCount` 已包含它，`unansweredCount` 尚未包含。`trace` 回调在命令完成时运行，其格式和 stderr 输出与观察回调无关。

### 未响应计数与有期限的等待

`connection.pendingCount` 统计尚未结算的调用方请求，包括排队中的发送。`connection.unansweredCount` 统计活跃（未分离）的、已尝试发送但尚未收到匹配响应的请求。例如已发送的命令超时后，两者可以分别为 `0` 和 `1`；迟到的响应使 `unansweredCount` 归零，但不会让调用方再次结算。取消附加的迟到回复所触发的清理分离命令也会计入。

取消和超时**不会**移除未响应的命令。当某个 target session 在有在途命令时分离、崩溃或销毁，这些命令会从 `unansweredCount` 移入有界 FIFO 保留表（`connection.detachedUnansweredCount`），避免已消失的 session 永久挂死 `drain()` 或泄漏回调闭包，同时仍可为迟到的浏览器级错误关联 `onResponse`。传输层写失败会统一通过 `DisconnectedError` 关闭连接，清空本地未响应记录并立即结算所有 session 与 `drain()` 等待者（因此仍应始终检查 `closed` 或断开事件）。预先中止的请求、序列化失败、`beforeSend` 拦截/中止，以及在发送尝试前就从队列中取消的请求不计入。每条记录只保存 ID、方法、session 和时间戳元数据，直到收到响应、session 分离或连接关闭，与应用淘汰了多少历史记录无关。存活 session 上对端一直不回复时，这些元数据仍会增长；应停止发起新工作，设置自己的清理期限，无法确认响应时断开连接。

连接关闭会清空计数，但不会合成响应，因此务必检查 `closed` 或断开事件：断开后的零来自本地记录清空。连接开放时，新命令会继续改变计数；浏览器侧的工作也可能在 CDP 回复后继续运行。应用应先串行管理操作与清理的归属，再交出这份归属。

### 原生 drain

`await browser.drain({ timeout: 11000, signal, detached? })` 委托给 `connection.drain()`。它不轮询，等待待响应和排队中的请求、活跃且仍可答复的发送尝试、被放弃的附加操作，以及库的附加实例清理（包括重试失败分离命令的后续步骤）。默认（`detached: 'ignore'`）下已分离 session 的不可答复请求不会拖住 `drain()`；传入 `{ detached: 'throw' }` 可在可答复债归零后立即以 `SessionEndedError` 拒绝。多标签并发场景若只需排空单个 session 而不受同连接其他标签页拖累，可调用 `await session.drain(options)` 或 `await connection.drainSession(sessionId, options)`。同步观察回调及其排队的发送在空闲检查之前运行。

| 结果                         | 行为                                                  |
| ---------------------------- | ----------------------------------------------------- |
| 连接仍开放，所有跟踪工作排空 | resolve 为 `void`                                     |
| 调用前已断开或等待期间断开   | 以 `DisconnectedError` 拒绝，`cause` 为连接的失败原因 |
| 超过期限                     | 以 `TimeoutError` 拒绝                                |
| 取消信号中止                 | 以取消信号的中止原因拒绝                              |

默认期限为连接的超时时间。每个等待者有自己的期限和取消信号；等待者超时或取消不会取消命令、重发输入或断开连接，而库的附加实例清理保留其独立期限，失败时仍可能断开连接。先停止命令的生产者：drain 不是阻止后续发送的锁，也不等待应用的 Promise、事件等待或浏览器侧的所有副作用。协议错误响应同样会偿还未响应计数，但不会把命令的失败变成成功。崩溃的 target 可能留下永远得不到回复的命令，因此 drain 仍须设置期限。

```ts
// 先停止或取消操作，等待其线上回复，再 detach 该 session。
await browser.drain({ timeout: 11000 });
await session.detach({ timeout: 5000 });
await browser.drain({ timeout: 11000 });
```

### 可选分阶段性能观察

设置 `observe.onPerformance(entry)` 可收到不含载荷的测量值。启用后不会额外解析 JSON，也不保存消息正文。`bytes` 是 JSON 消息的 UTF-8 字节数，不含 WebSocket 帧头或 pipe 分隔符。所有时间戳均基于 `performance.now()`。

| direction | 字段与测量范围                                                                                                                                                           |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `send`    | `seq`、`method`、`sessionId`、`at`、`bytes`；`queueMs` 为请求进入队列到开始序列化；`serializationMs` 为 JSON 序列化耗时                                                  |
| `receive` | `kind`（`response`、`event`、`invalid`）、`at`、`bytes`、`parseMs`、`dispatchMs`；匹配的响应还含 `seq`、`method`、`sessionId`，若发送时已开启测量，还含 `responseWaitMs` |

`responseWaitMs` 从传输层调用（`onSend` 之后）到进入接收回调为止，包含传输、网络和 Chrome 的时间，无法单独分离出 Chrome 的执行时间。`dispatchMs` 覆盖同步协议处理和事件/响应回调，不含性能回调本身、`onSettle` 等 Promise 后续步骤以及异步监听器的工作。`queueMs` 中的队列是连接的可重入发送队列，不是应用或输入队列。测量和观察回调本身有开销；这些阶段不能当作端到端输入延迟的分解。

迟到的响应保留原来的 `seq`；未知和重复的响应没有关联字段。回调异常会被隔离。同步传输层可能先发出 receive 指标再发出 send 指标，因此应按 `seq` 关联，而不是按回调顺序。序列化前就被拒绝的发送不产生指标。任何条目都不包含载荷或协议错误文本。

## 测试

`nodriver-ts/testing` 中的 `ScriptedChrome` 驱动同样的真实对象：`(await ScriptedChrome.start()).connect({ attach: 'none' })`。它模拟独立的附加实例，以及 `detachSession(id)`、`crashTarget(id)` 和 `destroyTarget(id)`。`attachReplyDelayMs` 在附加实例及其事件已存在之后再延迟附加回复，用于测试取消后的迟到回复。包括分离在内的每条命令都记录在 `commands` 中。
