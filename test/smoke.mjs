/**
 * 模型接力 · 冒烟测试。
 *
 * 用假的 `ctx.llm` 跑真实的适配器代码，覆盖需求里的每一条行为：
 *   1. 第一个模型额度耗尽 → 先用它重发一次「继续」；
 *   2. 还是不行 → 切到下一个模型（并带上「继续」）直到任务跑完；
 *   3. 当天出过问题的模型，后面的任务不再从它开始；
 *   4. 跨过设定的重置时间后，重新从第一个模型开始尝试；
 *   5. 已经吐给用户的内容不会被换模型抹掉，也不会把两个模型的文字拼在一起。
 *
 * 顺带把宿主半身（index.js）的设置接口用假的 webServer 打一遍。
 *
 * 跑法：node test/smoke.mjs
 */

import assert from 'node:assert/strict'
import { AsyncResource } from 'node:async_hooks'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 必须早于任何 import —— store.js 的 dataDir() 读的是这个环境变量。
const HOME = mkdtempSync(join(tmpdir(), 'model-failover-test-'))
process.env.DSH_HOME = HOME

const { FailoverAdapter } = await import('../lib/adapter.js')
const { Catalog } = await import('../lib/catalog.js')
const { DailyHealth, normalizeState } = await import('../lib/health.js')
const { JsonFile } = await import('../lib/store.js')
const { DEFAULT_SETTINGS, ROUTE, routeKey } = await import('../lib/constants.js')
const { TurnNotes } = await import('../lib/notes.js')
const { Cooldowns } = await import('../lib/cooldown.js')
const { Concurrency, concurrencyOf, MAX_CONCURRENCY } = await import('../lib/limits.js')
const { ensureBillingAttribution, releaseBillingAttribution, billingAttributionStatus, dispatchNested, resetBillingAttributionStats } = await import('../lib/billing-attribution.js')
const { installSessionLabels, installCostReader, releaseSessionLabels, sessionLabelStatus, relabelEvents, resetSessionLabelStats } = await import('../lib/session-labels.js')

// ── 假的宿主 ────────────────────────────────────────────────────────────────

/** 一段脚本化的模型行为。 */
const ok = (text) => async function* () {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

const quota = () => async function* () {
  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'insufficient balance' } } }
}

/**
 * 余额不足，但上游把它包在 HTTP 429 里 —— 逐字抄自 2026-11-29 的线上事件日志
 * （modelscope / `deepseek-ai/DeepSeek-V4.1-Flash-1017`，用户报的那条）。
 *
 * 这是判据里最容易被骗的一种形态：`429` 看着就是「排队」，正文却明明白白写着
 * 「没钱了」。早先那条「429 一票否决」把它判成限流，于是余额见底的模型每 30 秒
 * 被拿出来重试一次、每次都被顶回来，黄胶囊一直闪 —— 而它今天不会自己好。
 */
const balanceDue = () => async function* () {
  yield {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code: 'QUOTA',
        status: 429,
        message: '429: {"message":"insufficient balance","request_id":"511ea448-8153-45db-bf34-ce455d07d77a"}',
      },
    },
  }
}

/** 想了一分钟才撞上额度墙 —— 最值得静默切换的情形。 */
const quotaAfterReasoning = () => async function* () {
  yield { type: 'reasoning-delta', index: 0, text: '让我想想' }
  yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '让我想想' } }
  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'insufficient balance' } } }
}

/** 已经吐了半句才失败 —— 此时换模型会把两段文字拼起来，绝不能换。 */
const partialThenFail = () => async function* () {
  yield { type: 'text-delta', index: 0, text: '半句话' }
  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'insufficient balance' } } }
}

const aborted = () => async function* () {
  yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: '用户按了停止' } } }
}
const contextTooLong = () => async function* () {
  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: '上下文超长' } } }
}
const noAdapter = () => async function* () {
  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'NO_ADAPTER', message: '这条路由没挂适配器' } } }
}

/** 写到一半撞上输出上限：吐了正文，但 finish 是 max-tokens。 */
const truncated = (text = '写到一半') => async function* () {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'max-tokens' } }
}

/**
 * 一个字都没吐就撞上上限 —— 线上 13 条 `NO_VISIBLE_OUTPUT` 隔离全是这一种。
 *
 * 逐字对应 `lib/adapter.js` 里 `failureOf()` 合成的那句
 * 「模型以 max-tokens 结束，但整轮没有产出任何可见内容。」
 */
const truncatedSilent = () => async function* () {
  yield { type: 'finish', reason: { kind: 'max-tokens' } }
}

/**
 * 只想不写就撞上上限 —— 最容易触发同一个 bug 的真实形态。
 *
 * reasoning 的 `block-end` **不算**提交（见 `commitsAnswer`），所以整轮依然
 * 「没有可见内容」，会走进同一个 `NO_VISIBLE_OUTPUT` 分支。
 */
const truncatedAfterReasoning = () => async function* () {
  yield { type: 'reasoning-delta', index: 0, text: '让我想想' }
  yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '让我想想' } }
  yield { type: 'finish', reason: { kind: 'max-tokens' } }
}

/** 本机 DNS 挂了 —— 逐字抄自 2026-10-14 的真实事件日志（code 是 SERVER）。 */
const localNetwork = () => async function* () {
  yield {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code: 'SERVER',
        message: 'workbuddy: cannot resolve tunnel destination www.workbuddy.ai (ENOTFOUND): local name resolution failed',
      },
    },
  }
}

/** 链路层错误码，message 里什么都没说（模拟只给 code 的适配器）。 */
const transportFail = () => async function* () {
  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'trae: transport error' } } }
}

/**
 * 话说到一半，上游把连接掐了 —— 逐字抄自 2026-11-27 的事件日志。
 *
 * 关键在于它的 code 也是 `TRANSPORT`，但**不是**本机网络问题：请求已经送到、
 * 模型已经开始输出，只是没等到收尾。这种失败正是「继续」能救回来的，早先因为
 * 只看 code 被判成本机网络，补发一次都没发生。
 */
const streamCut = () => async function* () {
  yield {
    type: 'finish',
    reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'Stream ended without finish_reason' } },
  }
}

/**
 * 同一个毛病的另一种说法 —— 逐字抄自 2026-11-28 的事件日志（用户报的那条）。
 *
 * 「没等到 completion event」与上面那句是同一件事：话说了一半被掐断。区别只在
 * 措辞，所以两者的处置也必须一致（冷却、补发「继续」），不能一个当限流、另一个
 * 当「模型今天坏了」。
 */
const streamCutCompletion = () => async function* () {
  yield {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: { code: 'TRANSPORT', message: 'upstream stream ended before a completion event; this turn may be incomplete' },
    },
  }
}

/** 远端 5xx：不是本机网络问题，该照常带「继续」重试。 */
const upstream5xx = () => async function* () {
  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: 'upstream returned 502 Bad Gateway' } } }
}

/**
 * 被限流 —— 逐字抄自 2026-11-04 的线上事件日志（raccoon）。
 *
 * 关键是它自己写着「~5s 之后自动恢复」：把这种失败隔离一整天，正是用户报的
 * 「明明还能用的模型，一次限流就被踢出队列」。
 */
const rateLimited = (message) => async function* () {
  yield {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code: 'RATE_LIMIT',
        message: message ?? 'upstream rate-limited 4 consecutive request(s) to xiaohuanxiong.com; (~5s, exponential backoff)',
      },
    },
  }
}

/**
 * 一个通用的失败脚本：错误码和文案由用例自己指定。
 * @param {string} code
 * @param {string} message
 */
const failing = (code, message) => async function* () {
  yield { type: 'finish', reason: { kind: 'error', failure: { code, message } } }
}

/**
 * 每个模型自己的思考强度档位表（真实宿主里由 `resolveModelInfo` 给出）。
 *
 * 刻意让各家不一样：alpha/one 只认 low/high，beta/one 只认 minimal/high，
 * beta/two 压根不支持档位 —— 这样才能验证「按各候选自己的表过滤」。
 * 没列在这里的模型 = `resolveModelInfo` 不返回 reasoning。
 */
const EFFORTS = new Map([
  [routeKey('alpha', 'one'), [{ id: 'low', name: '低' }, { id: 'high', name: '高' }]],
  [routeKey('beta', 'one'), [{ id: 'minimal', name: '最小' }, { id: 'high', name: '高' }]],
])

/**
 * 一个只实现本插件用到的那几个方法的假 llm 服务。
 * @param {Map<string, () => AsyncGenerator<any>>} scripts - routeKey -> 脚本
 */
function createLlm(scripts) {
  const routes = []
  const catalog = new Map()
  const calls = []
  return {
    calls,
    register(provider, models) {
      routes.push({ id: provider, name: `路由 ${provider}` })
      catalog.set(provider, models)
    },
    listProviders: () => routes,
    async listModels(provider) {
      return catalog.get(provider) ?? []
    },
    async resolveModelInfo(provider, model) {
      const info = { provider, id: model, name: model, context: { contextWindow: 8192 } }
      const efforts = EFFORTS.get(routeKey(provider, model))
      if (efforts !== undefined) info.reasoning = { efforts, defaultEffort: efforts[0].id }
      return info
    },
    stream(options) {
      const key = routeKey(options.provider, options.model)
      calls.push({
        key,
        messages: options.messages,
        // 记下来是为了盯「试连接」的花销：那边必须把输出上限压到个位数。
        maxTokens: options.maxTokens,
        // `hadEffort` 区分「没带这个字段」和「带了个 undefined」—— 后者会顺着
        // 展开把上一轮的档位漏给别的模型，是要专门防住的那种。
        effort: options.reasoningEffort,
        hadEffort: Object.prototype.hasOwnProperty.call(options, 'reasoningEffort'),
      })
      const script = scripts.get(key)
      return (async function* () {
        if (script === undefined) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'NO_ADAPTER', message: `没有为 ${key} 准备脚本` } } }
          return
        }
        yield* script(options)
      })()
    },
  }
}

/**
 * 搭一套真实适配器 + 假宿主。
 *
 * @param {object} spec
 * @param {Array<{provider: string, model: string}>} spec.order
 * @param {Map<string, () => AsyncGenerator<any>>} spec.scripts
 * @param {object} [spec.settings]
 * @param {number} [spec.at] - 初始「现在」。
 * @param {object} [spec.cacheFile] - 扫描缓存落盘用的 JsonFile（验跨启动延续时才给）。
 */
async function harness({ order, scripts, settings: overrides = {}, at = new Date(2026, 1, 14, 6, 0, 0).getTime(), cacheFile, sleepAdvancesClock = false, onWait }) {
  const llm = createLlm(scripts)
  llm.register('alpha', [{ id: 'one', name: 'Alpha One' }, { id: 'two', name: 'Alpha Two' }])
  llm.register('beta', [{ id: 'one', name: 'Beta One' }, { id: 'two', name: 'Beta Two' }])
  // 插件自己的路由必须在清单里出现 —— 用来验证它会被排除，不会自我递归。
  llm.register(ROUTE, [{ id: 'auto', name: '自动接力' }])

  const clock = { ms: at }
  const settings = new JsonFile(join(HOME, `settings-${Math.random().toString(36).slice(2)}.json`), undefined,
    (raw) => ({ ...DEFAULT_SETTINGS, ...(raw !== null && typeof raw === 'object' ? raw : {}) }))
  // 测试里只关心「一条队列」，所以 order 在这里包成默认模板 —— 省得几十个
  // 用例都要写一遍模板对象。要验多模板时传 settings.templates 覆盖。
  const templates = Array.isArray(overrides.templates)
    ? overrides.templates
    : [{ id: 'default', name: '默认模板', order }]
  settings.replace({
    ...DEFAULT_SETTINGS,
    ...overrides,
    templates,
    editedTemplate: overrides.editedTemplate ?? templates[0].id,
  })

  const health = new DailyHealth(
    new JsonFile(join(HOME, `state-${Math.random().toString(36).slice(2)}.json`), undefined, normalizeState),
  )

  const catalog = new Catalog({ llm, hiddenProviders: () => [], logger: {}, cacheFile })
  await catalog.refresh()
  await catalog.fillModelFacts()

  const events = []
  // 真的等 5 秒会让整套测试慢得没法跑；记下每次等待的时长，立刻返回。
  const waits = []
  const notes = new TurnNotes()
  // 冷却表跟着假时钟走 —— 用例要靠 `clock.ms` 快进，验证「到点自动回来」。
  const cooldowns = new Cooldowns({ now: () => clock.ms })
  // 并发占用表：和冷却一样在这个假 harness 里自己建一份，用例要直接查它。
  //
  // 「收工冷却」默认 0（不歇）：既有用例里「别人一放手就立刻接着用」的期望
  // 不能被新加的节流悄悄改掉 —— 默认值是产品行为，这是**测试基座**的行为，
  // 要验冷却的用例自己传 `limitCooldownSec`。
  const limitCooldownSec = Number.isFinite(overrides.limitCooldownSec) ? overrides.limitCooldownSec : 0
  const limits = new Concurrency({
    now: () => clock.ms,
    cooldownMs: () => limitCooldownSec * 1000,
  })
  const adapter = new FailoverAdapter({
    llm,
    settings,
    health,
    catalog,
    notes,
    cooldowns,
    limits,
    log: { warn: () => {}, push: (event) => events.push(event) },
    now: () => clock.ms,
    sleep: async (ms) => {
      waits.push(ms)
      // 让用例可以在「等待中」这一瞬间看一眼实时表：换人的显示滞后正是在这段
      // 时间里发生的（过去这段里 `live` 是空的，界面只好退回上一个模型）。
      if (typeof onWait === 'function') await onWait(ms)
      // 「等一会儿再复查」的用例需要时间真的走：默认不走，免得既有的计时断言
      // 被这 5 秒悄悄带偏。
      if (sleepAdvancesClock === true) clock.ms += ms
    },
  })

  return { llm, clock, settings, health, catalog, adapter, notes, events, waits, cooldowns, limits }
}

/** 收集整条流。 */
async function drain(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

const textOf = (chunks) => chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
const finishOf = (chunks) => chunks.find((c) => c.type === 'finish')
const commands = (llm) => llm.calls.map((call) => call.key)
/** 拿一个假 harness 跑一趟接力（并发用例要在同一个 harness 上反复跑）。 */
const runS1 = (h, sessionId = 's1') =>
  h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('跑')], sessionId })
/** 一条最简的用户消息。 */
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
/** 一条消息里最后那段文本 —— 用来确认「继续」有没有真的发出去。 */
const lastUserText = (messages) => {
  const last = messages.at(-1)
  if (last === undefined) return ''
  if (typeof last.content === 'string') return last.content
  return last.content.filter((block) => block.type === 'text').map((block) => block.text).join('')
}

// ── 测试 ────────────────────────────────────────────────────────────────────

let passed = 0
let failed = 0

async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failed += 1
    const head = String(error?.stack ?? error).split('\n').slice(0, 12).join('\n      ')
    console.error(`  ✗ ${name}\n      ${head}`)
  }
}

console.log('模型接力 · 冒烟测试\n')

// 1 · 额度耗尽 → 重发「继续」→ 还是不行 → 切下一个 → 直到成功
await check('第一个模型额度耗尽：先重发「继续」，再切下一个，直到跑完', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }, { provider: 'beta', model: 'two' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), quota()],
      [routeKey('beta', 'one'), quota()],
      [routeKey('beta', 'two'), ok('跑完了')],
    ]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [{ role: 'user', content: [{ type: 'text', text: '帮我写个脚本' }] }] }))

  assert.equal(textOf(chunks), '跑完了', '最终应由第三个模型产出内容')
  assert.equal(finishOf(chunks)?.reason?.kind, 'stop', '结局应该是正常结束')

  // 调用序列：alpha/one 三次（首发 + 两次原样重发），beta/one 三次，beta/two 一次。
  assert.deepEqual(commands(h.llm), [
    routeKey('alpha', 'one'), routeKey('alpha', 'one'), routeKey('alpha', 'one'),
    routeKey('beta', 'one'), routeKey('beta', 'one'), routeKey('beta', 'one'),
    routeKey('beta', 'two'),
  ], '每个候选先原样试满 1+重试次数 次，第几个模型就带几条「继续」')

  // 「继续」确实进了消息，而不是只改了 provider/model。
  const betaCalls = h.llm.calls.filter((call) => call.key === routeKey('beta', 'one'))
  const countContinues = (call) => call.messages.filter((m) => m.role === 'user' && m.content?.[0]?.text === '继续').length
  assert.equal(countContinues(betaCalls[0]), 1, '切到第二个模型时应带上一条「继续」')
  assert.equal(countContinues(betaCalls[1]), 1, '同一模型的换账号重发要原样重发，不能越攒越多')
  const alphaCalls = h.llm.calls.filter((call) => call.key === routeKey('alpha', 'one'))
  assert.equal(countContinues(alphaCalls[2]), 0, '队首的重发不带「继续」')

  // 隔离与「已验证可用」
  const view = h.health.view(h.clock.ms, 1)
  assert.deepEqual(view.quarantined.map((row) => row.key).sort(), [routeKey('alpha', 'one'), routeKey('beta', 'one')].sort(), '两个坏模型应被隔离')
  assert.deepEqual(view.good.map((row) => row.key), [routeKey('beta', 'two')], '成功的模型应记为已验证可用')
})

// 2 · 扣住的内容在失败时整根丢掉
await check('失败前只有 reasoning：切模型，且不泄露上一轮的思考', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'two' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), quotaAfterReasoning()],
      [routeKey('beta', 'two'), ok('答案是 42')],
    ]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))

  assert.equal(textOf(chunks), '答案是 42')
  assert.equal(chunks.some((c) => c.type === 'reasoning-delta'), false, '上一轮的思考不该出现')
  assert.equal(chunks.some((c) => c.type === 'block-end' && c.block?.type === 'reasoning'), false)
})

// 3 · 已经吐给用户的内容 = 提交点，此后不再换模型
await check('已经吐给用户的半句话：原样交出，不切换、不隔离', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'two' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), partialThenFail()],
      [routeKey('beta', 'two'), ok('不该出现')],
    ]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))

  assert.equal(textOf(chunks), '半句话', '已提交的内容必须原样留在流里')
  assert.equal(finishOf(chunks)?.reason?.kind, 'error', '真实失败要交回调用方')
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')], '提交以后不该再碰其它模型')
  assert.equal(h.health.view(h.clock.ms, 1).quarantined.length, 0, '提交过的模型不算坏')
})

// 4 · 用户中止 与 上下文超长 不换模型
await check('用户中止：原样交回，不切换', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'two' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), aborted()],
      [routeKey('beta', 'two'), ok('不该出现')],
    ]),
  })
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.equal(finishOf(chunks)?.reason?.kind, 'aborted')
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')])
  assert.equal(h.health.view(h.clock.ms, 1).quarantined.length, 0)
})

await check('撞上限的同时用户按了停止：结局原样交回，不隔离也不换人', async () => {
  // 用户按停止的那一刻，适配器看到的 finish 完全可能正好是 max-tokens。
  // 这一跳必须原样收手：既不能当成「模型坏了」隔离掉，也不能换人去补。
  //
  // 注意这里**故意不吐任何可见内容** —— 吐了的话 `commitsAnswer` 会先把它判成
  // 「已提交」，测的就是另一条路径了（那样测不出任何东西）。
  const controller = new AbortController()
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'two' }],
    scripts: new Map([
      // 直接写成生成器函数（createLlm 会调 `script(options)`），不要写成
      // `() => async function* () {}` —— 那样交出去的是函数本身，不是生成器对象。
      [routeKey('alpha', 'one'), async function* () {
        controller.abort()
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      }],
      [routeKey('beta', 'two'), ok('不该出现')],
    ]),
  })
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [], signal: controller.signal }))
  assert.equal(finishOf(chunks)?.reason?.kind, 'max-tokens', '结局要原样交回')
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')], '中止了就不该再换人')
  assert.equal(h.health.view(h.clock.ms, 1).quarantined.length, 0, '撞上限不是「模型坏了」')
})

await check('上下文超长：交给 agent loop 去压缩，不切换', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'two' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), contextTooLong()],
      [routeKey('beta', 'two'), ok('不该出现')],
    ]),
  })
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.equal(finishOf(chunks)?.reason?.failure?.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')])
  assert.equal(h.health.view(h.clock.ms, 1).quarantined.length, 0)
})

// 4b · 上下文装不下，但队里有窗口更大的：换过去接着写
//
// 用户 2026-11-20 的原话：「上下文容不下的错误之类，遇到这种错误也归到模型错误
// 里去，自动接队列里下一个模型继续输出」。
//
// 「交给宿主压缩」只该是**最后一步**：压缩会砍掉上下文，之后这一轮的记忆就变了。
// 队里明明有个装得下的模型，换过去就能一字不动地接着写，那才是用户要的接力。
await check('上下文超长：队里有窗口更大的就换过去接着写，不交回宿主', async () => {
  const h = await harness({
    // 窗口从行上给：`#windowOf` 先认用户手填的，再问目录 —— 这也正是那个
    // 字段存在的意义（小窗口模型换到大窗口模型，靠的就是它）。
    order: [
      { provider: 'alpha', model: 'one', contextWindow: 8192 },
      { provider: 'beta', model: 'two', contextWindow: 200000 },
    ],
    scripts: new Map([
      [routeKey('alpha', 'one'), contextTooLong()],
      [routeKey('beta', 'two'), ok('大窗口接着写完了')],
    ]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('写个长文')] }))

  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one'), routeKey('beta', 'two')], '小窗口撞墙就该换到大窗口')
  assert.equal(textOf(chunks), '大窗口接着写完了', '换人之后要真的写出来')
  assert.equal(finishOf(chunks)?.reason?.kind, 'stop', '这一轮应该是正常结束，不是把错抛回去')

  // 它只是窗口小，不是「今天坏了」：隔离名单上一条都不许有。
  assert.equal(h.health.view(h.clock.ms, 1).quarantined.length, 0, '撞窗口不是模型坏了，不许隔离')

  // 换人这件事要能在事件日志里看见 —— 否则用户只看到模型被莫名跳过。
  const rows = h.events.filter((event) => event.kind === 'overflow-relay')
  assert.equal(rows.length, 1, '换人时记一条')
  assert.equal(rows[0].provider, 'alpha')
  assert.equal(rows[0].model, 'one')
  assert.equal(rows[0].to, 'beta/two')
  assert.equal(rows[0].from, 8192)
  assert.equal(rows[0].window, 200000)
})

await check('上下文超长：窗口一样大就不硬试，仍然交回宿主去压缩', async () => {
  const h = await harness({
    order: [
      { provider: 'alpha', model: 'one', contextWindow: 32000 },
      { provider: 'beta', model: 'two', contextWindow: 32000 },
      { provider: 'beta', model: 'one', contextWindow: 8000 },
    ],
    scripts: new Map([
      [routeKey('alpha', 'one'), contextTooLong()],
      [routeKey('beta', 'two'), ok('不该出现')],
      [routeKey('beta', 'one'), ok('也不该出现')],
    ]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))

  // 一样大的换过去只会把同一坨请求再撞一次墙；更小的更是往坑里跳。
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')], '窗口不更大就一个都别试')
  assert.equal(finishOf(chunks)?.reason?.failure?.code, 'CONTEXT_WINDOW_EXCEEDED', '最后还是要交回宿主')
  assert.equal(h.health.view(h.clock.ms, 1).quarantined.length, 0, '不隔离任何人')
})

// 4c · 「body too large」单独出现，跟上下文无关
//
// 线上真实那条（codearts，2026-11-20）：凭证签名失败的 401 原话里带着
// 「body too large」，被 `looksLikeContextOverflow` 判成了上下文超长 ——
// 于是它绕开了隔离与换人，一整天都在同一个坏凭证上打转。
await check('凭证 401 的原话里带「body too large」，不是上下文超长', async () => {
  const codearts = () => failing(
    'INVALID_CREDENTIAL',
    'codearts: model request failed with HTTP 401: {"error_msg":"Incorrect IAM authentication information: calc ak sk signature fail:body too large","error_code":"APIG.0301"}',
  )
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), codearts()],
      [routeKey('beta', 'one'), ok('换个人就通了')],
    ]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))

  assert.equal(textOf(chunks), '换个人就通了', '这一轮应该由下一个模型写完')
  assert.equal(finishOf(chunks)?.reason?.kind, 'stop', '不许把 401 当成「交给宿主压缩」')
  // 三跳换人之前先原样重发两次（默认 sameModelRetries=2），然后轮到 beta。
  assert.deepEqual(commands(h.llm), [
    routeKey('alpha', 'one'), routeKey('alpha', 'one'), routeKey('alpha', 'one'),
    routeKey('beta', 'one'),
  ], '照常重发、照常换人，不该原地弹错')

  const rows = h.health.view(h.clock.ms, 1).quarantined
  assert.deepEqual(rows.map((row) => row.key), [routeKey('alpha', 'one')], '坏凭证要进隔离名单')
  assert.equal(rows[0].code, 'INVALID_CREDENTIAL', '记的是它原来的码，不是被改判的超长')
})

await check('「body too large」和上下文一起说的时候，仍然算超长', async () => {
  const oversize = () => failing('HTTP_413', 'upstream said: body too large for this context, reduce the tokens')
  const h = await harness({
    order: [
      { provider: 'alpha', model: 'one', contextWindow: 8000 },
      { provider: 'beta', model: 'two', contextWindow: 64000 },
    ],
    scripts: new Map([
      [routeKey('alpha', 'one'), oversize()],
      [routeKey('beta', 'two'), ok('大窗口接着写')],
    ]),
  })
  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one'), routeKey('beta', 'two')], '该判成超长并换到大窗口')
})

