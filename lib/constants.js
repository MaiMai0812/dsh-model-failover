/**
 * 全局常量与配置默认值。
 *
 * 这些字符串同时被 Host 半身、浏览器半身和设置页 API 使用；浏览器半身是
 * 手写的 ModuleLoader bundle，不能 import 这个文件，因此改动时必须同步
 * client.js 顶部的镜像常量。
 */

/** 插件注册的 provider 路由 id。用户在模型选择器里看到的「模型」来自这里。 */
export const ROUTE = 'model-failover'

/**
 * 队列模板的 id 就是模型 id。
 *
 * 每个模板在这条路由下注册成一个模型：用户在 DSH 的模型选择器里挑中哪个
 * 模板，那个会话就用哪个模板的队列（`GenerateOptions.model` 会原样送到
 * 适配器的 `stream(options)` 里）。
 */
export const DEFAULT_TEMPLATE_ID = 'default'

/** 第一次装上时自动建的那个模板的名字。 */
export const DEFAULT_TEMPLATE_NAME = '默认模板'

/** 一个模板最多多少个候选。 */
export const MAX_TEMPLATE_CANDIDATES = 40

/** 模板名的最大长度。 */
export const MAX_TEMPLATE_NAME = 24

/** `sameModelRetries` 的上限：再多也只是把同一堵墙撞更多次。 */
export const MAX_SAME_MODEL_RETRIES = 5

/**
 * `idleTimeoutSec` 的上限：一小时还没吐一个字，等下去没有意义。
 *
 * 下限是 0（= 不管，回到旧行为），上界放到 3600 是因为确实有人会在夜里挂一个
 * 超长任务，而「多久算卡住」只有他自己知道。
 */
export const MAX_IDLE_TIMEOUT_SEC = 3600

/** 隔离记录里「卡住不动」用的错误码。 */
export const CODE_IDLE_TIMEOUT = 'IDLE_TIMEOUT'

/**
 * 隔离记录里「用户在会话页按了跳过」用的错误码。
 *
 * 它和别的码不一样：不是上游说的，是**用户**说的。所以它不该被当成「这个模型
 * 今天坏了」的证据 —— 计数里照样记一笔失败（用户确实不想用它），但事件日志里
 * 写的是另一件事，界面上也另有一句人话。
 */
export const CODE_MANUAL_SKIP = 'MANUAL_SKIP'

/**
 * 冷却时长的默认值（秒）。
 *
 * 限流是秒级到分钟级的，不是「今天不行」。默认给 60 秒：既够上游把排队的
 * 请求消化掉，又不会让一个其实已经缓过来的模型白等太久。上游自己在报错里
 * 说了时间的（`retry after 20s`、`until 2026-11-04T08:44:44Z`）就用它的。
 */
export const DEFAULT_COOLDOWN_SEC = 60

/** 冷却时长的上界：再久就不该是「冷却」了，那是隔离该管的事。 */
export const MAX_COOLDOWN_SEC = 3600

/**
 * 并发上限的**收工冷却**默认时长（秒）。
 *
 * 设了并发上限的候选，最后一格还回去之后要歇这么久才重新接客。5 秒是个折中：
 * 够上游把那边真正收尾的连接/配额放掉，又不至于让下一个会话干等。
 * `0` 表示不歇 —— 那是有意义的设置，不能当成「没设」回落到默认。
 */
export const DEFAULT_LIMIT_COOLDOWN_SEC = 5

/** 收工冷却的上界。超过一分钟就不是「等一下」了，用户会以为是坏了。 */
export const MAX_LIMIT_COOLDOWN_SEC = 300

/** 设置页与模型选择器里显示的 provider 名。 */
export const ROUTE_LABEL = '模型接力'

/** 模型选择器里显示的一行说明。 */
export const MODEL_DESCRIPTION = '按这个模板的优先级顺序依次尝试已接入的模型，失败自动切换。'

/**
 * 老版本里那条路由下唯一的模型 id。
 *
 * 那时候还没有模板，会话里存下来的 `model` 就是它。现在只在读旧会话时用：
 * 见到 `auto` 就当成默认模板。
 */
export const LEGACY_MODEL_ID = 'auto'

/** 设置页 API 的路径前缀。 */
export const API_PREFIX = '/api/dsh-model-failover'

/** 设置命名空间 / 配置文件目录名。 */
export const NAMESPACE = 'dsh-model-failover'

/** 一条模板的出厂形状。 */
export function emptyTemplate(id = DEFAULT_TEMPLATE_ID, name = DEFAULT_TEMPLATE_NAME) {
  return { id, name, order: [] }
}

