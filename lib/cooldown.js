/**
 * 「过一会儿自己会好」的失败 —— 冷却，而不是隔离一整天。
 *
 * 隔离（`lib/health.js`）的语义是「这个模型今天出不了东西」：额度耗尽、凭证
 * 失效、被上游封了。那种失败重试一百次也是同一个结局，所以要等到下一个逻辑日。
 *
 * 限流完全不是这回事。上游的原话（2026-11-04 线上事件日志，raccoon）：
 *
 *   raccoon: upstream rate-limited 4 consecutive request(s) to xiaohuanxiong.com;
 *   bili is holding outbound sends until 2026-11-04T08:44:44.803Z (~5s,
 *   exponential backoff) ... auto-resumes when the limit clears
 *
 * 它自己都写着 `~5s` 之后恢复。把这种失败塞进「隔离到明天 1 点」，等于因为
 * 一次五秒钟的排队，让这个模型今天一整天都不再被使用 —— 用户看到的就是
 * 「明明还能用的模型，一次限流就被踢出队列，第二天才回来」。
 *
 * 所以这里单开一档：**冷却**。冷却只让队列在接下来这一小段时间里绕开它，
 * 到点自动回来，不写进当日的隔离名单，也不影响别的会话。冷却记录只活在内存里
 * —— 它最多活几分钟，跨进程重启保留它没有任何价值，重启一次就当没事发生。
 *
 * 判据仍然遵循 `network.js` 立的规矩：**宁可漏判，不要误判**。拿不准的失败
 * 继续走隔离那条路（隔离一天最多让人少用一个模型，误冷却会让队列反复撞同一堵
 * 墙），所以这里只认非常明确的限流信号。
 *
 * 2026-11-27 补的一批：那天的实测（`429: {"type":"rate_limit_error","code":
 * "bili_throttle_hold",…,"retryable":true}`）暴露出两处**足够明确却被漏掉**
 * 的写法，漏掉的代价正好就是用户抱怨的那件事 —— 一次几秒的排队被记成「这个
 * 模型今天坏了」，隔离到明天：
 *
 *   1. **下划线形态**。`rate_limit_error` / `rate_limit_exceeded` 这类是 gRPC
 *      与 OpenAI 兼容层的标准写法，`_` 是词字符，旧的 `/\brate[- ]?limit\b/`
 *      尾上那个 `\b` 在这里根本不成立，于是标准文案反而判不出来；
 *   2. **裸的情况下只有码**。bili 的闸门把「上游在排队」包成自己的码
 *      （`bili_throttle_hold` / `bili_throttle_terminal`）发下来，message 里
 *      未必再写一遍 `rate-limited`，光看码名里的 `throttle` 就该认得出来。
 *
 * 这两类都不需要猜：写在那儿的就是「忙，等会儿」，跟「额度耗尽 / 凭证失效」
 * 没有半点含糊之处。
 *
 * 反过来，**裸的 `overloaded` / `capacity full` 刻意没有收**。它们也常常是
 * 「忙」，可惜线上真正见到的写法是 Cloudflare 的 502/504 说明页 —— 正文写着
 * "the origin is overloaded or misconfigured"，那是网关坏了；还有中转自报的
 * "system disk overloaded (99.1%)"。按裸词收下来，等于把所有 5xx 都改成冷却，
 * 隔离名单形同虚设。只收**结构化字段**（`"type":"overloaded_error"`）与
 * **协议级等价物**（gRPC 的 `RESOURCE_EXHAUSTED` 就是 google.rpc.Code 8，与
 * HTTP 429 同义），这两处写法没有第二种解释。
 *
 * 2026-11-28 又补一档：**「流没正常收尾」也算「过一会儿自己会好」**。线上原话
 * `upstream stream ended before a completion event; this turn may be incomplete`
 * 以 `TRANSPORT` 到达，早先被隔离到明天 —— 可它说的是「话说到一半被掐断」，重发
 * 一趟多半就能接着写。判据复用 `network.js` 的 {@link looksLikeStreamCut}，两处
 * 对「截断」的定义因此永远一致，不会一个说是截断、另一个说是本机网络。
 *
 * 这里只认**强证据**（`looksLikeStreamCut`），不认弱的那一档（裸的
 * `incomplete` / `truncated`）：Cloudflare 的 502 说明页正文就写着 "returned an
 * invalid or incomplete response"，那是网关坏了。判错的代价在这里是「本来今天
 * 能用的模型被踢出队列」，宁严不宽。
 *
 * 2026-11-29 修的一处**误判**：余额不足也会被上游包在 HTTP 429 里。modelscope
 * 的原话是 `429: {"message":"insufficient balance","request_id":"…"}`，早先那条
 * 「429 一票否决」把它判成限流，于是余额早就见底的模型每 30 秒被拿出来重试一次、
 * 每次都被顶回来，界面上一直闪一颗黄胶囊 —— 用户看到的却是「它明明没钱了」。
 *
 * 所以 429 **不再是一票否决**：它只说「这次调用被拒了」，没说拒的理由。理由得看
 * 码名和原文。{@link looksLikeQuotaExhausted} 认得出「余额 / 额度 / 配额」这一档
 * （`insufficient balance`、`insufficient_quota`、`Today's free usage is used
 * up`、`余额不足`、`预扣费额度失败` …），这类失败按隔离走：**它不会自己好**，等
 * 三十秒和等一天是同一件事，唯一能解开它的是用户去充值或换一个账号。
 *
 * 这一条特意排在 `status === 429` 之前，因为顺序就是优先级：钱的问题不是排队。
 */

