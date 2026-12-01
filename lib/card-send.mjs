// lib/card-send.mjs -- outbound card pipeline: table demotion, status/goal
// footers, message index, card HTTP (send/update/text/rescue), local file
// attachments, failure exit, sanitize, syncCard/scanCard.
// Modular split: extracted from index.js; the shared closure state
// of the old apply() arrives via `deps`. Rate-limit/backoff/breaker constants
// moved with their only consumer (syncCard). Selftest:
// node selftest-card-send-20261130.mjs

import {
  CARD_ELEMENT_DEEP_LIMIT, CARD_ELEMENT_DEEP_THRESHOLD, CARD_FOLD_THRESHOLD, CARD_LABEL_SKIP, CARD_MAX_TABLES, CARD_RESCUE_MAX_PARTS, CARD_RESCUE_PART_BYTES, CARD_SEND_FORCE_MAX_BYTES, CARD_SEND_MAX_BYTES, FOLD_CHUNK_CHARS, SIDE_NOTICE_OLD, STEER_NOTICE_BG, STEER_NOTICE_TITLE, UNSUPPORTED_HTML_TAG_RE, appendNote, appendTool, cardArchiveTextOf, cardLabel, chunkText, classifyCardFailure, countElementsDeep, demoteTableToLines, extractProcessText, failureNotices, failureWordings, formatToolLine, goalStateText, humanTokens, modelSourceText, payloadPlainText, renderMessageElements, rulerBlocks, sanitizeMarkdownForFeishu, sessionEvents, splitRescueText, toolResultText, walkContentHolders,
} from './card-render.mjs'

import {
  HTTP_UPLOAD_TIMEOUT_MS, deleteMessage, fetchWithDeadline, httpJson, parseJson, tenantAccessToken,
} from './feishu-api.mjs'

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
// G3 worker-session tool-failure side-report (see sendLocalFiles attachment gate).
import { isG3OkrWorkspace, reportG3Failure, reportG3Recovery } from '../g3-inbox-report.mjs'

// Serialized, rate-limited, backoff'd, breakered card sync (moved with syncCard).
export const CARD_MIN_INTERVAL = 400        // ms between card syncs (rate limit)
export const CARD_RETRY_BASE = 1000         // backoff base (exponential)
export const CARD_MAX_FAILURES = 5          // consecutive failures before breaker
export const CARD_TIMEOUT = 15000           // single card request timeout

// 内部记录 发送闸的量尺：量「真实请求体里那段」＝double stringify（send/update 传的是
// content: JSON.stringify(payload)，转义后比 payload 自身还大）。导出＝供冒烟直测那条
// 从入站打不到的 fail-closed 支路（scripts/smoke.mjs 的 N4）。
export function measurePayloadBytes (payload) {
  try {
    return { ok: true, bytes: Buffer.byteLength(JSON.stringify(JSON.stringify(payload)), 'utf8') }
  } catch (error) {
    return { ok: false, bytes: 0, error: String(error && error.message || error) }
  }
}

