// lib/card-render.mjs — pure card-rendering cluster (leaf module for rendering).
// Extracted from index.js during modular split along the card axis: card state
// shape, text folding/chunking, table demotion, element counting, failure copy,
// status bar, goal footer, session snapshot, archive text, markdown sanitize.
// No import from index.js (acyclic); index.js imports these bindings back.


// 构建标记（2026-09-18 落地复验教训）：此前要确认"线上到底跑的是哪一份 index.js"，
// 只能靠外部 md5 比对源码与 profile 副本 —— 太绕，而且副本是实体拷贝（HMR 碰不到它）。
// 现在 apply 时直接打印**自身文件**的版本与 md5：`grep 'plugin apply'` 一眼可查。
// 版本取**部署目录里**的 package.json —— 元数据陈旧（副本曾长期停在 0.2.0）会在这里露出来。
// 0.7.22（独立审查 LOW）：指路语在"上卡/摘卡/降级"多处按**字面全等**匹配。
//   文案一改，filter 就静默不再命中 ⇒ 过程卡上同时留着指路语和结论正文（重复内容）。
//   因此字面量集中到此，所有收发站点引用同一常量。
export const CONCLUSION_POINTER= '✅ 本轮完成，结论见下方卡片。'

// 第十二轮门槛（MEDIUM）：同一条理由适用于**另一句指路语**——它在「摘卡/上卡/降级/回填」
//   四处按字面全等匹配（含 CARD_LABEL_SKIP），改文案同样会静默失配。集中到同一个地方。
export const ANSWER_POINTER= '✅ 已收到你的选择，继续处理中…'


export const CARD_ARCHIVE_TEXT_MAX = 8000
// ⚠️ 2026-10-01 真机实证（维护者 引用一张卡片，卡面回「内容未登记，可能是更早的消息」）：
//    登记表原本**只在内存**里，而 dsh 重启（改插件代码/框架升级）会把它清空
//    ⇒ **重启前发出的卡片一律查不到**（实证：维护者 引的卡 `om_x100b64d11132f0a0b0484fbba40a0ca`
//    建于 v0.4.10 重启之前，日志 `card created … 65263` vs `plugin apply … 65275`）。
//    ⇒ 落盘到 `~/.dsh-feishucard/message-index.json`（沿用已有 state 目录，**零新增飞书权限**）：
//      启动时加载；**未命中时再读一次盘**（覆盖"本进程启动前写进去的"这一类）。


export const CARD_LABEL_SKIP = new Set([
  '正在工作中…', '继续处理中…',
  CONCLUSION_POINTER, ANSWER_POINTER,
])


export function cardLabel(card) {
  const blocks = (card && card.blocks) || []
  let best = ''
  for (const block of blocks) {
    if (block && block.type === 'message' && block.text && !CARD_LABEL_SKIP.has(block.text)) best = block.text
  }
  if (!best) {
    // 还在跑（或只有占位符）时退到**最后一条过程话语**（例如 `🎯 <目的>`）——
    // 它比「正在工作中…」有信息量；都取不到就给中性文案，**绝不留占位符**。
    for (const block of blocks) {
      if (block && block.type === 'note' && block.text && !CARD_LABEL_SKIP.has(block.text)) best = block.text
    }
  }
  if (!best) best = '（内容还在生成中）'
  return 'bot 的回复卡片：' + String(best).replace(/\s+/g, ' ').slice(0, 60)
}

// 未命中的哨兵文案：**惟一定义**（日志判定也用它，避免"改文案就静默把 miss 判成 hit"，审查项）


export const UNSUPPORTED_HTML_TAG_RE = /<\/?(?:div|span|table|thead|tbody|tr|td|th|html|body|script|style|iframe)\b[^>]*>/gi


export function splitRescueText(text, maxBytes) {
  const parts = []
  let part = ''
  let bytes = 0
  for (const ch of String(text == null ? '' : text)) {
    const n = Buffer.byteLength(ch, 'utf8')
    if (part && bytes + n > maxBytes) {
      parts.push(part)
      part = ''
      bytes = 0
    }
    part += ch
    bytes += n
  }
  if (part) parts.push(part)
  return parts
}


export function lastPlanModeActive(agent) {
  try {
    const events = agent && agent.session ? sessionEvents(agent.session) : []
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      if (e && e.type === 'plan/mode' && e.data) return Boolean(e.data.active)
    }
  } catch (error) {
    console.log('[fs] plan mode probe failed: ' + String(error && error.message || error))
  }
  return false
}
// 0.7.8：卡片的**创建序号**（跨代单调，挂 globalThis）—— 用来判"同会话里哪张卡更新"。
//   为什么不用时间戳：热重载后新实例的计数器会从头开始，同毫秒还会打平；
//   僵尸卡判据要求"后建的卡序号一定更大"。


export function nextCardStamp() {
  const g = globalThis
  g.__fsCardSeq = Number(g.__fsCardSeq || 0) + 1
  return g.__fsCardSeq
}


export const WORKING_PLACEHOLDER = '正在工作中…'
// 封口/换卡前必须摘掉"正在工作中…"占位符（本文件多处已明令：封口后的卡不许留着它）。
// 审查项：换卡路径（rotateTables / openGoalCard.rotate / rotateAdoptedCard）漏了这一步。


export function dropWorkingPlaceholder(card) {
  if (!card || !Array.isArray(card.blocks)) return 0
  const before = card.blocks.length
  card.blocks = card.blocks.filter((b) => !(b.type === 'message' && b.text === WORKING_PLACEHOLDER))
  return before - card.blocks.length
}
// 0.7.20：`from` = 被接续的**上一张卡**（换卡/分卡/答题续写都算同一轮的延续）。
//   只继承一件事：静默提示**已播次数**。否则"提示一发就换卡"会把计数器一起换掉，
//   上限形同虚设（2026-10-04 独立审查后自查发现：换卡链上的卡每张都从 0 重新数 ⇒ 还是刷屏）。