import { looksLikeStreamCut } from './network.js'

/** 错误码层面的「忙，不是坏」。码名统一按大写比对。 */
export const TRANSIENT_CODES = new Set([
  'RATE_LIMIT',
  'RATE_LIMITED',
  'RATE_LIMIT_EXCEEDED',
  'TOO_MANY_REQUESTS',
  'THROTTLED',
  // bili 的出站闸门：上游在排队，它把这件事包成自己的码发下来。
  // `hold` 是「先攒着不发，到点自动放开」，`terminal` 是「连撞太多次，这轮
  // 不再放大，歇一会儿再手动来」—— 两个都是「等会儿」，不是「坏了」。
  'BILI_THROTTLE_HOLD',
  'BILI_THROTTLE_TERMINAL',
])

/**
 * 码名里带这些词的，一律当限流。
 *
 * 上游给限流起名字的花样比枚举得过来的多：`rate_limit`、`rate_limit_exceeded`、
 * `RATE_LIMITED`、`bili_throttle_hold`、`upstream_throttled`……与其一个个列，
 * 不如认词根 —— 只要码名里出现 rate_limit 或 throttle，语义就没有第二种解释。
 */
const TRANSIENT_CODE_PATTERN = /rate[_\s-]?limit|throttl/i

/**
 * 裸的 `429`。单列出来是因为它在别处要**被排除**：判断「没钱还是排队」时，
 * 429 本身恰恰是两边共用的外套，不能当证据（见 {@link RATE_SPECIFIC_PATTERNS}）。
 */
const BARE_429_PATTERN = /\b429\b/

/**
 * 报错文本里的限流信号。
 *
 * 为什么必须有文本这一路：线上的限流经常不是以 `RATE_LIMIT` 这个码到达的 ——
 * 有的适配器把它包成 `SERVER`（HTTP 429 落在 4xx/5xx 的兜底分支里），有的
 * 直接在 message 里写一句 `upstream rate-limited`，code 却是 `UNKNOWN`。
 * 只看码会漏掉一大半。
 *
 * 写法上刻意不用 `\b` 收尾：`_` 是词字符，`rate_limit_error` 里 `limit` 后面
 * 那个位置**不是**词边界，老写法正好在标准的 OpenAI/gRPC 文案上判不出来。
 */
export const TRANSIENT_PATTERNS = [
  // rate limit / rate-limit / rate_limit / rateLimitExceeded / rate-limited
  /rate[_\s-]?limit/i,
  // throttle / throttled / throttling / throttle_hold
  /throttl/i,
  /\btoo many requests\b/i,
  BARE_429_PATTERN,
  /\bconcurrent(?:ly)? requests?\b/i,
  // 「这个账号的并发用满了」：Anthropic 与不少中转都这么写，语义就是排队。
  /\bconcurrency (?:lim|exceed)/i,
  // gRPC 的 RESOURCE_EXHAUSTED 就是 HTTP 429 的同义词（google.rpc.Code 8）。
  /resource[_\s-]?exhausted/i,
  // 只认**结构化字段**里的 overloaded。裸词不能收：Cloudflare 的 502/504
  // 说明页正文写着 "the origin is overloaded or misconfigured"，那是网关坏了。
  /"type"\s*:\s*"overloaded(?:_error)?"/i,
]