// 5 · 当天隔离对后续任务生效
await check('当天隔离：下一个任务不再从坏模型开始', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'alpha', model: 'two' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), quota()],
      [routeKey('alpha', 'two'), quota()],
      [routeKey('beta', 'one'), ok('第二个任务')],
    ]),
  })

  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.deepEqual(commands(h.llm).slice(-1), [routeKey('beta', 'one')])

  // 第二个任务：两个坏模型应该被直接跳过。
  h.llm.calls.length = 0
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.equal(textOf(chunks), '第二个任务')
  assert.deepEqual(commands(h.llm), [routeKey('beta', 'one')], '第二个任务应直接从已验证可用的模型起步')
})

// 5b · 失败一次、原样重发就写完：不算「今天不行」
await check('失败一次就原样重发：不隔离，并记成已验证可用', async () => {
  let turn = 0
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), (options) => (++turn === 1 ? quota()(options) : ok('补上后半句')(options))],
      [routeKey('beta', 'one'), ok('不该轮到我')],
    ]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('帮我写个脚本')] }))
  assert.equal(textOf(chunks), '补上后半句')
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one'), routeKey('alpha', 'one')], '这句重发不该把人换掉')
  assert.deepEqual(h.llm.calls[1].messages, h.llm.calls[0].messages, '重发必须与首发一模一样，多账号反代靠这个换账号')
  assert.equal(lastUserText(h.llm.calls.at(-1).messages), '帮我写个脚本', '重发不带「继续」—— 新账号没写过东西')

  const view = h.health.view(h.clock.ms, 1)
  assert.equal(view.quarantined.length, 0, '它产出内容了，不算今天出不了东西')
  assert.deepEqual(view.good.map((row) => row.key), [routeKey('alpha', 'one')], '应该记成当天已验证可用')
})

// 5d · 隔离按会话算：甲会话撞的墙，不该让乙会话跟着绕开
await check('隔离按会话分开：甲会话撞的墙，乙会话照样从队首开始', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), quota()],
      [routeKey('beta', 'one'), ok('乙会话的答案')],
    ]),
  })

  // 甲会话：alpha 撞墙 → 隔离 → 换到 beta。
  const first = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [], sessionId: 'sess-a' }))
  assert.equal(textOf(first), '乙会话的答案')
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one'), routeKey('alpha', 'one'), routeKey('alpha', 'one'), routeKey('beta', 'one')])

  // 乙会话：alpha 在甲那边坏了，但这边照旧从它开始试。
  h.llm.calls.length = 0
  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [], sessionId: 'sess-b' }))
  assert.equal(commands(h.llm)[0], routeKey('alpha', 'one'), '别的会话不该被甲的隔离牵连')

  // 甲会话的下一个任务：alpha 被跳过。
  h.llm.calls.length = 0
  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [], sessionId: 'sess-a' }))
  assert.deepEqual(commands(h.llm), [routeKey('beta', 'one')], '自己的会话里它仍然是被隔离的')

  const view = h.health.view(h.clock.ms, 1)
  assert.deepEqual(view.sessions.map((row) => row.sessionId).sort(), ['sess-a', 'sess-b'])
  const mine = view.sessions.find((row) => row.sessionId === 'sess-a')
  assert.deepEqual(mine.quarantined.map((row) => row.key), [routeKey('alpha', 'one')], '隔离挂在甲会话名下')
  assert.equal(mine.quarantined[0].sessionId, 'sess-a', '平铺列表里也要带会话号')
})

// 5e · 没有 sessionId 的调用（压缩、离线测试）落在同一桶里，互不影响真实的会话
await check('隔离：没有 sessionId 的调用自成一桶，不污染任何会话', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), quota()],
      [routeKey('beta', 'one'), ok('兜底')],
    ]),
  })

  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  const view = h.health.view(h.clock.ms, 1)
  assert.deepEqual(view.sessions.map((row) => row.sessionId), [''])

  // 真有会话号的下一个任务：不该看到那一桶里的隔离。
  h.llm.calls.length = 0
  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [], sessionId: 'sess-real' }))
  assert.equal(commands(h.llm)[0], routeKey('alpha', 'one'), '不分会话那一桶不该牵连真实会话')
})

await check('撞输出上限、一个字都没吐：原样交出 max-tokens，且**不隔离**', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), truncatedSilent()],
      [routeKey('beta', 'one'), ok('不该轮到我')],
    ]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('写一首诗')] }))
  // 结局必须原样是 max-tokens：agent loop 靠它落 turn/end，轮级的「自动继续」
  // 才认得出这是「还没写完」而不是「这一轮失败了」。
  assert.equal(finishOf(chunks)?.reason?.kind, 'max-tokens', 'finish 必须原样保留 max-tokens')
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')], '撞上限不是换人的理由')

  const view = h.health.view(h.clock.ms, 1)
  assert.equal(view.quarantined.length, 0, '它在写，只是被截断了 —— 绝不能隔离')
  assert.equal(view.good.length, 0, '没吐出可见内容，也不算「已验证可用」')
})

await check('撞输出上限、只想了没写：同样不隔离（reasoning 的 block-end 不算提交）', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), truncatedAfterReasoning()],
      [routeKey('beta', 'one'), ok('不该轮到我')],
    ]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.equal(finishOf(chunks)?.reason?.kind, 'max-tokens')
  // 扣住的东西要原样放出来，不能把「想了一半」的推理吞掉。
  assert.equal(chunks.filter((c) => c.type === 'reasoning-delta').length, 1, '扣住的推理也要交出去')
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')])
  assert.equal(h.health.view(h.clock.ms, 1).quarantined.length, 0)
})

await check('撞输出上限之后，下一个任务仍然从原来那个模型开始', async () => {
  // 这条是用户报的那个现象的直接回归：一旦被隔离，下一轮接力就从别人开始了，
  // 「用原模型补『继续』」再也无从谈起。
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), truncatedSilent()],
      [routeKey('beta', 'one'), ok('不该轮到我')],
    ]),
  })

  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.equal(h.health.view(h.clock.ms, 1).quarantined.length, 0)

  // 第二个任务：队列的头仍然是 alpha。
  h.llm.calls.length = 0
  const second = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('第二个任务')] }))
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')], '第二个任务必须还从 alpha 开始')
  assert.equal(finishOf(second)?.reason?.kind, 'max-tokens')
})

// 5b · 同一个模型**连着**撞上限 → 换队列里的下一个
//
// 用户报的现象：「输出撞到上限时，一直重复试验一个模型，不切换下一个模型」。
// 撞上限本身不是「模型坏了」，所以第一次照旧让它接着写；连着撞就说明它在这个
// 任务上写不完，该换人了。
const ceilingOpts = (sessionId) => ({ provider: ROUTE, model: 'auto', messages: [user('写一篇长的')], sessionId })

await check('第一次撞上限仍然用原模型，连着撞到第二次才换人', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), truncatedSilent()],
      [routeKey('beta', 'one'), ok('换我接着写')],
    ]),
  })
  const opts = ceilingOpts('s-rotate')

  // 第 1 轮：撞上限。这是「第一次」，不许换人。
  await drain(h.adapter.stream(opts))
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')], '第一次撞上限不是换人的理由')

  // 第 2 轮（自动补发的「继续」）：还是 alpha，又撞 —— 账记到 2。
  h.llm.calls.length = 0
  await drain(h.adapter.stream(opts))
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')], '第一句「继续」仍归原模型')

  // 第 3 轮：连着撞够两次，轮到 beta 接手。
  h.llm.calls.length = 0
  const third = await drain(h.adapter.stream(opts))
  assert.equal(commands(h.llm)[0], routeKey('beta', 'one'), '连着撞到第二次之后该换人了')
  assert.equal(textOf(third), '换我接着写')
  assert.equal(finishOf(third)?.reason?.kind, 'stop', '换了人并且写完了')

  // 「换人」这件事要能在事件日志里看见，否则用户只看到队首被莫名跳过。
  const rows = h.events.filter((event) => event.kind === 'ceiling-rotate')
  assert.equal(rows.length, 1, '攒够次数时记一条，且只记一条')
  assert.equal(rows[0].provider, 'alpha')
  assert.equal(rows[0].model, 'one')
  assert.equal(rows[0].to, 'beta/one')
  assert.equal(rows[0].count, 2)
})

await check('只撞了一次时，日志里不该有「跳过队首」的记录', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), truncatedSilent()],
      [routeKey('beta', 'one'), ok('不该轮到我')],
    ]),
  })
  await drain(h.adapter.stream(ceilingOpts('s-once')))
  assert.equal(h.events.filter((event) => event.kind === 'ceiling-rotate').length, 0)
})

await check('正常写完一轮就把撞上限的账清掉，下一个任务重新从队首数', async () => {
  const scripts = new Map([
    [routeKey('alpha', 'one'), truncatedSilent()],
    [routeKey('beta', 'one'), ok('不该轮到我')],
  ])
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts,
  })
  const opts = ceilingOpts('s-clear')

  await drain(h.adapter.stream(opts)) // 账 = 1
  scripts.set(routeKey('alpha', 'one'), ok('这一轮写完了'))
  await drain(h.adapter.stream(opts)) // 正常提交 → 账清空
  scripts.set(routeKey('alpha', 'one'), truncatedSilent())

  h.llm.calls.length = 0
  await drain(h.adapter.stream(opts))
  // 账要是没清，这里就已经攒到 3、该轮 beta 了。
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')], '写完一轮之后重新从 1 开始数')
})

await check('连着撞就往前挪一格：每个模型试两次，然后轮到下一个', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), truncatedSilent()],
      [routeKey('beta', 'one'), truncatedSilent()],
    ]),
  })
  const opts = ceilingOpts('s-rotate-round')

  // 账按会话累加而不是按模型 —— 否则换到 beta 之后再撞一次就会「重置」，
  // 下一轮又回到 alpha，在两个模型之间来回打转。
  const picks = []
  for (let round = 0; round < 5; round += 1) {
    h.llm.calls.length = 0
    await drain(h.adapter.stream(opts))
    picks.push(commands(h.llm)[0])
  }
  assert.deepEqual(
    picks,
    [
      routeKey('alpha', 'one'),
      routeKey('alpha', 'one'),
      routeKey('beta', 'one'),
      routeKey('beta', 'one'),
      routeKey('alpha', 'one'),
    ],
    '每个模型连着试两次就该轮到下一个，转完一圈从头接上',
  )
})

await check('连着撞上限够了就进隔离区，下一趟直接从下一个模型开始', async () => {
  // 用户 2026-11-20 的原话：「如果一个模型多次报输出已达上限的错，也把这个模型
  // 放入隔离区，使用下一个模型」。光挪一格不够 —— 下一轮还会轮回来、再撞两下，
  // 用户看到的是同一句半截话被反复截断。
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), truncatedSilent()],
      [routeKey('beta', 'one'), ok('换我接着写')],
    ]),
  })
  const opts = ceilingOpts('s-streak-quarantine')

  await drain(h.adapter.stream(opts)) // 账 = 1
  assert.equal(h.health.view(h.clock.ms, 1).quarantined.length, 0, '撞一次不算坏，不许隔离')
  await drain(h.adapter.stream(opts)) // 账 = 2 → 攒够

  const rows = h.health.view(h.clock.ms, 1).quarantined
  assert.deepEqual(rows.map((row) => row.key), [routeKey('alpha', 'one')], '攒够次数就该躺进隔离名单')
  assert.equal(rows[0].code, 'MAX_TOKENS_STREAK', '记的是「老是撞上限」，不是某个上游错误码')
  assert.equal(rows[0].sessionId, 's-streak-quarantine', '隔离按会话算，不去影响别的会话')

  // 事件日志里要能看出「为什么」：用户翻日志时该看到它是被截断太多次，
  // 而不是某个上游报了错。
  const streaks = h.events.filter((event) => event.kind === 'ceiling-streak')
  assert.equal(streaks.length, 1, '攒够时记一条')
  assert.equal(streaks[0].provider, 'alpha')
  assert.equal(streaks[0].model, 'one')
  assert.equal(streaks[0].count, 2)

  // 下一趟真的从下一个模型开始 —— 这才是用户要的效果。
  h.llm.calls.length = 0
  const next = await drain(h.adapter.stream(ceilingOpts('s-streak-quarantine')))
  assert.deepEqual(commands(h.llm), [routeKey('beta', 'one')], '隔离之后不该再轮回来')
  assert.equal(textOf(next), '换我接着写')
})

await check('撞上限攒够的隔离不跨会话：别的会话照样从队首开始', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), truncatedSilent()],
      [routeKey('beta', 'one'), ok('不该轮到我')],
    ]),
  })
  const opts = ceilingOpts('s-streak-a')
  await drain(h.adapter.stream(opts))
  await drain(h.adapter.stream(opts)) // 攒够，alpha 在 s-streak-a 里被隔离

  h.llm.calls.length = 0
  await drain(h.adapter.stream(ceilingOpts('s-streak-b')))
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')], '另一个会话里它没撞过墙，凭什么绕开它')
})

await check('连着撞上限时，占着的并发名额要跟着交还，否则轮换等于没发生', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const betaKey = routeKey('beta', 'one')
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one', concurrency: 1 }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [alphaKey, truncatedSilent()],
      [betaKey, ok('换我接着写')],
    ]),
  })
  const opts = ceilingOpts('s-rotate-lease')

  await drain(h.adapter.stream(opts)) // 账 = 1
  assert.equal(h.limits.holds(alphaKey, 's-rotate-lease'), true, '第一轮还占着')
  await drain(h.adapter.stream(opts)) // 账 = 2 → 攒够，交还租约
  assert.equal(
    h.limits.holds(alphaKey, 's-rotate-lease'),
    false,
    '攒够轮换次数就该把名额还回去 —— 攥着它会把「轮到别人」这件事顶掉',
  )
  h.llm.calls.length = 0
  await drain(h.adapter.stream(opts))
  assert.equal(commands(h.llm)[0], betaKey, '名额交还之后，下一趟才真的能轮到 beta')
})

await check('压缩会话 / 起标题这类内部调用不参与撞上限的账', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), truncatedSilent()],
      [routeKey('beta', 'one'), ok('不该轮到我')],
    ]),
  })
  const opts = { ...ceilingOpts('s-purpose'), purpose: 'session-title' }

  // 连着两次内部调用都撞上限：它们共用 sessionId，却和用户看到的这一轮无关。
  await drain(h.adapter.stream(opts))
  await drain(h.adapter.stream(opts))

  h.llm.calls.length = 0
  await drain(h.adapter.stream(ceilingOpts('s-purpose')))
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')], '内部调用不该替用户把账记上')
})

await check('没有 sessionId 就不记账：宁可死磕一个模型，也不能把账算到别人头上', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), truncatedSilent()],
      [routeKey('beta', 'one'), ok('不该轮到我')],
    ]),
  })
  const opts = { provider: ROUTE, model: 'auto', messages: [user('写一篇长的')] }

  await drain(h.adapter.stream(opts))
  await drain(h.adapter.stream(opts))
  h.llm.calls.length = 0
  await drain(h.adapter.stream(opts))
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')])
  assert.equal(h.adapter.ceiling.size, 0)
})

await check('队列里只剩一个候选时无处可换：不轮换，也不记假的换人日志', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    settings: { enabled: false },
    scripts: new Map([
      [routeKey('alpha', 'one'), truncatedSilent()],
      [routeKey('beta', 'one'), ok('不该轮到我')],
    ]),
  })
  const opts = ceilingOpts('s-single')
  await drain(h.adapter.stream(opts))
  await drain(h.adapter.stream(opts))
  h.llm.calls.length = 0
  await drain(h.adapter.stream(opts))
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')], '总开关关掉时永远用队首')
  assert.equal(h.events.filter((event) => event.kind === 'ceiling-rotate').length, 0, '换不成人就不该写日志')
})

// 5c · 本机网络没通时不带「继续」
await check('本机网络故障：重试与换人都不带「继续」（网线没通，继续是空话）', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), localNetwork()],
      [routeKey('beta', 'one'), ok('网络回魂了')],
    ]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('写一首诗')] }))
  assert.equal(textOf(chunks), '网络回魂了')

  // 本机网络挂掉时，alpha 的两跳都不该带「继续」；换到 beta 也不该带。
  for (const call of h.llm.calls) {
    assert.equal(
      lastUserText(call.messages),
      '写一首诗',
      `${call.key} 不该带「继续」，实际最后一条是：${lastUserText(call.messages)}`,
    )
    assert.equal(call.messages.length, 1, `${call.key} 不该往请求里追加消息`)
  }
})

await check('链路层错误码（TRANSPORT）：同样不带「继续」', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), transportFail()],
      [routeKey('beta', 'one'), ok('好了')],
    ]),
  })

  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('写一首诗')] }))
  for (const call of h.llm.calls) {
    assert.equal(lastUserText(call.messages), '写一首诗', `${call.key} 不该带「继续」`)
  }
})

// 5d · 话说到一半被掐断：这不是本机网络，换人那一跳要带「继续」
await check('流没正常收尾（code 也是 TRANSPORT）：换人时带上「继续」', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), streamCut()],
      [routeKey('beta', 'one'), ok('接着写完了')],
    ]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('写一首诗')] }))
  assert.equal(textOf(chunks), '接着写完了')

  const last = h.llm.calls[h.llm.calls.length - 1]
  assert.equal(last.key, routeKey('beta', 'one'), '该换到下一个候选')
  assert.equal(lastUserText(last.messages), '继续', '流被掐断后换人，要带「继续」接上下文')
  // 同一个模型的原样重发仍旧不带「继续」—— 半句话都没有，没什么可接的。
  assert.equal(lastUserText(h.llm.calls[0].messages), '写一首诗', '同模型重发要原样')
})

await check('流没等到 completion event：算限流歇一会儿，不隔离一整天', async () => {
  // 2026-11-28 用户报的那条，逐字：code 是 TRANSPORT，文案说的是「话说到一半
  // 被掐断」。以前它落进隔离分支，这个模型当天就不再被用了；而它其实只是这一趟
  // 没写完 —— 歇一会儿、重发一趟多半就能接上。
  const alphaKey = routeKey('alpha', 'one')
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [alphaKey, streamCutCompletion()],
      [routeKey('beta', 'one'), ok('换人接着写完了')],
    ]),
    settings: { cooldownSec: 45 },
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('写一首诗')], sessionId: 's1' }))
  assert.equal(textOf(chunks), '换人接着写完了', '被掐断的那个让开，下一个接上')
  assert.deepEqual(h.health.view(h.clock.ms, 1).quarantined, [], '这不该记成「今天出不了东西」')
  assert.equal(h.cooldowns.has(alphaKey), true, '该进冷却表')
  const remaining = h.cooldowns.remaining(alphaKey)
  assert.ok(remaining > 40_000 && remaining <= 45_000, `冷却时长该用设置页那个值（45 秒），实际 ${remaining}ms`)
  assert.equal(h.events.some((event) => event.kind === 'quarantine'), false, '一条 quarantine 都不该有')
  const row = h.events.find((event) => event.kind === 'cooldown')
  assert.equal(row.code, 'TRANSPORT', '事件里保留上游原来的码，别改写成 RATE_LIMIT')
  // 换人那一跳要带「继续」：半句话已经说出去了，得接上下文。
  const last = h.llm.calls[h.llm.calls.length - 1]
  assert.equal(lastUserText(last.messages), '继续', '掐断之后换人，要带「继续」')
})

await check('远端 5xx 照旧会被重试 —— 网络判据不能把该救的失败一起摁掉', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), upstream5xx()],
      [routeKey('beta', 'one'), ok('顶上了')],
    ]),
  })

  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('写一首诗')] }))
  assert.deepEqual(commands(h.llm), [
    routeKey('alpha', 'one'),
    routeKey('alpha', 'one'),
    routeKey('alpha', 'one'),
    routeKey('beta', 'one'),
  ], '远端 5xx 仍应走「先原样重发，再换人」')

  // 同模型重发不带「继续」；换到第二个模型才带。
  assert.equal(lastUserText(h.llm.calls[1].messages), '写一首诗', '换账号重发要原样')
  assert.equal(lastUserText(h.llm.calls[3].messages), '继续', '换人这一跳才带「继续」')
})

await check('本机网络故障仍会隔离 —— 隔离语义没被这次改动动过', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), localNetwork()],
      [routeKey('beta', 'one'), ok('顶上')],
    ]),
  })

  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('写一首诗')] }))
  const view = h.health.view(h.clock.ms, 1)
  assert.deepEqual(view.quarantined.map((row) => row.key), [routeKey('alpha', 'one')], '本机网络挂掉确实产不出东西，该隔离')
  // 隔离日志里的 continues 应该是 0 —— 它如实记录了「这一跳没带继续」。
  const row = h.events.find((event) => event.kind === 'quarantine')
  assert.equal(row.continues, 0, '日志要如实反映没带「继续」')
  assert.equal(row.code, 'SERVER')
})

// 6 · 跨过重置时间后复活
await check('跨过设定的重置时间：重新从第一个模型开始尝试', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), quota()],
      [routeKey('beta', 'one'), ok('今天的活')],
    ]),
  })

  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.equal(h.health.view(h.clock.ms, 1).quarantined.length, 1)

  // 次日 00:30 —— 还没到 1 点，仍然算「今天」。
  h.clock.ms = new Date(2026, 1, 15, 0, 30, 0).getTime()
  h.llm.calls.length = 0
  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.deepEqual(commands(h.llm), [routeKey('beta', 'one')], '重置时间之前隔离仍然有效')

  // 次日 01:05 —— 新的一天，坏模型复活。
  h.clock.ms = new Date(2026, 1, 15, 1, 5, 0).getTime()
  h.llm.calls.length = 0
  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one'), routeKey('alpha', 'one'), routeKey('alpha', 'one'), routeKey('beta', 'one')],
    '过了重置时间应重新从第一个模型开始')
})

// 7 · 队列耗尽
await check('全部被隔离且不允许硬试：直接报错，不再打扰上游', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }],
    settings: { retryWhenAllQuarantined: false },
    scripts: new Map([[routeKey('alpha', 'one'), quota()]]),
  })

  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  h.llm.calls.length = 0
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.equal(finishOf(chunks)?.reason?.failure?.code, 'NO_CANDIDATES')
  assert.deepEqual(commands(h.llm), [], '不允许硬试时一个上游请求都不该发')
})

await check('空队列：给出可操作的报错', async () => {
  const h = await harness({ order: [], scripts: new Map() })
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.equal(finishOf(chunks)?.reason?.failure?.code, 'NO_CANDIDATES')
  assert.match(finishOf(chunks)?.reason?.failure?.message ?? '', /还是空的/)
})

// 8 · 把同模型重试次数设成 0
await check('重试次数设 0：每换个模型只试一次', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    settings: { sameModelRetries: 0 },
    scripts: new Map([[routeKey('alpha', 'one'), quota()], [routeKey('beta', 'one'), ok('好')]]),
  })
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.equal(textOf(chunks), '好')
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one'), routeKey('beta', 'one')])
})

// 8.5 · 卡住超时：太久没有输出就当失败，换人
await check('卡住超时：连着设定的秒数一个字都不吐，就当失败换人', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    settings: { idleTimeoutSec: 1, sameModelRetries: 0 },
    // 挂着不回：既不吐 chunk 也不结束 —— 连接活着，但没有然后。
    scripts: new Map([
      [routeKey('alpha', 'one'), () => (async function* () {
        await new Promise((resolve) => { setTimeout(resolve, 5_000) })
      })()],
      [routeKey('beta', 'one'), ok('换我上')],
    ]),
  })
  const startedAt = Date.now()
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('写')] }))
  const elapsed = Date.now() - startedAt

  assert.equal(textOf(chunks), '换我上', '卡住的那个被换掉，下一个接着答')
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one'), routeKey('beta', 'one')])
  assert.ok(elapsed >= 900, `应该真的等满了 1 秒，实际 ${elapsed}ms`)
  assert.ok(elapsed < 4_000, `不该等满三秒多才动手，实际 ${elapsed}ms`)

  const rows = h.health.view(h.clock.ms, 1).quarantined
  assert.equal(rows.length, 1, '卡住的模型要进隔离名单')
  assert.equal(rows[0].code, 'IDLE_TIMEOUT')
  assert.match(rows[0].message, /超过 1 秒没有任何输出/)
})

await check('卡住超时：思考增量也算「还在动」，不打断', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }],
    settings: { idleTimeoutSec: 1, sameModelRetries: 0 },
    // 每 400ms 吐一个 reasoning 增量，连吐三次，正好跨过 1 秒的线。
    scripts: new Map([[routeKey('alpha', 'one'), () => (async function* () {
      for (let i = 0; i < 3; i += 1) {
        await new Promise((resolve) => { setTimeout(resolve, 400) })
        yield { type: 'reasoning-delta', text: '嗯' }
      }
      yield { type: 'block-end', block: { type: 'reasoning' } }
      yield { type: 'text-delta', text: '想好了' }
      yield { type: 'block-end', block: { type: 'text' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()]]),
  })
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('写')] }))
  assert.equal(textOf(chunks), '想好了', '一直在动就不该被判成卡住')
  assert.equal(h.health.view(h.clock.ms, 1).quarantined.length, 0, '什么都没坏，不该隔离')
})

await check('卡住超时设 0 = 不管：愿意等多久就等多久', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }],
    settings: { idleTimeoutSec: 0, sameModelRetries: 0 },
    scripts: new Map([[routeKey('alpha', 'one'), () => (async function* () {
      await new Promise((resolve) => { setTimeout(resolve, 1_200) })
      yield { type: 'text-delta', text: '慢是慢，但来了' }
      yield { type: 'block-end', block: { type: 'text' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()]]),
  })
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('写')] }))
  assert.equal(textOf(chunks), '慢是慢，但来了')
  assert.equal(h.health.view(h.clock.ms, 1).quarantined.length, 0)
})