export function makeCardState(agent, from) {
  return {
    agent: agent || null,
    // 底部状态栏形态（2026-10-01 定 A 方案）：
    //   'full' = 灰底那条（状态 ｜ 目标 ｜ 上下文占比 ｜ 缓存命中）—— **结论卡 / 自动卡**用
    //   'bare' = 只有一行裸状态（运行中… / ✅ 已完成）—— **普通回合的过程卡**用（工作日志不摆状态栏）
    // 分卡只有到**封口时**才知道 ⇒ 过程卡先设 bare；若不满足分卡条件（短任务），
    // 封口时升级成 full（那张卡本身就是结论卡）。
    footerMode: 'full',
    token: '',           // message id; '' => create, else PATCH
    blocks: [],          // [{type:'message'|'note',text,seq?} | {type:'tools',toolIds:[]}]
    tools: new Map(),    // callId -> {name,args,status,error}
    status: 'running',   // running | completed | error | sealed
    lastSyncAt: 0,
    failCount: 0,
    circuitOpen: false,
    retryUntil: 0,
    // 内部记录（配套改动 方案 1）发送前字节闸用的两个字段：换卡处置回调（由 startCardWatcher 挂上、
    //   stop 时撤）与喊话去抖时刻。登记在这里，是为了「卡上有哪些可变状态」仍有一份完整清单可读。
    onSizeBudget: null,
    sizeGuardAt: 0,
    queue: Promise.resolve(),
    // 2026-09-15 修复：一卡一游标 + 已消费事件去重。
    // 旧实现的 seal 前补扫用 `{from: seqBefore}`（本轮起点）重放整轮，而 appendNote 无去重
    // → split 之后新卡会把 split 前的内容再写一遍、split 后的内容写两遍
    //   （用户反馈的"同一段东西分两个卡片发、内容大量重复"）。
    cursor: 0,           // 本卡已消费到的事件下标（== seq）
    seenSeqs: new Set(), // 已写入卡片的 assistant/message seq（防重放重复）
    createFailed: false, // 建卡失败过 → 不再重复建卡（防超时导致的孤儿卡与多张卡）
    // 2026-09-16：诚实状态用。lastEventAt = 上次有新事件的时刻；idleMinutes = 已静默分钟数（0=正常）
    lastEventAt: Date.now(),
    idleMinutes: 0,
    // 2026-10-03：静默的**种类**（'tools'=工具在跑 / 'silent'=上游没回包）+ 在跑的工具名 +
    // 已发出过"上游没回包"纯文本提示（每轮只发一次）+ 未完成的工具计数。
    idleKind: '',
    idleToolName: '',
    pendingTools: 0,
    // 2026-10-03：上次"长静默播报"的时刻（同一种静默最多每 10 分钟播一条，防刷屏）
    stallNotifiedAt: 0,
    // 0.7.20：这一轮已播过几次静默提示（上限 DSH_STALL_NOTICE_MAX；**换卡时从上一张继承**，
    //   见 makeCardState 的 `from`），以及「agent 已 idle 且无拥有者」的起始时刻
    //   （孤儿卡补封口的宽限计时，见 CARD_ORPHAN_SEAL_MS）。
    stallNoticeCount: Number(from && from.stallNoticeCount || 0),
    idleSince: 0,
    // 0.7.20：内容进卡 / 推送成功 的两个时刻（配对使用，见 scanCard 尾部与 syncCard 成功处）。
    //   热重载接管靠它判定"这张卡欠不欠一次推送"，不靠无脑重推（无脑重推=内容重复）。
    lastScannedAt: 0,
    lastPushedAt: 0,
    // 2026-10-03 H：计划模式开关（读会话 `plan/mode` 事件）—— 状态栏据此显示「📋 计划模式」
    // 初值必须**回扫会话**（见 lastPlanModeActive），不能硬编码 false：否则开关之后建的卡全错。
    planActive: lastPlanModeActive(agent),
    // 2026-10-03 F：这张卡是否已经做过"正文抢救"（内容被拒 ⇒ 摘片段重发纯文本，只做一次）
    rescued: false,
    // 0.7.8：创建序号（跨代单调）—— 判"同会话哪张卡更新"用（僵尸卡闸门 / 单 watcher 不变式）。
    bornSeq: nextCardStamp(),
  }
}

// Short arg summary for a tool line (picks the most informative fields).


export function toolArgSummary(argsJson) {
  let obj
  try { obj = JSON.parse(argsJson || '{}') } catch { return '' }
  const picks = []
  for (const key of ['path', 'file_path', 'pattern', 'query', 'command', 'url', 'name', 'message', 'file', 'prompt']) {
    const v = obj[key]
    if (v !== undefined && v !== null && typeof v !== 'object' && typeof v !== 'boolean') {
      picks.push(String(v))
      if (picks.length >= 2) break
    }
  }
  // 2026-09-16 修复：此处曾被误插入一行 `if (cmd && EGRESS_CMD_RE.test(cmd)) ...`
  // （从 approvalReasonFor 里抄过来的"联网/外发命令"判断），但本函数作用域内没有 cmd，
  // 且该插入同时删掉了 `const joined = ...` 一行 → 本函数**每次调用必抛
  // ReferenceError: cmd is not defined**，导致卡片工具面板构建失败、
  // 流式更新整条链路崩掉，只能退化成最后一条纯文本回复（用户反馈"隔很久才回、看不到进度"）。
  // 现按 git 历史（5c800e5 等提交）还原为已知正确实现；"联网/外发命令"提示由
  // approvalReasonFor（第 ~1868 行，那里的 cmd 有正确定义）负责，职责不重复。
  const joined = picks.join(' ').replace(/\s+/g, ' ').trim()
  return joined.length > 80 ? joined.slice(0, 80) + '…' : joined
}

// First error/result text inside a tool/result message.


export function toolResultText(message) {
  if (!message || !Array.isArray(message.content)) return ''
  const block = message.content[0]
  const inner = block && block.content
  if (!inner || !Array.isArray(inner)) return ''
  for (const c of inner) {
    if (c && c.type === 'text' && typeof c.text === 'string') {
      const t = c.text.trim()
      if (t) return t
    }
  }
  return ''
}

// Agent spoken words (text blocks of assistant/message) — the "process
// narration" shown inline on the card; reasoning blocks are NOT pushed.


export function extractProcessText(message) {
  if (!message || !Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      const t = block.text.trim()
      if (t) parts.push(t)
    }
  }
  return parts.join('\n').trim()
}

// 纯目的行旁白：全部非空行都以 🎯 开头（项目约定：每次调用工具前先写一行 🎯 目的）。
// 这类文本是「过程旁白」，**不构成对用户的答复** —— 封口时不能拿它当结论，否则会产出
// 只含一行 🎯 的无信息结论卡（turn 9 体检已把它列为验收项：新增数必须为 0）。


export function isNarrationOnly(text) {
  const lines = String(text || '').split('\n').map((line) => line.trim()).filter(Boolean)
  if (lines.length === 0) return false
  return lines.every((line) => line.startsWith('🎯'))
}

// 本轮失败原因 —— 只认上游**显式标记**，不靠文案去猜（开发标准 §10.2-2）：
//   turn/end          → data.reason = { kind:'error', error:{ message, code, status } }
//   assistant/attempt → data.stream[].chunk = { type:'finish', reason:{ kind:'error', failure:{...} } }
// 背景（2026-09-18 真机事故，会话 <session_id> seq=724-727）：账户余额不足时上游返回
// 402 QUOTA「Insufficient Balance」，整轮**一个 assistant/message 都没有**；旧实现只写
// 「（Agent 未产生文字回复）」、状态行还显示「✅ 已完成」→ 维护者：'我都不知道它为什么突然不回我了'。