/**
 * 码名里的「钱/额度用完了」。
 *
 * 与 {@link TRANSIENT_CODE_PATTERN} 是一对反义词：那边认「忙」，这边认「穷」。
 * 上游把这两件事都用 429 发出来，光看状态码分不开，得看名字。
 */
const QUOTA_CODE_PATTERNS = [
  // QUOTA / QUOTA_EXCEEDED / ACCOUNT_QUOTA / insufficient_quota / INSUFFICIENT_USER_QUOTA
  /quota/i,
  // balance / insufficient_balance / INSUFFICIENT_BALANCE
  /balance/i,
  // credit / insufficient_credits / CREDITS_EXHAUSTED
  /credit/i,
  // billing / BILLING_HARD_LIMIT / payment_required
  /billing|payment/i,
  // 中文码名（少见，但中转自己写的码偶尔直接是中文）
  /余额|额度|欠费/,
]

/**
 * 报错原文里的「钱/额度用完了」。
 *
 * 全是线上真实出现过的写法（2026-11-29 从 `log.json` 里逐条抄的），每一条都
 * **不可能**是限流：它们说的都是「这个账号没钱了 / 今天的免费额度发完了」，
 * 重试到明天早上也是同一个答复。
 *
 * 刻意不收的是「rate limit」「too many requests」「concurrency」这些 —— 那是
 * 另一档，见 {@link TRANSIENT_PATTERNS}。两串正则**互相独立**，谁也别覆盖谁。
 */
export const QUOTA_EXHAUSTED_PATTERNS = [
  // modelscope: 429 {"message":"insufficient balance"}
  /insufficient[_\s-]*balance/i,
  // OpenAI / 中转通用：insufficient_quota、You exceeded your current quota
  /insufficient[_\s-]*quota/i,
  /exceeded your current quota/i,
  /insufficient[_\s-]*(?:account[_\s-]*)?(?:funds|credit)/i,
  // coarena: Today's free usage is used up / ginka: Today's free quota … has run out
  /\b(?:free\s+)?(?:usage|quota|credits?)\b[^.]{0,40}\b(?:is|has|have)\s+(?:been\s+)?(?:used\s+up|run\s+out|exhausted)/i,
  /\b(?:used\s+up|run\s+out|exhausted)\b[^.]{0,30}\b(?:quota|credits?|balance)\b/i,
  // 余额不足 / 额度不足 / 额度已用尽 / 欠费
  /余额不足|额度不足|额度已?用尽|额度用完|余额已?用尽|余额为\s*0|欠费/,
  // gugaguga: 预扣费额度失败, 用户剩余额度: ＄0.009964
  /预扣费?额度失败|剩余额度|可用额度/,
  // 通用英文说法
  /\bout of credits?\b/i,
  /\bno (?:remaining )?(?:balance|quota|credits?)\b/i,
  /account (?:balance|quota) (?:is )?(?:too low|insufficient|exhausted)/i,
  // 结构化字段：insufficient_quota / billing_hard_limit_reached
  /"(?:type|code)"\s*:\s*"[^"]*(?:insufficient_quota|billing_hard_limit|payment_required)[^"]*"/i,
]

/**
 * 原文里**点名了排队动作**的那几条（`TRANSIENT_PATTERNS` 去掉裸的 `429`）。
 *
 * 为什么要单列：判断「这条到底是没钱还是排队」时，`429` 本身不能当证据 —— 它
 * 恰恰是两边共用的外套（modelscope 的余额不足也是 429）。只有「rate limit」
 * 「too many requests」「throttle」「concurrency」「RESOURCE_EXHAUSTED」这些
 * 说清了**为什么**被拒的词，才够格压住码名里的 `QUOTA`。
 */
const RATE_SPECIFIC_PATTERNS = TRANSIENT_PATTERNS.filter((pattern) => pattern !== BARE_429_PATTERN)

