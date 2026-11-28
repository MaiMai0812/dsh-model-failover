/**
 * 模型接力（dsh-model-failover）· 浏览器半身。
 *
 * 这是一个**手写的 ModuleLoader bundle**，不是 ESM：dsh 的客户端加载器要求
 * `window.__ModuleLoader__.load({ id, factory })` 这种自注册形式，`factory`
 * 拿到的是一个 CommonJS 风格的 `require`（目前只有 `react` 可用）。所以这里
 * 没有 import/export，最后手工把 `apply` / `inject` / `name` 挂到 exports 上。
 *
 * 两件事：
 *  1. 往 `settings.section` 插槽注册一个设置页（id `model-failover`），
 *     让用户挑选模型、拖动式地调整优先级、看当天的隔离名单；
 *  2. 页面上所有读写都走宿主半身挂的同源路由 `${API_PREFIX}/*`。这条路不依赖
 *     任何 Remote 绑定，也不受 dsh 版本差异影响（老版本没有客户端 settings
 *     服务，见 dsh-client-ui-settings 的说明）。
 *
 * 平台没有提供任何拖拽/排序控件（整个 client-ui-primitives 里没有任何
 * Reorder/Sortable/DragHandle），所以排序直接用浏览器原生的 HTML5 拖放
 * （draggable + dragstart/dragover/drop），不引第三方库 —— 这个 bundle 里
 * 能 require 的只有 react。
 */