/** 设置默认值。任何一项在设置文件里缺失或类型不对时回落到这里。 */
export const DEFAULT_SETTINGS = {
  /** 总开关；关掉时队列直接交给第一个候选模型。 */
  enabled: true,
  /** 是否已用当前目录完成过一次自动填充。 */
  bootstrapped: false,
  /**
   * 队列模板。至少一条，第一条永远是默认模板。
   *
   * 老版本里这里是扁平的 `order`；`normalizeSettings` 会把那份顺序灌进默认
   * 模板，所以升级不会丢队列。输出里不再保留顶层 `order`。
   */
  templates: [],
  /** 设置页正在编辑哪个模板（只是界面状态，不影响任何会话）。 */
  editedTemplate: DEFAULT_TEMPLATE_ID,
  /** 每天几点（本地时间，0-23）解除隔离、重新从第一个模型开始尝试。 */
  resetHour: 1,
  /** 老开关，已被 `sameModelRetries` 取代，只为读得懂旧 settings.json 留着。 */
  retrySameModelOnce: true,
  /**
   * 同一个模型最多试几次（含第一次），也就是「换账号」的机会有几次。
   *
   * 一个 provider+model 背后可能挂着好几个账号 —— `dsh-our-free-model` 这类
   * 把别家模型反代进来的插件就是这样，失败一次它只把**那个账号** bench 掉，
   * 池子里剩下的账号照样能用。可从 DSH 这边看只有一个 provider+model，
   * 想让它换个人来答，唯一的办法就是把这个请求原样再发一遍（每次重发都会
   * 重新进一次账号池）。试满这么多次还不行，才判这个模型今天不行、顺延下一个。
   *
   * 注意这些重发**不带「继续」**：新账号压根没写过东西，没有可继续的。
   */
  sameModelRetries: 2,
  /** 自动重发的内容。 */
  continueText: '继续',
  /** 队列里要隐藏的 provider（默认隐藏插件自己，避免自我递归）。 */
  hiddenProviders: [],
  /** 全部候选都被隔离时，是否仍然按原顺序硬着头皮试一遍。 */
  retryWhenAllQuarantined: true,
  /**
   * 一轮结束时是否自动再补一句「继续」（见 lib/autocontinue.js）。
   *
   * 这是**整个 DSH** 的行为，不限于「模型接力」这条路由：监听器挂在
   * `session/event` 上，任何模型跑出来的轮都会经过它。设置页里那一节叫
   * 「DSH 异常」，就是为了不让人以为只有接力模型才管用。
   */
  autoContinue: true,
  /** 触发条件之一：dsh 报了「本轮运行失败」。 */
  autoContinueOnFailure: true,
  /** 触发条件之一：输出撞到 token 上限被截断。 */
  autoContinueOnMaxTokens: true,
  /**
   * 运行失败时最多自动补发几次。
   *
   * 默认只补一次：失败往往意味着"这个任务现在做不下去"（模型不肯、工具报错、
   * 上下文被拒），再问一遍得到的常是同一个结局，补十次只是把同一段错误刷十遍。
   * 撞 token 上限完全不同 —— 那是**没写完**，接着写就好，所以那边给到 10。
   */
  autoContinueFailureLimit: 1,
  /** 输出撞到 token 上限时最多自动补发几次。截断是"没写完"，多补几次是常态。 */
  autoContinueMaxTokensLimit: 10,
  /**
   * 每次失败之后、真正把「继续」发出去之前，先安静等这么多秒。
   *
   * 两个补发口子共用这一个间隔：适配器里「换个候选 / 同模型重发」的那一跳，
   * 以及轮级 `lib/autocontinue.js` 里补的那一句。**第一次失败也一样等** ——
   * 刚撞了限流或上游抖动的模型，隔 0.2 秒再戳一次只会再撞一次。
   * 0 表示不等（回到旧行为）。
   */
  continueDelaySec: 5,
  /**
   * 一个模型多久没有任何输出就算「卡住了」，把它隔离掉换下一个。
   *
   * 有些上游不报错也不吐字：连接挂着、HTTP 头收完了、然后就没有然后了。
   * 从 DSH 这边看这跟「模型在很慢地思考」长得一模一样，只能靠时间判。
   * 计时从**发出请求**开始，任何 chunk（含思考增量）都会把表拨回去 ——
   * 只要它还在动，就不算卡住。0 表示不管（回到旧行为）。
   */
  idleTimeoutSec: 120,
  /**
   * 一个模型被限流之后，先让队列绕开它多久（秒）。
   *
   * 这是**冷却**，不是隔离：限流是「等一下就能用」，隔离是「今天别指望它」。
   * 冷却到点自动解除，不写进当日隔离名单，也不影响别的会话。上游在报错里
   * 说了具体时间的（`retry after 20s` / `until ...T08:44:44Z`）以它为准，
   * 这个值只在它没说的时候兜底。0 表示不冷却（照旧隔离一整天）。
   */
  cooldownSec: DEFAULT_COOLDOWN_SEC,
  /**
   * 设了并发上限的模型，用完之后歇几秒再重新接客。
   *
   * 上游那边的连接/配额通常比本地慢半拍：本地一放手就立刻塞下一个请求进去，
   * 很容易撞出个跟模型质量毫无关系的 429。只影响填了并发上限的候选。
   * `0` 表示不歇。
   */
  limitCooldownSec: DEFAULT_LIMIT_COOLDOWN_SEC,
  /**
   * 计费按队列里**真正被调用的那个模型**记，而不是按「模型接力」这个名字。
   *
   * 本插件是包装路由：宿主发起的调用叫 `model-failover/<模板 id>`，适配器再换成本轮
   * 的真实候选重发一次。dsh-cost-meter 若无外力介入，会把账单记在路由名头上。
   * 打开这个开关后本插件会把真实名字交给它（做法见 lib/billing-attribution.js）。
   *
   * 默认开 —— 用户想看的就是「钱花在哪个模型上了」。关掉只是回到旧行为。
   */
  billByRealModel: true,
  /** 每次切换/隔离都记进事件日志。 */
  keepEventLog: true,
  /** 事件日志最多保留多少条。 */
  eventLogLimit: 200,
  /**
   * 会话页「隔离队列」里显不显示子智能体的会话。
   *
   * 默认不显示：子智能体干活时也是一次正经会话（也会走接力、也会撞墙），但那是
   * 你委托出去的一次执行，不是你在侧边栏里开的那个对话。
   */
  showSubagentSessions: false,
  /** 会话页「隔离队列」里显不显示别的工作区的会话。默认显示 —— 那也是你的对话。 */
  showForeignSessions: true,
}