/**
 * 这条失败是不是「钱/额度用完了」——**不会自己好**的那一档。
 *
 * 和 {@link isTransientFailure} 的关系是互斥的：先问这一句，问出「是」就不必
 * 再看限流那几条。理由见文件头 2026-11-29 那一段：429 只是「这次被拒了」，
 * 拒的理由可能是没钱，也可能是排队，而这两件事的处置完全相反（隔离一天 vs
 * 冷却几十秒）。
 *
 * 判错的方向：**宁可漏判，不要误判**。漏判（该隔离却判成限流）的代价是「每
 * 三十秒重试一次、每三十秒失败一次、界面一直闪黄」；误判（该冷却却隔离一天）
 * 的代价是「本来还能用的模型今天不再被使用」。后者更贵，所以这里的正则只收
 * 点名了「钱/额度」的词，绝不收 `rate`、`throttle`、`429`、`concurrency`。
 *
 * @param {{code?: string, message?: string, status?: number} | undefined} failure
 * @returns {boolean}
 */
export function looksLikeQuotaExhausted(failure) {
  if (failure === undefined || failure === null) return false
  const message = typeof failure.message === 'string' ? failure.message : ''
  // 原文永远比码名具体：写了「没钱」就是没钱（哪怕码叫 RATE_LIMIT，ginka 就是
  // 这么发的）。
  if (message !== '' && QUOTA_EXHAUSTED_PATTERNS.some((pattern) => pattern.test(message))) return true
  // 反过来，原文写清了「为什么排队」时，码名叫什么都不翻案 —— 有的适配器把限流
  // 也起名叫 QUOTA。注意这里用的是去掉裸 `429` 的那一份：光说 429 不算理由。
  if (message !== '' && RATE_SPECIFIC_PATTERNS.some((pattern) => pattern.test(message))) return false
  // 原文什么都没说清，才退回看码名。`QUOTA` / `INSUFFICIENT_BALANCE` 这种码本身
  // 就是「钱」的意思，值得信一回。
  const code = typeof failure.code === 'string' ? failure.code : ''
  return code !== '' && QUOTA_CODE_PATTERNS.some((pattern) => pattern.test(code))
}

/**
 * 这条失败是不是「过一会儿自己会好」。
 *
 * 五层，顺序有意：
 *
 * 0. **钱/额度用完了** → 直接 false（{@link looksLikeQuotaExhausted}）。它排在
 *    最前面，因为余额不足也常常以 `429` 到达，而 429 本身只说「被拒了」，说不
 *    出理由。这一层必须压住下面那条状态码规则；
 * 1. **状态码 429**。到这里它才算「排队」的证据 —— 没钱的那一档已经在第 0 层
 *    被捞走了；
 * 2. **错误码**。先查枚举，再按词根认（`bili_throttle_hold` 这种上游自造的
 *    码名）；
 * 3. **报错文本里的限流写法**；
 * 4. **流没正常收尾**（{@link looksLikeStreamCut}）。这一档也算「过一会儿
 *    自己会好」：请求送到了、模型也读懂上下文了，只是话没说完就被掐断 ——
 *    换一趟重发多半就能接着写，没有理由让它今天一整天不再被使用。
 *
 * @param {{code?: string, message?: string, status?: number} | undefined} failure
 * @returns {boolean}
 */
export function isTransientFailure(failure) {
  if (failure === undefined || failure === null) return false
  // 钱的问题不是排队 —— 这句话必须排在 429 前面，见文件头 2026-11-29。
  if (looksLikeQuotaExhausted(failure)) return false
  // `status` 是 HTTP 码。适配器有时给数字、有时给字符串，两种都要认。
  if (Number(failure.status) === 429) return true
  const code = typeof failure.code === 'string' ? failure.code : ''
  if (TRANSIENT_CODES.has(code.toUpperCase())) return true
  if (TRANSIENT_CODE_PATTERN.test(code)) return true
  const message = typeof failure.message === 'string' ? failure.message : ''
  if (message === '') return false
  if (TRANSIENT_PATTERNS.some((pattern) => pattern.test(message))) return true
  return looksLikeStreamCut(message)
}

/**
 * 从报错文本里读上游自己说的「什么时候再来」。
 *
 * 按可信度从高到低认三种写法，全都是线上真实出现过的：
 *
 * 1. `until 2026-11-04T08:44:44.803Z` —— 绝对时刻，最准，直接用；
 * 2. `retry after 20s` / `retry-after: 20` / `try again in 30 seconds`；
 * 3. `(~5s, exponential backoff)` —— 括号里的相对秒数。
 *
 * 读不出来就返回 undefined，交给调用方用设置里的默认值。**不猜**。
 *
 * @param {string} message
 * @param {number} now
 * @returns {number | undefined} 毫秒数（相对 now）
 */