export function failureSummary(failure) {
  const message = String(failure && failure.message || '').trim()
  const code = String(failure && failure.code || '').trim()
  const status = failure && failure.status !== undefined && failure.status !== null ? String(failure.status) : ''
  const tag = [code, status].filter(Boolean).join(' ')
  const zh = failureZh(failure)
  const raw = message + (tag ? ' · ' + tag : '')
  return {
    // 内部记录：桥内**来源标记** —— 走到这里的都是 DSH 回合层的显式 error 标记
    //   （turn/end reason.kind==='error' ／ assistant/attempt finish reason），属系统级消息；
    //   渲染入口按此标记走档位降级（visibleFailureText），不靠文案正则猜来源。
    systemError: true,
    // 部署配置错误类（unknown prompt variable／agent-preset/not-found）。
    //   病根在 bot 配置 ⇒ 卡面文案承诺「已通知管理员」，告警必须真发出（见 visibleFailureText）。
    deployConfigError: isDeployConfigMessage(message),
    message,
    code,
    status,
    zh,
    // 中文人话在前、上游原文在后（用户 2026-09-21：「它不会提示我欠费」——
    // 「Insufficient Balance · QUOTA 402」摆在卡面上等于没说）。
    // 🔴 内部记录 起本字段只进日志与管理员告警，**不再直接上员工卡面**。
    text: (zh ? zh + '｜' : '') + (raw || '原因未上报（上游没有给出错误内容）'),
  }
}

// Hit phrases for deploy-config errors: unregistered/corrupt prompt variables
// ('unknown/malformed prompt variable') and missing agent presets
// ('agent-preset/not-found' / 'unknown agent preset'). All four are exact quoted
// phrases -- keep the match narrow, no broad "config" guessing. Root cause is the
// bot's own config, not a transient upstream outage: a session rebuild cannot fix
// it, so surface plain language and alert the admin instead.


export function isDeployConfigMessage(message) {
  return /unknown\s*prompt\s*variable|malformed\s*prompt\s*variable|agent-preset\/not-found|unknown\s*agent\s*preset/i.test(String(message || ''))
}

// 已知上游错误的**人话**。只做最保守的映射（认不出就不编，原样透传）。


export function failureZh(failure) {
  const code = String(failure && failure.code || '').toUpperCase()
  const status = failure && failure.status !== undefined && failure.status !== null ? String(failure.status) : ''
  const message = String(failure && failure.message || '')
  if (code === 'QUOTA' || status === '402' || /insufficient\s*(balance|quota)|balance/i.test(message)) {
    return '账户欠费／余额不足'
  }
  if (status === '401' || code === 'AUTH' || /invalid\s*api\s*key|unauthor/i.test(message)) return 'API 密钥无效或未授权'
  if (status === '429' || code === 'RATE_LIMIT' || /rate\s*limit|too\s*many\s*requests/i.test(message)) return '被上游限流（请求过快）'
  if (status === '503' || /overloaded|service\s*unavailable/i.test(message)) return '上游暂时不可用'
  if (/context\s*window|too\s*long|maximum\s*context/i.test(message)) return '上下文超长'
  if (isDeployConfigMessage(message)) return '机器人配置有误（提示词/预设），已通知管理员'
  return ''
}

// turn/end 是本轮的**终审**：只要它存在就以它为准（中途某步失败后重试成功的回合，
// 不能再被 assistant/attempt 里的旧失败误判成失败）。没有 turn/end 时才回退看 attempt。


export function turnFailureReason(events, fromSeq) {
  for (let i = events.length - 1; i >= fromSeq; i--) {
    const event = events[i]
    if (!event || event.type !== 'turn/end') continue
    const reason = event.data && event.data.reason
    return reason && reason.kind === 'error' && reason.error ? failureSummary(reason.error) : null
  }
  for (let i = events.length - 1; i >= fromSeq; i--) {
    const event = events[i]
    if (!event || event.type !== 'assistant/attempt') continue
    const stream = event.data && event.data.stream
    if (!Array.isArray(stream)) continue
    for (let j = stream.length - 1; j >= 0; j--) {
      const chunk = stream[j] && stream[j].chunk
      const reason = chunk && chunk.type === 'finish' ? chunk.reason : null
      if (reason && reason.kind === 'error' && reason.failure) return failureSummary(reason.failure)
    }
  }
  return null
}

// ── 内部记录（2026-10-23）：系统级回合失败的「员工可见性档位闸」───────────────────
// 背景：2026-10-21 员工端亲见上游 429 报错**原文**进对话框（GLM 配额限流，含 JSON 报文、
//   request_id、内部错误码 1310、错误分类 RATE_LIMIT）。该文本源自 DSH 回合层的显式 error
//   标记（上方 turnFailureReason），桥此前只做人话＋原文透传，没有按调用者档位降级。
// 新口径（记录方案 A）：系统级提示按可见档位 **L3+** 处理——
//   · L3 及以上：只见简明原因（failureZh 人话），原始报文／错误码／错误分类一律不上卡面；
//   · L1/L2 或身份不可用 ⇒ fail-closed（同 2026-10-04「无表就拒」口径）：只见
//     《插件边界与降级标准》§三 L1 统一话术「目前服务不可用，请联系管理员」，
//     同时打一行 ALERT 走既有管理员告警通道（G9 g9_alert_watch.py 捞 journal 的 ALERT 行，
//     与 identity ALERT 同一先例——桥侧不新建通道）；
//   · 原始错误全文只进日志（`turn sealed`／`auto card sealed` 的 failure= 字段照旧保留）。
// 档位判定口径（裁决 配套改动 选项 B，2026-10-23 04:04 看板亲点，台账 内部记录）：
//   **只认「系统」这一个类别**的档位 ≥ L3 才算高权限可见简明原因——不按各类别取最高档。
//   （选项 A＝各类别取高 曾被实现过，未获采纳，此处按裁决改回单类别判定。）
//   is_cm 视作最高档；identityGuard 关 ⇒ actor 拿不到 ⇒ 一律降级（fail-closed 同 2026-10-04「无表就拒」口径）。
//   ⚠️ 裁决附带的落地前置：多数员工与部分管理者在人员册里「系统」类别为空 ⇒ 会降到统一话术，
//      需先给人员册补系统类别档位（G9 侧数据活，档位取值须逐键报 维护者 批，A38），本插件不自行赋档。


export const SYS_ERROR_UNIFIED_TEXT = '目前服务不可用，请联系管理员'


export const SYS_CATEGORY_KEY = '系统'


export function actorVisibleTier(actor) {
  if (!actor) return 0
  if (actor.is_cm) return 5
  const grants = actor.grants
  if (!grants || typeof grants !== 'object') return 0
  // 单类别取数：类别缺失/空值/非 L0-L5 形态一律按 0 处理（判不了即拒，不猜）
  const m = /^L([0-5])$/.exec(String(grants[SYS_CATEGORY_KEY] === null
    || grants[SYS_CATEGORY_KEY] === undefined ? '' : grants[SYS_CATEGORY_KEY]).trim())
  return m ? Number(m[1]) : 0
}

// 渲染入口：回合失败在**员工可见文本**上的降级形态（整句）。
// alertInfo（可选）＝{ why, chatId, botName }：降级时补一行管理员 ALERT（原文只进这行日志）。
// guardOn（第四参）＝该 bot 是否启用身份体系（identityGuard），由调用方传 `bot.cfg.identityGuard`。
//   🔴 未启用 ⇒ **无须认人，直接给人话原因**。依据（2026-10-28 口谕，内部记录 语境澄清）：
//      内部记录「只认系统档位 ≥ L3」的适用范围是**接了 G9 基座**的场景；
//      没接基座时认人没有意义，而把上游报错（限流/断 key/超时——与权限无关）藏成统一话术，
//      会让使用者永远查不到原因。开源分发默认形态即此类（identityGuard 默认关）。
//      脱敏面不变：原始报文/错误码仍只进日志。
// 管理员告警行（形态与既有通道同一行）：运维告警脚本捞 journal 的
// ALERT 行，桥侧不新建通道；原文只进这行日志，不进员工对话框。