// 8.6 · 手动跳过：用户不等它自己超时，先把人换掉
await check('手动跳过：上游一个字都不吐时按下去，这一趟立刻让位给下一个', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    // 卡住超时给足 60 秒：这条用例要证的是「跳过比超时快」，不能让超时替它干活。
    settings: { idleTimeoutSec: 60, sameModelRetries: 0 },
    scripts: new Map([
      [routeKey('alpha', 'one'), () => (async function* () {
        // 永远不吐：模拟连接活着但上游在生产队列里排着。
        await new Promise(() => {})
      })()],
      [routeKey('beta', 'one'), ok('换我接着写')],
    ]),
  })

  const startedAt = Date.now()
  const running = drain(h.adapter.stream({
    provider: ROUTE,
    model: 'default',
    messages: [user('写')],
    sessionId: 'sess-skip',
  }))
  // 等这一趟真的挂到 alpha 上（`live` 有记录），再按跳过。
  await new Promise((resolve) => { setTimeout(resolve, 50) })
  assert.equal(h.adapter.liveFor('sess-skip')?.key, routeKey('alpha', 'one'), '按之前应当是 alpha 在跑')
  const outcome = h.adapter.skip({ sessionId: 'sess-skip', key: routeKey('alpha', 'one') })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.live, true, '它确实正在跑，要如实报')
  assert.equal(outcome.provider, 'alpha')

  const chunks = await running
  const elapsed = Date.now() - startedAt
  assert.equal(textOf(chunks), '换我接着写', '接力应当换到下一个模型上接着做完')
  assert.ok(elapsed < 5_000, `跳过要立刻生效，不该等到超时，实际 ${elapsed}ms`)
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one'), routeKey('beta', 'one')])

  const rows = h.health.view(h.clock.ms, 1).quarantined
  assert.equal(rows.length, 1, '被跳过的那一个要进隔离名单')
  assert.equal(rows[0].code, 'MANUAL_SKIP', '码要说清是「用户说的」，别冒充上游报错')
  assert.equal(rows[0].message, '用户点了跳过')
  assert.ok(h.events.some((event) => event.kind === 'skip' && event.key === routeKey('alpha', 'one')),
    `事件日志里要有一笔：${JSON.stringify(h.events)}`)
})

await check('手动跳过：不传 key 就跳「此刻正在跑的那个」', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    settings: { idleTimeoutSec: 60, sameModelRetries: 0 },
    scripts: new Map([
      [routeKey('alpha', 'one'), () => (async function* () { await new Promise(() => {}) })()],
      [routeKey('beta', 'one'), ok('来了')],
    ]),
  })
  const running = drain(h.adapter.stream({
    provider: ROUTE, model: 'default', messages: [user('写')], sessionId: 'sess-auto',
  }))
  await new Promise((resolve) => { setTimeout(resolve, 50) })
  const outcome = h.adapter.skip({ sessionId: 'sess-auto' })
  assert.equal(outcome.ok, true, '没给 key 时应当拿实时表里那个')
  assert.equal(outcome.key, routeKey('alpha', 'one'))
  const chunks = await running
  assert.equal(textOf(chunks), '来了')
})

await check('手动跳过：没在跑、也没给 key 时如实说没跳成', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }],
    scripts: new Map([[routeKey('alpha', 'one'), ok('好')]]),
  })
  const idle = h.adapter.skip({ sessionId: 'sess-nobody' })
  assert.deepEqual(idle, { ok: false }, '没有目标就不该假装做了点什么')
})

await check('手动跳过：跳过之后这一趟不再用它，下一次调用也从下一个开始', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    settings: { idleTimeoutSec: 60, sameModelRetries: 0 },
    scripts: new Map([
      [routeKey('alpha', 'one'), ok('我先')],
      [routeKey('beta', 'one'), ok('我后')],
    ]),
  })
  // 先正常跑一趟，让它记住 alpha 好用。
  const first = await drain(h.adapter.stream({
    provider: ROUTE, model: 'default', messages: [user('一')], sessionId: 'sess-next',
  }))
  assert.equal(textOf(first), '我先')
  // 用户看着它不满意（慢、或者答得不对），在没跑的时候也能点名跳过：
  // 前端那颗按钮点的就是「这一行显示的那个模型」。
  const outcome = h.adapter.skip({ sessionId: 'sess-next', key: routeKey('alpha', 'one') })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.live, false, '没在跑，如实报 false')
  const second = await drain(h.adapter.stream({
    provider: ROUTE, model: 'default', messages: [user('二')], sessionId: 'sess-next',
  }))
  assert.equal(textOf(second), '我后', '隔离了就不该再排到队首')
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one'), routeKey('beta', 'one')])
})

// 8.7 · 换人时的实时表：整轮都在，且分清「在等」和「在吐字」
await check('换人显示：换过去等「继续」的那几秒，实时表已经指向新的那个', async () => {
  // 这段等待正是用户看到「还在显示上一个模型」的时刻：早先 `live` 只包住
  // 单次请求，一换人就是空的，界面只好回落到「上一趟是谁」。
  const seen = []
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    settings: { sameModelRetries: 0 },
    scripts: new Map([[routeKey('alpha', 'one'), quota()], [routeKey('beta', 'one'), ok('好')]]),
    onWait: () => {
      const hit = h.adapter.liveFor('sess-swap')
      seen.push(hit === undefined ? undefined : { key: hit.key, streaming: hit.streaming })
    },
  })
  const chunks = await drain(h.adapter.stream({
    provider: ROUTE, model: 'default', messages: [user('写')], sessionId: 'sess-swap',
  }))
  assert.equal(textOf(chunks), '好')
  assert.deepEqual(seen, [{ key: routeKey('beta', 'one'), streaming: false }],
    '等「继续」的那几秒就该报 beta，而且是「在等」不是「在吐字」')
  // 整轮结束了才收摊。
  assert.equal(h.adapter.liveFor('sess-swap'), undefined, '跑完就该把这一格清掉')
})

await check('换人显示：中途每换一个候选都会立刻改口，不是等下一趟', async () => {
  const seen = []
  const h = await harness({
    order: [
      { provider: 'alpha', model: 'one' },
      { provider: 'beta', model: 'one' },
      { provider: 'beta', model: 'two' },
    ],
    settings: { sameModelRetries: 0 },
    scripts: new Map([
      [routeKey('alpha', 'one'), quota()],
      [routeKey('beta', 'one'), quota()],
      [routeKey('beta', 'two'), ok('终于好')],
    ]),
    onWait: () => { seen.push(h.adapter.liveFor('sess-chain')?.key) },
  })
  const chunks = await drain(h.adapter.stream({
    provider: ROUTE, model: 'default', messages: [user('写')], sessionId: 'sess-chain',
  }))
  assert.equal(textOf(chunks), '终于好')
  assert.deepEqual(seen, [routeKey('beta', 'one'), routeKey('beta', 'two')],
    '两次等待各自报的应当是即将去试的那个')
})

await check('换人显示：正在吐字时标记为 streaming，「还没开口」不算进去', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }],
    settings: { sameModelRetries: 0 },
    scripts: new Map([[routeKey('alpha', 'one'), async function* () {
      // 先探一眼：请求已经在飞了，这一刻应当是 streaming。
      yield { type: 'text-delta', index: 0, text: '先吐一个字' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }]]),
  })
  const chunks = await drain(h.adapter.stream({
    provider: ROUTE, model: 'default', messages: [user('写')], sessionId: 'sess-live',
  }))
  assert.equal(textOf(chunks), '先吐一个字')
  assert.equal(h.adapter.liveFor('sess-live'), undefined, '收工就清掉')
})

await check('换人显示：会话标题这类内部调用不占这一格', async () => {
  let during
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }],
    settings: { sameModelRetries: 0 },
    scripts: new Map([[routeKey('alpha', 'one'), async function* () {
      during = h.adapter.liveFor('sess-internal')
      yield { type: 'text-delta', index: 0, text: '标题' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }]]),
  })
  await drain(h.adapter.stream({
    provider: ROUTE, model: 'default', messages: [user('起标题')], sessionId: 'sess-internal', purpose: 'session-title',
  }))
  assert.equal(during, undefined, '共用 sessionId 的内部调用不该在会话页闪一下')
})

// 9 · 补发节奏：每次换人带「继续」之前先等一等
await check('补发节奏：每次「继续」之前都先等一等，首次请求不等', async () => {
  const h = await harness({
    order: [
      { provider: 'alpha', model: 'one' },
      { provider: 'beta', model: 'one' },
      { provider: 'beta', model: 'two' },
    ],
    settings: { sameModelRetries: 0 },
    scripts: new Map([
      [routeKey('alpha', 'one'), quota()],
      [routeKey('beta', 'one'), quota()],
      [routeKey('beta', 'two'), ok('好')],
    ]),
  })
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.equal(textOf(chunks), '好')
  // 两次带「继续」的跳（第二、三个模型），每跳之前各等一次；首发不等。
  assert.deepEqual(h.waits, [5000, 5000], '每个带「继续」的跳都该等一次')
})

await check('补发节奏：同模型原样重发不等，只有带「继续」的跳才等', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    settings: { sameModelRetries: 2 },
    scripts: new Map([[routeKey('alpha', 'one'), quota()], [routeKey('beta', 'one'), ok('好')]]),
  })
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.equal(textOf(chunks), '好')
  // alpha 首发 + 两次原样重发都不等（它们带 0 条「继续」）；换到 beta 那一跳才等一次。
  assert.deepEqual(commands(h.llm), [
    routeKey('alpha', 'one'), routeKey('alpha', 'one'), routeKey('alpha', 'one'),
    routeKey('beta', 'one'),
  ])
  assert.deepEqual(h.waits, [5000], '只有换人那一跳在等')
})

await check('补发节奏：0 秒 = 不等待，回到旧行为', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    settings: { continueDelaySec: 0 },
    scripts: new Map([[routeKey('alpha', 'one'), quota()], [routeKey('beta', 'one'), ok('好')]]),
  })
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.equal(textOf(chunks), '好')
  assert.deepEqual(h.waits, [], '设成 0 时一次都不该等')
})

await check('补发节奏：等待期间用户按了停止，不再打注定被取消的请求', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    settings: { continueDelaySec: 5 },
    scripts: new Map([[routeKey('alpha', 'one'), quota()], [routeKey('beta', 'one'), ok('不该出现')]]),
  })
  const controller = new AbortController()
  // 一睡下去就按停止 —— 醒来后必须立刻收手。
  const realSleep = h.adapter.sleep
  h.adapter.sleep = async (ms, signal) => { await realSleep(ms, signal); controller.abort() }
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [], signal: controller.signal }))
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one'), routeKey('alpha', 'one'), routeKey('alpha', 'one')], '中止后不该再碰下一个模型')
  assert.equal(finishOf(chunks)?.reason?.failure?.code, 'QUOTA', '交出的仍是上一个候选的真实结局')
  assert.equal(textOf(chunks), '', '不该出现下一个模型的文字')
})

// 10 · 总开关
await check('关掉接力：退化为只使用第一个模型', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    settings: { enabled: false },
    scripts: new Map([[routeKey('alpha', 'one'), ok('只有我')], [routeKey('beta', 'one'), ok('不该出现')]]),
  })
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.equal(textOf(chunks), '只有我')
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')])
})

// 10 · 目录过滤
await check('插件自己的路由被排除在候选之外', async () => {
  const h = await harness({
    order: [{ provider: ROUTE, model: 'auto' }, { provider: 'alpha', model: 'one' }],
    scripts: new Map([[routeKey('alpha', 'one'), ok('正常')]]),
  })
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.equal(textOf(chunks), '正常')
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')], '不该调用自己')
})

await check('清单里不存在的模型被跳过（换掉 provider 之后不留死路由）', async () => {
  const h = await harness({
    order: [{ provider: 'ghost', model: 'gone' }, { provider: 'alpha', model: 'one' }],
    scripts: new Map([[routeKey('alpha', 'one'), ok('还行')]]),
  })
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.equal(textOf(chunks), '还行')
  assert.deepEqual(commands(h.llm), [routeKey('alpha', 'one')])
})

await check('路由确实没挂适配器（NO_ADAPTER）也算「这个模型现在不行」', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([[routeKey('alpha', 'one'), noAdapter()], [routeKey('beta', 'one'), ok('顶上了')]]),
  })
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [] }))
  assert.equal(textOf(chunks), '顶上了')
  assert.equal(h.health.view(h.clock.ms, 1).quarantined.length, 1)
})

// 11 · 适配器契约
await check('适配器契约：providerInfo / listModels / resolveModel / retryPolicy', async () => {
  const h = await harness({ order: [{ provider: 'alpha', model: 'one' }], scripts: new Map() })

  assert.deepEqual(h.adapter.providerInfo(ROUTE), { id: ROUTE, name: '模型接力' })

  const models = await h.adapter.listModels(ROUTE)
  assert.equal(models.length, 1)
  assert.equal(models[0].provider, ROUTE)
  assert.equal(models[0].id, 'default')
  assert.equal(models[0].name, '默认模板')
  assert.ok(Array.isArray(models[0].inputModalities))

  const info = await h.adapter.resolveModel(ROUTE, 'default')
  assert.equal(info.id, 'default')
  assert.equal(info.name, '默认模板')
  assert.equal(info.context.contextWindow, 8192, '应声明队列里第一个候选的上下文窗口')
  // 这条路由**一个档位都不声明**：它背后是一串各有各档位表的模型，报并集就是
  // 说谎 —— 报过的档位在队列变动（或目录还没扫完）之后失效，宿主会拿
  // UNSUPPORTED_REASONING_EFFORT 把整轮拒掉。档位整体缩回队列内部，见 `#effortFor`。
  assert.equal('reasoning' in info, false, '模板本身不该有档位表')

  const policy = h.adapter.providerRetryPolicy(ROUTE)
  assert.equal(policy.mode, 'normal')
  assert.equal(policy.maxRetries, 0)
  // 形状必须是摊平的：宿主直接采用这个对象，llm-retry 读的是顶层字段。
  assert.equal(typeof policy.initialDelayMs, 'number')
  assert.equal(typeof policy.maxDelayMs, 'number')
  assert.equal(typeof policy.jitterRatio, 'number')
  assert.equal('backoff' in policy, false, '不能交出嵌套的 backoff 形状')

  const prepared = await h.adapter.prepareCall(ROUTE, 'default')
  assert.equal(prepared.model.id, 'default')
  assert.equal(typeof prepared.stream, 'function')
})

// 12.5 · 上下文窗口：对外声明队首候选的窗口（不是全队最窄），每行可覆盖
await check('上下文窗口：对外声明第一个候选的窗口，行内覆盖优先，不再被最窄拖低', async () => {
  const h = await harness({
    order: [
      { provider: 'alpha', model: 'one' }, // 128k
      { provider: 'beta', model: 'one' }, // 32k —— 最窄
      { provider: 'gamma', model: 'one', contextWindow: 16_384 }, // 行内覆盖
    ],
    scripts: new Map([
      [routeKey('alpha', 'one'), ok('好了')],
      [routeKey('beta', 'one'), ok('好了')],
      [routeKey('gamma', 'one'), ok('好了')],
    ]),
  })
  // 目录里 alpha=128k、beta=32k；gamma 没被问到，但行内覆盖给了 16k。
  h.llm.resolveModelInfo = async (provider, model) => (model === 'one'
    ? { provider, model, context: { contextWindow: provider === 'alpha' ? 128_000 : 32_000 } }
    : undefined)
  // 宿主改口后要忘掉旧答案才会重问（见「asked 不是永久结论」那条）。
  h.catalog.forgetAsked()
  await h.catalog.refresh()
  await h.catalog.fillModelFacts()

  // headContextWindow：第一个候选优先，行内覆盖优先于目录。
  const order = h.settings.get().templates[0].order
  assert.equal(h.catalog.headContextWindow(order), 128_000, '队首候选的窗口')
  assert.equal(h.catalog.narrowestContextWindow(order), 32_000, '最窄的窗口（保留原语义）')

  // 行内覆盖：把队首的 alpha 盖上 16k，对外声明就跟着变。
  const withOverride = [{ provider: 'alpha', model: 'one', contextWindow: 16_384 }, ...order.slice(1)]
  assert.equal(h.catalog.headContextWindow(withOverride), 16_384, '行内覆盖优先于目录')

  // resolveModel 用 head 而不是 narrowest。
  const info = await h.adapter.resolveModel(ROUTE, 'default')
  assert.equal(info.context.contextWindow, 128_000, '对外声明队首候选的窗口')
})

// 12 · 思考强度：每个候选按自己的档位表收档位
await check('思考强度：每个候选按自己的档位发，不认识的档位不发（也不留空键）', async () => {
  const h = await harness({
    order: [
      { provider: 'alpha', model: 'one', reasoningEffort: 'high' }, // 认识 → 发
      { provider: 'beta', model: 'one', reasoningEffort: 'low' }, // 不认识 → 不发
      { provider: 'beta', model: 'two', reasoningEffort: 'high' }, // 不支持档位 → 不发
    ],
    scripts: new Map([
      [routeKey('alpha', 'one'), quota()],
      [routeKey('beta', 'one'), quota()],
      [routeKey('beta', 'two'), ok('好了')],
    ]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('做点事')] }))
  assert.equal(textOf(chunks), '好了')

  const call = (key) => h.llm.calls.find((item) => item.key === key)
  assert.equal(call(routeKey('alpha', 'one')).effort, 'high', 'alpha/one 认识 high，应发下去')
  assert.equal(call(routeKey('beta', 'one')).hadEffort, false, 'beta/one 不认识 low，就不该带这个字段')
  assert.equal(call(routeKey('beta', 'two')).hadEffort, false, '不支持档位的模型完全不发档位')
})

await check('思考强度：路由级选择只在候选没专设、且它认识时生效', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), quota()],
      [routeKey('beta', 'one'), ok('好了')],
    ]),
  })

  // minimal 只有 beta/one 认识：轮到 alpha/one 时不该发，轮到 beta/one 时才发。
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', reasoningEffort: 'minimal', messages: [user('做点事')] }))
  assert.equal(textOf(chunks), '好了')

  const call = (key) => h.llm.calls.find((item) => item.key === key)
  assert.equal(call(routeKey('alpha', 'one')).hadEffort, false, 'alpha/one 不认识 minimal，不发')
  assert.equal(call(routeKey('beta', 'one')).effort, 'minimal', 'beta/one 认识 minimal，应发')
})

await check('思考强度：某个模型专设的档位优先于路由级的选择', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one', reasoningEffort: 'low' }],
    scripts: new Map([[routeKey('alpha', 'one'), ok('好了')]]),
  })

  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', reasoningEffort: 'high', messages: [user('做点事')] }))
  assert.equal(h.llm.calls[0].effort, 'low', '专设优先，不被路由级盖掉')
})

// 12.5 · 队列模板：每个模板就是模型选择器里的一个模型
const twoTemplates = () => ([
  { id: 'default', name: '默认模板', order: [{ provider: 'alpha', model: 'one' }] },
  { id: 'spare', name: '备用模板', order: [{ provider: 'beta', model: 'one' }] },
])

await check('模板即模型：listModels 一条模板一个模型，名字就是模板名', async () => {
  const h = await harness({ order: [], scripts: new Map(), settings: { templates: twoTemplates() } })
  const models = await h.adapter.listModels(ROUTE)
  assert.deepEqual(models.map((row) => row.id), ['default', 'spare'])
  assert.deepEqual(models.map((row) => row.name), ['默认模板', '备用模板'])
  assert.ok(models.every((row) => row.provider === ROUTE))
})

await check('选了哪个模板就跑哪条队列：模型 id 就是模板 id', async () => {
  const h = await harness({
    order: [],
    scripts: new Map([[routeKey('alpha', 'one'), ok('默认模板跑的')], [routeKey('beta', 'one'), ok('备用模板跑的')]]),
    settings: { templates: twoTemplates() },
  })

  const spare = await drain(h.adapter.stream({ provider: ROUTE, model: 'spare', messages: [user('用备用那套')] }))
  assert.equal(textOf(spare), '备用模板跑的')
  assert.deepEqual(commands(h.llm), [routeKey('beta', 'one')], '备选模板只该碰它自己队列里的模型')

  const dflt = await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('用默认那套')] }))
  assert.equal(textOf(dflt), '默认模板跑的')
  assert.deepEqual(commands(h.llm), [routeKey('beta', 'one'), routeKey('alpha', 'one')])
})

await check('认不出的模板 id 退回第一个模板，不报错（删掉的模板 / 老的 auto）', async () => {
  const h = await harness({
    order: [],
    scripts: new Map([[routeKey('alpha', 'one'), ok('兜底')]]),
    settings: { templates: twoTemplates() },
  })
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('老会话')] }))
  assert.equal(textOf(chunks), '兜底')
  assert.equal(finishOf(chunks)?.reason?.kind, 'stop')
})

await check('隔离按「会话 × 模板」分开：默认模板撞的墙不影响备用模板', async () => {
  const h = await harness({
    order: [],
    scripts: new Map([
      [routeKey('alpha', 'one'), quota('默认模板的额度用完了')],
      [routeKey('beta', 'one'), ok('备用模板好着呢')],
    ]),
    settings: { templates: twoTemplates() },
  })

  const first = await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('先跑默认')], sessionId: 's1' }))
  assert.equal(finishOf(first)?.reason?.kind, 'error', '默认模板里唯一的候选挂了')

  const spare = await drain(h.adapter.stream({ provider: ROUTE, model: 'spare', messages: [user('再跑备用')], sessionId: 's1' }))
  assert.equal(textOf(spare), '备用模板好着呢', '同一个会话换模板不该被另一条模板的隔离挡住')
})

// ── 限流：冷却，不是隔离 ────────────────────────────────────────────────────
//
// 用户报的原话：raccoon 的 deepseek-v4.1-flash「会因为限流而暂时不能用，而不是
// 今天一天都不能用」，报错里上游自己写着「~5s, exponential backoff, auto-resumes
// when the limit clears」。把它记成「今天出不了东西」是错的。

await check('限流：只冷却，不写进当日隔离名单', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [routeKey('alpha', 'one'), rateLimited()],
      [routeKey('beta', 'one'), ok('换人写完了')],
    ]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('跑一下')], sessionId: 's1' }))
  assert.equal(textOf(chunks), '换人写完了', '限流的那个让开，下一个接上')

  const view = h.health.view(h.clock.ms, 1)
  assert.deepEqual(view.quarantined, [], '限流绝不能被记成「今天出不了东西」')
  assert.equal(h.cooldowns.has(routeKey('alpha', 'one')), true, '它该进冷却表')

  const row = h.events.find((event) => event.kind === 'cooldown')
  assert.ok(row !== undefined, '事件日志里要有一条 cooldown，而不是 quarantine')
  assert.equal(row.code, 'RATE_LIMIT')
  assert.equal(h.events.some((event) => event.kind === 'quarantine'), false, '一条 quarantine 都不该有')
})

await check('限流：正在冷却的模型下一轮直接跳过，不算隔离也能让开', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const scripts = new Map([
    [alphaKey, rateLimited()],
    [routeKey('beta', 'one'), ok('还是我来')],
  ])
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts,
  })

  await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('第一轮')], sessionId: 's1' }))
  // 第二轮：alpha 还在冷却里，队首应该直接是 beta —— 一次 alpha 的请求都不该发。
  scripts.set(alphaKey, ok('我好了'))
  const before = h.llm.calls.length
  const second = await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('第二轮')], sessionId: 's1' }))

  assert.equal(textOf(second), '还是我来', '冷却中的模型被跳过，beta 接手')
  const touched = h.llm.calls.slice(before).map((call) => call.key)
  assert.deepEqual(touched, [routeKey('beta', 'one')], `冷却期间不该再打 alpha：${JSON.stringify(touched)}`)
})

await check('限流：冷却到点自动回来，不用等到明天', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const scripts = new Map([
    [alphaKey, rateLimited('rate limited, retry after 3s')],
    [routeKey('beta', 'one'), ok('先顶着')],
  ])
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts,
  })

  await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('第一轮')], sessionId: 's1' }))
  assert.equal(h.cooldowns.has(alphaKey), true)

  // 上游说 retry after 3s，就按 3 秒排 —— 不是设置里那个 60 秒。
  assert.ok(h.cooldowns.remaining(alphaKey) <= 3_000, `实际剩 ${h.cooldowns.remaining(alphaKey)}ms`)

  // 时间往前拨 3.1 秒：冷却该自己失效，队列重新从 alpha 开始。
  h.clock.ms += 3_100
  assert.equal(h.cooldowns.has(alphaKey), false, '到点就该自动解除')

  scripts.set(alphaKey, ok('我回来了'))
  const third = await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('第三轮')], sessionId: 's1' }))
  assert.equal(textOf(third), '我回来了', '冷却结束后还是从队首那个模型开始')
})

await check('限流：到点时替它跑的那一趟还没收工，就先别抢回队首', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const betaKey = routeKey('beta', 'one')
  const scripts = new Map([
    [alphaKey, rateLimited('rate limited, retry after 3s')],
    [betaKey, ok('先顶着')],
  ])
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts,
  })

  // 已经有一趟在跑（beta 正替它干活，那一条流还没收工）。
  const open = h.cooldowns.beginCall()

  await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('第一轮')], sessionId: 's1' }))
  assert.equal(h.cooldowns.has(alphaKey), true, '限流之后进冷却')

  // 上游说的等待时间到了 —— 但替它跑的那一趟还没跑完。
  h.clock.ms += 3_100
  assert.equal(h.cooldowns.remaining(alphaKey), 0, '等待时间确实已经结束')
  assert.equal(h.cooldowns.held(alphaKey), true, '它现在是「等这一趟跑完」')
  assert.equal(h.cooldowns.has(alphaKey), true, '那一趟还在跑，先别回队首')

  // 界面上要说得清楚：不是「还要 0 秒」，而是「等这一趟跑完」。
  const held = h.cooldowns.view().find((row) => row.key === alphaKey)
  assert.equal(held?.held, true, 'view() 里要标成 held')
  assert.equal(held?.remainingMs, 0)

  scripts.set(alphaKey, ok('我回来了'))
  const before = h.llm.calls.length
  const second = await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('第二轮')], sessionId: 's1' }))
  assert.deepEqual(h.llm.calls.slice(before).map((call) => call.key), [betaKey], '这一轮还得让顶着的那一个跑')
  assert.equal(textOf(second), '先顶着')

  // 那一趟收工了 —— 它这才归队。
  h.cooldowns.endCall(open)
  assert.equal(h.cooldowns.has(alphaKey), false, '替它跑的收工了，就该归队')

  const third = await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('第三轮')], sessionId: 's1' }))
  assert.equal(textOf(third), '我回来了', '归队之后从它起头')
})