export function createCardSend(deps) {
  const {
    ctx, activeTurns, configDir, workspaceRoot, expandAtTokens, sendPostText, relayCardPush,
    rotateLiveCardForChat, handleInbound, isGenerationDisposed,
  } = deps

  function countMarkdownTables(text) {
    let count = 0
    let prev = false
    let inFence = false
    for (const line of String(text || '').split('\n')) {
      if (/^\s*```/.test(line)) { inFence = !inFence; prev = false; continue }
      const row = !inFence && /^\s*\|.*\|\s*$/.test(line)
      if (row && !prev) count += 1
      prev = row
    }
    return count
  }

  // 把一行 markdown 表格行拆成单元格数组：'| a | b |' → ['a','b']
  function demoteTablesInText(text, shouldDemote) {
    const out = []
    let table = []
    let inFence = false
    const flush = () => {
      if (!table.length) return
      if (shouldDemote()) out.push(...demoteTableToLines(table))
      else out.push(...table)
      table = []
    }
    for (const line of String(text || '').split('\n')) {
      if (/^\s*```/.test(line)) inFence = !inFence
      if (!inFence && /^\s*\|.*\|\s*$/.test(line)) { table.push(line); continue }
      flush()
      out.push(line)
    }
    flush()
    return out.join('\n')
  }

  // 卡片级表格配额：按遍历顺序，第 6 张起的表格降级成可读清单（不再用代码块）。
  // 0.7.9（2026-10-03 P4，BA 回合 11310 实证 web.log 79604）先改成"递归"；
  // 0.7.10（独立审查项 修正）：**不再手维护键白名单** —— 改为复用本文件既有的通用遍历器
  //   `walkContentHolders`（它对**所有**键递归、且有环保护，见其定义处的真机事故注释）。
  //   旧白名单只覆盖"今天用到的键"：任何没列上的容器（1.0 风格 `div.text`、未来新增的包裹层）
  //   都会让 countPayloadTables **静默返回 0** ⇒ 护栏看着"通过"、而飞书那边照样 11310。
  function countPayloadTables(elements) {
    let n = 0
    walkContentHolders(elements, (h) => {
      if (h && h.tag === 'markdown' && typeof h.content === 'string') n += countMarkdownTables(h.content)
    })
    return n
  }
  function demoteOverflowTables(elements, max) {
    let used = 0
    walkContentHolders(elements, (h) => {
      if (!h || h.tag !== 'markdown' || typeof h.content !== 'string') return
      if (countMarkdownTables(h.content) === 0) return
      h.content = demoteTablesInText(h.content, () => (++used > max))
    })
    return elements
  }

  // 本卡**当前累计**的 markdown 表格数 —— 「表格额度换卡」的判定依据（2026-09-16 方案）。
  // 为什么按 message 块数、而不是数渲染后的 elements：换卡判定发生在扫描新事件**之前**，
  // 此时还没生成 elements；而 buildCardPayload 里各 message 块是各自独立渲染的，
  // 表格总数 = 各块表格数之和（代码块内的 `|` 不算，已有 countMarkdownTables 处理）。
  function cardTableCount(card) {
    let n = 0
    // 计数面＝`rulerBlocks(card)`（与换卡粗筛同一把尺）：full 下含 message 与 note，
    // stable 下 note 已被滤掉——渲染层本来就不发它（`buildCardPayload` 的 stable 分支），
    // 旧口径照着 note 数表格 ⇒ 群里**一张表都没显示**也能按「表格已满」换卡（内部记录 缺陷 F）。
    for (const block of rulerBlocks(card)) {
      // full 模式必须同时数 message 与 note：agent 的过程话语走 appendNote 存成 `type: 'note'`，
      // 最终回复才会被提升成 `type: 'message'`。只数 message 会让判定永远不触发
      // （2026-09-16 实测：用例 12 换卡不生效，create 次数停在 1）。
      if (block.type !== 'message' && block.type !== 'note') continue
      if (!block.text) continue
      n += countMarkdownTables(block.text)
    }
    return n
  }

  // ---- 状态行（2026-09-16 与 Hermes 对齐：状态必须真实）---------------------------
  // 原实现两个毛病：
  //   ① `completed` 是**死状态** —— 全文件从未赋值 → 「已完成」分支永不执行；
  //   ② `sealed` 时**直接把状态行删掉** → 回合结束后用户看不出"这轮结束了没有"。
  // 另加一条诚实提示：长时间无新事件 → 写明"已 N 分钟无新动作"，不用假状态糊弄。
  function goalSnapshot(agent) {
    try {
      const goals = ctx.get('goals')
      if (!goals || typeof goals.state !== 'function' || typeof goals.view !== 'function') return null
      const state = goals.state(agent.session)
      const runtime = typeof goals.runtimeState === 'function'
        ? goals.runtimeState(agent.session) : { activation: 'disarmed' }
      const view = goals.view(state, runtime)
      if (!view || !view.objective) return null
      return view
    } catch (error) {
      return null
    }
  }

  // 状态文案：2026-10-01 定稿。`activation !== 'armed'` 是最关键的一格 ——
  // 每次 dsh 重启，活跃 goal 的续行都会被驱动插件解除武装（disarm），
  // 卡面上必须能直接看出"目标还在、但续行停了"。
  function modeLabelFor(card) {
    if (card && card.planActive) return '📋 计划模式'
    try {
      const agent = card && card.agent
      if (agent && goalSnapshot(agent)) return '🎯 目标模式'
    } catch { /* 读不到就按普通模式，不编 */ }
    return '🧭 普通模式'
  }
  function statusTextFor(card) {
    const mode = modeLabelFor(card)
    if (card.status === 'sealed') return '_' + mode + ' · ✅ 已完成_'
    if (card.status === 'completed') return '_' + mode + ' · 已完成_'
    if (card.status === 'error') return '_' + mode + ' · 失败_'
    if (card.idleMinutes > 0) {
      if (card.idleKind === 'tools') {
        return '_' + mode + ' · 🔧 工具' + (card.idleToolName ? ' `' + card.idleToolName + '`' : '')
          + ' 还在跑：已 ' + card.idleMinutes + ' 分钟没有新动作（**正常**，别急）_'
      }
      return '_' + mode + ' · ⏳ 上游已 ' + card.idleMinutes
        + ' 分钟**没有回包**（模型侧卡住／网络慢，**不是卡片坏了**）_'
    }
    return '_' + mode + ' · 运行中…_'
  }

  // ---- 底部「目标条」＋ 上下文/缓存（改造③，2026-10-01 定稿）-----------------
  // 数据全部来自本会话已有的事件与服务；**任何一项读不到就整块不显示**，
  // 绝不让卡片因为读状态失败而炸掉（services 缺失/投影未注册都会抛）。
  function contextSnapshot(agent) {
    try {
      const events = sessionEvents(agent.session)
      let usage = null
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]
        if (e && e.type === 'assistant/message' && e.data && e.data.usage) { usage = e.data.usage; break }
      }
      if (!usage) return null
      let windowSize = 0
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]
        if (e && e.type === 'request/context' && e.data && e.data.contextWindow) {
          windowSize = Number(e.data.contextWindow) || 0
          break
        }
      }
      // 口径（2026-10-01 实测核对）：totalTokens = inputTokens + cacheReadTokens + outputTokens
      // ⇒ inputTokens 是**未命中缓存**的输入、cacheReadTokens 是命中缓存的部分；
      //   「上下文占用」= 二者之和，「缓存命中率」= cacheRead / 上下文占用。
      const miss = Number(usage.inputTokens) || 0
      const hitTokens = Number(usage.cacheReadTokens) || 0
      const ctxTokens = miss + hitTokens
      return { ctx: ctxTokens, windowSize, hit: ctxTokens > 0 ? (100 * hitTokens / ctxTokens) : 0 }
    } catch (error) {
      return null
    }
  }
  function goalFooterElements(card) {
    const agent = card && card.agent
    if (!agent) return []
    // A 方案（2026-10-01）：过程卡**不摆状态栏**，只留一条灰线 ＋ 一行裸状态。
    if (card && card.footerMode === 'bare') {
      return [{ tag: 'hr' }, { tag: 'markdown', content: statusTextFor(card) }]
    }
    const snap = contextSnapshot(agent)
    const view = goalSnapshot(agent)
    // 内部记录（2026-10-11）：状态栏追加「🤖 现在在用的模型」。
    // 2026-11-16 维护者 追加（原话）：「在用模型的话，它只显示了模型名称，没有显示提供商。帮我把
    // 提供商的名字也加进去那个模型名称前面」⇒ 状态栏改成 `提供商/模型名` 形态
    // （例：opencode-go/deepseek-v4.1-flash）。原来「只写模型名」是怕把这一行挤断，
    // 但提供商通常才十来个字符，挤断风险远小于"看不出跑的是哪家路由"。
    // 取值来源（全局默认／会话指定…）仍只放展开面板（内部记录：给 内部记录 当探针的小字）。
    // 超长时整体截到 60 字并加省略号；读不到就不追加（:1619 既有纪律），绝不因取数失败炸状态栏。
    let modelOfFooter = null
    try { modelOfFooter = currentModelOf(agent) } catch { }
    const modelName = modelOfFooter && modelOfFooter.model ? String(modelOfFooter.model) : ''
    const providerName = modelOfFooter && modelOfFooter.provider ? String(modelOfFooter.provider) : ''
    const modelLabel = modelName ? (providerName ? providerName + '/' : '') + modelName : ''
    const modelShort = modelLabel
      ? '🤖 ' + (modelLabel.length > 60 ? modelLabel.slice(0, 59) + '…' : modelLabel)
      : ''
    let metric = snap
      ? '🧠 ' + humanTokens(snap.ctx) + (snap.windowSize ? '/' + humanTokens(snap.windowSize) : '')
        + (snap.windowSize ? '（' + (100 * snap.ctx / snap.windowSize).toFixed(1) + '%）' : '')
        + '  ｜  💾 缓存命中 ' + snap.hit.toFixed(1) + '%'
      : ''
    if (modelShort) metric = metric ? metric + '  ｜  ' + modelShort : modelShort
    // 2026-10-01 维护者：「目标条上面加一条灰色分隔线，不然它跟正文会混到一起」。
    // 飞书 `hr` 组件就是那条灰色横线（JSON 2.0 结构组件；真机已发卡验证 schema 合法）。
    const rule = { tag: 'hr' }
    // 2026-10-01：把「进行中／已完成」并进这条状态栏（不再单独占一行）。
    const status = statusTextFor(card).replace(/_/g, '')
    if (!view) {
      // 2026-10-01 维护者：「未激活的时候能不能也加一个灰色底，这样好看一点」。
      // 用 `column_set` + `background_style:'grey-50'` 包一行 markdown（真机验证过：
      // column_set **不支持** `border` 属性，带 border 会被 API 拒：ErrCode 200621）。
      return [rule, {
        tag: 'column_set',
        flex_mode: 'none',
        background_style: 'grey-50',
        columns: [{
          tag: 'column',
          width: 'weighted',
          weight: 1,
          vertical_align: 'center',
          padding: '6px 8px 6px 8px',
          elements: [{
            tag: 'markdown',
            // 2026-10-01 选定 **V3**（三张预览卡里挑的）：灰底 + 斜体一行 —— 与正文区分、又不抢眼
            content: '_' + status + (metric ? '  ｜  ' + metric : '') + '_',
          }],
        }],
      }]
    }
    // 0.7.9（2026-10-03 ①）：**一行只允许一个模式位**。statusTextFor 已经写了模式，
    // 所以这里只补"目标状态短语"；且**计划模式优先**时不再显示目标短语（否则又出现两个模式）。
    const planActive = Boolean(card && card.planActive)
    const goalPart = planActive ? '' : goalStateText(view)
    const header = (status + (goalPart ? '  ｜  ' + goalPart : '') + (metric ? '  ｜  ' + metric : '')).replace(/\*\*/g, '')
    const created = Number(view.createdAt)
    const detail = [
      '**状态**：`' + String(view.phase || '?') + '` ｜ **续行**：`' + String(view.activation || '?')
        + '` ｜ **轮数**：' + (Number(view.roundsStarted) || 0) + '/' + (Number(view.maxGoalRounds) || 0)
        + (view.blockedReason
          // 与 goalStateText 同一口径：对象取 message（其次 reason/code），字符串原样用 ——
          // 修 2026-10-01 真机的 `[object Object]`（折叠面板这一行此前漏修，被新断言抓出）
          ? ' ｜ **阻塞原因**：' + (typeof view.blockedReason === 'object'
            ? String(view.blockedReason.message || view.blockedReason.reason || view.blockedReason.code || '（未给原因）')
            : String(view.blockedReason))
          : ''),
      // 内部记录：状态栏那行只放得下模型名，provider 全名＋取值来源放这里。
      modelOfFooter && modelOfFooter.provider
        ? '**模型**：`' + modelOfFooter.provider + '/' + modelOfFooter.model + '`'
          + (modelSourceText(modelOfFooter.source) ? '（' + modelSourceText(modelOfFooter.source) + '）' : '')
        : '',
      created ? '**创建于**：' + new Date(created).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '',
      '',
      '**目标全文**',
      '',
      String(view.objective || ''),
    ].filter((line) => line !== '').join('\n')
    return [rule, {
      tag: 'collapsible_panel',
      expanded: false,
      background_color: 'grey-50',
      border: { color: 'grey', corner_radius: '8px' },
      padding: '8px 8px 8px 8px',
      header: {
        title: { tag: 'plain_text', content: header.slice(0, 200) },
        vertical_align: 'center',
        padding: '8px 8px 8px 8px',
        icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'grey', size: '16px 16px' },
        icon_position: 'right',
        icon_expanded_angle: -180,
      },
      elements: [{ tag: 'markdown', content: detail }],
    }]
  }

  // P1-3（0.8.0 互认）：带 bot/chatId ⇒ 出卡收口点做**出站 @ 展开**（无 bot 时行为逐字不变）。
  function currentModelOf(agent) {
    try {
      const sp = ctx.get('sessionProjections')
      const session = agent && agent.session
      const st = sp && session && typeof sp.stateOf === 'function'
        ? sp.stateOf(session, 'modelSelection') : undefined
      const sel = st && (st.pending || st.lastUsed)
      if (sel && sel.provider) {
        // source（内部记录）：这个值从哪层来的 —— pending＝本会话已选还没用上、
        // lastUsed＝本会话上一条真用的、default＝全局默认。终态卡拿它当小字，
        // 给 内部记录（新会话模型注入不稳）当探针：卡上写 X 实际用 Y 即复现证据。
        return { provider: sel.provider, model: sel.model, source: st.pending ? 'pending' : 'lastUsed' }
      }
    } catch { }
    try {
      const dm = ctx.get('agentDefaultModel')
      const sel = dm && typeof dm.currentSelection === 'function' ? dm.currentSelection() : undefined
      if (sel && sel.provider) return { provider: sel.provider, model: sel.model, source: 'default' }
    } catch { }
    return null
  }

  // source 的中文小字（终态卡卡面 + 状态栏展开面板共用一个口径）。

  const recentTurnCards = globalThis.__fsRecentTurnCards
    || (globalThis.__fsRecentTurnCards = new Map())
  const AUTO_CARD_REUSE_MS = 3 * 60 * 1000

  // 跨代际之后这张表**不再随代际清空**，所以得自己收（2026-10-02 审查 low）：
  // 每条还钉着封口卡（含 blocks）与**上一代的 bot**，而 agentId 每建一个会话就换一个
  //（/new、`fs-main-<ts>`）⇒ 不剔就是随会话数无限增长。
  function pruneRecentTurnCards(now) {
    const at = Number(now) || Date.now()
    for (const [key, value] of Array.from(recentTurnCards)) {
      if (!value || at - (Number(value.sealedAt) || 0) > AUTO_CARD_REUSE_MS) recentTurnCards.delete(key)
    }
  }

  // 写入即剔（第三轮门槛 low）：读路径上的 prune 位于一串提前 return **之后**
  //（关掉自动卡 / per-bot 通知开关时根本走不到）⇒ 剔除必须挂到**写**这一侧，
  // 否则这张跨代际的表照样按"每个 agentId 一条"无限涨。
  function rememberRecentTurnCard(agentId, entry) {
    pruneRecentTurnCards()
    recentTurnCards.set(agentId, entry)
  }


  // 载荷/正文指纹（只为留痕：飞书对 2.0 卡片只回占位符，正文读不回来；
  // 有了指纹就能在日志里直接比对"两张卡是不是同一段内容"）。djb2，无依赖。
  function shortHash(s) {
    let h = 5381
    const str = String(s)
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0
    return h.toString(16).padStart(8, '0')
  }

  // 找出某个会话当前正在跑的、还没封口的卡片（用于让 feishu_send 知道"这个对话正在被回复"）。
  // 2026-09-15：agent 在活跃对话里调 feishu_send 会另发一条消息，与卡片里的回复重复
  //（用户反馈"同一段东西分两个卡片发"）——有活跃卡时应当跳过。
  function findActiveCardForChat(chatId) {
    if (!chatId) return null
    for (const entry of activeTurns.values()) {
      if (entry && entry.chatId === chatId && entry.card && entry.card.status !== 'sealed') return entry
    }
    return null
  }

  // ---- 消息索引（改造⑤ 引用透传，2026-10-01 定）----------------------------
  // 飞书入站消息带 `parent_id`（维护者 引用的是哪一条），旧实现只取正文 ⇒ agent 看不出
  // 维护者 回的是哪张卡、哪条消息。这里把"发出去的卡片/消息"和"维护者 发来的消息"登记成
  // message_id -> 摘要；入站命中 parent_id 时把摘要随正文一起注入会话。
  // 只用本地登记表：**不新增任何飞书权限**（GET /im/v1/messages 需要读消息 scope，
  // 当前应用没开；本地表覆盖"引用我们自己的卡片/消息"这一主场景）。
  const recentMessages = new Map()      // messageId -> { label, at, full }
  const RECENT_MESSAGE_MAX = 300        // 只留最近若干条，避免长跑内存无界增长
  // 内部记录 存档反查 TTL：7 天。占位卡反查的价值窗口＝「刚发完被同群/同会话的另一个 bot 看到」；
  // 过期条目在 loadMessageIndex 时就地淘汰，防 message-index.json 无限膨胀。
  const CARD_ARCHIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000
  // 内部记录 存档正文上限：一张卡的全文（含工具面板/表格等所有文字）超过这个数就截断——
  // 喂给 agent 的正文本身也不宜过长；300 条 × 8KB ≤ 2.4MB 落盘，体量可控。
  const MESSAGE_INDEX_FLUSH_MS = 300
  let messageIndexTimer = null

  function messageIndexPath() {
    return join(configDir(), 'message-index.json')
  }

  function flushMessageIndex() {
    messageIndexTimer = null
    try {
      const out = {}
      for (const [id, value] of recentMessages) out[id] = value
      writeFileSync(messageIndexPath(), JSON.stringify(out))
    } catch (error) {
      console.log('[fs] message index write failed: ' + String(error && error.message || error))
    }
  }

  function scheduleMessageIndexFlush() {
    if (messageIndexTimer) return
    messageIndexTimer = setTimeout(() => { try { flushMessageIndex() } catch {} }, MESSAGE_INDEX_FLUSH_MS)
    // 定时器不该拖住进程退出（冒烟测试/重启都受影响）
    if (messageIndexTimer && typeof messageIndexTimer.unref === 'function') messageIndexTimer.unref()
  }

  function loadMessageIndex() {
    let added = 0
    try {
      const obj = JSON.parse(readFileSync(messageIndexPath(), 'utf8') || '{}')
      const now = Date.now()
      for (const [id, value] of Object.entries(obj || {})) {
        if (!id || !value || typeof value.label !== 'string') continue
        // 内部记录 存档 TTL：7 天前的条目不再加载（发卡存档的价值窗口就是「刚发完被同群 bot 看到」，
        // 旧档只会让 message-index.json 无限膨胀）。at 缺失的旧格式条目按 0 ⇒ 视为过期，不加载。
        if (!Number(value.at) || now - Number(value.at) > CARD_ARCHIVE_TTL_MS) continue
        // 2026-10-02 代码审查项：**内存里已有的条目不许被盘上的旧值盖回去**。
        // quoteHintFor() 每次未命中都会再读一次盘（"每条引用都 readFileSync + JSON.parse"
        // 就是这么来的），而卡片每次成功同步都会重取标签、只等 300ms 去抖落盘
        // ⇒ 覆盖会把刚刷新的标签退回旧值。跳过快照里已有的 key，只补磁盘新增的。
        if (recentMessages.has(id)) continue
        recentMessages.set(id, {
          label: value.label,
          at: Number(value.at) || 0,
          full: (typeof value.full === 'string' && value.full) ? value.full : '',
        })
        added += 1
      }
      while (recentMessages.size > RECENT_MESSAGE_MAX) {
        const oldest = recentMessages.keys().next().value
        recentMessages.delete(oldest)
      }
    } catch { /* 没有索引文件／内容坏了都属正常：查不到就照实说「未登记」 */ }
    return added
  }

  function rememberMessage(messageId, label, full) {
    const id = String(messageId || '')
    if (!id) return
    // 内部记录（2026-10-12 确定「做」）：存档反查 —— full＝卡片正文全文。
    // **merge 语义**：同一 message_id 的后续登记（如入口 :6684 把收到的占位卡记成「维护者 的消息」）
    // 不带 full ⇒ 必须继承旧值，否则发卡时存的全文会被收件时的重登记抹掉，反查永远 miss。
    const prev = recentMessages.get(id)
    if (prev) recentMessages.delete(id)
    recentMessages.set(id, {
      label: String(label || '').replace(/\s+/g, ' ').slice(0, 100),
      at: Date.now(),
      full: (typeof full === 'string' && full.trim()) ? full : ((prev && prev.full) || ''),
    })
    while (recentMessages.size > RECENT_MESSAGE_MAX) {
      const oldest = recentMessages.keys().next().value
      recentMessages.delete(oldest)
    }
    scheduleMessageIndexFlush()
  }

  // 卡片的"引用摘要"该取哪一句（2026-10-01 真机实证）：
  //   维护者 引用一张卡 → 卡面回「bot 的回复卡片：正在工作中…」—— 建卡那一刻卡片里**只有占位符**，
  //   登记它等于没登记。卡片内容是随回合推进才成形的 ⇒ 每次成功同步都重取一次。
  //   取法：跳过占位符/指路语，优先**最后一段正文**（封口后的结论最有信息量）。
  const QUOTE_MISS_SENTINEL = '（内容未登记，可能是更早的消息）'
  function quoteHintFor(parentId) {
    if (!parentId) return ''
    const key = String(parentId)
    let hit = recentMessages.get(key)
    if (!hit) {
      // 未命中 ⇒ 再读一次落盘索引：重启前登记的卡片就在那里（**不许猜内容**，
      // 读不到就照实写「未登记」——见 A24 禁无出处断言）。
      loadMessageIndex()
      hit = recentMessages.get(key)
    }
    const what = hit && hit.label ? '：' + hit.label : QUOTE_MISS_SENTINEL
    return '\n\n（你在引用这条消息' + what + '）'
  }

  // 2026-10-03（P1）：引用透传必须**可判定** —— 命中 / 未命中 / **字段为空** 三种都留痕。
  // 背景：helper 原样转发整包 data（helper.cjs），所以字段有就一定到得了这里；"什么都没有"
  // 只可能是飞书没带 parent_id/root_id ⇒ 必须有日志，否则只能靠猜（A24 禁无出处断言）。
  function logQuoteState(evt, hint) {
    const pid = String((evt && evt.parent_id) || '')
    const rid = String((evt && evt.root_id) || '')
    const state = !hint ? 'none' : (hint.includes(QUOTE_MISS_SENTINEL) ? 'miss' : 'hit')
    console.log('[fs] inbound quote: parent_id=' + (pid || 'EMPTY') + ' root_id=' + (rid || 'EMPTY')
      + ' hint=' + state)
    if (state === 'miss') console.log('[fs] quote miss: ' + (pid || rid))
    if (state === 'none' && evt && typeof evt.content === 'string'
      && /(quote|parent_id|root_id)/i.test(evt.content)) {
      // 字段为空、但事件正文里出现引用痕迹 ⇒ 把原始 content 记下来（下次就知道飞书是怎么给的）
      console.log('[fs] quote fields EMPTY but content mentions quoting: ' + evt.content.slice(0, 200))
    }
  }

  // ---- outbound HTTP -------------------------------------------------------
  // 内部记录（2026-10-16）：**所有外呼带有限时限**。旧实现只有调用方传 signal 才有中止
  //   （全文件只有卡片同步链传），其余调用一旦对端不响应就无限挂起（undici 默认要等
  //   好几分钟），且 httpJson 把异常吞成 `{status:0}` 后表面看只是「慢」。现在统一套
  //   AbortSignal.timeout 兜底：不传 signal ⇒ 默认 15s；已传 signal（卡片同步自带
  //   CARD_TIMEOUT=15s）⇒ AbortSignal.any 并联，谁先触发谁生效，行为不收窄。
  //   超时的失败必须**可识别**：错误信息里带「超时」与 timeout 字样，不许静默挂起。
  async function sendInteractive(bot, chatId, payload, signal) {
    const accessToken = await tenantAccessToken(bot, bot.cfg.appId, bot.cfg.appSecret)
    const res = await httpJson(
      'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id',
      'POST',
      { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessToken },
      { receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(payload) },
      signal,
    )
    const parsed = parseJson(res.text)
    if (!(res.status >= 200 && res.status < 300) || !parsed || parsed.code !== 0) {
      throw new Error('create card failed: ' + (res.text || JSON.stringify(res)))
    }
    const createdId = parsed.data && parsed.data.message_id
    // 内部记录 存档反查：本桥发出的每一张卡都按 message_id 存全文 —— 另一个 bot 在群里/会话里
    // 收到这张卡的**占位替身**（飞书对 2.0 卡只给「占位图＋请升级文案」）时，凭同一条 message_id
    // 反查此处即可还原原文。登记失败绝不影响发卡本身（try 包住）。
    try {
      const archText = cardArchiveTextOf(payload)
      if (createdId && archText) rememberMessage(createdId, archText.slice(0, 60), archText)
    } catch (error) {
      console.log('[fs] card archive remember failed: ' + String(error && error.message || error))
    }
    return createdId
  }

  async function updateInteractive(bot, messageId, payload, signal) {
    const accessToken = await tenantAccessToken(bot, bot.cfg.appId, bot.cfg.appSecret)
    const res = await httpJson(
      'https://open.feishu.cn/open-apis/im/v1/messages/' + encodeURIComponent(messageId),
      'PATCH',
      { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessToken },
      { msg_type: 'interactive', content: JSON.stringify(payload) },
      signal,
    )
    const parsed = parseJson(res.text)
    if (!(res.status >= 200 && res.status < 300) || !parsed || parsed.code !== 0) {
      throw new Error('update card failed: ' + (res.text || JSON.stringify(res)))
    }
    // 内部记录：PATCH 成功＝卡内容变了 ⇒ 存档同步刷新（流式卡随回合推进更新，反查要给到最新正文）。
    try {
      const archText = cardArchiveTextOf(payload)
      if (archText) rememberMessage(messageId, archText.slice(0, 60), archText)
    } catch (error) {
      console.log('[fs] card archive refresh failed: ' + String(error && error.message || error))
    }
  }

  function stripUnsendable(text) {
    let out = String(text == null ? '' : text)
    // ① 本地图片路径（Windows 盘符 / file:// / POSIX 绝对路径）⇒ 换成看得懂的说明
    out = out.replace(/!\[([^\]]*)\]\(\s*(?:[A-Za-z]:[\\/]|file:\/\/|(?:\/|\\)[^)]*)[^)]*\)/g,
      (m, alt) => '（图片未发送：飞书只接受**已上传**的 image_key' + (alt ? '，原图说明：' + alt : '') + '）')
    // ② 卡片 markdown **不支持**的 HTML 标签（会整卡被拒，或把标签原文漏给用户）
    out = out.replace(UNSUPPORTED_HTML_TAG_RE, '')
    return out
  }

  // 🔴 0.8.29（2026-11-04 DSH-SP 事故②）：同一轮的长回复被封进**两张卡**，用户看到同一份正文两次。
  //   真机帧（web.log 185599/185600）：两张卡各自收尾，reply_hash 同为 7997abec、reply_len 相同、
  //   各 blocks=63。成因是「超限换卡」之后同一轮里存在两个收尾链（换卡卡 + 结论卡）各自封口。
  //   处置：**后送达的为准**——本会话 20 秒内已经送过一张"含同一段正文"的卡 ⇒ 把先送的那张撤回；
  //   撤回失败只留痕（不静默），也绝不因此少送内容。
  //   判据是「这张卡自己真的含这段正文」，不是只看 turn.reply —— 过程卡只带一行结论指路
  //   （CONCLUSION_POINTER），不该被当成重复卡误撤。
  //   窗口**只留 20 秒**：真机重复帧是同一秒内两张卡各自收尾（185608/185609）；
  //   放宽到分钟级会把"用户连问两次、agent 回了同样一句话"误判成重复卡并撤掉上一轮（丢卡）。
  const REPLY_CARD_DEDUPE_WINDOW_MS = 20000
  const replyCardSeen = globalThis.__fsReplyCardSeen || (globalThis.__fsReplyCardSeen = new Map())
  async function dedupeDeliveredReplyCard(bot, chatId, card, reply) {
    try {
      const text = String(reply || '').trim()
      if (!text || !card || !card.token) return
      const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim()
      const probe = norm(text).slice(0, 120)
      if (!probe) return
      const blocksText = norm((card.blocks || []).map((b) => String((b && b.text) || '')).join('\n'))
      if (!blocksText.includes(probe)) return
      const key = String(chatId || '-')
      const hash = shortHash(probe)
      const charsNow = blocksText.length
      const prev = replyCardSeen.get(key)
      const now = Date.now()
      if (prev && prev.hash === hash && prev.token && prev.token !== card.token
        && (now - Number(prev.at || 0)) < REPLY_CARD_DEDUPE_WINDOW_MS) {
        // 只有**体量几乎相同**才判重复：过程卡（含工具日志）与结论卡会同时含这段正文，
        // 但两者字数差着量级 ⇒ 差得多的绝不撤（撤了就是丢正文，违 维护者 关键约束）。
        const prevChars = Number(prev.chars || 0)
        const similar = prevChars > 0 && charsNow > 0
          && Math.abs(prevChars - charsNow) / Math.max(prevChars, charsNow) <= 0.15
        if (similar) {
          const recalled = await deleteMessage(bot, prev.token)
          console.log('[fs] duplicate reply card '
            + (recalled ? 'recalled' : 'recall FAILED (duplicate stays visible)')
            + ': chat=' + chatId + ' kept=' + String(card.token).slice(-8)
            + ' removed=' + String(prev.token).slice(-8) + ' hash=' + hash
            + ' chars=' + String(charsNow))
        } else {
          console.log('[fs] same reply text on a differently-sized card, keep both '
            + '(process vs conclusion): chat=' + chatId
            + ' prev_chars=' + String(prevChars) + ' now_chars=' + String(charsNow))
        }
      }
      replyCardSeen.set(key, { hash, token: card.token, at: now, chars: charsNow })
      // 表无界增长防护：只留最近 200 个会话（与 failureNotices 同口径）
      if (replyCardSeen.size > 200) {
        const oldest = replyCardSeen.keys().next().value
        replyCardSeen.delete(oldest)
      }
    } catch (error) {
      console.log('[fs] duplicate reply card dedupe failed: ' + String(error && error.message || error))
    }
  }

  async function sendPlainText(bot, chatId, text) {
    const cfg = bot.cfg
    const hasCreds = typeof cfg.appId === 'string' && cfg.appId
      && typeof cfg.appSecret === 'string' && cfg.appSecret
    if (!hasCreds) return { status: 0, text: '未配置 appId/appSecret（~/.dsh-feishucard/feishu.config.json）' }
    const target = chatId || bot.lastChatId || ''
    let receiveIdType = 'chat_id'
    if (!target) {
      if (!cfg.ownerOpenId) return { status: 0, text: '没有可用的 chat_id：先给机器人发条消息，或配置 ownerOpenId' }
      receiveIdType = 'open_id'
    }
    // G（2026-10-03）：纯文本兜底/工具发卡也走**同一条内联链** ——
    // 本地图片引用先上传换 `img_key`（飞书只认 key；本地路径会把**整张卡**拒掉）。
    // ⚠️ 顺序**必须**是"先上传、后剥离"：第一版写反了（先 stripUnsendable）⇒ 本地图片标记
    //    在进 inlineLocalImages 之前就被换成"（图片未发送…）"了，**图永远传不上去**（冒烟抓出）。
    let body = String(text == null ? '' : text)
    try {
      const res = await inlineLocalImages(bot, body)
      body = res.text
    } catch (error) {
      console.log('[fs] inline images (plain) failed: ' + String(error && error.message || error))
    }
    // G-文件：纯文本通道**也**要能发文件（纯文本/卡片都带不了文件 ⇒ 作为独立文件消息发出）。
    // 冒烟抓出：只接在卡路径上 ⇒ `feishu_send` 里的本地文件链接永远发不出去。
    try {
      const files = await sendLocalFiles(bot, target, body)
      body = files.text
    } catch (error) {
      console.log('[fs] local files (plain) failed: ' + String(error && error.message || error))
    }
    body = stripUnsendable(body)
    // P1-1（0.8.0 互认出站）：`@[名]` / `@「名」` / `@all` 在**发送前最后一道**展开成真 @。
    // 未命中只声明不硬发（宁可看到"未能 @ 出"，也不发幽灵 @）。
    body = expandAtTokens(bot, target || cfg.ownerOpenId, body)
    // P1-4：post 降级通道（卡片 at 真机失效时的备胎；V4 实测两种形态都能触发对方）。
    if (String(process.env.DSH_FEISHU_AT_MODE || '').toLowerCase() === 'post') {
      try {
        const pres = await sendPostText(bot, target || cfg.ownerOpenId, receiveIdType, body)
        const pp = parseJson(pres.text)
        if (pres.status >= 200 && pres.status < 300 && pp && pp.code === 0) {
          try { rememberMessage(pp.data && pp.data.message_id, 'bot 的一条消息：' + String(text)) } catch {}
          return pres
        }
        console.log('[fs] post send failed, falling back to card: ' + String(pres.text || '').slice(0, 160))
      } catch (error) {
        console.log('[fs] post send error, falling back to card: ' + String(error && error.message || error))
      }
    }
    const card = {
      config: { wide_screen_mode: true, update_multi: true },
      elements: [{ tag: 'markdown', content: body }],
    }
    const res = await httpJson(
      'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=' + receiveIdType,
      'POST',
      { 'Content-Type': 'application/json', Authorization: 'Bearer ' + await tenantAccessToken(bot, cfg.appId, cfg.appSecret) },
      { receive_id: target || cfg.ownerOpenId, msg_type: 'interactive', content: JSON.stringify(card) },
    )
    // 改造⑤：把发出去的消息登记进本地索引，维护者 引用它时能把摘要带进会话
    try {
      const parsed = parseJson(res.text)
      rememberMessage(parsed && parsed.data && parsed.data.message_id, 'bot 的一条消息：' + String(text))
    } catch {}
    // F（2026-10-03）：**纯文本兜底自己失败也要可见** —— 旧实现只打一行日志，
    //   用户那边就是"什么都没有"（需求原文："干着干着突然停了"）。
    //   这里的处置：① 留痕（可日志复验）② 用**最保守的纯文本**再试一次（去掉所有 markdown
    //   语法与链接，只剩单行字）—— 因为整卡被拒的头号原因就是里面的非法片段/语法。
    let parsedRes = parseJson(res.text)
    const okSent = res.status >= 200 && res.status < 300 && parsedRes && parsedRes.code === 0
    if (!okSent) {
      console.log('[fs] plain text send failed: status=' + res.status + ' '
        + String(res.text || '').slice(0, 200))
      try {
        const bare = String(text == null ? '' : text)
          .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
          .replace(/[*_`>#\[\]()]/g, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 400)
        if (bare) {
          const retry = await httpJson(
            'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=' + receiveIdType,
            'POST',
            { 'Content-Type': 'application/json', Authorization: 'Bearer ' + await tenantAccessToken(bot, cfg.appId, cfg.appSecret) },
            { receive_id: target || cfg.ownerOpenId, msg_type: 'interactive', content: JSON.stringify({ config: { wide_screen_mode: true, update_multi: true }, elements: [{ tag: 'markdown', content: bare }] }) },
          )
          parsedRes = parseJson(retry.text)
          const okRetry = retry.status >= 200 && retry.status < 300 && parsedRes && parsedRes.code === 0
          console.log('[fs] plain text degraded retry: status=' + retry.status + ' ok=' + okRetry)
          return retry
        }
      } catch (error) {
        console.log('[fs] plain text degraded retry failed: ' + String(error && error.message || error))
      }
    }
    return res
  }

  async function rescueCardBody(bot, chatId, text) {
    const body = String(text == null ? '' : text)
    if (!body) return
    const parts = splitRescueText(body, CARD_RESCUE_PART_BYTES)
    const saveFullTextAndNotify = async (why) => {
      try {
        const root = String((bot.cfg && bot.cfg.workspace) || workspaceRoot() || process.cwd())
        const dir = join(root, 'output', 'dsh-feishucard-rescue')
        mkdirSync(dir, { recursive: true })
        const file = join(dir, 'card-rescue-' + Date.now() + '-' + randomUUID() + '.txt')
        writeFileSync(file, body, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
        console.log('[fs] card body rescue saved: parts=' + parts.length + ' reason=' + why)
        await sendPlainText(bot, chatId, '救援正文较长，完整内容已保存到：\n' + file)
      } catch (error) {
        console.log('[fs] card body rescue save failed: ' + String(error && error.message || error))
        await sendPlainText(bot, chatId, '救援正文过长，分片发送失败且本地保存失败；请联系管理员查看日志。')
      }
    }
    if (parts.length > CARD_RESCUE_MAX_PARTS) {
      await saveFullTextAndNotify('part limit')
      return
    }
    for (let i = 0; i < parts.length; i += 1) {
      const message = parts.length > 1
        ? '第 ' + (i + 1) + '/' + parts.length + ' 片\n\n' + parts[i]
        : parts[i]
      try {
        const res = await sendPlainText(bot, chatId, message)
        const parsed = parseJson(res && res.text)
        if (!(res && res.status >= 200 && res.status < 300 && parsed && parsed.code === 0)) {
          await saveFullTextAndNotify('send failed at part ' + (i + 1))
          return
        }
      } catch (error) {
        await saveFullTextAndNotify('send error at part ' + (i + 1))
        return
      }
    }
    console.log('[fs] card body rescued: parts=' + parts.length + ' chat=' + chatId)
  }

  const DSH_IDLE_NOTICE_MIN = 3      // 无新事件多少分钟后提示
  // 2026-10-03（维护者）：「我是能看到'多少分钟没动作'这个提示，但我以为你是一直在有做事情」
  // ⇒ 旧那句「已 N 分钟无新动作」**会误导**：它既可能是"工具在跑"，也可能是"上游根本没回包"。
  //    现在按**事件流**区分（不猜）：
  //      · 有 `tool/call` 没等到 `tool/result` ⇒ 工具在跑（正常）
  //      · 最后一步是"请求已发出"、之后零事件 ⇒ **上游没回包**（该动手了）
  //    并且"上游没回包"静默超过 `DSH_STALL_NOTICE_MIN` 分钟会**另发一条纯文本**（新消息才提醒）。
  const DSH_STALL_NOTICE_MIN = 5
  // 2026-10-03 追加（维护者：「为什么又卡那么久？」——我跑一个 4 分钟的冒烟命令，他那边**什么都不知道**）：
  // **长工具调用也必须播报**，而且必须是**一条新消息**（只改卡面上那行灰字他看不到通知）。
  // 阈值更低（3 分钟），同一种静默**最多每 10 分钟播一条**（防刷屏）。
  const DSH_TOOL_NOTICE_MIN = 3
  const DSH_NOTICE_REPEAT_MS = 10 * 60 * 1000
  // 0.7.20（2026-10-04 报障「365/375/385/395/405 分钟一直刷」）：**同一轮最多播 2 次**。
  //   计数按「卡」存放，但**换卡时从上一张继承**（见 makeCardState 的 from 参数）——
  //   因为每次播报都会换一张新卡，不继承的话封顶会被自己的换卡动作绕过。
  //   真卡住也只需提醒两次；第三次起只会把会话刷成噪声，而 维护者 该做的动作（/stop 或回一句）已经知道。
  const DSH_STALL_NOTICE_MAX = 2
  // 0.7.20：**孤儿卡补封口的宽限**。判据是「agent 已 idle 且没有任何回合拥有者」，
  //   而 runTurn 收尾是 `stopCardWatcher()` → `activeTurns.delete()` → 最后一次封口
  //   （见本文件 runTurn 收尾那段，删除拥有者与封口之间只有几行代码），
  //   不留宽限就可能抢在它前面封口、把「✅ 本轮结束」写两遍。
  //   阈值取 3000ms = **10 拍轮询**（CARD_POLL_INTERVAL 300ms）：远大于上面那几行的间隔，
  //   又不至于让真孤儿卡多挂太久（2026-10-04 独立审查项 要求加大余量；
  //   原先写 1200ms 只是"连续 3 拍"，余量偏薄）。
  const CARD_ORPHAN_SEAL_MS = 3000
  // H（2026-10-03 维护者）：「状态栏这里应该变成三个不同的状态：**普通模式 / 计划模式 / 目标模式**」。
  // 判据全部用**现成的可读源**，不猜：
  //   · 计划：会话事件 `plan/mode`（`dsh-plan-mode` 每次切换都 append，见其 lib/index.js:377/392）
  //   · 目标：`goalSnapshot(agent)` —— 就是底部"目标条"用的同一个读接口（`!view` = 未激活）
  function buildCardPayload(card, bot, chatId) {
    const elements = []
    // 2026-10-02：日志带上**卡片身份**（token 前 8 位 + 状态）——
    // 之前只有 blocks/notes/tools，出现"两条流并行长"时**分不清是哪两张卡**
    // （就是靠猜；维护者 报的"重复"因此多绕了几轮）。
    console.log('[fs] buildCardPayload: card=' + String(card.token || '-').slice(-8)
      + ' status=' + String(card.status || '?')
      + ' cursor=' + String(Number.isFinite(card.cursor) ? card.cursor : '-')
      + ' blocks=' + card.blocks.length
      + ' notes=' + card.blocks.filter((b) => b.type === 'note').length
      + ' tools=' + card.tools.size)
    for (const block of card.blocks) {
      // 0.7.17（stable 显示层）：员工只看 状态行＋工具折叠面板（结果在内）＋结论；
      // 过程叙述（note）/指路行 message **不渲染**。blocks 本身一字不动（B7/追加纪律）——
      // 过滤只发生在 payload 渲染层；mode 在 syncCard 入口已解析（card.mode）。
      if (card.mode === 'stable' && block.type === 'note') continue
      if (card.mode === 'stable' && block.type === 'message') {
        const stableText = (block.text || '').trim()
        if (CARD_LABEL_SKIP.has(stableText) || stableText.indexOf('✅ 本卡已收口') === 0) continue
      }
      if (block.type === 'message' || block.type === 'note') {
        const text = (block.text || '').trim()
        // 2026-09-15：正文里的长代码块也折起来（移植 Hermes 的 message_elements 思路）。
        // 旧实现平铺 markdown → 回复里的 ``` 代码框、命令全文全部摊在卡片上，
        // 用户看到的"只有工具面板折叠、其余代码框全展示"就是这个（DSH 侧没有正文折叠）。
        if (text) elements.push(...renderMessageElements(text))
        continue
      }
      // 插话提示：**醒目块**（2026-10-02：与普通正文同款渲染时"堆在下面看不出来"）。
      // 结构 = hr + 彩色 column_set 底块 + hr，把提示从上下文里框出来。
      // 该块类型**不参与** cardTableCount（只数 message/note）与结论摘要提取，天然隔离。
      if (block.type === 'notice') {
        const text = (block.text || '').trim()
        if (text) {
          if (elements.length > 0) elements.push({ tag: 'hr' })
          elements.push({
            tag: 'column_set',
            flex_mode: 'none',
            background_style: block.bg || STEER_NOTICE_BG,
            columns: [{
              tag: 'column',
              width: 'weighted',
              weight: 1,
              vertical_align: 'center',
              padding: '6px 10px 6px 10px',
              elements: [{
                tag: 'markdown',
                content: '**' + (block.title || STEER_NOTICE_TITLE) + '**\n\n' + text,
              }],
            }],
          })
          elements.push({ tag: 'hr' })
        }
        continue
      }
      if (block.type === 'tools') {
        // 0.8.8（2026-10-10）：stable 显示层连工具折叠面板也不再渲染 ——
        // 旧实现渲染 expanded:false 的「🛠️ 工具调用 (N)」面板，面板头在群/员工卡上仍可见
        //（维护者 报「折叠没把工具调用做好，还是会显示」）。stable 下整块跳过，连面板头都不出。
        // 数据层 blocks/tools 一字不动（与 note/message 同策略：过滤只发生在渲染层）；
        // full 模式（维护者 本人私聊）照旧显示。取代 10-03 旧确定「stable 保留工具面板」。
        if (card.mode === 'stable') continue
        const lines = []
        for (const id of block.toolIds) {
          const tool = card.tools.get(id)
          if (tool) lines.push(formatToolLine(tool))
        }
        if (lines.length === 0) continue
        elements.push({
          tag: 'collapsible_panel',
          expanded: false,
          background_color: 'grey-50',
          border: { color: 'grey', corner_radius: '8px' },
          padding: '8px 8px 8px 8px',
          header: {
            title: { tag: 'plain_text', content: '🛠️ 工具调用 (' + lines.length + ')' },
            vertical_align: 'center',
            padding: '8px 8px 8px 8px',
            icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'grey', size: '16px 16px' },
            icon_position: 'right',
            icon_expanded_angle: -180,
          },
          elements: [{ tag: 'markdown', content: lines.join('\n') }],
        })
      }
    }
    // 表格配额：飞书单卡最多 5 张表，超出的改成代码块（**不删内容**）。
    // 必须在折叠之前做 —— 折叠把文本挪进面板并不会减少表格数。
    demoteOverflowTables(elements, CARD_MAX_TABLES)
    // 0.7.10（独立审查项 修正）：这里原先是"再降一次"的第二遍 —— 但两遍用**同一遍历、
    // 同一上限**，第二遍不可能再降（第一遍之后剩下的表要么在前 5 张之内、要么 demoteTablesInText
    // 根本转不了，例如单行/只有分隔线的"伪表"），等于**空转**，还打印了误导性的 `demoted=` 计数。
    // 现在改成**诚实复检**：只报告"降级之后还剩几张表"；若仍超上限 ⇒ 说明有转不了的表格
    // （= 仍有 11310 风险），交给 watcher 的换卡兜底，并留下**可判定**的日志。
    {
      const left = countPayloadTables(elements)
      if (left > CARD_MAX_TABLES) {
        console.log('[fs] payload tables still=' + left + ' (limit ' + CARD_MAX_TABLES
          + ') after demote: unconvertible tables remain, rotation will handle; card='
          + String(card && card.token || '-').slice(-8))
      }
    }

    // Window fold: keep the NEWEST content visible (live progress + conclusion
    // at the bottom), fold the ALREADY-SEEN history into panel(s) at the TOP.
    // The last KEEP_TAIL elements are never folded (2026-08-15 维护者 design).
    // 审查项：折叠只是把文本搬进面板 —— **既不省字节也不省内容** ⇒ 体积超限不能靠它，
    // 走 watcher 里的"换卡续写"（CARD_ROTATE_*）。折叠只负责**元素个数**这条硬限制。
    const deepCount = countElementsDeep(elements)
    if (elements.length > CARD_FOLD_THRESHOLD || deepCount > CARD_ELEMENT_DEEP_THRESHOLD) {
      // 0.8.29：递归元素数已经逼近硬线时，把"保留尾巴"收窄（10 → 4），让这一轮折叠压得更狠；
      //   正常情形仍是 10（2026-08-15 设计：最新 10 个元素永远可见）。
      const KEEP_TAIL = deepCount > CARD_ELEMENT_DEEP_LIMIT ? 4 : 10
      const head = elements.slice(0, elements.length - KEEP_TAIL)
      const tail = elements.slice(elements.length - KEEP_TAIL)
      const extraLines = []
      // 0.8.25（2026-10-23 确定 1+2；诊断 DIAGNOSIS-2026-10-23-换卡封口帧致旧卡工具面板解体）：
      // 工具调用面板不再被窗口折叠解体成文字墙。旧实现把 head 里的「🛠️ 工具调用」折叠面板
      // 连同正文一起抽文本进「📎 更早过程」——面板头与折叠交互全没了。换卡封口帧几乎必然过
      // 折叠线（换卡线 170 块/109KB 与折叠线 180 元素贴合），实测「一换卡，旧卡工具调用
      // 就只剩文字」。现把工具面板的行文本单独收集，折叠后**重装回「🛠️ 工具调用 · 历史」
      // 折叠面板**（expanded:false，与卡片正常形态一致）——「这是工具调用、可点开看」的结构保留。
      const toolLines = []
      const isToolPanel = (el) => el && el.tag === 'collapsible_panel' && el.expanded === false
        && el.header && el.header.title && typeof el.header.title.content === 'string'
        && el.header.title.content.indexOf('🛠️ 工具调用') === 0
      for (const el of head) {
        if (isToolPanel(el)) {
          const inner = el.elements && el.elements[0]
          if (inner && inner.tag === 'markdown' && inner.content) toolLines.push(inner.content)
          continue
        }
        if (el.tag === 'markdown') {
          if (el.content) extraLines.push(el.content)
        } else {
          const inner = el.elements && el.elements[0]
          if (inner && inner.tag === 'markdown' && inner.content) extraLines.push(inner.content)
        }
      }
      // 工具历史面板重装：先 unshift 进 tail 头部（倒序保持原相对顺序）；
      // 随后「📎 更早过程」再 unshift ⇒ 视觉顺序 [更早过程, 工具历史, 最新内容]。
      // 重装面板标题同样以「🛠️ 工具调用」开头 ⇒ 下次折叠 isToolPanel 仍认得（幂等，不重复堆积）。
      if (toolLines.length > 0) {
        const toolChunks = chunkText(toolLines.join('\n\n'), FOLD_CHUNK_CHARS)
        for (let i = toolChunks.length - 1; i >= 0; i--) {
          tail.unshift({
            tag: 'collapsible_panel',
            expanded: false,
            background_color: 'grey-50',
            border: { color: 'grey', corner_radius: '8px' },
            padding: '8px 8px 8px 8px',
            header: {
              title: {
                tag: 'plain_text',
                content: toolChunks.length === 1
                  ? '🛠️ 工具调用 · 历史'
                  : '🛠️ 工具调用 · 历史 (' + (i + 1) + '/' + toolChunks.length + ')',
              },
              vertical_align: 'center',
              padding: '8px 8px 8px 8px',
              icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'grey', size: '16px 16px' },
              icon_position: 'right',
              icon_expanded_angle: -180,
            },
            elements: [{ tag: 'markdown', content: toolChunks[i] }],
          })
        }
      }
      if (extraLines.length > 0) {
        // **无损折叠（2026-09-16 修复）**：旧实现是
        //   `extraLines.join('\n\n').slice(0, 3000)` —— 把折叠正文硬砍到 3000 字、
        //   其余**直接丢弃**。而卡片没有容量上限（DSH 没有 Hermes 那种换卡），会长到远超
        //   3000 字，于是中间那一大段历史被删掉，用户看到的就是"旧消息被吞"
        //   （Hermes 侧同款 bug 实测丢 57% 内容、28/50 段消失）。
        //   现在按 FOLD_CHUNK_CHARS 切成**多块面板**：每块仍 ≤ 单元素保守上限，一个字符都不丢。
        const chunks = chunkText(extraLines.join('\n\n'), FOLD_CHUNK_CHARS)
        const count = chunks.length
        for (let i = count - 1; i >= 0; i--) {
          tail.unshift({
            tag: 'collapsible_panel',
            // 0.7.9（2026-10-03 ②）：**默认展开** —— 折叠只用来省"元素个数"，
            // 而 expanded:false 会让读者以为"过程文字突然消失了"（要手动点开才看得到）。
            expanded: true,
            background_color: 'grey-50',
            border: { color: 'grey', corner_radius: '8px' },
            padding: '8px 8px 8px 8px',
            header: {
              title: {
                tag: 'plain_text',
                content: count === 1
                  ? '📎 更早过程 (' + (elements.length - KEEP_TAIL) + ')'
                  : '📎 更早过程 (' + (i + 1) + '/' + count + ')',
              },
              vertical_align: 'center',
              padding: '8px 8px 8px 8px',
              icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'grey', size: '16px 16px' },
              icon_position: 'right',
              icon_expanded_angle: -180,
            },
            elements: [{ tag: 'markdown', content: chunks[i] }],
          })
        }
      }
      elements.length = 0
      for (const el of tail) elements.push(el)
    }
    // 观测指纹（2026-10-03 §3 指出"看不到日志就没法判定"）：
    //   封口那一帧打印 elements/panels/collapsed/可见字数/payload 指纹 ——
    //   下次任何"文字不见了"都能**一条日志**判定是折叠、换卡还是回退路径。
    if (card && card.status === 'sealed') {
      try {
        const panels = elements.filter((e) => e && e.tag === 'collapsible_panel')
        const visible = elements.map((e) => {
          if (!e) return ''
          if (e.tag === 'markdown') return String(e.content || '')
          if (e.tag === 'collapsible_panel' && e.expanded === true) {
            return String((e.elements && e.elements[0] && e.elements[0].content) || '')
          }
          return ''
        }).join('\n')
        console.log('[fs] card fingerprint: card=' + (card.token || '-')
          + ' status=' + String(card.status)
          + ' elements=' + elements.length
          + ' panels=' + panels.length
          + ' collapsed=' + panels.filter((p) => p.expanded !== true).length
          + ' visible_chars=' + visible.length
          + ' elements_deep=' + countElementsDeep(elements)
          + ' payload_md5=' + createHash('md5').update(JSON.stringify({ elements })).digest('hex').slice(0, 8))
      } catch { /* 指纹只用于留痕，绝不影响发卡 */ }
    }
    if (elements.length === 0) elements.push({ tag: 'markdown', content: ' ' })
    // 底部状态栏：上下文占比/缓存命中/目标状态 + **运行状态**都收在这一块里（改造③ + 2026-10-01）
    let footerDrawn = false
    try {
      const footer = goalFooterElements(card)
      for (const el of footer) elements.push(el)
      footerDrawn = footer.length > 0
    } catch (error) {
      console.log('[fs] goal footer failed: ' + String(error && error.message || error))
    }
    // 兜底：卡片没有 agent（读不到会话）时，状态行不能因此消失
    if (!footerDrawn) elements.push({ tag: 'markdown', content: statusTextFor(card) })
    // P1-5：出卡前**最后一道清洗**（接在表格降级/长文切块之后，见 sanitizeCardElements 注释）
    sanitizeCardElements(elements, bot, chatId)
    return { schema: '2.0', config: { wide_screen_mode: true, update_multi: true }, body: { elements } }
  }

  // ---- G · 本地图片/文件上传（2026-10-03）--------------------------------------
  // 为什么必须上传：飞书卡片的图片字段**只认 `img_key`**（官方：「图片的 Key。可通过上传图片接口获得」，
  // `img_key` 必填），本地路径一律被拒、而且是**整张卡一起拒**
  //（真机：`code 230099 / ErrCode 200570 / card contains invalid image keys / image key <path>/auth-qr2.png`）。
  // 权限：上传走 `im:resource`（本机 work bot 已实测具备）。
  const IMAGE_MAX_BYTES = 10 * 1024 * 1024            // 官方限制：图片 ≤10MB
  const LOCAL_IMAGE_RE = /!\[([^\]]*)\]\(\s*((?:[A-Za-z]:[\\/]|file:\/\/|\/|\\)[^)]*)\)/g
  // G-文件（2026-10-03 独立审查项 后补线）：正文里的**本地文件链接** `[报告](/path/to/x.pdf)`
  //   —— 卡片发不了文件，改走"先上传换 `file_key`，再作为**文件消息**发出"。
  //   `(?<!!)` 排除图片写法（图片走 LOCAL_IMAGE_RE，别重复处理）。
  const LOCAL_FILE_RE = /(?<!!)\[([^\]\n]*)\]\(\s*((?:file:\/\/|[A-Za-z]:[\\/]|\/|\\)[^)\n]*)\)/g
  const FILE_MAX_BYTES = 30 * 1024 * 1024            // 飞书文件（消息）上限 30MB
  // ---- 附件安全闸（独立审查项 的修复）-------------------------------------
  // 卡面正文是 **agent 生成**的 ⇒ 可被提示注入 ⇒ 不设闸就变成"任意本地文件读取 + 外传"通道。
  // 三道：① 扩展名白名单 ② 图片按**文件头**验真 ③ 凭证/密钥类**名字与内容**一律不传。
  const SAFE_IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])
  const SAFE_FILE_EXT = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
    '.mp4', '.opus', '.txt', '.csv', '.md', '.zip'])
  // 只留"本身就极可疑"的写法；松词（key/env/secret/token/cookie… 的单复数）**一律交给
  // SENSITIVE_STEM 精确判定** —— 两套口径并存会造成不对称（审查第七轮：secrets-budget.md 被拦、
  // 单数 secret-budget.md 却放行）。**唯一信源 = SENSITIVE_STEM**。
  const SENSITIVE_PATH_RE = /(^|[\\/_.-])(id_rsa|id_dsa|id_ecdsa|id_ed25519|\.env|apikey|api[_-]?key|keychain|private[_-]?key|\.ssh|\.aws|\.dsh)([\\/_.-]|$)/i
  // 最松的几个词（key/env/pwd…）只在**文件名主干完全等于它**时才算敏感 ——
  // 否则 `key-notes.pdf` / `env-diff.md` 这类正常文件会被误当成凭证（独立审查项）。
  // ⚠️ 单复数都要在（审查项：把松词从正则里挪走后，只剩单数会造成
  // `secrets.txt` / `tokens.txt` / `cookies.txt` **两道闸都过**、真的会被上传）。
  const SENSITIVE_STEM = new Set(['key', 'keys', 'env', 'pwd', 'secret', 'secrets', 'token', 'tokens',
    'password', 'passwords', 'passwd', 'credential', 'credentials', 'cookie', 'cookies'])
  function extOf(p) {
    const m = baseNameOf(p).match(/\.[A-Za-z0-9]+$/)
    return m ? m[0].toLowerCase() : ''
  }
  function sniffImage(buf) {
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png'
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg'
    if (buf.length >= 6 && buf.slice(0, 6).toString('latin1') === 'GIF87a') return 'gif'
    if (buf.length >= 6 && buf.slice(0, 6).toString('latin1') === 'GIF89a') return 'gif'
    if (buf.length >= 12 && buf.slice(0, 4).toString('latin1') === 'RIFF'
      && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'webp'
    if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp'
    return ''
  }
  function looksLikePrivateKey(buf) {
    // 任何 PEM 私钥标签都拦：含 `BEGIN ENCRYPTED PRIVATE KEY`（openssl pkcs8 -topk8 的产物）
    // 与 `BEGIN SSH2 ENCRYPTED PRIVATE KEY`（审查项 指出原先只认 RSA/OPENSSH/EC/DSA/PGP）。
    return /BEGIN(?: [A-Z0-9]+)* PRIVATE KEY/.test(buf.slice(0, 4096).toString('latin1'))
  }
  function assertSafeAttachment(filePath, kind) {
    const p = String(filePath || '')
    if (!p) throw new Error('空路径，拒绝上传')
    const stem = baseNameOf(p).replace(/\.[A-Za-z0-9]+$/, '').toLowerCase()
    if (SENSITIVE_STEM.has(stem) || SENSITIVE_PATH_RE.test(p)) {
      throw new Error('疑似凭证/密钥类文件（' + baseNameOf(p) + '），按 A13 规矩不上传')
    }
    // ⚠️ A29 是**图片**规矩（授权二维码不发图、改发链接）；普通文档叫 `login-notes.md` 不该被拒
    //（独立审查项：原来对文件也套这条，理由文案还是错的）。
    if (kind === 'image' && looksLikeAuthArtifact(p)) {
      throw new Error('授权类的图（疑似二维码）按规矩不发图，请改发可点击的授权链接')
    }
    const ext = extOf(p)
    const allow = kind === 'image' ? SAFE_IMAGE_EXT : SAFE_FILE_EXT
    if (!allow.has(ext)) {
      throw new Error((kind === 'image' ? '图片' : '文件') + '扩展名不在允许清单内：'
        + (ext || '(无后缀)') + '，只允许 ' + [...allow].join('/'))
    }
    return ext
  }
  // 同一张图重复同步时别再上传一次（省额度、避免限流）：appId|path -> img_key。
  // ⚠️ 必须带 appId：`img_key` 是**按应用**作用域的，A 应用换来的 key 给 B 应用用 ⇒ invalid image keys ⇒ 整卡被拒。
  const localImageKeyCache = new Map()
  const IMAGE_KEY_CACHE_MAX = 200
  // 同一个文件只发一次（建卡/多次同步会反复走到同一段正文）：chatId|path
  const sentLocalFiles = new Set()
  const SENT_FILES_MAX = 500
  function baseNameOf(p) {
    return String(p || '').replace(/^file:\/\//i, '').split(/[\\/]/).filter(Boolean).pop() || ''
  }
  // `file://` 形式在 existsSync/readFileSync 里**永远失败**（独立审查项）⇒ 统一先归一化成真实路径。
  function localPathOf(p) {
    let s = String(p || '')
    if (/^file:\/\//i.test(s)) {
      s = s.replace(/^file:\/\//i, '')
      if (/^\/[A-Za-z]:[\\/]/.test(s)) s = s.slice(1)     // file:///C:/x ⇒ C:/x
    }
    return s
  }
  function looksLikeAuthArtifact(filePath) {
    // A29 防呆（2026-10-03 明确规矩）：授权类（二维码等）**不自动上传成图片**，
    // 应该发**可点击的授权链接**。这里挡一道，避免"规矩靠自觉"。
    return /(^|[\\/_.-])(qr|qrcode|auth|login|oauth|scan)([\\/_.-]|$)/i.test(String(filePath || ''))
  }
  async function uploadImage(bot, filePath) {
    assertSafeAttachment(filePath, 'image')
    const buf = readFileSync(localPathOf(filePath))
    if (buf.length > IMAGE_MAX_BYTES) {
      throw new Error('图片 ' + (buf.length / 1048576).toFixed(1) + 'MB 超过飞书上限 10MB')
    }
    if (!sniffImage(buf)) {
      throw new Error('按文件头判断不是有效图片，拒绝上传（防"改名成 .png 的其他文件"）')
    }
    const form = new FormData()
    form.append('image_type', 'message')
    form.append('image', new Blob([buf]), baseNameOf(filePath) || 'image.png')
    // 内部记录：上传类走 60s 宽限（大图/大文件在慢链路上合法地慢），超时抛带「超时」字样的错。
    const res = await fetchWithDeadline('https://open.feishu.cn/open-apis/im/v1/images', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + await tenantAccessToken(bot, bot.cfg.appId, bot.cfg.appSecret) },
      body: form,
    }, HTTP_UPLOAD_TIMEOUT_MS)
    const parsed = parseJson(await res.text())
    const key = parsed && parsed.data && parsed.data.image_key
    if (!(res.status >= 200 && res.status < 300) || !key) {
      throw new Error('图片上传失败：status=' + res.status + ' '
        + JSON.stringify(parsed || {}).slice(0, 180))
    }
    console.log('[fs] image uploaded: ' + baseNameOf(filePath) + ' bytes=' + buf.length + ' key=' + key)
    return key
  }
  async function uploadFile(bot, filePath, displayName) {
    const safeExt = assertSafeAttachment(filePath, 'file')
    const buf = readFileSync(localPathOf(filePath))
    if (buf.length > FILE_MAX_BYTES) {
      throw new Error('文件 ' + (buf.length / 1048576).toFixed(1) + 'MB 超过飞书上限 30MB')
    }
    if (looksLikePrivateKey(buf)) {
      throw new Error('内容疑似私钥（BEGIN … PRIVATE KEY），按 A13 规矩不上传')
    }
    // ⚠️ 类型必须跟随**真实文件**的后缀（审查项：agent 写 `[报告.exe](/path/to/a.pdf)` 时，
    // 用显示名判类型会把 pdf 发成 stream，与真实文件不符）；显示名只影响用户看到的文件名。
    const realName = baseNameOf(filePath) || ('file' + safeExt)
    const rawName = String(displayName || '').trim()
    const name = extOf(rawName) ? rawName : realName
    const ext = safeExt.replace(/^\./, '').toLowerCase()
    const FILE_TYPES = {
      pdf: 'pdf', doc: 'doc', docx: 'doc', xls: 'xls', xlsx: 'xls',
      ppt: 'ppt', pptx: 'ppt', mp4: 'mp4', opus: 'opus',
    }
    const form = new FormData()
    form.append('file_type', FILE_TYPES[ext] || 'stream')
    form.append('file_name', name)
    form.append('file', new Blob([buf]), name)
    // 内部记录：上传类走 60s 宽限（与 uploadImage 同口径）。
    const res = await fetchWithDeadline('https://open.feishu.cn/open-apis/im/v1/files', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + await tenantAccessToken(bot, bot.cfg.appId, bot.cfg.appSecret) },
      body: form,
    }, HTTP_UPLOAD_TIMEOUT_MS)
    const parsed = parseJson(await res.text())
    const key = parsed && parsed.data && parsed.data.file_key
    if (!(res.status >= 200 && res.status < 300) || !key) {
      throw new Error('文件上传失败：status=' + res.status + ' '
        + JSON.stringify(parsed || {}).slice(0, 180))
    }
    console.log('[fs] file uploaded: ' + name + ' bytes=' + buf.length + ' key=' + key)
    return key
  }
  async function sendFileMessage(bot, chatId, fileKey, note) {
    const target = chatId || bot.lastChatId || ''
    if (!target) return false
    if (note) await sendPlainText(bot, chatId, note).catch(() => { })
    const res = await httpJson(
      'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id',
      'POST',
      { 'Content-Type': 'application/json', Authorization: 'Bearer ' + await tenantAccessToken(bot, bot.cfg.appId, bot.cfg.appSecret) },
      { receive_id: target, msg_type: 'file', content: JSON.stringify({ file_key: fileKey }) },
    )
    const okSent = res.status >= 200 && res.status < 300
    console.log('[fs] file message sent chat=' + target + ' status=' + res.status + ' key=' + fileKey)
    return okSent
  }
  // 把一段文本里的**本地图片引用**换成真 `img_key`；换不掉的换成一句说明（**绝不整段丢**）
  async function inlineLocalImages(bot, text) {
    const src = String(text == null ? '' : text)
    const matches = [...src.matchAll(LOCAL_IMAGE_RE)]
    if (!matches.length) return { text: src, uploaded: 0, reused: 0, failures: [] }
    let out = src
    const failures = []
    let uploaded = 0
    let reused = 0
    const cachePrefix = String((bot && bot.cfg && bot.cfg.appId) || '') + '|'
    for (const m of matches) {
      try {
        // 键里带**内容身份**（大小+修改时间）：同一路径的图被重画后必须重新上传，
        // 否则卡上会一直显示**旧图**（审查项）。
        let cacheKey = cachePrefix + m[2]
        try {
          const st = statSync(m[2])
          cacheKey += '|' + st.size + '|' + Math.round(st.mtimeMs)
        } catch { /* 读不到 stat 就退化成裸路径（照旧缓存） */ }
        let key = localImageKeyCache.get(cacheKey)
        if (key) {
          reused += 1
        } else {
          key = await uploadImage(bot, m[2])
          localImageKeyCache.set(cacheKey, key)
          if (localImageKeyCache.size > IMAGE_KEY_CACHE_MAX) {
            localImageKeyCache.delete(localImageKeyCache.keys().next().value)
          }
          uploaded += 1
        }
        out = out.replace(m[0], '![' + m[1] + '](' + key + ')')
      } catch (error) {
        const why = String(error && error.message || error)
        failures.push(why)
        out = out.replace(m[0], '（图片未发送：' + why + '）')
      }
    }
    return { text: out, uploaded, reused, failures }
  }
  // **通用递归遍历**：对每个含字符串 `content` 的节点调用 `fn`（对象只访问一次，防环）。
  // 为什么必须递归：笔记/字段/工具面板可能被包在 column_set / collapsible_panel / div.fields 里，
  // 浅层遍历会漏（A29 真机事故 + 独立审查项 两次栽在同一处）。
  function hasLocalAttachment(text) {
    const s = String(text || '')
    // ⚠️ 带 g 的正则 `.test()` 会**把 lastIndex 推到匹配末尾**，而 `matchAll` 会**继承当前 lastIndex**
    // ⇒ 若不复位，后面 inlineLocalImages 会从中间开始扫、**漏掉前面的图片引用**（原样进卡 ⇒ 整卡被拒）。
    // 独立审查 HIGH：这是一条"平时看不出来、排序一变就炸"的潜伏 bug。
    LOCAL_IMAGE_RE.lastIndex = 0
    const imageHit = LOCAL_IMAGE_RE.test(s)
    LOCAL_IMAGE_RE.lastIndex = 0
    if (imageHit) return true
    LOCAL_FILE_RE.lastIndex = 0
    const fileHit = LOCAL_FILE_RE.test(s)
    LOCAL_FILE_RE.lastIndex = 0
    return fileHit
  }
  // 本地**文件**链接 ⇒ 上传换 `file_key` ⇒ 作为**文件消息**发出（卡面只留一句"已发送"）。
  // 路径不存在 ⇒ **原样不动**（正常超链接 `[文档](/docs/x.md)` 不能被误改成"发送失败"）。
  // 同一 (chat,path) 只发一次：卡会反复同步，否则会重复发同一份文件。
  async function sendLocalFiles(bot, chatId, text) {
    const src = String(text == null ? '' : text)
    LOCAL_FILE_RE.lastIndex = 0
    const matches = [...src.matchAll(LOCAL_FILE_RE)]
    if (!matches.length) return { text: src, sent: 0, failures: [], skipped: 0 }
    let out = src
    const failures = []
    let sent = 0
    let skipped = 0
    for (const m of matches) {
      const target = localPathOf(m[2])
      const label = String(m[1] || '').trim() || baseNameOf(target)
      if (!existsSync(target)) { skipped += 1; continue }
      // ⚠️ 键里要带**文件身份**（大小+修改时间）：否则同一路径的文件**内容更新后**会被永久
      // 当成"已发过"而不再送达（审查项）。同一份文件在多次卡同步中仍只发一次。
      // ⚠️ 2026-10-05：键里**还要带 appId** —— 7 个 bot 收进 1 个进程后这条 Set 是实例级的，
      //   同一群里 A、B 两个 bot 发同一个文件时，B 会被判"已发过"而**不发**（多 bot 单实例串扰第二类）。
      let dedupeKey = String((bot && bot.cfg && bot.cfg.appId) || '') + '|' + String(chatId || '') + '|' + target
      try {
        const st = statSync(target)
        dedupeKey += '|' + st.size + '|' + Math.round(st.mtimeMs)
      } catch { /* 读不到 stat 就退化成裸路径 */ }
      if (sentLocalFiles.has(dedupeKey)) {
        out = out.replace(m[0], '（文件已发送：' + label + '）')
        continue
      }
      try {
        const key = await uploadFile(bot, target, label)
        const okSent = await sendFileMessage(bot, chatId, key, '')
        if (!okSent) throw new Error('文件消息发送失败')
        sentLocalFiles.add(dedupeKey)
        if (sentLocalFiles.size > SENT_FILES_MAX) {
          sentLocalFiles.delete(sentLocalFiles.values().next().value)
        }
        out = out.replace(m[0], '（文件已发送：' + label + '）')
        sent += 1
      } catch (error) {
        const why = String(error && error.message || error)
        failures.push(why)
        out = out.replace(m[0], '（文件未发送：' + why + '）')
      }
    }
    return { text: out, sent, failures, skipped }
  }
  async function inlinePayloadImages(bot, payload, chatId) {
    const holders = []
    walkContentHolders(payload, (h) => { if (hasLocalAttachment(h.content)) holders.push(h) })
    const failures = []
    let uploaded = 0
    let reused = 0
    let filesSent = 0
    for (const holder of holders) {
      const res = await inlineLocalImages(bot, holder.content)
      holder.content = res.text
      uploaded += res.uploaded
      reused += res.reused
      failures.push(...res.failures)
      const files = await sendLocalFiles(bot, chatId, holder.content)
      holder.content = files.text
      filesSent += files.sent
      failures.push(...files.failures)
    }
    if (uploaded || reused || filesSent || failures.length) {
      console.log('[fs] inline attachments: images=' + uploaded + ' reused=' + reused
        + ' files=' + filesSent + ' failed=' + failures.length
        + (failures.length ? ' first=' + failures[0].slice(0, 120) : ''))
    }
    return { payload, failures }
  }

  // ---- F · 卡片失败的**统一出口**（2026-10-03，维护者：报错必须让用户看见、**Agent 收到**）----
  // 判重：同一会话 + 同一类原因，**2 分钟窗口内只发一次**（复用 CONCLUSION_DEDUPE 的口径）；
  //       "卡坏了" 优先于 "没动静"（stall 那条是独立机制，两者同命中时只发这条）。
  const FAILURE_NOTICE_WINDOW_MS = 120000
  function notifyCardFailure(bot, chatId, info) {
    try {
      const reason = String((info && info.reason) || '卡片发送失败')
      const klass = classifyCardFailure(reason)
      const codeMatch = reason.match(/"code"\s*:\s*(\d+)/) || reason.match(/\bcode[=: ]+(\d+)/i)
      const code = String((info && info.code) || (codeMatch ? codeMatch[1] : ''))
      const key = String(chatId || '-') + '|' + klass
      const seen = failureNotices()
      const nowMs = Date.now()
      // 审查项：这个 Map 从不清理 ⇒ 进程活久了会随会话数无界增长；顺手淘汰过期项。
      for (const [k, t] of seen) {
        if (nowMs - Number(t || 0) > FAILURE_NOTICE_WINDOW_MS) seen.delete(k)
      }
      if (nowMs - Number(seen.get(key) || 0) < FAILURE_NOTICE_WINDOW_MS) return
      seen.set(key, Date.now())
      const words = failureWordings(klass)
      // 0.7.9（2026-10-03 P5）：**toolarge（11310 表格/元素超限）不再发用户可见的失败提示** ——
      //   正文已经在 syncCard 的 rescue 路径里用纯文本送达（那条是必要的），再叠一条"卡片发送失败"
      //   就变成"通知 + 抢救 + 换卡"三连 ⇒ 用户看到的就是"卡片乱发"（BA 回合实证 web.log 79605-79619）。
      //   Agent 侧的系统回执（下面 note）保留 —— 它不占用户版面，但能让模型知道输出没送达。
      if (klass === 'toolarge') {
        console.log('[fs] card failure notice skipped (toolarge, body already rescued) chat=' + chatId)
        void rotateLiveCardForChat(chatId, SIDE_NOTICE_OLD)
      } else {
        const tip = '⚠️ **卡片发送失败**（' + klass + '）' + (code ? '｜飞书 code=' + code : '') + '\n'
          + '原因：' + reason.slice(0, 220) + '\n'
          + words.tip
        // P2（审查项）：同样**等提示发出去之后**再换卡（顺序不保证 = 新卡落到提示上方）
        void sendPlainText(bot, chatId, tip)
          .catch(() => {})
          .then(() => rotateLiveCardForChat(chatId, SIDE_NOTICE_OLD))
        // 0.7.9 P5d：这条日志**只在真的发了提示时**打印 —— 否则日志与事实相反
        //（跳过分支持续打印 sent，会让日后审计误判"提示已发"，也让"留痕可判定"失效）。
        console.log('[fs] card failure notice sent chat=' + chatId + ' kind=' + klass
          + (code ? ' code=' + code : ''))
      }
      // ② 让 **Agent 也收到**（复用入站通道注入系统提示；下一次推理必然看到）
      // 🔴 缺陷 E（0.8.19 施工段③，L1 复核 b563544 时点出的存量）：合成号必须**每轮唯一**。
      //   入站去重键＝`appId|message_id`（inboundKey／isDuplicateInbound 两个函数），而旧写法只拼
      //   `Date.now()` 的 36 进制 ⇒ **同一毫秒内两个不同 chat 各自失败**时两条注入拿到同一个 id，第二条被
      //   当重投静默丢弃——那个 chat 的 Agent 就此不知道「自己上一步的输出没送达」。这恰好是体积风暴下的
      //   形态（多会话同时被拒），不是假想。加**按 bot 计数**的自增序号（与去重键同维度：键含 appId ⇒ 一个
      //   appId 一个 bot 对象，跨 bot 同毫秒也不算撞），id 形如 `cardfail-<ms36>-<seq36>`；另打一行 `cardfail
      //   note inject queued` 当可观测锚——写 queued 不写 injected，因为 handleInbound 首行缺 chat_id 会 return。
      const cardfailSeq = ((bot._cardfailSeq = (bot._cardfailSeq || 0) + 1)).toString(36)
      const injectId = 'cardfail-' + nowMs.toString(36) + '-' + cardfailSeq
      const note = '（系统提示：你上一步的**输出没有送达用户** —— 卡片被飞书拒了（' + klass
        + (code ? '，code ' + code : '') + '）。'
        + words.note + '）'
      console.log('[fs] cardfail note inject queued chat=' + chatId + ' id=' + injectId)
      void handleInbound(bot, {
        message_id: injectId,
        message_type: 'text',
        chat_id: chatId,
        _internal: true,   // 审查项：内部系统提示**不是**用户在回答提问卡
        content: JSON.stringify({ text: note }),
      }).catch(() => {})
    } catch (error) {
      console.log('[fs] card failure notice failed: ' + String(error && error.message || error))
    }
  }

  // ---- P1-5 · 发卡前的"清洗"（2026-10-03）--------------------------------------
  // 位置：**接在既有降级链之后**（表格降级 `demoteOverflowTables` → 长文切块 `chunkText` → 这里），
  //       不新开一条链 —— 否则两套降级逻辑会互相打架（查重结论）。
  // 范围：**只治已知会让飞书整卡被拒 / 把标签原文漏给用户的写法**，不做通用重写
  //（避免"清洗过头"把正常内容吃掉；真出问题还能靠 F 的失败出口兜住）。
  function sanitizeCardElements(elements, bot, chatId) {
    let touched = 0
    // **递归**（复用 walkContentHolders）：旧实现只看顶层 + el.text/el.fields，
    // 而 agent 正文常常在 collapsible_panel / column_set 里 ⇒ 恰好漏掉要治的内容，
    // 非法标签照样进飞书、照样**整张卡被拒**（独立审查项）。
    for (const el of elements || []) {
      if (!el || typeof el !== 'object') continue
      walkContentHolders(el, (h) => {
        let after = sanitizeMarkdownForFeishu(h.content)
        // P1-3（0.8.0 互认）：流式卡也走出站 @（收口点与清洗同一处）。
        // 展开是**幂等纯函数**、不回写 card.blocks ⇒ 每帧重组装不会累积（用例 76 水位口径不动）。
        if (bot && after.indexOf('@') >= 0) after = expandAtTokens(bot, chatId, after)
        if (after !== h.content) { h.content = after; touched += 1 }
      })
    }
    if (touched) console.log('[fs] sanitized for feishu: ' + touched + ' field(s)')
    return elements
  }

  // Serialized, rate-limited, backoff'd, breakered card sync.
  // 0.7.17（两模式）：mode 判定 —— **群一律 stable**（2030：共享的屏不按人变）；
  // 私聊按 bot 配置（cfg.mode **热读 ≤500ms** —— ensureHelpers 每个 DRAIN_INTERVAL tick 都
  // 无条件 `bot.cfg = cfg`，CONFIG_REFRESH_MS=10s 只 gate helper 拉起；缺省 full ＝ 与 0.7.16 逐字一致）。
  // 一期按 bot；NODE1 身份表就绪后升二期按人（open_id → 人，跨 bot 统一）。
  function resolveCardMode(bot, chatId) {
    const kinds = bot && bot.chatKinds
    if (kinds && kinds.get(chatId) === 'group') return 'stable'
    const m = bot && bot.cfg ? String(bot.cfg.mode || '').toLowerCase() : ''
    return m === 'stable' ? 'stable' : 'full'
  }
  // 0.7.22（独立审查 HIGH 根因）：**退避到点后必须有人再推**。
  //   旧实现把 `retryUntil` 记在卡上就没有下文了 —— 于是"失败一次 → 进入退避 → 之后所有推送
  //   （含封口／降级这类 force 推送，见上面 retryUntil 入口闸）全被静默吞掉"⇒ 这一轮的最终内容
  //   永远停在内存里，用户那边就是"卡片不动了"（用例 82 复现的正是这条路径）。
  //   只挂本代的定时器：dispose 时全部清掉 —— 新实例靠托孤队列自己续推，两边都推会发两次。
  //   不挂的三种情况：① 没有 token（建卡失败；重复建卡会留孤儿卡，兜底另有纯文本路径）；
  //   ② circuitOpen（熔断的语义就是"别再推了"，且失败说明已发给用户）；
  //   ③ rescued（整卡正文已用纯文本救回，再推同一份被拒载荷＝同样内容发两次）。
  const cardRetryTimers = new Map()   // message_id -> 退避到点自重推的定时器
  function scheduleCardRetry(bot, chatId, card) {
    if (!card || !card.token || card.circuitOpen || card.rescued || isGenerationDisposed()) return
    if (!(Number(card.retryUntil || 0) > 0)) return
    const key = String(card.token)
    const prev = cardRetryTimers.get(key)
    if (prev) clearTimeout(prev)
    const delay = Math.max(0, Number(card.retryUntil || 0) - Date.now())
    cardRetryTimers.set(key, setTimeout(() => {
      cardRetryTimers.delete(key)
      // 期间只要有推送成功，syncCard 就把 retryUntil 归零 ⇒ 这张卡已经健康，不必再补推。
      if (!(Number(card.retryUntil || 0) > 0) || card.circuitOpen || card.rescued || isGenerationDisposed()) return
      console.log('[fs] retrying deferred card sync chat=' + chatId + ' card=' + key.slice(-8))
      void syncCard(bot, chatId, card, true).catch(() => { })
    }, delay + 50))
  }

  function syncCard(bot, chatId, card, force) {
    // 0.7.14（TASK v3 §4 / H3）：**本代已 dispose ⇒ 本代（旧实例）不许再推任何卡**。
    // 0.7.16（审查项）：判据改**代际旗** —— 按对象登记拦不住 dispose 后本代新建的卡；
    //   旗拦本代一切推送，新代 apply 是新闭包、旗=false ⇒ 接管/续卡照常。留痕不抛错。
    if (card && isGenerationDisposed()) {
      console.log('[fs] card sync skipped: generation disposed (interrupted card left for new instance)')
      // 0.7.21（HIGH-2）：**拦下不等于丢掉**。这一轮的收尾只剩这一次推送没发出去，
      // 把它托付给活着的实例补发，否则这张卡就永远停在收尾前的样子（维护者 报的"重载后卡片不更新"）。
      relayCardPush(card, chatId, bot)
      return card.queue
    }
    if (!card || !bot || card.circuitOpen) {
      if (card && card.circuitOpen) console.log('[fs] card sync skipped: circuitOpen (failCount=' + card.failCount + ')')
      return card.queue
    }
    // 建卡失败过就**不再重复建卡**：15s 超时被 abort 时飞书侧可能已经建成功，
    // 再发一次就会留下一张永远不再更新的孤儿卡（用户看到两张内容相同的卡）。
    if (!card.token && card.createFailed) {
      console.log('[fs] card sync skipped: createFailed (no token)')
      return card.queue
    }
    // 0.7.17（两模式）：每次推送前重解析一次（cfg 热读 ⇒ 改模式 10 秒内对新推送生效）。
    card.mode = resolveCardMode(bot, chatId)
    const now = Date.now()
    // 0.7.21（独立审查 MEDIUM）：`force`（封口/换卡/补发这类"最后一次机会"的推送）过去会被
    //   退避窗口**静默吞掉** —— 一旦这张卡刚失败过，收尾就再也不有人推（真孤儿卡）。
    //   不改退避策略（那是防刷屏的），但必须留痕，否则排查时看不出"为什么没推"。
    if (now < card.retryUntil) {
      if (force) {
        console.log('[fs] forced card sync deferred by retryUntil (in '
          + (card.retryUntil - now) + 'ms): card=' + String(card.token || '-').slice(-8))
      }
      return card.queue
    }
    if (card.token && !force && now - card.lastSyncAt < CARD_MIN_INTERVAL) return card.queue
    card.queue = card.queue.catch(() => {}).then(async () => {
      // 队列**内部**再检查一次：syncCard 会被多处几乎同时调用（建卡时 force、watcher、
      // seal），它们在入口检查时 createFailed 还是 false → 都排进队列 → 串行执行时各自 create。
      // 队列内检查才能保证"建卡只成功/尝试一次"（2026-09-15 smoke 实测：入口检查漏掉 3 次 create）。
      if (!card.token && card.createFailed) return
      // 0.7.16（审查 LOW）：入口检查在 dispose **之前**通过、任务体在 dispose **之后**才执行的窗口 ——
      // 队列内复检代际旗（与上面 createFailed 的队列内复检同一先例），否则已入队的 PATCH 仍会推出去。
      if (isGenerationDisposed()) {
        console.log('[fs] card sync skipped inside queue: generation disposed')
        relayCardPush(card, chatId, bot)   // 同上：入队后才轮到执行才被拦 ⇒ 一样要托孤
        return
      }
      // 0.7.21（MEDIUM）：先记下"这次载荷覆盖到哪条内容"—— 成功后把它写成水位（见下面 lastPushedAt）。
      const deliveredWatermark = Number(card.lastScannedAt || 0)
      const payload = buildCardPayload(card, bot, chatId)
      // G：把 markdown 里的**本地图片引用**换成真 `img_key`（飞书只认 key，本地路径会**整卡被拒**）
      try {
        await inlinePayloadImages(bot, payload, chatId)
      } catch (error) {
        console.log('[fs] inline images failed: ' + String(error && error.message || error))
      }
      // 内部记录（2026-10-18 在 配套改动 拍方案 1）：字节护栏改量**将要发出的完整载荷**，判定挪到发送前一刻。
      //   旧尺子量的是 card.blocks —— 工具块只存 toolIds、不含文本，工具行要到渲染才生成，
      //   实测插桩 490 帧里 489 帧真实载荷比护栏值大（最大差 21 KB；生产形态工具面板可达 223 KB，
      //   见本文件 CARD_ROTATE_BYTES 上方那条实测记录）⇒ 护栏放行、飞书却整卡拒收。
      //   这里按「发出即所量」判：超限就不发，改走换卡（旧卡留指路语、新卡从游标接续）。
      const guard = measurePayloadBytes(payload)
      const payloadBytes = guard.bytes
      if (!guard.ok) {
        // 🔴 量不出来＝这帧**完全没过硬顶**，而旧写法把 0 当成「没超限」直接放行＝fail-open：
        //   payload 里一旦有 stringify 会抛的东西（BigInt／循环引用），护栏整条静默失效。
        //   真发出去的那次 send 自己也要 stringify，多半同样失败 ⇒ 选择不发＋响亮留痕
        //   （2026-10-04「宁可误杀不放过」同口径），不把没量过的字节推给飞书。
        console.log('[fs] payload size guard: measure failed ⇒ 本帧不推送（fail-closed）'
          + ' card=' + String(card.token || '-').slice(-8) + ' err=' + guard.error)
        return
      }
      if (payloadBytes > CARD_SEND_MAX_BYTES) {
        const tail = String(card.token || '-').slice(-8)
        if (force) {
          // force 不得绕过飞书实测 PATCH 墙：超硬顶就不发卡，明确尝试既有纯文本救援。
          if (payloadBytes > CARD_SEND_FORCE_MAX_BYTES) {
            const rescueText = payloadPlainText(payload)
            console.log('[fs] payload size guard: forced push blocked bytes=' + payloadBytes
              + ' hard_limit=' + CARD_SEND_FORCE_MAX_BYTES + ' card=' + tail + '; plain-text rescue attempted')
            if (rescueText && !card.rescued) {
              card.rescued = true
              await rescueCardBody(bot, chatId, rescueText)
            }
            return
          }
          console.log('[fs] payload size guard: forced push within hard limit bytes=' + payloadBytes
            + ' soft_limit=' + CARD_SEND_MAX_BYTES + ' hard_limit=' + CARD_SEND_FORCE_MAX_BYTES
            + ' card=' + tail)
        } else if (card.status === 'sealed' || card.status === 'error') {
          // 换卡处置 stop() 时会撤掉回调，此时旧卡队列里还排着更早入队的非 force 任务：
          //   把超限帧推给一张**不再更新**的封口卡，只会换来拒收＋失败计数噪声，内容也早已由新卡接续。
          console.log('[fs] payload size guard: stale oversized push dropped (card ' + card.status
            + ') bytes=' + payloadBytes + ' card=' + tail)
          return
        } else if (typeof card.onSizeBudget === 'function') {
          // 5 秒去抖：换卡处置若一时没接上（熔断/额度已满会静默 return），别让每 300ms 的推送各喊一次
          const lastFire = Number(card.sizeGuardAt || 0)
          card.sizeGuardAt = Date.now()
          console.log('[fs] payload size guard: rotate instead of send bytes=' + payloadBytes
            + ' limit=' + CARD_SEND_MAX_BYTES + ' blocks=' + card.blocks.length + ' card=' + tail)
          if (Date.now() - lastFire > 5000) {
            try { card.onSizeBudget('size') } catch (error) {
              console.log('[fs] payload size guard rotate failed: ' + String(error && error.message || error))
            }
          }
          return
        } else {
          console.log('[fs] payload size guard: no rotation handler on this card, sending anyway bytes='
            + payloadBytes + ' card=' + tail)
        }
      }
      // F：留一份"纯文本版"，卡片被拒时用它抢救正文（sendPlainText 内部还会再剥一次非法片段）
      const rescueText = payloadPlainText(payload)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error('card request timed out')), CARD_TIMEOUT)
      const wasPatch = Boolean(card.token)
      try {
        if (wasPatch) {
          await updateInteractive(bot, card.token, payload, controller.signal)
        } else {
          const messageId = await sendInteractive(bot, chatId, payload, controller.signal)
          // 必须校验返回值：旧实现把 undefined 也写进 token → token 恒空 → 每次 sync 再建一张卡
          if (!messageId || typeof messageId !== 'string') {
            throw new Error('create card returned no message_id')
          }
          card.token = messageId
          // 改造⑤：登记卡片 message_id → 摘要（真正的摘要在下面统一刷新，见 cardLabel 注释）
          try { rememberMessage(messageId, cardLabel(card)) } catch {}
          // 2026-09-27：建卡时留痕 message_id ＋ 载荷指纹（事后可比对两张卡是否同内容）
          try {
            const els = (payload && payload.body && payload.body.elements) || []
            console.log('[fs] card created chat=' + chatId + ' msg=' + messageId
              + ' elements=' + els.length + ' payload_hash=' + shortHash(JSON.stringify(payload)))
          } catch {}
        }
        card.lastSyncAt = Date.now()
        // 0.7.20：这次推送**成功落达** ⇒ 记录"内容已推到哪儿"。
        // 0.7.21（独立审查 MEDIUM）：这里记的**不是时刻而是水位** —— 取"载荷组装那一刻"的
        //   lastScannedAt。原先两处都取 `Date.now()`，于是「推送进行中（T0 起）→ 期间扫进新内容
        //   （T1）→ 推送在 T2>T1 才成功」会把 T1 的内容一起算成"已送达"，而那次载荷里根本没有它
        //   ⇒ 热重载接管时判定 unpushed=false，欠的那一次就永远不补了。
        card.lastPushedAt = deliveredWatermark
        // 引用透传（改造⑤）：卡片内容随回合推进才成形（建卡那刻只有「正在工作中…」）
        // ⇒ **每次成功同步都重取摘要**，维护者 引用时才看得到"引的是哪张、说了什么"。
        // 真机实证：只登记建卡那一刻 → 引用回来的是「bot 的回复卡片：正在工作中…」。
        if (card.token) { try { rememberMessage(card.token, cardLabel(card)) } catch {} }
        // 只有**成功的 PATCH** 才清零失败计数：create 成功不代表这张卡健康，
        // 否则"建卡成功→PATCH 失败→计数归零"会绕过熔断（与 Hermes 侧同型缺陷）。
        if (wasPatch) card.failCount = 0
        card.retryUntil = 0
        // 2026-09-16 修复（维护者：卡片看不到中间过程、只等到最后一条）：
        // createFailed / circuitOpen 原本**只置位、没有任何复位** → 一次瞬时故障就把整张卡
        // 永久打进"静默跳过"状态：之后 buildCardPayload 照常跑、但一次都不再发出去
        // （日志特征：card created=0 / card reply delivered=0，且**无任何报错**）。
        // 现在：任何一次成功（create 或 PATCH）= 链路是通的 → 复位。
        card.circuitOpen = false
        if (card.token) card.createFailed = false
      } catch (error) {
        const message = String(error && error.message || error)
        // 0.7.22（清单#2）：**自我拦截不计入熔断** —— 请求在飞期间本代被 dispose（热重载），
        //   连接是自家撤的，不是链路坏。旧实现照样 `failCount += 1`，几次连续热重载就把这张
        //   会被后续自动轮复用的卡打进 circuitOpen ⇒ 连累后面好几轮都开不出结论卡（真机日志实证）。
        //   现在：不计数、不置 createFailed，直接把这一次推送托付给活着的实例。
        if (isGenerationDisposed()) {
          console.log('[fs] card failure ignored (generation disposed mid-flight), handing to next generation: ' + message)
          relayCardPush(card, chatId, bot)
          return
        }
        card.failCount += 1
        const klass = classifyCardFailure(message)
        // 0.8.29：记下"这张卡是被元素/体积上限整卡拒掉的"——换卡那一刻老卡要写清原因，
        //   读者才知道自己看到的是一张**被截断**的卡，而不是内容本来就到此为止。
        if (klass === 'toolarge') card.failedTooLarge = true
        if (!wasPatch) card.createFailed = true   // 建卡失败 → 放弃该卡，交给兜底纯文本
        const delay = CARD_RETRY_BASE * 2 ** (card.failCount - 1)
        if (card.failCount >= CARD_MAX_FAILURES) {
          card.circuitOpen = true
          console.log('[fs] card circuit opened chat=' + chatId + ': ' + message)
        } else {
          card.retryUntil = Date.now() + delay
          console.log('[fs] card sync failed chat=' + chatId + ' fail=' + card.failCount
            + ' retry=' + delay + 'ms: ' + message)
        }
        // ---- F（2026-10-03）：失败**不再静默** --------------------------------------
        // ① 内容被拒（230099 类）：**先把正文救回来** —— 摘掉发不出去的片段后重发纯文本。
        //    这一步是"用户那边突然什么都不动了"的直接解药（旧实现让兜底也带着非法片段再挂一次）。
        if ((klass === 'rejected' || klass === 'toolarge') && rescueText && !card.rescued) {
          card.rescued = true
          void rescueCardBody(bot, chatId, rescueText)
            .then(() => { console.log('[fs] card body rescued chat=' + chatId) })
            .catch(() => { })
        }
        // 0.7.22（独立审查 HIGH 根因）：退避不是"记在卡上"就完了 —— 挂一个到点自推的定时器，
        //   否则这张卡此后每一次推送（含封口/降级）都会被 retryUntil 入口闸吞掉，内容静默丢失。
        //   放在 rescue 之后：已用纯文本救回正文的（rescued 本次置位）不再补推，免得发两次。
        scheduleCardRetry(bot, chatId, card)
        // ② 统一出口：用户看得见的说明 + **Agent 收得到的回执**（判重窗口内只发一次）。
        if (klass === 'rejected' || klass === 'toolarge' || card.failCount >= CARD_MAX_FAILURES) {
          notifyCardFailure(bot, chatId, { reason: message })
        }
      } finally {
        clearTimeout(timer)
      }
    })
    return card.queue
  }

  // Session event log accessor — DSH version compatibility.
  // 0.1.0-rc.5 (公开版，本机在跑的那版) 暴露的是 `session.events`（数组，下标=seq）；
  // 更晚的 0.1.2-rc.1 把它废弃成 `session.snapshotEvents()`。2026-09-08 那次"为 0.1.2 适配"
  // 把调用点硬编码成了后者 → 在 0.1.0-rc.5 上入站消息一进 runTurn 就抛
  // `TypeError: session.snapshotEvents is not a function`，飞书里表现为"发消息没回复"。
  // 两个版本都读一遍：有 snapshotEvents 就用，没有就退回 events。
  function scanCard(agent, card, eventsArg) {
    // eventsArg：watcher 每轮已经取过快照就直接复用（审查项：热路径不要取两次）
    const events = eventsArg || sessionEvents(agent.session)
    const from = Number.isFinite(card.cursor) ? card.cursor : 0
    let changed = false
    for (let i = from; i < events.length; i++) {
      const event = events[i]
      if (!event || !event.data) continue
      if (event.type === 'plan/mode') {
        // H：计划模式开关落成会话事件 ⇒ 状态栏据此显示「📋 计划模式」（不猜、不额外请求）
        const want = Boolean(event.data && event.data.active)
        if (card.planActive !== want) { card.planActive = want; changed = true }
      } else if (event.type === 'assistant/message') {
        const spoken = extractProcessText(event.data.message)
        if (spoken) {
          appendNote(card, spoken, event.seq)
          changed = true
        }
      } else if (event.type === 'tool/call' && event.data.callId) {
        const id = String(event.data.callId)
        if (!card.tools.has(id)) {
          card.tools.set(id, {
            name: String(event.data.name || 'tool'),
            args: String(event.data.arguments || ''),
            status: 'running',
          })
          // 看门狗判据：有工具在跑 ⇒ 静默属于"正常等工具"，不是"上游没回包"
          card.pendingTools = Number(card.pendingTools || 0) + 1
          card.idleKind = ''
          appendTool(card, id)
          changed = true
        }
      } else if (event.type === 'tool/result' && event.data.message) {
        const id = event.data.message.source && event.data.message.source.callId
        if (id) {
          const tool = card.tools.get(String(id))
          if (tool) {
            if (tool.status === 'running') card.pendingTools = Math.max(0, Number(card.pendingTools || 0) - 1)
            const block = event.data.message.content && event.data.message.content[0]
            // 🔴 内部记录 实流取证（2026-10-16 staging 真实事件钉死）：harness 把失败标记写在**消息层**
            //    event.data.message.isError，content[0] 块里没有 isError 字段——旧判据只看 block.isError
            //    ⇒ 真实工具失败全被记成 completed，G3 旁路一个字节都不投（静默漏报，正是本单要治的病）。
            //    两处任一为 true 即判失败，兼容未来标记下放回块形态。
            const failed = event.data.message.isError === true || (block && block.isError === true)
            tool.status = failed ? 'failed' : 'completed'
            if (tool.status === 'failed') {
              tool.error = toolResultText(event.data.message)
                || (event.data.error && event.data.error.code ? 'code ' + event.data.error.code : '失败')
              // G3 员工会话失败旁路上报（内部记录）：先在扫描处做精确 workspace 门禁；
              // reportG3Failure() 仍会重复门禁，防止未来出现绕过扫描器的直接调用。
              const cwd = agent && agent.session && agent.session.header && agent.session.header.cwd
              if (isG3OkrWorkspace({ env: process.env, cwd })) reportG3Failure(agent, tool)
            } else {
              // G3 恢复钩子（内部记录 第⑦层）：同 workspace+工具此前有已投递失败（30 分钟窗内）
              // ⇒ 本次成功即自然上报恢复。门禁与失败侧同源（外层精确门禁＋decide 内二道门禁）；
              // 无失败登记时 decideG3RecoveryReport 返回 null，本分支零副作用。
              const cwd = agent && agent.session && agent.session.header && agent.session.header.cwd
              if (isG3OkrWorkspace({ env: process.env, cwd })) reportG3Recovery(agent, tool)
            }
            changed = true
          }
        }
      }
    }
    card.cursor = events.length
    // 0.7.20：内容**进卡**的时刻（与"推出去"的时刻配对，见 lastPushedAt）。
    //   热重载接管时要靠这两个时刻判断"上一代攒在内存里的内容推没推出去"——
    //   不看这个的话，要么漏推（维护者 报的"重载后卡片不更新"），要么每次重载无脑重推（=重复）。
    if (changed) card.lastScannedAt = Date.now()
    return changed
  }

  return {
    // tables
    countMarkdownTables, demoteTablesInText, countPayloadTables, demoteOverflowTables, cardTableCount,
    // status / goal / context
    goalSnapshot, modeLabelFor, statusTextFor, contextSnapshot, goalFooterElements, currentModelOf,
    pruneRecentTurnCards, rememberRecentTurnCard, shortHash, findActiveCardForChat,
    // message index
    messageIndexPath, flushMessageIndex, scheduleMessageIndexFlush, loadMessageIndex,
    rememberMessage, quoteHintFor, logQuoteState,
    // outbound card HTTP
    sendInteractive, updateInteractive, stripUnsendable, dedupeDeliveredReplyCard,
    sendPlainText, rescueCardBody, buildCardPayload,
    // attachments
    extOf, sniffImage, looksLikePrivateKey, assertSafeAttachment, baseNameOf, localPathOf,
    looksLikeAuthArtifact, uploadImage, uploadFile, sendFileMessage, inlineLocalImages,
    hasLocalAttachment, sendLocalFiles, inlinePayloadImages,
    // failure exit / sanitize / sync / scan
    notifyCardFailure, sanitizeCardElements, resolveCardMode, scheduleCardRetry, syncCard, scanCard,
    cardRetryTimers,
    recentMessages,
    DSH_IDLE_NOTICE_MIN, DSH_STALL_NOTICE_MIN, DSH_TOOL_NOTICE_MIN, DSH_NOTICE_REPEAT_MS,
    DSH_STALL_NOTICE_MAX, CARD_ORPHAN_SEAL_MS,
    AUTO_CARD_REUSE_MS, CARD_ARCHIVE_TTL_MS, recentTurnCards,
  }
}