export function systemErrorAlertLine(alertInfo, failure) {
  console.log('[fs] systemError ALERT[' + String(alertInfo.why || 'turn_failure') + ']'
    + ' chat=' + String(alertInfo.chatId || '') + ' bot=' + String(alertInfo.botName || '')
    + ' 原文（仅日志与管理员告警，不进员工对话框）: ' + String(failure.text || ''))
}


export function visibleFailureText(failure, actor, alertInfo, guardOn) {
  if (!failure || !failure.systemError) return ''
  const zh = String(failure.zh || '').trim()
  const showReason = !guardOn || actorVisibleTier(actor) >= 3
  if (showReason) {
    // 部署配置错误**任何档位都必须真告警**——卡面文案承诺了「已通知管理员」，
    // 高档位看到人话时 ALERT 也要发出（低档位走下面的降级分支，同一失败不重复打两行）。
    if (failure.deployConfigError && alertInfo) systemErrorAlertLine(alertInfo, failure)
    return '⚠️ 本轮没有产生回复：' + (zh || '上游报错（原因未归类，详情见日志）')
      + '｜原始报文只进日志'
  }
  if (alertInfo) systemErrorAlertLine(alertInfo, failure)
  return SYS_ERROR_UNIFIED_TEXT
}

// 自愈提示「（原因）」括号里的短语：同 visibleFailureText 的三态口径——
//   未启用身份体系（guardOn=false）⇒ 直接给人话原因；接了 G9 才按系统档位（内部记录 语境）。
// 不在此重复打 ALERT——同一条失败在 runTurn 封口时已按档位告过一次。


export function safeFailureReasonForViewer(failure, actor, guardOn) {
  if (!failure || !failure.systemError) return ''
  if (!guardOn || actorVisibleTier(actor) >= 3) {
    return String(failure.zh || '').trim() || '上游报错（原因未归类，详情见日志）'
  }
  return SYS_ERROR_UNIFIED_TEXT
}

// 插话提示的醒目样式（2026-10-02 维护者：「加个框，然后加粗，或者换个颜色」）。
// 颜色取自飞书官方枚举：14 色系（blue/carmine/green/indigo/lime/orange/purple/red/
// sunflower/turquoise/violet/wathet/yellow/grey）+ 深浅后缀，**-50 的语义就是「区块背景」**。
// 注意：column_set **不支持** border（会被 API 拒 ErrCode 200621）—— 底块靠 background_style。
// 换色只改这一行（候选：blue-50 冷静 / wathet-50 浅青 / yellow-50 亮黄）。


export const STEER_NOTICE_BG = 'orange-50'


export const STEER_NOTICE_TITLE = '📨 你的消息已插话送达'


export const MAX_NOTE_CHARS = 500

// 2026-10-01（改造② 中文目的行）：维护者 要求「每个工具调用前能看到一行中文目的」。
// 目的行由约定层产出（agent 每次调工具前写一行 `🎯 …`，**不带"目的："前缀** —— 2026-10-01 当场改的口径），
// 落成 assistant/message 的 text 块 → 走 extractProcessText → appendNote。它只有一行、信息密度最高，
// 但可能跟在长过程话语里被 500 字截断切掉 ⇒ 这里单独保护：截断后若目的行丢了就补回来。
// 只做"保留"，不做"拆块"——拆块会让封口时"最后一段话提升为正式回复"的替换出现两份。


export const PURPOSE_LINE_RE = /^\s*(?:[-*]\s*)?🎯/


export const MAX_PURPOSE_CHARS = 200


export function purposeLinesOf(text) {
  return String(text || '').split('\n').filter((line) => PURPOSE_LINE_RE.test(line)).map((l) => l.trim())
}

// 截断过程话语时**不能把表格切断**（2026-09-16 与 维护者 的"表格只显示竖线"排查一并处理）：
// markdown 表格必须是「表头行 + 分隔行 + 数据行」连续成块才会被飞书渲染成表格；
// 原实现直接 `slice(0, 500) + '…'`，一旦截断点落在表格中间，就可能只剩表头没有分隔行
// → 飞书判定不是表格 → 原样显示竖线（维护者 看到的现象之一）。
// 处理：先退到整行边界；若末尾还停留在表格行上，把这个不完整的表格整块丢掉。


export function clipNoteText(text, max) {
  const s = String(text || '')
  if (s.length <= max) return s
  let cut = s.slice(0, max)
  const nl = cut.lastIndexOf('\n')
  if (nl > 0) cut = cut.slice(0, nl)
  const lines = cut.split('\n')
  while (lines.length && /^\s*\|.*\|\s*$/.test(lines[lines.length - 1])) lines.pop()
  const clipped = lines.join('\n').replace(/\s+$/, '') + '…'
  const kept = purposeLinesOf(clipped)
  const missing = purposeLinesOf(s).filter((line) => kept.indexOf(line) < 0)
  if (missing.length === 0) return clipped
  return missing.map((line) => line.slice(0, MAX_PURPOSE_CHARS)).join('\n') + '\n' + clipped
}


export function appendNote(card, text, seq) {
  const trimmed = String(text || '').trim()
  if (!trimmed) return
  // 同一 seq 只写一次：补扫与 watcher 会扫到重叠区间，旧实现没有去重 → 卡上出现重复段落
  // （2026-09-15 用户反馈"内容大量重复"）。
  if (seq !== undefined && seq !== null) {
    if (!card.seenSeqs) card.seenSeqs = new Set()
    if (card.seenSeqs.has(seq)) return
    card.seenSeqs.add(seq)
  }
  const clipped = clipNoteText(trimmed, MAX_NOTE_CHARS)
  card.blocks.push({ type: 'note', text: clipped, seq })
}


export function formatToolLine(tool) {
  const symbol = tool.status === 'completed' ? '✅'
    : tool.status === 'failed' ? '❌'
    : tool.status === 'denied' ? '🔒'
    : '⏳'
  const arg = toolArgSummary(tool.args)
  const head = tool.name + (arg ? ' `' + arg + '`' : '')
  let line = '- ' + symbol + ' · ' + head
  if (tool.status === 'failed' && tool.error) {
    line += ' · ' + String(tool.error).slice(0, 100)
  }
  return line
}

// Dedupe then merge into the trailing tools block (or start a new one).


export function appendTool(card, toolId) {
  for (const b of card.blocks) {
    if (b.type === 'tools' && b.toolIds.includes(toolId)) return
  }
  const last = card.blocks[card.blocks.length - 1]
  if (last && last.type === 'tools') {
    last.toolIds.push(toolId)
    return
  }
  card.blocks.push({ type: 'tools', toolIds: [toolId] })
}