await check('限流：替它跑的那一趟收工时，不管成功还是报错，都算「跑完了」', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const scripts = new Map([
    [alphaKey, rateLimited('too many requests, retry after 3s')],
    [routeKey('beta', 'one'), ok('先顶着')],
  ])
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts,
  })

  const open = h.cooldowns.beginCall()
  await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('第一轮')], sessionId: 's1' }))
  h.clock.ms += 3_100
  assert.equal(h.cooldowns.held(alphaKey), true)

  // `stream()` 的 finally 会调 `endCall` —— 成功、报错、被取消都走这一条路。
  h.cooldowns.endCall(open)
  assert.equal(h.cooldowns.held(alphaKey), false, '收工就算跑完了')
  scripts.set(alphaKey, ok('我回来了'))
  const next = await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('第二轮')], sessionId: 's1' }))
  assert.equal(textOf(next), '我回来了', '那一趟收工了，就该它上')
})

await check('请求太大：不接力、不隔离，原样交回让宿主去压缩', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const betaKey = routeKey('beta', 'one')
  // 用户报的原话（billion-context 拦下来时就是这么写的），码是 HTTP_422。
  const oversize = failing(
    'HTTP_422',
    '422: {"type":"server_error","code":"bili_gate_oversize_refusal","message":"refused this request locally: this body would go to the provider uncompressed — but its core text alone (~5,001,529 tok floor estimate from 20,006,116 B / 4) exceeds the model context window (1,000,000); the provider rejects it and every retry re-sends the same oversized history"}',
  )
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([[alphaKey, oversize], [betaKey, ok('下一个')]]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('大文件')], sessionId: 's1' }))
  assert.equal(finishOf(chunks)?.reason?.kind, 'error')
  assert.equal(finishOf(chunks)?.reason?.failure?.code, 'CONTEXT_WINDOW_EXCEEDED', '要改判成超长，宿主才认得')
  // 关键的一条：**不能**再去碰下一个模型 —— 换人只会把同一坨 20MB 再发一遍。
  assert.deepEqual(commands(h.llm), [alphaKey], '不该换人')
  assert.equal(h.events.filter((event) => event.kind === 'quarantine').length, 0, '也不该隔离')
})

await check('请求太大：不带「太大」字样的 422 照旧接力，别把普通报错认成超长', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const betaKey = routeKey('beta', 'one')
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([[alphaKey, failing('HTTP_422', '422 参数不合法：字段 reasoning_content 缺失')], [betaKey, ok('我来')]]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('跑一下')], sessionId: 's1' }))
  assert.equal(textOf(chunks), '我来', '该换人还是得换')
  assert.equal(commands(h.llm).at(-1), betaKey, '轮到下一个模型了')
  assert.equal(h.events.some((event) => event.kind === 'quarantine' && event.provider === 'alpha'), true, '这个模型确实坏了')
})

await check('限流：同一个模型剩下的重发全部跳过，不往上游的队列里再塞请求', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [alphaKey, rateLimited()],
      [routeKey('beta', 'one'), ok('我来')],
    ]),
    // 每个候选本来要试 3 次（1 + sameModelRetries 2）；限流之后只该打 1 次。
    settings: { sameModelRetries: 2 },
  })

  await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('跑一下')], sessionId: 's1' }))
  const alphaCalls = h.llm.calls.filter((call) => call.key === alphaKey)
  assert.equal(alphaCalls.length, 1, `限流之后不该再重发：实际打了 ${alphaCalls.length} 次`)
})

await check('限流：产出内容之后冷却立刻摘掉，不白等剩下的时间', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const scripts = new Map([
    [alphaKey, rateLimited('rate limited, retry after 600s')],
    [routeKey('beta', 'one'), ok('先顶着')],
  ])
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts,
  })

  await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('第一轮')], sessionId: 's1' }))
  assert.equal(h.cooldowns.has(alphaKey), true)

  // 手动解掉冷却，让 alpha 回到队列；它一旦写出内容，冷却就该被删干净。
  h.cooldowns.clear()
  scripts.set(alphaKey, ok('我好了'))
  await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('第二轮')], sessionId: 's1' }))
  assert.equal(h.cooldowns.has(alphaKey), false, '产出内容说明早就缓过来了')
})

await check('限流：上游没说时间时用设置里的 cooldownSec，0 表示不冷却（回到隔离老路）', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const make = (settings) => harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [alphaKey, rateLimited('too many requests')],
      [routeKey('beta', 'one'), ok('换人')],
    ]),
    settings,
  })

  const slow = await make({ cooldownSec: 120 })
  await drain(slow.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('跑')], sessionId: 's1' }))
  const remaining = slow.cooldowns.remaining(alphaKey)
  assert.ok(remaining > 110_000 && remaining <= 120_000, `该按 120 秒冷却，实际 ${remaining}ms`)

  const off = await make({ cooldownSec: 0 })
  await drain(off.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('跑')], sessionId: 's1' }))
  assert.equal(off.cooldowns.has(alphaKey), false, '0 = 不冷却')
  assert.equal(off.health.view(off.clock.ms, 1).quarantined.length, 1, '关掉冷却就回到「隔离到明天」的老行为')
})

await check('限流：冷却不分会话 —— 限流是上游账号的事，换个会话也得等', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const scripts = new Map([
    [alphaKey, rateLimited()],
    [routeKey('beta', 'one'), ok('这边也换人')],
  ])
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts,
  })

  await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('甲会话')], sessionId: 's1' }))
  // 换一个完全不同的会话：隔离不会跨会话，冷却会。
  const before = h.llm.calls.length
  await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('乙会话')], sessionId: 's2' }))
  const touched = h.llm.calls.slice(before).map((call) => call.key)
  assert.deepEqual(touched, [routeKey('beta', 'one')], `冷却该跨会话生效：${JSON.stringify(touched)}`)
})

await check('限流：bili 的 throttle 码（没有 rate-limited 那句话）也算冷却，不隔离', async () => {
  // 用户 2026-11-27 报的那条的**裸形态**：只有 bili 自己的码，message 里不再
  // 复述一句 `rate-limited`。以前这种会被判成「模型今天坏了」隔离到明天。
  const holdKey = routeKey('alpha', 'one')
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [holdKey, failing('bili_throttle_hold', '{"type":"rate_limit_error","code":"bili_throttle_hold","retryable":true}')],
      [routeKey('beta', 'one'), ok('换人写完了')],
    ]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('跑一下')], sessionId: 's1' }))
  assert.equal(textOf(chunks), '换人写完了', '被闸门挡住的那个让开，下一个接上')
  assert.deepEqual(h.health.view(h.clock.ms, 1).quarantined, [], '这是一次排队，不是「今天出不了东西」')
  assert.equal(h.cooldowns.has(holdKey), true, '该进冷却表')
  assert.equal(h.events.some((event) => event.kind === 'quarantine'), false, '一条 quarantine 都不该有')
  const row = h.events.find((event) => event.kind === 'cooldown')
  assert.equal(row.code, 'bili_throttle_hold', '事件里保留上游原来的码，别改写成 RATE_LIMIT')
})

await check('余额不足（哪怕外面套着 429）：隔离，不当限流冷却', async () => {
  // 用户 2026-11-29 报的那条：modelscope 的余额不足被包在 429 里，判据当时只看
  // 状态码，于是「没钱了」被当成「排队」，每 30 秒重试一次、每次都被顶回来。
  const broke = routeKey('alpha', 'one')
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [broke, balanceDue()],
      [routeKey('beta', 'one'), ok('换人写完了')],
    ]),
  })

  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('跑一下')], sessionId: 's1' }))
  assert.equal(textOf(chunks), '换人写完了', '没钱的那个让开，下一个接上')
  assert.equal(h.cooldowns.has(broke), false, '余额不足不该进冷却表 —— 它等三十秒也不会好')
  const view = h.health.view(h.clock.ms, 1)
  assert.deepEqual(view.quarantined.map((row) => row.key), [broke], '该按「今天出不了东西」隔离')
  assert.equal(view.quarantined[0].code, 'QUOTA', '码原样保留')
  assert.equal(h.events.some((event) => event.kind === 'cooldown'), false, '一条 cooldown 都不该有')
  const row = h.events.find((event) => event.kind === 'quarantine')
  assert.match(String(row.message), /insufficient balance/, '事件里留着上游的原话，用户一眼看出是没钱')
})

await check('限流判据：只看明确的限流信号，502 / 超时 / 网络中断都不算', async () => {
  const { isTransientFailure, retryAfterFromMessage } = await import('../lib/cooldown.js')

  // 该算的：码本身，以及上游把 429 包成 SERVER / UNKNOWN 的那些文本。
  assert.equal(isTransientFailure({ code: 'RATE_LIMIT' }), true)
  assert.equal(isTransientFailure({ code: 'SERVER', message: 'upstream rate-limited 4 consecutive request(s)' }), true)
  assert.equal(isTransientFailure({ code: 'UNKNOWN', message: 'Too Many Requests' }), true)
  assert.equal(isTransientFailure({ code: 'SERVER', message: 'HTTP 429' }), true)
  assert.equal(isTransientFailure({ code: 'SERVER', message: 'request throttled, slow down' }), true)

  // 「流没正常收尾」也算「过一会儿自己会好」—— 话说到一半被掐断，重发一趟
  // 多半就能接上，没道理让它今天一整天不再被使用。两种说法都要认。
  assert.equal(
    isTransientFailure({ code: 'TRANSPORT', message: 'upstream stream ended before a completion event; this turn may be incomplete' }),
    true,
    '没等到 completion event（2026-11-28 用户报的那条）',
  )
  assert.equal(
    isTransientFailure({ code: 'TRANSPORT', message: 'Stream ended without finish_reason' }),
    true,
    '没拿到 finish_reason（同一毛病的另一种说法）',
  )

  // 不该算的：这些是「真出问题」或「本机网络」，冷却它们会让队列反复撞同一堵墙。
  assert.equal(isTransientFailure({ code: 'SERVER', message: 'upstream returned 502 Bad Gateway' }), false)
  assert.equal(isTransientFailure({ code: 'TIMEOUT', message: 'request timed out after 300s' }), false)
  assert.equal(isTransientFailure({ code: 'TRANSPORT', message: 'fetch failed' }), false)
  assert.equal(isTransientFailure({ code: 'QUOTA', message: 'insufficient balance' }), false)
  assert.equal(isTransientFailure({ code: 'EMPTY_RESPONSE' }), false)
  assert.equal(isTransientFailure(undefined), false)
  // Cloudflare 的 502 说明页正文就写着 "invalid or incomplete response" —— 那是
  // 网关坏了，不是模型的话说到一半被掐断。只认强证据就是为了挡住这一条。
  assert.equal(
    isTransientFailure({
      code: 'SERVER',
      message: '502 {"detail":"The origin web server returned an invalid or incomplete response to Cloudflare."}',
    }),
    false,
    '网关的「响应不完整」不是模型的「话没说完」',
  )

  // 从文本里读「什么时候再来」。
  const now = Date.parse('2026-11-04T08:44:40.000Z')
  assert.equal(
    retryAfterFromMessage('until 2026-11-04T08:44:44.803Z (~5s, exponential backoff)', now),
    4_803,
    '绝对时刻优先',
  )
  assert.equal(retryAfterFromMessage('rate limited, retry after 20s', now), 20_000)
  assert.equal(retryAfterFromMessage('try again in 1500 ms', now), 1_500)
  assert.equal(retryAfterFromMessage('slow down (~5s)', now), 5_000)
  assert.equal(retryAfterFromMessage('too many requests', now), undefined, '没写时间就不猜')
})

await check('限流判据：429 与 bili 的 throttle 码算「忙」，不是「坏」', async () => {
  const { isTransientFailure } = await import('../lib/cooldown.js')

  // 用户 2026-11-27 报的那条原样贴进来。它在线上是以 `code=RATE_LIMIT` 到达的，
  // 但同一句话也可能只带 bili 自己的码 —— 两种都得认。
  const real = '429: {"type":"rate_limit_error","code":"bili_throttle_hold","stage":"forward","message":"upstream rate-limited 2 consecutive request(s) to api.203236.xyz; bili is holding outbound sends until 2026-11-27T14:08:20.713Z (~1s, exponential backoff) instead of amplifying — zero egress while held, auto-resumes when the limit clears (#4204)","retryable":true}'
  assert.equal(isTransientFailure({ code: 'RATE_LIMIT', message: real }), true)

  // 只有码、没有那句 `rate-limited` 的形态：光看码名的词根就得认出来。
  assert.equal(isTransientFailure({ code: 'bili_throttle_hold' }), true, '小写码也要认')
  assert.equal(isTransientFailure({ code: 'BILI_THROTTLE_HOLD' }), true)
  assert.equal(isTransientFailure({ code: 'bili_throttle_terminal' }), true)
  assert.equal(isTransientFailure({ code: 'UNKNOWN', message: 'bili_throttle_hold: holding outbound sends (~1s)' }), true)

  // 下划线形态：`_` 是词字符，旧判据的 `\b` 收尾在这类标准文案上根本不成立。
  assert.equal(isTransientFailure({ code: 'UNKNOWN', message: '{"type":"rate_limit_error"}' }), true)
  assert.equal(isTransientFailure({ code: 'UNKNOWN', message: 'rate_limit_exceeded' }), true)
  assert.equal(isTransientFailure({ code: 'RATE_LIMITED' }), true)
  assert.equal(isTransientFailure({ code: 'TOO_MANY_REQUESTS' }), true)

  // 协议级等价物与两种「账号满了」。
  assert.equal(isTransientFailure({ code: 'UNKNOWN', message: 'RESOURCE_EXHAUSTED: quota' }), true, 'gRPC 的 429')
  assert.equal(isTransientFailure({ code: 'SERVER', message: '529: {"type":"overloaded_error","code":"overloaded"}' }), true)
  assert.equal(
    isTransientFailure({ code: 'PI_AI_ERROR', message: 'This account has reached its concurrency limit (4). In-flight requests: 4. Please retry later' }),
    true,
  )

  // HTTP 层说了 429 就是 429，适配器给什么码都不改这个事实。
  assert.equal(isTransientFailure({ code: 'UNKNOWN', message: 'upstream said no', status: 429 }), true)
  assert.equal(isTransientFailure({ code: 'UNKNOWN', message: 'upstream said no', status: '429' }), true, '状态码有时是字符串')

  // 反例：这些文本里也常出现「忙」的字眼，但线上真正见到的是网关坏了 / 磁盘打满。
  // 按文本一概收下来，等于把所有 5xx 都改成冷却，隔离名单形同虚设。
  assert.equal(
    isTransientFailure({ code: 'SERVER', message: '502 {"title":"Error 502: Bad gateway","detail":"The origin web server returned an invalid or incomplete response to Cloudflare. This typically indicates the origin is overloaded or misconfigured."}' }),
    false,
    'Cloudflare 说明页里的 overloaded 不算',
  )
  assert.equal(
    isTransientFailure({ code: 'SERVER', message: '503: {"message":"system disk overloaded (current: 99.1%, threshold: 98%)","type":"new_api_error"}' }),
    false,
    '中转自报磁盘打满不算',
  )
  assert.equal(isTransientFailure({ code: 'SERVER', message: '503: {"message":"all accounts are temporarily unavailable, please retry later"}' }), false)
  assert.equal(isTransientFailure({ code: 'INVALID_CREDENTIAL', message: 'invalid api key' }), false)
  assert.equal(isTransientFailure({ code: 'UNKNOWN', status: 500, message: 'internal error' }), false)
})

await check('限流判据：余额/额度耗尽压住 429 —— 钱的问题不是排队', async () => {
  const { isTransientFailure, looksLikeQuotaExhausted } = await import('../lib/cooldown.js')

  // 线上原样（2026-11-29）：modelscope 把「没钱了」包在 429 里。
  const modelscope = '429: {"message":"insufficient balance","request_id":"511ea448-8153-45db-bf34-ce455d07d77a"}'
  assert.equal(looksLikeQuotaExhausted({ code: 'QUOTA', message: modelscope }), true, '认得出是钱的问题')
  assert.equal(isTransientFailure({ code: 'QUOTA', message: modelscope }), false, '不能因为状态码是 429 就判成限流')
  assert.equal(isTransientFailure({ code: 'QUOTA', status: 429, message: modelscope }), false, 'status 数字也不能翻案')
  assert.equal(isTransientFailure({ code: 'QUOTA', status: '429', message: modelscope }), false, 'status 字符串同样不能')

  // 同一类问题的其它写法（全部逐字抄自线上事件日志）。
  const sameKind = [
    { code: 'QUOTA', status: 429, message: '429: {"message":"Today\'s free usage is used up. It resets at 00:00 UTC, in 17 h 40 min.","type":"insufficient_quota","code":"insufficient_quota"}' },
    { code: 'RATE_LIMIT', status: 429, message: '429: {"message":"Today\'s free quota for GINKA-free has run out. It resets at 11-30 00:00 (Beijing time)"}' },
    { code: 'INVALID_REQUEST', message: '400: {"message":"余额不足","type":"protocol_bridge_error"}' },
    { code: 'PI_AI_ERROR', message: 'Insufficient account balance' },
    { code: 'AUTH', message: '403: {"message":"预扣费额度失败, 用户剩余额度: ¥0.009964, 需要预扣费额度: ¥0.088400"}' },
    { code: 'UNKNOWN', message: 'You exceeded your current quota, please check your plan and billing details' },
    { code: 'UNKNOWN', message: 'insufficient_user_quota' },
  ]
  for (const failure of sameKind) {
    assert.equal(isTransientFailure(failure), false, `该按隔离走：${failure.message.slice(0, 60)}`)
  }
  // 码是模态、原文没说话时，码名自己就是「钱」的意思 —— 信它一回。
  assert.equal(isTransientFailure({ code: 'QUOTA' }), false, '只有码也该隔离')
  assert.equal(looksLikeQuotaExhausted({ code: 'QUOTA' }), true)
  assert.equal(looksLikeQuotaExhausted({ code: 'INVALID_CREDENTIAL', message: 'invalid api key' }), false, '凭证失效不是额度')

  // 反例：真正的排队信号一条都不能被这条新判据误伤 —— 尤其 `429` 本身、
  // `too many requests`、`rate-limited`、`concurrency limit`。
  assert.equal(isTransientFailure({ code: 'UNKNOWN', message: 'upstream said no', status: 429 }), true, '没提钱的 429 仍是限流')
  assert.equal(isTransientFailure({ code: 'RATE_LIMIT', message: '429: too many requests' }), true)
  assert.equal(isTransientFailure({ code: 'QUOTA', message: '429: upstream rate-limited 4 consecutive request(s)' }), true, '码名叫 QUOTA 也不翻原文的案')
  assert.equal(isTransientFailure({ code: 'SERVER', message: 'upstream rate-limited 4 consecutive request(s)' }), true, '没提钱的原文照旧算限流')
  assert.equal(
    isTransientFailure({ code: 'PI_AI_ERROR', message: 'This account has reached its concurrency limit (4). In-flight requests: 4.' }),
    true,
    '「并发满了」不是「额度没了」',
  )
  assert.equal(isTransientFailure({ code: 'UNKNOWN', message: 'RESOURCE_EXHAUSTED: quota' }), true, 'gRPC 的 429 照旧')
})

await check('并发上限：0 / 小数 / 负数都当「没设」，超过 16 收到 16', async () => {
  assert.equal(concurrencyOf(0), undefined, '0 是「不限制」，不是「谁都不许用」')
  assert.equal(concurrencyOf(-1), undefined)
  assert.equal(concurrencyOf(2.5), undefined)
  assert.equal(concurrencyOf('3'), undefined)
  assert.equal(concurrencyOf(undefined), undefined)
  assert.equal(concurrencyOf(1), 1)
  assert.equal(concurrencyOf(MAX_CONCURRENCY), MAX_CONCURRENCY)
  assert.equal(concurrencyOf(MAX_CONCURRENCY + 99), MAX_CONCURRENCY)
})

await check('并发记账：座位是会话级租约，同一个会话占一次就够', async () => {
  const key = routeKey('alpha', 'one')
  const table = new Concurrency({ now: () => 1_000 })
  assert.equal(table.usable(key, 2, 's1'), true, '没人占')
  assert.equal(table.hold(key, 2, 's1'), true)
  assert.equal(table.used(key), 1)
  assert.equal(table.pinnedKey('s1'), key, '租约要能查到钉在哪个候选上')
  assert.equal(table.usable(key, 2, 's1'), true, '自己占着也算能用（换账号重发不该被自己挡住）')
  assert.equal(table.usable(key, 2, 's2'), true, '还有一格')
  table.hold(key, 2, 's2')
  assert.equal(table.used(key), 2)
  assert.equal(table.usable(key, 2, 's3'), false, '满了')
  table.hold(key, 2, 's1')
  assert.equal(table.used(key), 2, '同一个会话再占一次不占新座位')
  assert.deepEqual(table.holders(key), ['s1', 's2'], '先来的排前面')
  table.free(key, 's1')
  assert.equal(table.used(key), 1)
  assert.equal(table.holds(key, 's1'), false)
  assert.equal(table.pinnedKey('s1'), undefined, '交还之后索引也要跟着清掉')
  table.free(key, 's2')
  assert.equal(table.used(key), 0)
  // 没设上限的候选根本不记账。
  assert.equal(table.hold(key, undefined, 's9'), false)
  assert.equal(table.used(key), 0)
})

await check('并发上限：名额是租约，一个会话连着跑两趟都还是它', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const betaKey = routeKey('beta', 'one')
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one', concurrency: 1 }, { provider: 'beta', model: 'one' }],
    scripts: new Map([[alphaKey, ok('alpha 说话')], [betaKey, ok('beta 顶上')]]),
    // 默认 5 秒收工冷却：正是这一条把「刚用完就换人」暴露出来。
    settings: { limitCooldownSec: 5 },
  })

  const first = await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [alphaKey], '第一趟当然用它')
  assert.equal(textOf(first), 'alpha 说话')
  assert.equal(h.limits.holds(alphaKey, 's1'), true, '写完了也照样占着 —— 这正是「一直占据」')

  // 同一个会话再发一句：还是它，不该因为「刚收工在歇」被换到 beta 上。
  const second = await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [alphaKey, alphaKey], `第二趟还得是 alpha：${JSON.stringify(commands(h.llm))}`)
  assert.equal(textOf(second), 'alpha 说话')

  // 另一个会话就没这么好运：它得排在租约后面。
  const other = await drain(runS1(h, 's2'))
  assert.deepEqual(commands(h.llm), [alphaKey, alphaKey, betaKey], 's1 还占着 alpha，s2 只能用 beta')
  assert.equal(textOf(other), 'beta 顶上')
})

await check('并发上限：拿到名额之后，排队更靠前的也不会被抢走', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const betaKey = routeKey('beta', 'one')
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one', concurrency: 1 }],
    scripts: new Map([[alphaKey, ok('alpha 说话')], [betaKey, ok('beta 说话')]]),
  })

  const first = await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [alphaKey], '第一趟按优先级用没设上限的 alpha')

  // 让 s1 先拿到 beta 的名额，再把 alpha 隔离掉 —— 下一趟只剩 beta 时它必须还在。
  h.limits.hold(betaKey, 1, 's1')
  h.health.markBroken(alphaKey, { code: 'SERVER', message: 'alpha 挂了', at: h.clock.ms, sessionId: 's1' })
  h.llm.calls.length = 0

  const second = await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [betaKey], '手里攥着的名额要用上，不能因为排后面就飘走')
  assert.equal(textOf(second), 'beta 说话')
  assert.equal(h.limits.holds(betaKey, 's1'), true, '用完仍然占着')
})

await check('并发上限：这个模型报错了才交还名额', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const betaKey = routeKey('beta', 'one')
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one', concurrency: 1 }, { provider: 'beta', model: 'one' }],
    scripts: new Map([
      [alphaKey, async function* () {
        assert.equal(h.limits.holds(alphaKey, 's1'), true, '跑的时候必须是占着的')
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: 'alpha 挂了' } } }
      }],
      [betaKey, ok('beta 顶上')],
    ]),
  })

  const chunks = await drain(runS1(h))
  assert.equal(textOf(chunks), 'beta 顶上')
  assert.equal(h.limits.holds(alphaKey, 's1'), false, '报错了就该把名额还回去')
  assert.equal(h.limits.coolingMs(alphaKey), 0, '交还时不叠收工冷却：限流冷却表已经在管这段时间了')
})