export function retryAfterFromMessage(message, now) {
  if (typeof message !== 'string' || message === '') return undefined

  // 1. 绝对时刻。只认 ISO 8601 那种带 T 和时区的，裸的 "2026-11-04" 太容易
  //    误伤（日志里到处都是日期），而且它也不像「什么时候恢复」。
  const at = message.match(/\buntil\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/i)
  if (at !== null) {
    const stamp = Date.parse(at[1])
    if (Number.isFinite(stamp) && stamp > now) return stamp - now
  }

  // 2. 显式的 retry-after。
  const explicit = message.match(/\b(?:retry[- ]after|try again in|retry in)\b[^\d]{0,8}(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)?/i)
  if (explicit !== null) {
    const value = Number.parseFloat(explicit[1])
    if (Number.isFinite(value) && value > 0) return scale(value, explicit[2])
  }

  // 3. 括号里的 `~5s` / `5 seconds`。放宽到全文，但要求带单位，否则
  //    「4 consecutive request(s)」里的 4 会被读成四毫秒。
  const relative = message.match(/[~≈]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)\b/i)
  if (relative !== null) {
    const value = Number.parseFloat(relative[1])
    if (Number.isFinite(value) && value > 0) return scale(value, relative[2])
  }

  return undefined
}

/** 把「数值 + 单位」换成毫秒。没写单位按秒算 —— 限流说的都是秒。 */
function scale(value, unit) {
  const text = typeof unit === 'string' ? unit.toLowerCase() : ''
  if (text.startsWith('ms') || text.startsWith('milli')) return value
  if (text.startsWith('m') && !text.startsWith('ms')) return value * 60_000
  return value * 1000
}

/**
 * 这次限流该让这个模型歇多久。
 *
 * 优先级：上游明说的 > 设置里的默认值。上游说 5 秒就歇 5 秒 —— 它比我们更
 * 清楚自己什么时候能接活。
 *
 * @param {{code?: string, message?: string, retryAfterMs?: number}} failure
 * @param {number} now
 * @param {number} fallbackMs - 设置里的默认冷却时长
 * @param {number} maxMs - 冷却时长的硬上界
 * @returns {number}
 */
export function cooldownMsFor(failure, now, fallbackMs, maxMs) {
  const hinted = failure?.retryAfterMs
  let ms
  if (Number.isFinite(hinted) && hinted > 0) ms = hinted
  else {
    const parsed = retryAfterFromMessage(failure?.message, now)
    ms = parsed === undefined ? fallbackMs : parsed
  }
  if (!Number.isFinite(ms) || ms <= 0) ms = fallbackMs
  const ceiling = Number.isFinite(maxMs) && maxMs > 0 ? maxMs : 60 * 60 * 1000
  // 下界一秒：上游说 200ms 的时候按 200ms 排一次没意义，队列还没走到它就到了。
  return Math.min(ceiling, Math.max(1000, Math.round(ms)))
}

/**
 * 冷却表 —— 纯内存，只活这一程。
 *
 * 键是 `routeKey(provider, model)`，值是「到这一刻为止别用它」。**不分会话、
 * 不分模板**：限流是按供应商的账号算的，甲会话撞了限流，乙会话再打过去只会
 * 让它更慢 —— 这一点和隔离（按会话 × 模板）刚好相反，别把两者混成一件事。
 *
 * 过期的条目在读的时候顺手丢掉，不需要定时器。
 */
export class Cooldowns {
  /** @param {{ now?: () => number }} [options] */
  constructor(options = {}) {
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    /** @type {Map<string, {until: number, code: string, message: string, at: number, provider: string, model: string}>} */
    this.entries = new Map()
    /** 已经开过几趟调用。见 `beginCall()`。 */
    this.calls = 0
    /** 此刻还**没跑完**的调用:趟号 → 它的开工时刻。 */
    this.open = new Map()
  }

  /**
   * 一趟模型调用开工了。
   *
   * 为什么要记这个：冷却到期不等于马上就能把队首抢回来。上游的限流是按它的
   * 账号算的，而**正在跑的那一趟**是别的模型在替它干活 —— 那一趟跑到一半就把
   * 队首还回去，等于用户手上正写着的半句话被从中间换个人接着写。所以规则是：
   * 冷却到期只说明「可以排队了」，真正回队首还要等那一趟跑完（或者它报错收场）。
   *
   * @returns {number} 这一趟的趟号，收工时交给 `endCall()`。
   */
  beginCall() {
    this.calls += 1
    this.open.set(this.calls, this.now())
    return this.calls
  }