// Card payload: notes as markdown blocks, tool panels collapsed by default,
// a bottom status line until sealed. Overflow is folded into "更早过程" panel(s).
// ⚠️ 2026-10-03 更正：这里原写 "Feishu limit 50, keep headroom at 40" —— **错的**。
//    实测上限是 **200 元素**（见 CARD_FOLD_THRESHOLD 处证据），阈值已改为 180。

// 正文 → 元素列表：**长代码块折成默认收起的面板**，短代码块保持原样渲染。
// 阈值与 Hermes 侧一致（>8 行 或 >600 字符），行为可预期；未闭合围栏自动补全。


export const CODE_MAX_LINES = 8


export const CODE_MAX_CHARS = 600


export const CODE_FENCE_RE = /```(\w*)\n([\s\S]*?)```/g


export function renderMessageElements(text) {
  let src = String(text || '')
  if ((src.match(/```/g) || []).length % 2 === 1) {
    // 流式片段可能把围栏切开：奇数个 ``` → 补一个，避免飞书渲染错乱
    src = src.trim().endsWith('```') && !src.trim().startsWith('```')
      ? '```\n' + src
      : src + '\n```'
  }
  const out = []
  let pos = 0
  CODE_FENCE_RE.lastIndex = 0
  let m
  while ((m = CODE_FENCE_RE.exec(src)) !== null) {
    const before = src.slice(pos, m.index)
    if (before.trim()) out.push({ tag: 'markdown', content: before })
    const lang = m[1] || 'code'
    const code = m[2]
    const lines = code.split('\n').length
    if (lines > CODE_MAX_LINES || code.length > CODE_MAX_CHARS) {
      out.push({
        tag: 'collapsible_panel',
        expanded: false,
        background_color: 'grey-50',
        border: { color: 'grey', corner_radius: '8px' },
        header: { title: { tag: 'plain_text', content: lang + ' · ' + lines + ' 行 · 点击展开' } },
        elements: [{ tag: 'markdown', content: '```' + lang + '\n' + code + '```' }],
      })
    } else {
      out.push({ tag: 'markdown', content: m[0] })
    }
    pos = m.index + m[0].length
  }
  const tail = src.slice(pos)
  if (tail.trim()) out.push({ tag: 'markdown', content: tail })
  return out.length ? out : [{ tag: 'markdown', content: src }]
}

// ---- 折叠/容量：两个机制必须自洽（2026-09-16 从 Hermes 侧同步的两个修复）---------
// ① 每个「更早过程」面板的正文上限：内容超过它就**多切一块面板**，绝不截断丢弃。


export const FOLD_CHUNK_CHARS = 3000
// ② 单卡 markdown 表格数上限：飞书官方硬上限 5（《表格组件》），超出报
//    `ErrCode 11310 / card table number over limit`。Hermes 侧 2026-09-15 实测
//    单日 22 次 11310 **全部**来自这一条 —— 而 DSH 此前**完全没有表格防护**。


export const CARD_MAX_TABLES = 5
// 🧪 2026-10-03 实测（官方文档 + cardkit 建卡接口，未发任何消息）：
//   · 卡片 JSON 2.0 单卡上限 = **200 个元素**（200 → code=0；201 → code=300305 element exceeds the limit）
//   · 载荷**另有字节上限**（198.5 KB 通过；983 KB → code=200860 card over max size）
//   ⇒ 折叠阈值从"凭 50 猜的 40"改为 **180**（留 20 元素余量），并对载荷字节加同样含义的护栏。
//   这条修正直接消除"正常长回合也被折进**默认收起**面板 ⇒ 过程文字看不见"（维护者 报障的主症状）。


export const CARD_FOLD_THRESHOLD = 180
// 🔴 0.8.29（2026-11-04 DSH-SP 事故：卡片崩成三份）：上面那条 200 / 折叠线 180 量的是**顶层**元素数，
//   而飞书实际数的是**递归元素数** —— 折叠面板的 header/title/icon、面板内元素、column 都算。
//   事故帧实证（web.log 185481→185484）：顶层远未到 180（所以**从不触发折叠**），但 59 次工具调用
//   渲染成几十个「🛠️ 工具调用」折叠面板，每个面板自己就吃掉 ~4 个元素 ⇒ 递归元素数越过 200
//   ⇒ 整卡被拒 `code 230099 / ErrCode 11310 element exceeds the limit`，正文只能靠纯文本救援补发。
//   ⇒ 折叠与换卡判定一律改看**递归元素数**（偏保守：宁可早折叠，不可让整卡被拒）。
//   数字留余量：170 触发折叠、190 收窄保留尾巴（单卡 200 上限）。


export const CARD_ELEMENT_DEEP_THRESHOLD = 170


export const CARD_ELEMENT_DEEP_LIMIT = 190
// 递归数元素：顶层 + 面板内 elements + column_set 的 columns[].elements + 面板头 title/icon。
// 只用于"要不要折叠"的判定，不参与任何内容取舍 —— 算多了只会折叠更早，不会丢内容。


export function countElementsDeep(elements) {
  let n = 0
  const walk = (list) => {
    if (!Array.isArray(list)) return
    for (const el of list) {
      if (!el || typeof el !== 'object') continue
      n += 1
      const header = el.header
      if (header && typeof header === 'object') {
        if (header.title) n += 1
        if (header.icon) n += 1
      }
      if (Array.isArray(el.elements)) walk(el.elements)
      if (Array.isArray(el.columns)) {
        for (const col of el.columns) {
          if (!col || typeof col !== 'object') continue
          n += 1
          if (Array.isArray(col.elements)) walk(col.elements)
        }
      }
      if (Array.isArray(el.fields)) {
        for (const f of el.fields) { if (f && typeof f === 'object') n += 1 }
      }
    }
  }
  walk(elements)
  return n
}
// 超限**换卡续写**的触发线（内容原样留在旧卡、新卡接续 ⇒ 永不隐藏、也不撞上限）：


export const CARD_ROTATE_BLOCKS = 170
// 体积护栏的**块数粗筛下限**（审查项）：块数不到这里就**不做** JSON.stringify 体积检查（性能）。
// 必须 <= CARD_ROTATE_BLOCKS —— 否则体积检查会在"真超限"的卡上被跳过、护栏静默失效。
// 🔴 0.8.16（内部记录 选项 1，2026-10-17 11:28 确定）：60 → 2。
// 为什么：这道粗筛把「工具多、正文短」的回合整体放过了——工具文本只在渲染时从 card.tools 取，
// blocksBytes(blocks) 量不到它（实测一次整卡 223763 B 里面板占 223524 B），块数够不着 60 就连查都不查。
// 付价：块数 ≥2 的卡每次更新都会多做一次 JSON.stringify(blocks)（原本是为省这笔而设的下限），
// 换来的是字节线在低块数也能参与判定。量尺本身的修正另挂第 ⑧ 项（改按渲染后载荷计量）。


export const CARD_ROTATE_MIN_BLOCKS_FOR_BYTE_CHECK = 2
// 换卡/侧消息的**共享文案**（审查项：三处近乎逐字重复、且硬编码 "约 200 元素 / 200 KB"
// 与真实阈值 170 块 / 120 KB 矛盾 ⇒ 抽常量并把数字**从阈值派生**）。
// ⚠️ 0.8.19 收紧：**换卡文案一律不写数字**（见下方 `rotateNoticeSize()` 注释）——派生数字仍会把内部尺度讲成
// 平台上限。表格那条的"5 张"是平台硬限制（ErrCode 11310），不是我们的阈值，照旧保留。
// 0.7.9（2026-10-03 ③ 确定）：**指路语写在旧卡**（读者就在这张卡上）⇒ 文案用旧卡视角。
// ⚠️ 这**作废**了 0.7.8 按审查项/审查项 改成"新卡视角"的方向 —— 以 维护者 最新口径为准。


export const ROTATE_NOTICE_TABLES = '📊 本卡表格已满（飞书单卡最多 5 张），后续内容见下方新卡；**本卡正文原样保留**。'
// 侧消息（看门狗/失败提示）是**另发的一条消息**，它排在旧卡**下面**、新卡**上面**。
// 0.7.9（2026-10-03 ③ 确定）：**指路语写在旧卡**（读者正看着旧卡）⇒ 必须说"下面那条"。


export const SIDE_NOTICE_OLD = '⬇️ 下面那条是**另发的**提示；后续内容见下方新卡，**本卡正文原样保留**。'


export function rotateNoticeSize() {
  // 内部记录 缺陷 C（0.8.19 施工段①）＋L1 审查复核后定稿：这句**不写任何数字**。两层原因：
  //   ① 旧写法插的是**我们自己的内部常量**（`CARD_ROTATE_BLOCKS` 块数线、`CARD_SEND_MAX_BYTES` 软闸值），
  //      等于把软闸值当飞书平台上限讲给读者；阈值一按裁决卡调整，文案就跟着变成不对应任何真实限制的数字。
  //   ② 就算换成"实测墙 131072"也不对：换卡有**两把尺**触发——块数/元素数线（`CARD_ROTATE_BLOCKS`→粗筛，
  //      平台侧对应单卡元素数约束）与载荷墙（`CARD_SEND_MAX_BYTES`→发送闸），而 131072 只在**卡片更新
  //      （PATCH）**侧实测过（通过帧 128340／被拒帧 131048–131075，见 CHANGELOG 0.8.18 更正条与 内部记录 史段），
  //      **建卡/发消息（POST）**侧的单条上限本次没有取证。低载荷、高块数的换卡印"载荷约 128 KB"仍是错话。
  //   ⇒ 只说"已达飞书单卡上限"这条**两把尺都成立**的事实，具体尺度留在日志（payload size guard 行）。
  return '📄 本卡内容已达飞书单卡上限，后续内容见下方新卡；**本卡正文原样保留**。'
}


export const CARD_ROTATE_BYTES = 120000        // 粗筛尺（量 blocks）；注：原注「低于实测通过线 198.5 KB」已被 staging 真链证伪（拒收线≈131072），见 CHANGELOG 0.8.18 更正条
// 内部记录 / 配套改动（维护者 选项 2）：软闸按约 109 KB（约 561 行）提前换卡；force 帧另设硬顶，
//   不超过约 130 KB，低于 PATCH 实测拒收墙 131072 B 留 1072 B 余量。超硬顶时改走纯文本救援。
//   配套改动 的分片上限属于另一裁决，不能由此推定。


export const CARD_SEND_MAX_BYTES = 109000


export const CARD_SEND_FORCE_MAX_BYTES = 130000
// 配套改动：正文救援每片约 28 KB，预留片头和 JSON 包装空间；5 片上限由 配套改动 的
// force 硬顶 130000 B 推导，更长内容落文件，避免救援本身变成无界多消息发送。


export const CARD_RESCUE_PART_BYTES = 28000


export const CARD_RESCUE_MAX_PARTS = Math.ceil(CARD_SEND_FORCE_MAX_BYTES / CARD_RESCUE_PART_BYTES)
// ⚠️ 体积必须按**真字节**量（审查项）：中文 1 字 ≈ 3 UTF-8 字节，用 String.length
// 会低估到 ~1/3 —— 150000 "字符" 对 CJK 其实是 ~450 KB，早已越过实测 198.5 KB 的通过线。


export function blocksBytes(blocks) {
  try { return Buffer.byteLength(JSON.stringify(blocks || []), 'utf8') } catch (error) {
    // 审查项：静默返回 0 会让"体积护栏"**悄悄失效**（卡越长越炸）⇒ 必须留痕
    console.log('[fs] blocksBytes failed (byte guard disabled this tick): ' + String(error && error.message || error))
    return 0
  }
}

// 内部记录 缺陷 A（0.8.19 施工段④）：换卡粗筛必须量**会被渲染出去的那部分 blocks**。
// `buildCardPayload` 在 stable（群聊／员工模式）下跳过三类块：note 全文、工具块整块、
// 指路行（`CARD_LABEL_SKIP`）与「✅ 本卡已收口」行（notice 醒目块照旧渲染）；旧粗筛却把整个 `card.blocks`
// 拿去算字节与块数 ⇒ 一条 8 段过程话语（约 146 KB 的 note 文本）在**载荷远未到线**的群卡上
// 就触发 `onTableBudget('size')` 提前换卡，用户看到两张卡而第二张几乎空。
// full（维护者 私聊）不过滤 ⇒ 该函数原样返回，行为逐字不变。


export function rulerBlocks(card) {
  const blocks = (card && card.blocks) || []
  if (!card || card.mode !== 'stable') return blocks
  return blocks.filter((block) => {
    if (!block || block.type === 'note' || block.type === 'tools') return false
    if (block.type === 'message') {
      const text = String(block.text || '').trim()
      if (CARD_LABEL_SKIP.has(text) || text.indexOf('✅ 本卡已收口') === 0) return false
    }
    return true
  })
}

// 把长文本按段落边界切成 ≤ size 的块；单段本身超长则硬切。**不丢任何字符。**


export function chunkText(text, size) {
  const out = []
  let buf = ''
  for (const para of String(text || '').split('\n\n')) {
    const piece = buf ? buf + '\n\n' + para : para
    if (piece.length <= size) { buf = piece; continue }
    if (buf) { out.push(buf); buf = '' }
    let rest = para
    while (rest.length > size) { out.push(rest.slice(0, size)); rest = rest.slice(size) }
    buf = rest
  }
  if (buf) out.push(buf)
  return out.filter((c) => c.trim())
}

// 一段 markdown 里有几张表（连续 |...| 行算一张）
// **必须跳过 ``` 代码块**：代码块里的 `| a | b |` 是普通文本，飞书不算表格组件
// （否则"把超限表格降级成代码块"会被自己重新数进去，降级永远不生效 —— 实测踩过）。


export function splitTableRow(line) {
  let s = String(line || '').trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|')) s = s.slice(0, -1)
  return s.split('|').map((c) => c.trim())
}
// 把 markdown 表格行转成**可读清单**（降级用）：
// 2026-09-16 反馈"超出限额后表格只剩一堆 | 符号" —— 旧的降级方式是包成 ``` 代码块，
// 代码块里就是原始竖线，纯属把问题换个地方展示。
// 现在改成 `- **列名**：值 ｜ **列名**：值`，人一眼能读，且一个字符都不丢。


export function demoteTableToLines(rows) {
  const cells = rows.map(splitTableRow).filter((c) => c.length > 0)
  if (cells.length === 0) return rows
  const header = cells[0]
  // 第 2 行若是分隔行（全是 --- / :--:）则跳过
  const isSep = (c) => c.every((x) => /^:?-{1,}:?$/.test(x.replace(/\s/g, '')))
  const body = cells.slice(1).filter((c, i) => !(i === 0 && isSep(c)))
  if (body.length === 0) return rows
  const out = ['*（表格超出飞书单卡上限，已转为清单，内容不变）*']
  for (const c of body) {
    const parts = header.map((h, i) => {
      const v = (c[i] === undefined || c[i] === '') ? '—' : c[i]
      return (h ? '**' + h + '**：' : '') + v
    })
    out.push('- ' + parts.join('　｜　'))
  }
  return out
}

// 把文本里"超出配额"的表格降级（保持行序与内容，一个字符都不丢）。
// 为什么必须这么做：**折叠降低不了表格数**（折叠只是把同样的文本挪进面板），
// 所以超限时只能改渲染方式，不能删内容。


export function humanTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1000000) return (n / 1000000).toFixed(2).replace(/\.?0+$/, '') + 'M'
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K'
  return String(Math.round(n))
}