window.__ModuleLoader__.load({
  id: 'dsh-model-failover',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports

    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    /** 与 lib/constants.js 保持一致的镜像常量（这个文件不能 import 那里）。 */
    const NS = 'settings.modelFailover'
    const API_PREFIX = '/api/dsh-model-failover'
    const ROUTE = 'model-failover'
    const CLIENT_NAME = 'model-failover'
    /** 模板名长度的上限，与 lib/constants.js 保持一致。模板数量不设上限。 */
    const MAX_TEMPLATE_NAME = 24
    /** 同一个模型额外重试次数的上限，同样与 lib/constants.js 保持一致。 */
    const MAX_SAME_MODEL_RETRIES = 5
    /** 与 lib/constants.js 的 MAX_IDLE_TIMEOUT_SEC 一致。 */
    const MAX_IDLE_TIMEOUT_SEC = 3600
    /** 与 lib/constants.js 的 MAX_COOLDOWN_SEC 一致：再久就不该叫「冷却」了。 */
    const MAX_COOLDOWN_SEC = 3600
    /** 与 lib/constants.js 的 MAX_LIMIT_COOLDOWN_SEC 一致：收工冷却只该是「等一下」。 */
    const MAX_LIMIT_COOLDOWN_SEC = 300

    /**
     * 试连接同时发几条。
     *
     * 一条模板动辄十几个模型，串着发要等好几分钟；但一口气全发出去又容易撞上
     * 供应商的并发限流，那反而是假故障。4 是「够快、又不至于自己把自己限流」。
     */
    const PROBE_CONCURRENCY = 4

    /** cordis 服务名（不是包名）。`slots` 用来插设置页，`locale` 用来翻译。 */
    const inject = ['slots', 'locale']

    // ── 样式 ────────────────────────────────────────────────────────────────
    // 刻意不用任何主题变量名：那套 --dsw-* 变量在不同版本里改过名，写死会在
    // 某个版本上变成一片透明。用 currentColor 混色，深浅主题都能自适应。
    const CSS = `
.mf-root { display: flex; flex-direction: column; gap: 14px; font-size: 13px; line-height: 1.6; color: inherit; }
.mf-card { border: 1px solid color-mix(in srgb, currentColor 14%, transparent); border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }
.mf-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.mf-title { font-weight: 600; font-size: 13px; }
.mf-note { opacity: .7; font-size: 12px; }
.mf-err { border: 1px solid color-mix(in srgb, #e5484d 45%, transparent); background: color-mix(in srgb, #e5484d 10%, transparent); border-radius: 8px; padding: 8px 10px; font-size: 12px; }
.mf-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px 14px; }
.mf-kv { display: flex; flex-direction: column; gap: 2px; }
.mf-kv > b { font-weight: 600; }
.mf-row { display: flex; align-items: center; gap: 10px; padding: 7px 8px; border-radius: 8px; }
/* 队列行外面再包一层竖排容器：右键弹出来的「上下文窗口」小窗要长在行下面。 */
.mf-qrow { display: flex; flex-direction: column; }
.mf-row:hover { background: color-mix(in srgb, currentColor 6%, transparent); }
/* 排序靠拖：这一行整体都是把手，不再额外画一个「可以拖」的字符。 */
.mf-row[draggable='true'] { cursor: grab; }
/* 正被拖走的那一行淡下去，落点那一行顶上画一条线。 */
.mf-row.mf-drag-src { opacity: .4; }
.mf-row.mf-drop { box-shadow: inset 0 2px 0 currentColor; }
/* 右键弹窗：两行只读信息 + 一行编辑器 + 一句提示。 */
.mf-window { display: flex; flex-direction: column; gap: 6px; margin: 0 8px 6px; padding: 8px 10px; border-radius: 8px; background: color-mix(in srgb, currentColor 5%, transparent); font-size: 12px; }
.mf-window-row { display: flex; gap: 8px; align-items: baseline; }
.mf-window-label { flex: none; opacity: .55; }
.mf-window-value { min-width: 0; font-variant-numeric: tabular-nums; }
.mf-window-edit { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.mf-idx { width: 20px; text-align: right; opacity: .5; font-variant-numeric: tabular-nums; }
.mf-main { flex: 1; min-width: 0; }
.mf-name { display: flex; align-items: center; font-weight: 500; }
/* 名字本身会被截断，但试连接的胶囊必须一直在 —— 它才是这一行要看的结论。 */
.mf-name-text { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mf-sub { opacity: .55; font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mf-badge { flex: none; font-size: 11px; padding: 1px 7px; border-radius: 999px; border: 1px solid color-mix(in srgb, currentColor 25%, transparent); opacity: .8; }
.mf-badge.mf-bad { border-color: color-mix(in srgb, #e5484d 55%, transparent); color: #e5484d; opacity: 1; }
.mf-badge.mf-ok { border-color: color-mix(in srgb, #30a46c 55%, transparent); color: #30a46c; opacity: 1; }
.mf-badge.mf-run { border-color: color-mix(in srgb, #4c9aff 55%, transparent); color: #4c9aff; opacity: 1; }
/* 「这一轮已经轮到它、但还没有请求在飞」：同一个颜色，淡一档、虚线边。
   用同一族色是有意的 —— 与「运行中」是同一件事的两个时刻，不是两种状态。 */
.mf-badge.mf-swap { border-color: color-mix(in srgb, #4c9aff 34%, transparent); border-style: dashed; color: color-mix(in srgb, #4c9aff 75%, transparent); }
.mf-actions { display: flex; gap: 4px; flex: none; }
/* 正在编辑的那个模板：左边一条竖线，比整行换底色更不刺眼。 */
.mf-row-on { background: color-mix(in srgb, currentColor 6%, transparent); box-shadow: inset 2px 0 0 currentColor; }
/* 红 / 绿两个数字是**今天**的失败与成功次数，用等宽数字免得跳动。 */
.mf-tally { display: flex; gap: 6px; flex: none; font-variant-numeric: tabular-nums; font-size: 12px; }
.mf-fail { color: #e5484d; min-width: 1.2em; text-align: right; opacity: .85; }
.mf-good { color: #30a46c; min-width: 1.2em; text-align: right; opacity: .85; }
.mf-text { font: inherit; color: inherit; background: transparent; border: 1px solid transparent; border-radius: 6px; padding: 1px 4px; min-width: 0; max-width: 260px; width: 100%; }
/* 试连接的结果，紧跟在模型名字后面。它是**这一次体检**的结论，不是隔离状态：
   关掉设置页就没了，所以画成一个小胶囊，别让它看起来像常驻标记。 */
.mf-probe { flex: none; margin-left: 7px; padding: 0 6px; border-radius: 999px; border: 1px solid currentColor; font-size: 10.5px; font-weight: 400; vertical-align: 1px; }
.mf-probe-busy { opacity: .4; }
.mf-probe-ok { color: #30a46c; }
.mf-probe-bad { color: #e5484d; }
.mf-text:hover:not(:disabled) { border-color: color-mix(in srgb, currentColor 18%, transparent); }
.mf-text:focus { outline: none; border-color: color-mix(in srgb, currentColor 40%, transparent); background: color-mix(in srgb, currentColor 5%, transparent); }
.mf-btn { font: inherit; color: inherit; background: transparent; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 7px; padding: 3px 9px; cursor: pointer; }
/* 导入按钮是个 label（原生 file input 没法做成按钮），照 .mf-btn 的样子画。 */
.mf-btn-file { position: relative; display: inline-block; text-align: center; }
.mf-btn[data-off='1'], .mf-btn:disabled { opacity: .45; cursor: default; }
.mf-btn:hover:not(:disabled) { background: color-mix(in srgb, currentColor 10%, transparent); }
.mf-btn:disabled { opacity: .35; cursor: default; }
.mf-btn.mf-icon { padding: 3px 7px; line-height: 1; }
.mf-add { display: flex; gap: 8px; align-items: center; }
.mf-effort, .mf-input, .mf-num { font: inherit; color: inherit; background: color-mix(in srgb, currentColor 5%, transparent); border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 7px; padding: 4px 8px; min-width: 0; }
.mf-effort { flex: none; max-width: 150px; }
.mf-effort-none { flex: none; opacity: .45; font-size: 11.5px; }
/* 「用着几个/上限」小胶囊：占满了变红（那是它被跳过的原因）。 */
.mf-cap { flex: none; border: 1px solid color-mix(in srgb, currentColor 28%, transparent); border-radius: 5px; padding: 0 4px; font-size: 11px; font-variant-numeric: tabular-nums; opacity: .8; }
.mf-cap-full { border-color: #e5484d; color: #e5484d; opacity: 1; }
.mf-input { flex: 1; }
.mf-num { width: 72px; }
/* 并发上限输入框：最多就两位数，所以窄到刚好放得下两位。
   必须写在 .mf-input 后面 —— 两条都是单类名、同分，后到的赢；写在前面的话
   「.mf-input { flex: 1 }」会把它重新撑满整行（这正是它原来那么宽的原因）。 */
.mf-limit { flex: none; width: 44px; padding: 4px 2px; text-align: center; font-variant-numeric: tabular-nums; appearance: textfield; -moz-appearance: textfield; }
.mf-limit::placeholder { opacity: .5; }
/* 数字框那两个上下箭头要吃掉十几个像素，这里只有两位数的位置，去掉它们；
   键盘的上下方向键照样能加减。 */
.mf-limit::-webkit-outer-spin-button, .mf-limit::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
.mf-opt { display: flex; align-items: center; gap: 10px; }
.mf-opt > .mf-opt-main { flex: 1; min-width: 0; }
.mf-switch { flex: none; width: 38px; height: 22px; border-radius: 999px; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); background: color-mix(in srgb, currentColor 8%, transparent); position: relative; cursor: pointer; padding: 0; }
.mf-switch[data-on="1"] { background: color-mix(in srgb, #30a46c 65%, transparent); border-color: transparent; }
.mf-knob { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; transition: transform .12s ease; }
.mf-switch[data-on="1"] .mf-knob { transform: translateX(16px); }
.mf-events { max-height: 240px; overflow: auto; display: flex; flex-direction: column; gap: 4px; font-size: 12px; }
.mf-event { display: flex; gap: 8px; align-items: baseline; }
.mf-event-time { flex: none; opacity: .5; font-variant-numeric: tabular-nums; }
.mf-empty { opacity: .55; font-size: 12px; padding: 4px 0; }
.mf-tail { font-size: 11.5px; line-height: 1.5; opacity: .55; padding: 2px 0 0; user-select: none; }
/* 会话页那一栏（conversation.view 的一条）。它占满整个视图区域，所以自己带内边距
   和滚动，而不是套用设置页那种「一列卡片」的紧凑布局。 */
.mf-qv { display: flex; flex-direction: column; gap: 12px; padding: 16px 20px; font-size: 13px; line-height: 1.6; color: inherit; overflow: auto; height: 100%; box-sizing: border-box; }
.mf-qv-head { display: flex; align-items: center; gap: 10px; }
.mf-qv-head > .mf-title { flex: 1; font-size: 14px; }
.mf-qv-session { border: 1px solid color-mix(in srgb, currentColor 14%, transparent); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; }
.mf-qv-session.mf-mine { border-color: color-mix(in srgb, #30a46c 45%, transparent); }
/* 会话号现在是完整的 session-<uuid>，窄栏里放不下就换行，不截。 */
.mf-qv-top { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.mf-qv-title { flex: 1; min-width: 0; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mf-qv-id { flex: none; opacity: .45; font-size: 11px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; user-select: all; }
.mf-qv-clear { flex: none; font-size: 11.5px; padding: 1px 8px; }
/* 「跳过」比「解除隔离」按得勤，给它一点存在感；但不用实心主色 —— 它会改变
   接力路线，太显眼容易被误点。悬停才染红，跟「出问题」的语义对上。 */
.mf-qv-skip { flex: none; font-size: 11.5px; padding: 1px 8px; }
.mf-qv-skip:hover:not(:disabled) { color: #e5484d; border-color: color-mix(in srgb, #e5484d 45%, transparent); }
.mf-qv-line { display: flex; align-items: baseline; gap: 8px; }
/* 「并发占用」一整块：它不属于任何一个会话，所以单独一块，跟下面那些会话卡拉开。 */
.mf-qv-caps { display: flex; align-items: baseline; gap: 8px; padding: 8px 12px; border-radius: 10px; border: 1px dashed color-mix(in srgb, currentColor 18%, transparent); }
.mf-qv-label { flex: none; width: 4.5em; opacity: .55; font-size: 11.5px; }
.mf-qv-value { flex: 1; min-width: 0; word-break: break-word; }
.mf-qv-list { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; gap: 4px 8px; }
.mf-qv-item { display: inline-flex; align-items: baseline; gap: 6px; padding: 1px 8px; border-radius: 999px; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); font-size: 11.5px; }
.mf-qv-item.mf-bad { border-color: color-mix(in srgb, #e5484d 55%, transparent); color: #e5484d; }
.mf-qv-item.mf-ok { border-color: color-mix(in srgb, #30a46c 55%, transparent); color: #30a46c; }
/* 「已验证」里正在被限流的那一颗：黄色。
   它今天没坏（还挂在已验证名单上），只是上游让它等几十秒 —— 红的是「今天不行」，
   绿的是「好好的」，中间这一档得有自己的颜色，否则用户只看到队列莫名其妙绕开
   一个「看着没问题」的模型。等冷却结束它自己就回到绿色。 */
.mf-qv-item.mf-warn { border-color: color-mix(in srgb, #d9a441 60%, transparent); color: #d9a441; }
/* 设了上限、此刻却没人在用的候选：它确实生效着，只是眼下空着。淡一档，别跟
   正在被占着的那几颗抢注意力，但也绝不能藏起来 —— 藏了就等于「我的设置没生效」。 */
.mf-qv-item.mf-idle { opacity: .5; border-style: dashed; }
/* 限流中的那颗胶囊后面紧跟的倒计时。它每秒都会变，用等宽数字 —— 不然
   1 分 9 秒变 1 分 8 秒时宽度一变，整颗胶囊会左右抖一下。 */
.mf-qv-cool { flex: none; font-variant-numeric: tabular-nums; }
.mf-qv-item > .mf-qv-code { opacity: .65; }
/* 右键就能整块复制，鼠标形状得先说明这件事。 */
.mf-qv-item.mf-copyable { cursor: context-menu; }
/* 胶囊左边那颗叉叉：把这一条记录从名单上单独划掉。
   它比胶囊本身更淡（不是主操作），但比纯图标好按 —— 这里的每一颗都贴着别的
   可点区域，太小的热区只会让人点到旁边的胶囊上。 */
.mf-qv-x { flex: none; font: inherit; font-size: 11px; line-height: 1; color: inherit; opacity: .45; background: transparent; border: 0; border-radius: 4px; padding: 1px 3px; margin: 0 -3px 0 -2px; cursor: pointer; }
.mf-qv-x:hover:not(:disabled) { opacity: 1; background: color-mix(in srgb, currentColor 16%, transparent); }
.mf-qv-x:disabled { opacity: .2; cursor: default; }
.mf-copied { margin-left: 4px; color: #30a46c; }
/* 输出速度：蓝框蓝字，紧跟在模型名后面。跟红/绿胶囊并排，一眼分清「今天行不行」
   和「用起来多快」是两个问题。 */
.mf-speed { flex: none; border: 1px solid #4c9aff; color: #4c9aff; border-radius: 5px; padding: 0 4px; font-size: 11px; font-variant-numeric: tabular-nums; }
/* 「这个模型被用了多久」。正在跑的那一个会一秒一跳，加个底色好认。 */
.mf-time { flex: none; color: #4c9aff; border-radius: 5px; padding: 0 4px; font-size: 11px; font-variant-numeric: tabular-nums; }
.mf-time-live { border: 1px solid color-mix(in srgb, #4c9aff 45%, transparent); }
/* 删除模板的二次确认：紧贴在那颗 ✕ 下面，而不是弹一个覆盖全屏的对话框 ——
   误点的场景里，视线还在这一行，确认就该长在这一行。 */
.mf-confirm { display: flex; flex-direction: column; gap: 6px; margin: 2px 8px 6px 38px; padding: 8px 10px; border-radius: 8px; border: 1px solid color-mix(in srgb, #e5484d 45%, transparent); background: color-mix(in srgb, #e5484d 8%, transparent); font-size: 12px; }
.mf-confirm-row { display: flex; gap: 8px; align-items: center; }
.mf-danger { border-color: color-mix(in srgb, #e5484d 55%, transparent); color: #e5484d; }
/* 导入用的文件选择框藏起来，由外面那个 label 当按钮用 —— 原生 file input 改不了样式。
   用「视觉隐藏」而不是 display:none：后者在部分浏览器里会让 label 的点击不再转发给
   file input，对话框根本弹不出来（测试里是直接调 onChange，查不出这种问题）。 */
.mf-file { position: absolute; width: 1px; height: 1px; opacity: 0; overflow: hidden; clip: rect(0 0 0 0); }
/* 从「已接入的模型」里挑人：上面一个搜索框，下面一份筛过的清单。
   原来是个原生 <select>，模型一多就只能在滚动条里一行行找；现在敲几个字就
   只剩几行。清单限高并且自己滚 —— 它再长也不该把整页往下推。 */
.mf-picker { display: flex; flex-direction: column; gap: 6px; }
.mf-picker-search { display: flex; align-items: center; gap: 6px; }
/* 搜索框自己就带 flex: 1（见上面的 .mf-input）；右边那两样是 flex: none，
   所以只有框会被拉长。 */
.mf-picker-count { flex: none; opacity: .5; font-size: 11.5px; font-variant-numeric: tabular-nums; }
.mf-picker-list { max-height: 260px; overflow: auto; display: flex; flex-direction: column; gap: 8px; padding: 2px 0; }
.mf-picker-group { display: flex; flex-direction: column; gap: 1px; }
/* provider 那一行是分组标题，不是可点的东西 —— 所以它比清单行更淡、更小。 */
.mf-picker-provider { font-size: 11px; opacity: .5; padding: 0 4px 2px; }
/* 一行候选：整行就是按钮，点哪都算点它。悬停才浮出底色，平时不抢注意力。 */
.mf-picker-item { display: flex; align-items: baseline; gap: 8px; width: 100%; font: inherit; color: inherit; text-align: left; background: transparent; border: 1px solid transparent; border-radius: 6px; padding: 3px 6px; cursor: pointer; }
.mf-picker-item:hover:not(:disabled) { background: color-mix(in srgb, currentColor 7%, transparent); }
.mf-picker-item:disabled { opacity: .45; cursor: default; }
.mf-picker-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 模型 id：名字是给人看的，id 是抄来用的，两个都得能看见（也都能被搜到）。 */
.mf-picker-id { flex: none; opacity: .45; font-size: 11px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
/* 被隐藏的路由：它们不在清单里，所以只能单独列出来让人撤销。 */
.mf-hidden { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; }
.mf-hidden-item { display: inline-flex; align-items: center; gap: 6px; padding: 1px 4px 1px 8px; border-radius: 999px; border: 1px dashed color-mix(in srgb, #e5484d 45%, transparent); font-size: 11.5px; }
.mf-hidden-item > span { opacity: .8; }
/* 隔离名单的一行：主行 +（展开时）下面的报错详情。单开一层是为了不动 .mf-row 的
   单行布局 —— 里面塞不下会换行的正文。 */
.mf-qrow { display: flex; flex-direction: column; }
.mf-detail { display: flex; flex-direction: column; gap: 3px; margin: 0 8px 6px; padding: 8px 10px; border-radius: 8px; background: color-mix(in srgb, currentColor 5%, transparent); font-size: 11.5px; }
.mf-detail-row { display: flex; gap: 8px; align-items: baseline; }
.mf-detail-label { flex: none; opacity: .55; }
.mf-detail-text { min-width: 0; white-space: pre-wrap; word-break: break-word; }
`

    // ── 文案 ────────────────────────────────────────────────────────────────
    const DICT = {
      zh: {
        nav: '模型接力',
        intro:
          '把已经接入 dsh 的模型排成一条优先级队列。选择「模型接力 / 自动接力」当模型时，任务从队列第一位开始跑；某个模型额度耗尽或产不出内容，会先用它重发一次「继续」，再不行就切到下一个，直到任务跑完。当天出过问题的模型会被隔离，第二天设定时间后自动复活。',
        status: '今日状态',
        today: '当前逻辑日',
        nextReset: '距重置',
        resetAt: '每天 {hour}:00 重置',
        pickNow: '当前起点',
        quarantineCount: '今日隔离',
        none: '无',
        templates: '队列模板',
        templatesHint:
          '每个模板在模型选择器里就是一个模型：会话挑中哪个模板，它就用哪条队列。下面正在编辑的是这一次要改的那个。',
        queueOf: '「{name}」的队列',
        templateName: '模板名',
        templateNewName: '新模板',
        templateCandidates: '队列里 {count} 个模型',
        templateEdit: '编辑',
        templateEditing: '正在编辑',
        templateDelete: '删除这个模板',
        templateAdd: '新建模板',
        templateAddHint: '新建出来是空队列，从下面把模型加进去。',
        templateProbe: '测试连接',
        templateProbeHint:
          '把这条队列里的模型挨个试一次，结果显示在下面每个模型名字后面。只发一句「hi」，花不了几个 token；结果关掉设置页就没了。',
        probeBusy: '测试中…',
        probeOk: '通',
        probeBad: '不通',
        probeRunning: '正在等这个模型的回应',
        probeOkHint: '{ms} 毫秒收到回应',
        probeBadHint: '试连接失败',
        probeAged: '{time} 测的',
        // 限流冷却（和隔离不是一回事：那个是「今天不行」，这个只是「等一下」）。
        coolingSec: '限流，还要 {n} 秒',
        coolingMin: '限流，还要 {n} 分',
        coolingMinSec: '限流，还要 {n} 分 {s} 秒',
        coolingHint: '上游在限流。它只是暂时忙，等一会儿就会自动回到队列里，不算今天的隔离。',
        coolingHeld: '限流已结束，等这一趟跑完',
        coolingHeldHint: '上游的等待时间已经到了，但现在这一趟是别的模型在替它干活。要等这一趟跑完或者报错，它才能回到队首。',
        limitCooling: '收工歇 {n} 秒',
        limitCoolingHint: '它设了并发上限，占着名额的会话刚交还、正在歇，所以这一趟先跳过它。歇完自动回到队列；时长在设置页「并发模型收工后再歇」里改。',
        failCountHint: '今天这个模型一共失败了几次（所有会话合计）',
        goodCountHint: '今天这个模型成功了几次（所有会话合计）',
        queueHint:
          '靠前的优先使用。按住某一行拖到新位置就能改顺序，✕ 移出队列；右栏给每个模型挑它这一轮用的思考强度，档位就是平时直接选它时能选的那几档。右键点某一行可以看/改它的上下文窗口。',
        effortDefault: '默认档位',
        effortUnknown: '档位待扫描',
        effortNone: '无档位',
        effortHint: '「默认档位」＝这个模型平时的档位（不指定）；档位表由模型自己提供。',
        queueEmpty: '队列是空的。从下面挑一个模型加进来，或者点「重新扫描」。',
        gripHint: '按住拖动，改这条队列的顺序',
        limitPlaceholder: '不限',
        limitHint: '这个上游同时最多收几个请求。留空＝不限制；填了之后，一个会话一旦拿到它的一格就一直占着（换账号重发、补「继续」都不放手），直到这个模型报错或者会话结束才让出来。',
        capLabel: '{used}/{cap}',
        capHint: '几个会话正占着它 / 上限。没占满时别的会话还能进来；已经进来的那个会一直用它。',
        capFullHint: '已经被会话占满了，别的会话这一趟会跳过它去用队列里的下一个；等占着的会话在它身上报错、或者会话结束，才会空出来。',
        windowSize: '上下文窗口',
        windowCompressAt: '压缩触发点',
        windowUnknown: '未知',
        windowPlaceholder: '覆盖窗口大小…',
        windowSave: '保存',
        windowClear: '恢复默认',
        windowHint:
          '覆盖值只对这一行生效：接力对外声明的是队首候选的窗口，每个候选按自己的窗口跑。压缩触发点 = 窗口 × 0.8（宿主默认比例）。',
        remove: '移出队列',
        addSearch: '搜模型：名字、模型 id 或者路由名都行',
        addSearchClear: '清空搜索',
        addNoMatch: '没有名字里带「{query}」的模型。',
        addAllQueued: '能加的模型都已经在队列里了。',
        noModels: '没有扫到可用的模型。',
        relay: '模型异常',
        relayHint:
          '开着的时候，队列里的模型会一直在后台自动接力：一个产不出东西就换下一个，直到有人把这一轮做完。',
        optEnabled: '启用接力',
        optEnabledHint: '关掉后队列退化为「只使用第一个模型」。',
        optSameModelRetries: '同一个模型失败后重试几次',
        optSameModelRetriesHint:
          '一个模型背后可能挂着几个账号（dsh-our-free-model 这类多账号反代就是这样）。失败一次通常只停用了其中一个账号，把原请求一模一样再发一遍，它就会换个人来答；试满这么多次还不行，才判这个模型今天不行、换队列里的下一个。这些重发不带「继续」——新账号没写过东西，没什么可继续的。',
        optSameModelRetriesUnit: '次',
        optIdleTimeout: '超过这么久没有输出就换人',
        optIdleTimeoutHint:
          '从请求发出去就开始计时，之后每来一个字（包括思考增量）都会重新计时。到点还一个字都没有，就当这个模型卡住了：按失败处理，换队列里的下一个。0 = 不管，愿意等多久就等多久。',
        optIdleTimeoutUnit: '秒',
        optCooldown: '被限流后先绕开它多久',
        optCooldownHint:
          '限流是「等一下就能用」，不是「今天不行」，所以它不进当日隔离名单：只让队列在这么多秒里跳过它，到点自动回来。上游在报错里说了具体时间（比如「再等 20 秒」）就以它为准，这个值只在它没说时兜底。0 = 不冷却，限流照旧隔离到明天。',
        optCooldownUnit: '秒',
        optLimitCooldown: '并发模型收工后再歇',
        optLimitCooldownHint:
          '设了并发上限的模型，占着名额的会话交还之后先歇这么多秒再接别的会话。上游那边的连接/配额通常比本地慢半拍 —— 本地一放手就立刻塞下一个请求进去，很容易撞出个跟模型质量毫无关系的 429。只影响填了并发上限的候选；交还名额的那个会话自己回来时不歇。0 = 不歇。',
        optLimitCooldownUnit: '秒',
        optBillRealModel: '按真正跑的那个模型记账',
        optBillRealModelHint:
          '本插件是包装路由：宿主发起的调用叫「模型接力」，真正跑的是队列里的某个候选。打开这一项，账单会记在那个候选自己的名字和价格上，而不是全都算在「模型接力」名下。需要装 dsh-cost-meter；装了她却没生效时重启一次 DSH。关掉就回到旧行为。',
        billAttached: '已接管',
        billDetached: '没接管',
        billWaiting: '还没接到计费桥 —— 装好 dsh-cost-meter 后会自动接上',
        billSummary: '这一进程：路由名调用 {routed} 次，其中 {billed} 次记到了真实模型名下',
        billStuck: '这些调用一次都没落到真实模型名下，账单仍是「模型接力」的。关掉再打开这一项，或者重启 DSH。',
        labelAttached: '费用卡已接管',
        labelDetached: '费用卡没接管',
        labelSummary: '会话里那条「本轮费用」看到的名字，已经是真正跑的那个模型',
        labelCount: '这一进程换过 {count} 条回复的名字',
        labelWaiting: '启动时还没等到会话服务，费用卡上的名字暂时还是「模型接力」—— 它一发布就会自动接上',
        optAllQuarantined: '全部被隔离时仍然按顺序试一遍',
        optAllQuarantinedHint: '关掉后队列里全是隔离模型时会直接报错，不再尝试。',
        optKeepLog: '记录事件日志',
        optKeepLogHint: '关掉后下面这张表不再更新，也不写盘。',
        optLogLimit: '最多保留',
        optLogLimitHint: '只留最近这么多条，超出的从最旧的开始丢。',
        optResetHour: '每天几点算新的一天',
        optResetHourHint: '到这个点隔离名单才清空。凌晨 1 点意味着 00:30 仍算昨天。',
        hourUnit: '点',
        auto: 'DSH 异常',
        optAutoContinue: '自动补发「继续」',
        optAutoContinueHint:
          '这一节对整个 DSH 生效 —— 不管你在模型选择器里挑了哪个模型，出这几种情况都会自动补一句「继续」，并不需要是「模型接力」。',
        optAutoOnFailure: '本轮运行失败时',
        optAutoOnMaxTokens: '输出撞到 token 上限、被截断时',
        optFailureLimit: '最多补',
        optFailureLimitHint:
          '运行失败往往意味着这件事现在办不成（模型不肯、工具报错），再问一遍多半还是同一个结局，所以默认只补一次。',
        optMaxTokensLimit: '最多补',
        optMaxTokensLimitHint:
          '撞上限只是没写完，接着写就行，所以可以多给几次。两个上限各算各的：长文档撞上限不会吃掉失败那次。',
        optContinueDelay: '每次失败后先等',
        optContinueDelayHint: '包括第一次失败。刚撞完限流的模型马上再戳一次只会再撞一次，等一会儿更容易接上。0 = 不等。',
        optContinueDelayUnit: '秒',
        times: '次',
        evAutoContinue: '本轮{trigger}，自动补发「继续」',
        trigMaxTokens: '输出撞到上限',
        trigError: '运行失败',
        evAutoContinueSkipped: '本轮是本机网络问题（{code}），没有补发「继续」',
        evCeilingRotate: '「{provider} · {model}」连着 {count} 次撞到输出上限，接着写的换成「{to}」',
        evCeilingStreak: '「{provider} · {model}」连着 {count} 次撞到输出上限，这一轮写不完，今日隔离',
        evOverflowRelay: '「{provider} · {model}」的窗口装不下这一轮，改交给窗口更大的「{to}」接着写',
        evSkip: '你跳过了「{provider} · {model}」，它今天不再进队',
        evSkipLive: '你跳过了「{provider} · {model}」，正在跑的这一趟已让位，接力接着往下走',
        count: '条',
        events: '事件日志',
        clearLog: '清空日志',
        refresh: '重新扫描',
        scanning: '扫描中…',
        saved: '已保存',
        busy: '处理中…',
        loadFailed: '读取设置失败：{message}',
        actionFailed: '操作失败：{message}',
        catalogErrors: '{count} 条路由的模型清单读取失败：{detail}',
        dataDir: '数据目录',
        route: '模型选择器里选',
        routeTemplates: '共 {count} 个模板',
        appearance: '外观',
        appearanceHint: '决定会话页「隔离队列」里显示哪些会话。',
        optShowSubagents: '显示子智能体的会话',
        optShowSubagentsHint:
          '子智能体干活时也是一次正经会话（也会走接力、也会撞墙），但那是你委托出去的一次执行，不是你在侧边栏里开的那个对话，所以默认不显示。',
        optShowForeign: '显示其他工作区的会话',
        optShowForeignHint:
          '别的工作区里的会话同样是你的对话。关掉之后，这一栏只剩当前工作区的会话。',
        eventsEmpty: '还没有记录。',
        evGood: '{provider}/{model} 产出内容，标记为可用',
        evQuarantine: '{provider}/{model} 无法输出（{code}），今日隔离',
        evCooldown: '{provider}/{model} 被限流（{code}），先绕开 {sec} 秒，不算今日隔离',
        evRollover: '跨过 {hour} 点：{from} → {to}，隔离名单已清空',
        evReset: '手动解除隔离，清了 {count} 个',
        evResetSession: '会话 {session} 手动解除隔离，清了 {count} 个',
        evForget: '重置了今天的运行状态',
        evForgetRecord: '{provider}/{model} 的一条{record}记录被单独划掉',
        evForgetRecordQuarantine: '隔离',
        evForgetRecordGood: '已验证',
        tailModel: '本轮：{label}',
        viewQuarantine: '隔离队列',
        qvHint:
          '隔离是「按会话 × 模板」算的：某个模型在哪个会话的哪条模板上撞了墙，就只在那条队列里被跳过，别的会话、别的模板照常用它。下面只列你自己建的会话（子智能体跑出来的会话不在这里），每个会话右边那个按钮只解除它自己的隔离。鼠标移到红胶囊上是完整报错，右键把它整块复制走。',
        qvRefresh: '刷新',
        qvClear: '解除隔离',
        qvClearHint: '只解除这个会话的隔离，别的会话一条都不动。',
        qvCopied: '已复制',
        qvCopyFailed: '复制失败：浏览器没让我们写剪贴板，手动选中复制吧',
        qvForget: '✕',
        qvForgetHint: '把这一条记录划掉',
        qvForgetQuarantineHint: '把这个模型今天的隔离撤掉，只撤这一条 —— 下一次它就能重新进队。别的模型、别的会话一条都不动。',
        qvForgetGoodHint: '把这个模型从「已验证」名单上划掉，只划这一条 —— 它仍然可用，只是不再预先把这一趟算作靠谱。别的记录一条都不动。',
        qvForgetFailed: '没删掉：{message}',
        qvSkip: '跳过',
        qvSkipHint: '跳过 {label}：把它记进今天的隔离名单，接力接着用下一个模型做完这一轮。已经吐出来的内容不丢。',
        qvSkipFailed: '没跳过：{message}',
        qvLoading: '读取中…',
        qvFailed: '读取失败：{message}',
        qvEmpty: '还没有任何会话跑过。',
        qvNoProblem: '这个会话今天没有出过问题的模型。',
        qvActive: '正在用',
        qvQuarantined: '已隔离',
        qvQueued: '已验证',
        // 限流中那颗胶囊后面跟着的倒计时。它每秒都在变，所以只用数字、不加词：
        // 「45s」「2:05」这种写法中英文都读得懂，也不必为两种语言各维护一套量词。
        // 到点了但这一趟还没收工，就换成这一句 —— 那时再数下去是撒谎。
        qvCoolHeld: '等这一趟',
        qvCurrent: '当前会话',
        qvRunning: '运行中',
        qvSwitching: '正在换人',
        qvSwitchingHint: '这个会话这一轮已经轮到 {label} 了，正在等它开口（补发间隔 / 让前一格歇一会儿）。这一刻还没往上打请求，所以不写「运行中」。',
        qvSwitchingWait: '已经等了 {text}。',
        qvUnnamed: '未命名会话',
        qvUnscoped: '后台任务（不挂在任何会话下）',
        qvDay: '当前逻辑日 {day}',
        qvSpeedHint: '本会话累计跑出 {tokens} 个输出 token，扣掉排队和首字延迟后用了 {ms} 毫秒',
        qvSpeedHintRuns: '本会话累计 {runs} 趟、共 {tokens} 个输出 token，扣掉排队和首字延迟后用了 {ms} 毫秒',
        qvTimeHint: '这个模型一共被用了多久（{text}）：从第一个 token 算到收工，跨趟累计。',
        qvTimeLiveHint: '此刻正在用它：已经用了 {text}，还在往上涨。',
        qvCapped: '并发限制',
        qvCapHint: '这个模型设了并发上限：现在有 {used} 个会话占着它，上限 {cap}。还有空位时别的会话照用；已经在用的会话会一直占着。',
        qvCapFullHint: '这个模型已经占满（{used}/{cap}），别的会话这一趟会跳过它去用队列里的下一个；等占着它的会话在它身上报错、或者会话结束，才会空出来。',
        qvCapMine: '包含本会话',
        qvCapHolders: '占着的会话：{list}',
        qvTemplate: '模板「{name}」',
        templateDeleteConfirm: '确定删掉模板「{name}」吗？队列里的 {count} 个模型会一起消失。',
        templateDeleteYes: '删掉',
        templateDeleteNo: '算了',
        hiddenTitle: '被隐藏的路由',
        hiddenHint:
          '这些路由被整体藏起来了，它们的模型不会出现在上面的「添加模型」里，也不会被队列选中。这一栏就是撤销它的地方 —— 早先这个开关只有配置文件里有，界面看不见，模型「凭空少了一批」时很难查到原因。',
        hiddenShow: '恢复',
        exportTemplates: '导出模板',
        exportHint: '「导出模板」把所有模板存成一个 JSON 文件，「导入模板」从这样的文件里把它们加回来。',
        exportDone: '已经存成文件了。',
        exportFailed: '这个浏览器不让存文件，导出失败。',
        importTemplates: '导入模板',
        importBad: '这个文件不是有效的模板 JSON：{message}',
        importReadFailed: '读不出这个文件：{message}',
        importNothing: '里面没有可用的模板。',
        importDone: '导入了 {count} 个模板，追加在最前面编辑的那条后面。',
      },
      en: {
        nav: 'Model Relay',
        intro:
          'Line up every model already connected to dsh as one priority queue. Pick "Model Relay / auto" as your model and a task starts on the first queue entry; when a model runs out of quota or produces nothing, it is asked once more to continue, then the next model takes over, until the task finishes. A model that failed today is quarantined and comes back after the configured hour tomorrow.',
        status: 'Today',
        today: 'Logical day',
        nextReset: 'Resets in',
        resetAt: 'resets daily at {hour}:00',
        pickNow: 'Starts at',
        quarantineCount: 'Quarantined',
        none: 'none',
        templates: 'Queue templates',
        templatesHint:
          'Each template is a model in the model chooser: a conversation that picks a template uses that queue. The one being edited right now is the one below.',
        queueOf: 'Queue for “{name}”',
        templateName: 'Template name',
        templateNewName: 'New template',
        templateCandidates: '{count} model(s) queued',
        templateEdit: 'Edit',
        templateEditing: 'Editing',
        templateDelete: 'Delete this template',
        templateAdd: 'New template',
        templateAddHint: 'A new one starts empty — add models below.',
        templateProbe: 'Test',
        templateProbeHint:
          'Pings every model in this queue once and shows the result next to each name below. It only sends “hi”, so it costs almost nothing; the results are gone once you close this page.',
        probeBusy: 'Testing…',
        probeOk: 'OK',
        probeBad: 'Fail',
        probeRunning: 'Waiting for this model',
        probeOkHint: 'Answered in {ms} ms',
        probeBadHint: 'Connection test failed',
        probeAged: 'tested {time}',
        coolingSec: 'Rate limited — {n}s',
        coolingMin: 'Rate limited — {n}m',
        coolingMinSec: 'Rate limited — {n}m {s}s',
        coolingHint:
          'The upstream is rate limiting. It is only busy for a moment and returns to the queue automatically; this is not a quarantine for the day.',
        coolingHeld: 'Rate limit over — waiting for this call to finish',
        coolingHeldHint:
          'The upstream wait is over, but another model is currently running the call in its place. It only gets the front of the queue back once that call finishes or fails.',
        limitCooling: 'Resting {n}s',
        limitCoolingHint:
          'It has a concurrency limit and the conversation holding its slot just let go, so it is resting and this call skips it. It rejoins the queue on its own; the delay is under “Rest after a model finishes” in Settings.',
        failCountHint: 'How many times this model failed today (all conversations)',
        goodCountHint: 'How many times this model succeeded today (all conversations)',
        queueHint:
          'Earlier entries are tried first. Drag a row to a new position to reorder, ✕ to remove; the right column picks the reasoning effort each model uses — the same levels you get when you pick that model directly. Right-click a row to view or change its context window.',
        effortDefault: 'Default effort',
        effortUnknown: 'Effort unknown',
        effortNone: 'No effort',
        effortHint: '"Default effort" keeps the model’s own level (nothing is specified); the levels come from the model itself.',
        queueEmpty: 'The queue is empty. Add a model below, or press Rescan.',
        gripHint: 'Drag to reorder this queue',
        limitPlaceholder: 'off',
        limitHint: 'How many requests this upstream accepts at once. Leave it empty for no limit; once set, a conversation that grabs a slot keeps it — retries and “continue” messages do not hand it back — until that model errors or the conversation ends.',
        capLabel: '{used}/{cap}',
        capHint: 'Conversations holding it / the limit. Others can still join while a slot is free; whoever joined keeps using it.',
        capFullHint: 'Full right now — other conversations skip it and take the next model in the queue. A slot frees up when a holder errors on it or its conversation ends.',
        windowSize: 'Context window',
        windowCompressAt: 'Compaction trigger',
        windowUnknown: 'Unknown',
        windowPlaceholder: 'Override window…',
        windowSave: 'Save',
        windowClear: 'Reset to default',
        windowHint:
          'The override applies to this row only: the relay advertises the head candidate’s window, and each candidate runs at its own window. Compaction trigger = window × 0.8 (host default ratio).',
        remove: 'Remove',
        addSearch: 'Search models — name, model id, or route id',
        addSearchClear: 'Clear the search',
        addNoMatch: 'No model has “{query}” in its name.',
        addAllQueued: 'Every model that can be added is already in the queue.',
        noModels: 'No models were discovered.',
        relay: 'Model anomalies',
        relayHint:
          'While this is on, the queued models keep relaying in the background: one produces nothing and the next takes over, until someone finishes the turn.',
        optEnabled: 'Relay enabled',
        optEnabledHint: 'Turned off, the queue degrades to "always the first model".',
        optSameModelRetries: 'Retries per model',
        optSameModelRetriesHint:
          'One model can sit in front of several accounts (multi-account proxies such as dsh-our-free-model). A failure usually only benches one account, so re-sending the very same request lands on another one. Only after all retries fail is the model treated as broken and the next one tried. These retries carry no "continue" text — a fresh account has written nothing to continue.',
        optSameModelRetriesUnit: 'times',
        optIdleTimeout: 'Give up when nothing arrives for',
        optIdleTimeoutHint:
          'The clock starts when the request goes out and resets on every chunk, reasoning deltas included. If nothing arrives before it runs out, the model is treated as stuck: the attempt counts as a failure and the next one in the queue takes over. 0 = never give up, wait as long as it takes.',
        optIdleTimeoutUnit: 'sec',
        optCooldown: 'Skip a rate-limited model for',
        optCooldownHint:
          'A rate limit means "try again in a moment", not "broken for the day", so it never enters the daily quarantine list: the queue just steps around it for this many seconds and comes back on its own. If the upstream says when to retry (e.g. "retry after 20s"), that wins; this value is the fallback. 0 = no cooldown, rate limits go back to being quarantined until tomorrow.',
        optCooldownUnit: 'sec',
        optLimitCooldown: 'Rest after a model finishes',
        optLimitCooldownHint:
          'For models with a concurrency limit: after the last conversation using it finishes, wait this long before letting the next one in. The upstream usually frees its connections/quota a moment after the local side lets go, and pushing the next request straight in tends to produce a 429 that has nothing to do with model quality. Only affects candidates with a concurrency limit. 0 = no rest.',
        optLimitCooldownUnit: 'sec',
        optBillRealModel: 'Bill the model that actually ran',
        optBillRealModelHint:
          'This plugin is a wrapping route: the host calls "Model Relay", but the real request goes to one of the queued candidates. With this on, the bill lands on that candidate\'s own name and price instead of all being counted under "Model Relay". Needs dsh-cost-meter; if it is installed and this still does not take effect, restart DSH once. Turned off, billing goes back to the old behaviour.',
        billAttached: 'attached',
        billDetached: 'not attached',
        billWaiting: 'No billing bridge yet — it attaches by itself once dsh-cost-meter is installed',
        billSummary: 'This process: {routed} routed calls, {billed} of them billed to the real model',
        billStuck: 'Not one of them reached the real model, so the bill is still under "Model Relay". Toggle this off and on again, or restart DSH.',
        labelAttached: 'cost card attached',
        labelDetached: 'cost card not attached',
        labelSummary: 'The name on "this turn\'s cost" in a session is now the model that really ran',
        labelCount: '{count} replies have been relabelled in this process',
        labelWaiting: 'The session service was not there at startup, so the cost card still says "Model Relay" — it attaches by itself once the service shows up',
        optAllQuarantined: 'Still try the queue when all are quarantined',
        optAllQuarantinedHint: 'Turned off, an all-quarantined queue fails immediately.',
        optKeepLog: 'Keep an event log',
        optKeepLogHint: 'Turned off, the table below stops updating and nothing is written to disk.',
        optLogLimit: 'Keep at most',
        optLogLimitHint: 'Only the most recent entries survive; the oldest are dropped first.',
        optResetHour: 'A new day starts at',
        optResetHourHint: 'The quarantine clears at this hour. 1 means 00:30 still counts as yesterday.',
        hourUnit: ':00',
        auto: 'DSH exceptions',
        optAutoContinue: 'Send “continue” for you',
        optAutoContinueHint:
          'This section applies to the whole of DSH — whichever model you picked in the chooser, these two cases get an automatic “continue”. Being on the relay is not required.',
        optAutoOnFailure: 'The turn failed',
        optAutoOnMaxTokens: 'The answer hit the token ceiling',
        optFailureLimit: 'Send at most',
        optFailureLimitHint:
          'A failed turn usually means the task cannot proceed right now (the model refused, a tool errored); asking again tends to end the same way, so it defaults to one.',
        optMaxTokensLimit: 'Send at most',
        optMaxTokensLimitHint:
          'Hitting the ceiling only means it was not finished — carrying on is normal, so this one gets more room. The two counts are independent: a long document cannot eat the failure budget.',
        optContinueDelay: 'Wait before each retry',
        optContinueDelayHint: 'Including the first failure. Re-hitting a just-rate-limited model immediately tends to hit the same wall; a pause makes it likelier to resume. 0 = no wait.',
        optContinueDelayUnit: 'sec',
        times: 'time(s)',
        evAutoContinue: 'Turn {trigger} — sent “continue” automatically',
        trigMaxTokens: 'hit the token ceiling',
        trigError: 'failed',
        evAutoContinueSkipped: 'Local network problem ({code}) — no “continue” was sent',
        evCeilingRotate: '“{provider} · {model}” hit the output ceiling {count} times in a row — “{to}” takes over',
        evCeilingStreak: '“{provider} · {model}” hit the output ceiling {count} times in a row and cannot finish this turn — quarantined today',
        evOverflowRelay: '“{provider} · {model}” cannot hold this turn — “{to}” has a bigger window and takes over',
        evSkip: 'You skipped “{provider} · {model}” — it is out for today',
        evSkipLive: 'You skipped “{provider} · {model}” — the running attempt stepped aside and the queue carries on',
        count: 'entries',
        events: 'Event log',
        clearLog: 'Clear log',
        refresh: 'Rescan',
        scanning: 'Scanning…',
        saved: 'Saved',
        busy: 'Working…',
        loadFailed: 'Could not load settings: {message}',
        actionFailed: 'Failed: {message}',
        catalogErrors: '{count} provider(s) failed to list models: {detail}',
        dataDir: 'Data directory',
        route: 'Pick in the model chooser',
        routeTemplates: '{count} template(s)',
        appearance: 'Appearance',
        appearanceHint: 'Decides which conversations show up in the “Quarantine” view.',
        optShowSubagents: 'Show subagent conversations',
        optShowSubagentsHint:
          'A subagent run is a real conversation too (it relays, it hits walls), but it is one delegated execution, not the chat you opened in the sidebar — so it is hidden by default.',
        optShowForeign: 'Show conversations from other workspaces',
        optShowForeignHint:
          'Conversations in other workspaces are yours as well. Turn this off to keep only the current workspace.',
        eventsEmpty: 'Nothing recorded yet.',
        evGood: '{provider}/{model} produced output — marked usable',
        evQuarantine: '{provider}/{model} produced nothing ({code}) — quarantined today',
        evCooldown: '{provider}/{model} was rate limited ({code}) — stepping around it for {sec}s, not a quarantine',
        evRollover: 'Crossed {hour}:00 — {from} → {to}, quarantine cleared',
        evReset: 'Quarantine cleared by hand — {count} released',
        evResetSession: 'Quarantine cleared by hand in conversation {session} — {count} released',
        evForget: 'Today’s runtime state was reset',
        evForgetRecord: 'One {record} record dropped for {provider}/{model}',
        evForgetRecordQuarantine: 'quarantine',
        evForgetRecordGood: 'verified',
        tailModel: 'Turn: {label}',
        viewQuarantine: 'Quarantine',
        qvHint:
          'Quarantine is per conversation and per template: a model that failed on one queue inside one conversation is skipped only there, and stays available everywhere else. The list below shows, per conversation, the model in use and the models quarantined; the button on each row only clears that conversation. Hover a red chip for the full error, right-click it to copy the whole thing.',
        qvRefresh: 'Refresh',
        qvClear: 'Clear',
        qvClearHint: 'Only clears the quarantine of this conversation; other conversations are untouched.',
        qvCopied: 'Copied',
        qvCopyFailed: 'Copy failed: the browser would not let us write to the clipboard — select the text instead',
        qvForget: '✕',
        qvForgetHint: 'Drop this record',
        qvForgetQuarantineHint: 'Lift this model’s quarantine — this entry only. It becomes eligible again on the next run; no other model or conversation is touched.',
        qvForgetGoodHint: 'Drop this model from “Verified” — this entry only. It stays usable; it just stops counting as a safe bet up front.',
        qvForgetFailed: 'Not removed: {message}',
        qvSkip: 'Skip',
        qvSkipHint: 'Skip {label}: quarantine it for today and let the queue finish this turn on the next model. Nothing already streamed is lost.',
        qvSkipFailed: 'Could not skip: {message}',
        qvLoading: 'Loading…',
        qvFailed: 'Could not load: {message}',
        qvEmpty: 'No conversation has run anything yet.',
        qvNoProblem: 'No model has failed in this conversation today.',
        qvActive: 'In use',
        qvQuarantined: 'Quarantined',
        qvQueued: 'Verified',
        qvCoolHeld: 'on this turn',
        qvCurrent: 'This conversation',
        qvRunning: 'Running',
        qvSwitching: 'Switching',
        qvSwitchingHint: 'This conversation has already moved on to {label} and is waiting for it to start (the continue delay, or letting the previous slot rest). No request is in flight yet, so it does not say “Running”.',
        qvSwitchingWait: 'Waiting {text} so far.',
        qvUnnamed: 'Untitled conversation',
        qvUnscoped: 'Background work (not tied to a conversation)',
        qvDay: 'Logical day {day}',
        qvSpeedHint: 'This conversation produced {tokens} output tokens in {ms} ms, excluding queueing and time to first token',
        qvSpeedHintRuns: 'This conversation ran {runs} times for {tokens} output tokens in {ms} ms, excluding queueing and time to first token',
        qvTimeHint: 'How long this model has been used in total ({text}): from the first token to the end of each call, across runs.',
        qvTimeLiveHint: 'Running right now: {text} so far and still counting.',
        qvCapped: 'Concurrency',
        qvCapHint: 'This model has a concurrency limit: {used} conversation(s) holding it now, limit {cap}. Others still join while a slot is free; whoever joined keeps it.',
        qvCapFullHint: 'This model is full ({used}/{cap}). Other conversations skip it and take the next model in the queue; a slot frees up when a holder errors on it or its conversation ends.',
        qvCapMine: 'includes this session',
        qvCapHolders: 'Held by: {list}',
        qvTemplate: 'template “{name}”',
        templateDeleteConfirm: 'Delete the template “{name}”? Its {count} models go with it.',
        templateDeleteYes: 'Delete',
        templateDeleteNo: 'Keep it',
        hiddenTitle: 'Hidden providers',
        hiddenHint:
          'These providers are hidden wholesale: their models never appear in “Add model” above and are never picked by a queue. This is where you undo that — the switch used to live only in the config file, so when a batch of models “just disappeared” there was nothing in the UI to point at.',
        hiddenShow: 'Restore',
        exportTemplates: 'Export templates',
        exportHint: '“Export templates” saves every template as a JSON file; “Import templates” adds them back from such a file.',
        exportDone: 'Saved to a file.',
        exportFailed: 'This browser would not let the page save a file.',
        importTemplates: 'Import templates',
        importBad: 'That file is not valid template JSON: {message}',
        importReadFailed: 'Could not read that file: {message}',
        importNothing: 'No usable template in there.',
        importDone: 'Imported {count} template(s), appended after the one being edited.',
      },
    }

    // ── 后端接口 ────────────────────────────────────────────────────────────
    /** 与设置页同源：`/api/dsh-model-failover`。 */
    const API = (() => {
      try {
        return new URL(API_PREFIX.replace(/^\//, ''), document.baseURI).pathname
      } catch {
        return API_PREFIX
      }
    })()

    async function api(path, options = {}) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20000)
      try {
        const response = await fetch(API + path, {
          method: options.method ?? 'GET',
          headers: options.body === undefined ? undefined : { 'content-type': 'application/json' },
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
          redirect: 'error',
          signal: controller.signal,
        })
        const text = await response.text()
        let payload
        try {
          payload = text === '' ? {} : JSON.parse(text)
        } catch {
          payload = undefined
        }
        if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`)
        if (payload === undefined || payload === null || typeof payload !== 'object') {
          throw new Error('后端返回的不是 JSON')
        }
        return payload
      } finally {
        clearTimeout(timer)
      }
    }

    const getState = () => api('/state')
    const getSessions = () => api('/sessions')
    const post = (path, body) => api(path, { method: 'POST', body: body ?? {} })

    // ── 小工具 ──────────────────────────────────────────────────────────────
    const pad = (value) => String(value).padStart(2, '0')

    /** `HH:MM`。 */
    function clock(ts) {
      const at = new Date(ts)
      return `${pad(at.getHours())}:${pad(at.getMinutes())}`
    }

    /** `MM-DD HH:MM`。 */
    function stamp(ts) {
      const at = new Date(ts)
      return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${clock(ts)}`
    }

    /** 上下文窗口的展示格式：`128,000`（千分位），未知给 `—`。 */
    function formatWindow(n) {
      if (!Number.isFinite(n) || n <= 0) return '—'
      return Math.round(n).toLocaleString('en-US')
    }

    /**
     * 把一段文字塞进系统剪贴板，返回是否成功。
     *
     * 先走 `navigator.clipboard`（本程序跑在 127.0.0.1 上，属于安全上下文，
     * 这条路径正常可用）；拿不到或被权限挡住时退回隐藏 textarea + `execCommand`。
     * 两条都失败就返回 false，让调用方**不要**谎报「已复制」。
     */
    async function copyText(text) {
      try {
        if (typeof navigator?.clipboard?.writeText === 'function') {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch {
        // 权限被拒 / 非安全上下文，落到下面那条老路。
      }
      try {
        const area = document.createElement('textarea')
        area.value = text
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const ok = document.execCommand('copy') === true
        area.remove()
        return ok
      } catch {
        return false
      }
    }

    /**
     * 把一段文字存成文件下载下来，返回是否成功。
     *
     * 走 Blob + 一个隐藏的 `<a download>`：设置页跑在浏览器里，这是不需要后端
     * 配合就能落盘的唯一办法。任何一环缺失（老浏览器、被策略拦掉）都返回 false，
     * 让调用方如实说，而不是假装存过了。
     */
    function saveText(filename, text) {
      try {
        if (typeof Blob !== 'function' || typeof URL?.createObjectURL !== 'function') return false
        const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
        try {
          const link = document.createElement('a')
          link.href = url
          link.download = filename
          link.style.display = 'none'
          document.body.appendChild(link)
          link.click()
          link.remove()
          return true
        } finally {
          URL.revokeObjectURL?.(url)
        }
      } catch {
        return false
      }
    }

    /**
     * 一条隔离记录拼成可以直接粘出去的文本：抬头一行写清「谁、哪条模板、什么码、
     * 什么时候」，换行后跟宿主留下的报错原文。
     *
     * 为什么要抬头：报错正文常常只有一句 `Error in upstream response`，
     * 单看它既认不出是哪个模型，也认不出是哪条队列上的账 —— 贴到别处等于白贴。
     */
    function errorBlock(item, templateName) {
      const code = String(item?.code ?? '?')
      // 没有模板号的记录（不分会话那一桶）不补模板名：宁缺一句，也不写个「?」。
      const template = typeof item?.templateId === 'string' && item.templateId !== ''
        ? templateName(item.templateId)
        : undefined
      const head = [
        sessionItemLabel(item),
        template,
        `${codeText(code) || code} (${code})`,
        stamp(item?.at),
      ].filter((part) => typeof part === 'string' && part !== '').join(' · ')
      const message = String(item?.message ?? '').trim()
      return message === '' ? head : `${head}\n${message}`
    }

    /** 「3 小时 12 分」这种人类可读的剩余时间。 */
    function remain(ms, t) {
      if (!Number.isFinite(ms) || ms <= 0) return t('none')
      const minutes = Math.floor(ms / 60000)
      const hours = Math.floor(minutes / 60)
      const days = Math.floor(hours / 24)
      const zh = /^zh/.test(document.documentElement.lang ?? '') || /^zh/.test(navigator.language ?? '')
      const hUnit = zh ? '小时' : 'h'
      const mUnit = zh ? '分' : 'm'
      const dUnit = zh ? '天' : 'd'
      if (days > 0) return `${days}${dUnit} ${hours % 24}${hUnit}`
      if (hours > 0) return `${hours}${hUnit} ${minutes % 60}${mUnit}`
      return `${minutes}${mUnit}`
    }

    const keyOf = (provider, model) => `${provider}\u0000${model}`

    /**
     * 试连接的结论台账：活在这一整个页面里，而不是某个组件里。
     *
     * 为什么不在组件里：设置页一关（切去看会话、去改别的设置）组件就没了，
     * 正在飞的探测和已经拿到的结论跟着一起消失 —— 切回来看到的是一片空白，
     * 只能重测一遍。所以台账放在模块作用域，设置页只当它的一个视图。
     *
     * 仍然**不落盘**：结论是「刚才那一刻」的体检结果，写进 settings.json 就成了
     * 永久事实 —— 账号掉了、额度用完了，它还理直气壮写着「通」。刷新页面
     * （真正的重新加载）会清空它，那时候重测一遍是合理的。
     */
    const probeStore = (() => {
      /** `provider\0model` → `{ state, ms, code, message, at }` */
      let rows = {}
      /** 正在测的模板 id。 */
      const testing = new Set()
      const listeners = new Set()
      const notice = () => {
        for (const listener of [...listeners]) {
          // 一个视图出错不该把整批探测拖垮：结论已经写进 rows 了。
          try {
            listener()
          } catch {
            // 忽略
          }
        }
      }
      return {
        /** 当前的结论表。换了内容才换引用，视图直接读它。 */
        get rows() {
          return rows
        },
        isTesting: (templateId) => testing.has(templateId),
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        /** 开测一条模板：整批先标成「测试中」，进度也一起摆出去。 */
        begin(templateId, items) {
          const next = { ...rows }
          for (const item of items) next[keyOf(item.provider, item.model)] = { state: 'busy' }
          rows = next
          testing.add(templateId)
          notice()
        },
        /** 一个模型有结论了。 */
        settle(key, row) {
          rows = { ...rows, [key]: row }
          notice()
        },
        /** 这一批跑完了（中途抛错也走这儿）。 */
        finish(templateId) {
          if (!testing.delete(templateId)) return
          notice()
        },
      }
    })()

    /**
     * 把一条模板里的模型挨个试一遍连接，结论写进上面的台账。
     *
     * 与组件无关 —— 切走设置页照样跑完，回来就能看见，不用重测。
     *
     * 逐个发而不是一次全发：一条模板十几个模型、每个都要等网络，一次全发等于
     * 盯着一个不动的列表等半分钟；逐个发还能各自显示进度。
     */
    async function probeItems(templateId, items) {
      if (items.length === 0 || probeStore.isTesting(templateId)) return
      probeStore.begin(templateId, items)
      let cursor = 0
      const worker = async () => {
        while (cursor < items.length) {
          const item = items[cursor]
          cursor += 1
          const key = keyOf(item.provider, item.model)
          let row
          try {
            const payload = await api('/probe', {
              method: 'POST',
              body: { provider: item.provider, model: item.model },
              // 宿主自己 15 秒就放弃，所以这里的上限要比它宽一点，
              // 否则先超时的是浏览器，报出来的错就看不出到底是哪一步卡住。
              timeoutMs: 25_000,
            })
            const result = payload?.result ?? {}
            row = result.ok === true
              ? { state: 'ok', ms: result.ms }
              : { state: 'bad', code: result.code ?? 'UNKNOWN', message: result.message ?? '' }
          } catch (failure) {
            row = { state: 'bad', code: 'HTTP', message: String(failure?.message ?? failure) }
          }
          // `at` 记在结论落地那一刻：悬停说明要拿它算「多久以前测的」。
          probeStore.settle(key, { ...row, at: Date.now() })
        }
      }
      try {
        await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, items.length) }, () => worker()))
      } finally {
        probeStore.finish(templateId)
      }
    }

    /** 错误码 → 一句人话。 */
    function codeText(code) {
      const table = {
        QUOTA: '额度/余额耗尽',
        ACCOUNT_QUOTA: '账户额度耗尽',
        INVALID_CREDENTIAL: '凭证无效',
        EMPTY_RESPONSE: '没有产出任何内容',
        NO_VISIBLE_OUTPUT: '没有产出任何内容',
        RATE_LIMIT: '被限流',
        SERVER: '服务端错误',
        TIMEOUT: '超时',
        IDLE_TIMEOUT: '卡住不动了',
        MANUAL_SKIP: '手动跳过',
        TRANSPORT: '网络中断',
        CONTEXT_WINDOW_EXCEEDED: '上下文超长',
        MAX_TOKENS_STREAK: '老是撞输出上限',
        ABORTED: '被中止',
      }
      return table[code] ?? ''
    }

    // ── 基础控件 ────────────────────────────────────────────────────────────
    const div = (props, ...kids) => h('div', props, ...kids)
    const span = (props, ...kids) => h('span', props, ...kids)

    function Switch({ checked, onChange, disabled, label }) {
      return h('button', {
        type: 'button',
        className: 'mf-switch',
        'data-on': checked ? '1' : '0',
        'aria-label': label,
        'aria-pressed': checked ? 'true' : 'false',
        disabled: disabled === true,
        onClick: () => onChange(!checked),
      }, h('span', { className: 'mf-knob' }))
    }

    function Card({ title, extra }, ...children) {
      return div({ className: 'mf-card' },
        h('div', { className: 'mf-head' },
          h('div', { className: 'mf-title' }, title),
          extra ?? null,
        ),
        ...children.filter((child) => child !== null && child !== undefined && child !== false),
      )
    }

    /** 一行开关：左边说明 + 副标题，右边开关。 */
    function ToggleRow({ label, hint, checked, onChange, disabled }) {
      return div({ className: 'mf-opt' },
        div({ className: 'mf-opt-main' },
          div(null, label),
          hint ? div({ className: 'mf-note' }, hint) : null,
        ),
        h(Switch, { checked, onChange, disabled, label }),
      )
    }


    // ── 设置页 ──────────────────────────────────────────────────────────────
    /**
     * @param {object} props - 插槽给的业务属性（`close`）加上 apply 里塞进来的 `t`。
     */
    function SettingsPage(props) {
      const t = props.t
      const [state, setState] = useState(null)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [busy, setBusy] = useState(false)
      /**
       * 「添加模型」那个搜索框里的字。
       *
       * 它就是筛选条件，不是「选中的那一项」：清单里的行点一下就加进队列，
       * 没有第二层的「先选中再按添加」。模型多的时候（线上一条队列能扫出上百
       * 个候选）靠它把范围缩到能一眼看完的几行。
       */
      const [addQuery, setAddQuery] = useState('')
      /**
       * 这个面板是否还挂在页面上。
       *
       * 注意它管的是**本视图**：卸载之后不该再 setState，但正在飞的探测、
       * 已经拿到的结论都另有去处（`probeStore`），不随这个标志一起作废。
       */
      const alive = useRef(true)
      useEffect(() => () => { alive.current = false }, [])

      /**
       * 试连接的结果，键是 `provider\0model`。
       *
       * 结论存在模块级的 `probeStore` 里，这里只是它的一个视图 —— 于是「测完
       * 切去看会话、过一会切回来」还能看见上次的结论，也能看见切走期间跑完的
       * 那一批（面板关掉不等于把体检叫停）。仍然**不落盘**：这是「刚才那一刻」
       * 的事实，写进 settings.json 就成了永久结论。
       */
      const [probeTick, setProbeTick] = useState(0)
      const probes = probeStore.rows
      useEffect(() => probeStore.subscribe(() => {
        if (alive.current) setProbeTick((value) => value + 1)
      }), [])
      /** 上一次导入/导出的结果（空串 = 还没导过）。 */
      const [importNote, setImportNote] = useState('')
      /** 右键弹窗正开着的是哪一行（null = 没开）。 */
      const [windowFor, setWindowFor] = useState(null)
      const [, setTick] = useState(0)

      const load = useCallback(async (scan = false) => {
        try {
          // 打开设置页**不再**顺手扫一遍目录：扫描结果已经落盘，重启 DSH 之后
          // 还在，要更新就点「重新扫描」。自动扫会让「上次扫到的模型」这种
          // 跨启动的延续变成一句空话 —— 每次进设置页就重新问一圈 provider，
          // 慢的时候还要盯着空清单等好几秒。
          const next = scan ? await post('/refresh', {}) : await getState()
          if (!alive.current) return
          setState(next)
          setError('')
        } catch (failure) {
          if (!alive.current) return
          if (scan) {
            // 扫描失败不该让整页空着：退回纯读取，至少还能改设置。
            try {
              const next = await getState()
              if (!alive.current) return
              setState(next)
              setError('')
              return
            } catch {
              // 连读取也失败：落到下面统一报错。
            }
          }
          setError(String(failure?.message ?? failure))
        }
      }, [])

      useEffect(() => { void load(false) }, [load])

      // 倒计时自己走：30 秒重绘一次就够了。
      useEffect(() => {
        const timer = setInterval(() => setTick((value) => value + 1), 30_000)
        return () => clearInterval(timer)
      }, [])

      const run = useCallback(async (path, body) => {
        setBusy(true)
        setNotice('')
        try {
          const next = await post(path, body)
          if (alive.current) {
            setState(next)
            setError('')
            setNotice(t('saved'))
          }
        } catch (failure) {
          if (alive.current) setError(t('actionFailed', { message: String(failure?.message ?? failure) }))
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [t])

      const settings = state?.settings
      /**
       * 队列模板。模板 id 就是模型 id：会话在 DSH 的模型选择器里挑中哪个模板，
       * 它就用哪个模板的队列。设置页一次只编辑其中一个。
       */
      const templates = useMemo(() => (Array.isArray(settings?.templates) ? settings.templates : []), [settings])
      const editedTemplate = useMemo(
        () => templates.find((template) => template.id === settings?.editedTemplate) ?? templates[0],
        [templates, settings],
      )
      const order = useMemo(
        () => (Array.isArray(editedTemplate?.order) ? editedTemplate.order : []),
        [editedTemplate],
      )
      /** 每模型当天的失败/成功次数（全机器合计），队列前面那对红绿数字。 */
      const countsOf = useCallback((key) => (state?.counts ?? {})[key] ?? undefined, [state])

      /**
       * 正在拖的队列行：`{ from, over }`，没在拖时是 null。
       *
       * `from` 同时留了一份在 ref 里 —— drop 那一刻读到的 `drag` 可能是上一次
       * 渲染的闭包，而 ref 永远是最新的；`over` 只用来画落点线，必须触发重渲染，
       * 所以那个留在 state 里。
       */
      const [drag, setDrag] = useState(null)
      const dragFromRef = useRef(-1)
      const dragging = drag ?? { from: -1, over: -1 }

      const stopDrag = useCallback(() => {
        dragFromRef.current = -1
        setDrag(null)
      }, [])

      /**
       * 今日隔离（跨会话、跨模板）的条数。
       *
       * 设置页不再列名单了 —— 隔离是按「会话 × 模板」算的，一页表格说不清
       * 「在我这个会话里能不能用」。要看细节去会话页那一栏。
       */
      const quarantineCount = (state?.quarantined ?? []).length

      /**
       * 今天被隔离过的模型（任意会话）。
       *
       * 队列行上不再画隔离徽标了 —— 隔离是按会话算的，一行一个模型根本答不了
       * 「在我这个会话里能不能用」。这个集合现在只服务「下一个任务会用谁」
       * 那一格。
       */
      const quarantinedKeys = useMemo(
        () => new Set((state?.quarantined ?? []).map((row) => row.key)),
        [state],
      )

      /**
       * 并发上限的硬上界 —— 由宿主下发（`GET /state` 的 `maxConcurrency`），
       * 拿不到时退回 16。输入框的 `max` 和 `setLimit` 都用它，两边同源。
       */
      const maxConcurrency = Number.isInteger(state?.maxConcurrency) && state.maxConcurrency > 0
        ? state.maxConcurrency
        : 16

      /**
       * 每个候选此刻被几个会话占着：`key -> {cap, used, holders}`。
       *
       * 上限是用户设的（跟着模板落盘），占用是宿主内存里的实时账 —— 队列行
       * 上给一个小标签，说明「它为什么被跳过」，也说明「我设的上限生效了没」。
       */
      const limitInfo = useMemo(() => {
        const map = new Map()
        for (const row of state?.limits ?? []) {
          if (typeof row.key === 'string') map.set(row.key, row)
        }
        return map
      }, [state])

      /**
       * 正在限流冷却里的模型：`key -> 还要等多少毫秒`。
       *
       * 和隔离是两件事：隔离是「今天别指望它」，冷却只是「过几十秒再来」。
       * 队列行上给一个小标签，免得用户看到排第一的模型被跳过却不知道为什么。
       */
      const coolingLeft = useMemo(() => {
        const map = new Map()
        for (const row of state?.cooling ?? []) {
          if (typeof row.key !== 'string') continue
          map.set(row.key, Number.isFinite(row.remainingMs) ? row.remainingMs : 0)
        }
        return map
      }, [state])

      /**
       * 冷却到点、但替它跑的那一趟还没收工的那些。
       *
       * 它们仍然排不上去，可剩余时间已经是 0 了 —— 光写「还要 0 秒」只会让人以为
       * 卡住了，得说清楚它在等什么。
       */
      const coolingHeld = useMemo(() => {
        const set = new Set()
        for (const row of state?.cooling ?? []) {
          if (typeof row.key === 'string' && row.held === true) set.add(row.key)
        }
        return set
      }, [state])

      /**
       * 刚收工、还在「并发收工冷却」里的候选：`key -> 还要歇多少毫秒`。
       *
       * 和上面的限流冷却长得像、来源完全不同：那个是上游把请求顶回来之后被动等，
       * 这个是我们自己刚把最后一格并发还回去、故意让下一个会话晚几秒进来
       * （设置页的「并发模型收工后再歇」，默认 5 秒）。同样是「排第一却没被用」，
       * 所以队列行也得说清楚，否则用户只会觉得队列坏了。
       */
      const restingLeft = useMemo(() => {
        const map = new Map()
        for (const row of state?.limits ?? []) {
          if (typeof row.key !== 'string') continue
          const ms = Number.isFinite(row.coolingMs) ? row.coolingMs : 0
          if (ms > 0) map.set(row.key, ms)
        }
        return map
      }, [state])

      /**
       * 已接入但还没进队列的模型 —— 按 provider 分组，并且按搜索框里那几个字筛过。
       *
       * 匹配范围是**四样**：模型名（`row.name`，用户看到的那个）、模型 id
       * （`row.model`，从别处抄来的常常是这个）、provider 的中文名与它的路由 id。
       * 只认模型名会让人搜 `deepseek` 却搜不到名字叫「DeepSeek-V4.1-Flash」
       * 之外的那些别名，也会让「我明明记得路由叫 xjy」变成搜不到。
       *
       * 大小写不敏感、去掉首尾空格；空白查询就是「全都列」。
       */
      const available = useMemo(() => {
        const inQueue = new Set(order.map((item) => keyOf(item.provider, item.model)))
        const needle = addQuery.trim().toLowerCase()
        const groups = new Map()
        for (const row of state?.catalog ?? []) {
          const key = keyOf(row.provider, row.model)
          if (inQueue.has(key)) continue
          if (needle !== '') {
            const haystack = [row.name, row.model, row.providerName, row.provider]
              .map((part) => String(part ?? '').toLowerCase())
              .join('\n')
            if (!haystack.includes(needle)) continue
          }
          if (!groups.has(row.provider)) groups.set(row.provider, { provider: row.provider, name: row.providerName, rows: [] })
          groups.get(row.provider).rows.push({ key, model: row.model, label: row.name, description: row.description })
        }
        for (const group of groups.values()) group.rows.sort((a, b) => a.label.localeCompare(b.label))
        return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name))
      }, [state, order, addQuery])

      /** 筛完之后还剩几个（界面上要报「N 个」，也让「一个都没剩」说得清楚）。 */
      const availableCount = useMemo(
        () => available.reduce((sum, group) => sum + group.rows.length, 0),
        [available],
      )

      const mutateOrder = useCallback((nextOrder) => {
        if (editedTemplate === undefined) return
        // 整个数组一起写回去：模板是设置里唯一需要「同时改名字和队列」的地方，
        // 逐键补丁会把两次修改拆成两个请求，中间那一瞬的名字可能是旧的。
        void run('/settings', {
          templates: templates.map((template) => (
            template.id === editedTemplate.id ? { ...template, order: nextOrder } : template
          )),
        })
      }, [editedTemplate, templates, run])

      /**
       * 把第 from 项挪到第 to 项的位置（拖动排序）。
       *
       * 只在这一项真正换了位置时才写回：拖到自己身上、或者下标越界，都不该
       * 白发一次 POST —— 顺手的抖动很常见。
       */
      const reorder = useCallback((from, to) => {
        if (from === to) return
        if (from < 0 || to < 0 || from >= order.length || to >= order.length) return
        const next = [...order]
        const [item] = next.splice(from, 1)
        next.splice(to, 0, item)
        mutateOrder(next)
      }, [order, mutateOrder])

      const removeAt = useCallback((index) => {
        mutateOrder(order.filter((_, at) => at !== index))
      }, [order, mutateOrder])

      /**
       * 给队列里某一项设置思考强度；`''` 表示「不指定」（用它平时的档位）。
       *
       * 只留 provider/model 两个键是有意的：这一行除了档位没有别的可带字段，
       * 显式重建比留着旧键更不容易在以后加字段时留下幽灵值。
       */
      const setEffort = useCallback((index, value) => {
        const next = order.map((item, at) => {
          if (at !== index) return item
          if (value === '') return { provider: item.provider, model: item.model }
          return { provider: item.provider, model: item.model, reasoningEffort: value }
        })
        mutateOrder(next)
      }, [order, mutateOrder])

      /**
       * 给队列里某一项设置上下文窗口覆盖；`''` 表示「不覆盖」（用模型自己的）。
       *
       * 和 `setEffort` 一样显式重建，只留 provider/model/reasoningEffort/contextWindow
       * 四个键，避免以后加字段时留下幽灵值。
       */
      const setWindow = useCallback((index, value) => {
        const next = order.map((item, at) => {
          if (at !== index) return item
          const base = { provider: item.provider, model: item.model }
          if (item.reasoningEffort !== undefined) base.reasoningEffort = item.reasoningEffort
          if (value === '') return base
          return { ...base, contextWindow: value }
        })
        mutateOrder(next)
      }, [order, mutateOrder])

      /**
       * 给队列里某一项设置**并发上限**；`''` 表示不限制（默认）。
       *
       * 它是「这个上游同时收得下几个请求」，所以跟着候选一起走、跟着模板落盘；
       * 但**占用**只在宿主内存里，界面看到的实时占用来自 `GET /state` 的
       * `limits` 一栏。这里只管把这一个数字写回去。
       */
      const setLimit = useCallback((index, value) => {
        const next = order.map((item, at) => {
          if (at !== index) return item
          const base = { provider: item.provider, model: item.model }
          if (item.reasoningEffort !== undefined) base.reasoningEffort = item.reasoningEffort
          if (item.contextWindow !== undefined) base.contextWindow = item.contextWindow
          const text = String(value ?? '').trim()
          if (text === '') return base
          const number = Number(text)
          // 只接受正整数；别的一律当「没设」，免得半截输入（比如刚敲了一个 `-`）
          // 把整条队列写坏。
          if (!Number.isInteger(number) || number <= 0) return base
          return { ...base, concurrency: Math.min(number, maxConcurrency ?? 16) }
        })
        mutateOrder(next)
      }, [order, mutateOrder, maxConcurrency])

      /**
       * 把搜索框里那一行加进队列。
       *
       * 行是 `provider\0model`（`keyOf` 的老口径），加完就清掉搜索框 —— 加完
       * 一行接着找下一行是最常见的动作，留着旧关键字只会挡住别的候选。
       */
      const add = useCallback((key) => {
        if (typeof key !== 'string' || key === '') return
        const at = key.indexOf('\u0000')
        if (at < 0) return
        const provider = key.slice(0, at)
        const model = key.slice(at + 1)
        setAddQuery('')
        mutateOrder([...order, { provider, model }])
      }, [order, mutateOrder])

      /** 切到另一个模板编辑。只是界面状态，不影响任何会话实际用哪条队列。 */
      const selectTemplate = useCallback((id) => {
        if (id === settings?.editedTemplate) return
        void run('/settings', { editedTemplate: id })
      }, [settings, run])

      const renameTemplate = useCallback((id, name) => {
        const trimmed = String(name ?? '').trim().slice(0, MAX_TEMPLATE_NAME)
        const hit = templates.find((template) => template.id === id)
        if (hit === undefined || trimmed === '' || trimmed === hit.name) return
        void run('/settings', {
          templates: templates.map((template) => (template.id === id ? { ...template, name: trimmed } : template)),
        })
      }, [templates, run])

      /**
       * 新建一个空队列模板。
       *
       * id 在浏览器这边生成、宿主只校验字符集与唯一性：用时间戳后缀是为了
       * 同一个页面连点两次也能拿到两个不同的 id。
       */
      const createTemplate = useCallback(() => {
        const id = `t${Date.now().toString(36)}`
        const name = `${t('templateNewName')} ${templates.length + 1}`
        void run('/settings', { templates: [...templates, { id, name, order: [] }], editedTemplate: id })
      }, [templates, run, t])

      /** 删掉一个模板。最后一个不给删：这条路由总得有一条队列兜底。 */
      const deleteTemplate = useCallback((id) => {
        if (templates.length <= 1) return
        const next = templates.filter((template) => template.id !== id)
        void run('/settings', { templates: next, editedTemplate: next[0].id })
      }, [templates, run])

      /**
       * 被隐藏的路由（`hiddenProviders`）。
       *
       * 这一栏不是可有可无的装饰：`hiddenProviders` 会把整个 provider 从清单里
       * 拿掉，而它原先只有配置文件里有，界面上看不见。用户遇到「模板里加不了
       * qoder 的模型」时，屏幕上没有任何线索指向这里。
       */
      const hiddenProviders = useMemo(
        () => (state?.catalogProviders ?? []).filter((row) => row.hidden === true),
        [state],
      )

      const restoreProvider = useCallback((id) => {
        const current = Array.isArray(settings?.hiddenProviders) ? settings.hiddenProviders : []
        const next = current.filter((row) => row !== id)
        // 藏起来的路由本来就不在清单里，恢复之后得重新扫一遍才能看到它的模型。
        void run('/settings', { hiddenProviders: next }).then(() => load(true))
      }, [settings, run, load])

      /**
       * 把所有模板导成一个 JSON 文件下载下来。
       *
       * 只带模板本身（名字 + 队列），不带任何设置项：这份东西是拿来备份队列、
       * 或者发给别人复刻一条队列的，掺进 `hiddenProviders`、重置时刻这些本机
       * 偏好，导入到别人机器上就成了「顺手改了他的设置」。
       */
      const exportAll = useCallback(() => {
        const payload = JSON.stringify({
          plugin: 'dsh-model-failover',
          version: 1,
          templates: templates.map((template) => ({
            name: template.name,
            order: template.order.map((item) => (
              item.reasoningEffort === undefined
                ? { provider: item.provider, model: item.model }
                : { provider: item.provider, model: item.model, reasoningEffort: item.reasoningEffort }
            )),
          })),
        }, null, 2)
        const stamp = new Date().toISOString().slice(0, 10)
        const saved = saveText(`dsh-model-failover-${stamp}.json`, payload)
        setImportNote(saved ? t('exportDone') : t('exportFailed'))
      }, [templates, t])

      /**
       * 把选中的文件里的模板追加到末尾。
       *
       * 追加而不是替换：导入的语义是「把别人的队列搬过来」，不是「覆盖我现在的」。
       * id 一律在本地重新生成，名字撞了就加 `(1)` —— 导出的 JSON 里没有 id，正是
       * 为了让同一份文件能导进任意一台机器而不打架。
       */
      const importFile = useCallback(async (file) => {
        if (file === undefined || file === null) return
        let text = ''
        try {
          text = await file.text()
        } catch (failure) {
          setImportNote(t('importReadFailed', { message: String(failure?.message ?? failure) }))
          return
        }
        let parsed
        try {
          parsed = JSON.parse(text)
        } catch (failure) {
          setImportNote(t('importBad', { message: String(failure?.message ?? failure) }))
          return
        }
        const incoming = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.templates) ? parsed.templates : [])
        const cleaned = []
        for (const row of incoming) {
          if (row === null || typeof row !== 'object') continue
          const name = String(row.name ?? '').trim().slice(0, MAX_TEMPLATE_NAME)
          if (name === '') continue
          const order = []
          for (const item of Array.isArray(row.order) ? row.order : []) {
            const provider = String(item?.provider ?? '')
            const model = String(item?.model ?? '')
            if (provider === '' || model === '') continue
            const effort = typeof item?.reasoningEffort === 'string' && item.reasoningEffort !== ''
              ? item.reasoningEffort
              : undefined
            order.push(effort === undefined ? { provider, model } : { provider, model, reasoningEffort: effort })
          }
          cleaned.push({ name, order })
        }
        if (cleaned.length === 0) { setImportNote(t('importNothing')); return }
        // 名字撞了就加 (1)、(2)……：只跟名字较劲，不合并、不改动已有的那些。
        const taken = new Set(templates.map((template) => template.name))
        const stamp = Date.now().toString(36)
        const added = cleaned.map((row, index) => {
          let name = row.name
          if (taken.has(name)) {
            const suffix = ' (1)'
            const base = row.name.slice(0, MAX_TEMPLATE_NAME - suffix.length)
            name = `${base}${suffix}`
            let serial = 2
            while (taken.has(name)) {
              const next = ` (${serial})`
              name = `${row.name.slice(0, MAX_TEMPLATE_NAME - next.length)}${next}`
              serial += 1
            }
          }
          taken.add(name)
          return { id: `i${stamp}${index}`, name, order: row.order }
        })
        const next = [...templates, ...added]
        void run('/settings', { templates: next, editedTemplate: added[0].id }).then(() => {
          setImportNote(t('importDone', { count: added.length }))
        })
      }, [templates, run, t])

      /**
       * 把一个模板里的模型挨个试一遍连接。
       *
       * 结果画在下面那张队列卡里，所以先把这张模板切到眼前 —— 不然点了「测试」
       * 却什么都看不见，只会让人以为按钮坏了。
       *
       * 真正的探测在模块级的 `probeItems` 里跑：这个面板随时可能被关掉（切去
       * 看会话、去改别的设置），探测不该跟着一起作废 —— 回来时接着看结果。
       */
      const probeTemplate = useCallback(async (template) => {
        const items = Array.isArray(template?.order) ? [...template.order] : []
        if (items.length === 0) return
        if (template.id !== settings?.editedTemplate) selectTemplate(template.id)
        await probeItems(template.id, items)
      }, [settings, selectTemplate])

      /**
       * 正在测哪个模板（空串 = 没有在测）。
       *
       * 从台账读而不是自己记：切走再回来，那一批可能还在跑，这颗按钮得照样
       * 显示「测试中…」并保持灰着，不然用户会以为可以再点一次、白白重探一遍。
       */
      const probingId = useMemo(
        () => templates.find((template) => probeStore.isTesting(template.id))?.id ?? '',
        // `probeTick` 挂在 deps 上是刻意的：台账换了内容，这里要重算一次。
        [templates, probeTick],
      )

      /**
       * 「账单记在谁名下」这一项的实况。
       *
       * 宿主在 `/state` 里自报接管状态（`billing`），这里只负责翻译成人话。三种
       * 情况都要能一眼看出来：
       *   · 没接上桥（`attached === false`）—— 账一定还记在路由名下；
       *   · 接上了、也真的落过账 —— 正常；
       *   · 接上了，但这一进程里所有路由名调用一次都没落到真实模型名下 —— 最阴的
       *     一种：开关是开的、状态是「已接管」，账单却整片记在「模型接力」名下。
       */
      const billingNote = () => {
        const billing = state?.billing
        // 关掉这一项时不必解释什么：账本来就该记在路由名下。
        if (settings?.billByRealModel === false || billing === undefined || billing === null) return null
        const routed = Number(billing.routed) || 0
        const billed = Number(billing.billed) || 0
        const attached = billing.attached === true
        const stuck = attached && routed > 0 && billed === 0
        const badge = h('span', {
          className: `mf-badge ${attached ? 'mf-ok' : 'mf-bad'}`,
          'data-role': 'billing-state',
        }, attached ? t('billAttached') : t('billDetached'))
        const said = attached
          ? [t('billSummary', { routed, billed }), stuck ? t('billStuck') : ''].filter(Boolean).join(' ')
          : t('billWaiting')
        /**
         * 账单和费用卡是两条互不相干的路：账单走计费桥的 `createScope`，费用卡走
         * 会话事件流里 `assistant/message` 的 `source`。桥接好了而卡片上还是路由名
         * 是可能的（而且正是用户报的那个症状），所以两件事分开写、各自带状态。
         */
        const labels = state?.labels
        const labelRow = labels === undefined || labels === null ? null : (() => {
          const on = labels.attached === true
          const seen = Number(labels.relabeled) || 0
          const badge2 = h('span', {
            className: `mf-badge ${on ? 'mf-ok' : 'mf-bad'}`,
            'data-role': 'label-state',
          }, on ? t('labelAttached') : t('labelDetached'))
          // 接上了就报个数 —— 「接管了但一条都没换过」和「真的在换」一眼能分开。
          const said2 = on
            ? [t('labelSummary'), seen > 0 ? t('labelCount', { count: seen }) : ''].filter(Boolean).join(' ')
            : t('labelWaiting')
          return div({ className: 'mf-opt', 'data-role': 'label-note' },
            div({ className: 'mf-opt-main' },
              div(null, badge2, span({
                className: 'mf-note',
                style: { marginLeft: '8px' },
              }, said2)),
            ),
          )
        })()
        return div(null,
          div({ className: 'mf-opt', 'data-role': 'billing-note' },
            div({ className: 'mf-opt-main' },
              div(null, badge, span({ className: 'mf-note', style: { marginLeft: '8px' } }, said)),
            ),
          ),
          labelRow,
        )
      }

      /** 试连接结果的那颗小胶囊：文字与悬停说明。 */
      const probeText = (row) => (row.state === 'busy' ? t('probeBusy') : row.state === 'ok' ? t('probeOk') : t('probeBad'))
      const probeHint = (row) => {
        if (row.state === 'busy') return t('probeRunning')
        const said = row.state === 'ok'
          ? t('probeOkHint', { ms: row.ms ?? 0 })
          : (row.message === undefined || row.message === ''
              ? `${t('probeBadHint')} — ${row.code ?? 'UNKNOWN'}`
              : `${row.code ?? 'UNKNOWN'} — ${row.message}`)
        // 结论会一直留到刷新页面，所以得让人看得出它是几点测的 —— 半小时前
        // 的「通」和刚才的「通」，分量不一样。
        return Number.isFinite(row.at) ? `${said} · ${t('probeAged', { time: clock(row.at) })}` : said
      }

      /**
       * 「还要等 N 秒」——冷却剩多少。实现见顶层的 `coolingText()`：隔离队列页
       * 那颗黄胶囊也要说同一句话，两处必须是同一个口径。
       */
      const coolingText = (ms, held) => coolingLeftText(ms, held, t)

      /**
       * 队列里第一个真正能用的模型 —— 也就是下一个任务会从谁起头。
       *
       * 隔离的（今天不行）、限流冷却中的（还要等几十秒）和刚收工还在歇的
       * （并发收工冷却）都要跳过：三者都会被 `chain()` 滤掉，说「下一个从它
       * 开始」就是在骗人。
       */
      const startAt = useMemo(() => {
        if (order.length === 0) return undefined
        const usable = order.find((item) => {
          const key = keyOf(item.provider, item.model)
          return !quarantinedKeys.has(key) && !coolingLeft.has(key) && !restingLeft.has(key)
        })
        return usable ?? order[0]
      }, [order, quarantinedKeys, coolingLeft, restingLeft])

      const labelOf = useCallback((provider, model) => {
        const hit = (state?.catalog ?? []).find((row) => row.provider === provider && row.model === model)
        return hit === undefined ? `${provider} / ${model}` : hit.name
      }, [state])

      // 供事件文案使用的补充参数
      const now = state?.now ?? Date.now()

      const describeEvent = useCallback((event) => {
        const when = clock(event.at ?? now)
        const head = span({ className: 'mf-event-time' }, stamp(event.at ?? now))
        let body
        switch (event.kind) {
          case 'good':
            body = t('evGood', { provider: event.provider, model: event.model })
            break
          case 'quarantine':
            body = t('evQuarantine', { provider: event.provider, model: event.model, code: event.code ?? '?' })
            break
          case 'cooldown':
            body = t('evCooldown', {
              provider: event.provider,
              model: event.model,
              code: event.code ?? '?',
              sec: Math.max(1, Math.round((event.ms ?? 0) / 1000)),
            })
            break
          case 'rollover':
            body = t('evRollover', { hour: settings?.resetHour ?? 1, from: event.from ?? '?', to: event.to ?? '?' })
            break
          case 'reset':
            // 带会话号的是会话页那个「解除本会话隔离」，不带的是全局解除。
            body = typeof event.sessionId === 'string' && event.sessionId !== ''
              ? t('evResetSession', { count: event.cleared ?? 0, session: event.sessionId.slice(0, 8) })
              : t('evReset', { count: event.cleared ?? 0 })
            break
          case 'forget':
            body = t('evForget')
            break
          case 'forget-record':
            // 单独划掉一条：会话页上那颗叉叉。把「隔离」还是「已验证」说清楚，
            // 否则两条记录同一个模型名，事后分不出删的是哪一条。
            body = t('evForgetRecord', {
              provider: event.provider,
              model: event.model,
              record: t(event.record === 'good' ? 'evForgetRecordGood' : 'evForgetRecordQuarantine'),
            })
            break
          case 'auto-continue':
            body = t('evAutoContinue', { trigger: t(event.trigger === 'max-tokens' ? 'trigMaxTokens' : 'trigError') })
            break
          case 'auto-continue-skipped':
            body = t('evAutoContinueSkipped', { code: event.code ?? '?' })
            break
          case 'skip':
            // 用户自己在会话页按的那颗「跳过」。它和「隔离」是同一笔账、不同的
            // 起因，所以事件里得说清楚是**人**说的，不是上游报的错。
            body = t(event.live === true ? 'evSkipLive' : 'evSkip', {
              provider: event.provider,
              model: event.model,
            })
            break
          case 'ceiling-rotate':
            body = t('evCeilingRotate', {
              provider: event.provider,
              model: event.model,
              count: event.count ?? 0,
              to: event.to ?? '?',
            })
            break
          case 'ceiling-streak':
            // 和 `ceiling-rotate` 是同一件事的两面：那一行说「换成谁了」，
            // 这一行说「它为什么被挪走、并且今天不再回来」。用户看到隔离名单
            // 里多出一条时，翻日志能对上号。
            body = t('evCeilingStreak', {
              provider: event.provider,
              model: event.model,
              count: event.count ?? 0,
            })
            break
          case 'overflow-relay':
            // 上下文装不下：换了个窗口更大的接着写。它**不是**隔离，
            // 所以文案里不出现「隔离」两个字，免得用户以为这个模型坏了。
            body = t('evOverflowRelay', {
              provider: event.provider,
              model: event.model,
              to: event.to ?? '?',
            })
            break
          default:
            body = `${event.kind ?? '?'}`
        }
        return h('div', { className: 'mf-event', key: `${event.at}-${event.kind}-${event.provider ?? ''}-${event.model ?? ''}-${when}` },
          head,
          span(null, body),
        )
      }, [now, settings, t])

      if (state === null) {
        return div({ className: 'mf-root' },
          div({ className: 'mf-card' },
            error !== '' ? div({ className: 'mf-err' }, t('loadFailed', { message: error })) : div({ className: 'mf-note' }, t('busy')),
          ),
        )
      }

      return div({ className: 'mf-root' },
        div({ className: 'mf-note' }, t('intro')),

        error !== '' ? div({ className: 'mf-err' }, error) : null,

        // ── 今日状态 ────────────────────────────────────────────────────────
        div({ className: 'mf-card' },
          div({ className: 'mf-head' },
            div({ className: 'mf-title' }, t('status')),
            div({ className: 'mf-actions' },
              h('button', { type: 'button', className: 'mf-btn', disabled: busy, onClick: () => void run('/refresh', {}) }, busy ? t('scanning') : t('refresh')),
            ),
          ),
          div({ className: 'mf-grid' },
            div({ className: 'mf-kv' }, span({ className: 'mf-note' }, t('today')), h('b', null, state.day || t('none'))),
            div({ className: 'mf-kv' },
              span({ className: 'mf-note' }, t('nextReset')),
              h('b', null, `${remain(state.nextResetAt - Date.now(), t)}  ·  ${t('resetAt', { hour: settings.resetHour })}`),
            ),
            div({ className: 'mf-kv' },
              span({ className: 'mf-note' }, t('pickNow')),
              h('b', null, startAt === undefined ? t('none') : labelOf(startAt.provider, startAt.model)),
            ),
            div({ className: 'mf-kv' },
              span({ className: 'mf-note' }, t('quarantineCount')),
              // 跨会话、跨模板合计：设置页只报个数，明细在会话页那一栏。
              h('b', null, String(quarantineCount)),
            ),
          ),
          notice !== '' && error === '' ? div({ className: 'mf-note' }, notice) : null,
          // 重置时刻属于「今天怎么算」，跟上面的逻辑日、距重置是一回事，
          // 所以留在状态卡片里，不跟接力规则混在一起。
          div({ className: 'mf-opt' },
            div({ className: 'mf-opt-main' },
              div(null, t('optResetHour')),
              div({ className: 'mf-note' }, t('optResetHourHint')),
            ),
            h(NumberInput, {
              value: settings.resetHour,
              min: 0,
              max: 23,
              name: 'resetHour',
              disabled: busy,
              onCommit: (value) => { if (value !== settings.resetHour) void run('/settings', { resetHour: value }) },
            }),
            span({ className: 'mf-note' }, t('hourUnit')),
          ),
          (state.catalogErrors ?? []).length > 0
            ? div({ className: 'mf-err' }, t('catalogErrors', {
                count: (state.catalogErrors ?? []).length,
                detail: (state.catalogErrors ?? []).map((row) => `${row.provider || '?'}: ${row.message}`).join('; '),
              }))
            : null,
        ),

        // ── 队列模板 ────────────────────────────────────────────────────────
        // 每个模板在这条路由下就是一个「模型」：会话在模型选择器里挑中哪个
        // 模板，它就用哪条队列。设置页一次只编辑其中一个。
        Card({ title: t('templates') },
          div({ className: 'mf-note' }, t('templatesHint')),
          ...templates.map((template) => h(TemplateRow, {
            key: template.id,
            template,
            edited: template.id === editedTemplate?.id,
            busy,
            t,
            canDelete: templates.length > 1,
            onSelect: () => selectTemplate(template.id),
            onRename: (name) => renameTemplate(template.id, name),
            onDelete: () => deleteTemplate(template.id),
            onProbe: () => void probeTemplate(template),
            probing: probingId === template.id,
          })),
          div({ className: 'mf-add' },
            h('button', {
              type: 'button',
              className: 'mf-btn',
              'data-role': 'template-add',
              disabled: busy,
              onClick: createTemplate,
            }, t('templateAdd')),
            span({ className: 'mf-note' }, t('templateAddHint')),
          ),

          // ── 导出 / 导入 ────────────────────────────────────────────────────
          // 放在模板卡里，紧挨着它们描述的那些队列 —— 备份和搬迁是同一个
          // 动作的两半，拆到两个卡片里只会让人各找一半。
          //
          // 两颗按钮就是全部：导出一份文件、导入一份文件。不设粘贴框 ——
          // 一个要人先选中再复制的输入框，比一次系统文件对话框更容易出错。
          div({ className: 'mf-note' }, t('exportHint')),
          div({ className: 'mf-add' },
            h('button', {
              type: 'button',
              className: 'mf-btn',
              'data-role': 'template-export',
              disabled: busy || templates.length === 0,
              onClick: exportAll,
            }, t('exportTemplates')),
            // 原生 file input 改不了样式，由外面这个 label 当按钮用。
            h('label', { className: 'mf-btn mf-btn-file' },
              t('importTemplates'),
              h('input', {
                type: 'file',
                className: 'mf-file',
                accept: 'application/json,.json',
                'data-role': 'import-file',
                disabled: busy,
                onChange: (event) => {
                  const file = event?.target?.files?.[0]
                  // 同一个文件连选两次也要能触发：不清空 value 的话，
                  // 浏览器认为「值没变」，第二次选它不会再发 change 事件。
                  if (event?.target !== undefined) event.target.value = ''
                  void importFile(file)
                },
              }),
            ),
            importNote === '' ? null : span({ className: 'mf-note' }, importNote),
          ),
        ),

        // ── 优先级队列 ──────────────────────────────────────────────────────
        Card({ title: t('queueOf', { name: editedTemplate?.name ?? '' }) },
          div({ className: 'mf-note' }, t('queueHint')),
          ...order.map((item, index) => {
              const key = keyOf(item.provider, item.model)
              const hit = (state.catalog ?? []).find((row) => row.provider === item.provider && row.model === item.model)
              const tally = countsOf(key)
              const probeRow = probes[key]
              const className = [
                'mf-row',
                dragging.from === index ? 'mf-drag-src' : '',
                dragging.over === index && dragging.from !== index ? 'mf-drop' : '',
              ].filter((part) => part !== '').join(' ')
              return div({ className: 'mf-qrow', key },
                div({
                  className,
                  'data-role': 'queue-row',
                  'data-index': String(index),
                  // 整行都是把手 —— 用户就是要把「框框」拖着走。busy 时不给拖，
                  // 免得和正在提交的那次写回打架。
                  draggable: busy ? undefined : true,
                  // 右键弹「上下文窗口」小窗；再点一次同一行把它关掉。
                  onContextMenu: (event) => {
                    event?.preventDefault?.()
                    setWindowFor((previous) => (previous === index ? null : index))
                  },
                  onDragStart: (event) => {
                    // 从下拉框、按钮、输入框上按下时不算拖行：那几下是在操作控件。
                    const tag = String(event?.target?.tagName ?? '').toUpperCase()
                    if (tag === 'SELECT' || tag === 'BUTTON' || tag === 'INPUT' || tag === 'OPTION') {
                      event?.preventDefault?.()
                      return
                    }
                    dragFromRef.current = index
                    setDrag({ from: index, over: index })
                    if (event?.dataTransfer !== undefined) {
                      event.dataTransfer.effectAllowed = 'move'
                      // 有些浏览器非要有数据才肯开始拖；内容本身不用，索引在 ref 里。
                      event.dataTransfer.setData?.('text/plain', String(index))
                    }
                  },
                  onDragOver: (event) => {
                    if (dragFromRef.current < 0) return
                    // 不 preventDefault 浏览器就当这里不接受拖放，drop 根本不会来。
                    event?.preventDefault?.()
                    if (event?.dataTransfer !== undefined) event.dataTransfer.dropEffect = 'move'
                    setDrag((previous) => (previous === null || previous.over === index ? previous : { ...previous, over: index }))
                  },
                  onDragLeave: () => {
                    setDrag((previous) => (
                      previous === null || previous.over !== index ? previous : { ...previous, over: previous.from }
                    ))
                  },
                  onDrop: (event) => {
                    event?.preventDefault?.()
                    const from = dragFromRef.current
                    stopDrag()
                    reorder(from, index)
                  },
                  onDragEnd: stopDrag,
                },
                  span({ className: 'mf-idx', title: t('gripHint') }, String(index + 1)),
                  // 今天这个模型在全机器上失败了几次、成了几次。红的是失败、绿的是
                  // 成功 —— 它是**统计**，不是隔离状态：隔离按「会话 × 模板」算，
                  // 一行一个模型答不了「在我这个会话里能不能用」。
                  span({ className: 'mf-tally' },
                    span({ className: 'mf-fail', title: t('failCountHint') }, String(tally?.fail ?? 0)),
                    span({ className: 'mf-good', title: t('goodCountHint') }, String(tally?.ok ?? 0)),
                  ),
                  // 设了并发上限的候选才画：`用着几个/上限`。占满了就变红——那正是
                  // 它这一趟会被跳过的原因，得让用户看得见，否则「排第一却没人用」
                  // 看起来就像坏了。
                  (() => {
                    const cap = Number.isInteger(item.concurrency) ? item.concurrency : undefined
                    if (cap === undefined) return null
                    const used = limitInfo.get(key)?.used ?? 0
                    const full = used >= cap
                    return span({
                      className: full ? 'mf-cap mf-cap-full' : 'mf-cap',
                      'data-role': 'queue-cap',
                      title: full ? t('capFullHint') : t('capHint'),
                    }, t('capLabel', { used, cap }))
                  })(),
                  div({ className: 'mf-main' },
                    div({ className: 'mf-name' },
                      span({ className: 'mf-name-text' }, hit?.name ?? item.model),
                      // 试连接的结论紧跟在名字后面，一眼看清哪个通、哪个不通。
                      probeRow === undefined
                        ? null
                        : span({
                            className: `mf-probe mf-probe-${probeRow.state}`,
                            title: probeHint(probeRow),
                            'data-role': 'probe',
                          }, probeText(probeRow)),
                      // 被限流：只是让它歇一会儿，不是「今天不行」。跟隔离分开画，
                      // 否则用户会以为这个模型今天废了。
                      coolingLeft.has(key)
                        ? span({
                            className: 'mf-probe mf-probe-busy',
                            title: coolingHeld.has(key) ? t('coolingHeldHint') : t('coolingHint'),
                            'data-role': 'cooling',
                          }, coolingText(coolingLeft.get(key), coolingHeld.has(key)))
                        : null,
                      // 刚收工、还在并发冷却里：跟限流冷却画同一种「忙」标签，
                      // 但文案要说清楚是**我们**让它歇的，不是上游顶回来的。
                      restingLeft.has(key)
                        ? span({
                            className: 'mf-probe mf-probe-busy',
                            title: t('limitCoolingHint'),
                            'data-role': 'limit-cooling',
                          }, t('limitCooling', {
                            n: Math.max(1, Math.ceil(restingLeft.get(key) / 1000)),
                          }))
                        : null,
                    ),
                    div({ className: 'mf-sub' }, `${hit?.providerName ?? item.provider} · ${item.model}`),
                  ),
                  // 并发上限：这个上游同时收得下几个请求。留空 = 不限制（默认），
                  // 填了就按会话占座位 —— 占满了别的会话会跳过它。所以它紧挨着
                  // 思考强度、跟这个候选自己的属性放在一起。
                  h('input', {
                    className: 'mf-input mf-limit',
                    type: 'number',
                    name: 'concurrency',
                    min: '1',
                    max: String(maxConcurrency ?? 16),
                    step: '1',
                    placeholder: t('limitPlaceholder'),
                    title: t('limitHint'),
                    'data-role': 'queue-limit',
                    value: item.concurrency === undefined ? '' : String(item.concurrency),
                    disabled: busy,
                    onChange: (event) => setLimit(index, event.target.value),
                  }),
                  // 思考强度：档位表来自模型自己（resolveModelInfo 的 reasoning），
                  // 所以画出来的就是用户在模型设置页直接选它时看到的那几档。
                  // 还没问到档位表时先给一个禁用态，不要凭空造几个档位出来。
                  hit === undefined || hit.effortsKnown !== true
                    ? h('select', { className: 'mf-effort', disabled: true, title: t('effortHint'), value: '' },
                        h('option', { value: '' }, t('effortUnknown')))
                    : (hit.efforts.length === 0
                        ? span({ className: 'mf-effort-none', title: t('effortHint') }, t('effortNone'))
                        : h('select', {
                            className: 'mf-effort',
                            title: t('effortHint'),
                            value: item.reasoningEffort ?? '',
                            disabled: busy,
                            onChange: (event) => setEffort(index, event.target.value),
                          },
                            h('option', { value: '' }, t('effortDefault')),
                            ...hit.efforts.map((effort) => h('option', { key: effort.id, value: effort.id },
                              effort.name,
                            )),
                          )),
                  div({ className: 'mf-actions' },
                    h('button', { type: 'button', className: 'mf-btn mf-icon', 'data-role': 'queue-remove', title: t('remove'), disabled: busy, onClick: () => removeAt(index) }, '✕'),
                  ),
                ),
                windowFor === index
                  ? h(WindowEditor, {
                      value: item.contextWindow === undefined ? '' : String(item.contextWindow),
                      own: hit?.contextWindow,
                      t,
                      busy,
                      onSave: (value) => setWindow(index, value),
                      onClose: () => setWindowFor(null),
                    })
                  : null,
              )
            }),
            order.length === 0 ? div({ className: 'mf-empty' }, t('queueEmpty')) : null,
            // 从「已接入的模型」里加人：一个搜索框 + 一份筛过的清单。
            //
            // 原来这里是个原生 `<select>`，模型一多（线上一条队列能扫出上百个
            // 候选）就只能靠滚动条一行行找，还得记住名字。改成搜索框之后，
            // 敲几个字就只剩几行，点一下那一行就进队列 —— 没有「先选中再按添加」
            // 这一层，因为那是同一个动作的两次点击。
            div({ className: 'mf-picker' },
              div({ className: 'mf-picker-search' },
                h('input', {
                  className: 'mf-input',
                  type: 'search',
                  'data-role': 'add-search',
                  placeholder: t('addSearch'),
                  value: addQuery,
                  disabled: busy || (state?.catalog ?? []).length === 0,
                  onChange: (event) => setAddQuery(event.target.value),
                  onKeyDown: (event) => {
                    // 回车加第一个：搜到只剩一行时，这是最短的路。
                    if (event.key === 'Enter' && available.length > 0) {
                      add(available[0].rows[0].key)
                      return
                    }
                    if (event.key === 'Escape') setAddQuery('')
                  },
                }),
                addQuery === ''
                  ? null
                  : h('button', {
                      type: 'button',
                      className: 'mf-btn mf-icon',
                      'data-role': 'add-search-clear',
                      title: t('addSearchClear'),
                      disabled: busy,
                      onClick: () => setAddQuery(''),
                    }, '✕'),
                availableCount === 0 ? null : span({ className: 'mf-picker-count' }, String(availableCount)),
              ),
              availableCount === 0
                ? div({ className: 'mf-empty', 'data-role': 'add-empty' },
                    (state?.catalog ?? []).length === 0
                      ? t('noModels')
                      // 目录里有东西、关键字也是空的，却一个都列不出来 —— 那只可能是
                      // 全都已经在队列里了。这时说「没有名字里带『』的模型」只会让人
                      // 以为搜索坏了。
                      : (addQuery.trim() === ''
                          ? t('addAllQueued')
                          : t('addNoMatch', { query: addQuery.trim() })))
                : div({ className: 'mf-picker-list', 'data-role': 'add-list' },
                    ...available.map((group) => div({ className: 'mf-picker-group', key: group.provider },
                      div({ className: 'mf-picker-provider' }, group.name === '' ? group.provider : group.name),
                      ...group.rows.map((row) => h('button', {
                        type: 'button',
                        className: 'mf-picker-item',
                        key: row.key,
                        'data-role': 'add-item',
                        'data-key': row.key,
                        title: `${row.label}  (${row.model})`,
                        disabled: busy,
                        onClick: () => add(row.key),
                      },
                        span({ className: 'mf-picker-name' }, row.label),
                        // 模型 id 跟名字常常不是一回事（名字是给人看的），
                        // 所以两个都摆出来 —— 搜索两样都能搜到。
                        row.label === row.model
                          ? null
                          : span({ className: 'mf-picker-id' }, row.model),
                      )),
                    )),
                  ),
            ),
            // 「加不了某个 provider 的模型」时，答案往往就在下面这一栏：整个
            // provider 被 hiddenProviders 藏了，清单里连一行都没有。放在下拉框
            // 正下方，是因为人正是在这里发现「怎么没有它」的。
            hiddenProviders.length === 0
              ? null
              : div({ className: 'mf-hidden' },
                  span({ className: 'mf-note' }, `${t('hiddenTitle')} — ${t('hiddenHint')}`),
                  ...hiddenProviders.map((row) => div({ className: 'mf-hidden-item', key: row.id },
                    span(null, row.name === '' ? row.id : `${row.name} (${row.id})`),
                    h('button', {
                      type: 'button',
                      className: 'mf-btn',
                      'data-role': 'hidden-restore',
                      'data-provider': row.id,
                      disabled: busy,
                      onClick: () => restoreProvider(row.id),
                    }, t('hiddenShow')),
                  )),
                ),
        ),

        // 这里原来有一张「今日隔离名单」卡片，已经删掉：隔离是按「会话 × 模板」
        // 算的，一页全局表格既说不清是谁撞的墙，也容易让人以为解除了就全局生效。
        // 明细改在会话页顶部的「隔离队列」一栏，那里能就地解除当前会话。

        // ── 模型异常 ────────────────────────────────────────────────────────
        Card({ title: t('relay') },
            div({ className: 'mf-note' }, t('relayHint')),
            h(ToggleRow, {
              label: t('optEnabled'),
              hint: t('optEnabledHint'),
              checked: settings.enabled !== false,
              disabled: busy,
              onChange: (value) => void run('/settings', { enabled: value }),
            }),
            div({ className: 'mf-opt' },
              div({ className: 'mf-opt-main' },
                div(null, t('optSameModelRetries')),
                div({ className: 'mf-note' }, t('optSameModelRetriesHint')),
              ),
              h(NumberInput, {
                value: settings.sameModelRetries ?? 2,
                min: 0,
                max: MAX_SAME_MODEL_RETRIES,
                name: 'sameModelRetries',
                disabled: busy || settings.enabled === false,
                onCommit: (value) => { if (value !== settings.sameModelRetries) void run('/settings', { sameModelRetries: value }) },
              }),
              span({ className: 'mf-note' }, t('optSameModelRetriesUnit')),
            ),
            div({ className: 'mf-opt' },
              div({ className: 'mf-opt-main' },
                div(null, t('optIdleTimeout')),
                div({ className: 'mf-note' }, t('optIdleTimeoutHint')),
              ),
              h(NumberInput, {
                value: settings.idleTimeoutSec ?? 120,
                min: 0,
                max: MAX_IDLE_TIMEOUT_SEC,
                name: 'idleTimeoutSec',
                disabled: busy || settings.enabled === false,
                onCommit: (value) => { if (value !== settings.idleTimeoutSec) void run('/settings', { idleTimeoutSec: value }) },
              }),
              span({ className: 'mf-note' }, t('optIdleTimeoutUnit')),
            ),
            div({ className: 'mf-opt' },
              div({ className: 'mf-opt-main' },
                div(null, t('optCooldown')),
                div({ className: 'mf-note' }, t('optCooldownHint')),
              ),
              h(NumberInput, {
                value: settings.cooldownSec ?? 60,
                min: 0,
                max: MAX_COOLDOWN_SEC,
                name: 'cooldownSec',
                disabled: busy || settings.enabled === false,
                onCommit: (value) => { if (value !== settings.cooldownSec) void run('/settings', { cooldownSec: value }) },
              }),
              span({ className: 'mf-note' }, t('optCooldownUnit')),
            ),
            // 并发上限的收工冷却：只跟在「填了并发上限」的候选后面，所以紧挨着
            // 限流冷却那一行 —— 两者都是「先绕开它一会儿」，但一个是被上游限流，
            // 一个是自己刚收工。
            div({ className: 'mf-opt' },
              div({ className: 'mf-opt-main' },
                div(null, t('optLimitCooldown')),
                div({ className: 'mf-note' }, t('optLimitCooldownHint')),
              ),
              h(NumberInput, {
                value: settings.limitCooldownSec ?? 5,
                min: 0,
                max: MAX_LIMIT_COOLDOWN_SEC,
                name: 'limitCooldownSec',
                disabled: busy || settings.enabled === false,
                onCommit: (value) => {
                  if (value !== settings.limitCooldownSec) void run('/settings', { limitCooldownSec: value })
                },
              }),
              span({ className: 'mf-note' }, t('optLimitCooldownUnit')),
            ),
            // 计费归属：它是「这条路由在账单上叫什么名字」的开关，跟限流/隔离一样
            // 属于「模型出了状况时怎么办」这一组，所以摆在模型异常卡片里。
            h(ToggleRow, {
              label: t('optBillRealModel'),
              hint: t('optBillRealModelHint'),
              checked: settings.billByRealModel !== false,
              disabled: busy,
              onChange: (value) => void run('/settings', { billByRealModel: value }),
            }),
            // 这一项以前是「打开就以为好了」：桥没接上时界面没有任何迹象，只有
            // 翻账本才会发现整天都记在路由名下。所以把宿主自报的接管状态直接摆在
            // 开关下面 —— 接上了、还没接上、接上了却一次都没落账，三种都看得见。
            billingNote(),
            h(ToggleRow, {
              label: t('optAllQuarantined'),
              hint: t('optAllQuarantinedHint'),
              checked: settings.retryWhenAllQuarantined !== false,
              disabled: busy,
              onChange: (value) => void run('/settings', { retryWhenAllQuarantined: value }),
            }),
        ),

        // ── DSH 异常 ────────────────────────────────────────────────────────
        Card({ title: t('auto') },
          h(ToggleRow, {
            label: t('optAutoContinue'),
            hint: t('optAutoContinueHint'),
            checked: settings.autoContinue !== false,
            disabled: busy,
            onChange: (value) => void run('/settings', { autoContinue: value }),
          }),
          h(ToggleRow, {
            label: t('optAutoOnFailure'),
            checked: settings.autoContinueOnFailure !== false,
            disabled: busy || settings.autoContinue === false,
            onChange: (value) => void run('/settings', { autoContinueOnFailure: value }),
          }),
          // 失败与撞上限两个上限分开摆、分开算 —— 它们的次数不该互相吃掉。
          div({ className: 'mf-opt' },
            div({ className: 'mf-opt-main' },
              div(null, t('optFailureLimit')),
              div({ className: 'mf-note' }, t('optFailureLimitHint')),
            ),
            h(NumberInput, {
              value: settings.autoContinueFailureLimit,
              min: 1,
              name: 'failureLimit',
              disabled: busy || settings.autoContinue === false || settings.autoContinueOnFailure === false,
              onCommit: (value) => { if (value !== settings.autoContinueFailureLimit) void run('/settings', { autoContinueFailureLimit: value }) },
            }),
            span({ className: 'mf-note' }, t('times')),
          ),
          h(ToggleRow, {
            label: t('optAutoOnMaxTokens'),
            checked: settings.autoContinueOnMaxTokens !== false,
            disabled: busy || settings.autoContinue === false,
            onChange: (value) => void run('/settings', { autoContinueOnMaxTokens: value }),
          }),
          div({ className: 'mf-opt' },
            div({ className: 'mf-opt-main' },
              div(null, t('optMaxTokensLimit')),
              div({ className: 'mf-note' }, t('optMaxTokensLimitHint')),
            ),
            h(NumberInput, {
              value: settings.autoContinueMaxTokensLimit,
              min: 1,
              name: 'maxTokensLimit',
              disabled: busy || settings.autoContinue === false || settings.autoContinueOnMaxTokens === false,
              onCommit: (value) => { if (value !== settings.autoContinueMaxTokensLimit) void run('/settings', { autoContinueMaxTokensLimit: value }) },
            }),
            span({ className: 'mf-note' }, t('times')),
          ),
          div({ className: 'mf-opt' },
            div({ className: 'mf-opt-main' },
              div(null, t('optContinueDelay')),
              div({ className: 'mf-note' }, t('optContinueDelayHint')),
            ),
            h(NumberInput, {
              value: settings.continueDelaySec,
              min: 0,
              max: 300,
              name: 'continueDelay',
              disabled: busy || settings.autoContinue === false,
              onCommit: (value) => { if (value !== settings.continueDelaySec) void run('/settings', { continueDelaySec: value }) },
            }),
            span({ className: 'mf-note' }, t('optContinueDelayUnit')),
          ),
        ),

        // ── 外观 ────────────────────────────────────────────────────────────
        Card({ title: t('appearance') },
          div({ className: 'mf-note' }, t('appearanceHint')),
          h(ToggleRow, {
            label: t('optShowSubagents'),
            hint: t('optShowSubagentsHint'),
            checked: settings.showSubagentSessions === true,
            disabled: busy,
            onChange: (value) => void run('/settings', { showSubagentSessions: value }),
          }),
          h(ToggleRow, {
            label: t('optShowForeign'),
            hint: t('optShowForeignHint'),
            checked: settings.showForeignSessions !== false,
            disabled: busy,
            onChange: (value) => void run('/settings', { showForeignSessions: value }),
          }),
        ),

        // ── 事件日志 ────────────────────────────────────────────────────────
        Card({
          title: t('events'),
          extra: h('button', {
            type: 'button',
            className: 'mf-btn',
            disabled: busy || (state.events ?? []).length === 0,
            onClick: () => void run('/log/clear', {}),
          }, t('clearLog')),
        },
          (state.events ?? []).length === 0
            ? div({ className: 'mf-empty' }, t('eventsEmpty'))
            : div({ className: 'mf-events' }, ...(state.events ?? []).map(describeEvent)),
          // 日志自己的开关放在日志卡片里，别混进接力规则。
          h(ToggleRow, {
            label: t('optKeepLog'),
            hint: t('optKeepLogHint'),
            checked: settings.keepEventLog !== false,
            disabled: busy,
            onChange: (value) => void run('/settings', { keepEventLog: value }),
          }),
          div({ className: 'mf-opt' },
            div({ className: 'mf-opt-main' },
              div(null, t('optLogLimit')),
              div({ className: 'mf-note' }, t('optLogLimitHint')),
            ),
            h(NumberInput, {
              value: settings.eventLogLimit,
              min: 1,
              max: 2000,
              name: 'eventLogLimit',
              disabled: busy || settings.keepEventLog === false,
              onCommit: (value) => { if (value !== settings.eventLogLimit) void run('/settings', { eventLogLimit: value }) },
            }),
            span({ className: 'mf-note' }, t('count')),
          ),
          div({ className: 'mf-note' }, `${t('dataDir')}：${state.dataDir ?? '?'}`),
          div({ className: 'mf-note' }, `${t('route')}：${state.route?.label ?? ROUTE} · ${t('routeTemplates', { count: templates.length })}`),
        ),
      )
    }

    /**
     * 只在失焦/回车时提交的数字输入，并对上下界做夹取。
     *
     * `name` 只落成 `data-name`，给测试和排查用：同一张卡片里不止一个数字框，
     * 光靠上下界认不出是哪一个。`max` 可以不给 —— 那表示这一项没有上限
     * （比如「继续」的次数上限，想填多少填多少）。
     */
    function NumberInput({ value, min, max, name, disabled, onCommit }) {
      const [draft, setDraft] = useState(String(value))
      useEffect(() => { setDraft(String(value)) }, [value])
      const commit = () => {
        const parsed = Number.parseInt(draft, 10)
        if (!Number.isInteger(parsed)) { setDraft(String(value)); return }
        const clamped = max === undefined ? Math.max(min, parsed) : Math.min(max, Math.max(min, parsed))
        setDraft(String(clamped))
        onCommit(clamped)
      }
      return h('input', {
        className: 'mf-num',
        type: 'number',
        min,
        max,
        'data-name': name,
        value: draft,
        disabled,
        onChange: (event) => setDraft(event.target.value),
        onBlur: commit,
        onKeyDown: (event) => { if (event.key === 'Enter') event.currentTarget.blur() },
      })
    }

    /**
     * 队列行右键弹出来的「上下文窗口」小窗。
     *
     * 显示这个模型当前的上下文窗口（覆盖值优先，否则模型自己的），以及宿主
     * 默认的压缩触发点（窗口 × 0.8）；下面就是编辑器：改覆盖值、或清掉覆盖
     * 回到模型自己的窗口。宿主设置页的「模型 → 高级」里也能改模型自己的
     * 窗口，但那条路由（模型接力）的窗口是插件对外声明的，所以覆盖值放这里。
     */
    function WindowEditor({ value, own, t, busy, onSave, onClose }) {
      const [draft, setDraft] = useState(value === '' ? '' : String(value))
      const effective = draft === '' ? own : Number(draft)
      const submit = () => {
        const trimmed = String(draft ?? '').trim()
        if (trimmed === '') { onSave(''); return }
        const n = Number(trimmed)
        // 非法输入（负数、小数、NaN）不提交也不关窗，让用户自己改。
        if (!Number.isInteger(n) || n <= 0) return
        onSave(n)
      }
      return div({ className: 'mf-window', 'data-role': 'queue-window' },
        div({ className: 'mf-window-row' },
          span({ className: 'mf-window-label' }, t('windowSize')),
          span({ className: 'mf-window-value', 'data-role': 'window-value' }, formatWindow(effective)),
        ),
        div({ className: 'mf-window-row' },
          span({ className: 'mf-window-label' }, t('windowCompressAt')),
          span({ className: 'mf-window-value' },
            effective === undefined ? t('windowUnknown') : formatWindow(Math.floor(effective * 0.8))),
        ),
        div({ className: 'mf-window-edit' },
          h('input', {
            type: 'number',
            className: 'mf-num',
            min: '1',
            step: '1024',
            'data-role': 'window-input',
            value: draft,
            disabled: busy,
            placeholder: t('windowPlaceholder'),
            onChange: (event) => setDraft(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') submit() },
          }),
          h('button', { type: 'button', className: 'mf-btn', 'data-role': 'window-save', disabled: busy, onClick: submit }, t('windowSave')),
          h('button', { type: 'button', className: 'mf-btn', 'data-role': 'window-clear', disabled: busy, onClick: () => { setDraft(''); onSave('') } }, t('windowClear')),
          h('button', { type: 'button', className: 'mf-btn mf-icon', 'data-role': 'window-close', title: t('close'), onClick: onClose }, '✕'),
        ),
        div({ className: 'mf-note' }, t('windowHint')),
      )
    }

    /**
     * 模板列表里的一行：改名、切成正在编辑、删掉。
     *
     * 名字用「失焦/回车才提交」的输入框，而不是每敲一个字就发一次请求 ——
     * 一个名字要打十几次键盘，那样就是十几次往返，而且每次都会把正在编辑的
     * 模板重置一遍。
     */
    function TemplateRow({ template, edited, busy, t, canDelete, onSelect, onRename, onDelete, onProbe, probing }) {
      const [draft, setDraft] = useState(template.name)
      /**
       * 删模板要二次确认。
       *
       * 删掉一条模板就是删掉一整条队列（十几个模型、连带每行的思考强度），
       * 而那颗 ✕ 和旁边的「编辑」「测试连接」长得一样、挨得也近，误点一次
       * 就得重排。确认块就长在这一行下面，视线不用离开。
       */
      const [confirming, setConfirming] = useState(false)
      useEffect(() => { setDraft(template.name) }, [template.name])
      // 换到别的模板、或者这一行不再可删时，把确认块收回去 —— 免得留着
      // 一个针对旧数据的「删掉」按钮在那儿等人再点一次。
      useEffect(() => { if (!canDelete) setConfirming(false) }, [canDelete])
      const commit = () => {
        const trimmed = draft.trim().slice(0, MAX_TEMPLATE_NAME)
        if (trimmed === '') { setDraft(template.name); return }
        setDraft(trimmed)
        onRename(trimmed)
      }
      const row = div({ className: edited ? 'mf-row mf-row-on' : 'mf-row' },
        div({ className: 'mf-main' },
          h('input', {
            className: 'mf-text',
            type: 'text',
            value: draft,
            maxLength: MAX_TEMPLATE_NAME,
            disabled: busy,
            'data-name': 'templateName',
            'aria-label': t('templateName'),
            onChange: (event) => setDraft(event.target.value),
            onBlur: commit,
            onKeyDown: (event) => { if (event.key === 'Enter') event.currentTarget.blur() },
          }),
          div({ className: 'mf-sub' }, `${template.id} · ${t('templateCandidates', { count: template.order.length })}`),
        ),
        div({ className: 'mf-actions' },
          h('button', {
            type: 'button',
            className: 'mf-btn',
            'data-role': 'template-probe',
            title: t('templateProbeHint'),
            disabled: busy || probing || template.order.length === 0,
            onClick: onProbe,
          }, probing ? t('probeBusy') : t('templateProbe')),
          h('button', {
            type: 'button',
            className: 'mf-btn',
            'data-role': 'template-select',
            disabled: busy || edited,
            onClick: onSelect,
          }, edited ? t('templateEditing') : t('templateEdit')),
          h('button', {
            type: 'button',
            className: 'mf-btn mf-icon',
            'data-role': 'template-delete',
            title: t('templateDelete'),
            'aria-expanded': confirming ? 'true' : 'false',
            disabled: busy || !canDelete,
            onClick: () => setConfirming((value) => !value),
          }, '✕'),
        ),
      )
      if (!confirming) return row
      return div(null,
        row,
        div({ className: 'mf-confirm' },
          div(null, t('templateDeleteConfirm', { name: template.name, count: template.order.length })),
          div({ className: 'mf-confirm-row' },
            h('button', {
              type: 'button',
              className: 'mf-btn mf-danger',
              'data-role': 'template-delete-confirm',
              disabled: busy,
              onClick: () => { setConfirming(false); onDelete() },
            }, t('templateDeleteYes')),
            h('button', {
              type: 'button',
              className: 'mf-btn',
              'data-role': 'template-delete-cancel',
              disabled: busy,
              onClick: () => setConfirming(false),
            }, t('templateDeleteNo')),
          ),
        ),
      )
    }

    // ── 轮尾小字：接力插过手的那一轮，是谁在跑 ──────────────────────────────
    /**
     * 便签缓存（会话 → 这个会话最近的几条）。
     *
     * 一个会话里有几十条轮尾，它们各自只想知道「我这一轮是不是接力补出来的、
     * 是谁跑的」。所以按会话缓存、把同时挂载的那一批请求合并成一个，并且只在
     * 缓存里真的没有这一轮时才去问后端 —— 否则每挂一次轮尾就打一次接口。
     */
    const NOTE_TTL_MS = 3000
    const noteCache = new Map()

    function noteRow(sessionId) {
      let row = noteCache.get(sessionId)
      if (row === undefined) {
        row = { at: 0, rows: [], inflight: false, waiters: new Set() }
        noteCache.set(sessionId, row)
      }
      return row
    }

    /**
     * @param {string} sessionId
     * @param {boolean} force - 缓存里没有目标轮时置位，越过最短间隔问一次。
     */
    function ensureNotes(sessionId, force) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      const row = noteRow(sessionId)
      if (row.inflight) return
      if (force !== true && Date.now() - row.at < NOTE_TTL_MS) return
      row.inflight = true
      api(`/notes?sessionId=${encodeURIComponent(sessionId)}`)
        .then((payload) => {
          row.rows = Array.isArray(payload?.notes) ? payload.notes : []
        })
        .catch(() => {
          /* 便签纯装饰：后端没答上来时那一轮干脆不显示小字。 */
        })
        .finally(() => {
          row.at = Date.now()
          row.inflight = false
          const waiters = [...row.waiters]
          row.waiters.clear()
          for (const fn of waiters) fn()
        })
    }

    /** 这个会话的便签；后端答上来之后会自己重渲染一次。 */
    function useTurnNotes(sessionId, turn) {
      const [revision, setRevision] = useState(0)
      useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId === '') return undefined
        // 轮号不是数就根本渲染不出东西，连问都不必问。
        if (!Number.isFinite(turn)) return undefined
        const row = noteRow(sessionId)
        const bump = () => setRevision((value) => value + 1)
        row.waiters.add(bump)
        const known = row.rows.some((item) => item.turn === turn)
        ensureNotes(sessionId, !known)
        return () => {
          row.waiters.delete(bump)
        }
      }, [sessionId, turn])
      return useMemo(() => noteCache.get(sessionId)?.rows ?? [], [sessionId, revision])
    }

    /**
     * 轮尾小字。
     *
     * 只在接力插过手的那几轮出现：自动补发了「继续」的那一轮（这一轮是谁跑到
     * 半截的），以及补发出来的那一轮（换成了谁）。普通对话的轮尾一个字都不加。
     *
     * `turnTail` 是会话作用域的 list 插槽，绑定的 props 里有 `sessionId`（由
     * dsh-client-ui-session 的 scope 绑定注入）和 `turn`。
     */
    function RelayTail(props) {
      const { sessionId, turn } = props
      const t = props?.t
      const rows = useTurnNotes(sessionId, turn)
      if (!Number.isFinite(turn)) return null
      const hit = rows.find((row) => row.turn === turn)
      if (hit === undefined) return null
      const label = typeof hit.label === 'string' && hit.label !== ''
        ? hit.label
        : `${hit.provider} / ${hit.model}`
      return h('div', { className: 'mf-tail' }, t('tailModel', { label }))
    }

    // ── 会话页顶部的「隔离队列」一栏 ────────────────────────────────────────
    /**
     * 这一栏自己的刷新周期。
     *
     * 15000 是个折中：换模型、被隔离都是「几秒内就该看见」的事，但这一栏通常
     * 只是挂在那里没人看，问得太勤纯属浪费。手动点「刷新」随时能立刻拉一次。
     */
    const QV_POLL_MS = 15000
    /**
     * 有会话正在跑时的轮询间隔。
     *
     * 速度数字要「实时」，靠的就是这个：每一趟结束时宿主的累计值才跳一下，而
     * 一趟可能跑几十秒 —— 15 秒的间隔会让它看起来像回放。2 秒足够跟上，也不至于
     * 让这一栏变成一个请求放大器（闲下来立刻退回 15 秒）。
     */
    const QV_POLL_MS_ACTIVE = 2000

    /**
     * 某个模型的显示名。`/sessions` 已经把 `label` 拼好了，这里只兜底。
     */
    function sessionItemLabel(item) {
      if (typeof item?.label === 'string' && item.label !== '') return item.label
      if (typeof item?.provider === 'string' && typeof item?.model === 'string') {
        return `${item.provider} / ${item.model}`
      }
      return '?'
    }

    /**
     * 会话号**原样显示**。
     *
     * 早先这里截前 8 位，可会话号是 `session-<uuid>` 的形状 —— 前 8 位正好是
     * `session-` 这一截固定前缀，等于什么都没显示。要认哪个会话，就得看全。
     */
    function fullId(sessionId) {
      return String(sessionId ?? '')
    }

    /**
     * 把一趟的输出速度写成 `42.1 tok/s`。
     *
     * 口径照抄 dsh 自己那个「输出速度（TPS）」：先把每一趟的 `decodeTokens` 与
     * 「首字到结束」的毫秒数分别加起来，最后再除；显示上也一样 ——
     * **两位数以上取整，个位数保留一位小数**（官方 `formatTokensPerSecond` 就是
     * `>= 10 ? Math.round : toFixed(1)`）。个位数保留小数是因为「3.4 tok/s」和
     * 「3 tok/s」差的三分之一是能感觉到的，而「247.3」和「247」之间的零点三
     * 没有任何意义。
     *
     * 拿不到有效数字就返回 `undefined`，调用方据此什么都不画：宁可空着，也不
     * 让界面上出现 `NaN tok/s` 或者一个凭空的 `0.0`。
     */
    function speedText(speed) {
      const tokens = speed?.tokens
      const ms = speed?.ms
      if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return undefined
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return undefined
      const clamped = Math.max(0, tokens / (ms / 1000))
      if (!Number.isFinite(clamped)) return undefined
      return `${clamped >= 10 ? String(Math.round(clamped)) : clamped.toFixed(1)} tok/s`
    }

    /**
     * 把一段毫秒写成给人看的时长：`8.4s` / `42s` / `3m 07s` / `1h 12m`。
     *
     * 十秒以内留一位小数 —— 这一栏里最短的那些趟往往就几秒，抹成整数看不出
     * 「刚才那一趟是 2 秒还是 9 秒」。
     */
    function formatDuration(ms) {
      const safe = Number.isFinite(ms) && ms > 0 ? ms : 0
      if (safe < 10_000) return `${(safe / 1000).toFixed(1)}s`
      const total = Math.round(safe / 1000)
      if (total < 60) return `${total}s`
      const minutes = Math.floor(total / 60)
      const seconds = total % 60
      if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, '0')}s`
      return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
    }

    /**
     * 「还要等 N 秒」—— 限流冷却还剩多少。
     *
     * 超过一分钟就按分钟说：`还要等 2 分 10 秒` 比 `还要等 130 秒` 好读，而冷却
     * 最长也就一小时（设置里的上界）。
     *
     * 提成顶层函数是因为它有两处要用：设置页队列行上的那颗「忙」标签，以及隔离
     * 队列页「已验证」里那一颗被限流的黄胶囊的悬停提示 —— 两处必须同一口径，
     * 各写一份迟早会说出两个不同的剩余时间。
     */
    function coolingLeftText(ms, held, t) {
      if (held === true) return t('coolingHeld')
      const total = Math.max(0, Math.ceil((Number.isFinite(ms) ? ms : 0) / 1000))
      if (total < 60) return t('coolingSec', { n: total })
      const minutes = Math.floor(total / 60)
      const seconds = total % 60
      return seconds === 0
        ? t('coolingMin', { n: minutes })
        : t('coolingMinSec', { n: minutes, s: seconds })
    }

    /**
     * 限流倒计时：`0:45` / `2:05`。
     *
     * 只用数字和冒号，不带量词 —— 它每秒都在变，写成「还要 45 秒」会跟着字数
     * 一起抖；`2:05` 这种写法中英文都读得懂，也不必为两种语言各维护一套量词。
     * 上界是设置里的冷却上限（一小时），所以最多三段 `1:00:00`。
     *
     * 到点了但替它跑的那一趟还没收工，就换成一句短话：那时候再往下数就是撒谎 ——
     * 它等的不是时间，是这一趟结束。
     */
    function coolingCountdownText(ms, held, t) {
      if (held === true) return t('qvCoolHeld')
      const total = Math.max(0, Math.ceil((Number.isFinite(ms) ? ms : 0) / 1000))
      const pad = (value) => String(value).padStart(2, '0')
      const hours = Math.floor(total / 3600)
      const minutes = Math.floor(total / 60) % 60
      const seconds = total % 60
      return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`
    }

    /**
     * 限流那一格/那一颗胶囊的悬停：上游这次**到底说了什么**。
     *
     * 剩余时间已经铺在名字后面自己往下数了，悬停不必再重复一遍数字 —— 用户停在
     * 那儿想知道的正是「它为什么被限流」，也就是这次的报错原文。拿不到原文
     * （旧宿主不带 `message`）时退回一句总括，不能空着。
     */
    function coolingReasonText(cool, t) {
      const message = String(cool?.message ?? '').trim()
      return message === '' ? t('coolingHint') : message
    }

    /**
     * 一栏里的一行会话。
     *
     * `useSessions` 由宿主以标准 hook 属性注入（dsh-client-ui-session 的
     * `provideRoot({ hooks: { sessions: ctx.sessions.list } })`），拿它换会话标题；
     * 拿不到时退回会话号前缀 —— 这一栏是给人看「哪个会话出事了」，标题只是
     * 帮助识别，缺了也不能空白。
     */
    function SessionQueueRow({ row, mine, title, t, templateName, onClear, onForget, onSkip, busy, onCopyError, copiedKey, nowMs, cooling }) {
      const quarantined = row?.quarantined ?? []
      const good = row?.good ?? []
      const active = row?.active
      const activeTemplate = typeof active?.templateName === 'string' && active.templateName !== ''
        ? active.templateName
        : undefined
      /** 实时表里那个候选带的模板名（换人的瞬间和 active 会不一样）。 */
      const runningTemplate = typeof row?.running?.templateName === 'string' && row.running.templateName !== ''
        ? row.running.templateName
        : undefined
      /**
       * 这个会话这一轮挂在哪条模板上（收工之后 `active` 没了，模板还在）。
       *
       * 只用来决定隔离胶囊要不要补标模板名：同一条模板上的账不必重复说。
       */
      const sessionTemplateId = typeof row?.templateId === 'string' && row.templateId !== ''
        ? row.templateId
        : active?.templateId
      // 每个模型胶囊后面跟一个蓝色小框写它的输出速度 —— 已隔离和已验证都要，
      // 因为「它多快」和「它今天行不行」是两个独立的问题：一个被隔离的模型
      // 可能刚才还跑得飞快（只是最后撞了额度），而那正是值得知道的信息。
      const speedChip = (item) => {
        const text = speedText(item?.speed)
        if (text === undefined) return null
        const runs = Number.isInteger(item.speed.runs) && item.speed.runs > 1 ? item.speed.runs : undefined
        return span({
          className: 'mf-speed',
          title: runs === undefined
            ? t('qvSpeedHint', { tokens: item.speed.tokens, ms: Math.round(item.speed.ms) })
            : t('qvSpeedHintRuns', { tokens: item.speed.tokens, ms: Math.round(item.speed.ms), runs }),
        }, text)
      }

      // 此刻正在跑的那个。下面的时间小框要用它。
      const running = row?.running
      /**
       * 这一轮已经轮到它了，但请求还没上去（补发间隔 / 让前一格歇一会儿）。
       *
       * 与 `running` 的区别只在「上游有没有在吐字」，但这一点对用户很要紧：
       * 写「运行中」却半天没字，会被读成卡死；而写「正在换人」就说明白了。
       */
      const switching = running !== undefined && running.streaming === false
      /** 「当前」那一行报的是谁：正在跑的优先，没有就是上一趟跑过的。 */
      const currentItem = running ?? active

      /**
       * 这个模型此刻在不在限流冷却里（`key\0templateId` → 冷却那一行）。
       *
       * 「已验证」名单是**按会话 × 模板**记的，冷却表却是全机器一份（上游限流
       * 跟哪个会话撞的没关系）。所以这里只按模型 key 查，不看模板：一个模型被
       * 限流了，它在任何一条队列里都是「先绕开它一会儿」。
       */
      const coolingOf = (item) => {
        const key = typeof item?.key === 'string' ? item.key : keyOf(item?.provider, item?.model)
        return cooling?.get?.(key)
      }

      /**
       * 「这个模型被用了多久」。
       *
       * 口径与速度小框同源（都是从第一个 token 到收工的生成时长、跨趟累计），
       * 多出来的只有一种情况：**此刻正在跑的那一个**，它这一段还没结束，所以
       * 要把「已经跑了多久」加上去 —— 这就是「正在使用的模型的时间也要逐步增加
       * 显示」。加的那一段靠外面每秒跳一次的 `nowMs` 驱动。
       */
      const timeChip = (item) => {
        const mineRunning = running !== undefined
          && String(running.provider ?? '') === String(item?.provider ?? '')
          && String(running.model ?? '') === String(item?.model ?? '')
          && (running.templateId ?? undefined) === (item?.templateId ?? undefined)
        const base = Number.isFinite(item?.speed?.ms) && item.speed.ms > 0 ? item.speed.ms : 0
        // 换人之间的等待不算「用掉了多久」：这段时间没往上打请求，算进去会让
        // 用户以为这个模型很慢，其实是队列在等。
        const live = mineRunning && switching === false
          ? Math.max(0, Number(nowMs) - Number(running.at ?? nowMs))
          : 0
        const ms = base + live
        if (ms <= 0) return null
        return span({
          className: live > 0 ? 'mf-time mf-time-live' : 'mf-time',
          'data-role': 'usage-time',
          title: live > 0
            ? t('qvTimeLiveHint', { text: formatDuration(ms) })
            : t('qvTimeHint', { text: formatDuration(ms) }),
        }, formatDuration(ms))
      }
      /**
       * 一条记录左边那颗叉叉：把这一条从名单上单独划掉。
       *
       * 为什么要有它：那个「解除隔离」按钮是**整会话**范围的，而用户看着名单心疼
       * 的时候往往只想清掉其中一条（一个早就好了的模型还挂着早上那条额度报错）。
       * 划掉一条却说「全清了」，等于让人拿大锤敲钉子。
       *
       * 「已隔离」和「已验证」用的是同一个动作、两个 `kind`，因为它们其实是两份
       * 独立的名单（`health.js` 里 `quarantine` 与 `good` 两个字段），删一份不该
       * 顺手带走另一份。
       */
      const forgetButton = (item, kind) => h('button', {
        type: 'button',
        className: 'mf-qv-x',
        disabled: busy === true,
        title: kind === 'good' ? t('qvForgetGoodHint') : t('qvForgetQuarantineHint'),
        // 露出来的字只有一个 ✕，读屏软件念出来是「乘号」—— 给它一句人话。
        'aria-label': t('qvForgetHint'),
        onClick: (event) => {
          // 叉叉长在可右键复制的胶囊里：不拦一下，点它会把右键处理链也带起来。
          event?.preventDefault?.()
          event?.stopPropagation?.()
          onForget?.(item, kind)
        },
      }, t('qvForget'))

      return div({ className: mine ? 'mf-qv-session mf-mine' : 'mf-qv-session' },
        div({ className: 'mf-qv-top' },
          span({ className: 'mf-qv-title' }, title === undefined || title === '' ? t('qvUnnamed') : title),
          running === undefined
            ? null
            : span({
                className: switching ? 'mf-badge mf-swap' : 'mf-badge mf-run',
                'data-role': switching ? 'qv-switching' : 'qv-running',
                // 「正在换人」要能自己说清在等谁、为什么没有字、等了多久。
                title: switching
                  ? `${t('qvSwitchingHint', { label: sessionItemLabel(running) })}\n${t('qvSwitchingWait', {
                      text: formatDuration(Math.max(0, Number(nowMs) - Number(running.since ?? running.at ?? nowMs))),
                    })}`
                  : undefined,
              }, switching ? t('qvSwitching') : t('qvRunning')),
          mine ? span({ className: 'mf-badge mf-ok' }, t('qvCurrent')) : null,
          span({ className: 'mf-qv-id' }, fullId(row?.sessionId)),
          // 解除按钮就在这一行上：解哪个会话的隔离，按钮长在哪个会话上最没歧义。
          // 没有隔离就点不动 —— 灰着比按下去什么也不发生更好懂。
          h('button', {
            type: 'button',
            className: 'mf-btn mf-qv-clear',
            disabled: busy || quarantined.length === 0,
            title: t('qvClearHint'),
            onClick: () => onClear?.(row?.sessionId ?? ''),
          }, t('qvClear')),
        ),
        div({ className: 'mf-qv-line' },
          span({ className: 'mf-qv-label' }, t('qvActive')),
          // 模板名跟着模型一起报：同一个模型可能同时挂在好几条模板的队列里，
          // 只说模型名答不了「这个会话现在跑的是哪条队列」。
          //
          // 正在跑的时候以**实时表**为准，不以「上一趟跑的是谁」为准：换人的那一
          // 瞬间两者不一样，而用户此刻要看的恰恰是「现在是谁在读上下文」。
          span({ className: 'mf-qv-value' }, running !== undefined
            ? `${sessionItemLabel(running)}${runningTemplate === undefined ? '' : ` · ${t('qvTemplate', { name: runningTemplate })}`}`
            : (active === undefined
                ? t('none')
                : `${sessionItemLabel(active)}${activeTemplate === undefined ? '' : ` · ${t('qvTemplate', { name: activeTemplate })}`}`)),
          // 「当前」这一行也要有时间：正在跑的那一个只在实时表里，未必同时出现在
          // 下面「已验证」的名单里 —— 漏了这里，用户就看不到它逐秒往上涨。
          currentItem === undefined ? null : timeChip(currentItem),
          // 「跳过」：把它写进今天的隔离名单，接力接着往下走。
          //
          // 为什么值得一颗按钮：等一个半天不吐字的模型自己超时，少说两分钟；
          // 而用户往往一眼就知道「这个今天不行」。早先唯一的出路是等它报错，
          // 或者去隔离名单上手工划 —— 前者是干等，后者是事后。
          //
          // 它**不是**「停止」：停止是这一轮不要了；跳过是这一轮换个人接着做。
          // 所以按钮上写的不是「停」，点了也不该把已经吐出来的东西丢掉 ——
          // 宿主那边等这一趟让位之后，队列会接着跑下一个候选。
          currentItem === undefined
            ? null
            : h('button', {
                type: 'button',
                className: 'mf-btn mf-qv-skip',
                disabled: busy === true,
                title: t('qvSkipHint', { label: sessionItemLabel(currentItem) }),
                'data-role': 'qv-skip',
                onClick: (event) => {
                  event?.preventDefault?.()
                  event?.stopPropagation?.()
                  onSkip?.(currentItem, row?.sessionId ?? '')
                },
              }, t('qvSkip')),
        ),
        div({ className: 'mf-qv-line' },
          span({ className: 'mf-qv-label' }, t('qvQuarantined')),
          quarantined.length === 0
            ? span({ className: 'mf-qv-value' }, t('qvNoProblem'))
            : div({ className: 'mf-qv-list' },
                ...quarantined.map((item) => {
                  const chipKey = `${item.key ?? ''}\u0000${item.templateId ?? ''}`
                  const copied = copiedKey !== undefined && copiedKey === chipKey
                  return h('span', {
                    className: 'mf-qv-item mf-bad mf-copyable',
                    key: chipKey,
                    // 悬停给全文（正文动辄几百字符，铺在行里会把面板撑烂）；
                    // 右键把「谁 + 哪条模板 + 什么码 + 报错原文」整块拿走。
                    title: String(item.message ?? ''),
                    onContextMenu: (event) => {
                      event?.preventDefault?.()
                      onCopyError?.(item, chipKey)
                    },
                  },
                    forgetButton(item, 'quarantine'),
                    span(null, sessionItemLabel(item)),
                    // 别的模板撞的墙不算这个会话当前的麻烦，但也不能凭空消失：
                    // 补一句模板名，说明它是哪条队列上的账。
                    item.templateId === undefined || item.templateId === sessionTemplateId
                      ? null
                      : span({ className: 'mf-qv-code' }, ` · ${templateName(item.templateId)}`),
                    span({ className: 'mf-qv-code' }, ` · ${codeText(item.code) || String(item.code ?? '?')} · ${stamp(item.at)}`),
                    speedChip(item),
                    timeChip(item),
                    copied ? span({ className: 'mf-copied' }, t('qvCopied')) : null,
                  )
                }),
              ),
        ),
        good.length === 0
          ? null
          : div({ className: 'mf-qv-line' },
              span({ className: 'mf-qv-label' }, t('qvQueued')),
              div({ className: 'mf-qv-list' },
                ...good.map((item) => {
                  // 它此刻在不在限流冷却里。名单是「今天行不行」，冷却表是
                  // 「这一会儿忙不忙」—— 两件事，一颗胶囊要同时说清。
                  const cool = coolingOf(item)
                  // 剩余时间按「结束时刻 - 现在」现算，不用宿主给的 remainingMs：
                  // 那一份是上一次轮询时的快照，十几秒前的事。
                  const left = cool === undefined
                    ? 0
                    : Math.max(0, Number(cool.until ?? 0) - Date.now())
                  const limited = cool !== undefined && (left > 0 || cool.held === true)
                  return h('span', {
                    className: limited ? 'mf-qv-item mf-warn' : 'mf-qv-item mf-ok',
                    key: `${item.key ?? ''}\u0000${item.templateId ?? ''}`,
                    // 悬停给的是**这次的报错原文**，不是剩余时间 —— 剩余时间已经
                    // 铺在名字后面自己往下数了，再在悬停里重复一遍等于说了两遍；
                    // 用户停上去想知道的恰恰是「它为什么被限流」。
                    ...(limited ? { title: coolingReasonText(cool, t) } : {}),
                    'data-role': limited ? 'qv-limited' : 'qv-good',
                  },
                    forgetButton(item, 'good'),
                    sessionItemLabel(item),
                    // 倒计时紧跟在名字后面：这是「还要等多久」的唯一出处。
                    limited
                      ? span({
                          className: 'mf-qv-cool',
                          'data-role': 'qv-countdown',
                        }, coolingCountdownText(left, cool.held === true, t))
                      : null,
                    speedChip(item),
                    timeChip(item),
                  )
                }),
              ),
            ),
      )
    }

    /**
     * 会话页顶部的「隔离队列」栏。
     *
     * 为什么单独注册一条 `conversation.view` 而不是塞进设置页：会话页顶部那排
     * tab 就是 `slots.entries("conversation.view")` 枚举出来的（见
     * dsh-client-ui-conversation 的 `viewTabs()`），注册一条就自然多一栏。
     * 它的作用域是 session，所以 props 里一定有当前会话号，用来把「当前会话」
     * 那一行标出来。
     *
     * 数据走自己的 `/sessions` 路由而不是 `/state`：这一栏只关心隔离与当前模型，
     * 每几秒刷新一次，拖整份模型清单和几十条事件不划算。
     */
    function SessionQueue(props) {
      const t = props.t
      const mineId = props.sessionId
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      /**
       * 写操作失败的话，原样显示宿主那句错。
       *
       * 单独一格而不是塞进 `error`：`error` 在渲染时会被套上「读取失败：」，而
       * 划掉一条记录失败根本不是在读取 —— 混在一起会说反话（明明写失败，界面
       * 却说读失败）。
       */
      const [actionError, setActionError] = useState('')
      const [busy, setBusy] = useState(false)
      /** 刚复制过的那条隔离记录的 key —— 只为了在那颗胶囊上闪一下「已复制」。 */
      const [copied, setCopied] = useState('')
      const copiedTimer = useRef(0)
      const alive = useRef(true)
      // 宿主没注入这个 hook 也照常工作，只是标题退化成会话号。
      const useSessions = typeof props.useSessions === 'function' ? props.useSessions : () => undefined
      const byId = useSessions((snapshot) => snapshot?.byId)

      const load = useCallback(async (manual) => {
        if (manual === true) setBusy(true)
        try {
          const next = await getSessions()
          if (!alive.current) return
          setData(next)
          setError('')
        } catch (failure) {
          // 拉不到就保留上一份：网络抖一下不该让整栏变成报错墙。
          if (!alive.current) return
          if (manual === true) setError(String(failure?.message ?? failure))
        } finally {
          if (alive.current && manual === true) setBusy(false)
        }
      }, [])

      // 有没有会话正在跑 —— 决定轮询快慢，也决定要不要在行上挂「运行中」。
      const running = (data?.sessions ?? []).some((row) => row?.running !== undefined)

      /**
       * 限流冷却表：`模型 key → 冷却那一行`（全机器一份，不分会话）。
       *
       * 「已验证」名单里的胶囊靠它决定要不要画成黄的、名字后面那个倒计时还剩
       * 多少，以及悬停时那句报错原文是什么。
       * 宿主没给这个字段（新前端配旧宿主）就是空表 —— 那时所有胶囊照旧是绿的，
       * 也就是改这一条之前的样子，不会凭空多出黄色。
       */
      const cooling = useMemo(() => {
        const table = new Map()
        for (const row of Array.isArray(data?.cooling) ? data.cooling : []) {
          if (typeof row?.key === 'string' && row.key !== '') table.set(row.key, row)
        }
        return table
      }, [data])

      /**
       * 有没有模型真的还在冷却里 —— 决定要不要开那个每秒的定时器。
       *
       * 倒计时就铺在胶囊上（`2:05`），它必须一秒一跳；这不是「为了悬停里一个
       * 数字每秒重画整栏」，而是那一格自己就在数。
       *
       * 判断放在渲染里而不是 memo 里：宿主下一次轮询之前，表里可能还留着一条
       * 已经到点的记录（`until` 在过去、也没人在替它跑）。那样这一拍就已经
       * 不再是黄的、也不该再数了 —— 定时器跟着这一拍一起停，不必等到下一次
       * 轮询。真在冷却的那些照旧一秒一跳。
       */
      const coolingNow = Array.from(cooling.values()).some(
        (row) => Number(row?.until ?? 0) > Date.now() || row?.held === true,
      )

      /**
       * 正在跑的那个模型的「已用时长」、以及限流胶囊上的倒计时，都要一秒一跳。
       *
       * 轮询最快也是几秒一次，光靠它数字会一顿一顿的，看着像卡住；这个本地
       * 定时器只负责让画面重画，时间本身是拿 `Date.now()` 现算的。
       * 既没人在跑、也没有模型在冷却里，就不开 —— 那一栏大部分时间没人盯着。
       */
      const [nowMs, setNowMs] = useState(() => Date.now())
      useEffect(() => {
        if (!running && !coolingNow) return undefined
        setNowMs(Date.now())
        const timer = setInterval(() => setNowMs(Date.now()), 1_000)
        return () => clearInterval(timer)
      }, [running, coolingNow])

      useEffect(() => {
        alive.current = true
        void load(true)
        return () => {
          alive.current = false
          clearTimeout(copiedTimer.current)
        }
      }, [load])

      // 有人在写字的时候刷得快：用户此刻盯着的就是那几个数字，而速度数字只在
      // 每一趟结束时才跳一下 —— 15 秒的间隔会让「实时」变成「回放」。
      // 全闲着就退回慢慢问：这一栏大部分时间没人看，每两秒戳一次纯属浪费。
      useEffect(() => {
        const timer = setInterval(
          () => { void load(false) },
          running ? QV_POLL_MS_ACTIVE : QV_POLL_MS,
        )
        return () => clearInterval(timer)
      }, [load, running])

      /**
       * 当前会话排在第一行，其余保持宿主给的顺序（隔离着的 → 正在跑的 → 其余）。
       *
       * 只把「我这一栏」拎到最上面，别的相对位置一个都不动：那一份顺序是宿主按
       * 紧急程度排的，前端再排一次就等于两处各自维护一套规则。
       *
       * 没有会话号时按钮一律灰着：说不清「当前会话」是谁的时候，按下去要么
       * 什么都不做，要么（更糟）落到「不分会话」那一桶里替后台任务解开。
       */
      const scoped = typeof mineId === 'string' && mineId !== ''
      /** 「外观」两个开关，宿主随 /sessions 一起给，缺省按默认值走。 */
      const showSubagents = data?.view?.subagentSessions === true
      const showForeign = data?.view?.foreignSessions !== false
      const rows = useMemo(() => {
        const all = Array.isArray(data?.sessions) ? data.sessions : []
        /**
         * 这一栏只列**你自己建的会话**：子智能体的会话默认不显示，别的工作区的
         * 会话默认显示。两个开关都在设置页的「外观」里。
         *
         * 判据全部来自宿主自己的会话摘要（`origin`、`cwd`）。**查不到的会话一律
         * 保留** —— 早先那版把「会话表里查无此号」当成子智能体藏掉，结果把真实
         * 的主会话也藏了（宿主的会话表并不保证收着每一个历史会话）。宁可多显示
         * 几行，也不能把用户的对话吞掉。
         */
        const mineCwd = byId?.[mineId]?.cwd
        const visible = all.filter((row) => {
          const id = row?.sessionId
          // 空串是「不分会话」那一桶（压缩上下文、后台任务），它不是子智能体。
          if (typeof id !== 'string' || id === '') return true
          const summary = byId?.[id]
          if (summary === undefined) return true
          if (summary.origin === 'subagent' && !showSubagents) return false
          if (
            !showForeign &&
            typeof mineCwd === 'string' &&
            typeof summary.cwd === 'string' &&
            summary.cwd !== mineCwd
          ) return false
          return true
        })
        if (!scoped) return visible
        const index = visible.findIndex((row) => row.sessionId === mineId)
        if (index <= 0) return visible
        return [visible[index], ...visible.slice(0, index), ...visible.slice(index + 1)]
      }, [byId, data, mineId, scoped, showForeign, showSubagents])

      /** 模板 id → 名字。隔离条目上只带 id，名字得从宿主给的模板表里换。 */
      const templateName = useCallback((id) => {
        const hit = (Array.isArray(data?.templates) ? data.templates : []).find((template) => template.id === id)
        return typeof hit?.name === 'string' && hit.name !== '' ? hit.name : String(id ?? '?')
      }, [data])

      const titleOf = (sessionId) => {
        // 空串是「不分会话」那一桶：压缩上下文、后台任务、离线测试都落在那里。
        // 它不是某个会话，套一个「未命名会话」会让人以为有这么个对话。
        if (sessionId === '') return t('qvUnscoped')
        const hit = byId?.[sessionId]
        /* 会话标题由宿主给；拿不到就退回会话号前缀。 */
        return typeof hit?.displayTitle === 'string' && hit.displayTitle !== '' ? hit.displayTitle : undefined
      }

      /**
       * 解除**某一个会话**的隔离。
       *
       * 会话号走查询串，因为 POST 的 body 已经被设置补丁占用了；宿主那边按
       * 「带不带 sessionId」分成按会话解除与全局解除两条路径。按钮长在会话行上，
       * 所以传进来的是那一行的会话号，不是「当前会话」。
       */
      const clearOne = useCallback(async (sessionId) => {
        if (!scoped || busy) return
        setBusy(true)
        try {
          const next = await post(`/reset?sessionId=${encodeURIComponent(sessionId)}`, {})
          if (!alive.current) return
          // 响应里已经把新的会话列表带回来了，先用它落屏，省一次往返。
          if (Array.isArray(next?.sessions)) setData((previous) => ({ ...(previous ?? {}), ...next }))
          setError('')
          void load(false)
        } catch (failure) {
          if (!alive.current) return
          setError(String(failure?.message ?? failure))
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [busy, load, scoped])

      /**
       * 划掉**一条**记录：某个会话、某条模板里，某个模型的「已隔离」或「已验证」。
       *
       * 跟上面 `clearOne()` 的区别只有颗粒度：那个是「这个会话今天撞的墙全不算
       * 了」，这个是「就这一条，我看着不对」。所以它单独走一个路由，宿主那边也
       * 只动那一格（见 `lib/health.js` 的 `clearRecord()`）。
       *
       * `busy` 一律上来就置位：这些叉叉都长在同一个会话卡片里，连点两下的时候
       * 第二下要么落到已经删掉的条目上（白跑一趟），要么和第一下抢同一份
       * `state.json` —— 禁掉比事后兜底简单。
       */
      const forgetOne = useCallback(async (item, kind, sessionId) => {
        if (busy) return
        const key = typeof item?.key === 'string' ? item.key : ''
        if (key === '') return
        setBusy(true)
        try {
          const next = await post('/forget-record', {
            sessionId,
            templateId: item?.templateId,
            key,
            kind,
          })
          if (!alive.current) return
          if (Array.isArray(next?.sessions)) setData((previous) => ({ ...(previous ?? {}), ...next }))
          setActionError('')
          void load(false)
        } catch (failure) {
          if (!alive.current) return
          setActionError(t('qvForgetFailed', { message: String(failure?.message ?? failure) }))
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [busy, load, t])

      /**
       * 跳过「此刻正在用的那个模型」：写进隔离名单，让接力接着换下一个。
       *
       * 传的是**它现在的 key**，不是「当前会话」：宿主那边要拿它写隔离记录，
       * 而按钮长在哪一行就跳哪一行 —— 别的会话正被一个慢模型占着时，用户完全
       * 可能想替它跳过。
       *
       * 失败写在 `actionError` 而不是 `error`：`error` 那条渲染时会套上「读取
       * 失败：」，而这里是一次写操作的失败，套上去会说反话。
       */
      const skipOne = useCallback(async (item, sessionId) => {
        if (busy) return
        // 「当前」那一行报的可能是上一趟跑过的（此刻没人跑），那种条目上没有 `key`
        // —— 它不是从名单里来的，是 `active`/(`running`) 拼出来的。宿主那边这时也
        // 没有实时表可查，所以必须在这儿按 provider/model 拼出来，否则按钮点了只会
        // 得到一句「要跳过哪一个」。
        const targetKey = typeof item?.key === 'string' && item.key !== ''
          ? item.key
          : (typeof item?.provider === 'string' && typeof item?.model === 'string'
              ? keyOf(item.provider, item.model)
              : '')
        if (targetKey === '') return
        setBusy(true)
        try {
          const next = await post('/skip', {
            sessionId,
            templateId: item?.templateId,
            // 带上它省得宿主再去查实时表：正在跑的那一趟和「上一趟跑的是谁」
            // 在换人那一瞬间不一样，而用户点的就是眼前显示的那一个。
            key: targetKey,
          })
          if (!alive.current) return
          if (Array.isArray(next?.sessions)) setData((previous) => ({ ...(previous ?? {}), ...next }))
          setActionError('')
          void load(false)
        } catch (failure) {
          if (!alive.current) return
          setActionError(t('qvSkipFailed', { message: String(failure?.message ?? failure) }))
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [busy, load, t])

      /**
       * 右键一条隔离记录：把它的报错整块塞进剪贴板。
       *
       * 复制失败时**写进 error 那一行**，不假装成功 —— 这颗胶囊闪一下「已复制」
       * 却没真进剪贴板，比什么都不做更糟。
       */
      const copyError = useCallback(async (item, chipKey) => {
        const ok = await copyText(errorBlock(item, templateName))
        if (!alive.current) return
        if (!ok) {
          setError(t('qvCopyFailed'))
          return
        }
        setError('')
        setCopied(chipKey)
        clearTimeout(copiedTimer.current)
        copiedTimer.current = setTimeout(() => {
          if (alive.current) setCopied('')
        }, 1600)
      }, [t, templateName])

      // 并发名额此刻被谁占着 —— 整屏共用一份，不拆到每个会话行里。
      //
      // 这一份回答的是「我现在等的那个模型是被谁占着」，所以它必须**跨会话**
      // 合计：占着名额的很可能是别的会话，甚至是这一屏里根本没画出来的会话
      // （被「外观」藏掉的子智能体）。拆到行上就答不了这个问题了。
      //
      // 里面**也包含此刻空着的**（宿主发的是全量）：只画被占着的，一旦没人占，
      // 这一栏就整块消失 —— 而「没人占」和「压根没配并发上限」在界面上长得一模
      // 一样，用户没法分辨是不是自己的设置没生效。空着的那几颗淡着画。
      //
      // 兜底：宿主是**半身**加载的（`index.js` 随 DSH 启动，`client.js` 随页面
      // 刷新），两边会短暂错版 —— 旧宿主把占用挂在每个会话行的 `capped` 上。
      // 顶层没有就从行里拼回来，否则刚刷新页面这一栏会整块消失，直到重启 DSH。
      const capacity = Array.isArray(data?.limits)
        ? data.limits
        : [...new Map(
            (data?.sessions ?? [])
              .flatMap((row) => (Array.isArray(row?.capped) ? row.capped : []))
              .filter((item) => typeof item?.key === 'string')
              .map((item) => [item.key, item]),
          ).values()]

      return div({ className: 'mf-qv' },
        div({ className: 'mf-qv-head' },
          div({ className: 'mf-title' }, t('viewQuarantine')),
          data?.day ? span({ className: 'mf-note' }, t('qvDay', { day: data.day })) : null,
          h('button', {
            type: 'button',
            className: 'mf-btn',
            disabled: busy,
            onClick: () => void load(true),
          }, busy ? t('busy') : t('qvRefresh')),
        ),
        div({ className: 'mf-note' }, t('qvHint')),
        error !== '' ? div({ className: 'mf-err' }, t('qvFailed', { message: error })) : null,
        actionError !== '' ? div({ className: 'mf-err' }, actionError) : null,
        // 「并发限制」：全机器此刻被占着的那几格，外加空着的。整屏一份，放在会话
        // 列表**上面** —— 它说的是「现在谁在挡路」，那正是往下看这几行时要先知道
        // 的事；而没有会话行时（这一栏只列跑过插件的会话）它也能照常显示。
        //
        // 占着它的会话号写进悬停，不铺在行里 —— 会话号是完整的 `session-<uuid>`，
        // 一行放两三个就把面板撑出横向滚动条。
        capacity.length === 0
          ? null
          : div({ className: 'mf-qv-caps' },
              span({ className: 'mf-qv-label' }, t('qvCapped')),
              div({ className: 'mf-qv-list' },
                ...capacity.map((item) => {
                  const used = Number.isFinite(item.used) ? item.used : 0
                  const cap = Number.isFinite(item.cap) ? item.cap : 0
                  const full = cap > 0 && used >= cap
                  const holders = Array.isArray(item.holders) ? item.holders : []
                  // 这一格的主人此刻是不是正被上游限流。
                  //
                  // 为什么这一栏也要管这件事：设了并发上限的模型一旦被限流，占着
                  // 名额的那个会话会先把座位交回去（否则别的会话干等一个拿不到的
                  // 名额），于是这一格会变成「0/2 空着」—— 看上去像「没人用，随便
                  // 来」，实际是「上游正让它歇着，谁进来都会被顶回来」。两种处境在
                  // 数字上长得一模一样，只能靠颜色分：跟「已验证」里那颗黄胶囊用
                  // 同一种黄，同一个语义。
                  const cool = cooling.get(item.key)
                  // 剩余时间现算（`until - 现在`），不用宿主给的 `remainingMs`：
                  // 那是上一次轮询时的快照，这一栏十几秒才问一次。
                  const left = cool === undefined
                    ? 0
                    : Math.max(0, Number(cool.until ?? 0) - Date.now())
                  const limited = cool !== undefined && (left > 0 || cool.held === true)
                  // 被限流时不再淡一档：`mf-idle` 说的是「空着、谁来都行」，而它
                  // 此刻恰恰是「空着，但谁进来都会被顶回来」—— 淡下去会把黄字也
                  // 一起变浅，正好把最该看见的那条信息压没了。
                  const idle = used === 0 && !limited
                  const base = full
                    ? t('qvCapFullHint', { used, cap })
                    : t('qvCapHint', { used, cap })
                  const lines = [base]
                  if (holders.length > 0) lines.push(t('qvCapHolders', { list: holders.map(fullId).join(', ') }))
                  // 悬停给报错原文 —— 剩余时间已经铺在名字后面自己往下数了。
                  if (limited) lines.push(coolingReasonText(cool, t))
                  return span({
                    // 空着的淡一档：它确实设了上限，只是现在没人在用。
                    // 黄色那档写在 `mf-bad` 之后（CSS 里也在其后），所以「占满 +
                    // 被限流」时画的是一颗黄胶囊：占满只说明「这一格满了」，限流
                    // 才说明「满了而且短期好不了」。
                    className: `mf-qv-item${full ? ' mf-bad' : ''}${idle ? ' mf-idle' : ''}${limited ? ' mf-warn' : ''}`,
                    key: item.key,
                    'data-role': 'qv-cap',
                    title: lines.join('\n'),
                  },
                    sessionItemLabel(item),
                    // 倒计时紧跟名字：跟「已验证」里那颗胶囊同一个口径、同一个位置。
                    limited
                      ? span({
                          className: 'mf-qv-cool',
                          'data-role': 'qv-countdown',
                        }, coolingCountdownText(left, cool.held === true, t))
                      : null,
                    span({ className: 'mf-qv-code' }, ` · ${t('capLabel', { used, cap })}`),
                    mineId !== '' && holders.includes(mineId)
                      ? span({ className: 'mf-qv-code' }, ` · ${t('qvCapMine')}`)
                      : null,
                  )
                }),
              ),
            ),
        data === null
          ? div({ className: 'mf-empty' }, t('qvLoading'))
          : rows.length === 0
            ? div({ className: 'mf-empty' }, t('qvEmpty'))
            : rows.map((row) => h(SessionQueueRow, {
                key: row.sessionId === '' ? '(none)' : row.sessionId,
                row,
                mine: row.sessionId === mineId,
                title: titleOf(row.sessionId),
                t,
                templateName,
                busy,
                onClear: (sessionId) => void clearOne(sessionId),
                // 会话号由这一行自己带进去：叉叉长在哪个会话卡上，删的就是哪个会话
                // 的那条记录 —— 不用用户先「选中」什么，也没有第二种解释。
                onForget: (item, kind) => void forgetOne(item, kind, row.sessionId),
                // 跳过也是同理：按钮长在哪一行就跳哪一行正在用的那个模型。
                onSkip: (item, sessionId) => void skipOne(item, sessionId),
                onCopyError: (item, chipKey) => void copyError(item, chipKey),
                copiedKey: copied,
                nowMs,
                cooling,
              })),
      )
    }

    // ── 挂载 ────────────────────────────────────────────────────────────────
    /**
     * @param {any} ctx - 客户端 cordis 上下文。
     */
    function apply(ctx) {
      const t = ctx.locale.bind(NS)

      ctx.effect(
        () => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en }),
        'model-failover: dictionaries',
      )

      ctx.effect(() => {
        const style = document.createElement('style')
        style.setAttribute('data-plugin', 'dsh-model-failover')
        style.textContent = CSS
        document.head.appendChild(style)
        return () => style.remove()
      }, 'model-failover: styles')

      // order 30：general(0)、models(10) 之后，示例插件(35) 之前。
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'model-failover',
        order: 30,
        label: () => t('nav'),
        locale: NS,
      }, (props) => h(SettingsPage, { ...props, t: props?.t ?? t, ctx })))

      // 轮尾小字。这条插槽由 dsh-client-ui-chat 声明，我们只往里加一条，
      // **不要**再声明它的子插槽（那是 chat 自己的事，重复声明会直接抛错）。
      ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
        name: 'conversation.chat.turnTail',
        id: 'model-failover:relay-tail',
        order: 20,
        locale: NS,
      }, (props) => h(RelayTail, { ...props, t: props?.t ?? t })))

      // 会话页顶部多一栏「隔离队列」。这排 tab 是宿主按
      // `slots.entries("conversation.view")` 枚举出来的（chat 是 order 0、
      // 详情是 10），我们把 order 放到 20，排在它们右边。
      //
      // 不声明 children：这一栏自己不往外开子插槽，而 `conversation.view`
      // 的子槽位归宿主和 chat 所有，重复声明会直接抛错。
      ctx.slots.inject('conversation.view', () => ctx.slots.register({
        name: 'conversation.view',
        id: 'model-failover:quarantine',
        order: 20,
        label: () => t('viewQuarantine'),
        locale: NS,
      }, (props) => h(SessionQueue, { ...props, t: props?.t ?? t })))
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = CLIENT_NAME

    return module.exports
  },
})