  /** 这一趟跑完了（成功、报错、被取消都算）。 */
  endCall(call) {
    if (!Number.isInteger(call)) return false
    return this.open.delete(call)
  }

  /**
   * 冷却早就到点了，但因为「还有人在替它跑这一趟」，现在还不能回队首。
   *
   * 判据只有一条：有没有哪一趟调用是在它冷却到期**之前**就开工、到现在还没收工。
   * 有，就是还在被替着；没有，它就可以回去了。
   *
   * @param {string} key
   * @returns {boolean}
   */
  held(key) {
    const entry = this.entries.get(key)
    if (entry === undefined) return false
    if (entry.until > this.now()) return false
    for (const startedAt of this.open.values()) {
      if (startedAt < entry.until) return true
    }
    return false
  }

  /** 这个模型此刻还在冷却里吗（「等这一趟跑完」的也算）。 */
  has(key) {
    const entry = this.entries.get(key)
    if (entry === undefined) return false
    if (entry.until > this.now()) return true
    if (this.held(key)) return true
    // 到点了、也没人替它跑：顺手扔掉，免得表一直长。
    this.entries.delete(key)
    return false
  }

  /** 此刻所有还在冷却里的键（含等着的，顺手清掉真正过期的）。 */
  keys() {
    const at = this.now()
    const live = new Set()
    for (const [key, entry] of this.entries) {
      if (entry.until > at) live.add(key)
      else if (this.held(key)) live.add(key)
      else this.entries.delete(key)
    }
    return live
  }

  /** 还剩多少毫秒（已过期或没有就是 0）。 */
  remaining(key) {
    const entry = this.entries.get(key)
    if (entry === undefined) return 0
    return Math.max(0, entry.until - this.now())
  }

  /**
   * 让这个模型歇一会儿。
   *
   * @param {string} key
   * @param {{provider?: string, model?: string, code?: string, message?: string, ms: number, at?: number}} input
   * @returns {{until: number, ms: number}} 排到什么时候
   */
  put(key, input) {
    const at = Number.isFinite(input?.at) ? input.at : this.now()
    const ms = Number.isFinite(input?.ms) && input.ms > 0 ? Math.round(input.ms) : 0
    // 已经在冷却里且新排的结束得更早，就别把时间缩短 —— 上游第二次报的
    // 「再等 5 秒」通常是从**现在**起算的，但队列刚刚才因为第一次撞墙绕开它，
    // 缩短等于让它在还没缓过来的时候又被戳一下。
    const previous = this.entries.get(key)
    const until = previous !== undefined && previous.until > at + ms ? previous.until : at + ms
    this.entries.set(key, {
      provider: typeof input?.provider === 'string' ? input.provider : '',
      model: typeof input?.model === 'string' ? input.model : '',
      code: typeof input?.code === 'string' ? input.code : '',
      message: typeof input?.message === 'string' ? input.message.slice(0, 400) : '',
      at,
      until,
    })
    return { until, ms: until - at }
  }

  /** 立刻把某条冷却摘掉（它刚刚产出内容，说明早就缓过来了）。 */
  delete(key) {
    return this.entries.delete(key)
  }

  /** 清空（用户点「解除隔离」时顺手把冷却也解了 —— 那是同一个「重新试一次」的意图）。 */
  clear() {
    const count = this.entries.size
    this.entries.clear()
    return count
  }

  /** 给界面看的一份平铺列表（含还在冷却的、以及「等这一趟跑完」的）。 */
  view() {
    const at = this.now()
    const rows = []
    for (const [key, entry] of this.entries) {
      if (entry.until > at) {
        rows.push({ key, ...entry, held: false, remainingMs: entry.until - at })
        continue
      }
      // 到点了，但替它跑的那一趟还没收工 —— 留在表里，让界面说清楚它在等什么。
      if (this.held(key)) {
        rows.push({ key, ...entry, held: true, remainingMs: 0 })
        continue
      }
      this.entries.delete(key)
    }
    rows.sort((left, right) => left.until - right.until)
    return rows
  }
}