export function goalStateText(view) {
  const rounds = '第 ' + (Number(view.roundsStarted) || 0) + '/' + (Number(view.maxGoalRounds) || 0) + ' 轮'
  const phase = String(view.phase || '')
  if (phase === 'complete') return '✅ 已完成 · 共 ' + (Number(view.roundsStarted) || 0) + ' 轮'
  if (phase === 'paused') return '⏸️ 已暂停（发 /goal resume 恢复）· ' + rounds
  // 2026-10-01：**状态栏只写「已阻塞」** —— 长原因会把 `🧠 上下文/占比`、`💾 缓存命中`
  // 两栏挤断；原因一律放到**展开面板**的「阻塞原因」一行（见 goalFooterElements 的 detail）。
  if (phase === 'blocked') return '🚫 已阻塞 · ' + rounds
  if (phase === 'active' && String(view.activation || '') !== 'armed') {
    return '⚠️ 已创建但续行已停（发 /goal resume 恢复）· ' + rounds
  }
  return '已激活（续行已开）· ' + rounds
}


export function walkContentHolders(node, fn, seen) {
  if (!node || typeof node !== 'object') return seen
  const memo = seen || new Set()
  if (memo.has(node)) return memo
  memo.add(node)
  if (typeof node.content === 'string') fn(node)
  for (const key of Object.keys(node)) {
    const v = node[key]
    if (Array.isArray(v)) {
      for (const item of v) walkContentHolders(item, fn, memo)
    } else if (v && typeof v === 'object') {
      walkContentHolders(v, fn, memo)
    }
  }
  return memo
}


