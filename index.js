// dsh-feishucard — host plugin (node half), self-developed.
// Bridges Feishu (Lark) chats with dedicated per-chat DeepSeek Harness agent
// sessions via the official SDK long connection (helper.cjs subprocess per
// bot), with /new /switch /list /help commands, a typing reaction, and a
// streaming reply card: one card per turn, PATCH-updated as the agent works
// (inline agent notes + collapsible tool-call panels), sealed with the final
// reply. Reliability: serialized sync queue, rate-limit coalescing,
// exponential backoff, circuit breaker, and a plain-text fallback when the
// card pipeline dies.
//
// Config: ~/.dsh-feishucard/feishu.config.json  ({ bots: [...] }).
// State:  ~/.dsh-feishucard/state-<appId>.json  (per-bot chat/session map).
// A one-time migration copies a legacy config from ~/.cc-connect if present.
//
// 生效链路（2026-11-16 实测，别再按老结论"必须重启"办事）：
//   宿主 HMR 的 root 只监听**源码目录**，而运行时加载的是 profile 里的**实体副本**
//   （pnpm 对 file: 依赖做真目录拷贝）⇒ 改源码的文件事件映射不到任何已加载模块，等于空转。
//   正解是触发一次 **profile 重新组合**：改一行 cordis.patch.yml 注释即可，
//   重组时 HMR 会替换"profile 目录下磁盘文件已变"的插件（宿主导读原话：不要求通过 root 监听源码）。
//   `npm run sync` 已内置这一步（改 # hmr-sync-trigger 标记行触发），所以标准流＝改码 → sync → 生效。

import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, statSync, writeFileSync,
  chmodSync, unlinkSync,
} from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
// ── D5（P1.5 身份注入 · 按人判）：内核（可独立单测，见 identity-inject.mjs --selftest）──────
//    规格：NODE1 v3 §2.5 ＋ `P1.5-身份注入-按人判-施工任务书-v1.md` D5（归属：HOME）
import {
  TurnIdentityStore, applyActorToArguments, decideAction, makeResolver, pickMapPath, localMapPath,
  IDENTITY_KEYS, GUARDOFF_IDENTITY_KEYS, identityArgKeys,
  sanitizeSelfReported, verifiedIdField,
  identityCtx, identityMapPath, identityGuardOn,
  __turnIdentity,
} from './identity-inject.mjs'
// 空回复自愈的「上一会话交接摘要」构造器（2026-11-05 · 桥自愈-上下文交接）。
// 纯逻辑、零依赖，自测：`node selftest-heal-handoff-20261105.mjs`。
// 🔴 为什么必须注入正文：会话内容在 ~/.dsh/sessions/**.v4.jsonl.zstd 里是多条 zstd 帧拼接，
//    Node 自带 zstdDecompressSync 只解首帧 ⇒ 光给新会话一个旧 id，它读不到那个 id 的内容。
import { buildHealHandoff } from './heal-handoff.mjs'
// G3 员工会话「工具调用失败」旁路上报（内部记录 / D38=内部记录 路径A）。默认零触发：
// 白名单（AIAD_G3_REPORT_CWD_ALLOW）与写入根（AIAD_INBOX_ROOT）不注入 ⇒ 不写任何东西。
// reportG3Recovery（内部记录 第⑦层）：失败投递后同工具后续成功调用时自然上报恢复（关联原 event_id）。
import { isG3OkrWorkspace, reportG3Failure, reportG3Recovery } from './g3-inbox-report.mjs'
// [RC-004-F085-20261117] 评价追问回复路由内核（可独立单测，见 evalchat-route.mjs --selftest）：
// 「注入即声明回填通道」——inject-context 载荷带 route_* ⇒ 登记该用户回填通道；其下一条 p2p
// 文本由桥以真值 sender_open_id 优先调 v2 evaluation_chat（非空=回执，空=原对话，失败=降级留痕）。
// 桥不查任何业务库、不认识卡型（通道由发卡程序自声明）——通用性与 RC-004 v2 注入方向兼容。
import {
  EvalRouteRegistry, sanitizeRoutePayload, isAllowedEndpoint, callEvalChat, decideRouteAction,
} from './evalchat-route.mjs'

import {
  HTTP_UPLOAD_TIMEOUT_MS,
  fetchWithDeadline, httpJson, parseJson, tokenDigest, tenantAccessToken,
  deleteMessage, addReaction, removeReaction, ensureBotOpenId,
} from './lib/feishu-api.mjs'
import {
  ANSWER_POINTER,
  CARD_ARCHIVE_TEXT_MAX,
  CARD_ELEMENT_DEEP_LIMIT,
  CARD_ELEMENT_DEEP_THRESHOLD,
  CARD_FOLD_THRESHOLD,
  CARD_LABEL_SKIP,
  CARD_MAX_TABLES,
  CARD_RESCUE_MAX_PARTS,
  CARD_RESCUE_PART_BYTES,
  CARD_ROTATE_BLOCKS,
  CARD_ROTATE_BYTES,
  CARD_ROTATE_MIN_BLOCKS_FOR_BYTE_CHECK,
  CARD_SEND_FORCE_MAX_BYTES,
  CARD_SEND_MAX_BYTES,
  CODE_FENCE_RE,
  CODE_MAX_CHARS,
  CODE_MAX_LINES,
  CONCLUSION_POINTER,
  FOLD_CHUNK_CHARS,
  MAX_NOTE_CHARS,
  MAX_PURPOSE_CHARS,
  PURPOSE_LINE_RE,
  ROTATE_NOTICE_TABLES,
  SIDE_NOTICE_OLD,
  STEER_NOTICE_BG,
  STEER_NOTICE_TITLE,
  SYS_CATEGORY_KEY,
  SYS_ERROR_UNIFIED_TEXT,
  UNSUPPORTED_HTML_TAG_RE,
  WORKING_PLACEHOLDER,
  actorVisibleTier,
  appendNote,
  appendTool,
  blocksBytes,
  cardArchiveTextOf,
  cardLabel,
  chunkText,
  classifyCardFailure,
  clipNoteText,
  countElementsDeep,
  demoteTableToLines,
  dropWorkingPlaceholder,
  extractProcessText,
  failureNotices,
  failureSummary,
  failureWordings,
  failureZh,
  formatToolLine,
  goalStateText,
  humanTokens,
  isDeployConfigMessage,
  isNarrationOnly,
  lastPlanModeActive,
  makeCardState,
  modelSourceText,
  nextCardStamp,
  payloadPlainText,
  purposeLinesOf,
  renderMessageElements,
  rotateNoticeSize,
  rulerBlocks,
  safeFailureReasonForViewer,
  sanitizeMarkdownForFeishu,
  sessionEvents,
  splitRescueText,
  splitTableRow,
  systemErrorAlertLine,
  toolArgSummary,
  toolResultText,
  turnFailureReason,
  visibleFailureText,
  walkContentHolders,
} from './lib/card-render.mjs'
import {
  COMMANDS,
  GOAL_START_HINT,
  NEW_NAME_MAX,
  P2P_GATE_COMMANDS,
  commandAnchor,
  isBrakeSubcommand,
  isP2pChat,
  mentionedTypeIsAgent,
  normalizeGoalReply,
  normalizeMentionList,
  quoteArg,
  renderMentions,
  resolveCommandName,
  splitCommand,
} from './lib/command-parse.mjs'
import { createSessionState } from './lib/session-state.mjs'
import { createCardSend } from './lib/card-send.mjs'
// smoke (scripts/smoke.mjs N4) imports this from the plugin entry, so keep the
// name re-exported even though the implementation now lives in lib/card-send.mjs.
export { measurePayloadBytes } from './lib/card-send.mjs'
import { createCommandRoute } from './lib/command-route.mjs'
import { createApprovalCards } from './lib/approval-card.mjs'
import { createUserQuestions } from './lib/user-question.mjs'
import { createCardWatcher } from './lib/card-watcher.mjs'


export const name = 'feishu-stream'

export const inject = ['shell', 'fs', 'agents', 'timer', 'webServer', 'tools']