await check('并发上限：会话结束了就把名额还回去，并让它歇一会儿', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one', concurrency: 1 }, { provider: 'beta', model: 'one' }],
    scripts: new Map([[alphaKey, ok('alpha 说话')]]),
    settings: { limitCooldownSec: 5 },
  })

  await drain(runS1(h))
  assert.equal(h.limits.holds(alphaKey, 's1'), true)
  // 宿主关掉会话时发的那一条事件（index.js 里订的就是它）。
  assert.equal(h.limits.freeSession('s1'), 1, '应该真的还掉一格')
  assert.equal(h.limits.holds(alphaKey, 's1'), false)
  assert.equal(h.limits.used(alphaKey), 0)
  // 名额是真的让出来了（会话不会再回来），所以该歇 —— 别人 0.1 秒后顶进去，
  // 撞的是上游还没落账的那份配额。
  assert.equal(h.limits.coolingMs(alphaKey), 5_000, '交还之后该歇 5 秒')
  assert.equal(h.limits.usable(alphaKey, 1, 's2'), false, '别人要等这 5 秒')
  assert.equal(h.limits.usable(alphaKey, 1, 's1'), true, '关掉的那个会话本人无所谓，反正不会再回来')
  // 不继续歇的写法仍然可用（会话结束但立刻要给下一个人用）。
  const h2 = await harness({
    order: [{ provider: 'alpha', model: 'one', concurrency: 1 }, { provider: 'beta', model: 'one' }],
    scripts: new Map([[alphaKey, ok('alpha 说话')]]),
    settings: { limitCooldownSec: 5 },
  })
  await drain(runS1(h2))
  h2.limits.freeSession('s1', { cool: false })
  assert.equal(h2.limits.coolingMs(alphaKey), 0, 'cool: false 就立刻可接')
})

await check('并发上限：占着却再也不用的会话，名额会被收回去', async () => {
  const key = routeKey('alpha', 'one')
  let now = 1_000
  const table = new Concurrency({ now: () => now, idleMs: 10 * 60 * 1000 })
  table.hold(key, 1, 'gone')
  assert.equal(table.usable(key, 1, 's2'), false, '刚坐下，别人进不来')

  // 会话还开着，但十来分钟没碰过这个模型 —— 那格一直占着只是白占。
  now += 10 * 60 * 1000
  assert.equal(table.usable(key, 1, 's2'), true, '闲置太久就该收回去给别人用')
  assert.equal(table.used(key), 0, '收回去之后账上不该还留着它')
  assert.equal(table.pinnedKey('gone'), undefined, '索引也要一起清掉')

  // 一直在用的会话不该被收：每次 hold 都会把时间戳刷新。
  table.hold(key, 1, 'busy')
  for (let minute = 0; minute < 5; minute += 1) {
    now += 9 * 60 * 1000
    table.hold(key, 1, 'busy')
  }
  assert.equal(table.usable(key, 1, 's2'), false, '一直在用的人不该被当成闲置')
  assert.equal(table.holds(key, 'busy'), true)
})

await check('并发上限：别的会话占着就跳过它，会话顺着队列往下走', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const betaKey = routeKey('beta', 'one')
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one', concurrency: 1 }, { provider: 'beta', model: 'one' }],
    scripts: new Map([[alphaKey, ok('alpha 说话')], [betaKey, ok('beta 顶上')]]),
  })
  h.limits.hold(alphaKey, 1, 'other')

  const chunks = await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [betaKey], 'alpha 被占满，这一趟该直接找 beta')
  assert.equal(textOf(chunks), 'beta 顶上')
})

await check('并发上限：还有余量就照用，不因为「有人在用」就让位', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one', concurrency: 2 }],
    scripts: new Map([[alphaKey, ok('alpha 说话')]]),
  })
  h.limits.hold(alphaKey, 2, 'other')

  const chunks = await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [alphaKey], '上限 2、只占了一格，应该照用')
  assert.equal(textOf(chunks), 'alpha 说话')
  assert.equal(h.limits.used(alphaKey), 2, '自己这一格留着，别人的也没被顺手清掉')
  assert.equal(h.limits.holds(alphaKey, 's1'), true, '跑完仍然占着')
  assert.equal(h.limits.holds(alphaKey, 'other'), true, '别人的占用不该被自己顺手清掉')
})

await check('并发上限：换人的时候，前面被别的会话放出来的模型会被拉回来顶替', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const spareKey = routeKey('alpha', 'two')
  const betaKey = routeKey('beta', 'one')
  let h
  const scripts = new Map([
    [alphaKey, async function* () {
      // 就在这一趟跑着的时候，别的会话把排在前面的那个（设了上限的）放出来了。
      h.limits.free(spareKey, 'other')
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: 'alpha 挂了' } } }
    }],
    [spareKey, ok('备用的顶上')],
    [betaKey, ok('beta 顶上')],
  ])
  h = await harness({
    order: [
      { provider: 'alpha', model: 'one', concurrency: 1 },
      { provider: 'alpha', model: 'two', concurrency: 1 },
      { provider: 'beta', model: 'one' },
    ],
    scripts,
  })
  h.limits.hold(spareKey, 1, 'other')

  const chunks = await drain(runS1(h))
  const seen = commands(h.llm)
  assert.equal(seen.includes(betaKey), false, `放出来的模型排在 beta 前面，就该用它：${JSON.stringify(seen)}`)
  assert.equal(seen.at(-1), spareKey, `最后一个该是它：${JSON.stringify(seen)}`)
  assert.equal(textOf(chunks), '备用的顶上')
  assert.equal(h.limits.holds(alphaKey, 's1'), false, 'alpha 报错就该把名额交还')
})

await check('并发上限：自己刚用过的候选被放出来也不回头', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const betaKey = routeKey('beta', 'one')
  let h
  const scripts = new Map([
    [alphaKey, async function* () {
      // alpha 自己就是那个「设了上限的」—— 它在失败的同时把自己的名额还了，
      // 换到下一个之后不该因此又把它捡回来重试。
      h.limits.free(alphaKey, 's1')
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: 'alpha 挂了' } } }
    }],
    [betaKey, ok('beta 顶上')],
  ])
  h = await harness({
    order: [{ provider: 'alpha', model: 'one', concurrency: 1 }, { provider: 'beta', model: 'one' }],
    scripts,
  })

  await drain(runS1(h))
  const seen = commands(h.llm)
  const firstBeta = seen.indexOf(betaKey)
  assert.ok(firstBeta > 0, `alpha 该先被试：${JSON.stringify(seen)}`)
  assert.equal(
    seen.slice(firstBeta).includes(alphaKey),
    false,
    `换到 beta 之后不该再回头打 alpha：${JSON.stringify(seen)}`,
  )
})

await check('并发上限：全队都被占满时不硬闯，也不隔离任何人', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const betaKey = routeKey('beta', 'one')
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one', concurrency: 1 }, { provider: 'beta', model: 'one', concurrency: 1 }],
    scripts: new Map([[alphaKey, ok('alpha 说话')], [betaKey, ok('beta 说话')]]),
  })
  // 两个**不同**的会话各占一格：租约的定义就是「一个会话钉在一个模型上」，
  // 用同一个会话号占两个模型，第二次会先把第一次的还掉（这是有意的语义，
  // 不是 bug —— 一个会话同时只该待在一个模型上）。
  h.limits.hold(alphaKey, 1, 'other-a')
  h.limits.hold(betaKey, 1, 'other-b')

  const chunks = await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [], '一个都不该打，硬闯只会撞出假故障')
  assert.equal(finishOf(chunks)?.reason?.kind, 'error')
  assert.equal(h.health.view(h.clock.ms, 1).quarantined.length, 0, '「没空位」不是模型的错，谁都不该被隔离')
  // 放开一个之后下一趟就能用了。
  h.limits.free(alphaKey, 'other-a')
  const again = await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [alphaKey])
  assert.equal(textOf(again), 'alpha 说话')
})

await check('并发收工冷却：最后一格还回去才开始歇，跟着时钟走，到点自己恢复', async () => {
  const key = routeKey('alpha', 'one')
  let now = 1_000
  const table = new Concurrency({ now: () => now, cooldownMs: () => 5_000 })
  table.hold(key, 2, 's1')
  table.hold(key, 2, 's2')
  table.free(key, 's1')
  assert.equal(table.coolingMs(key), 0, '还有人占着就不算收工，不该开始歇')
  assert.equal(table.usable(key, 2, 's3'), true, '还空着一格，别人本来就能进')
  table.free(key, 's2')
  assert.equal(table.coolingMs(key), 5_000, '最后一格还回去 → 歇 5 秒')
  assert.equal(table.usable(key, 2, 's3'), false, '歇着的时候新会话进不来')
  assert.equal(table.usable(key, 2, 's2'), true, '刚收工的那个会话自己回来不歇（否则连发两句就被换模型）')
  const rows = table.view(new Map([[key, { cap: 2, provider: 'alpha', model: 'one' }]]))
  assert.equal(rows[0]?.coolingMs, 5_000, '视图要带上剩余冷却，设置页/队列才有得显示')
  now += 1_000
  assert.equal(table.coolingMs(key), 4_000, '跟着时钟往前走')
  now += 4_000
  assert.equal(table.coolingMs(key), 0, '到点就清掉，不留垃圾')
  assert.equal(table.usable(key, 2, 's3'), true)
  // 设置里填 0 就是不歇 —— 老行为，一个字节都不该变慢。
  const quick = new Concurrency({ now: () => now, cooldownMs: () => 0 })
  quick.hold(key, 1, 's1')
  quick.free(key, 's1')
  assert.equal(quick.coolingMs(key), 0)
  assert.equal(quick.usable(key, 1, 's2'), true)
})

await check('并发收工冷却：刚收工的候选先让给后面的，歇完自己回到队首', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const betaKey = routeKey('beta', 'one')
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one', concurrency: 1 }, { provider: 'beta', model: 'one' }],
    scripts: new Map([[alphaKey, ok('alpha 说话')], [betaKey, ok('beta 说话')]]),
    settings: { limitCooldownSec: 5 },
  })
  // 别的会话刚用完 alpha：最后一格还回去，进入收工冷却。
  h.limits.hold(alphaKey, 1, 'other')
  h.limits.free(alphaKey, 'other')

  const first = await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [betaKey], 'alpha 还在歇，这一趟该直接用后面的 beta')
  assert.equal(textOf(first), 'beta 说话')
  assert.equal(h.health.view(h.clock.ms, 1).quarantined.length, 0, '「在歇」不是故障，不许隔离')

  // 歇够了，队首还是它。
  h.clock.ms += 5_000
  const second = await drain(runS1(h, 's2'))
  assert.deepEqual(commands(h.llm), [betaKey, alphaKey], '冷却到点就该用回 alpha')
  assert.equal(textOf(second), 'alpha 说话')
})

await check('并发收工冷却：后面没人可用时先等这一小会儿，不误报「没模型」', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one', concurrency: 1 }],
    scripts: new Map([[alphaKey, ok('alpha 说话')]]),
    settings: { limitCooldownSec: 5 },
    sleepAdvancesClock: true,
  })
  h.limits.hold(alphaKey, 1, 'other')
  h.limits.free(alphaKey, 'other')

  const chunks = await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [alphaKey], '整条队列只有它，等完这 5 秒照样得用它')
  assert.equal(h.waits.at(-1), 5_000, `等的是冷却剩下的那点时间：${JSON.stringify(h.waits)}`)
  assert.equal(finishOf(chunks)?.reason?.kind, 'stop', '不该因为节流就报错')
  assert.equal(textOf(chunks), 'alpha 说话')
})

await check('并发收工冷却：设置成 0 就完全不歇', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one', concurrency: 1 }],
    scripts: new Map([[alphaKey, ok('alpha 说话')]]),
    settings: { limitCooldownSec: 0 },
  })
  h.limits.hold(alphaKey, 1, 'other')
  h.limits.free(alphaKey, 'other')
  assert.equal(h.limits.coolingMs(alphaKey), 0, '0 秒 = 立刻可以再用')

  const chunks = await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [alphaKey])
  assert.deepEqual(h.waits, [], '连一次等待都不该有')
  assert.equal(textOf(chunks), 'alpha 说话')
})

/**
 * 先把这个会话的隔离名单摆好，再开跑。
 *
 * 顺序很重要：健康表是「按逻辑日对齐」的，第一次访问当天状态时会把整份文件
 * 换成新的一天（`#aligned`）。先 `markBroken` 再对齐，那条记录会被当成昨天的
 * 东西一起扔掉 —— 用例会莫名其妙看到「隔离了却照样用它」。
 */
const quarantineFor = (h, key, sessionId = 's1', message = `${key} 挂了`) => {
  h.health.snapshot(h.clock.ms, h.settings.get().resetHour, sessionId, 'default')
  h.health.markBroken(key, { code: 'SERVER', message, at: h.clock.ms, sessionId })
}

await check('取消隔离：把排在前面、更好的模型放回来之后，下一趟就回到它', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const betaKey = routeKey('beta', 'one')
  const h = await harness({
    order: [
      { provider: 'alpha', model: 'one', concurrency: 1 },
      { provider: 'beta', model: 'one', concurrency: 1 },
    ],
    scripts: new Map([[alphaKey, ok('alpha 说话')], [betaKey, ok('beta 顶班')]]),
  })
  // alpha 今天撞过墙，于是这个会话临时用了排在后面的 beta（它也有上限，所以
  // 座位是真的钉在 beta 上 —— 这正是「临时顶班」留下的痕迹）。
  quarantineFor(h, alphaKey)
  const first = await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [betaKey], 'alpha 隔离着，这一趟只能用 beta')
  assert.equal(textOf(first), 'beta 顶班')
  assert.equal(h.limits.pinnedKey('s1'), betaKey, 'beta 设了上限，这一趟把它钉住了')

  // 用户跑到隔离区，把 alpha 那一条划掉 —— 用户原话：「我取消了某几个模型的隔离」。
  h.clock.ms += 1_000
  const cleared = h.health.clearRecord(h.clock.ms, 1, {
    sessionId: 's1',
    templateId: 'default',
    key: alphaKey,
    kind: 'quarantine',
  })
  assert.equal(cleared, true, '那条隔离记录该真的被删掉')
  h.llm.calls.length = 0

  const second = await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [alphaKey], `正主回来了就该回到队首，而不是继续用 beta：${JSON.stringify(commands(h.llm))}`)
  assert.equal(textOf(second), 'alpha 说话')
  assert.equal(h.limits.pinnedKey('s1'), alphaKey, '座位也要跟着换到它身上')
  assert.equal(h.limits.holds(betaKey, 's1'), false, '顶班腾出来的座位要还回去，别让它白占一格')
})

await check('取消隔离：等当前这个模型说完再换，不是说到一半就抽走', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const betaKey = routeKey('beta', 'one')
  let h
  const scripts = new Map([
    // beta 顶班这一趟跑着的时候，用户去把 alpha 放了回来 —— 这一趟必须让它写完。
    [betaKey, async function* () {
      h.health.clearRecord(h.clock.ms, 1, {
        sessionId: 's1', templateId: 'default', key: alphaKey, kind: 'quarantine',
      })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'beta 说完整了' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }],
    [alphaKey, ok('alpha 说话')],
  ])
  h = await harness({
    order: [
      { provider: 'alpha', model: 'one', concurrency: 1 },
      { provider: 'beta', model: 'one', concurrency: 1 },
    ],
    scripts,
  })
  quarantineFor(h, alphaKey)

  const first = await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [betaKey], '这一趟途中不许换人')
  assert.equal(textOf(first), 'beta 说完整了')

  h.llm.calls.length = 0
  const second = await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [alphaKey], '下一趟才开始用回 alpha')
})

await check('取消隔离：划掉的是排在后面的记录，不该把正在用的模型顶掉', async () => {
  const frontKey = routeKey('alpha', 'two')
  const pinnedKey = routeKey('beta', 'one')
  const behindKey = routeKey('alpha', 'one')
  const h = await harness({
    order: [
      { provider: 'alpha', model: 'two', concurrency: 1 },
      { provider: 'beta', model: 'one', concurrency: 1 },
      { provider: 'alpha', model: 'one', concurrency: 1 },
    ],
    scripts: new Map([[frontKey, ok('前面的说话')], [pinnedKey, ok('顶班说话')], [behindKey, ok('后面的说话')]]),
  })
  quarantineFor(h, frontKey, 's1', '前面的挂了')
  quarantineFor(h, behindKey, 's1', '后面的也挂了')
  await drain(runS1(h))
  assert.equal(h.limits.pinnedKey('s1'), pinnedKey, '只剩它可用，座位钉在它身上')

  // 划掉的是**排在后面**的那条：用户没把更好的模型放回来，就不该换人。
  h.clock.ms += 1_000
  h.health.clearRecord(h.clock.ms, 1, { sessionId: 's1', templateId: 'default', key: behindKey, kind: 'quarantine' })
  h.llm.calls.length = 0
  await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [pinnedKey], `排在后面被放回来不该抢走正在用的那个：${JSON.stringify(commands(h.llm))}`)
})

await check('取消隔离：顶班的没设并发上限时，本来就没有租约可谈，队列每趟自己重算', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const betaKey = routeKey('beta', 'one')
  const h = await harness({
    // beta 不设上限 —— 它只是「临时用一下」，没有任何座位。
    order: [{ provider: 'alpha', model: 'one', concurrency: 1 }, { provider: 'beta', model: 'one' }],
    scripts: new Map([[alphaKey, ok('alpha 说话')], [betaKey, ok('beta 顶班')]]),
  })
  quarantineFor(h, alphaKey)
  await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [betaKey])
  assert.equal(h.limits.pinnedKey('s1'), undefined, '没上限就没有座位')

  h.clock.ms += 1_000
  h.health.clearRecord(h.clock.ms, 1, { sessionId: 's1', templateId: 'default', key: alphaKey, kind: 'quarantine' })
  h.llm.calls.length = 0
  await drain(runS1(h))
  assert.deepEqual(commands(h.llm), [alphaKey], '队列每趟按隔离名单重算，放回来就到队首')
})

await check('计费归属：外层不再记路由名，真实模型自己落一笔', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const BRIDGE_KEY = Symbol.for('dsh-cost-meter.billion-context.v1')
  /** 假的 cost-meter 桥：只记「谁建了 scope」，`finish` 一律说「没覆盖」。 */
  const scopes = []
  const makeScope = (options) => {
    scopes.push(`${options?.provider}/${options?.model}`)
    return { run: (operation) => operation(), observe: () => {}, finish: async () => false }
  }
  const bridge = { createScope: (options) => makeScope(options) }
  globalThis[BRIDGE_KEY] = bridge
  try {
    assert.equal(ensureBillingAttribution(ROUTE, { enabled: () => true }).ok, true)
    const h = await harness({
      order: [{ provider: 'alpha', model: 'one' }],
      scripts: new Map([[alphaKey, ok('真名说话')]]),
    })
    // 假装自己是 cost-meter：顶层调用先建一个 scope，然后每一次 `next()` 都包在
    // `proxy.run(…)` 里 —— 这正是 `billing-stream.js` 的循环。
    const outer = bridge.createScope({ provider: ROUTE, model: 'default', sessionId: 's1' }, 1_000)
    assert.deepEqual(scopes, [], '外层是本路由，包装层不该给它建 scope')
    // 内层真的往上打时，cost-meter 会以**候选的** provider/model 再建一个。
    const realStream = h.llm.stream
    h.llm.stream = (options) => {
      bridge.createScope(options, 1_001)
      return realStream.call(h.llm, options)
    }

    const chunks = []
    const iterator = h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('跑')], sessionId: 's1' })[Symbol.asyncIterator]()
    for (;;) {
      const row = await outer.run(() => iterator.next())
      if (row.done === true) break
      chunks.push(row.value)
    }

    assert.equal(textOf(chunks), '真名说话', '内容照旧要交出来')
    // 外层的 scope 根本不该建 —— 它一建，cost-meter 就会拿路由名记一笔。
    assert.deepEqual(scopes, ['alpha/one'], `只有真实模型该建 scope：${JSON.stringify(scopes)}`)
    assert.equal(await outer.finish(), true, '外层该说「已经覆盖」，否则 cost-meter 会拿路由名再记一遍')
  } finally {
    releaseBillingAttribution()
    delete globalThis[BRIDGE_KEY]
  }
})

await check('计费归属：宿主换了异步上下文也认得出内层那一趟（凭据挂在参数上，不只靠上下文）', async () => {
  const BRIDGE_KEY = Symbol.for('dsh-cost-meter.billion-context.v1')
  const scopes = []
  const bridge = {
    createScope: (options) => {
      scopes.push(`${options?.provider}/${options?.model}`)
      return { run: (operation) => operation(), observe: () => {}, finish: async () => false }
    },
  }
  // 在一段「什么上下文都没有」的地方建好，等下用它模拟宿主自己另起的一段调度：
  // 从这上面跑出去的回调，ALS 里看不到我们的凭据 —— 真实宿主派发瀑布时就是这样。
  const elsewhere = new AsyncResource('model-failover:test-elsewhere')
  globalThis[BRIDGE_KEY] = bridge
  try {
    resetBillingAttributionStats()
    assert.equal(ensureBillingAttribution(ROUTE, { enabled: () => true }).ok, true)
    const outer = bridge.createScope({ provider: ROUTE, model: 'default', sessionId: 's1' }, 1_000)
    assert.deepEqual(scopes, [], '外层是本路由，不该建 scope')

    // 内层那次 `createScope()` 发生在宿主自己的调度里：ALS 断了，凭据还在参数上。
    // 外层的 `outer.run(…)` 对应 `billing-stream.js` 里那个 `proxy.run(() => iterator.next())`。
    const nested = { provider: 'alpha', model: 'one' }
    const inner = outer.run(() => dispatchNested(() => elsewhere.runInAsyncScope(() => bridge.createScope(nested, 1_001)), nested))
    assert.equal(typeof inner?.run, 'function', '内层照样要拿到真的 scope')
    assert.deepEqual(scopes, ['alpha/one'], `内层该按真名建 scope：${JSON.stringify(scopes)}`)

    // 外层收尾：认得出「已经覆盖」，不会再用路由名记一遍。
    assert.equal(await outer.finish(), true, '内层落过账，外层就该说自己覆盖了')

    // 反证：参数上不带凭据、上下文又断了，这一趟就不该算进外层 —— 说明凭据不是摆设。
    const stray = { provider: 'alpha', model: 'one' }
    elsewhere.runInAsyncScope(() => bridge.createScope(stray, 1_002))
    const status = billingAttributionStatus()
    assert.equal(status.billed, 1, `只有带凭据的那一趟算数：${JSON.stringify(status)}`)
    assert.equal(status.unbilled, 0)
  } finally {
    releaseBillingAttribution()
    delete globalThis[BRIDGE_KEY]
    elsewhere.emitDestroy()
  }
})

await check('计费归属：关掉开关、或者根本没有桥，就完全退回原来的行为', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const BRIDGE_KEY = Symbol.for('dsh-cost-meter.billion-context.v1')

  // 没有桥（没装 dsh-cost-meter）：装不上，也不能炸。
  delete globalThis[BRIDGE_KEY]
  const absent = ensureBillingAttribution(ROUTE, { enabled: () => true })
  assert.equal(absent.ok, false)
  assert.equal(absent.reason, 'no-bridge')
  assert.equal(releaseBillingAttribution(), false, '没装过就没什么可还原的')

  // 有桥但用户关掉了开关：外层照旧建 scope，记账回到路由名。
  const scopes = []
  const bridge = {
    createScope: (options) => {
      scopes.push(`${options?.provider}/${options?.model}`)
      return { run: (operation) => operation(), observe: () => {}, finish: async () => false }
    },
  }
  globalThis[BRIDGE_KEY] = bridge
  try {
    assert.equal(ensureBillingAttribution(ROUTE, { enabled: () => false }).ok, true)
    const h = await harness({
      order: [{ provider: 'alpha', model: 'one' }],
      scripts: new Map([[alphaKey, ok('谁都没记住我')]]),
    })
    const realStream = h.llm.stream
    h.llm.stream = (options) => {
      bridge.createScope(options, 1_002)
      return realStream.call(h.llm, options)
    }
    const outer = bridge.createScope({ provider: ROUTE, model: 'default', sessionId: 's1' }, 1_000)
    assert.deepEqual(scopes, ['model-failover/default'], '关掉时外层要照旧建 scope')
    const iterator = h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('跑')], sessionId: 's1' })[Symbol.asyncIterator]()
    for (;;) {
      const row = await outer.run(() => iterator.next())
      if (row.done === true) break
    }
    assert.equal(await outer.finish(), false, '关掉时不该冒认「已覆盖」')
    assert.deepEqual(scopes, ['model-failover/default', 'alpha/one'], '内层照旧被当成嵌套，自己不再建 scope')
  } finally {
    releaseBillingAttribution()
    delete globalThis[BRIDGE_KEY]
  }
})

await check('计费归属：重复装、卸载后还原，桥对象上不留多余的键', async () => {
  const BRIDGE_KEY = Symbol.for('dsh-cost-meter.billion-context.v1')
  const calls = []
  const original = (options) => {
    calls.push(options?.provider)
    return { run: (operation) => operation(), observe: () => {}, finish: async () => false }
  }
  const bridge = { createScope: original }
  globalThis[BRIDGE_KEY] = bridge
  try {
    assert.equal(ensureBillingAttribution(ROUTE, {}).ok, true)
    const wrapped = bridge.createScope
    assert.notEqual(wrapped, original, '真的包上了')
    assert.equal(ensureBillingAttribution(ROUTE, {}).reason, 'already', '再装一次不该叠第二层')
    assert.equal(bridge.createScope, wrapped, '还是同一个包装')

    assert.equal(releaseBillingAttribution(), true)
    assert.equal(bridge.createScope, original, '卸载要把原来的函数放回去')
    assert.equal(releaseBillingAttribution(), false, '卸载两次不该出问题')
  } finally {
    delete globalThis[BRIDGE_KEY]
  }
})