export function failureNotices() {
  return globalThis.__fsFailureNotices || (globalThis.__fsFailureNotices = new Map())
}


export function classifyCardFailure(text) {
  const s = String(text || '')
  // 0.7.9（维护者 P5，真机实证 web.log 79604）：**11310 必须先判** ——
  //   飞书的 11310 报文外面裹着 `code:230099`（"表格数超上限"是 230099 的一个 ext 分支），
  //   按旧顺序会先命中 ① 的 `230099` ⇒ 归成 `rejected` ⇒ "表格/元素超限"专路
  //   （不再发用户可见的失败提示）**永远不会触发**。冒烟 59 号用例当场钉住过这个误分类。
  if (/11310|table number over limit|tables?\s+over\s+limit/i.test(s)) return 'toolarge'
  // ① 内容类（写了卡片不支持的写法 / 无效 image key）⇒ 才走"摘掉片段抢救正文"那条路
  if (/230099|invalid image|200570|200861/i.test(s)) return 'rejected'
  // ② **体积类**：内容本身没毛病，但"整卡太长/元素太多" ⇒ 纯文本只有 1 个元素、通常发得出去，
  //    所以照样要**抢救正文**（审查项：并进限流类会让用户一直看不到东西）。
  // 11310 = card table number over limit（见本文件 ~934 行的真机记录）⇒ 属**数量/体积**类，不是写法错。
  // ⚠️ 不能只写 `exceed`：`timeout exceeded` / `retries exceeded` 都会被误判成体积类
  // 并触发"正文抢救"（审查项）⇒ 必须紧跟 limit 才算体积。
  // 0.8.16（修法 6，A3 缺陷）：真机字节超限那次的原文是 `code=200860 card over max size`
  //   （见本文件 CARD_FOLD_THRESHOLD 上方那条实测记录「198.5 KB 通过；983 KB → 200860」），
  //   上面几道**字面都不命中** ⇒ 旧字节落到末尾默认 `transport` ⇒ 救援纯文本与用户可见说明
  //   两条腿都不触发。这里只补**体积专属**的字面量（错误码 200860 / "over max size"），
  //   `exceed…limit` 那条「必须紧跟 limit」的约束一字不动 ⇒ timeout 类报文仍不会被误纳。
  //   （审查 P3 收紧）错误码不写裸数字：报文若回显卡面正文，用户文本里恰好出现这 6 位
  //   数字就会被误判成体积类、白跑一次摘片段抢救 ⇒ 要求前面带 `code` 字样（`code=200860`／
  //   `"code":200860` 两种真形都命中）。`over max size` 本身无歧义，保持字面直判。
  if (/too large|exceed\w*.{0,20}limit|element.*limit|content.*limit|11310|over max size|code[^0-9]{0,3}200860/i.test(s)) return 'toolarge'
  // ③ **限流类**：重发也会被限 ⇒ 走退避/熔断，别谎报"摘掉片段就好了"（审查项）
  if (/frequency|rate limit|rate_limit|99991400/i.test(s)) return 'limited'
  return 'transport'
}
// 0.8.25（2026-10-23 确定 1+2）：救援抽取改为**递归**——旧实现只看顶层 markdown/div.text
// 两种 tag，折叠面板（🛠️ 工具调用 / 📎 更早过程）里的文字抽不出来；换卡本就因「卡大」触发，
// 封口帧超硬顶走纯文本救援时，救援正文缺掉整块工具内容（同文件 内部记录 存档抽取器 cardArchiveTextOf
// 已证明必须递归抓全）。与存档版的差异：这里**保留原文换行**（救援正文是给用户读的，
// 存档版把空白折叠成单空格会把代码块/段落糊成一坨），且**不去重**（卡面重复行在正文里也该重复）。