const HELPER_PATH = fileURLToPath(new URL('./helper.cjs', import.meta.url))

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------
const CARD_POLL_INTERVAL = 300       // agent event poll interval
const NOTICE_POLL_MS = 1000          // 子代理回执轮询间隔（改造①，必须独立于回合状态）
// 2026-10-01 B 方案（同日 17:3x 修正一次口径）：本轮耗时 ≥ 此阈值 ⇒ **结论独立成一张新卡**
// （新卡＝新消息 ⇒ 飞书会提醒；过程卡退化成"工作日志"）。
// ⚠️ 修正原因（真机实测）：原规则还带一条"有工具调用就分卡"，但实测**几乎每一轮都有工具调用**
//    ⇒ 该条件形同虚设，12 秒的短任务也被分成两张卡（维护者：「短任务都变了两张卡了」）。
//    现在**只按耗时**判定。阈值优先级：**bot 配置 `splitConclusionMinMs`（热更新，10s 生效）**
//    → 环境变量 `DSH_FEISHU_SPLIT_MIN_MS` → 默认 30 秒。每次判读（不是启动读一次）⇒ 可热调、测试可逐用例设。
const CONCLUSION_SPLIT_DEFAULT_MS = 30000
function conclusionSplitMinMs(bot) {
  const cfgVal = bot && bot.cfg ? Number(bot.cfg.splitConclusionMinMs) : NaN
  if (Number.isFinite(cfgVal) && cfgVal >= 0) return cfgVal
  const raw = Number(process.env.DSH_FEISHU_SPLIT_MIN_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : CONCLUSION_SPLIT_DEFAULT_MS
}

// ── 内部记录 件2① 同步闸（2026-10-30）：疑似 维护者 裁决口径检测（关键词级，提醒非强制）──
// 词表/句式与 内部脚本 RULING_UTTERANCE_WORDS/_RULING_UTTERANCE_RX 同源
// （真相源在 mt.py，改词表须两侧同步）；桥在服务器侧跑、不依赖 mt.py 路径——检测在
// 桥内本地做，提醒文案指路 agent 跑 mt.py CLI 闭环。误报成本低（多提醒一轮），漏报
// 由 daily-patrol ⑥bf 24h 挂墙广播兜底。开关：bot 配置 rulingHint:false 可关（默认开）。
const RULING_HINT_RX = /(同意|批准|不准|不允许|不行|驳回|否决|拍板|就按|定了|采纳|裁决是|确认按)|选\s*[0-9１-９一二三四五六七八九十]|方案\s*[0-9１-９一二三四五六七八九十]|[按依][^\n]{1,8}办/
const RULING_HINT_NOTE =
  '\n\n〔同步闸·桥注入〕本条疑似决策口径（提醒非强制）。同步动作当轮完成：' +
  '① 先查库 python 内部工具/tools/mt.py adjcards search "<关键词>"（✅＝可用裁决照办，执行留痕引卡号/台账号）；' +
  '② 命中挂墙待拍卡 adjcards decide AC-NNNN --ruling "<决策人原话>" --cm-quote "<决策人原话>" 代录闭环；' +
  '③ 会话内新裁决重大事项 adjcards gen <来源> --matter … --decide-now --cm-quote "<决策人原话>"；' +
  '小事口头指令走项目台账 ledger append 分流，不出卡。'
function rulingHintFor(bot, text) {
  try {
    if (bot && bot.cfg && bot.cfg.rulingHint === false) return ''
    const s = String(text || '')
    if (!s || s.length > 4000 || !RULING_HINT_RX.test(s)) return ''
    return RULING_HINT_NOTE
  } catch { return '' }
}
const SESSION_GEN = 2                // session-state schema gen; gen<2 sessions predate the standard-preset mount and never saw file/shell tools
const DRAIN_INTERVAL = 500           // helper stdout drain interval
const CONFIG_REFRESH_MS = 10000      // config hot-reload cadence
const STATUS_INTERVAL = 10000        // helper status line cadence

// 第十四轮门槛（LOW）：同一条理由适用于 0.8.0 互认的**两条明细行标签**。生产者是
//   `mentionFooter`（拼『【本条 @ 的对象】…』）与 `senderLabelFooter`（拼『【发送方】kind=…』），
//   消费者是 `/switch` 摘要那处的剥离正则 —— 三处各写字面量，任一侧改措辞就会**静默失配**
//   （明细行跟着短消息泄漏到卡片灰字上，且不报错，正是那段注释要避免的事）。收成常量。
const SENDER_FOOTER_TAG = '【发送方】'
const MENTION_FOOTER_TAG = '【本条 @ 的对象】'
// 摘要剥离正则由上面两个常量**拼出来**（不是另写一份字面量）：标签一改，正则同步跟上。
//   语义与原来一字不差：从明细行起削到「（你在引用这条消息…」之前（那句是有效上下文，保留）。
// 🔴 第十五轮门槛 LOW（明知并接受，不加转义）：这里把常量直接插进正则，前提是标签里
//   **没有正则元字符**（【】不是）。真改成含 `(`/`+` 的措辞时，本行的拼接会当场产生
//   错误语义 —— 但那两个标签是**给用户看的中文行首标记**，措辞变更必走功能基线，
//   届时按基线补 `escapeRegExp` 而不是现在为假想需求建辅助函数。
//   同一轮的附带风险（用户正文里恰好含「【发送方】」⇒ 摘要从那里截断）**只影响 /switch 卡片
//   灰字显示**，不影响送进模型的上下文（那条走的是另一条路径），故不为此加行首锚定。
//   🔴 2026-11-21（维护者：权限模式没开，agent 就不该知道是谁）：两条明细行**只在权限模式
//   （`identityGuard`）开着时生成**，关闸时 `senderLabelFooter`/`mentionFooter` 不再贴任何
//   飞书 id（见两处函数）。本剥离正则**照旧保留**：老会话正文里已经持久化的明细行还得靠它
//   按住，不能因为"新消息不再生成"就把剥离撤掉。
const FOOTER_STRIP_RE = new RegExp('\\s*(?:' + SENDER_FOOTER_TAG + '|' + MENTION_FOOTER_TAG
  + ')[\\s\\S]*?(?=\\s*（你在引用这条消息|$)')

function buildStamp() {
  try {
    const self = fileURLToPath(import.meta.url)
    let version = '?'
    try {
      const pkg = JSON.parse(readFileSync(join(dirname(self), 'package.json'), 'utf8'))
      version = String(pkg && pkg.version || '?')
    } catch { /* 缺 package.json 不影响运行，只影响标记里的版本号 */ }
    const bytes = readFileSync(self)
    return 'v' + version + ' md5=' + createHash('md5').update(bytes).digest('hex').slice(0, 8)
      + ' bytes=' + bytes.length
  } catch (error) {
    return 'stamp failed: ' + String(error && error.message || error)
  }
}


export function apply(ctx) {
  if (globalThis.__dshFeishucardApplyCount === undefined) globalThis.__dshFeishucardApplyCount = 0
  globalThis.__dshFeishucardApplyCount += 1
  console.log('[fs] plugin apply #' + globalThis.__dshFeishucardApplyCount + ' ' + buildStamp()
    + ' @ ' + new Date().toISOString())
  let stopping = false
  let lastConfigCheck = 0
  let lastSpawnAt = 0
  const bots = new Map()             // appId -> Bot runtime
  // agent 作用域监听的注销函数（2026-10-02 代码审查 high#1）——
  // `agent.ctx` 是**长生命周期**的：HMR 只换插件代际、不换 agent。每代都往同一个
  // agent.ctx 上再挂一条 approval/request / user-questions/request，老闭包就把整代插件
  // （bots / pendingApprovals …）钉在内存里；而且瀑布流里**最早的监听先被调用**
  // ⇒ 可能是上一代在应答。这里留住 disposer，随本代卸载一起注销（见 ctx.effect）。
  const agentScopeDisposers = []
  // [RC-004-F085-20261117] 回填通道登记表：挂 globalThis 跨代（同 activeTurns 先例）——热重载后
  //   登记不丢；桥重启丢登记＝下次 a4 发卡/催办重登记（evaluation 数据在 v2 库，不受影响）。
  const evalRoutes = globalThis.__fsEvalRoutes || (globalThis.__fsEvalRoutes = new EvalRouteRegistry())

  // Agent -> live streaming-card context of its current turn. Lets the
  // ask_user_question flow freeze the *old* card (the one sitting above the
  // question card) and hand the agent's post-answer narration to a *new*
  // card below it — otherwise updates land on the stale card the user can no
  // longer see (2026-09-08 维护者 report).
  // ⚠️ 2026-10-02（维护者 报障「卡片又有重复」）：这张表**必须跨插件代际存活**。
  // 实证（web.log 69810→69833）：热重载后 `activeTurns` 被清空 ⇒ 维护者 紧接着发的那条消息
  // 查不到活跃回合 ⇒ **没有插话，而是另起一轮、另开一张卡**；与此同时上一代那条仍在跑的
  // 回合继续更新它自己的卡 ⇒ 同一对话里两张卡并行长（＝"重复"）。
  // 处置：挂到 globalThis —— 新实例能直接看见上一代正在跑的回合（entry 里的
  // agent / card / bot / chatId 都跨代可用）。
  // 🔴 2026-10-04（独立审查 HIGH-1，0.7.21）：**`rotate` / `split` 不跨代可用** —— 它们是登记那一代
  //   的闭包，里面用的是**那一代的 `generationDisposed`**。调用它们 ⇒ 推送全被代际旗吞掉，
  //   而且旧代的 `startCardWatcher` 会把本代正在跑的 watcher 抢停并覆盖登记 —— 这张卡从此不再更新。
  //   所以跨代条目一律先问 `closuresAreOurs(entry)`（见下），不是本代的就换成本代等价通道。
  const activeTurns = globalThis.__fsActiveTurns
    || (globalThis.__fsActiveTurns = new Map())   // agentId -> { card, bot, chatId, gen, rotate, split }
  // Declared up front so cardWatcher boot adoption never hits TDZ on autoCards/mirrorSeen.
  const mirrorSeen = new Map()   // String(agentId) -> max handled turn/end event seq
  const autoCards = new Map()     // agentId -> { card, bot, chatId, agent, openedAt, stop }
  // 0.7.16（审查项）：**代际旗**取代按卡对象登记 —— 0.7.15 的 WeakSet 只能拦 dispose 时**已存在**的卡；
  // dispose 之后本代 runTurn 还会**新建**卡（拆结论卡 makeCardState / 换卡 rotateAdoptedCard），那些新对象
  // 不在集合里、照发（= 野卡漏洞）。旗按「代」判定：dispose 之后本代**一切**推送（封口/新建卡/入队后才执行的
  // 任务体）全部拦下；新代 apply 是新闭包、旗=false ⇒ 接管/续卡照常（无按对象簿记，也无全局累积）。
  let generationDisposed = false

  // 0.7.21（HIGH-1）：**本代编号**。跨代共享表里要靠它分辨"这条记录是谁登记的"，
  //   从而决定 entry.rotate / entry.split 能不能调（只有本代登记的才能调）。
  const GEN_ID = (globalThis.__fsGenSeq = Number(globalThis.__fsGenSeq || 0) + 1)
  const closuresAreOurs = (entry) => Boolean(entry) && entry.gen === GEN_ID
  // 外代闭包被跳过时必须留痕（本文件口径：不许静默跳过），但同一张卡只留一次（每拍都会走到）。
  const foreignClosureLogged = new Set()
  const logForeignClosureSkip = (where, key) => {
    const tag = where + '|' + key
    if (foreignClosureLogged.has(tag)) return
    foreignClosureLogged.add(tag)
    console.log('[fs] foreign-generation closure skipped: ' + where + ' agent=' + key
      + ' (本代改用等价通道，不去调上一代的 rotate/split)')
  }

  // ---- session state: logic lives in lib/, this is the wiring (modular split)
  const sessionState = createSessionState({
    ctx,
    FOOTER_STRIP_RE, SESSION_GEN,
    attachSessionToWorkspace: (...a) => commandRoute.attachSessionToWorkspace(...a),
    currentModelOf: (...a) => cardSend.currentModelOf(...a),
    getLoadMessageIndex: () => cardSend.loadMessageIndex,
  })



  // ---- card send: logic lives in lib/, this is the wiring (modular split)
  // Lazy dep arrows because cardSend/sessionState reference each other's exports
  // only at call time (message index <-> config dir).
  const cardSend = createCardSend({
    ctx,
    activeTurns,
    configDir: (...a) => sessionState.configDir(...a),
    workspaceRoot: (...a) => sessionState.workspaceRoot(...a),
    relayCardPush: (...a) => cardWatcher.relayCardPush(...a),
    rotateLiveCardForChat,
    expandAtTokens: (...a) => commandRoute.expandAtTokens(...a),
    sendPostText: (...a) => commandRoute.sendPostText(...a),
    handleInbound: (...a) => commandRoute.handleInbound(...a),
    isGenerationDisposed: () => generationDisposed,
  })
  // Load persisted message index synchronously right after cardSend is ready so
  // quote lookups work from the very first inbound message without hitting TDZ.
  sessionState.loadMessageIndexNow()
  // Destructure back to the original local names so untouched code below keeps
  // resolving (relay drain, watcher, runTurn, handleInbound, helpers, announcer).
  const {
    countMarkdownTables, demoteTablesInText, countPayloadTables, demoteOverflowTables, cardTableCount,
    goalSnapshot, modeLabelFor, statusTextFor, contextSnapshot, goalFooterElements, currentModelOf,
    pruneRecentTurnCards, rememberRecentTurnCard, shortHash, findActiveCardForChat,
    messageIndexPath, flushMessageIndex, scheduleMessageIndexFlush, loadMessageIndex,
    rememberMessage, quoteHintFor, logQuoteState,
    sendInteractive, updateInteractive, stripUnsendable, dedupeDeliveredReplyCard,
    sendPlainText, rescueCardBody, buildCardPayload,
    extOf, sniffImage, looksLikePrivateKey, assertSafeAttachment, baseNameOf, localPathOf,
    looksLikeAuthArtifact, uploadImage, uploadFile, sendFileMessage, inlineLocalImages,
    hasLocalAttachment, sendLocalFiles, inlinePayloadImages,
    notifyCardFailure, sanitizeCardElements, resolveCardMode, scheduleCardRetry, syncCard, scanCard,
    DSH_IDLE_NOTICE_MIN, DSH_STALL_NOTICE_MIN, DSH_TOOL_NOTICE_MIN, DSH_NOTICE_REPEAT_MS,
    DSH_STALL_NOTICE_MAX, CARD_ORPHAN_SEAL_MS,
    AUTO_CARD_REUSE_MS, CARD_ARCHIVE_TTL_MS, recentTurnCards,
    cardRetryTimers,
    recentMessages,
    configDir, configPath, statePathFor, migrateLegacyConfig,
    dateAnchorPath, localDateStr, loadDateAnchorState, dateAnchorFor, dateAnchorState, WEEKDAYS_CN,
    workspaceRoot, normalizeConfig, credPathFor, writeHelperCred, removeHelperCred,
    readConfig, readState, writeState,
    defaultAgentOptions, rememberPresetMount, mountStandardPreset, agentOptionsWithRetry,
    logModelBinding, effectiveSessionCwd, createDedicated, resumeDedicated,
    healBudgetOf, canRebuildAfterHeal, noteHealRebuild, resetHealBudget,
    reviveSessionForRetry, healHandoffText, loadChats, persistChats,
    HEAL_OLD_LABEL, HEAL_REBUILD_MAX,
    presetToolsMissing, ensurePresetTools, resolveAgent,
  } = { ...sessionState, ...cardSend }




  // ---- card watcher & reload recovery: logic lives in lib/card-watcher.mjs (modular split)
  const cardWatcher = createCardWatcher({
    CARD_POLL_INTERVAL,
    DSH_IDLE_NOTICE_MIN,
    DSH_STALL_NOTICE_MIN,
    DSH_TOOL_NOTICE_MIN,
    DSH_NOTICE_REPEAT_MS,
    DSH_STALL_NOTICE_MAX,
    CARD_ORPHAN_SEAL_MS,
    bots,
    activeTurns,
    autoCards,
    mirrorSeen,
    agentScopeDisposers,
    cardRetryTimers,
    setGenerationDisposed: (v) => { generationDisposed = Boolean(v) },
    syncCard,
    scanCard,
    sendPlainText,
    shortHash,
    cardTableCount,
    findBotForChat: (...a) => approvalCards.findBotForChat(...a),
    liveAgentsById: (...a) => commandRoute.liveAgentsById(...a),
    lastAssistantTextSince,
    mirrorTurnEndSeq,
    appendCardNotice,
    rotateLiveCardForChat,
  })
  const {
    cardRelay,
    relayCardPush,
    hasRelayFor,
    relayCreateFallback,
    drainCardRelay,
    liveCardWatchers,
    liveCardRegistry,
    agentIsRunning,
    sessionIsRunning,
    liveCardForChat,
    isLiveCardForChat,
    sealFinishedAfterReload,
    closeAutoRoundCard,
    startCardWatcher,
    markAutoRound,
    rotateAdoptedCard,
    expandTruncatedNotes,
    splitAdoptedCard,
    reviveCardForChat,
    reloadNoticeText,
    announceReloadInterrupts,
  } = cardWatcher
  ctx.effect(() => () => cardWatcher.disposeWatcherOnUnload())
  cardWatcher.adoptLiveCardsOnBoot()

  // ---- admin routes (same-origin RPC) -----------------------------------------
  function respondJson(res, status, obj) {
    if (res.headersSent) return
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(obj))
  }

  function readBody(req, maxBytes) {
    return new Promise((resolve) => {
      let size = 0
      const chunks = []
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > (maxBytes || 65536)) {
          resolve(undefined)
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { resolve({}) }
      })
      req.on('error', () => resolve({}))
    })
  }

  function registerRoute(path, handler) {
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, handler }))
  }

  function handleStatus(res) {
    const list = []
    for (const bot of bots.values()) {
      list.push({
        appId: bot.cfg.appId,
        name: bot.cfg.name,
        workspace: bot.cfg.workspace,
        connection: bot.status,
        hasSecret: !!bot.cfg.appSecret,
        lastChatId: bot.lastChatId,
      })
    }
    respondJson(res, 200, { ok: true, bots: list })
  }

  // ---- [SEC-ADMIN-20261031 fix-1/fix-2] 管理面共享 token 唯一取数出口 ----------------
  // 口径同 RC-004：env FEISHU_INJECT_TOKEN 优先；未配置时回退读同机共享 token 文件。
  // fix-1 实锤：v2.1 回退分支曾写 `const fs = require('fs')` —— ESM 模块里没有 require，
  //   必抛 ReferenceError 被外层空 `catch {}` 无声吞 ⇒ 回退文件**从未被读到过**。
  //   这里改用顶层已 import 的 `readFileSync`（node:fs，index.js:18），并把「文件不存在
  //   （ENOENT＝确实未配置，维持旧静默语义）」与「其它读取错误（权限/IO，必须可见）」区分开。
  // fix-2：config 写端点（替换全部 bot 凭据、10 秒热生效）与 status 端点（吐
  //   appId/workspace/lastChatId）与 inject-context 共用同一取 token 逻辑，杜绝复制粘贴漂移。
  //   未配置 token 时 fail-closed（503），与 inject-context 同形态。
  function getAdminSharedToken() {
    const fromEnv = (process.env.FEISHU_INJECT_TOKEN || '').trim()
    if (fromEnv) return fromEnv
    try {
      return readFileSync('/opt/scripts/G5/v2/service/inject_token.txt', 'utf8').trim()
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        console.log('[fs] ! inject-token fallback unreadable: ' + String((error && (error.code || error.message)) || error))
      }
      return ''
    }
  }
  // true＝放行；false＝已作答（503 未配置 fail-closed / 403 token 不符）。头缺失按空串处理
  //   （冒烟夹具的假 req 可能不带 headers，不能因此抛 TypeError）。
  function requireAdminToken(req, res) {
    const want = getAdminSharedToken()
    if (!want) { respondJson(res, 503, { ok: false, message: 'admin gate disabled (no token configured)' }); return false }
    const got = String((req.headers && req.headers['x-inject-token']) || '').trim()
    if (got !== want) { respondJson(res, 403, { ok: false, message: 'bad token' }); return false }
    return true
  }

  // ---- lifecycle --------------------------------------------------------------
  ctx.effect(() => {
    const stopTimer = ctx.interval(() => {
      void ensureHelpers()
      drainOutput()
      // 0.7.21（HIGH-2）：跨代补发队列（托孤）就挂在这个既有节拍上 —— 不新开定时器。
      try { drainCardRelay() } catch (error) {
        console.log('[fs] card relay drain failed: ' + String(error && error.message || error))
      }
      // C6：默认模型 vs 宿主清单的一次性校验（清单就绪前每拍重试，就绪即定旗不再查）。
      // 🔴 第四十五轮 审查项（核对为真）：原来空 catch 吞掉**一切**异常——本函数只自护
      //   try/finally，若 currentModelOf/listModelChoices 将来抛错会**静默**每拍重跑、
      //   校验永远不落地且日志无痕。与上方兄弟 drainCardRelay 同口径：失败要留痕。
      checkDefaultModelAgainstCatalog().catch((error) => {
        console.log('[fs] default-model catalog check failed: ' + String(error && error.message || error))
      })
      // 🔴 第四十七轮 审查项（核对为真）：群侧 peer 变化只置旗标（见 noteChatPeer），
      //   消费方就是这一拍——一拍一次合并写，替代原来「换发言人即全量同步写盘」。
      flushPendingPeerChanges()
    }, DRAIN_INTERVAL)
    // 改造①：子代理回执轮询（1s）——必须在**回合状态之外**独立跑，
    // 否则又回到"只在回合启动那一拍判定"的老毛病。
    const stopNoticeTimer = ctx.interval(() => {
      void pollSubagentNotices().catch(() => {})
    }, NOTICE_POLL_MS)
    // 🔒 能力闸：每 30 分钟扫一次过期授权（懒触发之外的兜底）。
    const stopSweepTimer = ctx.interval(() => {
      // 🔴 第二十二轮门槛 审查项（核对为真）：必须**显式传时间戳** ——
      //   `grantExpired(row, undefined)` 里 `exp <= undefined` 即与 NaN 比较、恒 false ⇒
      //   可解析的到期时间**永远判不过期**，这条主动提醒支路整体形同虚设（只有闸内懒触发还活着）。
      try { sweepExpiredGrants(Date.now()) } catch (error) {
        console.log('[fs] grant sweep failed: ' + String(error && error.message || error))
      }
    }, 30 * 60 * 1000)
    return () => {
      stopping = true
      stopNoticeTimer()
      stopSweepTimer()
      // 🔴 第四十九轮 LOW（核对为真）：停机/热重载前补最后一刷群侧 peer，
      //   否则「最后一拍之后换的发言人」随 bots.clear() 一起丢（见 flushPendingPeerChanges 注）。
      flushPendingPeerChanges()
      // 🔴 第五十二轮 审查项（核对后**不清** `pendingCapRequests`，理由写在这里）：那批 30 分钟
      //   一次性定时器跨代仍会触发，但它做的是**终态交代**——把审批卡改成「已超时（自动拒绝）」
      //   并给申请人发一条超时回执（第二十九轮 审查项 钉的就是"超时不许吭声消失"这条契约）。
      //   清掉它 ⇒ 申请人无限等待、卡停在"还能点"的样子；不清 ⇒ 卡被标成超时，而新代收到
      //   同一张卡的点击本来就走"卡已过期"分支（批不进去），旧 `bot` 对象走 HTTP 改卡/发消息
      //   仍然有效（`proc.kill()` 杀的是宿主进程，不影响飞书 OpenAPI 调用）。
      //   内存侧同样有界：每条记录在定时器触发或点击处理时就 `delete`，不累积。
      //   口径同本文件对 `pendingQuestions`/`pendingApprovals` 的处理：**闸只拦"进入"，
      //   不拦"刹车与终态"**——代际清理不许吃掉用户已经等到的那一句交代。
      for (const bot of bots.values()) {
        try { if (bot.proc) bot.proc.kill() } catch { /* ignore */ }
      }
      bots.clear()
      stopTimer()
    }
  })

  registerRoute('/feishu/admin/status', (req, res) => {
    if (req.method !== 'GET') return respondJson(res, 405, { ok: false, message: 'method not allowed' })
    // fix-2（20261031）：status 吐 appId/workspace/lastChatId，纳入与 inject-context 同规格的共享 token 门。
    if (!requireAdminToken(req, res)) return
    handleStatus(res)
  })

  // ---- [RC-004-20261023] 外部上下文注入端点 ----------------------------------
  // 用途：G5 评价追问卡等「程序主动发卡」场景——发卡程序发卡成功后调用本端点，向该用户
  //   与 bot 的会话注入一条系统上下文（handleInbound 合成消息，_internal 同先例 内部记录/内部记录），
  //   让模型带着上下文接住用户的后续回复（2026-10-23 确定方向，需求卡 G5 RC-004 v2）。
  // 鉴权：共享 token（env FEISHU_INJECT_TOKEN；未配置＝端点整体停用，fail-closed）；
  //   外层另有宿主 web 的同源/basic auth（生产 nginx）。
  // 取会话：遍历各 bot 的 chatPeers（chatId→open_id，入站时记录）反查该 open_id 最近会话；
  //   查不到＝该用户从未与本桥任何 bot 私聊 ⇒ 404 如实报（不猜 chat）。
  registerRoute('/feishu/admin/inject-context', async (req, res) => {
    if (req.method !== 'POST') return respondJson(res, 405, { ok: false, message: 'method not allowed' })
    // fix-1（20261031）：v2.1 回退分支原是 `require('fs')` —— ESM 无 require ⇒ 必抛 ReferenceError
    //   被空 catch 吞，「回退读 G5 侧共享 token 文件」这条通道从未真实生效。改用统一出口
    //   getAdminSharedToken()（顶层 node:fs 的 readFileSync；ENOENT 静默＝确未配置，其它错误打 warn 可见）。
    const want = getAdminSharedToken()
    if (!want) return respondJson(res, 503, { ok: false, message: 'inject disabled (no token configured)' })
    const got = String(req.headers['x-inject-token'] || '').trim()
    if (got !== want) return respondJson(res, 403, { ok: false, message: 'bad token' })
    const body = await readBody(req, 65536)
    const openId = String(body.open_id || '').trim()
    const text = String(body.text || '').trim()
    const tag = String(body.tag || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
    if (!openId || !text) return respondJson(res, 400, { ok: false, message: 'open_id and text required' })
    let hit = null
    for (const bot of bots.values()) {
      if (!bot.chatPeers) continue
      for (const [chatId, ou] of bot.chatPeers) {
        if (String(ou) === openId) { hit = { bot, chatId }; break }
      }
      if (hit) break
    }
    if (!hit) return respondJson(res, 404, { ok: false, message: 'no session for open_id (never chatted)' })
    // [RC-004-F085-20261117] 注入即声明回填通道：载荷带 route_* ⇒ 登记「该用户下一条 p2p 文本
    //   优先调 route_endpoint」（见 maybeRouteEvalChat）。登记不依赖下面 handleInbound 注入是否
    //   成功（通道是主路径，注入是降级兜底）；token 只进内存不落日志。
    let routeRegistered = false
    if (body.route_endpoint !== undefined) {
      const v = sanitizeRoutePayload(body)
      if (!v.ok) {
        console.log('[fs] evalchat route register rejected: ' + v.reason + ' tag=' + tag)
      } else if (!isAllowedEndpoint(v.route.endpoint)) {
        console.log('[fs] evalchat route register rejected: endpoint not allowed (loopback/allowlist only) tag=' + tag)
      } else {
        evalRoutes.register({ appId: hit.bot.cfg.appId, openId, endpoint: v.route.endpoint,
          token: v.route.token, tag, ttlMs: v.route.ttlMs })
        routeRegistered = true
        console.log('[fs] evalchat route registered app=' + String(hit.bot.cfg.appId).slice(0, 10)
          + ' open=' + String(openId).slice(0, 10) + ' tag=' + tag
          + ' ttl_s=' + Math.round(v.route.ttlMs / 1000))
      }
    }
    const seq = ((hit.bot._ctxSeq = (hit.bot._ctxSeq || 0) + 1)).toString(36)
    const injectId = 'ctxin-' + Date.now().toString(36) + '-' + seq + (tag ? '-' + tag : '')
    console.log('[fs] context inject queued chat=' + hit.chatId + ' id=' + injectId + ' tag=' + tag)
    void handleInbound(hit.bot, {
      message_id: injectId,
      message_type: 'text',
      chat_id: hit.chatId,
      _internal: true,   // 内部系统上下文，不是用户在回答提问卡（同 cardfail 先例）
      content: JSON.stringify({ text }),
    }).catch(() => {})
    respondJson(res, 200, { ok: true, appId: hit.bot.cfg.appId, chat_id: hit.chatId,
      inject_id: injectId, route_registered: routeRegistered })
  })
  // ---- [/RC-004-20261023] ----------------------------------------------------
  registerRoute('/feishu/admin/config', async (req, res) => {
    if (req.method === 'GET') {
      const list = await readConfig()
      respondJson(res, 200, { ok: true, bots: list.map((b) => ({ ...b, appSecret: b.appSecret ? '***' : '' })) })
      return
    }
    if (req.method === 'POST') {
      // fix-2（20261031）：写端点会替换全部 bot 凭据并 10 秒热生效，纳入共享 token 门（GET 读取面不变）。
      if (!requireAdminToken(req, res)) return
      const body = await readBody(req)
      const list = normalizeConfig(body)
      try {
        mkdirSync(configDir(), { recursive: true })
        writeFileSync(configPath(), JSON.stringify({ bots: list }, null, 2))
        respondJson(res, 200, { ok: true, message: '已保存 ' + list.length + ' 个机器人配置' })
      } catch (error) {
        respondJson(res, 500, { ok: false, message: String(error && error.message || error) })
      }
      return
    }
    respondJson(res, 405, { ok: false, message: 'method not allowed' })
  })

  // ---- model tool: proactive send -------------------------------------------------
  const tool = defineTool({
    name: 'feishu_send',
    description: 'Send a text message to a Feishu chat through a configured app bot (~/.dsh-feishucard/feishu.config.json). chatId is optional: it defaults to the most recent chat that messaged the bot. appId is optional: it selects which bot to use (defaults to the bot that last received a message). NOTE: replying to the user in an ongoing Feishu conversation does NOT need this tool — the reply is delivered as a card automatically; calling it mid-conversation sends a SECOND message and duplicates the answer.',
    parameters: {
      text: { type: 'string', required: true, description: 'Text content to send.' },
      chatId: { type: 'string', description: 'Target chat id (oc_...). Omit to send to the most recent chat that messaged the bot. NOTE [fix-3]: sending to a chat the calling session does not own needs admin opt-in (env FEISHU_ALLOW_CROSS_CHAT_SEND=1); otherwise it is refused with 跨会话发送未启用.' },
      appId: { type: 'string', description: 'Bot app id (cli_...) to send through. Omit to use the bot that most recently received a message.' },
      at: { type: 'string', description: '0.8.0 互认：要 @ 的对象，逗号分隔的名字（人或另一个 bot，须能在 bot_roster.json / identity_map 解析到），或 "all"。会展开成真 @ 并唤醒被 @ 的 agent；解析不到只留原文并声明，不发幽灵 @。正文里手写 @[名字] / @「名字」 同样生效。' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', required: true },
          status: { type: 'number', required: true },
          detail: { type: 'string', required: true },
        },
        additionalProperties: false,
      },
      render: (args, value) => [{ type: 'text', text: 'feishu_send -> ' + JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const list = await readConfig()
      const appId = typeof args.appId === 'string' && args.appId.length > 0 ? args.appId.trim() : undefined
      let bot
      if (appId) {
        const cfg = list.find((c) => c.appId === appId)
        if (!cfg) return { ok: false, status: 0, detail: '未找到 appId=' + appId + ' 对应的机器人配置' }
        bot = bots.get(appId) || { cfg, lastChatId: '' }
      } else {
        let best
        for (const b of bots.values()) {
          if (b.lastChatId && (!best || b.lastChatId > best.lastChatId)) best = b
        }
        if (!best && list.length > 0) {
          best = bots.get(list[0].appId) || { cfg: list[0], lastChatId: '' }
        }
        if (!best) return { ok: false, status: 0, detail: '没有配置任何机器人' }
        bot = best
      }
      const chatId = typeof args.chatId === 'string' && args.chatId.length > 0 ? args.chatId : undefined
      // 2026-09-15 修复：对话进行中不要另发一条消息。
      // 实测（用户反馈"同一段东西分两个卡片发"）：agent 在回答时调用了 feishu_send，
      // 把同一段回复主动发了一遍；紧接着这段内容又作为最终回复进了流式卡
      // → 用户看到两张卡片、内容重复。飞书对话的回复本来就会自动显示在卡片上，
      // 所以"目标 chat 正是当前活跃 turn"时应当跳过，并明确告诉 agent 不需要它。
      const targetChat = chatId || bot.lastChatId
      if (targetChat) {
        const active = findActiveCardForChat(targetChat)
        if (active) {
          console.log('[fs] feishu_send skipped (active card in this chat): ' + targetChat)
          return {
            ok: true,
            status: 200,
            detail: '（已跳过）当前对话的回复会自动显示为飞书卡片，无需调用 feishu_send；'
              + '请直接把要说的内容作为最终回答输出。若确实要发到别的会话，请显式传 chatId。',
          }
        }
        // 2026-10-02 T11 真机失败（该跳过却发出去了）⇒ 把判定入参打出来，只加日志不改行为。
        // 判定是三个条件的与：entry 存在、entry.chatId===targetChat、entry.card.status!=='sealed'，
        // 打全了才能定位是哪一个没中。
        const detail = [...activeTurns.values()].map((e) => String(e.chatId) + '/' + String(e.card && e.card.status)).join(' | ')
        console.log('[fs] feishu_send NOT skipped: target=' + targetChat + ' activeTurns=' + activeTurns.size + ' [' + detail + ']')
      } else {
        // 2026-10-02 结构性漏洞（T11 第 1 次失败的最强嫌疑；**机制本身已从代码确证**）：
        // `bot.lastChatId` 只在**入站消息**时写入，而每次 HMR 重载都会重建 bots
        //（日志可见每次 apply 后紧跟 bridge active + helper spawned ×3）⇒ lastChatId 归零。
        // 于是「重载之后、下一条入站消息之前」这个窗口里 targetChat 为空 ⇒
        // 原来整个 if (targetChat) 块被绕过 ⇒ **跳过逻辑完全失效、直接发出去**。
        // 修法：targetChat 为空时回退到"当前有活跃卡的会话" —— 此时也无处可指定收件人，
        // 而"这个对话正在被回答"本身就是不该另发一条的充分理由。
        // 模型显式传了 chatId 的情况不受影响（那时 targetChat = chatId，走上面那条）。
        const live = [...activeTurns.values()].filter((e) => e && e.card && e.card.status !== 'sealed')
        if (live.length > 0) {
          console.log('[fs] feishu_send skipped (active card; lastChatId 为空): ' + String(live[0].chatId))
          return {
            ok: true,
            status: 200,
            detail: '（已跳过）当前对话的回复会自动显示为飞书卡片，无需调用 feishu_send；'
              + '请直接把要说的内容作为最终回答输出。若确实要发到别的会话，请显式传 chatId。',
          }
        }
        console.log('[fs] feishu_send NOT skipped: no targetChat 且无活跃卡')
      }
      // [SEC-CROSSCHAT-20261031 fix-3] 跨会话发送闸：原先任意 agent 会话可传任意 chatId 向其他员工
      //   私聊发消息。「本会话」判据＝调用方 agent 的飞书归属会话（exec.agent → findChatForAgent，
      //   与审批卡工具同一套既有机制，非新造）；查不到归属（GUI/子代理/定时会话）或目标 ≠ 归属会话
      //   ⇒ 视为跨会话，须 env FEISHU_ALLOW_CROSS_CHAT_SEND=1 显式开启，否则 fail-closed 拒发
      //   （对齐铁律 0「生产默认关」；冒烟/开发形态由 smoke 夹具显式开）。
      const ownerChat = findChatForAgent(exec && exec.agent)
      const isSelfChat = Boolean(ownerChat && targetChat && String(targetChat) === String(ownerChat.chatId))
      if (!isSelfChat && process.env.FEISHU_ALLOW_CROSS_CHAT_SEND !== '1') {
        console.log('[fs] feishu_send denied (cross-chat send disabled): target=' + String(targetChat || '-')
          + ' owner=' + String((ownerChat && ownerChat.chatId) || '-'))
        return {
          ok: false, status: 0,
          detail: '跨会话发送未启用：本会话不是目标会话的所有者，默认拒绝代发。'
            + '若是在当前对话里回复用户，直接把内容作为最终回答输出即可（会自动进飞书卡片，无需调用本工具）；'
            + '确需发到别的会话，须由管理员为本桥设置 FEISHU_ALLOW_CROSS_CHAT_SEND=1 后重试。',
        }
      }
      try {
        // P1-2（0.8.0 互认）：`at` 参数换成正文前导的 @ token（`@[名]` / `@all`），
        // 真正的解析与展开在 sendPlainText 的收口点（expandAtTokens）做 —— 只此一条通道。
        let outText = String(args.text)
        const atSpec = typeof args.at === 'string' ? args.at.trim() : ''
        if (atSpec) {
          const toks = atSpec.split(/[,，;；]/).map((s) => s.trim()).filter(Boolean)
            // 🔴 第十一轮 审查项：token 组装要**剥掉控制字符和方括号再 trim**。原来只剥
            //   `[`/`]` ⇒ 名字里带换行时拼出的 `@[...]` 违反 expandAtTokens
            //   的 `@[^\]\n]{1,60}` 语法，**整条不匹配**：@ 静默没展开、原文照发，
            //   连「（未能 @ 出：X）」那句声明都不会出现（比声明失败更糟的是无声失败）。
            //   ⚠️ 口径要说准（第十二轮门槛 LOW 指出上一版注释说过头了）：真正**违反这个字符类**的
            //   只有 `]` 与 `\n`；`\r`/`\t` 是能过的，剥它们只因那已经不是"一个名字"的形状。
            //   **名字中间的空格合法**（如「张 三」），照常送去解析 ⇒ 不在这里动它。
            .map((n) => (n === 'all' || n === '所有人') ? '@all'
              : '@[' + n.replace(/[[\]\r\n\t]/g, '').trim() + ']')
          if (toks.length) outText = toks.join(' ') + '\n' + outText
        }
        const res = await sendPlainText(bot, chatId, outText)
        return { ok: (() => { const p = parseJson(res.text); return res.status >= 200 && res.status < 300 && p && p.code === 0 })(), status: res.status, detail: String(res.text || '').slice(0, 1000) }
      } catch (error) {
        return { ok: false, status: 0, detail: String(error && error.message || error) }
      }
    },
  })
  ctx.effect(() => ctx.tools.register(tool))



  // ---- 目标模式（goal round）过程上飞书 · 2026-09-16 维护者 要求 -------------------
  // 背景：目标续轮由 `@deepseek-ai/dsh-goal-round-driver` 以「**同会话**注入一条
  // user/message，source.kind === 'goal'、带 round 号、内容为 <goal_round> 提示词」驱动；
  // 该轮产出的事件（assistant/message、tool/call、tool/result）与普通回合**完全同构**。
  // 但本插件的建卡入口 `runTurn` **只从飞书入站消息调用** → 目标轮没有卡承接
  // → 维护者 在飞书**完全看不到**目标模式在干什么（不是没发，是没有通道）。
  // 做法：监听 DSH 的 `agent/status`（emit 处：packages/core/agent-loop/src/agent.ts）
  //   · running 且该 agent 属于某个飞书聊天、当前**没有**活跃卡、且本轮触发消息是 goal 轮
  //     → 建卡「🎯 目标模式 · 第 N 轮」，复用**与普通回合同一套** watcher / syncCard
  //       → 过程话语内联、工具折叠面板、状态行、表格换卡全部照旧生效
  //   · idle → seal 该卡并写「✅ 本轮结束」
  // 开关：环境变量 DSH_FEISHU_GOAL_CARDS=0 全局关；per-bot 配置 notifyGoalRounds:false 单独关。
  // 范围（经评审确定）：**只报目标轮**（精确匹配 source.kind==='goal'），不报其它自动回合，噪声最低。
  const GOAL_CARDS_ON = String(process.env.DSH_FEISHU_GOAL_CARDS ?? '1').trim() !== '0'
  // 2026-09-21 新增：**后台回执轮**（子代理／后台 job 完成通知把模型唤醒继续干活）也要上卡。
  // 这一类轮次没有飞书入站消息 ⇒ 旧实现没有任何卡承接 ⇒ 维护者 在飞书里看不到"我在继续干活"，
  // 也收不到这一轮的结论（他只能再发一条消息把我戳醒）。env / per-bot 都可关。
  const NOTICE_CARDS_ON = String(process.env.DSH_FEISHU_NOTICE_CARDS ?? '1').trim() !== '0'
  // ---- command routing: logic lives in lib/, this is the wiring (modular split)
  // ---- approval / question cards: logic lives in lib/, this is the wiring ----
  // Modular split. planMode service arrives via dependency injection (cordis
  // scopes make a plain ctx.get miss cross-bundle services; the commands registry
  // is preferred at call time and this is the fallback).
  let planModeRef = null
  ctx.inject(['planMode'], (scope) => { planModeRef = scope.planMode })
  const approvalCards = createApprovalCards({
    ctx, bots, configDir, readConfig, agentScopeDisposers,
    sendInteractive, updateInteractive, sendPlainText, tokenDigest, isP2pChat,
    rosterNameFor: (...a) => commandRoute.rosterNameFor(...a), rememberMessage, persistChats,
  })
  const userQuestions = createUserQuestions({
    ctx, agentScopeDisposers, sendInteractive, updateInteractive, sendPlainText,
    tokenDigest, isP2pChat, rememberMessage,
    findChatForAgent: approvalCards.findChatForAgent,
    getPlanModeRef: () => planModeRef,
    askApprovalForm: approvalCards.askApprovalForm,
  })
  // Destructure back to the original local names so untouched code below keeps
  // resolving (handleCardAction, handleInbound, handleCommand, lifecycle timer).
  const {
    findChatForAgent, findBotForChat,
    pendingApprovals, pendingForms, recentForms, questionByToken, recentQuestions,
    dropQuestion, rememberAnsweredQuestion, rememberAnsweredForm,
    handleCapabilityGrantClick, personFromOperator, clickerTagFor,
    formResultCardPayload, approvalResultCardPayload, updateApprovalCard, dismissApprovalCard,
    requireCapability, noteChatPeer, flushPendingPeerChanges,
    bindFeishuAgentApproval, bindFeishuAgentQuestions,
    finalizeQuestionCard, askUserQuestion, localTimeOf, findActiveGrant, sweepExpiredGrants,
    CAPABILITY_LABELS, settledActionElements, buildQuestionAnswer, questionResultCardPayload,
    optionDisplayLabel,
    pendingQuestions, qKey, putQuestion, isPlanReview, planApproveLabel,
    approverChatFor, askApprovalCard, askApprovalForm, grantExpired, handleUserQuestionRequest, settledStamp,
  } = { ...approvalCards, ...userQuestions }
  const commandRoute = createCommandRoute({
    ctx, autoCards, makeAutoCardEntry, openGoalCard, getPlanModeRef: () => planModeRef,
    ANSWER_POINTER,
    CARD_ARCHIVE_TTL_MS,
    CONCLUSION_POINTER,
    FOOTER_STRIP_RE,
    GUARDOFF_IDENTITY_KEYS,
    HEAL_OLD_LABEL,
    HEAL_REBUILD_MAX,
    ROTATE_NOTICE_TABLES,
    addReaction,
    applyActorToArguments,
    buildQuestionAnswer,
    callEvalChat,
    canRebuildAfterHeal,
    clickerTagFor,
    closuresAreOurs,
    commandAnchor,
    conclusionSplitMinMs,
    dateAnchorFor,
    decideAction,
    decideRouteAction,
    dedupeDeliveredReplyCard,
    deleteMessage,
    dismissApprovalCard,
    dropQuestion,
    dropWorkingPlaceholder,
    effectiveSessionCwd,
    encodeURIComponent,
    ensureBotOpenId,
    evalRoutes,
    expandTruncatedNotes,
    extractProcessText,
    finalizeQuestionCard,
    findBotForChat,
    findChatForAgent,
    formResultCardPayload,
    handleCapabilityGrantClick,
    hasRelayFor,
    healBudgetOf,
    healHandoffText,
    identityArgKeys,
    identityCtx,
    isNarrationOnly,
    loadChats,
    loadMessageIndex,
    logForeignClosureSkip,
    logQuoteState,
    makeCardState,
    mirrorSeen,
    mirrorTurnEndSeq,
    normalizeMentionList,
    noteChatPeer,
    noteHealRebuild,
    optionDisplayLabel,
    pendingApprovals,
    pendingForms,
    pendingQuestions,
    personFromOperator,
    planApproveLabel,
    qKey,
    questionByToken,
    questionResultCardPayload,
    quoteArg,
    quoteHintFor,
    readConfig,
    recentForms,
    recentMessages,
    recentQuestions,
    rememberAnsweredForm,
    rememberAnsweredQuestion,
    rememberMessage,
    rememberRecentTurnCard,
    removeHelperCred,
    removeReaction,
    renderMentions,
    resetHealBudget,
    resolveAgent,
    resumeDedicated,
    reviveSessionForRetry,
    rotateNoticeSize,
    rulingHintFor,
    safeFailureReasonForViewer,
    sanitizeSelfReported,
    scanCard,
    sendInteractive,
    sessionIsRunning,
    settledActionElements,
    settledStamp,
    shortHash,
    splitAdoptedCard,
    splitCommand,
    splitLiveCardAfterAnswer,
    startCardWatcher,
    syncCard,
    tokenDigest,
    turnFailureReason,
    updateInteractive,
    verifiedIdField,
    visibleFailureText,
    workspaceRoot,
    writeHelperCred,

    isStopping: () => stopping, getLastConfigCheck: () => lastConfigCheck, getLastSpawnAt: () => lastSpawnAt, getGenId: () => GEN_ID, setLastConfigCheck: (v) => { lastConfigCheck = v }, setLastSpawnAt: () => { lastSpawnAt = Date.now() },
    GOAL_START_HINT,
    HTTP_UPLOAD_TIMEOUT_MS,
    MENTION_FOOTER_TAG,
    NEW_NAME_MAX,
    P2P_GATE_COMMANDS,
    SENDER_FOOTER_TAG,
    SESSION_GEN,
    activeTurns,
    bots,
    configDir,
    createDedicated,
    currentModelOf,
    fetchWithDeadline,
    httpJson,
    identityGuardOn,
    identityMapPath,
    isBrakeSubcommand,
    isP2pChat,
    localMapPath,
    mentionedTypeIsAgent,
    normalizeGoalReply,
    persistChats,
    resolveCardMode,
    resolveCommandName,
    requireCapability, bindFeishuAgentApproval, bindFeishuAgentQuestions,
    sendPlainText,
    sessionEvents,
    tenantAccessToken,
  })
  // Destructure back to the original local names so untouched code below keeps
  // resolving (handleInbound feeds handleCommand and handleCardAction).
  const {
    reportCommandFailure, handleCommand, commandAgent,
    ensureHelpers, drainOutput, checkDefaultModelAgainstCatalog, liveAgentsById, handleInbound,
    applySwitch, handleSwitchAction,
  } = commandRoute
  migrateLegacyConfig()  // legacy ~/.cc-connect config migration (after full wiring)

  // 本轮最后一段"过程话语"（用于封口时提升为正式消息块）。
  // 只从**本卡开始镜像的位置**往后找：本轮若一句话都没说，绝不能把上一轮的话搬过来。
  function lastAssistantTextSince(agent, fromIndex) {
    try {
      const events = sessionEvents(agent.session)
      for (let i = events.length - 1; i >= Math.max(0, fromIndex); i--) {
        const event = events[i]
        if (!event || event.type !== 'assistant/message') continue
        const spoken = extractProcessText(event.data && event.data.message)
        if (spoken) return { text: spoken, seq: event.seq }
      }
    } catch (error) {
      console.log('[fs] goal seal scan failed: ' + String(error && error.message || error))
    }
    return { text: '', seq: undefined }
  }

  // 本轮由什么驱动？看会话事件里**最后一条** user/message 的来源标记。
  //   · source.kind === 'goal' → 目标轮（dsh-goal-round-driver 注入）
  //   · source.kind === 'plugin' 且正文是**后台回执**（子代理／后台 job 完成通知）
  //     → "自动回合"：模型被唤醒继续干活，但**没有飞书入站消息** ⇒ 旧实现没有卡承接，
  //       维护者 在飞书里**什么都看不到**（2026-09-21 反馈：「拍了子代理以后…你也不会自动唤醒…
  //       我要子代理回来，就会发信息激活你，你就继续工作并发信息我」）。
  //       ⚠️ 注意 source.kind==='plugin' 也包含会话启动时的 system-reminder／技能目录等，
  //       那些**不能**建卡（会刷屏），所以这里必须按正文形态白名单匹配，不许按 kind 一刀切。
  const NOTICE_RE = /^\s*(background\s+job\b|background\s+subagent\b|后台任务\b|子代理\b)/i
  function autoTurnInfo(agent) {
    try {
      const events = sessionEvents(agent.session)
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]
        if (!e || e.type !== 'user/message') continue
        const src = (e.data && e.data.source) || {}
        if (src.kind === 'goal') {
          const round = Number(src.round) || 0
          return { kind: 'goal', round, title: '🎯 目标模式 · 第 ' + (round || 1) + ' 轮开始，正在工作…' }
        }
        // ⚠️ user/message 的正文在 `data.content`（不是 `data.message.content`）——
        // 两种形态都读一遍（2026-09-21 写用例 22 时踩到：只读 data.message ⇒ 通知正文读成空串、
        // 于是回执轮永远不建卡）。
        const content = (e.data && e.data.content) || (e.data && e.data.message && e.data.message.content) || []
        const text = extractProcessText({ content }) || ''
        if (NOTICE_RE.test(text)) {
          const isSub = /subagent|子代理/i.test(text)
          const label = isSub ? '子代理回执到了' : '后台任务回执到了'
          return { kind: 'notice', round: 0, title: '🔔 ' + label + ' · 正在继续工作…', label }
        }
        return { kind: null, round: 0 }
      }
    } catch (error) {
      console.log('[fs] auto turn probe failed: ' + String(error && error.message || error))
    }
    return { kind: null, round: 0 }
  }

  function openGoalCard(agent, bot, chatId, info, existing) {
    // state.rotate：把"表格额度换卡"那条通道交出去（见 makeAutoCardEntry.split —— 评审 审查项）
    // state.openedAt（0.7.21）：这一轮**开始时**的事件游标 —— 收口时靠它把"最后一段话/失败标记"
    //   限定在本轮之内；换卡会重起 watcher，所以必须存在 state 上而不是卡上（卡的游标会变）。
    const state = { card: null, stop: null, rotate: null, openedAt: 0 }
    // 表格额度换卡：与普通回合的 rotateTables 同机制（旧卡留表格，后续写新卡，游标接续不丢不重）
    const rotate = (reason, oldText) => {
      if (!state.stop || !state.card || state.card.status !== 'running') return
      const carry = Number.isFinite(state.card.cursor) ? state.card.cursor : 0
      state.stop()
      state.card.status = 'sealed'
      dropWorkingPlaceholder(state.card)
      // 0.7.9（2026-10-03 ③）：指路语写在旧卡；新卡干净起步。
      state.card.blocks.push({
        type: 'message',
        text: oldText || (reason === 'size' ? rotateNoticeSize() : ROTATE_NOTICE_TABLES),
      })
      void syncCard(bot, chatId, state.card, true).catch(() => {})
      const fresh = makeCardState(agent, state.card)
      fresh.cursor = carry
      // 0.7.10（独立审查项）：**不设** rotatedThisTurn —— 自动卡换卡不经过 runTurn 的收尾判定（死存）。
      state.card = fresh
      void syncCard(bot, chatId, fresh, true).catch(() => {})
      state.stop = startCardWatcher(agent, fresh, bot, chatId, rotate)
      markAutoRound(agent, info && info.kind, state.openedAt)   // 0.7.21：换卡 ⇒ 新 entry 要重打标记
      const live = autoCards.get(agent.id)
      if (live) live.card = fresh
    }
    state.rotate = rotate
    const card = existing || makeCardState(agent)
    if (existing) {
      // 2026-09-27（维护者 实证"一个内容发两次"）：复用同一轮刚封口的那张回合卡 ——
      // 不另开新卡，同一批会话事件就只会出现在一张卡上。游标沿用原卡（继续往下镜像）。
      card.status = 'running'
      card.retryUntil = 0
    } else {
      card.cursor = sessionEvents(agent.session).length    // 只镜像本轮**后续**事件（goal 提示词本身不搬上卡）
    }
    card.blocks.push({ type: 'message', text: info.title || ('🎯 目标模式 · 第 ' + (info.round || 1) + ' 轮开始，正在工作…') })
    state.card = card
    // 0.7.21：本轮开始的事件游标（= 此刻卡上的游标）。收口时"最后一段话/失败标记"
    //   都按它裁剪到本轮之内 —— 换卡不改这个值（卡的游标会变，本轮的起点不会）。
    state.openedAt = Number(card.cursor) || 0
    void syncCard(bot, chatId, card, true).catch(() => {})
    state.stop = startCardWatcher(agent, card, bot, chatId, rotate)
    markAutoRound(agent, info && info.kind, state.openedAt)   // 0.7.21：见 markAutoRound 说明
    if (existing) {
      console.log('[fs] auto card reused chat=' + chatId + ' msg=' + (card.token || '-')
        + ' kind=' + ((info && info.kind) || 'goal'))
    }
    return state
  }

  // ---- 子代理回执「到点即播报」（改造①，2026-10-01 定稿）--------------------
  // 旧实现只在 `agent/status === 'running'` 那一拍回扫"最后一条 user/message"，
  // 而回执要等 `turn/start` **之后**才写进会话 ⇒ 判成普通回合 ⇒ 不开卡（实测"没弹"）。
  // 反向样本（DSH-BA）：回执已落盘却被**下一轮**误认 ⇒ 偶尔"撞对"发卡，但归因/时机不可靠。
  // 现在改为**直接盯事件本身**：1s 轮询各飞书会话的事件尾部，命中
  // `user/message` + `source.kind === 'subagent-settled'` 就立刻播报 —— 与父回合状态无关。
  // 双层播报：① 纯文本（载荷最简、失败面最小，必达）→ ② 详情卡（复用同一套流式卡）。
  const noticeCursor = new Map()      // agentId -> 已扫过的事件下标
  // 2026-10-02 代码审查项：这张表按"每个子代理回执一条"增长、**从不清理**，
  // 而桥是奔着连跑几天的 ⇒ 慢速无界内存增长。改成 FIFO 上限（只留最近若干条去重键）。
  const noticeSeen = new Set()        // childId#seq 去重（进程内；重启后新的回执才有新 seq）
  const NOTICE_SEEN_MAX = 500
  function rememberNoticeSeen(key) {
    noticeSeen.add(key)
    while (noticeSeen.size > NOTICE_SEEN_MAX) {
      const oldest = noticeSeen.values().next().value
      noticeSeen.delete(oldest)
    }
  }

  // 枚举"绑定了飞书会话的 live agent"（与 findChatForAgent 用同一套注册表结构）
  // ⚠️ 这个函数跑在 1s 定时器里：任何异常都必须在这里吃掉，
  // 否则会冒泡成定时器回调的未捕获异常（Node 默认直接结束进程）。
  function feishuChatAgents() {
    const out = []
    try {
      // 2026-10-02 代码审查项：**句柄是不持久化的**（handle 只在内存里有），
      // 热重载 / 重启后 `s.handle` 还没被下一条入站消息重建，旧实现就整段跳过
      // ⇒ `pollSubagentNotices` 与 `refreshLiveCards` 对着空集合空转，回执播报和目标条
      // 刷新静默失效（正是这次要修的那一类缺陷）。改为**先按 session id 找活 agent**
      //（`ctx.get('agents').list()`，与 resolveAgent 的活会话复用同一条判据），
      // 找不到才退回句柄。
      const live = liveAgentsById()
      for (const bot of bots.values()) {
        if (!bot || !bot.chats || typeof bot.chats[Symbol.iterator] !== 'function') continue
        for (const [chatId, chat] of bot.chats) {
          for (const s of (chat && chat.sessions) || []) {
            if (!s || !s.id) continue
            const agent = live.get(String(s.id)) || (s.handle && s.handle.agent)
            if (agent && agent.id) out.push({ agent, bot, chatId })
          }
        }
      }
    } catch (error) {
      console.log('[fs] enumerate chat agents failed: ' + String(error && error.message || error))
    }
    return out
  }

  // 回执正文第 1 段是 "Background subagent <id> finished…"，之后是
  // "Its closing message:" + 子代理收尾正文 → 取正文做一行摘要。
  function noticeBodyOf(event) {
    try {
      const content = (event.data && event.data.content) || []
      const parts = Array.isArray(content)
        ? content.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')) : []
      const idx = parts.findIndex((t) => /closing message/i.test(t))
      const body = idx >= 0 ? parts.slice(idx + 1).join('\n') : parts.slice(1).join('\n')
      return body.replace(/\s+/g, ' ').trim()
    } catch (error) {
      return ''
    }
  }

  // 把回执**并进**一张已经在跑的卡（不新增消息）。
  // 2026-10-01：「它弹出来以后就一直沉在活跃卡片的下面，这样不好看」——
  // 独立消息永远排在**创建时刻**的位置，而上面那张卡还在原地 PATCH ⇒ 通知会被"钉"在下面像块贴纸。
  // 所以只要有活跃卡，就并进去；只有会话真的空闲时才发独立通知。
  function mergeNoticeIntoCard(card, bot, chatId, line, tag, agentId) {
    if (!card || card.circuitOpen || card.createFailed || !card.token) return false
    try {
      appendNote(card, line, undefined)
      void syncCard(bot, chatId, card, true).catch(() => {})
      console.log('[fs] notice merged into ' + tag + ' card: agent=' + agentId + ' chat=' + chatId)
      return true
    } catch (error) {
      console.log('[fs] notice merge failed (' + tag + '): ' + String(error && error.message || error))
      return false
    }
  }

  async function announceSubagentNotice(agent, bot, chatId, event, src) {
    const childId = String(src.senderSessionId || '')
    const short = childId ? childId.slice(0, 8) : '未知'
    const summary = noticeBodyOf(event)
    const line = '🔔 子代理 `' + short + '` 已完成' + (summary ? '：' + summary.slice(0, 200) : '')
    // ① 有活跃卡（飞书入站回合 / 自动轮卡）⇒ **并进去**，不发任何独立消息
    const active = activeTurns.get(agent.id)
    if (active && mergeNoticeIntoCard(active.card, active.bot, active.chatId, line, 'active-turn', agent.id)) return
    const live = autoCards.get(agent.id)
    if (live && live.card && live.card.status === 'running'
      && mergeNoticeIntoCard(live.card, live.bot, live.chatId, line, 'auto', agent.id)) return
    // ② 会话不活跃（没有卡在跑）⇒ 双层播报：纯文本必达 + 详情卡
    void sendPlainText(bot, chatId, line + '\n\n_这是通知，不用回这条；直接说你的想法即可。_')
      .then(() => console.log('[fs] notice plain text sent: agent=' + agent.id + ' child=' + short))
      .catch((error) => {
        console.log('[fs] notice plain text failed: ' + String(error && error.message || error))
      })
    const info = { kind: 'notice', round: 0, title: '🔔 子代理 `' + short + '` 已完成 · 正在继续工作…' }
    const state = openGoalCard(agent, bot, chatId, info, null)
    autoCards.set(agent.id, makeAutoCardEntry(agent, bot, chatId, state, 'notice'))
    console.log('[fs] notice card opened (broadcast): agent=' + agent.id + ' child=' + short)
  }

  async function pollSubagentNotices() {
    try {
      await pollSubagentNoticesInner()
    } catch (error) {
      // 定时器里的异常绝不能逃出去（未捕获异常 = 进程结束）
      console.log('[fs] notice poll failed: ' + String(error && error.stack || error))
    }
  }

  async function pollSubagentNoticesInner() {
    if (stopping) return
    if (!NOTICE_CARDS_ON) return
    for (const item of feishuChatAgents()) {
      const { agent, bot, chatId } = item
      let events
      try { events = sessionEvents(agent.session) } catch { continue }
      if (!Array.isArray(events)) continue
      const from = noticeCursor.get(agent.id)
      // 首次见到该 agent（或会话被换掉）：只登记当前位置，**不回放历史** ——
      // 否则重启后会把很久以前的回执全部重播一遍（刷屏）。
      if (from === undefined || from > events.length) {
        noticeCursor.set(agent.id, events.length)
        continue
      }
      if (from === events.length) continue
      for (let i = from; i < events.length; i++) {
        const event = events[i]
        if (!event || event.type !== 'user/message') continue
        const src = (event.data && event.data.source) || {}
        if (src.kind !== 'subagent-settled') continue
        const key = String(src.senderSessionId || '?') + '#' + String(event.seq)
        if (noticeSeen.has(key)) continue
        rememberNoticeSeen(key)
        if (bot.cfg && bot.cfg.notifyAgentNotices === false) continue   // per-bot 开关
        try {
          await announceSubagentNotice(agent, bot, chatId, event, src)
        } catch (error) {
          console.log('[fs] notice broadcast failed: ' + String(error && error.stack || error))
        }
      }
      noticeCursor.set(agent.id, events.length)
    }
  }

  // 目标状态变化 → 刷新活跃卡片，让底部「目标条」跟着变（改造③）。
  // `goal/changed` 只带 change（无 sessionId），`goal/activation-changed` 带 sessionId；
  // 数量很小，直接刷新所有飞书活跃卡最稳（漏刷比多刷一次贵得多）。
  function refreshLiveCards() {
    for (const item of feishuChatAgents()) {
      const live = autoCards.get(item.agent.id)
      if (live && live.card && live.card.status === 'running') {
        void syncCard(live.bot, live.chatId, live.card, true).catch(() => {})
      }
      const active = activeTurns.get(item.agent.id)
      if (active && active.card && active.card.status !== 'sealed') {
        void syncCard(active.bot, active.chatId, active.card, true).catch(() => {})
      }
    }
  }

  ctx.on('goal/changed', () => {
    try { refreshLiveCards() } catch (error) {
      console.log('[fs] goal/changed refresh failed: ' + String(error && error.message || error))
    }
  })

  ctx.on('goal/activation-changed', () => {
    try { refreshLiveCards() } catch (error) {
      console.log('[fs] goal/activation-changed refresh failed: ' + String(error && error.message || error))
    }
  })

  // 2026-10-01（维护者 回归关键约束）：**用户点过卡片之后，后续内容一律写到新卡上。**
  // 旧实现只在 `activeTurns`（飞书**入站**轮）里找 split；自动轮（回执轮/目标轮）不在那张表里
  // ⇒ 点完按钮，内容却继续写进他已经划过去的那张旧卡 ⇒ 用户观感＝"我点了，它却没动"。
  // 需求原文：「我看到的最后一条消息就是你给我选择的东西……你在旧卡片上面持续的去新增」。
  function makeAutoCardEntry(agent, bot, chatId, state, kind) {
    const entry = {
      card: state.card,
      bot,
      chatId,
      agent,
      kind,
      // 0.7.21（HIGH-1）：同 activeTurns —— rotate/split 是**本代**闭包，跨代条目一律不许调。
      gen: GEN_ID,
      openedAt: Number.isFinite(state.openedAt) ? state.openedAt
        : (Number.isFinite(state.card && state.card.cursor) ? state.card.cursor : 0),
      stop: () => (state.stop ? state.stop() : undefined),
      // 侧消息换卡通道（P2）：转交给自动卡的 rotate（同为 carry 语义）
      rotate: (reason, oldText) => (typeof state.rotate === 'function' ? state.rotate(reason, oldText) : undefined),
      split: () => {
        try {
          if (state.stop) state.stop()
          const old = entry.card
          if (!old) return
          // 1) 冻结旧卡：它停在用户刚点过的那张选择卡**上面**，后续内容不能再往上堆
          old.status = 'sealed'
          old.blocks = (old.blocks || []).filter((b) => !(b.type === 'message' && b.text === '正在工作中…'))
          old.blocks.push({ type: 'message', text: ANSWER_POINTER })
          void syncCard(entry.bot, entry.chatId, old, true).catch(() => {})
          // 2) 新卡接在当前事件位置：split 之前的内容已经在旧卡上，绝不重放
          const fresh = makeCardState(agent, old)
          fresh.cursor = sessionEvents(agent.session).length
          fresh.blocks.push({ type: 'message', text: '继续处理中…' })
          state.card = fresh
          // 必须**立刻**把新卡建出来：只登记不建卡的话，用户点完按钮会看到"什么都没发生"，
          // 直到下一个事件才冒出新卡（runTurn 的 split 也是先 syncCard 再挂 watcher）。
          void syncCard(entry.bot, entry.chatId, fresh, true).catch(() => {})
          // 2026-10-02 代码审查项：这里原来传 null ⇒ 答题后新开的这张卡**没有换卡通道**，
          // 一旦满 5 张表还有待镜像事件，demoteOverflowTables() 就会把多出来的表降级成代码块，
          // 破坏"表格额度换卡…永远不降级表格"那条不变量。改成接上 openGoalCard 的 rotate。
          state.stop = startCardWatcher(agent, fresh, entry.bot, entry.chatId, state.rotate || null)
          markAutoRound(agent, kind, entry.openedAt)   // 0.7.21：新 watcher ⇒ 新登记条目，标记要重打
          entry.card = fresh
          console.log('[fs] auto card split after answer: agent=' + agent.id + ' chat=' + entry.chatId)
        } catch (error) {
          console.log('[fs] auto card split failed: ' + String(error && error.message || error))
        }
      },
    }
    return entry
  }

  // 答题后统一找"当前该被冻结的那张卡"：入站轮优先，其次自动轮。
  // 两条路都找不到时**明确留痕**（不再静默跳过 —— 静默跳过正是这次回归的根因）。
  // 2026-10-03：「这种卡片一直在最底部，有问题 —— 发了以后就自动换新卡，不能一直在最底。」
  //   侧消息（看门狗/失败提示等**另发的**消息）会把"还在跑的那张卡"留在它上面，后续更新全写在上方，
  //   用户看到的是最底下那条提示、以为我们停了。与"插话必须换卡"同源（2026-10-02）⇒
  //   发完侧消息就把该会话正在跑的卡**换到下面新卡继续**（旧卡就地封口＋一行说明、正文原样保留）。
  //   复用答题/插话那套 `entry.split()`：新卡游标 = 当前事件位 ⇒ 不重放、不丢。
  // 2026-10-05（维护者 定的分界：**还能不能继续**）：还能继续的状态提示**只写回原卡**、不另发消息。
  //   · 为什么不发也安全：它还在工作 ⇒ 收尾一定会更新/发结论卡 ⇒ 那本身就是通知
  //     （需求原文：「他还在工作，就一定会发结论卡，我等着结论卡就有提示了」）。
  //   · 用 notice 块（醒目、不参与 cardTableCount、不进结论摘要）—— 正好是「状态行」该有的隔离性。
  //   · 定位方式与 rotateLiveCardForChat 同源（activeTurns → autoCards → liveCardRegistry），
  //     但**不换卡**：只 push 一行后 sync。
  //   · 同一 title 只保留一条（stall 会按分钟反复走到，不能刷出一堆块）。
  function appendCardNotice(bot, chatId, title, text, bg) {
    const tt = String(title || '').trim()
    const tx = String(text || '').trim()
    if (!tt || !tx) return false
    const put = (card, label) => {
      if (!card || card.status !== 'running' || !Array.isArray(card.blocks)) return false
      const block = { type: 'notice', title: tt, text: tx }
      if (bg) block.bg = bg
      const idx = card.blocks.findIndex((b) => b && b.type === 'notice' && String(b.title || '') === tt)
      if (idx >= 0) card.blocks[idx] = block
      else card.blocks.push(block)
      void syncCard(bot, chatId, card, false).catch(() => { })
      console.log('[fs] status notice -> card only (' + label + '): chat=' + chatId + ' title=' + tt)
      return true
    }
    for (const e of activeTurns.values()) {
      if (e && String(e.chatId || '') === String(chatId || '') && put(e.card, 'turn')) return true
    }
    for (const e of autoCards.values()) {
      if (e && String(e.chatId || '') === String(chatId || '') && put(e.card, 'auto')) return true
    }
    for (const e of liveCardRegistry.values()) {
      if (e && String(e.chatId || '') === String(chatId || '') && put(e.card, 'adopted')) return true
    }
    console.log('[fs] status notice -> no live card, nothing appended: chat=' + chatId + ' title=' + tt)
    return false
  }

  function rotateLiveCardForChat(chatId, label) {
    const text = label || SIDE_NOTICE_OLD
    try {
      // ⚠️ 审查项：**不能**用 `entry.split()` —— 那是"答题路径"语义（新卡游标 = 事件末尾），
      //    会**跳过还没镜像的事件**；换卡路径（rotateTables/rotate）用的是 carry = 旧卡当前游标，
      //    才满足"不重放、不丢"。所以这里调 entry.rotate()。
      // 🔴 0.7.21（HIGH-1）：`entry.rotate` 是**登记那一代的闭包** —— 外代的调了就废（推送被代际旗
      //    全吞，且旧代的 startCardWatcher 会抢停本代 watcher）⇒ 只调本代登记的条目，
      //    外代条目一律跳过，让它落到下面 registry 那条**本代**通道（rotateAdoptedCard）。
      for (const [key, entry] of activeTurns.entries()) {
        if (!entry || String(entry.chatId || '') !== String(chatId || '')) continue
        if (!entry.card || entry.card.status !== 'running') continue
        if (typeof entry.rotate !== 'function') continue
        if (!closuresAreOurs(entry)) { logForeignClosureSkip('rotate:turn', key); continue }
        entry.rotate('side', text)
        console.log('[fs] side notice -> live card rotated: chat=' + chatId + ' kind=turn')
        return true
      }
      // ⚠️ 审查项：看门狗/失败提示**也会**从自动卡（目标轮/回执轮）的 watcher 发出 ⇒
      //    那些轮同样要覆盖，否则症状照旧（且不许静默）。
      for (const [key, entry] of autoCards.entries()) {
        if (!entry || String(entry.chatId || '') !== String(chatId || '')) continue
        if (!entry.card || entry.card.status !== 'running') continue
        if (typeof entry.rotate !== 'function') continue
        if (!closuresAreOurs(entry)) { logForeignClosureSkip('rotate:auto', key); continue }
        entry.rotate('side', text)
        console.log('[fs] side notice -> live card rotated: chat=' + chatId + ' kind=' + String(entry.kind || 'auto'))
        return true
      }
      // 0.7.20：热重载「接管／复活」的卡**只存在于跨代 registry**（既不在 activeTurns 也不在 autoCards）。
      //   旧实现在这里打 "nothing to rotate" ⇒ 这类卡发完静默提示后不换卡，提示压在长卡下面（症状照旧）。
      //   走续卡通道自己的 rotateAdoptedCard —— 同样是"旧卡留内容 + 新卡按游标接续"，不重放、不丢。
      for (const entry of liveCardRegistry.values()) {
        if (!entry || String(entry.chatId || '') !== String(chatId || '')) continue
        if (!entry.agent || !entry.card || entry.card.status !== 'running') continue
        rotateAdoptedCard(entry.agent, 'side', text)
        console.log('[fs] side notice -> live card rotated: chat=' + chatId + ' kind=adopted')
        return true
      }
      // 没有"正在跑的卡"⇒ 没有可换的卡：明确留痕（本文件口径：不许静默跳过）
      console.log('[fs] side notice: no running card for chat=' + chatId + ' (nothing to rotate)')
    } catch (error) {
      console.log('[fs] side notice rotate failed: ' + String(error && error.message || error))
    }
    return false
  }

  function splitLiveCardAfterAnswer(agentId) {
    if (!agentId) return false
    // 0.7.21（HIGH-1）：三条通道按"本代优先"排 —— 跨代表里属于**上一代**的条目一律跳过
    //   （它的 split 是旧闭包，调了就把这张卡的镜像链路打死），最后落到本代的接管通道。
    const turn = activeTurns.get(agentId)
    if (turn && typeof turn.split === 'function' && closuresAreOurs(turn)) {
      try { turn.split(); return true } catch (error) {
        console.log('[fs] question split failed (turn): ' + String(error && error.message || error))
        return false
      }
    }
    if (turn && typeof turn.split === 'function') logForeignClosureSkip('split:turn', String(agentId))
    const auto = autoCards.get(agentId)
    if (auto && typeof auto.split === 'function' && closuresAreOurs(auto)) {
      try { auto.split(); return true } catch (error) {
        console.log('[fs] question split failed (auto): ' + String(error && error.message || error))
        return false
      }
    }
    if (auto && typeof auto.split === 'function') logForeignClosureSkip('split:auto', String(agentId))
    // 热重载接管来的卡：只存在于跨代 registry ⇒ 走本代的等价通道（语义与 split 完全一致）
    const adopted = liveCardRegistry.get(String(agentId))
    if (adopted && adopted.agent) {
      try { if (splitAdoptedCard(adopted.agent, null)) return true } catch (error) {
        console.log('[fs] question split failed (adopted): ' + String(error && error.message || error))
        return false
      }
    }
    console.log('[fs] question split skipped: no live card for agent=' + agentId)
    return false
  }

  ctx.on('agent/status', ({ agent, status }) => {
    try {
      if (!agent || !agent.id) return
      // 2026-10-02：审批水位线随**任何** agent 状态变化补挂一次（WeakSet 幂等）。
      // 不依赖「先来一条飞书消息」——插件重载后已存在的老 agent 不会再走
      // handleInbound，只靠那条路径会漏挂 ⇒ 审批又被 GUI 桥接抢答。
      bindFeishuAgentApproval(agent)
      // 2026-10-02（第三轮门槛 审查项）：**这是上一轮"注销旧监听"修复带出来的新缺口** ——
      // 提问/计划审查那条 agent 作用域监听原本只从 handleInbound 与 /plan 补挂；
      // 以前"从不注销"把这个不对称掩盖住了，现在每次重载都会拆掉旧监听，于是
      // **老 agent 起自动轮（goal/notice，不走 handleInbound）时手上没有 agent 作用域监听**，
      // 而根级监听又被 GUI 桥接抢在前面 ⇒ 提问/计划审查只弹电脑、飞书收不到卡。
      // 两条水位线必须共用同一个补挂点（agent/status 是唯一"与入站无关"的那一个）。
      bindFeishuAgentQuestions(agent)

      if (status === 'idle') {
        const live = autoCards.get(agent.id)
        if (!live) return
        autoCards.delete(agent.id)
        try { if (live.stop) live.stop() } catch {}
        if (live.card) {
          closeAutoRoundCard(agent, live.card, live.bot, live.chatId,
            Number(live.openedAt || 0), live.kind, 'auto round finished')
        }
        return
      }
      if (status !== 'running') return
      // 2026-10-02 诊断（T8 失败）：目标轮**没有**建卡，而下面全是**静默 return** ——
      // 不把跳过原因打出来就只能猜（A24 不许猜）。这里只加日志、不改任何分支行为。
      if (autoCards.has(agent.id)) { console.log('[fs] agent/status skip: already tracking ' + agent.id); return }        // 已在跟踪这一轮
      if (activeTurns.has(agent.id)) { console.log('[fs] agent/status skip: feishu turn owns card ' + agent.id); return } // 普通飞书回合持有卡，绝不抢
      const where = findChatForAgent(agent)
      if (!where) { console.log('[fs] agent/status skip: no chat owner ' + agent.id); return }                           // 不是飞书会话（GUI/其它通道）
      const cfg = where.bot && where.bot.cfg
      const info = autoTurnInfo(agent)
      if (info.kind === 'goal') {
        if (!GOAL_CARDS_ON) { console.log('[fs] agent/status skip: GOAL_CARDS_ON=false'); return }
        if (cfg && cfg.notifyGoalRounds === false) { console.log('[fs] agent/status skip: notifyGoalRounds=false'); return }
      } else if (info.kind === 'notice') {
        // 子代理／后台 job 把模型唤醒的"自动回合"：建卡，让 维护者 看得到并且收到这一轮的结论
        if (!NOTICE_CARDS_ON) { console.log('[fs] agent/status skip: NOTICE_CARDS_ON=false'); return }
        if (cfg && cfg.notifyAgentNotices === false) { console.log('[fs] agent/status skip: notifyAgentNotices=false'); return }
      } else {
        console.log('[fs] agent/status skip: autoTurn kind=' + String(info.kind))  // 其它自动回合（system-reminder 等）不建卡，噪声最低
        return
      }
      // 2026-09-27（维护者 实证"一个内容发两次"）：**目标轮**在同一轮里紧跟着普通回合卡起来时，
      // 接在那张卡上、**不再另开**（两张卡同源镜像同一批事件 = 用户看到同内容两张卡）。
      // 回执轮（notice）保持原行为 —— 它是子代理/后台 job 唤起的独立一轮，单独一张卡更好认（smoke 22/23 覆盖）。
      pruneRecentTurnCards()      // 读之前先剔过期项（见 pruneRecentTurnCards 上方说明）
      const recent = recentTurnCards.get(agent.id)
      const reuse = (info.kind === 'goal' && recent && recent.chatId === where.chatId
        && (Date.now() - recent.sealedAt) <= AUTO_CARD_REUSE_MS
        && recent.card && recent.card.token && !recent.card.circuitOpen)
        ? recent.card : null
      if (reuse) recentTurnCards.delete(agent.id)
      const state = openGoalCard(agent, where.bot, where.chatId, info, reuse)
      autoCards.set(agent.id, makeAutoCardEntry(agent, where.bot, where.chatId, state, info.kind))
      console.log('[fs] auto card opened: agent=' + agent.id + ' kind=' + info.kind
        + ' round=' + (info.round || 1) + ' chat=' + where.chatId)
    } catch (error) {
      console.log('[fs] agent/status handler error: ' + String(error && error.stack || error))
    }
  })

  // 🔴 第三十轮门槛 审查项（核对为真）：字段名由 config 冒号形式改为 cfg_path。旧写法让冒烟 105a 的
  //   「非卡站点白名单」必须锚定这行日志的**字面文本**——这行任何改写/拆行都会联动假红。
  //   改名后本行不再含该词，105a 交叉核对回归纯行为判据，与启动日志解耦。
  console.log('[fs] bridge active. cfg_path: ' + configPath())
  // 上一代若因热重载打断了回合，这里立刻在**该会话里**说明白（见 announceReloadInterrupts）。
  announceReloadInterrupts(0)
  void ensureHelpers()

  // ---- 内部记录 GUI 回复飞书镜像（2026-11-07，维护者 需求：同一会话电脑/手机任一入口聊，飞书都收到）----
  // 口径（B18 备案）：只镜像**桥绑定表里的会话**（chat.sessions 里有 id 的）；GUI 新建、
  //   飞书从没聊过的会话不推（无目的地，不猜）。实现＝15s 轮询 live agent 事件流，
  //   发现非桥驱动的已完成 turn → 取 seen 之后最后一条 assistant/message 文本推回原绑定 chat。
  //   全用已验证路径（liveAgentsById :8759 / sessionEvents :3258 / sendPlainText :1147），
  //   弃 ctx.on('emit') 低层实时钩子（carrier 形状未实机验证，深夜不赌）。
  // 防自环双保险：
  //   ① 桥回合收尾（runTurn 末段 activeTurns.delete 处）主动推进 mirrorSeen —— turn/end 先落、
  //      whenIdle 后 resolve，轮询若跑在「已 end、未收尾」窗口会把桥回合误推，收尾推进堵死该洞；
  //   ② tick 对 activeTurns 里（桥回合进行中）的 agent 跳过并推进 seen（turn/end 可能已落）。
  // v1 口径：seen 以来多轮 GUI 交互只推最后一轮的最终回复（15s 轮询下实际逐轮捕获；
  //   连续多轮合并推送留 v2）。重启后首轮只建基线不推历史（防重启洪水）。
  const MIRROR_INTERVAL_MS = 15000
  const MIRROR_MAX_CHARS = 4000
  function mirrorTurnEndSeq(events) {
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      if (ev && ev.type === 'turn/end') return Number(ev.seq)
    }
    return -1
  }
  function mirrorLastAssistantText(events, fromSeq) {
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      if (!ev || Number(ev.seq) <= fromSeq) break
      if (ev.type !== 'assistant/message') continue
      const parts = (ev.data && ev.data.message && Array.isArray(ev.data.message.content))
        ? ev.data.message.content : []
      const text = parts
        .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text).join('\n').trim()
      if (text) return text
    }
    return ''
  }
  function mirrorLocateBinding(agentId) {
    const want = String(agentId)
    for (const bot of bots.values()) {
      const chats = bot.chats || new Map()
      for (const [chatId, chat] of chats) {
        const sessions = Array.isArray(chat && chat.sessions) ? chat.sessions : []
        const mine = sessions.find((s) => s && String(s.id) === want)
        if (mine) return { bot, chatId, label: String((mine && mine.label) || '') }
      }
    }
    return null
  }
  function mirrorTick() {
    try {
      const live = liveAgentsById()
      for (const [agentId, agent] of live) {
        const binding = mirrorLocateBinding(agentId)
        if (!binding) continue                  // 桥不认识（GUI 新建/换代后无绑定）不推
        if (!agent || !agent.session) continue
        const events = sessionEvents(agent.session)
        if (!events.length) continue
        const endSeq = mirrorTurnEndSeq(events)
        if (endSeq < 0) continue                // 还没有任何完成的回合
        const seen = mirrorSeen.get(agentId)
        if (seen === undefined) { mirrorSeen.set(agentId, endSeq); continue }   // 首见建基线不推
        if (endSeq <= seen) continue
        mirrorSeen.set(agentId, endSeq)         // 先推进再推送：失败也不重推（A52 单次尽力）
        if (activeTurns.has(agentId)) continue  // 桥回合进行中（endSeq 已见，双保险②）
        // 内部记录（2026-11-07）：桥的**自动轮／回执轮**（agent/status 建卡）同样在投递这一轮的正文，
        //   它们不在 activeTurns 里 ⇒ 单靠上面那条会漏，镜像又把同一段话用纯文本发第二遍。
        //   `autoCards` 有条目＝这一轮的可见性已经由桥自己负责 ⇒ 镜像让路（留痕可审计）。
        if (autoCards.has(agentId)) {
          console.log('[fs] mirror skipped (bridge owns this turn): agent=' + agentId
            + ' seq=' + String(endSeq) + ' via=auto-card')
          continue
        }
        const text = mirrorLastAssistantText(events, seen)
        if (!text) continue
        const shown = text.length > MIRROR_MAX_CHARS
          ? text.slice(0, MIRROR_MAX_CHARS) + '…（镜像截断）'
          : text
        console.log('[fs] mirror: GUI turn reply -> chat ' + String(binding.chatId).slice(0, 12)
          + ' len=' + shown.length)
        void Promise.resolve(sendPlainText(binding.bot, binding.chatId,
          '💬 ' + (binding.label ? '「' + binding.label + '」' : '') + shown))
          .catch((e) => console.log('[fs] mirror push failed: ' + String(e && e.message || e)))
      }
    } catch (error) {
      console.log('[fs] mirror tick error: ' + String(error && error.message || error))
    }
  }
  // 内部记录（2026-11-07）：镜像轮询原来用裸 `setInterval(...).unref()` —— **热重载时没人清**，
  //   而这个插件一天要热重载上千次（web.log 里 `dispose(热重载)` 1359 行）⇒ 定时器逐代叠加，
  //   同一段回复会被 N 个旧代的 mirrorTick 各推一次（重复的第二个来源）。
  //   改成 ctx.effect 托管：dispose 即 clearInterval。刻意**不用 ctx.interval** ——
  //   冒烟夹具的 drain() 会把 ctx.interval 注册的回调全跑一遍，让 15s 人工节拍插进每个用例，
  //   既有断言会被镜像推送污染（这不是"顺手改测试"，是不该让节拍进夹具）。
  ctx.effect(() => {
    const timer = setInterval(() => { mirrorTick() }, MIRROR_INTERVAL_MS)
    if (timer && typeof timer.unref === 'function') timer.unref()
    return () => { try { clearInterval(timer) } catch { /* 已停 */ } }
  })
}