/**
 * 不该触发切换的错误码 —— 它们是**请求**的问题，不是模型的问题。
 *
 * - `ABORTED`   用户自己按了停止（Esc / 停止按钮）。换了模型也是一样的结局，
 *               而且把用户已经扣住的半截输出换掉更糟，所以原样交回真实结局。
 *
 * `CONTEXT_WINDOW_EXCEEDED` **故意不在这个表里**了：它不是「请求本身不可救」，
 * 而是「这个模型的窗口装不下这一轮」。队里要是有窗口更大的候选，换过去就能
 * 接着写 —— 那才是用户要的「归到模型错误里，自动接队列下一个」。只有在
 * 一个更大的都找不到时，才由 `lib/adapter.js` 把它交回给 agent loop 去压缩。
 *
 * 其余一切错误码都当作「这个模型现在不行」：接着试队列里的下一个。至于
 * 「不行多久」分两档，由 `lib/cooldown.js` 的 `isTransientFailure()` 决定：
 *
 * - **限流**（HTTP `429`；码名里带 rate_limit / throttle 的，含 bili 闸门自己的
 *   `bili_throttle_hold` / `bili_throttle_terminal`；文本里明确写着 rate-limited /
 *   Too Many Requests / concurrency limit；gRPC 的 RESOURCE_EXHAUSTED）→
 *   **冷却**：绕开 `cooldownSec` 秒，到点自动回来，不写进当日隔离名单。
 *   限流本来就是「等一会儿」，隔离一整天是冤枉它。
 *   **但余额/额度耗尽不走这一档**，哪怕它也是 429 发下来的（modelscope 就是
 *   `429: {"message":"insufficient balance"}`）：钱的问题不会自己好，等三十秒和
 *   等一天是同一件事。判据见 `lib/cooldown.js` 的 `looksLikeQuotaExhausted()`，
 *   它排在 429 之前。
 * - 其余（额度 QUOTA / 凭证 INVALID_CREDENTIAL / 空响应 EMPTY_RESPONSE /
 *   服务端 SERVER / 超时 TIMEOUT / 网络 TRANSPORT / 装配 NO_ADAPTER）→
 *   **隔离到下一个逻辑日**。对使用者来说它们一模一样：这个模型今天产不出东西。
 */
export const NON_FAILOVER_CODES = new Set(['ABORTED'])

/**
 * 「连着撞输出上限」写进隔离名单时用的错误码。
 *
 * 撞一次上限不是坏事（那就是没写完，接着写就行）。但同一个模型在一个任务上
 * 连着撞，说明它根本写不完这一轮：要么窗口已经撑满，要么它习惯性收不住。
 * 继续在它身上耗着，用户看到的只是同一句半截话被反复截断 —— 所以攒够次数
 * 就把它记进当天的隔离名单，让队里下一个接手（用户 2026-11-20 点名要的）。
 */
export const CODE_MAX_TOKENS_STREAK = 'MAX_TOKENS_STREAK'

/** 等待队列里出现可用候选时，事件日志里用的原因码。 */
export const CODE_NO_VISIBLE_OUTPUT = 'NO_VISIBLE_OUTPUT'

/** 把 (provider, model) 合成一个可当 Map 键、可写进 JSON 的字符串。 */
export function routeKey(provider, model) {
  return `${provider}\u0000${model}`
}

/** routeKey 的逆运算。 */
export function splitKey(key) {
  const at = key.indexOf('\u0000')
  if (at < 0) return { provider: key, model: '' }
  return { provider: key.slice(0, at), model: key.slice(at + 1) }
}