await check('计费归属：桥晚到、或者被换掉，都要自己接回去（别只试八次就收手）', async () => {
  const BRIDGE_KEY = Symbol.for('dsh-cost-meter.billion-context.v1')
  const scopes = []
  const makeBridge = (tag) => ({
    tag,
    createScope: (options) => {
      scopes.push(`${tag}:${options?.provider}/${options?.model}`)
      return { run: (operation) => operation(), observe: () => {}, finish: async () => false }
    },
  })

  delete globalThis[BRIDGE_KEY]
  try {
    // ① 本插件先起来，桥还没挂：装不上是正常的，不许抛。
    const early = ensureBillingAttribution(ROUTE, { enabled: () => true })
    assert.equal(early.ok, false)
    assert.equal(early.reason, 'no-bridge')

    // ② 桥晚到（cost-meter 后加载）—— 赋值那一刻就该被包好，不用等谁再来装一次。
    const late = makeBridge('late')
    globalThis[BRIDGE_KEY] = late
    const outerLate = bridge_create(late, ROUTE)
    assert.deepEqual(scopes, [], '晚到的桥也要立刻接管：外层不该建 scope')

    // ③ 桥被整个换掉（cost-meter 重载）：新对象同样要接上。
    const replaced = makeBridge('replaced')
    globalThis[BRIDGE_KEY] = replaced
    bridge_create(replaced, ROUTE)
    assert.deepEqual(scopes, [], '换过的桥也要立刻接管')

    // ④ 桥被删掉（`dispose()`）之后重新赋值：访问器跟着被删过，赋值那一刻没
    //    人接。真实流程里下一次派发会顺手补上 —— 这里就按真实流程走一遍。
    delete globalThis[BRIDGE_KEY]
    const again = makeBridge('again')
    globalThis[BRIDGE_KEY] = again
    dispatchNested(() => undefined)
    bridge_create(again, ROUTE)
    assert.deepEqual(scopes, [], '删掉重装的桥也要接管')

    // ⑤ 真的内层调用照样放行 —— 接管不是把所有人都摁住。
    const real = again.createScope({ provider: 'alpha', model: 'one' }, 1_000)
    assert.equal(typeof real?.run, 'function')
    assert.deepEqual(scopes, ['again:alpha/one'], '内层该照常建 scope')

    // ⑥ 状态自报：接上了，而且外层调用过。
    const status = billingAttributionStatus()
    assert.equal(status.attached, true)
    assert.ok(status.routed >= 3, `外层调用次数要记着：${status.routed}`)

    // ⑦ 卸载还原时不能把「装访问器那一刻的旧桥」写回去 —— 期间桥已经换过三次。
    assert.equal(releaseBillingAttribution(), true)
    assert.equal(globalThis[BRIDGE_KEY], again, '还原后全局上仍是最新的那座桥')
    assert.equal(typeof again.createScope, 'function')
    assert.equal(again[Symbol.for('model-failover.billing-attribution')], undefined, '标记要摘掉')
  } finally {
    releaseBillingAttribution()
    delete globalThis[BRIDGE_KEY]
  }
})

/** 拿一个假桥当 cost-meter 用：以本路由的身份建一次 scope（= 一次用户轮的开头）。 */
function bridge_create(bridge, route) {
  return bridge.createScope({ provider: route, model: 'default', sessionId: 's1' }, 1_000)
}

await check('计费归属：外层没落账时状态里看得见，不是只有翻账本才知道', async () => {
  const BRIDGE_KEY = Symbol.for('dsh-cost-meter.billion-context.v1')
  const bridge = {
    createScope: (options) => {
      const nested = options?.provider !== ROUTE
      return { run: (operation) => operation(), observe: () => {}, finish: async () => false }
    },
  }
  globalThis[BRIDGE_KEY] = bridge
  try {
    assert.equal(ensureBillingAttribution(ROUTE, { enabled: () => true }).ok, true)
    resetBillingAttributionStats()
    ensureBillingAttribution(ROUTE, { enabled: () => true })

    // 外层建了 scope、内层一次都没建 → 收尾时只能承认「没覆盖」。
    const stuck = bridge.createScope({ provider: ROUTE, model: 'default', sessionId: 's1' }, 1_000)
    assert.equal(await stuck.finish(), false, '内层没落账，就不能冒认已覆盖')
    const afterStuck = billingAttributionStatus()
    assert.ok(afterStuck.routed >= 1, '外层调用要记数')
    assert.ok(afterStuck.unbilled >= 1, '没落账的那一次要单独记着 —— 这就是「补丁没生效」的指纹')

    // 内层真的建了 scope（在凭据里记一笔）→ 外层才敢说覆盖了。
    const record = bridge.createScope({ provider: ROUTE, model: 'default', sessionId: 's1' }, 1_001)
    const done = await record.run(async () => {
      bridge.createScope({ provider: 'alpha', model: 'one' }, 1_002)
      return record.finish()
    })
    assert.equal(done, true, '内层落过账，外层就该说已覆盖')
    const afterGood = billingAttributionStatus()
    assert.ok(afterGood.billed >= 1, `落账次数要涨：${afterGood.billed}`)
  } finally {
    releaseBillingAttribution()
    delete globalThis[BRIDGE_KEY]
  }
})

await check('会话里的模型名：费用卡读到的 assistant/message 是真正跑的那个模型', async () => {
  // 这一条盯的是**用户看到的那张卡**：它不是读账本，而是读会话事件流里
  // `assistant/message.data.message.source.{provider,model}`，宿往往那里写的是外层身份
  // （= 本插件的路由名）。真名只在同一条消息的 `source.replayState.response` 里。
  const message = {
    role: 'assistant',
    id: 'm1',
    source: {
      kind: 'model',
      provider: ROUTE,
      model: 'default',
      replayState: { response: { kind: 'pi-ai', version: 2, provider: 'ginka', model: 'deepseek-v4.1-flash' } },
    },
  }
  const events = [
    { type: 'session', id: 's1', createdAt: 1 },
    { type: 'request/header', seq: 1, data: { header: { config: { provider: ROUTE, model: 'default' } } } },
    { type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, message, usage: { inputTokens: 10, outputTokens: 2 } } },
  ]
  const relabeled = relabelEvents(events, ROUTE)
  assert.notEqual(relabeled, events, '有可换的行就该给一份新数组')
  assert.equal(relabeled[2].data.message.source.provider, 'ginka')
  assert.equal(relabeled[2].data.message.source.model, 'deepseek-v4.1-flash')
  assert.equal(relabeled[2].data.usage.inputTokens, 10, '用量一个字节都不动')
  assert.equal(relabeled[2].data.message.source.replayState.response.provider, 'ginka', '重放凭据原样保留')
  assert.equal(events[2].data.message.source.provider, ROUTE, '原事件不许被改（它们是深冻结的）')

  // 没有 replayState、或本来就不是本路由的消息：连新数组都不该产生。
  const plain = [{ type: 'assistant/message', seq: 3, data: { message: { source: { kind: 'model', provider: 'alpha', model: 'one' } } } }]
  assert.equal(relabelEvents(plain, ROUTE), plain)
  const routeNoReplay = [{ type: 'assistant/message', seq: 4, data: { message: { source: { kind: 'model', provider: ROUTE, model: 'default' } } } }]
  assert.equal(relabelEvents(routeNoReplay, ROUTE), routeNoReplay, '真名缺席时保持原样，别凭空编一个')
})

await check('会话里的模型名：只有算钱的人看到真名，写盘的还是原样', async () => {
  // 宿主会话对象用的是私有字段，Proxy 的 get 必须把 this 钉在原对象上 —— 这里用
  // 一个带 `#log` 的类把这条契约锁住。
  class FakeSession {
    #log
    constructor(id, log) {
      this.#log = log
      this.id = id
    }
    get seq() {
      return this.#log.length
    }
    snapshotEvents(from = 0, to = this.#log.length) {
      return Object.freeze(this.#log.slice(from, to))
    }
    ownEvents() {
      return this.snapshotEvents(0)
    }
    eventAt(seq) {
      return this.#log[seq]
    }
    title() {
      return `会话 ${this.id}`
    }
  }
  const message = {
    role: 'assistant',
    id: 'm1',
    source: { kind: 'model', provider: ROUTE, model: 'default', replayState: { response: { provider: 'xxzl', model: 'deepseek-flash' } } },
  }
  const session = new FakeSession('s1', [
    { type: 'session', id: 's1', createdAt: 1 },
    { type: 'assistant/message', seq: 1, data: { message } },
  ])
  const service = { get: (id) => (id === 's1' ? session : undefined) }
  const original = service.get
  // 假的费用服务：`getTurnCost` 就是费用卡真正的入口（turn-cost.js:111 那两句），
  // `peek` 用来验「壳」本身是不是个正经会话对象。
  let captured
  const costMeter = {
    async getTurnCost(sessionId) {
      const live = service.get(sessionId)
      return live.snapshotEvents().map((event) => event.data?.message?.source?.provider).filter(Boolean)
    },
    async peek(sessionId) {
      captured = service.get(sessionId)
      return true
    },
  }
  const originalTurnCost = costMeter.getTurnCost
  const originalPeek = costMeter.peek
  try {
    assert.equal(installSessionLabels(service, { route: ROUTE, enabled: () => true }).ok, true)
    assert.equal(installCostReader(costMeter, { route: ROUTE, enabled: () => true }).ok, true)

    // ① 算钱的人：拿到的是壳，读出来是真名。
    const seen = await costMeter.getTurnCost('s1')
    assert.deepEqual(seen, ['xxzl'], `费用卡该看到真名：${JSON.stringify(seen)}`)

    // ② 换名的壳本身也得是个正经会话对象：属性透传、方法 bind 回原对象（私有字段）。
    await costMeter.peek('s1')
    const face = captured
    assert.notEqual(face, session, '算钱的上下文里取到的是壳')
    assert.equal(face.id, 's1', '别的属性照旧透传')
    assert.equal(face.title(), '会话 s1', '方法要 bind 回原对象（私有字段才活得下来）')
    assert.equal(face.seq, 2, '取值器也要对')
    assert.equal(face.snapshotEvents()[1].data.message.source.provider, 'xxzl')
    assert.equal(face.ownEvents()[1].data.message.source.model, 'deepseek-flash')
    assert.equal(face.eventAt(1).data.message.source.provider, 'xxzl')
    assert.equal(session.snapshotEvents()[1].data.message.source.provider, ROUTE, '原会话一个字节都没变')

    // ③ 最要紧的一条：**不在算钱的上下文里**（宿主写盘、分叉、做投影都是这样读的），
    //    拿到的必须是原对象 —— 否则等于改写宿主的持久数据。
    assert.equal(service.get('s1'), session, '不认识的读者拿到的就是原会话')
    assert.equal(service.get('nope'), undefined, '查不到的会话照样是 undefined')

    assert.equal(sessionLabelStatus().attached, true)
    // 换过多少条要能看见：接上了却一条都没换，和真的在换，是两回事。
    assert.ok(sessionLabelStatus().relabeled >= 3, `换过的条数要计数：${JSON.stringify(sessionLabelStatus())}`)

    // ④ 用户把开关关掉：立刻回到宿主原样，不用重启。
    installSessionLabels(service, { route: ROUTE, enabled: () => false })
    assert.equal(service.get('s1'), session, '关掉之后谁拿到的都是原对象')
    assert.deepEqual(await costMeter.getTurnCost('s1'), [ROUTE], '关掉之后费用卡也回到路由名')
  } finally {
    assert.equal(releaseSessionLabels(), true)
    assert.equal(service.get, original, '卸载要把 sessions.get 还原')
    assert.equal(costMeter.getTurnCost, originalTurnCost, '卸载要把费用服务的方法还原')
    assert.equal(costMeter.peek, originalPeek)
    resetSessionLabelStats()
  }
})

await check('会话里的模型名：两个服务谁晚到都等，装上之后自愈', async () => {
  resetSessionLabelStats()
  const missing = installSessionLabels(undefined, { route: ROUTE, enabled: () => true })
  assert.deepEqual(missing, { ok: false, reason: 'no-service' }, '服务还没发布时不算错，等着就行')
  assert.deepEqual(installCostReader(undefined, { route: ROUTE, enabled: () => true }),
    { ok: false, reason: 'no-cost-meter' }, '费用服务没发布也一样')
  assert.equal(sessionLabelStatus().attached, false, '两边都缺时不算接上')

  const service = { get: () => undefined }
  const costMeter = { async getTurnCost() { return [] } }
  try {
    assert.equal(installSessionLabels(service, { route: ROUTE, enabled: () => true }).reason, 'installed')
    // 只装了一半：会话换了名但没人挂标记 —— 谁都不会看到真名，也就不能算接上。
    assert.equal(sessionLabelStatus().attached, false, '只装一半不算接上')
    assert.equal(installCostReader(costMeter, { route: ROUTE, enabled: () => true }).reason, 'installed')
    assert.equal(sessionLabelStatus().attached, true)
    assert.equal(installSessionLabels(service, { route: ROUTE, enabled: () => true }).reason, 'already', '重复装是幂等的')
    assert.equal(installCostReader(costMeter, { route: ROUTE, enabled: () => true }).reason, 'already')
  } finally {
    releaseSessionLabels()
    resetSessionLabelStats()
  }
})

await check('红绿计数：失败一次记一次、成功一次记一次，跨会话合计', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const scripts = new Map([[alphaKey, quota('额度没了')]])
  const h = await harness({ order: [{ provider: 'alpha', model: 'one' }], scripts })
  await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('会失败')], sessionId: 's1' }))

  // 换脚本让它成功：同一个模型、另一个会话，计数要累加。
  scripts.set(alphaKey, ok('成了'))
  await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('会成功')], sessionId: 's2' }))
  await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('再成功一次')], sessionId: 's2' }))

  const counts = h.health.view(h.clock.ms, 1).counts[alphaKey]
  assert.deepEqual(counts, { fail: 1, ok: 2 }, `实际是 ${JSON.stringify(counts)}`)
})

await check('输出速度：从第一个 token 到结束，排队与首字延迟不算进去', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const scripts = new Map()
  const h = await harness({ order: [{ provider: 'alpha', model: 'one' }], scripts })
  // 先空转 5 秒：这一段是排队 + 等首字，属于延迟而不是速度。
  h.clock.ms += 5000
  scripts.set(alphaKey, async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '写完了' }
    // 真正在写字的 2 秒里吐了 100 个 token → 50 tok/s。
    h.clock.ms += 2000
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 100 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('写')], sessionId: 'sess-speed' }))

  const view = h.health.view(h.clock.ms, 1)
  const row = view.sessions.find((group) => group.sessionId === 'sess-speed')?.good?.[0]
  assert.equal(row?.speed?.tokens, 100, '要带上这一趟的输出 token 数')
  assert.equal(row?.speed?.ms, 2000, `2 秒，不是 7 秒 —— 实际 ${row?.speed?.ms}`)
  assert.equal(row?.speed?.runs, 1, '一趟就记一趟')
  assert.equal(view.speeds['sess-speed'][alphaKey].tokens, 100, '速度按会话存一份')

  // 第二趟：累计而不是覆盖。累计后再除，和 dsh 自己那个「输出速度（TPS）」
  // 一个口径 —— 每趟的速度取平均会让很短的样本权重过大。
  h.clock.ms += 1000
  scripts.set(alphaKey, async function* () {
    yield { type: 'text-delta', index: 0, text: '又写了一段' }
    h.clock.ms += 1000
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 50 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('再写')], sessionId: 'sess-speed' }))

  const after = h.health.view(h.clock.ms, 1).speeds['sess-speed'][alphaKey]
  assert.equal(after.tokens, 150, '第二趟要加上去，不是覆盖')
  assert.equal(after.ms, 3000, '毫秒也要加起来')
  assert.equal(after.runs, 2, '趟数跟着涨')
  assert.equal(Math.round(after.tokens / (after.ms / 1000)), 50, '累计下来是 50 tok/s')
})