export function payloadPlainText(payload) {
  try {
    const parts = []
    const walk = (node, depth) => {
      if (!node || depth > 8) return
      if (Array.isArray(node)) { for (const it of node) walk(it, depth + 1); return }
      if (typeof node !== 'object') return
      // 图片/按钮不是文字；按钮整棵跳过（label 里多为「确认/取消」噪声）
      if (node.tag === 'img' || node.tag === 'media' || node.tag === 'button' || node.tag === 'action') return
      if (node.tag === 'markdown' && typeof node.content === 'string') { parts.push(node.content); return }
      if (node.tag === 'div' && node.text && typeof node.text.content === 'string') { parts.push(node.text.content); return }
      // 面板标题（collapsible_panel.header.title / 其余 plain_text）也带上——
      // 救援正文里能看出「这一段是工具调用」的边界。
      if (node.tag === 'plain_text' && typeof node.content === 'string') { parts.push(node.content); return }
      for (const k of ['elements', 'fields', 'columns', 'items', 'text', 'title', 'header', 'body']) {
        if (node[k] && typeof node[k] === 'object') walk(node[k], depth + 1)
      }
    }
    walk((payload && payload.body) || payload, 0)
    return parts.join('\n\n')
  } catch { return '' }
}

// 内部记录 存档抽取器：**递归**抓卡片 JSON 里全部可读文字（header 标题、嵌套 column_set/
// collapsible_panel、表格单元格都算）——payloadPlainText 只看顶层两种 tag，存档要的是
// 「另一个 agent 反查时能还原卡上说了什么」，必须抓全。纯显示层，不影响发卡本身。


export function cardArchiveTextOf(payload) {
  const out = []
  const push = (s) => {
    const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
    if (t && !out.includes(t)) out.push(t)
  }
  const walk = (node, depth) => {
    if (!node || depth > 8 || out.join('\n').length >= CARD_ARCHIVE_TEXT_MAX) return
    if (typeof node === 'string') {
      const s = node.trim()
      if ((s.startsWith('{') || s.startsWith('[')) && s.length < 20000) {
        try { walk(JSON.parse(s), depth + 1); return } catch { /* 不是 JSON ⇒ 当普通文字 */ }
      }
      push(s)
      return
    }
    if (Array.isArray(node)) { for (const it of node) walk(it, depth + 1); return }
    if (typeof node !== 'object') return
    if (node.tag === 'img' || node.tag === 'media') return
    if (node.tag === 'button' || node.tag === 'action') return
    for (const k of ['content', 'text', 'title', 'name', 'user_name', 'label']) {
      if (typeof node[k] === 'string') push(node[k])
      else if (node[k] && typeof node[k] === 'object') walk(node[k], depth + 1)
    }
    for (const k of ['elements', 'fields', 'columns', 'items', 'children', 'body', 'header']) {
      if (node[k] && typeof node[k] === 'object') walk(node[k], depth + 1)
    }
  }
  walk(payload, 0)
  return out.join('\n').slice(0, CARD_ARCHIVE_TEXT_MAX)
}
// 四类失败的文案**集中在这一张表**（审查项/内部记录：嵌套三元会随类别增多越写越乱，
// 而且"给用户看的"与"给 Agent 看的"两处必须同步 ⇒ 一张表解决，两处都从这里取）。


export function failureWordings(klass) {
  if (klass === 'rejected') {
    return {
      tip: '已把**发不出去的片段**（如本地图片路径）摘掉后重发，**正文没有丢**。'
        + '要让图片真的显示，需要先上传到飞书换 `image_key`。',
      note: '常见原因：写了**本地图片路径**（飞书只认已上传的 image_key），或用了卡片不支持的写法。'
        + '请改用可发送的形式；**正文已用纯文本兜底发给用户了**，别重复整段。',
    }
  }
  if (klass === 'toolarge') {
    return {
      tip: '卡片太长/元素太多被拒：**已把正文用纯文本重发**（纯文本只有 1 个元素，通常发得出去）。',
      note: '内容是**太长/元素太多**被拒（不是写法错）；正文已用纯文本兜底发给用户，下次拆短一点。',
    }
  }
  if (klass === 'limited') {
    return {
      tip: '被飞书**限流**了（不是内容问题）：已按退避重试若干次，**不会无限重试**，这张卡之后不再更新。',
      note: '偏**限流**（不是内容问题），稍后重发即可，别去改正文。',
    }
  }
  return {
    tip: '网络/传输类失败：已按退避重试若干次，**不会无限重试**，这张卡之后不再更新。',
    note: '偏网络/传输，稍后重发即可。',
  }
}


export function sanitizeMarkdownForFeishu(text) {
  let out = String(text == null ? '' : text)
  // ① 跨标签嵌套（真机踩过：`<font color='white'>**批准</font>**` ⇒ 标签原文漏给用户）
  //    ⇒ 规范成已知好形态：**加粗在外、颜色在内**
  out = out.replace(/<font([^>]*)>\s*(\*\*|__)([\s\S]*?)\2\s*<\/font>/gi, '$2<font$1>$3</font>$2')
  // ② 卡片 markdown **不支持**的 HTML 标签（与 stripUnsendable 共用同一张黑名单）
  out = out.replace(UNSUPPORTED_HTML_TAG_RE, '')
  return out
}


export function sessionEvents(session) {
  if (!session) return []
  try {
    if (typeof session.snapshotEvents === 'function') {
      const snapshot = session.snapshotEvents()
      if (Array.isArray(snapshot)) return snapshot
    }
  } catch (e) {
    console.log('[fs] snapshotEvents() failed, falling back to events: ' + String(e && e.message || e))
  }
  return Array.isArray(session.events) ? session.events : []
}

// Scan the agent session event log from **this card's own cursor** and mirror
// new events into the card. Returns true if anything changed.
//
// 2026-09-15 修复：游标挂在**卡对象**上（`card.cursor`），不再由调用方传 `{from}`。
// 旧实现里 watcher 用局部 `fromRef`、seal 前补扫用 `{from: seqBefore}`（本轮起点），
// 两者互不知情 —— 一旦发生 `split()`（答题后开新卡），补扫会把 split **之前**的内容
// 重放一遍、split 之后的写两遍（appendNote 无去重），用户就看到"同一段东西分两张卡、
// 内容大量重复"。一卡一游标 + appendNote 的 seq 去重彻底消除这个重叠窗口。


export function modelSourceText(source) {
  if (source === 'pending') return '本会话已选'
  if (source === 'lastUsed') return '本会话上一条在用'
  if (source === 'default') return '全局默认'
  return ''
}

// 🔴 2026-10-05：「自动视图（卡上写作 `X + 自动识图`）先把它删掉」。
// 取证（本机 dsh web 日志 output/dsh-install/web.log）：一张 /model 卡列出 8 段
//   `deepseek-official=2, mimo-vision=1, zai-coding-cn-vision=3, deepseek-vision=2,
//    mimo=1, zai-coding-cn=3, zai=1, zai-vision=1`
//   —— 后四段不是宿主的 provider，是 profile 插件 **dsh-vision-router** 给每条真路由
//   再挂的影子路由：`twinRoute = <provider>-vision`（其 index.js:1249），显示名固定拼成
//   `<源名> + 自动识图`（同文件 1087/1275），包装路由默认 id `deepseek-vision`（:166）。
//   ⇒ 同一批模型在卡上出现两遍，这才是「模型名称重复了两次」的真根因；上一轮按 provider
//   分组只把重复**摆整齐**了，没把重复**去掉**。
// 判据照抄该插件自己的约定（后缀 / 字样），不猜别的形状；服务器那台没装这个插件 ⇒ 过滤为空操作。