await check('输出速度：一个 token 都没吐、或者没有 usage 的供应商，不留假数字', async () => {
  const alphaKey = routeKey('alpha', 'one')
  const scripts = new Map()
  const h = await harness({ order: [{ provider: 'alpha', model: 'one' }], scripts })
  h.clock.ms += 1000
  // 吐了字，但供应商没给 usage：算不出 token 数，就不该记。
  scripts.set(alphaKey, async function* () {
    yield { type: 'text-delta', index: 0, text: '写了但没报数' }
    h.clock.ms += 500
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  await drain(h.adapter.stream({ provider: ROUTE, model: 'default', messages: [user('写')], sessionId: 'sess-nousage' }))

  const view = h.health.view(h.clock.ms, 1)
  const row = view.sessions.find((group) => group.sessionId === 'sess-nousage')?.good?.[0]
  assert.equal(row?.speed, undefined, '没有 usage 就不记速度')
  assert.equal(view.speeds['sess-nousage'], undefined)

  // 压缩会话这类内部调用同样不记：它跟用户等的那一轮无关，速度也不具代表性。
  scripts.set(alphaKey, async function* () {
    yield { type: 'text-delta', index: 0, text: '标题：写点什么' }
    h.clock.ms += 300
    yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 9 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  await drain(h.adapter.stream({
    provider: ROUTE, model: 'default', messages: [user('写')], sessionId: 'sess-purpose', purpose: 'session-title',
  }))
  assert.equal(h.health.view(h.clock.ms, 1).speeds['sess-purpose'], undefined, '起标题的速度不该记账')
})

// 13 · 宿主半身的设置接口
await check('宿主半身：注册路由 + 设置接口读写 + 队列自动填充', async () => {
  const freshHome = mkdtempSync(join(tmpdir(), 'model-failover-host-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = freshHome
  // cost-meter 的计费桥：声明在 try 外面，`finally` 里还要用它收摊。
  const BRIDGE_KEY = Symbol.for('dsh-cost-meter.billion-context.v1')
  const originalCreateScope = () => ({
    run: (operation) => operation(), observe: () => {}, finish: async () => false,
  })
  const bridge = { createScope: originalCreateScope }
  try {
    const scripts = new Map([[routeKey('alpha', 'one'), ok('hi')]])
    const llm = createLlm(scripts)
    llm.register('alpha', [{ id: 'one', name: 'Alpha One' }])
    llm.register('beta', [{ id: 'one', name: 'Beta One' }])
    const registrations = []
    llm.registerAdapter = (providers, adapter) => {
      registrations.push({ providers, adapter })
      return () => {}
    }
    llm.registerConfigurableProviders = (entries) => ({ replace: () => {}, dispose: () => {}, entries })

    const registered = []
    const registeredServers = []
    const disposers = []
    const webServer = {
      register(route) {
        registered.push(route)
        return () => {}
      },
    }
    /** 假 composition 里的可选服务；测试用 `services.connection` 换进出。 */
    const services = {}
    const ctx = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      llm,
      get: (name) => services[name],
      fiber: { entry: { options: { id: 'model-failover' } } },
      effect(fn) {
        const out = fn()
        disposers.push(out)
        return out
      },
      inject(names, callback) {
        if (names.includes('webServer')) {
          callback({
            webServer,
            effect(fn) {
              const out = fn()
              disposers.push(out)
              return out
            },
          })
        }
      },
    }

    const mod = await import('../index.js')
    assert.equal(mod.name, 'model-failover')
    assert.deepEqual(mod.inject, ['llm'])

    // cost-meter 的计费桥：apply() 一跑起来就该被包上（宿主真实环境下它也可能
    // 比本插件后加载，那条路径由重试兜着，这里只验「装上」与「卸掉还原」）。
    globalThis[BRIDGE_KEY] = bridge

    mod.apply(ctx, {})

    assert.notEqual(bridge.createScope, originalCreateScope, 'apply 之后计费桥该被包一层')
    const routed = bridge.createScope({ provider: ROUTE, model: 'default', sessionId: 's1' }, 1_000)
    assert.equal(await routed.finish(), false, '这一轮还没见过真实模型，不许冒认「已覆盖」')
    const plain = bridge.createScope({ provider: 'alpha', model: 'one', sessionId: 's1' }, 1_000)
    assert.equal(typeof plain.run, 'function', '别的路由照旧走原实现')
    assert.equal(await plain.finish(), false)

    // 会话服务比本插件晚发布：当时装不上不算错，之后 /state 每次轮询都会补一眼。
    // 这里在 apply 之后才把服务塞进去，正好走那条「自愈」路径。
    const hostMessage = {
      role: 'assistant',
      id: 'm1',
      source: { kind: 'model', provider: ROUTE, model: 'default', replayState: { response: { provider: 'ginka', model: 'deepseek-v4.1-flash' } } },
    }
    const fakeSession = {
      id: 'session-host',
      seq: 1,
      header: { createdAt: 1 },
      snapshotEvents: () => [{ type: 'assistant/message', seq: 0, data: { message: hostMessage } }],
    }
    const originalSessionsGet = (id) => (id === 'session-host' ? fakeSession : undefined)
    services.sessions = { get: originalSessionsGet }
    // 费用服务也一样：只有从它的方法里读会话，才该看到真名（宿主写盘/分叉读到的
    // 仍是原样，那条不许被我们换名）。
    const originalTurnCost = async function getTurnCost(sessionId) {
      const live = services.sessions.get(sessionId)
      return live.snapshotEvents().map((event) => event.data?.message?.source?.provider).filter(Boolean)
    }
    services.costMeter = { getTurnCost: originalTurnCost }

    assert.equal(registrations.length, 1, '应注册恰好一条路由')
    assert.deepEqual(registrations[0].providers, [ROUTE])
    assert.equal(registered.length, 1)
    assert.equal(registered[0].kind, 'prefix')
    assert.equal(registered[0].path, '/api/dsh-model-failover')

    // apply() 里的首次扫描是 fire-and-forget，等它跑完。
    await new Promise((resolve) => setTimeout(resolve, 100))

    const handler = registered[0].handler
    const LOOPBACK = { host: '127.0.0.1:19387' }
    const call = async (method, path, body, headers = LOOPBACK) => {
      const response = { status: 0, body: '', writeHead(status) { this.status = status }, end(payload) { this.body = payload ?? '' } }
      await handler({ method, url: path, headers, ...(body === undefined ? {} : { [Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify(body)) } }) }, response)
      return { status: response.status, json: JSON.parse(response.body) }
    }

    const state = await call('GET', '/api/dsh-model-failover/state')
    assert.equal(state.status, 200)
    assert.equal(state.json.ok, true)
    assert.equal(state.json.route.provider, ROUTE)
    assert.equal(state.json.settings.resetHour, 1)
    const catalogKeys = state.json.catalog.map((row) => routeKey(row.provider, row.model))
    assert.ok(catalogKeys.includes(routeKey('alpha', 'one')))
    assert.ok(catalogKeys.includes(routeKey('beta', 'one')))
    assert.equal(catalogKeys.includes(routeKey(ROUTE, 'auto')), false, '插件自己的路由不该出现在候选清单里')
    assert.deepEqual(state.json.settings.templates[0].order.map((item) => routeKey(item.provider, item.model)).sort(),
      [routeKey('alpha', 'one'), routeKey('beta', 'one')].sort(), '首次运行应把已接入的模型灌进队列')
    assert.equal(state.json.settings.templates[0].id, 'default')
    assert.equal(state.json.settings.editedTemplate, 'default')
    // 会话里的模型名：这一眼 `/state` 顺手把会话服务包上了（服务是 apply 之后才
    // 发布的），所以状态里应当说「已接管」，而读会话拿到的是真名。
    assert.equal(state.json.labels.attached, true, `会话名这层该自己接上：${JSON.stringify(state.json.labels)}`)
    // 算钱的人（走费用服务的入口）看到的是真名……
    assert.deepEqual(await services.costMeter.getTurnCost('session-host'), ['ginka'])
    // ……而别的读者（宿主写盘、分叉、投影都是这样读的）拿到的还是原样。
    assert.equal(services.sessions.get('session-host'), fakeSession, '不认识的读者拿到的必须是原对象')

    // 设置页要按每个模型自己的档位表画下拉框，所以清单行必须带上档位。
    const row = (provider, model) => state.json.catalog.find((item) => item.provider === provider && item.model === model)
    assert.deepEqual(row('alpha', 'one').efforts.map((effort) => effort.id), ['low', 'high'])
    assert.equal(row('alpha', 'one').effortsKnown, true)
    assert.deepEqual(row('beta', 'one').efforts.map((effort) => effort.id), ['minimal', 'high'])

    // 调整顺序（整条模板一起写回去：名字和队列是同一次请求）
    const reordered = await call('POST', '/api/dsh-model-failover/settings', {
      templates: [{
        id: 'default',
        name: '默认模板',
        order: [
          { provider: 'beta', model: 'one', reasoningEffort: 'minimal' },
          { provider: 'alpha', model: 'one' },
        ],
      }],
      resetHour: 5,
      continueText: '接着做',
    })
    assert.deepEqual(reordered.json.settings.templates[0].order.map((item) => item.provider), ['beta', 'alpha'])
    assert.equal(reordered.json.settings.templates[0].order[0].reasoningEffort, 'minimal', '每个候选的档位要能存下来')
    assert.equal('reasoningEffort' in reordered.json.settings.templates[0].order[1], false, '没设档位的候选不该多个空字段')
    assert.equal(reordered.json.settings.resetHour, 5)
    assert.equal(reordered.json.settings.continueText, '接着做')

    // 空白档位等于「没设」：下拉框回到「默认档位」时就是这条路径。
    const blank = await call('POST', '/api/dsh-model-failover/settings', {
      templates: [{ id: 'default', name: '默认模板', order: [{ provider: 'beta', model: 'one', reasoningEffort: '  ' }, { provider: 'alpha', model: 'one' }] }],
    })
    assert.equal('reasoningEffort' in blank.json.settings.templates[0].order[0], false, '空白档位应被收敛成「没设」')

    // 模板数量**没有上限**：早先有一道 8 的闸，导入别人给的模板文件被截掉
    // 一半才是真的莫名其妙。这里一次写 12 条，一条都不许少。
    const many = await call('POST', '/api/dsh-model-failover/settings', {
      templates: Array.from({ length: 12 }, (_item, index) => ({
        id: `t${index}`,
        name: `模板 ${index + 1}`,
        order: [{ provider: 'alpha', model: 'one' }],
      })),
    })
    assert.equal(many.json.settings.templates.length, 12, '模板数量不该被截断')
    assert.deepEqual(many.json.settings.templates.map((item) => item.id), Array.from({ length: 12 }, (_item, index) => `t${index}`))
    // 收尾：把设置写回单模板，后面的用例都按「只有一条默认模板」的假设走。
    await call('POST', '/api/dsh-model-failover/settings', {
      templates: [{ id: 'default', name: '默认模板', order: [{ provider: 'beta', model: 'one' }, { provider: 'alpha', model: 'one' }] }],
    })

    // 非法值被就地修好，而不是留给执行路径
    const clamped = await call('POST', '/api/dsh-model-failover/settings', { resetHour: 99, eventLogLimit: 0 })
    assert.equal(clamped.json.settings.resetHour, 1, '非法的重置时间应回落到默认值')
    assert.equal(clamped.json.settings.eventLogLimit, DEFAULT_SETTINGS.eventLogLimit)

    // 并发上限的收工冷却：设一次能存进去、能读回来，越界/非法要收敛。
    assert.equal(state.json.settings.limitCooldownSec, 5, '默认 5 秒')
    const cooled = await call('POST', '/api/dsh-model-failover/settings', { limitCooldownSec: 12 })
    assert.equal(cooled.json.settings.limitCooldownSec, 12, '设置页填的数字要真的落到设置里')
    const reread = await call('GET', '/api/dsh-model-failover/state')
    assert.equal(reread.json.settings.limitCooldownSec, 12, '再读一次还是它（不是只回显）')
    const tooLong = await call('POST', '/api/dsh-model-failover/settings', { limitCooldownSec: 9_999 })
    assert.equal(tooLong.json.settings.limitCooldownSec, 300, '再久就不叫「等一下」了，收到 300 秒')
    // 0 是合法值：不歇（老行为），不能被当成「没填」而回落到 5。
    const off = await call('POST', '/api/dsh-model-failover/settings', { limitCooldownSec: 0 })
    assert.equal(off.json.settings.limitCooldownSec, 0, '0 = 不歇，要原样保留')
    const negative = await call('POST', '/api/dsh-model-failover/settings', { limitCooldownSec: -3 })
    assert.equal(negative.json.settings.limitCooldownSec, 5, '负数回落到默认值')
    // 后面几条用例都按「默认 5 秒」走，收尾改回来。
    await call('POST', '/api/dsh-model-failover/settings', { limitCooldownSec: 5 })

    // 计费按真实模型：默认开，关掉能存住，写别的真值不要被当成「开」蒙混过去。
    assert.equal(state.json.settings.billByRealModel, true, '老配置里没这个键，读出来也该是开的')
    const billingOff = await call('POST', '/api/dsh-model-failover/settings', { billByRealModel: false })
    assert.equal(billingOff.json.settings.billByRealModel, false, '关掉要真的落到设置里')
    const billingBack = await call('GET', '/api/dsh-model-failover/state')
    assert.equal(billingBack.json.settings.billByRealModel, false, '再读一次还是它')
    const billingOn = await call('POST', '/api/dsh-model-failover/settings', { billByRealModel: true })
    assert.equal(billingOn.json.settings.billByRealModel, true, '再打开也要存住')

    // 隔离名单 + 解除
    const quarantined = await call('POST', '/api/dsh-model-failover/reset', {})
    assert.equal(quarantined.json.quarantined.length, 0)

    // ── 会话页那一栏的轻量端点 ──────────────────────────────────────────────
    // 它只回隔离与当前模型，不该拖模型清单和事件下来：那一栏是轮询的。
    const sessions = await call('GET', '/api/dsh-model-failover/sessions')
    assert.equal(sessions.status, 200)
    assert.equal(sessions.json.ok, true)
    assert.equal(sessions.json.route.provider, ROUTE)
    assert.ok(Array.isArray(sessions.json.sessions), '必须有 sessions 数组')
    assert.equal('catalog' in sessions.json, false, '不该带上模型清单')
    assert.equal('events' in sessions.json, false, '不该带上事件日志')
    assert.equal(typeof sessions.json.day, 'string', '要带上当前逻辑日')
    // 外观：这一栏显示谁由设置页决定，判据在浏览器那边，所以宿主只把开关传过去。
    assert.deepEqual(sessions.json.view, { subagentSessions: false, foreignSessions: true }, '默认不显示子智能体、显示其他工作区')
    const viewPatch = await call('POST', '/api/dsh-model-failover/settings', {
      showSubagentSessions: true,
      showForeignSessions: false,
    })
    assert.equal(viewPatch.status, 200)
    assert.equal(viewPatch.json.settings.showSubagentSessions, true)
    assert.equal(viewPatch.json.settings.showForeignSessions, false)
    const viewAfter = await call('GET', '/api/dsh-model-failover/sessions')
    assert.deepEqual(viewAfter.json.view, { subagentSessions: true, foreignSessions: false }, '开关要能改、也要能读回来')
    // 改回去，免得影响后面的断言。
    await call('POST', '/api/dsh-model-failover/settings', { showSubagentSessions: false, showForeignSessions: true })

    // 现在还没跑过任何东西，所以是空的；跑一轮之后要能看到「正在用谁」。
    assert.equal(sessions.json.sessions.length, 0, '还没跑过时应该是空的')
    for await (const _ of registrations[0].adapter.stream({
      provider: ROUTE,
      model: 'auto',
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
      sessionId: 'sess-queue',
    })) { /* 把流跑完 */ }

    const after = await call('GET', '/api/dsh-model-failover/sessions')
    const mine = after.json.sessions.find((row) => row.sessionId === 'sess-queue')
    assert.ok(mine !== undefined, `跑过之后应出现这个会话：${JSON.stringify(after.json.sessions)}`)
    assert.equal(mine.active.provider, 'alpha', '应记下这个会话最后用的模型')
    assert.equal(mine.active.model, 'one')
    assert.equal(typeof mine.active.label, 'string', '宿主把显示名拼好给前端')
    // 队列上面刚被改成 beta 在前，而 beta 只注册在清单里、没有脚本 -> NO_ADAPTER，
    // 所以这一轮确实在 beta 上撞过一次。榜单要把它挂在 sess-queue 名下。
    const stuck = mine.quarantined.find((row) => row.key === routeKey('beta', 'one'))
    assert.ok(stuck !== undefined, `sess-queue 名下应有 beta/one：${JSON.stringify(mine.quarantined)}`)
    assert.equal(stuck.sessionId, 'sess-queue', '每一行都要带会话号')
    assert.equal(typeof stuck.label, 'string')

    // 换个会话问：那份隔离不该出现在别人名下。
    const other = await call('GET', '/api/dsh-model-failover/sessions')
    assert.equal(other.json.sessions.filter((row) => row.sessionId === 'sess-queue').length, 1, '同一会话只出现一次')

    // ── 按会话解除隔离（会话页那一栏的按钮） ────────────────────────────────
    // 先让第二个会话也撞同一堵墙：beta 仍然没有脚本。
    for await (const _ of registrations[0].adapter.stream({
      provider: ROUTE,
      model: 'auto',
      messages: [{ role: 'user', content: [{ type: 'text', text: '再跑一次' }] }],
      sessionId: 'sess-other',
    })) { /* 把流跑完 */ }

    const bothStuck = await call('GET', '/api/dsh-model-failover/sessions')
    const stuckSessions = bothStuck.json.sessions
      .filter((row) => row.quarantined.some((item) => item.key === routeKey('beta', 'one')))
      .map((row) => row.sessionId)
    assert.ok(stuckSessions.includes('sess-queue') && stuckSessions.includes('sess-other'), `两个会话都该挂着 beta/one：${JSON.stringify(stuckSessions)}`)

    const scoped = await call('POST', '/api/dsh-model-failover/reset?sessionId=sess-queue', {})
    assert.equal(scoped.status, 200)
    assert.equal(scoped.json.ok, true)
    assert.equal(scoped.json.sessionId, 'sess-queue')
    assert.equal(scoped.json.cleared, 1, '只该解除那一个会话的隔离')
    const afterScoped = scoped.json.sessions.find((row) => row.sessionId === 'sess-queue')
    assert.equal(afterScoped.quarantined.length, 0, '当前会话的隔离应被清空')
    const survivor = scoped.json.sessions.find((row) => row.sessionId === 'sess-other')
    assert.equal(survivor.quarantined.length, 1, '别的会话一条都不许动')
    assert.equal(survivor.quarantined[0].sessionId, 'sess-other')

    // 已经有隔离的会话再点一次：什么也没解除，但也不能报错。
    const again = await call('POST', '/api/dsh-model-failover/reset?sessionId=sess-queue', {})
    assert.equal(again.status, 200)
    assert.equal(again.json.cleared, 0, '没有隔离可解时返回 0')

    // ── 只划掉一条记录（会话页每颗胶囊左边那颗叉叉） ────────────────────────
    // 此刻 sess-other 还挂着 beta/one，sess-queue 是干净的。先用 sess-other
    // 身上那条真的记录验「删掉」，而不是拿一条虚构的 key 空转。
    const missingKey = await call('POST', '/api/dsh-model-failover/forget-record', {})
    assert.equal(missingKey.status, 400, '没说删哪一条就必须拒绝')
    assert.equal(missingKey.json.ok, false)
    assert.match(missingKey.json.error, /key/)

    // 删一条根本不在名单上的：不报错，也不许假装删掉了。
    const ghost = await call('POST', '/api/dsh-model-failover/forget-record', {
      sessionId: 'sess-other', templateId: 'default', key: routeKey('alpha', 'one'), kind: 'quarantine',
    })
    assert.equal(ghost.status, 200)
    assert.equal(ghost.json.removed, false, '没有这条记录就该如实说没删')
    const stillThere = ghost.json.sessions.find((row) => row.sessionId === 'sess-other')
    assert.equal(stillThere.quarantined.length, 1, '没删成也不能顺手带走别的')

    // 真的删：只该少那一条，别的会话、别的模型一律不动。
    const dropped = await call('POST', '/api/dsh-model-failover/forget-record', {
      sessionId: 'sess-other', templateId: 'default', key: routeKey('beta', 'one'), kind: 'quarantine',
    })
    assert.equal(dropped.status, 200)
    assert.equal(dropped.json.removed, true, '这一条应当真的删掉了')
    const cleaned = dropped.json.sessions.find((row) => row.sessionId === 'sess-other')
    assert.equal(cleaned.quarantined.length, 0, '删完之后这个会话名下不该还有隔离')
    // 再删一次：同一个请求不能删出第二份效果。
    const twice = await call('POST', '/api/dsh-model-failover/forget-record', {
      sessionId: 'sess-other', templateId: 'default', key: routeKey('beta', 'one'), kind: 'quarantine',
    })
    assert.equal(twice.json.removed, false, '已经删掉了，第二次应当说没删')

    // 「已隔离」和「已验证」是两份独立名单：删其中一份不许牵连另一份。
    for await (const _ of registrations[0].adapter.stream({
      provider: ROUTE,
      model: 'auto',
      messages: [{ role: 'user', content: [{ type: 'text', text: '再跑一次' }] }],
      sessionId: 'sess-record',
    })) { /* 把流跑完 */ }
    const beforeRecord = await call('GET', '/api/dsh-model-failover/sessions')
    const recorded = beforeRecord.json.sessions.find((row) => row.sessionId === 'sess-record')
    assert.ok(recorded.quarantined.length > 0, `这一步要先有隔离可删：${JSON.stringify(recorded)}`)
    assert.ok(recorded.good.length > 0, `这一步也要有「已验证」：${JSON.stringify(recorded)}`)
    const goodKey = recorded.good[0].key
    const keepQuarantine = await call('POST', '/api/dsh-model-failover/forget-record', {
      sessionId: 'sess-record', templateId: recorded.good[0].templateId, key: goodKey, kind: 'good',
    })
    assert.equal(keepQuarantine.json.removed, true, '删「已验证」那一条')
    const afterRecord = keepQuarantine.json.sessions.find((row) => row.sessionId === 'sess-record')
    assert.equal(afterRecord.good.length, 0, '「已验证」这一条没了')
    assert.equal(afterRecord.quarantined.length, recorded.quarantined.length, '隔离那几条一条都不许被顺手删掉')

    // ── 跳过：会话页「正在用」那一行右边那颗按钮 ────────────────────────────
    // 它是 `/forget-record` 的反动作：那个从名单上删一条，这个往名单上加一条，
    // 并且把那个模型从这一轮的接力里摘出去。
    const skipNothing = await call('POST', '/api/dsh-model-failover/skip', {})
    assert.equal(skipNothing.status, 400, '既没给 key 也没人在跑，必须拒绝')
    assert.equal(skipNothing.json.ok, false)
    assert.match(skipNothing.json.error, /key/)

    // 点名跳过一个（此刻没在跑）：写进这个会话的隔离名单，码必须是手动的那个。
    const skipped = await call('POST', '/api/dsh-model-failover/skip', {
      sessionId: 'sess-skip', templateId: 'default', key: routeKey('alpha', 'one'),
    })
    assert.equal(skipped.status, 200)
    assert.equal(skipped.json.ok, true)
    assert.equal(skipped.json.key, routeKey('alpha', 'one'))
    assert.equal(skipped.json.provider, 'alpha')
    assert.equal(skipped.json.live, false, '没在跑就如实说 false')
    const skipRow = skipped.json.sessions.find((row) => row.sessionId === 'sess-skip')
    assert.ok(skipRow !== undefined, '响应里要带回新的会话列表')
    const recordedSkip = skipRow.quarantined.find((item) => item.key === routeKey('alpha', 'one'))
    assert.ok(recordedSkip !== undefined, `跳过的那个要进隔离名单：${JSON.stringify(skipRow)}`)
    assert.equal(recordedSkip.code, 'MANUAL_SKIP', '别冒充上游报错，得说清是用户点的')

    // 真的进了队尾：这个会话下一趟应当从 beta 开始（alpha 被隔离了）。
    const callsBeforeSkip = llm.calls.length
    for await (const _ of registrations[0].adapter.stream({
      provider: ROUTE,
      model: 'default',
      messages: [{ role: 'user', content: [{ type: 'text', text: '接着做' }] }],
      sessionId: 'sess-skip',
    })) { /* 把流跑完 */ }
    // 那个会话这一趟只会打到 beta：alpha 被隔离了，一次都不该再请求。
    // （beta 可能被重发几次 —— 同模型重试次数是设置里的，与这里无关。）
    const skippedCalls = llm.calls.slice(callsBeforeSkip).map((row) => row.key)
    assert.equal(skippedCalls.includes(routeKey('alpha', 'one')), false,
      `被跳过的那个不该再被请求，实际：${JSON.stringify(skippedCalls)}`)
    assert.equal(skippedCalls.every((key) => key === routeKey('beta', 'one')), true,
      `这一趟只该落在 beta 上，实际：${JSON.stringify(skippedCalls)}`)

    // 事件日志也要留一笔，界面上那句「你跳过了…」就是从这里来的。
    const afterSkip = await call('GET', '/api/dsh-model-failover/state')
    const skipEvent = afterSkip.json.events.find((event) => event.kind === 'skip')
    assert.ok(skipEvent !== undefined, `事件日志里要有一笔 skip：${JSON.stringify(afterSkip.json.events)}`)
    assert.equal(skipEvent.provider, 'alpha')
    assert.equal(skipEvent.model, 'one')
    assert.equal(skipEvent.live, false)

    // 收摊：把这一条撤销，免得影响后面「并发限制」那几条对占用数的断言。
    await call('POST', '/api/dsh-model-failover/reset?sessionId=sess-skip', {})

    // ── 限流冷却要跟着 /sessions 一起发 ──────────────────────────────────────
    // 会话页「已验证」那一栏要把正在被限流的模型画成黄的，并说明「还要等多久」。
    // 它拿不到冷却表就只能看到一个排着队、却被莫名绕开的模型。
    await call('POST', '/api/dsh-model-failover/settings', {
      templates: [{ id: 'default', name: '默认模板', order: [{ provider: 'alpha', model: 'one' }] }],
    })
    scripts.set(routeKey('alpha', 'one'), rateLimited('rate limited, retry after 30s'))
    for await (const _ of registrations[0].adapter.stream({
      provider: ROUTE,
      model: 'auto',
      messages: [{ role: 'user', content: [{ type: 'text', text: '跑一下' }] }],
      sessionId: 'sess-cool',
    })) { /* 把流跑完 */ }
    const coolingView = await call('GET', '/api/dsh-model-failover/sessions')
    assert.equal(Array.isArray(coolingView.json.cooling), true, '/sessions 要带上限流冷却表')
    const coolRow = coolingView.json.cooling.find((row) => row.key === routeKey('alpha', 'one'))
    assert.ok(coolRow !== undefined, `刚被限流的那个要在冷却表里：${JSON.stringify(coolingView.json.cooling)}`)
    assert.equal(coolRow.provider, 'alpha', '拆好的 provider 一起给，界面不用自己切 key')
    assert.equal(coolRow.model, 'one')
    assert.equal(typeof coolRow.label, 'string', '显示名也拼好')
    assert.equal(typeof coolRow.until, 'number', '要给绝对结束时刻，界面才能自己往下数')
    assert.ok(coolRow.until > coolingView.json.now, '结束时刻在未来')
    // 收摊：解掉冷却，别让后面那几条用例撞上「先等一会儿」。
    await call('POST', '/api/dsh-model-failover/reset?sessionId=sess-cool', {})
    scripts.set(routeKey('alpha', 'one'), ok('hi'))

    // ── 并发限制：跨会话的实时账，含此刻空着的候选 ──────────────────────────
    // 两个候选都设了上限：alpha 跑了两个会话（上限 2，占满），beta 一个都没跑
    // （上限 1，空着）。会话页那一栏给的是**全量**：空着的 beta 也得在，否则
    // 「没人占」和「压根没配上限」在界面上长得一模一样，用户分不出是自己的设置
    // 没生效还是眼下正好空着。
    const capped = await call('POST', '/api/dsh-model-failover/settings', {
      templates: [{
        id: 'default',
        name: '默认模板',
        order: [
          { provider: 'alpha', model: 'one', concurrency: 2 },
          { provider: 'beta', model: 'one', concurrency: 1 },
        ],
      }],
    })
    assert.equal(capped.status, 200)
    // 配好人还没跑：两条都空着，但这一栏就得已经在了。
    const idleView = await call('GET', '/api/dsh-model-failover/sessions')
    assert.equal(Array.isArray(idleView.json.limits), true, '/sessions 要带上并发限制')
    assert.equal(idleView.json.limits.length, 2, `没人在用时也要报全量，实际：${JSON.stringify(idleView.json.limits)}`)
    assert.equal(idleView.json.limits.every((row) => row.used === 0), true, '都还空着')
    for await (const _ of registrations[0].adapter.stream({
      provider: ROUTE,
      model: 'auto',
      messages: [{ role: 'user', content: [{ type: 'text', text: '跑一下' }] }],
      sessionId: 'sess-capped',
    })) { /* 把流跑完 */ }
    const cappedView = await call('GET', '/api/dsh-model-failover/sessions')
    const alphaKey = routeKey('alpha', 'one')
    const inUse = cappedView.json.limits
    assert.equal(inUse.length, 2, `全量都在，实际：${JSON.stringify(inUse)}`)
    const alphaRow = inUse.find((row) => row.key === alphaKey)
    assert.ok(alphaRow !== undefined, '在用的那个要在')
    assert.equal(alphaRow.cap, 2, '上限原样带出来')
    assert.equal(alphaRow.used, 1, '一个会话占着')
    assert.deepEqual(alphaRow.holders, ['sess-capped'], '占着的是谁也要给出来')
    const betaIdle = inUse.find((row) => row.key === routeKey('beta', 'one'))
    assert.ok(betaIdle !== undefined, '空着的那个也要在（否则分不出「没配上限」和「正好空着」）')
    assert.equal(betaIdle.used, 0, '它确实没人在用')
    assert.deepEqual(betaIdle.holders, [], '空着的没有占用人')
    // 占用多的排前面：界面上第一颗就是那个在用的。
    assert.equal(inUse[0].key, alphaKey, '按占用从多到少排')

    // 第二个会话也落在 alpha 上（新会话，队首就是它）：占用变 2/2，两个会话号都在。
    for await (const _ of registrations[0].adapter.stream({
      provider: ROUTE,
      model: 'auto',
      messages: [{ role: 'user', content: [{ type: 'text', text: '我也来' }] }],
      sessionId: 'sess-capped-2',
    })) { /* 把流跑完 */ }
    const twoView = await call('GET', '/api/dsh-model-failover/sessions')
    const two = twoView.json.limits.find((row) => row.key === alphaKey)
    assert.ok(two !== undefined, '还有人占着就还在名单里')
    assert.equal(two.used, 2, '两个会话各占一格')
    assert.equal(two.used, two.cap, '正好占满')
    assert.deepEqual([...two.holders].sort(), ['sess-capped', 'sess-capped-2'], '占着的两个会话号都在')

    // 别的会话占着也算数：每次都是**整屏一份**，不按行拆。
    for (const row of twoView.json.sessions) {
      assert.equal('capped' in row, false, `会话行上不该再挂并发字段，实际：${JSON.stringify(row.capped)}`)
    }
    // 设置页那份快照也是全量，两边口径一致。
    const fullView = await call('GET', '/api/dsh-model-failover/state')
    assert.equal(fullView.json.limits.length, 2, '设置页要看全部设了上限的模型')

    // 收摊：把队列、脚本都还原成这一段之前的样子，免得后面「beta 探不通」那几条
    // 被这里临时塞进去的脚本喂成另一个结论。
    scripts.delete(routeKey('beta', 'one'))
    await call('POST', '/api/dsh-model-failover/settings', {
      templates: [{
        id: 'default',
        name: '默认模板',
        order: [{ provider: 'beta', model: 'one' }, { provider: 'alpha', model: 'one' }],
      }],
    })

    const unknown = await call('GET', '/api/dsh-model-failover/nope')
    assert.equal(unknown.status, 404)

    // ── 试连接 ──────────────────────────────────────────────────────────────
    // 走 ctx.llm 直连供应商，刻意**不经过本插件的接力路由**：体检不该把一个
    // 好好的模型记进隔离名单，也不该动撞上限那本账。
    const beforeProbe = await call('GET', '/api/dsh-model-failover/state')
    const callsBeforeProbe = llm.calls.length

    const goodProbe = await call('POST', '/api/dsh-model-failover/probe', { provider: 'alpha', model: 'one' })
    assert.equal(goodProbe.status, 200)
    assert.equal(goodProbe.json.ok, true)
    assert.equal(goodProbe.json.result.ok, true, 'alpha/one 有脚本，应当探通')
    assert.equal(goodProbe.json.result.provider, 'alpha')
    assert.equal(typeof goodProbe.json.result.ms, 'number')

    // beta/one 在这套假宿主里没有脚本 —— 正好当「探不通」的那一侧。
    const badProbe = await call('POST', '/api/dsh-model-failover/probe', { provider: 'beta', model: 'one' })
    assert.equal(badProbe.status, 200)
    assert.equal(badProbe.json.result.ok, false)
    assert.equal(badProbe.json.result.code, 'NO_ADAPTER', '失败要把错误码带回来')
    assert.match(badProbe.json.result.message, /没有为 .* 准备脚本/)

    const probeCalls = llm.calls.slice(callsBeforeProbe)
    assert.deepEqual(probeCalls.map((row) => row.key), [routeKey('alpha', 'one'), routeKey('beta', 'one')], '探测要直达供应商，不能借道 model-failover')
    for (const row of probeCalls) {
      // 花销：一句「hi」加 8 个 token 的输出上限。这两条一起才是「试连接很便宜」。
      assert.equal(row.maxTokens, 8, '试连接必须把输出上限压到个位数')
      assert.equal(row.messages.length, 1, '只发一句话，别把整段对话塞进去')
      assert.equal(row.messages[0].content[0].text, 'hi')
      // 试连接不指定档位：它只回答「连不连得上」，不该顺带改变档位语义。
      assert.equal(row.effort, undefined)
    }

    const afterProbe = await call('GET', '/api/dsh-model-failover/state')
    assert.deepEqual(afterProbe.json.counts, beforeProbe.json.counts, '试连接不该动红绿计数')
    assert.deepEqual(afterProbe.json.quarantined, beforeProbe.json.quarantined, '试连接不该隔离任何模型')
    assert.equal(afterProbe.json.events.length, beforeProbe.json.events.length, '试连接不该往事件日志里写东西')

    const incompleteProbe = await call('POST', '/api/dsh-model-failover/probe', { provider: 'alpha' })
    assert.equal(incompleteProbe.status, 400, '缺 model 必须拒绝，不能拿空字符串去探')
    assert.equal(incompleteProbe.json.ok, false)

    // ── 请求准入 ────────────────────────────────────────────────────────────
    // 本路由比内核的 `/api` 长，最长前缀胜出，所以内核那条里的鉴权不会跑；
    // 下面的用例盯的就是补在这一层里的信任围栏。
    const lan = await call('GET', '/api/dsh-model-failover/state', undefined, { host: '10.0.0.5:19387' })
    assert.equal(lan.status, 403, '非环回 Host 必须被拒')
    assert.equal(lan.json.ok, false)

    const noHost = await call('GET', '/api/dsh-model-failover/state', undefined, {})
    assert.equal(noHost.status, 403, '没有 Host 的请求必须被拒')

    const crossSite = await call('GET', '/api/dsh-model-failover/state', undefined, { ...LOOPBACK, 'sec-fetch-site': 'cross-site' })
    assert.equal(crossSite.status, 403, '跨站 fetch 必须被拒')

    const foreignOrigin = await call('GET', '/api/dsh-model-failover/state', undefined, { ...LOOPBACK, origin: 'http://evil.example' })
    assert.equal(foreignOrigin.status, 403, '异源 Origin 必须被拒')

    const sameOrigin = await call('GET', '/api/dsh-model-failover/state', undefined, {
      ...LOOPBACK, origin: 'http://127.0.0.1:19387', referer: 'http://127.0.0.1:19387/settings',
    })
    assert.equal(sameOrigin.status, 200, '同源 Origin/Referer 必须放行')
    assert.equal(sameOrigin.json.ok, true)

    const localhost = await call('GET', '/api/dsh-model-failover/state', undefined, { host: 'localhost:19387' })
    assert.equal(localhost.status, 200, 'localhost 也算环回')

    // composition 里有 connection 服务时，判定权交给它 —— 本插件不比应用更弱，
    // 也不比应用更严：它放行的 LAN 主机名在这里同样放行。
    services.connection = { admit: () => undefined }
    const viaService = await call('GET', '/api/dsh-model-failover/state', undefined, { host: '10.0.0.5:19387' })
    assert.equal(viaService.status, 200, 'connection 服务放行时应放行')

    services.connection = { admit: () => ({ rejection: 401 }) }
    const denied = await call('GET', '/api/dsh-model-failover/state')
    assert.equal(denied.status, 401, 'connection 服务拒绝时应原样转发它的状态码')

    // 老版本把同一判定发布为 requestRejection（返回裸状态码）。
    services.connection = { requestRejection: () => 403 }
    const legacy = await call('GET', '/api/dsh-model-failover/state')
    assert.equal(legacy.status, 403, 'requestRejection 的裸状态码也要认')

    // 挂掉的 Host 服务绝不能变成放行。
    services.connection = { admit: () => { throw new Error('服务炸了') } }
    const broken = await call('GET', '/api/dsh-model-failover/state')
    assert.equal(broken.status, 503, 'admit 抛错时应拒绝，绝不能放行')

    delete services.connection
    const recovered = await call('GET', '/api/dsh-model-failover/state')
    assert.equal(recovered.status, 200, '服务消失后退回复刻围栏，环回请求仍应放行')

    // 收摊
    for (const dispose of disposers.reverse()) {
      if (typeof dispose === 'function') dispose()
    }
    // 包在别人对象上的补丁要收回去：卸载之后不该留下一个没人维护的壳。
    assert.equal(bridge.createScope, originalCreateScope, '卸载要把计费桥还原')
    assert.equal(services.sessions.get, originalSessionsGet, '卸载也要把会话服务的 get 还原')
    assert.equal(services.costMeter.getTurnCost, originalTurnCost, '卸载也要把费用服务的方法还原')
  } finally {
    delete globalThis[BRIDGE_KEY]
    process.env.DSH_HOME = previous
    rmSync(freshHome, { recursive: true, force: true })
  }
})

// 13.4 · 扫描结果跨启动延续
// 「每次关掉 dsh 就重新扫一遍」既慢又没必要：清单一夜之间基本不变。这里验的
// 是落盘那一半 —— 第二个 Catalog 实例（相当于下一次启动）什么都不问，直接从
// 磁盘把清单、档位表、被隐藏的路由全拿回来。

await check('扫描结果落盘：下一个进程不再问宿主，清单与档位表原样回来', async () => {
  const cacheFile = new JsonFile(join(HOME, `catalog-${Math.random().toString(36).slice(2)}.json`), undefined, (raw) => raw)
  const llm = createLlm(new Map())
  llm.register('alpha', [{ id: 'one', name: 'Alpha One' }])
  llm.register('beta', [{ id: 'one', name: 'Beta One' }])
  // 宿主的 `resolveModelInfo` 把窗口放在 `context.contextWindow` 里（不是顶层）。
  llm.resolveModelInfo = async (provider, model) => (model === 'one'
    ? { provider, model, reasoning: { efforts: [{ id: 'low', name: '低' }], defaultEffort: 'low' }, context: { contextWindow: 128_000 } }
    : undefined)
  let asked = 0
  const counting = {
    listProviders: () => { asked += 1; return llm.listProviders() },
    listModels: (provider) => llm.listModels(provider),
    resolveModelInfo: (...args) => llm.resolveModelInfo(...args),
  }

  const first = new Catalog({ llm: counting, hiddenProviders: () => ['beta'], logger: {}, cacheFile })
  await first.refresh()
  await first.fillModelFacts()
  cacheFile.flush()
  assert.equal(asked, 1, '第一次当然要问')
  assert.deepEqual(first.providers.map((row) => `${row.id}:${row.hidden}`), ['alpha:false', 'beta:true'], '被隐藏的路由也要记下来')
  assert.equal(first.reasoningFor('alpha', 'one')?.efforts.length, 1, '档位表也该落盘')

  // 第二个实例 = 下一次启动：宿主还没挂完也不影响，清单从磁盘来。
  const second = new Catalog({ llm: counting, hiddenProviders: () => ['beta'], logger: {}, cacheFile })
  assert.equal(asked, 1, '恢复时不该再问宿主')
  // beta 被隐藏，所以它只在 providers 里留个记号，不进候选清单。
  assert.deepEqual(second.cached().map((row) => routeKey(row.provider, row.model)), [routeKey('alpha', 'one')])
  assert.equal(second.reasoningFor('alpha', 'one')?.efforts.length, 1, '档位表一起回来')
  assert.equal(second.contextWindow('alpha', 'one'), 128_000)
  assert.deepEqual(second.providers.map((row) => `${row.id}:${row.hidden}`), ['alpha:false', 'beta:true'])

  // 用户点了「重新扫描」才会真的再问一次。
  await second.refresh()
  assert.equal(asked, 2, 'refresh() 才去问宿主')
})

await check('宿主改口之后「重新扫描」能重新问到档位：asked 不是永久结论', async () => {
  const cacheFile = new JsonFile(join(HOME, `catalog-${Math.random().toString(36).slice(2)}.json`), undefined, (raw) => raw)
  const llm = createLlm(new Map())
  llm.register('wusrouter', [{ id: 'flash', name: 'DeepSeek Flash' }])
  // 第一轮：宿主说这个模型没有档位（配置里还没写 reasoningEfforts）。
  let efforts = undefined
  llm.resolveModelInfo = async (provider, model) => ({ provider, model, ...(efforts === undefined ? {} : { reasoning: efforts }) })
  const catalog = new Catalog({ llm, hiddenProviders: () => [], logger: {}, cacheFile })
  await catalog.refresh()
  await catalog.fillModelFacts()
  assert.equal(catalog.reasoningFor('wusrouter', 'flash'), undefined, '宿主说没有')
  assert.equal(catalog.reasoningKnown('wusrouter', 'flash'), true, '但已经问过了')

  // 用户去 cordis.patch.yml 里补上档位，宿主从此改口。
  efforts = { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }], defaultEffort: 'low' }

  // 只重扫、不清记忆：还是旧结论 —— 这正是线上那个「怎么重启都显示无档位」。
  await catalog.refresh()
  await catalog.fillModelFacts()
  assert.equal(catalog.reasoningFor('wusrouter', 'flash'), undefined, '不清 asked 就永远问不到')

  // 用户点「重新扫描」= 宿主那边也重新问一遍。
  catalog.forgetAsked()
  await catalog.refresh()
  await catalog.fillModelFacts()
  assert.equal(catalog.reasoningFor('wusrouter', 'flash')?.efforts.length, 2, '重问之后档位就回来了')
  assert.equal(catalog.reasoningFor('wusrouter', 'flash')?.defaultEffort, 'low')
})

await check('扫描缓存坏了就当没有：不让一个写坏的 json 把清单清空', async () => {
  const cacheFile = new JsonFile(join(HOME, `catalog-${Math.random().toString(36).slice(2)}.json`), undefined, (raw) => raw)
  cacheFile.replace({ version: 999, entries: [{ provider: 'ghost', model: 'x' }] })
  cacheFile.flush()
  const llm = createLlm(new Map())
  llm.register('alpha', [{ id: 'one', name: 'Alpha One' }])
  const catalog = new Catalog({ llm, hiddenProviders: () => [], logger: {}, cacheFile })
  assert.deepEqual(catalog.cached(), [], '版本对不上就该当作没缓存')
  await catalog.refresh()
  assert.equal(catalog.cached().length, 1, '重新扫一遍就有了')
})

// 13.5 · 轮尾便签：适配器那一半的配对
// 轮尾小字要知道「这一轮是谁跑的」，而模型身份只有适配器知道（GenerateOptions 带
// sessionId、不带轮号），所以适配器负责按会话记下「最后真正产出内容的那个模型」。

await check('轮尾便签：适配器按会话记下最后产出内容的模型', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }],
    scripts: new Map([[routeKey('alpha', 'one'), ok('好')]]),
  })
  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('写')], sessionId: 'sess-1' }))

  assert.equal(h.notes.latest('sess-1').provider, 'alpha')
  assert.equal(h.notes.latest('sess-1').model, 'one')
  assert.equal(h.notes.latest('sess-2'), undefined, '别的会话不该被顺带写上')
})

await check('轮尾便签：换人之后记的是最后接手的那个', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }, { provider: 'beta', model: 'one' }],
    scripts: new Map([[routeKey('alpha', 'one'), quota()], [routeKey('beta', 'one'), ok('换我上')]]),
  })
  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('写')], sessionId: 'sess-1' }))

  assert.equal(h.notes.latest('sess-1').provider, 'beta', '半路换人时要记接手的那个')
})

await check('轮尾便签：撞输出上限也算这一轮的模型（那一轮确实跑过）', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }],
    scripts: new Map([[routeKey('alpha', 'one'), truncated('写到一半')]]),
  })
  await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('写')], sessionId: 'sess-1' }))

  assert.equal(h.notes.latest('sess-1').provider, 'alpha')
})

await check('轮尾便签：会话标题 / 压缩这类内部调用不记（它们共用 sessionId）', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }],
    scripts: new Map([[routeKey('alpha', 'one'), ok('标题')]]),
  })
  await drain(h.adapter.stream({
    provider: ROUTE, model: 'auto', messages: [user('起个标题')], sessionId: 'sess-1', purpose: 'session-title',
  }))

  assert.equal(h.notes.latest('sess-1'), undefined, '内部用途与用户看到的那一轮无关')
})

await check('轮尾便签：没有 sessionId 时什么都不记，也不炸', async () => {
  const h = await harness({
    order: [{ provider: 'alpha', model: 'one' }],
    scripts: new Map([[routeKey('alpha', 'one'), ok('好')]]),
  })
  const chunks = await drain(h.adapter.stream({ provider: ROUTE, model: 'auto', messages: [user('写')] }))
  assert.equal(textOf(chunks), '好')
  assert.equal(h.notes.forSession('sess-1').length, 0)
})

// 14 · 「自动继续」的宿主接线
await check('宿主半身：本轮失败 / 输出撞上限时自动补发「继续」', async () => {
  const freshHome = mkdtempSync(join(tmpdir(), 'model-failover-auto-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = freshHome
  try {
    // 「补发前先等几秒」在这里关掉：这一条验的是接线，不是节奏，真等 5 秒
    // 只会让断言跑在一次还没醒来的等待前面。节奏本身在 autocontinue.mjs
    // 用注入的假 sleep 单独验。
    mkdirSync(join(freshHome, 'dsh-model-failover'), { recursive: true })
    writeFileSync(join(freshHome, 'dsh-model-failover', 'settings.json'), JSON.stringify({ continueDelaySec: 0 }))

    const llm = createLlm(new Map())
    llm.register('alpha', [{ id: 'one', name: 'Alpha One' }])
    // 记下插件挂上来的那个适配器：下面要拿它走一遍真 stream，好把便签喂进去。
    let registered = null
    llm.registerAdapter = (routes, adapter) => { registered = { routes, adapter }; return () => {} }
    llm.registerConfigurableProviders = () => ({ replace: () => {}, dispose: () => {}, entries: [] })

    const sent = []
    const session = { id: 's1' }
    const agent = {
      status: 'idle',
      inbox: { hasPending: false },
      async whenIdle() {},
      followup: (message) => sent.push(message),
    }
    const agents = { get: (id) => (id === 's1' ? agent : undefined) }

    const listeners = new Map()
    const scoped = (extra) => ({
      ...extra,
      effect: (fn) => { fn(); return () => {} },
      on: (type, fn) => { listeners.set(type, fn); return () => listeners.delete(type) },
    })

    let sawAgentsInject = false
    let handler
    const ctx = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      llm,
      get: () => undefined,
      fiber: { entry: { options: { id: 'model-failover' } } },
      effect: (fn) => { fn(); return () => {} },
      inject(names, callback) {
        if (names.includes('webServer')) {
          callback(scoped({
            webServer: { register: (route) => { handler = route.handler; return () => {} } },
          }))
        }
        if (names.includes('agents')) {
          sawAgentsInject = true
          callback(scoped({ agents }))
        }
      },
    }

    const mod = await import('../index.js')
    mod.apply(ctx, {})
    await new Promise((resolve) => setTimeout(resolve, 100))

    assert.equal(sawAgentsInject, true, '应通过 ctx.inject 申请 agents 服务')
    assert.equal(typeof listeners.get('session/event'), 'function', '应挂上 session/event 监听')

    const LOOPBACK = { host: '127.0.0.1:19387' }
    const call = async (method, path, body, headers = LOOPBACK) => {
      const response = { status: 0, body: '', writeHead(status) { this.status = status }, end(payload) { this.body = payload ?? '' } }
      await handler({ method, url: path, headers, ...(body === undefined ? {} : { [Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify(body)) } }) }, response)
      return { status: response.status, json: JSON.parse(response.body) }
    }

    const fire = (type, data) => listeners.get('session/event')(session, { type, data })
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

    // 输出撞上限 → 补发
    fire('turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
    await settle()
    assert.equal(sent.length, 1, '输出撞上限时应补发一句')
    assert.equal(sent[0].role, 'user')
    assert.equal(sent[0].content[0].text, '继续')

    // 我们补发的那一轮开始并再次失败 → 再补发一次
    fire('turn/start', { turn: 2 })
    fire('turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'SERVER', message: 'boom' } } })
    await settle()
    assert.equal(sent.length, 2, '本轮运行失败时也应补发')

    // 第三轮正常收尾 → 一条都不该补
    fire('turn/start', { turn: 3 })
    fire('turn/end', { turn: 3, reason: { kind: 'completed' } })
    await settle()
    assert.equal(sent.length, 2, '正常结束不该补发')

    // 用户中止 → 一条都不该补
    fire('turn/end', { turn: 4, reason: { kind: 'aborted' } })
    await settle()
    assert.equal(sent.length, 2, '用户喊停后绝不能替他再发一句')

    // 本机网络没通 → 一条都不该补（网线没通，重发只是白烧一次上限）
    fire('turn/end', {
      turn: 5,
      reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'trae: transport error: fetch failed' } },
    })
    fire('turn/end', {
      turn: 6,
      reason: { kind: 'error', error: { code: 'SERVER', message: 'cannot resolve tunnel destination www.workbuddy.ai (ENOTFOUND): local name resolution failed' } },
    })
    await settle()
    assert.equal(sent.length, 2, '本机网络问题不该补发「继续」')

    // 但用户得能在事件日志里看见「为什么没继续」，否则会以为插件坏了。
    const afterNetwork = await call('GET', '/api/dsh-model-failover/state')
    assert.equal(afterNetwork.status, 200)
    const skipped = afterNetwork.json.events.filter((event) => event.kind === 'auto-continue-skipped')
    assert.equal(skipped.length, 2, '两次本机网络失败都该在日志里留痕')
    assert.equal(skipped[0].code, 'SERVER', '日志要带上原始的 code')
    assert.equal(skipped[0].trigger, 'network')
    assert.ok(skipped[0].message.includes('ENOTFOUND'), '日志要留下原始报错，便于排查')

    // 远端的问题照旧补发 —— 不能因为加了网络判据就把该救的失败一起摁掉。
    fire('turn/start', { turn: 7 })
    fire('turn/end', { turn: 7, reason: { kind: 'error', error: { code: 'SERVER', message: 'upstream returned 502 Bad Gateway' } } })
    await settle()
    assert.equal(sent.length, 3, '远端 5xx 仍应补发')

    // ── 设置真的能摁住它 ────────────────────────────────────────────────────
    const off = await call('POST', '/api/dsh-model-failover/settings', { autoContinue: false })
    assert.equal(off.status, 200)
    assert.equal(off.json.settings.autoContinue, false)

    fire('turn/start', { turn: 8 })
    fire('turn/end', { turn: 8, reason: { kind: 'max-tokens' } })
    fire('turn/end', { turn: 8, reason: { kind: 'error', error: { code: 'SERVER' } } })
    await settle()
    assert.equal(sent.length, 3, '总开关关掉后不该再补发')

    // 只关「输出撞上限」，失败照补。
    const partial = await call('POST', '/api/dsh-model-failover/settings', {
      autoContinue: true,
      autoContinueOnMaxTokens: false,
    })
    assert.equal(partial.status, 200)
    assert.equal(partial.json.settings.autoContinueOnMaxTokens, false)

    fire('turn/start', { turn: 9 })
    fire('turn/end', { turn: 9, reason: { kind: 'max-tokens' } })
    await settle()
    assert.equal(sent.length, 3, '分项关掉后撞上限不该补发')

    fire('turn/start', { turn: 10 })
    fire('turn/end', { turn: 10, reason: { kind: 'error', error: { code: 'SERVER' } } })
    await settle()
    assert.equal(sent.length, 4, '本轮失败仍应补发')
    assert.equal(sent[3].content[0].text, '继续')

    // ── 轮尾便签：真适配器 + 真监听 + 真 /notes 端点串一遍 ──────────────────
    // 这一段是整条链路的合龙测试：适配器按 sessionId 记下是谁跑的（它看得见
    // sessionId、看不见轮号），监听器在 turn/end 时补上轮号，/notes 再把它连同
    // 显示用的标签一起交出去。
    await call('POST', '/api/dsh-model-failover/settings', { autoContinue: true, autoContinueOnMaxTokens: true })
    assert.equal(typeof registered?.adapter?.stream, 'function', 'index.js 应把适配器挂到注册表上')
    // 真实的先后是 turn/start → 适配器跑 → turn/end，监听器靠这个顺序判断
    // 「这一轮到底是不是接力跑的」，所以这里也必须按真实顺序来。
    fire('turn/start', { turn: 21 })
    await drain(registered.adapter.stream({
      provider: 'model-failover',
      model: 'auto',
      messages: [user('写点东西')],
      sessionId: 's1',
    }))

    fire('turn/end', { turn: 21, reason: { kind: 'max-tokens' } })
    await settle()
    assert.equal(sent.length, 5, '第 21 轮撞上限仍应补发（上面刚把开关打开）')

    const notesRes = await call('GET', '/api/dsh-model-failover/notes?sessionId=s1')
    assert.equal(notesRes.status, 200)
    assert.equal(notesRes.json.ok, true)
    const mine = notesRes.json.notes.filter((row) => row.turn === 21)
    assert.equal(mine.length, 1, `/notes 里应该有第 21 轮：${JSON.stringify(notesRes.json)}`)
    assert.equal(mine[0].trigger, 'max-tokens')
    assert.equal(mine[0].provider, 'alpha')
    assert.equal(mine[0].model, 'one')
    assert.equal(typeof mine[0].label, 'string')
    assert.ok(mine[0].label.length > 0, '要有给用户看的标签')

    const stranger = await call('GET', '/api/dsh-model-failover/notes?sessionId=s-nobody')
    assert.equal(stranger.status, 200)
    assert.deepEqual(stranger.json.notes, [], '别的会话不该看见这条便签')
  } finally {
    process.env.DSH_HOME = previous
    rmSync(freshHome, { recursive: true, force: true })
  }
})

// 15 · 一轮跑完停下来：正在用的模型改回「无」，并发名额还回去
await check('宿主半身：一轮收工之后「正在用」改回无，占着的并发名额也还回去', async () => {
  const freshHome = mkdtempSync(join(tmpdir(), 'model-failover-rest-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = freshHome
  try {
    mkdirSync(join(freshHome, 'dsh-model-failover'), { recursive: true })
    writeFileSync(join(freshHome, 'dsh-model-failover', 'settings.json'), JSON.stringify({
      bootstrapped: true,
      continueDelaySec: 0,
      templates: [{
        id: 'default',
        name: '默认模板',
        order: [
          // beta 没有脚本 → NO_ADAPTER，会在这个会话名下留一条隔离记录。
          // 留着它，收工之后这一行才不会整行消失，断言才有得看。
          { provider: 'beta', model: 'one' },
          { provider: 'alpha', model: 'one', concurrency: 2 },
        ],
      }],
    }))

    const llm = createLlm(new Map([[routeKey('alpha', 'one'), ok('好')]]))
    llm.register('alpha', [{ id: 'one', name: 'Alpha One' }])
    llm.register('beta', [{ id: 'one', name: 'Beta One' }])
    let registered = null
    llm.registerAdapter = (routes, adapter) => { registered = { routes, adapter }; return () => {} }
    llm.registerConfigurableProviders = () => ({ replace: () => {}, dispose: () => {}, entries: [] })

    const sent = []
    const session = { id: 's-rest' }
    const agent = {
      status: 'idle',
      inbox: { hasPending: false },
      async whenIdle() {},
      followup: (message) => sent.push(message),
    }
    const agents = { get: (id) => (id === 's-rest' ? agent : undefined) }

    const listeners = new Map()
    const scoped = (extra) => ({
      ...extra,
      effect: (fn) => { fn(); return () => {} },
      on: (type, fn) => { listeners.set(type, fn); return () => listeners.delete(type) },
    })

    let handler
    const ctx = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      llm,
      get: () => undefined,
      fiber: { entry: { options: { id: 'model-failover' } } },
      effect: (fn) => { fn(); return () => {} },
      inject(names, callback) {
        if (names.includes('webServer')) {
          callback(scoped({ webServer: { register: (route) => { handler = route.handler; return () => {} } } }))
        }
        if (names.includes('agents')) callback(scoped({ agents }))
      },
    }

    const mod = await import('../index.js')
    mod.apply(ctx, {})
    await new Promise((resolve) => setTimeout(resolve, 100))

    const LOOPBACK = { host: '127.0.0.1:19387' }
    const call = async (method, path) => {
      const response = { status: 0, body: '', writeHead(status) { this.status = status }, end(payload) { this.body = payload ?? '' } }
      await handler({ method, url: path, headers: LOOPBACK }, response)
      return { status: response.status, json: JSON.parse(response.body) }
    }
    const fire = (type, data) => listeners.get('session/event')(session, { type, data })
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
    /** 这个会话那一行（没有就是 undefined）。 */
    const rowOf = async () => (await call('GET', '/api/dsh-model-failover/sessions')).json.sessions
      .find((row) => row.sessionId === 's-rest')
    /** alpha/one 在整屏并发那一栏里的那一条。 */
    const capOf = async () => (await call('GET', '/api/dsh-model-failover/sessions')).json.limits
      .find((item) => item.key === routeKey('alpha', 'one'))

    // 跑真实的一轮：beta 撞 NO_ADAPTER 进隔离，alpha 接手把话说完。
    fire('turn/start', { turn: 1 })
    for await (const _ of registered.adapter.stream({
      provider: ROUTE,
      model: 'auto',
      messages: [user('写点东西')],
      sessionId: 's-rest',
    })) { /* 把流跑完 */ }

    const running = await rowOf()
    assert.ok(running !== undefined, '跑过之后应有这个会话')
    assert.equal(running.active.provider, 'alpha', '跑的时候「正在用」就是它')
    assert.equal((await capOf()).used, 1, '跑的时候占着一格')
    assert.equal((await capOf()).cap, 2)

    // 这一轮撞了输出上限、还要补发「继续」：此刻**不能**还名额 —— 下一秒还要用它，
    // 中间那一等被别人顶进来，一篇文档就会写到一半换人。
    fire('turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
    await settle()
    assert.equal(sent.length, 1, '这一轮该补发「继续」')
    assert.equal((await capOf()).used, 1, '还要接着跑的时候，名额得留着')
    assert.equal((await rowOf()).active.provider, 'alpha', '「正在用」这时候也还是它')

    // 补发出来的那一轮正常跑完、停下来：模型改回无，名额还回去。
    fire('turn/start', { turn: 2 })
    for await (const _ of registered.adapter.stream({
      provider: ROUTE,
      model: 'auto',
      messages: [user('继续')],
      sessionId: 's-rest',
    })) { /* 把流跑完 */ }
    fire('turn/end', { turn: 2, reason: { kind: 'completed' } })
    await settle()

    const rested = await rowOf()
    assert.ok(rested !== undefined, '隔离记录还在，这一行不该整行消失')
    assert.equal(rested.active, undefined, '停下来之后「正在用」要改回无')
    assert.equal(rested.templateId, 'default', '但「这个会话挂在哪条模板上」还得留着：隔离胶囊靠它决定要不要补标模板名')
    assert.equal(rested.quarantined.length, 1, '收工不该把隔离名单一起清掉')

    const freed = await capOf()
    assert.equal(freed.used, 0, '名额要还回去，否则别人只看到空位却轮不到')
    assert.ok(freed.coolingMs > 0, '刚收工先歇一会儿（默认 5 秒），别立刻塞下一个请求')

    // 还回来的那一格真的能给别人用：同一个候选、另一个会话，立刻拿得到。
    const other = await call('GET', '/api/dsh-model-failover/state')
    assert.equal(other.status, 200)
    const stillCapped = other.json.limits.find((item) => item.key === routeKey('alpha', 'one'))
    assert.equal(stillCapped.used, 0, '设置页那份全量里同样是 0')
    assert.equal(stillCapped.cap, 2, '上限本身不该被这次收工改写')
  } finally {
    process.env.DSH_HOME = previous
    rmSync(freshHome, { recursive: true, force: true })
  }
})

rmSync(HOME, { recursive: true, force: true })

console.log(`\n${passed} 通过 / ${failed} 失败`)
process.exitCode = failed === 0 ? 0 : 1
