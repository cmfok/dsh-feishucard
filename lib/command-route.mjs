// lib/command-route.mjs -- the command-routing axis: reportCommandFailure,
// handleCommand (text commands), the /switch workspace+session two-level cards,
// the /model picker, and handleCardAction (card button dispatch incl. approval
// and question callbacks).
// Modular split: extracted from index.js; the old apply() closure
// arrives via `deps` (auto-generated list). Selftest:
// node selftest-command-route-20261130.mjs

import { randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, statSync, writeFileSync,
} from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { homedir } from 'node:os'

import { GOAL_START_HINT, NEW_NAME_MAX, P2P_GATE_COMMANDS, isBrakeSubcommand, isP2pChat, mentionedTypeIsAgent, normalizeGoalReply, resolveCommandName } from './command-parse.mjs'

import {
  HTTP_UPLOAD_TIMEOUT_MS, fetchWithDeadline, httpJson, tenantAccessToken,
} from './feishu-api.mjs'


// Tunables moved with their consumers (helper lifecycle + config hot-reload).
const DRAIN_INTERVAL = 500           // helper stdout drain interval
const CONFIG_REFRESH_MS = 10000      // config hot-reload cadence
// helper.cjs lives one level up from lib/; resolve relative to THIS module.
const HELPER_PATH = fileURLToPath(new URL('../helper.cjs', import.meta.url))

export function createCommandRoute(deps) {
  const {
    ctx, autoCards, makeAutoCardEntry, openGoalCard, getPlanModeRef,
    isStopping, getLastConfigCheck, setLastConfigCheck, setLastSpawnAt, getLastSpawnAt, getGenId,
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
    resolveCommandName, requireCapability, bindFeishuAgentApproval, bindFeishuAgentQuestions,
    sendPlainText,
    sessionEvents,
    tenantAccessToken,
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
  } = deps

  // ---- commands --------------------------------------------------------------
  function reportCommandFailure(agent, bot, chatId, what, error) {
    const detail = String(error && error.message || error)
    console.log('[fs] reporting command failure to agent: ' + what + ' -> ' + detail)
    try {
      if (!agent || typeof agent.send !== 'function') return
      if (!activeTurns.has(agent.id) && !autoCards.has(agent.id)) {
        const info = { kind: 'notice', round: 0, title: '⚠️ ' + what + ' 执行失败 · 正在排查…' }
        const state = openGoalCard(agent, bot, chatId, info, null)
        autoCards.set(agent.id, makeAutoCardEntry(agent, bot, chatId, state, 'notice'))
      }
      agent.send({
        id: 'fs-cmdfail-' + randomUUID(),
        role: 'user',
        content: [{
          type: 'text',
          text: '[系统回执] 用户刚在飞书执行 `' + what + '` 失败了：' + detail
            + '\n请排查原因（必要时查 dsh 日志），然后用一句人话告诉用户现在什么情况、要不要重试。',
        }],
        // v4 会话格式已废除 kind='plugin' 包装（写入即遭 SessionFormatError「producer-owned
        // source kind」拒收，整轮无回复，2026-10-19 BA 池实锤）——改用生产者自有 kind；
        // 自动轮建卡读侧只认正文白名单（NOTICE_RE），不依赖这里的 kind 取值。
        source: { kind: 'feishu-stream' },
      }, 'next-turn', true)
    } catch (error2) {
      console.log('[fs] report command failure failed: ' + String(error2 && error2.message || error2))
    }
  }

  // 🔴 第二十七轮门槛 审查项（核对为真）：p2p 白名单判据此前在**四处**各抄一份写法
  //   （handleCommand 私聊边界 / askApprovalCard / approverChatFor / exit_plan_mode 接管），
  //   口径同一、字面各异——连审六轮每次都在担心漂移，这次收成唯一入口。
  //   语义＝**fail-closed 白名单**：只有 bot 的 chatKinds 里**明确记为 p2p** 的会话才算私聊；
  //   bot 缺失、chatKinds 未建、类型未知（group/没有记录）一律 ⇒ false（不许当私聊放行）。
  //   同批教训：黑名单判法（只认 kind==='group'）把"未知"洗成合法，22/25 轮已两次判红。
  async function handleCommand(bot, chat, chatId, cmd) {
    const resolved = resolveCommandName(cmd.name)
    if (!resolved) return false
    // 🔒 私聊边界（2026-10-06：「卡片只在私聊去做审核、切换模型这些动作」）：
    //   需要**真人点按钮**的动作（切模型／目标模式／计划审批卡）不在群聊发卡 —— 这一条同时把
    //   "谁能点"的身份问题从根上关掉：群里随便一个人翻到卡就能替会话主人切模型/批计划。
    // 🔴 第二十五轮门槛 MEDIUM#1（核对为真）：原来是**黑名单**（只拒确认过的群）⇒ 类型未知的
    //   会话会被当成合法私聊放行这三条命令，与同批 `approverChatFor`/`askApprovalCard` 的
    //   p2p 白名单口径不一致。改成：**只认已确认为 p2p 的会话**（fail-closed）。
    // 🔴 同轮 MEDIUM#3（核对为真）：管理/刹车子命令不吃开关与能力闸——群会话被 GUI 拖进
    //   计划模式后，唯一退出入口就是 /plan off；拒它＝锁车。只有"进入/退出运行"才上闸。
    //   （isManageCmd 判据见下方私聊边界处。）
    // 🔴 第三十六轮门槛 MEDIUM（核对为真，**收窄**上面第二十五轮的分类）：`/goal clear`、
    //   `/goal edit <文>` 是**改动目标本体**的动作，不是刹车——留在豁免清单＝群里任何人
    //   @ 一下就能清空/劫持会话主人的目标，正是本批次到处收紧的授权边界。
    //   豁免只保留真刹车与只读：pause（停火车）、无参数（查状态）；
    //   锁车论证对它们成立（跑着的目标在花钱，pause 必须随叫随到），clear/edit 不在此列。
    // 🔴 第四十轮门槛 MEDIUM（核对为真）：`resume` 原来混在豁免里＝**三道闸全跳**——群里
    //   任何人 @ 一下就能把暂停的目标重新点跑（恢复烧钱），和第三十六轮收 clear/edit 是
    //   同一个洞。**resume 是"开车"不是"刹车"**：它不该有锁车论证（火车已停，拦着不亏），
    //   收回后与建目标同规——私聊边界+开关+能力闸逐一过（卡片口 8572 早就在 goalEnabled
    //   之后，命令/卡片两通道口径就此对齐）。
    // 🔴 第二十六轮门槛 审查项：嵌套三元改 if/else。
    // 🔴 第二十七轮门槛 MEDIUM#2（核对为真）：**分类判据必须钉"原样大小写"，不是 lowercase**——
    //   执行侧 `cmd.arg !== 'off'` / `cmd.arg === 'off'`（3837/3853）是**大小写敏感**的，
    //   旧写法 `/plan OFF` 会被我判成刹车而绕过私聊边界+开关+能力闸，落进执行侧却按
    //   「带正文 ⇒ 进计划模式并起回合」处理＝绕过整批闸门去**开车**。goal 侧 harness 的
    //   大小写语义本机不可证（命令包不在本地），同口径从严：只认原样小写子命令是刹车，
    //   大写形式一律先过闸门（群里想刹车就好好打小写——刹车入口不丢，只是不惯着大小写漂移）。
    //   第二十八轮 审查项：同因删掉了 lowercase 化的 `cmdWord` 死声明——留着它，下一个改这段的人
    //   很可能把它当活判据接回去，大小写绕闸当场复发。
    const rawArg = String(cmd.arg || '').trim()
    // 🔴 第三十六轮门槛 MEDIUM：豁免面收窄——clear/edit 已移出（改动目标本体＝受闸动作）。
    // 🔴 第四十轮门槛 MEDIUM：resume 也已移出（重新开跑＝开车，不是刹车，见上方判据注）。
    // 🔴 第四十九轮 审查项：判据本体移到 `isBrakeSubcommand`（与入站尾队列共用，见其注释）。
    const isManageCmd = isBrakeSubcommand(resolved, rawArg)
    // 🔴 第四十二轮门槛 审查项（核对为真）：原来 `Boolean(bot) &&` 把 bot 缺失洗成
    //   "notP2p=false ⇒ 闸整个跳过"＝与本函数头注释立的 fail-closed 口径**相反**
    //   （isP2pChat 对 falsy bot 本就返回 false，五个兄弟消费点都是裸用法）。去掉包装。
    const notP2p = !isP2pChat(bot, chatId)
    // 🔴 第二十八轮门槛 审查项：受这道边界的命令清单收**唯一来源**——原来内联枚举、
    //   MODE_SWITCH、COMMAND_CAPABILITY 三处各写各的，加减开关位时漏改一处就静默少一道闸。
    if (!isManageCmd && notP2p && P2P_GATE_COMMANDS.indexOf(resolved) >= 0) {
      console.log('[fs] 私聊边界拒绝: /' + resolved + ' 非确认私聊不受理（群或类型未知都不发卡） chat=' + String(chatId))
      await sendPlainText(bot, chatId,
        '/' + resolved + ' 需要在**私聊**里进行（这类操作会改动这个会话的模型/计划/目标，'
        + '群里人人可点不合适）。直接私聊我发同样一条即可。')
      return true
    }
    // 🔒 A2/A3 两模式独立开关（维护者 内部记录「三个独立开关，默认全关」＋ 内部记录「plan/goal 至今
    //   没有真开关」）：**bot 级总闸，默认关** —— 关着时 /plan、/goal 直接不受理（可见回执+留痕），
    //   连能力闸都不必走（表里批了也不放行：开关是"这个 bot 有没有这项功能"，表是"这个人有没有"）。
    // 🔴 第二十四轮门槛 MEDIUM#7（核对为真）：**"退出/刹车"类子命令不吃开关与能力闸**——
    //   开关关 ≠ 会话没停在计划模式里（GUI 起的计划模式桥管不着），目标状态又跨重启存活；
    //   拦住 `/plan off`、`/goal pause` ＝把用户锁在正在跑的火车上（目标模式还在花钱
    //   却按不下暂停）。只有"进入/创建"与"改动本体"（clear/edit，第三十六轮 MEDIUM 归位；
    //   resume，第四十轮 MEDIUM 归位——恢复续跑＝重新开车花钱，无锁车论证）才上闸。
    //   （isManageCmd 判据见上方私聊边界处。）
    const MODE_SWITCH = { plan: 'planEnabled', goal: 'goalEnabled' }
    const switchKey = MODE_SWITCH[resolved]
    if (switchKey && !isManageCmd && !(bot && bot.cfg && bot.cfg[switchKey] === true)) {
      console.log('[fs] 开关拒绝: /' + resolved + ' 未启用（bot=' + String(bot && bot.cfg && bot.cfg.name)
        + ' 需配置 ' + switchKey + '=true）chat=' + String(chatId))
      await sendPlainText(bot, chatId,
        '/' + resolved + ' 功能当前未启用（本 bot 的' + (resolved === 'plan' ? '计划' : '目标')
        + '模式开关是关的）。需要启用请让管理员在飞书桥配置里打开 `' + switchKey + '`，'
        + '启用后本人还需通过能力审批。')
      return true
    }
    // 🔒 能力闸（2026-10-06：「所有的功能开关我来批准，批准以后就入表」）：
    //   这四类动作按**人**查 `capability_grants.json`，没有有效授权＝拒 + 发起申请。
    //   总闸 `capabilityGuard` 关时 `requireCapability` 直接放行（＝与今日行为一字不差）。
    //   命令路径拿不到 `evt`（两个调用点都在事件链上分流走了），所以发言人在入站时已记进
    //   `chatPeers`（＝这条会话最近一次说话的人），命令就是这个人发的。
    const COMMAND_CAPABILITY = { model: 'model', goal: 'goal', plan: 'plan' }
    const wantCap = COMMAND_CAPABILITY[resolved]
    if (wantCap && !isManageCmd) {
      // 🔴 第四十轮门槛 审查项（核对为真）：写入侧 noteChatPeer 与 isP2pChat 都用 String(chatId)
      //   归一，这里却拿原值查——非串 chatId 一旦流到 ⇒ 静默查空 ⇒ 把有授权的人误拒成
      //   "认不出你的身份"。读取侧同口径归一。
      const peerKey = String(chatId)
      const peerOu = String((bot && bot.chatPeers && bot.chatPeers.get(peerKey)) || '')
      const peerUnion = String((bot && bot.chatPeerUnions && bot.chatPeerUnions.get(peerKey)) || '')
      // 🔴 第三十六轮门槛 审查项：传 getter，roster 解析推迟到总闸判开之后（关＝零 I/O 零新日志）。
      if (requireCapability(bot, chatId,
        () => ({ open_id: peerOu, union_id: peerUnion, name: rosterNameFor(bot, peerOu, peerUnion) }),
        wantCap, 'cmd:/' + resolved)) return true
    }
    if (resolved === 'help') {
      await sendPlainText(bot, chatId,
        '/new [名称] 新建会话\n/switch 选工作区（第一步）→ 点进去再选该工作区的会话\n/switch <工作区序号> 看该工作区的会话 ｜ /switch <工作区序号> new 在该工作区新建 ｜ /switch <工作区序号> <会话序号> 接管\n/list 列出当前工作区的会话\n/plan [off] 计划模式开关\n/goal <目标> 目标模式（自动续轮，每轮进度发到飞书）\n/goal (无参数) 查看目标状态 ｜ /goal pause（刹车随叫随到）｜ /goal resume|clear|edit（改动运行＝需开关开启+本人获批+私聊）\n/compact 压缩上下文（agent 空闲时才可用）\n/model 切换模型（发一张卡，点一下即切）\n/stop 停止当前任务\n/help 帮助')
      return true
    }
    if (resolved === 'model') {
      // 2026-10-02：「飞书上切换不了模型，你现在能发个卡片给我选择吗」
      const agent = await commandAgent(bot, chat)
      if (!agent) {
        await sendPlainText(bot, chatId, '当前没有可用会话：先发一条普通消息建立会话，再 /model。')
        return true
      }
      const arg = String(cmd.arg || '').trim()
      const target = await resolveModelTarget(arg)
      if (target && target.error) {
        // 🔴 这一条日志服务**两种**失败（多命中＝名字有但含糊／零命中＝名字不在清单／
        //   清单为空＝无从判断），原来只写「没这个名字」⇒ 按它筛 journal 会把含糊事件
        //   误判成"名字不存在"（第二十一轮门槛 审查项，核对为真）。arg 留**原文**不消毒：
        //   消毒只面向出站正文，取证不能被消毒污染（与「日志留宿主原文」同一条口径）。
        console.log('[fs] /model 文字档无法解析: arg=' + arg + ' → ' + target.error.replace(/\n/g, ' | '))
        await sendPlainText(bot, chatId, target.error)
        return true
      }
      if (target) {
        try {
          const sel = await switchModelForAgent(agent, target.provider, target.model)
          // 🔴 内部记录：回执四分支——**「✅ 已切换」只允许出现在"默认值落地已验证"的场合**
          //   （验收标准 D）；未落地就明说「只对下一条生效、默认值未写入」并给下一步。
          // 🔴 第四十七轮 审查项：四分支判据树收进 modelSwitchReceipt（文案见该函数注释）。
          const rcText = modelSwitchReceipt(sel)
          await sendPlainText(bot, chatId, rcText.text)
        } catch (error) {
          // 内部记录：点击档有 `[fs] /model 切换失败: +stack`，文字档原来**一行都不留**
          //   ⇒ 实测两条失败消息在 journal 里查无痕迹，只能靠翻聊天消息才拿到报错原文。
          //   同一条判据不能只落一处，补成同规格留痕。
          console.log('[fs] /model 切换失败(文字档): ' + String(error && error.stack || error))
          await sendPlainText(bot, chatId,
            '切换失败：' + modelSwitchFailureText(error) + '\n要重试就发 `/model`。')
        }
        return true
      }
      await sendModelPicker(bot, chatId, agent)
      return true
    }
    if (resolved === 'stop') {
      // 2026-10-02：改用 commandAgent（活会话 → resume 持久化会话），
      // 空闲久了也能直接下命令，不再要求"先发一条普通消息"。
      const agent = await commandAgent(bot, chat)
      if (!agent) {
        await sendPlainText(bot, chatId, '当前没有可用会话：先发一条普通消息建立会话，再 /stop。')
        return true
      }
      try {
        console.log('[fs] /stop: cancelling live agent ' + agent.id)
        agent.cancel({ kind: 'user' })
        console.log('[fs] /stop: cancel() returned without throwing')
        await sendPlainText(bot, chatId, '已发送停止指令。')
      } catch (error) {
        console.log('[fs] /stop: cancel threw: ' + String(error && error.stack || error))
        await sendPlainText(bot, chatId, '停止失败：' + String(error && error.message || error))
      }
      return true
    }
    if (resolved === 'plan') {
      const active = chat.sessions[chat.activeIndex]
      const agent = await commandAgent(bot, chat)
      // 2026-10-01：飞书 agent 的提问水位线必须挂到 agent scope（只挂根级会被 GUI 桥接
      // 抢答，计划审批只到电脑端）——见 handleUserQuestionRequest 上方注释。
      bindFeishuAgentQuestions(agent)
      bindFeishuAgentApproval(agent)
      if (!agent) {
        await sendPlainText(bot, chatId, '当前没有可用会话：先发一条普通消息建立会话，再 /plan。')
        return true
      }
      // Prefer the harness commands registry (plan-mode registers /plan
      // there); fall back to the injected planMode service directly.
      // ctx.get('planMode') misses the service across bundle scopes (2026-08-15).
      // 命令**可能在执行中就把正文投进会话并起一个回合**（/plan <正文>）⇒ 游标必须在
      // execute 之前取，否则那一轮已产生的步骤会被新卡的游标跳过（又一次「看不见」）。
      const seqBeforeForPlan = sessionEvents(agent.session).length
      let planMode
      try {
        const commands = ctx.get('commands')
        if (commands && typeof commands.execute === 'function') {
          const line = cmd.arg ? '/plan ' + cmd.arg : '/plan'
          // ⚠️ 签名是 execute(agent, line, **submittedAttachments**, signal) —— signal 在第 **4** 位！
          // 旧代码把 signal 传在第 3 位 ⇒ 真正进去的 signal=undefined ⇒ 注册表里 `signal.aborted`
          // 当场抛 TypeError（被下面的 catch 吞掉 → 静默走兜底分支）。
          // ⚠️ 第 3 位**必须是数组**（`NO_ATTACHMENTS = Object.freeze([])`）：传 undefined 会在
          //    注册表里读 `submittedAttachments.length` 再抛一次（2026-10-01 第二次真机报错）。
          const exec = await commands.execute(agent, line, [], new AbortController().signal)
          if (exec !== undefined) {
            const text = exec.result && exec.result.text ? exec.result.text : 'ok'
            await sendPlainText(bot, chatId, text)
            // 2026-10-01 维护者 报障：「我发了这个计划模式的启动给你……飞书上没有看到卡片」。
            // 根因：/plan <正文> 被 harness 解释成「开计划模式 + 把正文当用户消息起一个真回合」
            // （会话 <session_id> seq 721→725 实证），而命令通道只发一句纯文本回执就
            // return ⇒ 那一整轮（16 步）**没有任何卡片持有它**，维护者 完全看不到过程。
            // 修法：把「已起回合 + 事件游标」交回 handleInbound，走普通回合的建卡/封口。
            // 判据只认 harness 自身语义：只有**带正文**（且非 off）时 plan-mode 才
            // agent.steer(正文)（dsh-plan-mode/lib/index.js:217）；/plan 与 /plan off
            // 都只切开关、不起回合。
            if (cmd.arg && cmd.arg !== 'off') {
              return { turnStarted: { agent, seqBefore: seqBeforeForPlan } }
            }
            return true
          }
          console.log('[fs] /plan: commands.execute resolved nothing, falling back')
        }
      } catch (error) {
        console.log('[fs] /plan via commands failed: ' + String(error && error.message || error))
        reportCommandFailure(agent, bot, chatId, '/plan', error)
      }
      planMode = getPlanModeRef()
      if (!planMode || typeof planMode.set !== 'function') {
        await sendPlainText(bot, chatId, '计划模式不可用（plan-mode 插件未装载）。')
        return true
      }
      const off = cmd.arg === 'off'
      const outcome = planMode.set(agent, !off)
      await sendPlainText(bot, chatId, off
        ? '已退出计划模式（' + outcome + '）。'
        : '已进入计划模式（' + outcome + '）。提交计划时我会通过评审卡片请你确认。')
      return true
    }
    if (resolved === 'goal') {
      const active = chat.sessions[chat.activeIndex]
      const agent = await commandAgent(bot, chat)
      if (!agent) {
        await sendPlainText(bot, chatId, '当前没有可用会话：先发一条普通消息建立会话，再 /goal <目标>。')
        return true
      }
      // 目标模式（2026-09-16）：走与 /plan 同一条命令通道 —— command-goal 插件
      // 已在 `commands` 注册表登记 /goal，能正确处理 <目标>|pause|resume|clear|edit。
      const line = cmd.arg ? '/goal ' + cmd.arg : '/goal'
      let handled = false
      try {
        const commands = ctx.get('commands')
        if (commands && typeof commands.execute === 'function') {
          const exec = await commands.execute(agent, line, [], new AbortController().signal)
          if (exec !== undefined) {
            const text = exec.result && exec.result.text ? exec.result.text : 'ok'
            await sendPlainText(bot, chatId, normalizeGoalReply(text))
            handled = true
          } else {
            console.log('[fs] /goal: commands.execute resolved nothing, falling back')
          }
        }
      } catch (error) {
        console.log('[fs] /goal via commands failed: ' + String(error && error.message || error))
        reportCommandFailure(agent, bot, chatId, '/goal', error)
      }
      if (handled) return true
      // 兜底：命令注册表不可用时直接调 goals 服务（只覆盖创建；其余子命令提示用法）。
      const goals = ctx.get('goals')
      if (!goals || typeof goals.create !== 'function') {
        await sendPlainText(bot, chatId, '目标模式不可用（goal 插件未装载）。')
        return true
      }
      if (!cmd.arg || /^(pause|resume|clear|edit)(\s|$)/iu.test(cmd.arg)) {
        // 🔴 第四十一轮门槛 审查项（措辞跟上归闸）：pause 是刹车随叫随到；resume/clear/edit
        //   改动运行（第四十轮 MEDIUM 起与建目标同规），提示里讲清前提，别把人引进取缔路径。
        await sendPlainText(bot, chatId, '用法：/goal <目标> ｜ /goal（查看状态）｜ /goal pause ｜ /goal resume ｜ /goal clear ｜ /goal edit <新目标>（resume/clear/edit 需目标开关开启、本人获批且在私聊进行）')
        return true
      }
      try {
        const view = goals.create(agent, { objective: cmd.arg })
        await sendPlainText(bot, chatId, '目标已创建：' + view.objective
          + '（轮数 ' + view.roundsStarted + '/' + view.maxGoalRounds + '）\n\n' + GOAL_START_HINT)
      } catch (error) {
        await sendPlainText(bot, chatId, '创建目标失败：' + String(error && error.message || error))
      }
      return true
    }
    if (resolved === 'compact') {
      // 压缩上下文（2026-10-01 要求）：harness 的 `@deepseek-ai/dsh-command-compact`
      // 已在 `commands` 注册表登记 `/compact`（无参数，内部走 `compaction.compactNow`）。
      // ⚠️ 已知前置条件：**agent 必须空闲**，否则上游返回 busy
      //   （"this process has an active compaction, or the agent is not idle"）。
      // 旧实现的问题：`compact` 不在 COMMANDS 白名单里 ⇒ `/compact` 被当成**普通消息**发给模型，
      // 压缩根本不会发生（用户以为按了、实际什么都没做）。
      const active = chat.sessions[chat.activeIndex]
      const agent = await commandAgent(bot, chat)
      if (!agent) {
        await sendPlainText(bot, chatId, '当前没有可用会话：先发一条普通消息建立会话，再 /compact。')
        return true
      }
      let handled = false
      try {
        const commands = ctx.get('commands')
        if (commands && typeof commands.execute === 'function') {
          const exec = await commands.execute(agent, '/compact', [], new AbortController().signal)
          if (exec !== undefined) {
            const text = exec.result && exec.result.text ? exec.result.text : 'ok'
            await sendPlainText(bot, chatId, '🗜️ 压缩上下文：' + text)
            handled = true
            console.log('[fs] /compact executed for ' + agent.id)
          } else {
            console.log('[fs] /compact: commands.execute resolved nothing')
          }
        }
      } catch (error) {
        console.log('[fs] /compact via commands failed: ' + String(error && error.message || error))
        await sendPlainText(bot, chatId, '压缩失败：' + String(error && error.message || error))
        reportCommandFailure(agent, bot, chatId, '/compact', error)
        return true
      }
      if (!handled) {
        await sendPlainText(bot, chatId,
          '压缩不可用：命令注册表里没有 /compact（`dsh-command-compact` 未装载），或当前没有可压缩的历史。')
      }
      return true
    }
    if (resolved === 'new') {
      // 2026-10-02 维护者 实证：他把整段 /help 输出当消息发过去（正文以 /new 开头），
      // splitCommand 把所有空白压成单空格 ⇒ 后面几十行全成了会话名，
      // 建出来的名字是**一整段帮助文本**。修法：
      //   ① 只取 rawArg 的**首行**（多行粘贴只认第一行）② 折叠空白 + 修剪 ③ 超长**拒绝**。
      // ⚠️ 校验必须排在"停掉旧会话"**之前** —— 否则一个被拒绝的 /new 先把你的当前会话杀了。
      const nameArg = String((cmd.rawArg !== undefined && cmd.rawArg !== null) ? cmd.rawArg : (cmd.arg || ''))
        .split('\n')[0].replace(/\s+/g, ' ').trim()
      if (nameArg.length > NEW_NAME_MAX) {
        // 补一行留痕（0.8.20 段①）：这条拒绝原先只发飞书回执、零 console.log，
        // 事后查 journal 会误判成"/new 没进命令支"——本次 内部记录 取证就绕了这段弯路。
        console.log('[fs] /new rejected: session name too long (' + nameArg.length
          + ' chars, limit ' + NEW_NAME_MAX + '), previous session untouched')
        await sendPlainText(bot, chatId,
          '会话名太长（' + nameArg.length + ' 字，上限 ' + NEW_NAME_MAX + '）—— **没有新建**，你的当前会话未受影响。\n'
          + '请用简短名称重发：「/new 足球复盘」\n'
          + '（你发的开头是：' + nameArg.slice(0, 30) + '…）')
        return true
      }
      // 2026-09-27（维护者 实证：/new 之后旧会话没被停 → 同一个群里有**两个**活会话各自发卡，
      // 卡片/用户消息 = 1.82:1，用户看到"一个内容发两次"）：切新会话前先把旧会话停掉。
      // 用与 /stop 同一套 live lookup（缓存句柄可能指向 hmr 后的陈旧实例）。
      const prev = chat.sessions[chat.activeIndex]
      let stoppedPrev = null
      if (prev) {
        let prevAgent = null
        try {
          const agents = ctx.get('agents')
          const list = agents && typeof agents.list === 'function' ? agents.list() : []
          prevAgent = list.find((x) => x && x.id === prev.id) || null
        } catch (error) {
          console.log('[fs] /new live lookup failed: ' + String(error && error.message || error))
        }
        if (!prevAgent && prev.handle) prevAgent = prev.handle.agent
        if (prevAgent) {
          try {
            prevAgent.cancel({ kind: 'user' })
            stoppedPrev = prev.id
            console.log('[fs] /new: cancelled previous live session ' + prev.id)
          } catch (error) {
            console.log('[fs] /new: cancel previous failed: ' + String(error && error.message || error))
          }
        } else {
          console.log('[fs] /new: previous session ' + prev.id + ' has no live agent (already idle)')
        }
      }
      const sessionId = 'fs-main-' + Date.now().toString(36)
      // 内部记录 fail-loud 回执：createDedicated 对「默认模型服务不可用」会抛错，
      // 这里不能让命令无响应——捕住并原样告诉用户（回执文案带根因，维护者 可直接照着处置）。
      let handle
      try {
        handle = await createDedicated(bot, sessionId)
      } catch (error) {
        console.log('[fs] /new create failed: ' + String(error && error.message || error))
        await sendPlainText(bot, chatId, '❌ 新会话创建失败：' + String(error && error.message || error)
          + '。稍后重发 /new；仍失败请查看桥日志。')
        return true
      }
      chat.sessions.push({ id: sessionId, label: nameArg || ('会话 ' + (chat.sessions.length + 1)), type: 'dedicated', gen: SESSION_GEN, handle })
      chat.activeIndex = chat.sessions.length - 1
      persistChats(bot, bot.chats)
      // 2026-10-02：回复必须用校验后的 nameArg，**不能用 cmd.arg** ——
      // cmd.arg 是整段压平文本（splitCommand 连换行一起压成空格）。
      // 只改 label 不改这里，就会出现「状态表里名字是对的、回复里还是一整段」的割裂
      //（实测：label=「[名称] 新建会话」，回复却回了全部 10 行）。
      // 🔴 内部记录（2026-10-12 指出本入口漏改）：/new 是「创建新会话」的
      // 最常用入口，卡面/回复**同样**按 维护者 定稿三行格式给工作区与模型（0.8.10 只改了
      // /switch 三个出口，漏了这里）。/new 不传 cwd ⇒ 用 bot 默认工作区；新会话还没跑过
      // 请求 ⇒ currentModelOf 走全局默认，正是「下一条消息会用的模型」（内部记录 口径）。
      const newCwd = String((bot.cfg && bot.cfg.workspace) || '')
      const newModel = currentModelOf(liveAgentForChat(chat)) || currentModelOf(null)
      await sendPlainText(bot, chatId, '**新建会话' + (nameArg ? '「' + nameArg + '」' : '') + '并切换成功**'
        + (newCwd ? '\n🗂 工作区：**' + workspaceLeaf(newCwd) + '**（路径:' + shortWorkspacePath(newCwd) + '）' : '')
        + (newModel && newModel.provider && newModel.model
          ? '\n🤖 模型：' + newModel.provider + '/**' + newModel.model + '**' : '')
        + (stoppedPrev ? '\n（旧会话 ' + stoppedPrev + ' 已停 —— 避免两个会话同时往这个群发卡）' : ''))
      return true
    }
    if (resolved === 'list') {
      // 2026-10-02（维护者 定稿 A 方案）：/list ＝ **当前工作区的会话**（不再只列"本聊天的会话"，
      // 也不再与工作区混淆）。当前工作区 ＝ 活跃会话的 cwd。
      const cands = await sessionCandidates(bot, chat)
      const wsRows = await buildWorkspaceRows(bot, chat, cands)
      const current = currentWorkspaceOf(bot, chat, cands)
      const wsIndex = wsRows.findIndex((r) => sameWorkspace(r.path, current.cwd))
      const ws = wsIndex >= 0
        ? wsRows[wsIndex]
        : { path: current.cwd, title: workspaceLeaf(current.cwd) }
      const rows = await buildSessionRows(bot, chat, ws, cands)
      // 会话下标只建一次（原来是每行 findIndex ⇒ O(n²)）；标题也别重算 ——
      // buildSessionRows 里的 r.title 已经是 "liveTitle 优先、日志回填兜底" 的同一结果（low）。
      const chatIndexById = new Map((chat.sessions || []).map((s, i) => [String(s.id), i]))
      // 顺手把读到的标题落盘（变了才写一次）：/list 是命令、不走消息路径，
      // 所以记录动作必须放在这里，否则"光发 /list"永远补不上真名。
      let titleChanged = false
      const lines = rows.map((r, i) => {
        const t = r.title
        const idx = chatIndexById.has(String(r.sessionId)) ? chatIndexById.get(String(r.sessionId)) : -1
        if (idx >= 0 && t && chat.sessions[idx].title !== t) { chat.sessions[idx].title = t; titleChanged = true }
        // 2026-10-04（方案 B）：标题与摘要**都显示** —— 原先 `t || r.summary` 是二选一（有标题就看不到内容）。
        const base = t || r.label || shortSessionId(r.sessionId)
        const flags = []
        if (r.current) flags.push('当前')
        else if (r.inChat) flags.push('本聊天')
        if (r.running) flags.push('🟡 跑着呢')
        // 摘要与主名不同才另起一行（没标题时会退化用 label/id，那种情况也不重复显示）
        const extra = (r.summary && r.summary !== base)
          ? '\n     <font color=\'grey\'>' + r.summary + '</font>' : ''
        return (r.current ? '▶ ' : '  ') + (i + 1) + '. ' + base
          + (flags.length ? '（' + flags.join('·') + '）' : '') + extra
      })
      if (titleChanged) { try { persistChats(bot, bot.chats) } catch { /* 落盘失败不影响展示 */ } }
      const head = '**工作区**：' + ws.title + '　`' + (ws.path || '?') + '`'
        + (wsIndex >= 0 ? '（第 ' + (wsIndex + 1) + ' 个，共 ' + wsRows.length + ' 个）' : '（未在注册表里）')
        // 与二级卡片同口径：截断时如实说明总数，别把"列出来的条数"当成"一共这么多"。
        + (Number(rows.candidateCount) > rows.length
          ? '\n<font color=\'grey\'>该工作区共 ' + rows.candidateCount + ' 个会话，这里按最近活跃列前 '
            + rows.length + ' 个（另有 ' + (rows.candidateCount - rows.length) + ' 个更早的未列出）</font>'
          : '')
      const tail = (rows.length && wsIndex >= 0)
        ? '发 `/switch ' + (wsIndex + 1) + ' <序号>` 接管 ｜ `/switch ' + (wsIndex + 1) + ' new` 新建 ｜ `/switch` 换工作区'
        : '发 `/switch` 换工作区'
      await sendPlainText(bot, chatId, [head, ...(lines.length ? lines : ['（这个工作区还没有会话）']), tail].join('\n'))
      return true
    }
    if (resolved === 'switch') {
      // 0.7.17（stable 门禁）：稳定版不支持切换会话（维护者：员工一个会话就够）。
      if (resolveCardMode(bot, chatId) === 'stable') {
        await sendPlainText(bot, chatId, '🔒 稳定版不支持切换会话（该功能未对当前模式开放）。')
        return true
      }
      // 两级：无参数 = 工作区卡；<工作区序号> = 该工作区的会话卡；
      //        <工作区序号> new = 在该工作区新建；<工作区序号> <会话序号> = 接管。
      const arg = String(cmd.arg || '').trim()
      const cands = await sessionCandidates(bot, chat)
      const wsRows = await buildWorkspaceRows(bot, chat, cands)
      if (!wsRows.length) {
        await sendPlainText(bot, chatId, '没有可切换的工作区：先发一条普通消息建立会话。')
        return true
      }
      if (!arg) {
        await sendWorkspaceCard(bot, chatId, wsRows, undefined, currentWorkspaceOf(bot, chat, cands))
        return true
      }
      const parsed = /^(\d+)(?:\s+(\d+|new|新建))?$/iu.exec(arg)
      if (!parsed) {
        await sendPlainText(bot, chatId, '用法：`/switch`（选工作区）｜ `/switch <工作区序号>`（看它的会话）'
          + '｜ `/switch <工作区序号> new`（在该工作区新建）｜ `/switch <工作区序号> <会话序号>`（接管）')
        return true
      }
      const wsIndex = Number(parsed[1]) - 1
      const ws = switchRowByIndex(wsRows, wsIndex)
      if (!ws) {
        await sendPlainText(bot, chatId, '工作区序号无效：当前有 ' + wsRows.length + ' 个，先发 /switch 看列表。')
        return true
      }
      const second = (parsed[2] || '').toLowerCase()
      if (second === 'new' || second === '新建') {
        await applySwitch(bot, chat, chatId, ws, 'new')
        return true
      }
      const sessRows = await buildSessionRows(bot, chat, ws, cands)
      if (!second) {
        // ⚠️ 这里**必须**带上序号（门槛第四轮 medium）：卡片按钮里的 fs_i 取自 ws.index，
        // 缺了它按钮全带 fs_i=0 ⇒ 空工作区点「在这里新建会话」会在**第一个**工作区建会话。
        // （/list 分支里那句才是真死的，已删；这句是活的，当初一起删错了。）
        ws.index = wsIndex
        // 文字命令路径：给这次会话列表**新开一张卡**（带自己的 pending 记录）
        const rec = registerPendingSwitchCard({ token: randomUUID(), bot, chatId, timer: undefined, cardId: '', wsRows })
        await showSessionPage(bot, chatId, ws, rec, sessRows, 0)
        return true
      }
      const row = switchRowByIndex(sessRows, Number(second) - 1)
      if (!row) {
        await sendPlainText(bot, chatId, '会话序号无效：该工作区有 ' + sessRows.length + ' 个会话，'
          + '先发 /switch ' + (wsIndex + 1) + ' 看列表。')
        return true
      }
      await applySwitch(bot, chat, chatId, row, 'takeover')
      return true
    }
    return false
  }

  // ---- inbound message handling ----------------------------------------------
  function normalizeEvent(data) {
    const d = data && typeof data === 'object' ? data : {}
    const message = d.message || (d.event && d.event.message) || {}
    const sender = d.sender || (d.event && d.event.sender) || {}
    return {
      message_id: message.message_id,
      message_type: message.message_type,
      // 2026-10-02 修复：附件下载那条链读的是 `msg_type`（见 downloadInboundFile），
      // 而这里**只**给了 `message_type` ⇒ 文件/图片消息恒判"没有 key" ⇒ 被静默丢弃
      // （web.log 里连一条 `inbound file saved` / `download failed` 都没有）。
      // 两个键都给：新读法用 msg_type，旧读法照旧能用 message_type。
      msg_type: message.message_type,
      chat_id: message.chat_id,
      chat_type: message.chat_type,
      content: message.content,
      // 2026-10-04：群聊"@ 才回复"判据需要 mentions（消息级；部分客户端只在 content 里带）
      mentions: Array.isArray(message.mentions) ? message.mentions : undefined,
      create_time: message.create_time,
      // 改造⑤（2026-10-01）：引用回复的上下文 —— parent_id=被引用的那条消息，
      // root_id=该话题的根消息。旧实现整条丢弃，agent 因此看不出 维护者 在回哪张卡。
      parent_id: message.parent_id,
      root_id: message.root_id,
      thread_id: message.thread_id,
      sender,
      // 内部记录（2026-11-07）：把**事件幂等键**带下来。飞书的幂等粒度是信封里的
      //   `header.event_id`，归一化层原来把它整个丢掉 ⇒ 下游只能用 message_id 判重，
      //   拦不住"同一 event 换信封重投"（卡片回调重投更是完全没判据）。原样留一份 raw。
      event_id: String((d.header && d.header.event_id) || d.event_id || ''),
      __raw: d,
    }
  }

  function extractText(contentJson) {
    try {
      const parsed = JSON.parse(contentJson || '{}')
      // Plain text (mobile client): {"text":"...","mentions":[...]}
      if (typeof parsed.text === 'string') {
        const mentions = parsed.mentions
        if (!mentions || !Array.isArray(mentions)) return parsed.text
        let out = parsed.text
        for (const m of mentions) {
          if (m && typeof m.key === 'string' && typeof m.denote_text === 'string') {
            out = out.split(m.key).join(m.denote_text)
          }
        }
        return out
      }
      // Rich-text post (desktop client): {"title":"...","content":[[{tag,text},...],...]}
      // PC 端发的普通文本是 post 格式，不解析会被静默丢弃（2026-09-01 事故）。
      if (Array.isArray(parsed.content)) {
        const parts = []
        for (const para of parsed.content) {
          if (!Array.isArray(para)) continue
          for (const el of para) {
            if (!el || typeof el !== 'object') continue
            // P0-7（0.8.0 互认）：post 里的 at/person 元素**没有 text 字段**，
            // 旧实现整段跳过 ⇒ "@ 谁"在正文里凭空消失。还原成 @名字。
            if (el.tag === 'at' || el.tag === 'person') {
              let nm = ''
              if (typeof el.user_name === 'string') nm = el.user_name
              else if (typeof el.name === 'string') nm = el.name
              parts.push('@' + (nm || '某人'))
              continue
            }
            if (typeof el.text === 'string') parts.push(el.text)
          }
        }
        return parts.join(' ').trim()
      }
      return ''
    } catch {
      return ''
    }
  }

  // ---- P0-1 入站互认（0.8.0，2026-10-05 真机取证 V1/V2 定案）------------------
  // 旧实现只替换 content 内嵌 mentions 的 denote_text，而标准事件里该路径从不触发
  // ⇒ 正文残留 `@_user_1` 占位符原样送进 agent。下面三个函数把根级 mentions 接上。

  // mentions[].id 有字符串/对象双形态（与 isBotMentioned 同口径），统一成对象。
  function mentionFooter(list, bot) {
    if (!list || !list.length) return ''
    if (!identityGuardOn(bot)) {
      // 关闸：被 @ 的是谁、是人是机器仍要说（不然 agent 不知道这句话在对谁讲），但不带 id。
      const bare = []
      for (const m of list) {
        bare.push('@' + (m.name || '未署名') + '(' + (mentionedTypeIsAgent(m.type) ? 'bot' : 'user') + ')')
      }
      return '\n' + MENTION_FOOTER_TAG + bare.join('；') + '\n'
    }
    const seg = []
    for (const m of list) {
      const who = m.name || '未署名'
      const kind = mentionedTypeIsAgent(m.type) ? 'bot' : 'user'
      const id = m.openId || m.unionId || ''
      seg.push('@' + who + '(' + kind + (id ? ' id=' + id : '') + ')')
    }
    return '\n' + MENTION_FOOTER_TAG + seg.join('；') + '\n'
  }

  // P0-3（0.8.0 agent 互认）：发送方标注 —— 常规回合 / 插话两处同构逻辑收口在这里。
  // identityGuard 关时不再把裸 ou 贴进 label（agent 分不清人/机器人，且像 id 的文本
  // 容易被模型当"凭据"）；明细行只进送 agent 的会话文本，**卡片链完全不感知**。
  // 🔒 授权不读这里的任何字段，仍只走 resolver.resolve(openId)→store。
  // 取证 V2（2026-10-04 真机）：bot 发的消息 sender_type 实测为 **'bot'**（不是 'app'）。

  // ---- P0-4 bot roster（跨应用 id 目录；由 scripts/collect_bot_roster.mjs 生成）----
  // open_id 是应用视角值 ⇒ "同一个东西在 7 个应用里长 7 个样"。roster 用 union_id 当
  // join 主键（名字实测会漂移，不能当键）。热读节奏对齐 10s 配置重载：mtime 变了才读盘。
  const rosterState = { mtime: 0, data: null, badMtime: 0, missLogged: new Set() }
  function loadBotRoster() {
    const p = join(configDir(), 'bot_roster.json')
    let mtimeMs = 0
    try { mtimeMs = statSync(p).mtimeMs } catch {
      rosterState.mtime = 0
      rosterState.data = null
      return null   // 文件不在 ⇒ 正常降级（认不出名字），不是错误
    }
    if ((rosterState.data && mtimeMs === rosterState.mtime) || mtimeMs === rosterState.badMtime) {
      return rosterState.data
    }
    try {
      rosterState.data = JSON.parse(readFileSync(p, 'utf8'))
      rosterState.mtime = mtimeMs
    } catch (error) {
      // 🔴 门槛（第十二轮 LOW）：失败也要**记下已经试过这一版**。原来只记成功的那版 mtime ⇒
      //   一个长期坏掉的 bot_roster.json 会让**每条入站**都重读一遍文件、重打一行日志
      //   （loadBotRoster 在收信标注与 @ 解析里逐条被调）＝日志刷屏 + 每条消息一次同步 IO。
      //   文件被修好时 mtime 必然再变 ⇒ 既不刷屏也不会漏掉新内容；坏文件仍用上一份好的。
      if (rosterState.badMtime !== mtimeMs) {
        console.log('[fs] roster parse failed: ' + String(error && error.message || error))
        rosterState.badMtime = mtimeMs
      }
      return rosterState.data
    }
    return rosterState.data
  }

  // id → 名字 反查：bots 优先（V4 取证：bot 的寻址 id = 它 bot/v3/info 的自身 ou，
  // 各视角事件里看到的就是它 ⇒ 直接比对 views 值），再 people（本 bot 视角视图）。
  // 查不到返回 '' 并**留痕**（roster miss，同 id 只记一次）—— 不静默：改名失联要能看到。
  function rosterNameFor(bot, openId, unionId) {
    const r = loadBotRoster()
    if (!r) return ''
    const myApp = String((bot && bot.cfg && bot.cfg.appId) || '')
    for (const row of r.bots || []) {
      if (unionId && row.union_id && row.union_id === unionId) return row.name || ''
      for (const v of Object.values(row.views || {})) {
        if (openId && v === openId) return row.name || ''
      }
    }
    for (const row of r.people || []) {
      if (unionId && row.union_id === unionId) return row.name || ''
      const v = row.views && openId ? row.views[myApp] : ''
      if (v && v === openId) return row.name || ''
    }
    const missKey = openId || unionId
    if (missKey && !rosterState.missLogged.has(missKey)) {
      // 只为"同一个 id 不重复刷屏"，不是目录 ⇒ 有界即可（第六轮门槛 LOW：原来只增不减，
      // 长跑进程会每个未识别 id 留一条永久条目，正是 `rememberBounded` 修掉的那类泄漏）。
      if (rosterState.missLogged.size >= 500) rosterState.missLogged.clear()
      rosterState.missLogged.add(missKey)
      console.log('[fs] roster miss (id not in bot_roster.json): ' + missKey.slice(0, 12) + '…')
    }
    return ''
  }


  // ---- P1 出站 @（0.8.0 agent 互认）----
  // 取证 V4（2026-10-05 真机）：卡片 markdown `<at id=ou>名</at>` 与 post 的 tag:"at" **都**能
  // 让被 @ 的 bot 收到事件（post 必须包 zh_cn 层，否则 code 230001）。
  // bot 的寻址 id = 它**自己应用视角**的 ou（V2：对方群里认的就是这个值）；
  // 人必须用**本 bot 视角**的 ou —— open_id 是应用视角值，拿错视角 = @ 了个寂寞。
  const identMapState = { mtime: 0, badMtime: 0, people: [] }
  function identityMapPeople() {
    // roster 不在时的 name→id 兜底：identity_map 主表（people[] 带 name/aliases/open_ids{app:ou}）
    const p = identityMapPath()
    if (!p) return []
    let mt = 0
    try { mt = statSync(p).mtimeMs } catch { return [] }
    if (identMapState.mtime === mt || identMapState.badMtime === mt) return identMapState.people
    try {
      const d = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))
      identMapState.people = Array.isArray(d.people) ? d.people : []
      identMapState.mtime = mt
    } catch {
      // 同 roster：坏表也要记下试过这一版，否则每个查不到的名字都把整表重读+重 parse 一遍
      //   （这张表是**同步**读的，且发生在卡片每重组一次的路径上）。
      identMapState.badMtime = mt   // 用上一份，不清空
    }
    return identMapState.people
  }

  // 🔴 本地增量表（`identity_map.local.json`）——第十三轮 MEDIUM#3：
  //   「**本机 bot 视角**的 ou」就写在这张表里（每台一份、不参与同步），而内核
  //   `resolveActorJs` 是**主表＋增量合并**后才解析的。出站 @ 的 name→id 兜底原来只读主表
  //   ⇒ 只存在于增量的那个 ou 在这里**永远查不到**，明明认得出的人被发成「（未能 @ 出：X）」。
  //   口径与内核一致：**只按同名补 open_ids，不新增人名**（增量里主表没有的名字一律不算数）。
  const identLocalState = { mtime: 0, badMtime: 0, ids: new Map() }   // name -> open_ids
  function identityLocalIds() {
    const p = localMapPath()
    if (!p) return identLocalState.ids
    let mt = 0
    try { mt = statSync(p).mtimeMs } catch { return new Map() }
    if (identLocalState.mtime === mt || identLocalState.badMtime === mt) return identLocalState.ids
    try {
      const d = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))
      const ids = new Map()
      for (const per of (Array.isArray(d.people) ? d.people : [])) {
        const nm = String((per && per.name) || '')
        const o = per && per.open_ids
        if (nm && o && typeof o === 'object' && !Array.isArray(o)) ids.set(nm, o)
      }
      identLocalState.ids = ids
      identLocalState.mtime = mt
    } catch {
      identLocalState.badMtime = mt   // 坏表也记住试过这一版（同主表：整表同步 parse 很贵）
    }
    return identLocalState.ids
  }

  function resolveAtTarget(bot, chatId, name) {
    const r = loadBotRoster()
    const myApp = String((bot && bot.cfg && bot.cfg.appId) || '')
    const hits = new Set()
    if (r && myApp) {
      const chat = chatId ? (r.chats || {})[chatId] : null
      for (const row of r.bots || []) {
        if (!row || String(row.name || '') !== name) continue
        // 群里认得出才 @ 得出：本群 bot 名单存在时按它收窄（防跨群同名误 @）
        if (chat && Array.isArray(chat.bot_app_ids) && chat.bot_app_ids.length
          && !chat.bot_app_ids.includes(row.app_id)) continue
        const v = (row.views && row.views[row.app_id]) || (row.views && row.views[myApp]) || ''
        if (v) hits.add(String(v))
      }
      for (const row of r.people || []) {
        if (!row || String(row.name || '') !== name) continue
        if (chat && Array.isArray(chat.member_unions) && chat.member_unions.length
          && !chat.member_unions.includes(row.union_id)) continue
        const v = row.views && row.views[myApp]
        if (v) hits.add(String(v))
      }
    }
    if (!hits.size) {
      const localIds = identityLocalIds()
      for (const p of identityMapPeople()) {
        if (!p) continue
        const nm = String(p.name || '')
        const aliasHit = Array.isArray(p.aliases) && p.aliases.map(String).includes(name)
        if (nm !== name && !aliasHit) continue
        const v = (p.open_ids || {})[myApp]
        if (v) hits.add(String(v))
        // 本机 app 视角的 ou 往往**只**落在本地增量里 ⇒ 同名补一份（与内核同一口径）
        const lo = localIds.get(nm)
        const lv = lo && lo[myApp]
        if (lv) hits.add(String(lv))
      }
    }
    if (!hits.size) return { ou: '' }
    if (hits.size > 1) return { ou: '', ambiguous: true }
    return { ou: [...hits][0] }
  }

  // agent 写 `@[名字]` / `@「名字」` / `@all` ⇒ 展开成卡片 markdown 的真 @。
  // 🔴 未命中**保留原文并声明**（`（未能 @ 出：X）`），绝不发半截幽灵 @。
  // 幂等纯函数：只改**组装载荷**、不改 card.blocks ⇒ 用例 76 的水位口径不受影响；
  // 展开后的 `<at>` 不再含 token，重复展开是 no-op。

  // 🔴 第十四轮门槛 MEDIUM（核对为真）：原来的正则是**盲扫整篇**，不认识代码区。
  //   `@[名字]`/`@all` 这类字面量在本仓库的文档、工具说明、以及 agent 随手贴进卡片的
  //   diff/README/手册里**原样出现** ⇒ 被展开成一次**真 `<at id=…>`**：(a) 改写了作者写的
  //   内容（卡上的代码样例和源码不再一致）；(b) 真的去 @ 了那个人，而**出站 @ 正是唤醒
  //   对方 bot 入站事件的扳机**（P1 出站 @）。`(?![[(])` 那条已经证明"误命中"这一类被考虑过，
  //   只是漏了围栏/行内代码。⇒ 先切「代码 / 非代码」段，**只在非代码段展开**。
  const FENCE_LINE_RE = /^\s*(`{3,}|~{3,})/
  const INLINE_CODE_RE = /(`+)[^\n]*?\1/g
  // 切成 `{code,text}` 段：围栏（``` / ~~~）整段算代码（含围栏行本身），段内再按行内 `…` 切。
  // 只做「把文本按是否代码分区」，不认识 markdown 的其它语法 —— 够用且不会误伤正文。
  // 🔴 划定的边界（第十五轮门槛 LOW：4 空格/制表符缩进块不算代码，**明知并接受**）：
  //   卡片 markdown 是飞书渲染的，缩进在传输中本就不稳定；把"行首 4 空格"当代码块会
  //   连列表续行/引用正文一起误判成代码 ⇒ **漏展开**（真 @ 出不去，用户看到字面 `@[名字]`）。
  //   两害相权：误展开的代价是"多 @ 一次"，漏展开的代价是"功能不生效"，而缩进形态在
  //   本仓库真实流量里没出现过 ⇒ 只认围栏与行内反引号这两种**显式**标记。
  function splitCodeSegments(raw) {
    const segs = []
    const add = (code, text) => {
      if (!text) return
      const last = segs.length ? segs[segs.length - 1] : null
      if (last && last.code === code) last.text += text
      else segs.push({ code, text })
    }
    const lines = raw.split('\n')
    let buf = ''
    let bufCode = false
    let fence = ''
    const flush = () => { add(bufCode, buf); buf = '' }
    for (let i = 0; i < lines.length; i++) {
      const line = i + 1 < lines.length ? lines[i] + '\n' : lines[i]
      const open = FENCE_LINE_RE.exec(line)
      if (fence) {
        buf += line
        // 收栏：同种字符、不短于开栏长度（CommonMark 口径的简化版）
        if (open && open[1][0] === fence[0] && open[1].length >= fence.length) {
          flush(); bufCode = false; fence = ''
        }
        continue
      }
      if (open) { flush(); fence = open[1]; bufCode = true; buf += line; continue }
      buf += line
    }
    flush()
    const split = []
    for (const seg of segs) {
      if (seg.code) { split.push(seg); continue }
      let rest = seg.text
      let match
      INLINE_CODE_RE.lastIndex = 0
      while ((match = INLINE_CODE_RE.exec(rest))) {
        if (match.index > 0) split.push({ code: false, text: rest.slice(0, match.index) })
        split.push({ code: true, text: match[0] })
        rest = rest.slice(match.index + match[0].length)
        INLINE_CODE_RE.lastIndex = 0
      }
      if (rest) split.push({ code: false, text: rest })
    }
    return split
  }

  function expandAtTokens(bot, chatId, text) {
    const raw = String(text == null ? '' : text)
    if (raw.indexOf('@') < 0) return raw
    const missing = []
    const ambiguous = []
    let expanded = 0
    // 🔴 左右都要边界（第八轮门槛 LOW）：原来只有右侧负向前瞻 ⇒ 邮件地址 `foo@all.com`
    //   里的 `@all` 后面跟 `.` 会命中，被展开成一次**真·@ 全体**。左侧同理挡掉 `x@all`。
    // 🔴 `@[文本](链接)` 是 markdown 链接、不是 @ 人名 ⇒ 加 `(?![[(])` 让它在跟着
    //   `(`/`[`（引用式链接）时整条不匹配，保留原文，别把链接文字吃掉。
    //   🔴 第十一轮 审查项：`@「」` 这一支原来**没有左边界**（另两支都有），
    //     `x@「张三」`/`mail@「张」` 照样命中 ⇒ 和这一轮刚立的"左右都要边界"自相矛盾，
    //     幽灵 @ 的风险只堵掉了两支。三支一律补 `(?<![\w$])`。
    //   🔴 第十五轮门槛 LOW（核对为真）：`@all` 的右边界原来只排 `[A-Za-z0-9_]`，
    //     而 `-` 和 `.` **不在**其中 ⇒ `@all-hands`、`@all.png` 照样命中并展开成
    //     **一次真·@ 全体**（出站 @ 是唤醒对方 bot 入站事件的扳机，误触发=群广播）。
    //     注释里"邮箱 foo@all.com 被右边界挡下"的说法也不准确：那一例其实由**左边界**挡下。
    //     右边界收紧为 `(?![\w.\-])`：`@all` 后面只要还跟着 **ASCII** 字母/数字/下划线/点/
    //     连字符就不是一个独立 token（第十七轮 审查项 纠正措辞：`\w` 不含中文，原写「字母」
    //     是过度声称）。**中文相邻刻意不挡**，判据是**哪一类误判更常发生**：紧邻 ASCII 标识符
    //     字符 ⇒ 这个 `@all` 属于那个标识符（`@all-hands`/`@all.png`/`@all_x`），不是广播指令；
    //     紧邻中文 ⇒ 是「广播指令 + 正文」的普通写法（本产品中文-first、多数人在 @ 后不打
    //     空格），判成非 token 等于把用户要的全群通知悄悄取消。
    //     ⚠️ 别把上面读成"代价比较"：代价其实**不对称** —— 漏展开看得见、可重发，多广播
    //     唤醒全群、收不回。所以这一档留下的残余风险是「正文里出现字面 `@all` 且后接中文」
    //     （本仓库真实流量里没出现过），而不是常见的中文广播写法被挡。
    const AT_RE = /(?<![\w$])@\[([^\]\n]{1,60})\](?![[(])|(?<![\w$])@「([^」\n]{1,60})」|(?<![\w$])@all(?![\w.\-])/gi
    const expandOne = (whole, sq, cn) => {
      if (sq === undefined && cn === undefined) { expanded++; return '<at id=all>所有人</at>' }
      const name = String(sq !== undefined ? sq : cn).trim()
      if (!name) return whole
      const hit = resolveAtTarget(bot, chatId, name)
      if (hit.ou) {
        expanded++
        return '<at id=' + hit.ou + '>' + name.replace(/[<>&]/g, '') + '</at>'
      }
      const bag = hit.ambiguous ? ambiguous : missing
      if (!bag.includes(name)) bag.push(name)
      return whole
    }
    // 代码区原样保留，只展开非代码段（见上面 MEDIUM 注释）。
    let inCode = 0
    let out = ''
    for (const seg of splitCodeSegments(raw)) {
      if (seg.code) {
        const seen = seg.text.match(/@/g)
        if (seen) inCode += seen.length
        out += seg.text
        continue
      }
      out += seg.text.replace(AT_RE, expandOne)
    }
    if (inCode) {
      console.log('[fs] at tokens 代码区原样保留 n=' + inCode + ' chat=' + String(chatId || '').slice(0, 12))
    }
    if (expanded) {
      console.log('[fs] at tokens expanded=' + expanded + ' chat=' + String(chatId || '').slice(0, 12))
    }
    if (missing.length || ambiguous.length) {
      console.log('[fs] at tokens unresolved chat=' + String(chatId || '').slice(0, 12)
        + ' missing=' + missing.join(',') + ' ambiguous=' + ambiguous.join(','))
      const parts = []
      if (missing.length) parts.push(missing.join('、'))
      if (ambiguous.length) parts.push(ambiguous.map((n) => n + '（重名歧义）').join('、'))
      return out + '\n（未能 @ 出：' + parts.join('；') + '）'
    }
    return out
  }

  // P1-4：`DSH_FEISHU_AT_MODE=post` ⇒ 出站 @ 降级为 post 消息（把已展开的 `<at>` 换回
  // tag:"at" 元素）。V4 实测：post 内容**必须**包 zh_cn 层，裸 content ⇒ code 230001。
  const POST_SEND_MAX_LINES = 30
  async function sendPostText(bot, receiveId, receiveIdType, body) {
    const cfg = bot.cfg
    // 🔴 这条通道是**纯文本兜底链**（卡片全挂时的最后手段，本插件的口径是「内容一个字
    //   都不能丢」）。超过 POST_SEND_MAX_LINES 的行数必须**看得见地**丢：留痕 + 正文里
    //   补一行截断说明。原实现静默 slice ⇒ 调用方拿到 200 成功，尾部内容凭空蒸发。
    const allLines = String(body).split(/\r?\n/)
    const lines = allLines.slice(0, POST_SEND_MAX_LINES)
    if (allLines.length > lines.length) {
      console.log('[fs] post send truncated: ' + allLines.length + ' -> ' + POST_SEND_MAX_LINES
        + ' lines (receive_id=' + String(receiveId).slice(0, 12) + ')')
      if (lines.length) lines.push('…（内容过长，此处起已截断：全文 ' + allLines.length
        + ' 行，仅送达前 ' + POST_SEND_MAX_LINES + ' 行）')
    }
    const content = lines.map((line) => {
      const segs = []
      let last = 0
      for (const m of line.matchAll(/<at id=([A-Za-z0-9_-]+)>[^<]*<\/at>/g)) {
        if (m.index > last) segs.push({ tag: 'text', text: line.slice(last, m.index) })
        segs.push({ tag: 'at', user_id: m[1] })
        last = m.index + m[0].length
      }
      if (line.slice(last)) segs.push({ tag: 'text', text: line.slice(last) })
      return segs.length ? segs : [{ tag: 'text', text: ' ' }]
    })
    return httpJson(
      'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=' + receiveIdType,
      'POST',
      { 'Content-Type': 'application/json', Authorization: 'Bearer ' + await tenantAccessToken(bot, cfg.appId, cfg.appSecret) },
      { receive_id: receiveId, msg_type: 'post', content: JSON.stringify({ zh_cn: { title: '', content } }) },
    )
  }

  function senderLabelFooter(bot, evt, identityActor) {
    const sender = (evt && evt.sender) || {}
    const sid = sender.sender_id || {}
    const openId = typeof sid.open_id === 'string' ? sid.open_id : ''
    const unionId = typeof sid.union_id === 'string' ? sid.union_id : ''
    if (!openId && !unionId) return { label: '[飞书消息] ', footer: '' }
    // 🔴 2026-11-21（需求原文：「我这个飞书卡片根本没有去开这个权限模式，那这些信息其实 agent
    //   是不用知道的呀」）：**权限模式（identityGuard）关着 ⇒ 飞书身份一条都不进上下文**。
    //   关闸语义本来就是「不判权、不查身份表」，可 id 照旧贴给 agent —— 它唯一能做的就是拿去
    //   调 contact API 反查，正好是没开权限模式时最不该发生的事；顺带还常年输出 `name=用户`
    //   这种零信息量的噪声行。开闸照旧贴完整 id（身份体系在跑，agent 认人/反查才有意义）；
    //   卡片那一侧不受影响（本来就一个字都不带 id）。
    if (!identityGuardOn(bot)) return { label: '[飞书消息] ', footer: '' }
    const kind = String(sender.sender_type || '') === 'bot' ? 'bot' : 'user'
    const who = (identityActor && identityActor.name)
      || rosterNameFor(bot, openId, unionId)
      || (kind === 'bot' ? '机器人' : '用户')
    // 🔴 id **不截断**（2026-10-05 内部系统 本机实例 实证：agent 拿截断 id 调 contact API 报 99992351）：
    //   这条 footer 是给 agent 的会话输入，卡片与日志那一侧照旧截断（用例 85/93 钉死卡片不带 id）。
    const footer = '\n' + SENDER_FOOTER_TAG + 'kind=' + kind + ' name=' + who
      + ' open_id=' + openId
      + (unionId ? ' union_id=' + unionId : '') + '\n'
    return { label: '[飞书 ' + who + '] ', footer }
  }

  // ---- P0-6（0.8.0）群门**可选**接力通道 ----------------------------------------
  // 🔴 默认 self_only = 现状一字不动（2026-10-04 防互刷裁决不被推翻：实测两个 bot
  //   同群 5 分钟刷出 3666 条事件）。只有 bot 配置/群白名单显式 opt-in 才放宽。
  // 互刷三层防线（**仅**对经 relay 转发的 bot 来源消息计数，人来源消息不吃预算）：
  //   ① 配对预算：90s 内同一 (发送方→本 bot) 接力 >3 条 ⇒ 冻结该配对 10 分钟 + 留痕；
  //   ② 群预算：60s 内经 relay 放行的 bot 消息 >8 条 ⇒ 整群丢弃留痕；
  //   ③ 复臂：该群里出现**任意人**消息 ⇒ 清空计数与冻结（人说一句，循环即止）。
  function relayModeFor(bot, chatId) {
    const cfgv = (bot && bot.cfg) || {}
    const per = cfgv.groupRelayChats && typeof cfgv.groupRelayChats === 'object'
      ? cfgv.groupRelayChats[chatId] : undefined
    const m = String(per || cfgv.groupRelay || 'self_only')
    return ['self_only', 'mentions_any', 'all', 'off'].includes(m) ? m : 'self_only'
  }

  // "@ 了除本 bot 以外的 **bot**" —— 名字兜底参照 isBotMentioned 同口径。
  // 🔴 判据不许用「不是我就算」：真机 `mentions` 里没有可靠的类型字段（`mentioned_type` 只是
  //   "有就记"的可选字段），`cand && !mine` 会把**人 @ 人**也放行 ⇒ 本 bot 闯进没点它的对话、
  //   白烧一个回合并发卡。类型缺失时只认 **bot 目录里查得到的 ou/名字**；没目录就不认
  //   （mentions_any 是防互刷的 opt-in 通道，宁可漏放不可误唤醒）。
  function mentionIsOtherAgent(bot, m) {
    const mine = String((bot && bot.botOpenId) || '')
    const bname = String((bot && bot.botAppName) || '')
    const raw = m.id
    const cand = typeof raw === 'string' ? raw : ((raw && raw.open_id) || '')
    if (cand && mine && cand === mine) return false
    if (bname && m.name && String(m.name) === bname) return false
    const mt = String(m.mentioned_type || '')
    if (mt) return mentionedTypeIsAgent(mt)
    const r = loadBotRoster()
    if (!r) return false
    for (const row of r.bots || []) {
      const views = (row && row.views) || {}
      if (cand && Object.keys(views).some((k) => String(views[k]) === cand)) return true
      if (!cand && m.name && String(row.name || '') === String(m.name)) return true
    }
    return false
  }

  function mentionsOtherAgent(evt, bot) {
    const list = Array.isArray(evt && evt.mentions) ? evt.mentions : []
    if (!list.length) return false
    return list.some((m) => m && typeof m === 'object' && mentionIsOtherAgent(bot, m))
  }

  function relayAllowance(bot, evt) {
    const chatId = String((evt && evt.chat_id) || '')
    const mode = relayModeFor(bot, chatId)
    if (mode === 'self_only' || mode === 'off') return false
    const sender = (evt && evt.sender) || {}
    const fromBot = String(sender.sender_type || '') === 'bot'
    // 防线③：人消息（无论最终放不放行）先复臂。
    if (!fromBot && bot.relayLoop && bot.relayLoop.has(chatId)) bot.relayLoop.delete(chatId)
    if (mode === 'mentions_any' && !mentionsOtherAgent(evt, bot)) return false
    if (!fromBot) return true
    if (!bot.relayLoop) bot.relayLoop = new Map()
    const st = bot.relayLoop.get(chatId) || { pairs: new Map(), win: { n: 0, t0: Date.now() } }
    const now = Date.now()
    const sid = sender.sender_id || {}
    const key = String(sid.union_id || sid.open_id || '') || 'unknown'
    const pair = st.pairs.get(key)
    if (pair && Number(pair.frozenUntil || 0) > now) {
      console.log('[fs] bot-pair loop frozen (drop relayed msg): sender=' + key.slice(0, 12)
        + '… chat=' + chatId.slice(0, 12))
      bot.relayLoop.set(chatId, st)
      return false
    }
    if (now - Number(st.win.t0 || 0) > 60000) st.win = { n: 0, t0: now }
    st.win.n += 1
    if (st.win.n > 8) {
      console.log('[fs] group relay budget exhausted (60s>8): chat=' + chatId.slice(0, 12)
        + ' dropped=' + String((evt && evt.message_id) || ''))
      bot.relayLoop.set(chatId, st)
      return false
    }
    if (!pair || now - Number(pair.t0 || 0) > 90000) {
      st.pairs.set(key, { n: 1, t0: now, frozenUntil: pair ? Number(pair.frozenUntil || 0) : 0 })
    } else {
      pair.n += 1
      if (pair.n > 3) {
        pair.frozenUntil = now + 600000
        console.log('[fs] bot-pair loop frozen 10min: sender=' + key.slice(0, 12)
          + '… relayed=' + pair.n + '/90s chat=' + chatId.slice(0, 12))
        bot.relayLoop.set(chatId, st)
        return false   // 触阈的这条本身也扣下，不等下一轮
      }
      st.pairs.set(key, pair)
    }
    bot.relayLoop.set(chatId, st)
    return true
  }

  // 0.7.9 P6（2026-10-03：转发卡片给 bot "没反应"；协作信箱 15:20 TASK 同）：
  //   转发进来的卡片是 msg_type='interactive'，extractText() 拿不到正文 ⇒ 旧实现走到
  //   handleInbound 的 `if (!text.trim()) return` **静默丢弃**（只留一个表情）。
  //   这个函数把卡片 JSON 里的可读文字**递归抠出来**当正文（去重、限长），抠不到则由调用方回可见提示。
  function salvageTextFromRich(evt) {
    let parsed = null
    try {
      const raw = evt && evt.content
      parsed = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw
    } catch { return '' }
    if (!parsed || typeof parsed !== 'object') return ''
    const out = []
    const push = (s) => {
      const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
      if (t && !out.includes(t)) out.push(t)
    }
    const walk = (node, depth) => {
      if (!node || depth > 6 || out.length >= 80) return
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
      // P0-7（0.8.0 互认，2026-10-05 真机取证）：转发进来的卡片里 @ 与按钮/控件是
      // **带 tag 的元素**，旧实现只抠纯文字 ⇒ "卡片内容的 @ 其他 agent 看不到"。
      const tg = typeof node.tag === 'string' ? node.tag : ''
      if (tg === 'at' || tg === 'person' || tg === 'mention') {
        // 名字只认字符串（第十三轮门槛 审查项）：富节点里 `user_name`/`name` 偶见对象形态，
        // 拼进送 agent 的会话文本就成 `@[object Object]`（agent 拿它去认人必然认不出）。
        let nm = ''
        if (typeof node.user_name === 'string') nm = node.user_name
        else if (typeof node.name === 'string') nm = node.name
        push(nm ? '@' + nm : '@某人')
        return
      }
      if (tg === 'button' || tg === 'action' || tg === 'select_person' || tg === 'overflow' || tg === 'date_picker') {
        const t = node.text
        // 名字同样只认字符串（第十三轮 审查项 的同一族，第十五轮门槛 LOW 补上这一支）：
        //   富节点偶见 `name` 是对象形态，拼进会话文本就成 `【按钮/控件】[object Object]`。
        let inner = typeof node.name === 'string' ? node.name : ''   // 三元的最后一档才是兜底：先给默认值，再逐条覆盖（不用嵌套三元）
        if (typeof t === 'string') inner = t
        else if (t && typeof t.content === 'string') inner = t.content
        push('【按钮/控件】' + (inner || tg))
        return
      }
      if (tg === 'img' || tg === 'media') {
        const a = node.alt
        let alt = ''
        if (typeof a === 'string') alt = a
        else if (a && typeof a.content === 'string') alt = a.content
        push('【' + (tg === 'img' ? '图片' : '视频') + '】' + alt)
        return
      }
      for (const k of ['content', 'text', 'title', 'name', 'user_name', 'file_name', 'tag_name', 'label']) {
        if (typeof node[k] === 'string') push(node[k])
      }
      // 0.7.10（独立审查项 修正）：**必须含 body/header** —— schema 2.0 卡片把元素放在
      // `body.elements`（本插件自己发出去的卡就是这个形状）⇒ 少了这两个键，**转发我们自己的卡**
      // 仍然什么都抠不到、只能回"读不到正文"，等于 P6 没修好 维护者 报的那条。
      for (const k of ['body', 'header', 'elements', 'fields', 'columns', 'items', 'message_list', 'content', 'title', 'children', 'elements_list']) {
        if (node[k] && typeof node[k] === 'object') walk(node[k], depth + 1)
      }
    }
    walk(parsed, 0)
    return out.join('\n').slice(0, 4000)
  }

  // ---- inbound file inbox (2026-09-09, 维护者): Feishu file/media messages carry
  // no text, so extractText() returns '' and the old code dropped them
  // silently. Download the resource via the message-resources API and inject a
  // text note with its local path so the agent session can read the file.
  // Destination: bot.fileInbox, else <bot.workspace>/downloaded_files (config
  // driven, never a hardcoded absolute path).
  // 按**文件头**认扩展名（2026-10-03 维护者：「修吧」）。
  // 为什么需要：飞书**图片**消息只给 `image_key`、**不给文件名** ⇒ 旧实现写死 'image'，
  // 落盘成 `…_image` 这种"看不出格式"的名字（真机实例：维护者 发的截图存成 `2026-10-02-15-52-19_image`，
  // 而内容是 JPEG）。**只认确定无疑的几个魔数**，认不出就 `.bin` —— 不猜、不编。
  function sniffExt(buf) {
    if (!buf || buf.length < 12) return '.bin'
    const hex = (i, n) => buf.slice(i, i + n).toString('hex')
    if (hex(0, 3) === 'ffd8ff') return '.jpg'
    if (hex(0, 8) === '89504e470d0a1a0a') return '.png'
    if (hex(0, 6) === '474946383961' || hex(0, 6) === '474946383761') return '.gif'
    if (hex(0, 4) === '52494646' && hex(8, 4) === '57454250') return '.webp'
    if (hex(0, 2) === '424d') return '.bmp'
    if (hex(0, 4) === '25504446') return '.pdf'
    if (hex(0, 4) === '504b0304') return '.zip'    // 也覆盖 xlsx/docx/pptx（ooxml 就是 zip）
    return '.bin'
  }

  // 🔴 内部记录（2026-10-08 确定「赶紧修，这功能不能坏」）：post 富文本（PC 端"文字+文件
  //   同一条消息"）里的 file/img/media 元素带 file_key/image_key，旧链只认整条消息是
  //   file/image/audio/media ⇒ 有文字时**附件整段静默丢**（员工发考勤表+一句说明＝agent 只见字）。
  //   这个函数把 post 内容树里的附件抠出来（按出现顺序），交 handleInbound 逐个走既有下载链。
  function extractPostAttachments(contentJson) {
    const out = []
    try {
      const parsed = JSON.parse(contentJson || '{}')
      const paras = Array.isArray(parsed.content) ? parsed.content : []
      for (const para of paras) {
        if (!Array.isArray(para)) continue
        for (const el of para) {
          if (!el || typeof el !== 'object') continue
          if (el.tag === 'file' && typeof el.file_key === 'string' && el.file_key) {
            out.push({ type: 'file', key: el.file_key, fileName: String(el.file_name || '') })
          } else if (el.tag === 'img' && typeof el.image_key === 'string' && el.image_key) {
            out.push({ type: 'image', key: el.image_key, fileName: 'image' })
          } else if (el.tag === 'media' && typeof el.file_key === 'string' && el.file_key) {
            out.push({ type: 'file', key: el.file_key, fileName: String(el.file_name || 'media') })
          }
        }
      }
    } catch { /* 非 JSON ⇒ 按无附件处理（正文链照常走） */ }
    return out
  }

  // 🔴 第五十一轮 审查项（核对为真）：落盘说明的**行前缀**是生产者（downloadAndSaveResource /
  //   withDownloadBail / downloadInboundFile）与消费者（commandAttachmentReceipt 按前缀筛
  //   "哪些行要发给 维护者 看"）之间的**隐式契约**——措辞一改，消费者就静默丢行（最坏全丢），
  //   等于 内部记录 那条"命令口看不见附件"从文案漂移里复发。前缀在这里单源，两边都用它拼。
  //   ⚠️ 文案主体（历史轮钉过的断言字面）逐字不动，只把行首这三段抽成常量。
  const FILE_NOTE_PREFIX = '📎 收到文件：'
  const FILE_PATH_PREFIX = '已保存到：'
  const FILE_WARN_PREFIX = '⚠️'

  // 下载并落盘**一个**消息资源（file_key/image_key）⇒ 返回给 agent 的可见说明。
  // downloadInboundFile（整条附件消息）与 post 内嵌附件（内部记录）共用这一条核：
  // 同一口径只留一处实现，防止两条通道又漂（A18：改共享函数前先列全调用方）。
  async function downloadAndSaveResource(bot, messageId, key, type, fileName) {
    try {
      const ws = bot.cfg.workspace && String(bot.cfg.workspace).trim() ? String(bot.cfg.workspace).trim() : ''
      const base = (bot.cfg.fileInbox && String(bot.cfg.fileInbox).trim())
        || (ws ? join(ws, 'downloaded_files') : join(homedir(), 'downloaded_files'))
      mkdirSync(base, { recursive: true })
      const token = await tenantAccessToken(bot, bot.cfg.appId, bot.cfg.appSecret)
      const url = 'https://open.feishu.cn/open-apis/im/v1/messages/' + encodeURIComponent(messageId)
        + '/resources/' + encodeURIComponent(key) + '?type=' + type
      // 内部记录：资源下载也带有限时限（60s 宽限，与上传同口径）。排队路径另有
      // withDownloadBail 的可见失败兜底（默认 15s 先到先报）；这里的 deadline 保证
      // 挂死的连接本身最终会被掐断，不再无限占用。超时被外层 catch 转成⚠️回执。
      const res = await fetchWithDeadline(url,
        { headers: { Authorization: 'Bearer ' + token } }, HTTP_UPLOAD_TIMEOUT_MS)
      if (!res.ok) {
        console.log('[fs] inbound file download failed: HTTP ' + res.status + ' (' + fileName + ')')
        // 失败必须**可见**（否则又回到"我不知道你发了文件"）：回一条文本，让插件照常起轮告诉 维护者。
        return FILE_WARN_PREFIX + ' 收到文件「' + (fileName || '(无文件名)') + '」但下载失败（HTTP ' + res.status + '）。'
          + '（多为该应用缺 `im:resource` 权限 —— 见 dsh 日志）'
      }
      const buf = Buffer.from(await res.arrayBuffer())
      const safe = String(fileName || type || 'file').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 120)
      // 口径：**已经有扩展名就尊重它**（文件消息带 file_name，pdf/xlsx/pdf 不受影响）；
      //       没有扩展名（图片/语音这类）才**按文件头**补一个。
      const withExt = /\.[A-Za-z0-9]{1,8}$/.test(safe) ? safe : safe + sniffExt(buf)
      // 时间戳用**本地时间**（旧实现用 `toISOString()`＝UTC ⇒ 维护者 本地 23:52 的图存成 `15-52-19`，
      // 翻目录时对不上时间）。格式 `YYYY-MM-DD-HHMMSS`（秒前不加横杠，一眼能读）。
      const d = new Date()
      const p2 = (n) => String(n).padStart(2, '0')
      const stamp = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate())
        + '-' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds())
      const path0 = join(base, stamp + '_' + withExt)
      // 🔴 第四十六轮 MEDIUM#1（核对为真）：时间戳只有**秒级**，图片文件名又恒为 'image' ⇒
      //   同一条 post 连发两个同类附件会算出**同一个路径**，后写的把先写的静默覆盖，
      //   而两条落盘说明各自声称有文件＝agent 读到的内容和回执对不上。撞名就加序号，
      //   首个文件命名不变（既有用例口径不动）。
      let path = path0
      for (let dup = 2; existsSync(path); dup++) {
        path = join(base, stamp + '_' + String(withExt).replace(/(\.[A-Za-z0-9]{1,8})?$/, '-' + dup + '$1'))
      }
      writeFileSync(path, buf)
      console.log('[fs] inbound file saved: ' + path + ' (' + buf.length + ' bytes)')
      return FILE_NOTE_PREFIX + (fileName || withExt) + '\n' + FILE_PATH_PREFIX + path
        + '\n（先只回我一句确认收到即可，等我说要做什么再动它；要读就用文件工具读上面这个路径）'
    } catch (e) {
      console.log('[fs] inbound file handler error: ' + String(e && e.message || e))
      // 同样不许无声：解析/写盘炸了也要让 维护者 看到（否则他只会以为"你又不知道"）。
      return FILE_WARN_PREFIX + ' 收到一个我没能处理的附件消息：' + String(e && e.message || e)
    }
  }

  // 🔴 第四十九轮 MEDIUM#3（核对为真）：`downloadAndSaveResource` 里的换 token + 拉资源两次
  //   fetch **都没有自带超时**（undici 默认要几分钟）。0.8.4 把入站派发排成尾队列之后，
  //   一次挂死的下载会把该 bot 后续所有消息（普通消息/提问回答/插话/除刹车外的全部命令）
  //   全堵在队列头——这是本轮新增的头阻塞路径。修法：给**排队里**的下载套一个有界窗口，
  //   超时不假装成功、回一条诚实的⚠️说明，文字照常放行、队列照常往下走。
  //   （只罩排队这条路：附件消息本体走 handleInbound，本来就串行在会话链里，不是新增阻塞。）
  //   窗口可按 DSH_FEISHU_ATT_DOWNLOAD_MS 调（与 DSH_FEISHU_SPLIT_MIN_MS 同款口径）——
  //   同款"运营可调 + 用例驱动"的先例：不在调用时读 env 的话，这条超时支路在冒烟里就没格子能演。
  const ATTACHMENT_DOWNLOAD_DEFAULT_TIMEOUT_MS = 15000
  function attachmentDownloadTimeoutMs() {
    const raw = Number(process.env.DSH_FEISHU_ATT_DOWNLOAD_MS)
    return Number.isFinite(raw) && raw > 0 ? raw : ATTACHMENT_DOWNLOAD_DEFAULT_TIMEOUT_MS
  }
  function withDownloadBail(promise, fileName) {
    const ms = attachmentDownloadTimeoutMs()
    let timer
    const bail = new Promise((resolve) => {
      timer = setTimeout(() => {
        console.log('[fs] inbound file download timed out: ' + ms + 'ms (' + (fileName || '(无文件名)') + ')')
        resolve(FILE_WARN_PREFIX + ' 收到文件「' + (fileName || '(无文件名)') + '」但下载 '
          + Math.round(ms / 1000) + ' 秒没有返回（网络/飞书接口卡住）。'
          + '这条消息先放行；若稍后才落盘成功，文件会在这个 bot 的附件目录里，需要时重发一次更稳。')
      }, ms)
    })
    return Promise.race([promise, bail]).finally(() => clearTimeout(timer))
  }

  async function downloadInboundFile(bot, evt) {
    // 🔴 第四十八轮 审查项（核对为真）：原来整个函数套一层 catch，文案与
    //   downloadAndSaveResource 自己的 catch **逐字相同**——而那个核已自护（下载/写盘
    //   失败自己回⚠️说明），外层唯一可达的异常只有 `JSON.parse(evt.content)`。
    //   按真实故障面收窄到解析这一步：两份同字面的兜底文案并成一处，将来改一处不会漏另一处。
    let key = ''
    let type = ''
    let fileName = ''
    const msgType = String(evt.msg_type || evt.message_type || '')
    try {
      const parsed = JSON.parse(evt.content || '{}')
      if (msgType === 'file') { type = 'file'; key = parsed.file_key || ''; fileName = parsed.file_name || '' }
      else if (msgType === 'image') { type = 'image'; key = parsed.image_key || ''; fileName = 'image' }
      else if (msgType === 'audio') { type = 'file'; key = parsed.file_key || parsed.audio_key || ''; fileName = parsed.file_name || 'audio' }
      else if (msgType === 'media') { type = 'file'; key = parsed.file_key || ''; fileName = parsed.file_name || 'media' }
    } catch (e) {
      console.log('[fs] inbound file handler error: ' + String(e && e.message || e))
      // 同样不许无声：解析炸了也要让 维护者 看到（否则他只会以为"你又不知道"）。
      return FILE_WARN_PREFIX + ' 收到一个我没能处理的附件消息：' + String(e && e.message || e)
    }
    if (!key || !type) {
      // 不支持的附件类型（sticker / share_chat / 系统消息…）也要留痕：旧实现直接
      // `return ''`，日志里与"插件根本没收到"完全无法区分 —— 正是 维护者 说的那种盲区。
      console.log('[fs] inbound non-text ignored: type=' + (msgType || '?') + ' hasKey=' + Boolean(key))
      return ''
    }
    return await downloadAndSaveResource(bot, evt.message_id, key, type, fileName)
  }

  // ---- inbound dedup (2026-09-15；2026-10-05 修「多 bot 互相误判重投」) ----------
  // 按 **bot + message_id** 记住最近处理过的入站消息，防"重连重投 / 双 helper"导致整轮重复。
  // ⚠️ 2026-10-05 维护者 报障「一条消息里 @ 多个 agent，只有一个回」根因就在这里：
  //    7 个 bot 收进 1 个进程后 `seenInboundIds` 是**实例级**的；同一条群消息会被每个
  //    bot 各收一次，第一个消费掉之后，其余 bot 落到 handleInbound 全被判成
  //    `duplicate inbound skipped` **静默丢弃**（真机：六个 bot 里两个 mentioned=true，
  //    只有一个建了卡，另一个被 duplicate 吞掉）。
  //    去重的本意是防**同一个 bot** 收到重投（长连接 at-least-once / 双 helper），
  //    不是防"别的 bot 也收到同一条群消息"⇒ 键必须带 bot 维度。
  const SEEN_INBOUND_MAX = 200
  const seenInboundIds = new Set()
  function inboundKey(bot, messageId) {
    const id = String(messageId || '')
    if (!id) return ''
    const who = String((bot && bot.cfg && bot.cfg.appId) || (bot && bot.name) || '')
    return who + '|' + id
  }
  function isDuplicateInbound(bot, messageId) {
    const id = inboundKey(bot, messageId)
    if (!id) return false
    if (seenInboundIds.has(id)) return true
    seenInboundIds.add(id)
    // 🔴 第五十一轮 MEDIUM#2：认领落地的这一刻就是"在飞"的终点——标记跟着认领撤。
    releaseInboundInFlight(id)
    if (seenInboundIds.size > SEEN_INBOUND_MAX) {
      // Set 保序：删掉最早的一个，维持 LRU 窗口
      const oldest = seenInboundIds.values().next().value
      seenInboundIds.delete(oldest)
    }
    return false
  }

  // 只「窥探」是否已处理过 —— **绝不能在这里认领**：调用方若随后没真正投递出去，
  // 它落到 handleInbound 时会被 isDuplicateInbound 判成重投而**静默丢弃**。
  function inboundAlreadySeen(bot, messageId) {
    const id = inboundKey(bot, messageId)
    return id ? seenInboundIds.has(id) : false
  }

  // ---- 事件级幂等闸（内部记录，2026-11-07 · 维护者 报障「两套机制重复」配套）-----------------
  // 为什么还要这一层：上面 `seenInboundIds` 只按 `appId|message_id` 拦**消息事件**，
  //   而飞书的幂等键是事件信封里的 `header.event_id`：
  //   · `card.action.trigger` 此前**一点幂等都没有** —— 飞书回调 3 秒内没拿到响应会重投
  //     （同一 event_id 2~3 次），重投就把同一次点击再执行一遍（二次回执/二次改卡）；
  //   · 长连接 at-least-once + 同 app 双 helper 时，同一 event 也可能到两次。
  // 口径（照 维护者 要求的三条）：
  //   · key ＝ `appId|e|header.event_id`；事件没带 event_id 才回落 `appId|m|message_id`，
  //     卡片回调再退到 `appId|c|token`（token 是卡自己的唯一量）；三者都没有才放弃（返回空）。
  //   · **只在真正要派发的那一刻认领**；派发/处理抛错必须 `releaseEvent(key)` 把 key 还回去
  //     —— 提前写死会让"真失败"永远回不来（A52 口径）。
  //   · 命中判重**必须留痕**（含 key 与通道），不许静默丢弃。
  //   · 有界：TTL 30 分钟 + LRU 500（桥奔着连跑几天，无界集合＝慢速内存泄漏）。
  const EVENT_SEEN_TTL_MS = 30 * 60 * 1000
  const EVENT_SEEN_MAX = 500
  const eventSeen = new Map()   // key -> 认领时刻(ms)
  function eventIdempotencyKey(bot, evt, data) {
    const who = String((bot && bot.cfg && bot.cfg.appId) || (bot && bot.name) || '')
    const header = (data && data.header) || {}
    const eid = String(header.event_id || (data && data.event_id) || '').trim()
    if (eid) return who + '|e|' + eid
    // 只有**消息事件**才有真正的 message_id 幂等语义。
    // 🔴 卡片回调**绝不**拿"卡 token / 卡片消息 id"当幂等键：同一张卡上的不同按钮
    //   本来就是多次合法点击（`/model` 连点、审批先改选项再确认…），拿卡当键会把
    //   真实操作吞掉（本版第一轮回退实测：10 条 `/model` 断言全红、实得 {}）。
    //   拿不到 `event_id` 就不去重 —— 宁可少拦一次，不可吞掉一次真实点击。
    const mid = String((evt && evt.message_id) || '').trim()
    if (mid) return who + '|m|' + mid
    return ''
  }
  // 认领成功＝这条事件归我处理；返回 { key, duplicate }。
  function claimEvent(bot, evt, data, channel) {
    const key = eventIdempotencyKey(bot, evt, data)
    if (!key) return { key: '', duplicate: false }
    const at = eventSeen.get(key)
    const now = Date.now()
    if (at !== undefined && (now - at) < EVENT_SEEN_TTL_MS) {
      // 留痕可审计（key 只含 appId/事件 id，不含任何凭据 — A13）
      console.log('[fs] duplicate event suppressed (pre-delivery): key=' + key
        + ' channel=' + channel + ' age_ms=' + String(now - at))
      return { key, duplicate: true }
    }
    eventSeen.set(key, now)
    while (eventSeen.size > EVENT_SEEN_MAX) eventSeen.delete(eventSeen.keys().next().value)
    return { key, duplicate: false }
  }
  function releaseEvent(key) {
    if (key) eventSeen.delete(key)
  }

  // 🔴 第五十轮 审查项（核对为真）：上面的窥探**只认"已经认领过的"**，而认领发生在下游
  //   handleInbound/steer（5342/5382）。0.8.4 把 post 附件改成"先下载完再派发"之后，认领被推到
  //   下载完成**之后**（最长可达整个有界窗口）⇒ 重投的第二份落在"第一份还在下载"这个窗口里，
  //   窥到的是 false、照样再下一遍（多一份 -2 重复文件＋误导的 `inbound file saved` 日志），
  //   正是第四十七轮 审查项 要消灭的形状（那条修法只在"下载完才派发"之前有效）。
  //   补一个**在飞标记**：入队即登记，与只读窥探并联判定。
  // 🔴 第五十一轮 MEDIUM#2（核对为真）：原来在任务 `finally` 里"派发完就释放"是**错的**——
  //   `dispatchParsedInbound` 只把 handleInbound **排进** bot.chain（命令支/提问支甚至根本不排），
  //   真正认领在更晚才发生 ⇒ 释放到认领之间这段窗口里来的重投，`inboundBusy` 两头都看不见，
  //   照样再下一遍（本标记要消灭的 -2 重复文件原样复发）。旧注释那句"残余窗口仍由下游判重兜住"
  //   也不成立：下游判重丢的是**第二次派发**，第二次**下载**早就发生在它上游了。
  //   改法：标记**跟着认领走**——`isDuplicateInbound` 真认领时才撤；派发支自己抛错才撤
  //   （那条没走通，得留给下一份重试）。再加 **TTL 兜底**：命令支根本不认领、或进程被换，
  //   标记不许把这条 id 永久占住（超窗即视为不在飞），并同 SEEN_INBOUND_MAX 一样设 LRU 上限。
  //   ⚠️ 标记仍**不是**永久认领（2026-10-01 事故口径：派发没成就必须能被下一份接管）。
  const INBOUND_INFLIGHT_TTL_MS = 5 * 60 * 1000
  const inboundInFlight = new Map()      // key -> 入队时刻（ms）
  function markInboundInFlight(bot, messageId) {
    const id = inboundKey(bot, messageId)
    if (!id) return ''
    inboundInFlight.set(id, Date.now())
    if (inboundInFlight.size > SEEN_INBOUND_MAX) {
      inboundInFlight.delete(inboundInFlight.keys().next().value)
    }
    return id
  }
  function releaseInboundInFlight(id) {
    if (id) inboundInFlight.delete(id)
  }
  function inboundBusy(bot, messageId) {
    const id = inboundKey(bot, messageId)
    if (!id) return false
    if (seenInboundIds.has(id)) return true
    const at = inboundInFlight.get(id)
    if (at === undefined) return false
    if (Date.now() - at > INBOUND_INFLIGHT_TTL_MS) {
      inboundInFlight.delete(id)
      return false
    }
    return true
  }

  // ---- 回合进行中的插话（steer）------------------------------------------------
  // 2026-10-01 维护者 报障：「发给你这段话，他在排队……你在做事情的时候没有收到我这条信息」。
  // 根因：入站消息统一排在 bot.chain 后面（见事件入口），而上一条 handleInbound 正卡在
  // await whenIdle() 上 ⇒ 新消息要等**整轮跑完**才进会话；投递目标又写死 next-turn。
  // 修法：回合进行中、且这条是**普通消息**（不是命令、不是某个提问的答案）时，直接
  // agent.steer() 插到下一步 —— Agent 接口：steer(message: UserMessage): void；
  // plan-mode 的 /plan <正文> 走的也是这条（会话里落成 inbox/spliced target="next-step"）。
  // 命令与提问答案仍然绕开这里（它们各自有必须立即执行的语义）。
  function steerActiveTurn(bot, evt, text) {
    const chatId = evt.chat_id
    if (!chatId || !text) return false
    // ⚠️ 只窥探、不认领（2026-10-01 事故复盘）：这里原先直接调 isDuplicateInbound()，
    // 它有副作用（把 id 记进 seenInboundIds）；一旦下面 steer 没走成、函数 return false
    // 落到 handleInbound，那里再查一次 ⇒ 已"见过" ⇒ 判重投直接丢掉
    // ⇒ **所有飞书消息被静默吞掉**（日志特征：duplicate inbound skipped 连发）。
    if (inboundAlreadySeen(bot, evt.message_id)) return true   // 重投：直接吞掉，不重复插话
    const chat = bot.chats.get(chatId)
    if (!chat) return false
    const active = chat.sessions[chat.activeIndex]
    if (!active) return false
    // activeTurns 以 **agent id** 为键；会话表里存的是 session id。
    // 生产上两者相同（agent.id 就是 sessionId），但按"这张会话绑定的 agent"查更准，
    // 再用 session id 兜底 —— 两条都查不到才算"没有活跃回合"。
    const boundAgent = active.handle && active.handle.agent
    const entry = (boundAgent && activeTurns.get(boundAgent.id)) || activeTurns.get(active.id)
    if (!entry || !entry.agent || typeof entry.agent.steer !== 'function') return false
    // ── D5（P1.5 身份注入）· 插话路径也要注入（否则插话进来的那条没有 actor）─────
    //    身份只来自 `evt.sender.sender_id.open_id`（服务端给的、伪造不了）；
    //    认不出**不弹卡片、不问姓名**（2026-10-04）；
    //    拿不到身份 ⇒ 拒绝（2026-10-04 裁决：**无表就拒** —— 执行不了总比资料泄露好）。
    //    🔒 开关 `identityGuard` **默认关**（上游用户不一定需要这个功能）⇒ 关了跳过全部身份逻辑。
    const openId = evt.sender && evt.sender.sender_id && evt.sender.sender_id.open_id || ''
    let identityActor = null
    if (bot.cfg && bot.cfg.identityGuard) {
      try {
        const idc = identityCtx(bot.cfg.workspace || workspaceRoot())
        const r = idc.resolver.resolve(openId)
        identityActor = r.actor
        idc.store.set(entry.agent.id, { actor: r.actor, chatId, messageId: evt.message_id, tableOk: r.tableOk, err: r.err })
        console.log('[fs] identity(steer): agent=' + entry.agent.id
          + ' open_id=' + String(openId).slice(0, 12) + '…'
          + ' -> ' + (r.actor ? ('OK ' + r.actor.name) : String(r.err || 'no_actor'))
          + ' tableOk=' + r.tableOk)
      } catch (error) {
        console.log('[fs] identity(steer) resolve failed (ignored): ' + String(error && error.message || error))
      }
    } else {
      // 内部记录 · 配套改动 方案A 第一步「插件传真实身份」：关闸＝不判权（2026-10-30 开关矩阵），
      //   但入站事件权威字段（evt.sender.sender_id，飞书服务端填、伪造不了）仍记进本轮上下文，
      //   供 tools/execute 关闸净化支覆写/剔除「模型自报身份」。actor=null 不判权、不查表。
      //   仅当事件**带 sender** 才落记录：合成轮（inject-context 等 _internal 无 sender）不覆写，
      //   保留本聊天上一真实轮真值；带 sender 但形状非法 ⇒ 落空真值＝后续调用走剔除支（fail-closed）。
      try {
        if (evt.sender) {
          const idc = identityCtx(bot.cfg.workspace || workspaceRoot())
          idc.store.set(entry.agent.id, {
            actor: null, chatId, messageId: evt.message_id,
            verified: {
              open_id: verifiedIdField(openId),
              union_id: verifiedIdField(evt.sender && evt.sender.sender_id && evt.sender.sender_id.union_id),
            },
          })
        }
      } catch (error) {
        // 记不上真值 ⇒ 关闸净化支会把自报身份键**剔除**（判不了不转发），不会退化成放行冒充
        console.log('[fs] identity(steer) verified-record failed (self-reported ids will be dropped): '
          + String(error && error.message || error))
      }
    }
    // P0-3：label/明细统一由 senderLabelFooter 生成（与常规回合同构）。
    const senderMark = senderLabelFooter(bot, evt, identityActor)
    const label = senderMark.label
    const quote = quoteHintFor(evt.parent_id || evt.root_id)
    logQuoteState(evt, quote)
    try {
      entry.agent.steer({
        id: 'fs-' + evt.message_id,
        role: 'user',
        // P0-2/P0-3：发送方明细 + @ 对象明细只进会话文本，不进卡片。
        // 内部记录：疑似 维护者 裁决口径词 ⇒ 尾部追加内部系统同步闸提醒（rulingHintFor，插话路径）。
        content: [{ type: 'text', text: label + text + senderMark.footer + (evt.mentionFooter || '') + quote + rulingHintFor(bot, text) }],
        source: { kind: 'user' },
      })
    } catch (error) {
      console.log('[fs] steer failed, falling back to queue: ' + String(error && error.message || error))
      return false
    }
    // 到这里才算真的投出去了 ⇒ 现在认领 message_id，防止重投被插两次。
    isDuplicateInbound(bot, evt.message_id)
    // 2026-10-02 维护者：「我"插话"了以后，你应该新开卡片。不然我说的话全部堆到下面，
    // 但是你一直在旧卡片上更新」⇒ 插话**必须换卡**：复用答题后那套 split()，
    // 旧卡就地封口（留一行指路），后续内容写到下面新卡的第一块（醒目彩色块）。
    try {
      const brief = String(text).replace(/\s+/g, ' ').slice(0, 300)
      const notice = {
        old: { type: 'message', text: '📨 你的消息已插话送达 —— 后续内容见下方新卡。' },
        fresh: { type: 'notice', text: brief },
      }
      // 0.7.21（HIGH-1）：`entry.split` 只有**本代**登记的才可调 —— 热重载之后跨代表里
      //   常留着上一代那条（它那一轮还在跑），调它的后果是"插话换卡换出一张永不更新的卡"。
      //   外代条目改走本代的接管通道 splitAdoptedCard（同样的插话语义），保护不降级。
      const ours = closuresAreOurs(entry)
      if (ours && typeof entry.split === 'function') {
        const ok = entry.split(notice)
        if (ok !== true) {
          console.log('[fs] steer card split skipped (card already sealed); message still delivered')
        }
      } else {
        if (!ours) logForeignClosureSkip('split:steer', String(entry.agent && entry.agent.id))
        if (splitAdoptedCard(entry.agent, notice)) {
          console.log('[fs] steer card split via adopted-card channel')
        } else {
          console.log('[fs] steer card split skipped (no live card this generation); message still delivered')
        }
      }
    } catch (error) {
      console.log('[fs] steer card split failed: ' + String(error && error.message || error))
    }
    console.log('[fs] steered inbound message into active turn: agent=' + active.id)
    return true
  }

  async function handleInbound(bot, evt, holdFromEvent) {
    const chatId = evt.chat_id
    if (!chatId) return
    // 入站去重：飞书长连接是 at-least-once，重连后会重投未 ack 的事件；
    // 进程内也可能有两份 helper 订阅同一 app。没有去重时同一条消息会跑两整轮、
    // 产出两张内容相同的卡（2026-09-15 用户反馈"同一段东西分两个卡片发"）。
    // 内部记录（2026-11-07）：再叠一层**事件幂等**（`header.event_id`）—— message_id 判重
    //   只能拦"同一条消息"，拦不住"同一 event 换了信封"的形态；两层都留痕、都带通道。
    if (isDuplicateInbound(bot, evt.message_id)) {
      console.log('[fs] duplicate inbound suppressed (pre-delivery): key='
        + inboundKey(bot, evt.message_id) + ' channel=im.message.receive_v1'
        + ' message_id=' + String(evt.message_id || ''))
      return
    }
    const evtClaim = claimEvent(bot, evt, evt.__raw, 'im.message.receive_v1')
    if (evtClaim.duplicate) return
    bot.lastChatId = chatId
    // 0.7.17（两模式）：记录 chat 类型（入站事件自带的 chat_type，p2p|group）——
    // 群判据**不信 oc_ 前缀**（2030：飞书单聊与群聊都用 oc_）⇒ 群一律 stable（见 resolveCardMode）。
    // 0.7.19（审查项-A）：**只在事件真的带 chat_type 时写** —— 内部合成事件（cardfail 报错通知 /
    // 热重载自动续跑）没有这个字段，旧写法 `|| 'p2p'` 会把**已知的群记录覆盖成 p2p** ⇒ 群降级 full
    // ⇒ 过程叙述暴露给群里的员工（用例 66 实测红）。
    if (!bot.chatKinds) bot.chatKinds = new Map()
    if (evt && evt.chat_type) bot.chatKinds.set(chatId, String(evt.chat_type))
    noteChatPeer(bot, chatId, evt)

    const messageId = evt.message_id
    // P0-2：事件入口已还原过 mentions 的话直接用还原结果（内部合成事件没有该字段，兜底走老路径）。
    let text = typeof evt.textRendered === 'string' ? evt.textRendered : extractText(evt.content)
    const inboundType = String(evt.msg_type || evt.message_type || '')
    // 🔴 第四十六轮 MEDIUM#2：真机入口已把该事件的附件下载并拼进 textRendered
    //   （postAttachmentsApplied 旗）⇒ 这里再抠＝**同一附件下载第二遍**。只有直接喂进
    //   handleInbound 的 post（内部重放等）才由本支兜住。
    if (inboundType === 'post' && !evt.postAttachmentsApplied) {
      // 🔴 内部记录（2026-10-08「赶紧修，这功能不能坏」）：PC 端**文字+文件同一条消息**是
      //   post 富文本，旧实现只在正文为空时才走附件下载 ⇒ 有文字时内嵌 file/img/media 静默丢
      //   （员工发考勤表带一句说明＝agent 只见字不见表）。post 一律抠附件（有无文字都抠），
      //   逐个走整条附件消息的同一条下载链（downloadAndSaveResource），落盘说明拼进正文。
      //   🔴 第四十八轮 审查项：这条落盘说明同时记进 evt.postAttachmentNotes —— 内部入口的
      //   命令分支也要能补可见回执（与真机入口同一个字段、同一个函数）。
      let internalAttNotes = ''
      for (const att of extractPostAttachments(evt.content)) {
        const noteAtt = await downloadAndSaveResource(bot, evt.message_id, att.key, att.type, att.fileName)
        if (noteAtt) {
          text += (text.trim() ? '\n' : '') + noteAtt
          internalAttNotes += (internalAttNotes ? '\n' : '') + noteAtt
        }
      }
      if (internalAttNotes) evt.postAttachmentNotes = internalAttNotes
    } else if (!text.trim()) {
      const note = await downloadInboundFile(bot, evt)
      if (note) text = note
    }
    if (!text.trim()) {
      // 0.7.9 P6：非文本、非文件的入站（转发卡片 interactive / 合并转发 / 分享名片 / 语音 / 表情…）
      //   旧实现**静默丢弃** ⇒ 维护者「转发卡片到 dsh，没反应」。
      const kind = String((evt && (evt.msg_type || evt.message_type)) || 'unknown')
      const salvaged = salvageTextFromRich(evt)
      // 内部记录（2026-10-12 报障「转发卡片 agent 读不出，说版本要升级」）：
      //   飞书对 **JSON 2.0 卡片**在转发/跨会话场景做**服务端转译**——消息通道里落的不是原卡，
      //   而是一张「通用火箭占位图 +『请升级至最新版本客户端，以查看内容』」的替身卡
      //   （机器实证 2026-10-12：转发卡与 bot 直发 2.0 卡在 IM 历史/单条 API 里都是同一替身形状，
      //   占位图下载实拍＝通用火箭图，原卡文字不存在）。旧实现把这句占位文案抠出来当正文喂给
      //   agent ⇒ agent 复述「版本要升级」（错误归因）。识别到替身特征短语 ⇒ 改喂**诚实说明**，
      //   不再把占位当正文；正常卡（有真内容）照走 salvage，不受影响。
      if (salvaged && salvaged.indexOf('请升级至最新版本客户端') >= 0) {
        // 内部记录 存档反查（2026-10-12 确定「做」）：占位替身与原卡**同一条 message_id**
        //（只有「转发」会生成新 id）⇒ 同桥发出的卡在这里能按 id 查回全文，直接把原文喂给
        // agent —— 群里/会话里 bot 互发卡片的场景由此完整可读。查不到（跨桥、外部卡、转发件）
        // 才退回诚实说明。反查失败绝不影响后续流程（全程在既有 try 语义内）。
        let archHit = null
        try {
          archHit = recentMessages.get(String(messageId || '')) || null
          if (!archHit) { loadMessageIndex(); archHit = recentMessages.get(String(messageId || '')) || null }
        } catch { }
        const archOk = archHit && typeof archHit.full === 'string' && archHit.full.trim()
          && (Date.now() - Number(archHit.at || 0) <= CARD_ARCHIVE_TTL_MS)
        text = archOk
          ? '（收到一张飞书卡片消息：它是**本桥此前发出的卡**——消息通道里只有飞书的占位替身，'
            + '以下是从发卡存档还原的**原文**）\n\n' + archHit.full
          : '（收到一张飞书卡片消息，但它是飞书**服务端转译的占位卡**：飞书对 JSON 2.0 卡片在'
            + '转发/跨会话场景只给「占位图＋请升级提示」，原卡片文字不在消息里，我读不到原内容'
            + '——这不是客户端版本问题。要看内容请把要点**直接复制成文字**发我，或**截图**发我。）'
        console.log('[fs] inbound snapshot-placeholder card: type=' + kind + ' chat=' + chatId
          + ' message_id=' + String(messageId || '') + ' archive=' + (archOk ? 'hit' : 'miss'))
      } else if (salvaged) {
        text = '（飞书**非文本**消息，类型 ' + kind + '；以下是从消息里抽出的正文）\n' + salvaged
        console.log('[fs] inbound rich message salvaged: type=' + kind + ' chat=' + chatId
          + ' message_id=' + String(messageId || '') + ' chars=' + salvaged.length)
      } else {
        // 读不了 ⇒ **必须有可见反馈**（本文件口径：任何"我读不了"都不许静默）
        console.log('[fs] inbound dropped visible: type=' + kind + ' chat=' + chatId
          + ' message_id=' + String(messageId || ''))
        await sendPlainText(bot, chatId, '📎 我收到了一条**非文本**消息（类型 `' + kind + '`），'
          + '但里面没有我能读的正文。\n你可以：① 把要点复制成**文字**发我；'
          + '② 把**文件/图片**直接发我（我能自己下载并读）。')
        return
      }
    }

    // Commands are handled without touching an agent session.
    // 命令解析走**锚点**（与事件入口同一口径，第十三轮 MEDIUM#2）：这里拿到的 text 已还原成
    // `@名字 /stop`，直接 splitCommand 永远判不出命令。内部合成事件没有锚点字段 ⇒ 退回正文本身。
    const cmd = splitCommand(typeof evt.textCommandAnchor === 'string' ? evt.textCommandAnchor : text)
    // holdFromEvent：事件入口已经执行过这条命令并且它起了回合 —— 这里**不能再执行一次**
    //（否则 /plan 会被跑两遍），直接接着建卡。
    let commandHold = holdFromEvent || null
    if (cmd && !commandHold) {
      // 🔴 第四十八轮 审查项（同上）：内部入口的命令分支同样不消费带附件的正文 ⇒ 同一条
      //   可见回执在这里也补一次（真机入口的命令分支由 dispatchParsedInbound 那份负责；
      //   命令起回合时 commandHold 已置位 ⇒ 不会双发）。
      commandAttachmentReceipt(bot, chatId, evt)
      // 🔴 第五十轮 审查项：占位 chat + 当场落盘**收成单源** ensureCommandChat（与真机事件
      //   入口共用同一条实现，判据/留痕口径见函数头注释）。
      const chat = ensureCommandChat(bot, chatId, 'command')
      const handled = await handleCommand(bot, chat, chatId, cmd).catch((error) => {
        console.log('[fs] command error: ' + String(error && error.message || error))
        return false
      })
      // /plan <正文> 会把正文投进会话并**起一个回合**（见 handleCommand 的 plan 分支）。
      // 那种情况不能在这里 return —— 必须落下去走「建卡 → 等回合 → 封口」，否则整轮不可见。
      if (handled && handled.turnStarted) commandHold = handled.turnStarted
      else if (handled) return
    }

    // A pending user-question (ask_user_question / plan review) is answered
    // by the next plain message in this chat (F-04).
    // 审查项：插件**自己注入**的系统提示（卡片失败回执 / 热重载续跑）不是用户回答 ——
    // 否则"有提问卡挂着"时它会被当成回答吃掉，Agent 永远收不到那份回执。
    const pendingQ = (evt && evt._internal) ? undefined : pendingQuestions.get(qKey(chatId, bot))
    if (pendingQ) {
      dropQuestion(pendingQ)
      // Free-text answers should also continue on a fresh card below the
      // question card (same stale-card problem as button taps).
      // 2026-10-01：改成统一入口 —— 入站轮 / 自动轮两张卡都要能 split。
      splitLiveCardAfterAnswer(pendingQ.agentId)
      // 2026-10-02：两条文字回答路径都要把卡片改成「已收到」态（见 finalizeQuestionCard）
      finalizeQuestionCard(pendingQ, text)
      pendingQ.resolve(buildQuestionAnswer(pendingQ.questions, text))
      await sendPlainText(bot, chatId, '✅ 已收到你的回答。')
      return
    }

    // Ensure a dedicated session exists for this chat.
    let chat = bot.chats.get(chatId)
    let agent
    let sessionReused = false
    // 🆕 2026-11-05（维护者 判「新会话必须主动附上一次会话的 id」）：「自动新建会话」时带给新会话的交接前缀。
    //   上一版只有**空回复自愈**那条腿（:73xx）会注入交接，于是「重启/热重载后旧会话不可恢复 ⇒
    //   自动新建」这条腿新会话什么都不知道（只留一行 `old session not resumable` 日志，用户莫名其妙
    //   到了空会话）。两条自动新建腿在这里统一补上：① 无任何可复用条目（加载期丢过 legacy 会话）；
    //   ② resolveAgent 失败（宿主拒收仍标 live 的会话，重启后最常见）。用户主动 /new、/switch 不注入
    //   （那是他自己选的，不是"错误导致丢上下文"）。
    let autoHandoff = ''
    if (!chat || chat.sessions.length === 0) {
      const dropped = bot.droppedLegacyIds && bot.droppedLegacyIds.get(chatId)
      const droppedId = Array.isArray(dropped) && dropped.length > 0
        ? String(dropped[dropped.length - 1] || '') : ''
      // 内部记录 熔断额度必须**跨「chat 对象重建」保留**：heal 失败支路（旧实现 splice 掉条目、
      // createDedicated 又抛错；2026-11-05 起条目不再删，但「sessions 为空 ⇒ 整个 chat 对象重建」
      // 这条路径仍在）会把额度归零 ⇒ 每条入站又能各重建一次（审查 2026-10-17 第 3 条）。
      chat = { sessions: [], activeIndex: 0, remounts: Number(chat && chat.remounts) || 0 }
      bot.chats.set(chatId, chat)
      const sessionId = 'fs-main-' + Date.now().toString(36)
      try {
        const handle = await createDedicated(bot, sessionId)
        chat.sessions = [{
          id: sessionId, label: '主会话', type: 'dedicated', gen: SESSION_GEN, handle,
          cwd: effectiveSessionCwd(bot),
        }]
        chat.activeIndex = 0
        persistChats(bot, bot.chats)
        agent = handle.agent
        if (droppedId) {
          autoHandoff = healHandoffText(null, droppedId,
            '旧会话是上一代格式（缺标准工具挂载），已在启动加载时丢弃', { keptInBinding: false })
          console.log('[fs] handoff on auto-create: old legacy ' + droppedId)
        }
      } catch (error) {
        console.log('[fs] auto-create agent failed: ' + String(error && error.stack || error))
        await sendPlainText(bot, chatId, '创建 Agent 会话失败：'
          + (bot.cfg.workspace || workspaceRoot() || '?') + '。请检查工作区配置后重试，或发送 /new 手动创建。')
        return
      }
    } else {
      sessionReused = true
      // 「上一会话」＝当前 active 条目：它可能正是马上要失败的那条（resolveAgent 拒收）
      const prevEntry = chat.sessions[chat.activeIndex]
      const prevId = prevEntry && prevEntry.id ? String(prevEntry.id) : ''
      // 旧会话所属工作区：重建时必须继承它，否则新会话落到当前 cfg.workspace，
      // 与旧会话分属两个 GUI 工作区分组 ⇒ 旧会话"消失"（2026-11-05 维护者 报障的桥侧成因）。
      const prevCwd = prevEntry && prevEntry.cwd ? String(prevEntry.cwd) : ''
      agent = await resolveAgent(bot, chat)
      if (!agent) {
        // The previous session could not be resumed (DSH refuses to prepare a
        // session still marked live, e.g. after a hard kill of dsh web). Fall
        // back to creating a fresh session automatically so the user's message
        // always gets a reply; keep the old entry in the list for reference.
        const sessionId = 'fs-main-' + Date.now().toString(36)
        try {
          const handle = await createDedicated(bot, sessionId, prevCwd || undefined)
          chat.sessions.push({
            id: sessionId,
            label: '会话 ' + (chat.sessions.length + 1),
            type: 'dedicated',
            gen: SESSION_GEN,
            handle,
            cwd: prevCwd || effectiveSessionCwd(bot),
          })
          chat.activeIndex = chat.sessions.length - 1
          persistChats(bot, bot.chats)
          sessionReused = false
          agent = handle.agent
          console.log('[fs] old session not resumable (live), created fallback ' + sessionId)
          // 2026-11-05（维护者 判「出错后新会话必须主动附上一次会话 id」）：这条腿是重启/热重载后
          //   最常走到的自动新建路径。旧条目**仍 push 在 chat.sessions 里**（下面没删它），
          //   所以 keptInBinding 保持 true（/switch 真能切回去）。
          //   正文取不到是常态（agent 根本没恢复起来）⇒ 骨架里至少有旧 id + 原因。
          if (prevId) {
            autoHandoff = healHandoffText(
              prevEntry && prevEntry.handle && prevEntry.handle.agent, prevId,
              '旧会话在本进程里已不可恢复（多半是 dsh web 重启/热重载中断后，宿主拒收仍标记为 live 的会话）')
            console.log('[fs] handoff on fallback create: old ' + prevId)
          }
        } catch (error) {
          console.log('[fs] fallback create failed: ' + String(error && error.stack || error))
          await sendPlainText(bot, chatId, '会话创建失败：'
            + (bot.cfg.workspace || workspaceRoot() || '?') + '。请检查工作区配置后重试。')
          return
        }
      }
    }

    // 内部记录 日期锚：本轮消息是否带锚在此一次性判定（同日去重由状态保证）；
    // runTurn 内 heal 重试复用同一 text ⇒ 不会二次计数。
    // 🔴 commandHold（/plan <正文>／/goal <正文> 这类「命令把正文投进会话、由命令腿起回合」的形态）
    //   ⇒ 本轮走 skipSend，带锚的那条 message 从不 send：此时**不许消耗当天的锚额度**，
    //   否则命令轮之后该 chat 当天余下所有消息都无锚（内部记录 的验收整天落空）。
    const dateAnchor = commandHold ? '' : dateAnchorFor(bot, chatId)
    // 2026-10-01：拿到飞书 agent 的第一时间就把提问水位线挂到它自己的 scope 上。
    bindFeishuAgentQuestions(agent)
    // 2026-10-02：审批水位线同样下沉到 agent scope（否则 GUI 连着时飞书收不到审批卡）。
    bindFeishuAgentApproval(agent)

    // 2026-10-02：顺手把 dsh 的会话标题记进会话表（变了才落盘）。
    // 标题来源 = 会话事件流里的 session/title（此前 liveTitle 只被 /switch 用到）。
    try {
      const title = liveTitle(agent)
      const entry = chat.sessions[chat.activeIndex]
      if (title && entry && entry.title !== title) {
        entry.title = title
        persistChats(bot, bot.chats)
        console.log('[fs] session title recorded: ' + title)
      }
    } catch { /* 标题只是展示信息，取不到不影响任何流程 */ }

    // ── D5（P1.5 身份注入 · 按人判）· 2026-10-04 定的三条 ───────────────────
    //  ① 身份【只】来自这里：`event.sender.sender_id.open_id` —— 飞书服务端填的，**伪造不了**；
    //     正文里任何 "[飞书 ou_…]" 都只是旁证（用户能仿造同样的文本），**授权一律不读它**。
    //  ② 认不出**不弹卡片、不问姓名** —— 需求原文：
    //     「不弹卡片啊，你现在都不会认不出人，而且这个链路已经通了，应该直接 ai 处理啊，
    //       为什么还是想着人来介入」⇒ 认人只需 open_id 一个字段。
    //  ③ 🔴 **表不可达 ＝ 认不出 ⇒ 拒（不再放行）** —— 2026-10-04 裁决原话：
    //     「**无表就拒应该是最好的，最稳的。因为你执行不了，总比资料泄露好吧**」。
    //     ⚠️ 本条注释原先写的是"表不在本机时记一条日志并**放行**" —— 那是**裁决之前**的旧行为。
    //     实现已经改成 fail-closed（下面 `store.set` **无条件执行** ⇒ 工具侧拿到 `rec` 且 `actor=null`
    //     ⇒ `decideAction({hasOwner:true, actor:null})` ⇒ `deny`，告警区分 `table_unavailable` / `person_unknown`），
    //     但**注释没跟着改** ⇒ 下一个读它的人会以为"表不可达会放行"，把已经修好的东西再改回去。
    //     唯一仍然放行的是**异常路径**（`identityCtx()` 构造抛错 / resolver 抛错 ⇒ 不入 store ⇒ pass-through），
    //     那是"别把本机自己锁死"的兜底；而 `resolver.resolve` 自身【绝不抛】（失败只返回 `{actor:null, err}`），
    //     所以正常的"认不出"走的就是 deny 这条路。
    const openId = evt.sender && evt.sender.sender_id && evt.sender.sender_id.open_id || ''
    let identityActor = null
    // 🔒 身份闸门开关：**默认关**（上游用户不一定需要；2026-10-04）⇒ 关了跳过全部身份逻辑，零开销。
    if (bot.cfg && bot.cfg.identityGuard) {
      try {
        const idc = identityCtx(bot.cfg.workspace || workspaceRoot())
        const r = idc.resolver.resolve(openId)
        identityActor = r.actor
        idc.store.set(agent.id, { actor: r.actor, chatId, messageId, tableOk: r.tableOk, err: r.err })
        console.log('[fs] identity: agent=' + agent.id
          + ' open_id=' + String(openId).slice(0, 12) + '…'
          + ' -> ' + (r.actor ? ('OK ' + r.actor.name + ' source=' + r.actor.source) : String(r.err || 'no_actor'))
          + ' tableOk=' + r.tableOk)
      } catch (error) {
        console.log('[fs] identity resolve failed (ignored): ' + String(error && error.message || error))
      }
    } else {
      // 内部记录 · 配套改动 方案A 第一步：同插话路径——关闸不判权，但入站权威值入上下文，
      //   tools/execute 关闸净化支据此覆写/剔除模型自报身份（绝不原样转发冒充值）。
      //   仅当**带 sender** 才落记录（合成轮 _internal 无 sender 不覆写，保留上一真实轮真值；
      //   带 sender 但形状非法 ⇒ 空真值 ⇒ 后续调用走剔除支 fail-closed）。
      try {
        if (evt.sender) {
          const idc = identityCtx(bot.cfg.workspace || workspaceRoot())
          idc.store.set(agent.id, {
            actor: null, chatId, messageId,
            verified: {
              open_id: verifiedIdField(openId),
              union_id: verifiedIdField(evt.sender && evt.sender.sender_id && evt.sender.sender_id.union_id),
            },
          })
        }
      } catch (error) {
        console.log('[fs] identity verified-record failed (self-reported ids will be dropped): '
          + String(error && error.message || error))
      }
    }
    // P0-3：label/明细统一由 senderLabelFooter 生成（与插话路径同构）。
    // 前缀由【服务端算出的 actor】生成；guard 关时 label 只写「用户/机器人」，
    // id 明细进 senderMark.footer（只拼进会话文本）。授权一律不读这些文本。
    const senderMark = senderLabelFooter(bot, evt, identityActor)
    const label = senderMark.label

    // Typing reaction: added on arrival, removed after the reply is delivered.
    // 🔴 缺陷 D（0.8.19 施工段②，2026-10-18 staging 真链日志抓到）：**内部合成轮不许打字提示**。
    //   卡片被拒后回注的系统提示走 `handleInbound(bot, {message_id: 'cardfail-<ms36>-<seq36>', _internal: true})`
    //   （注入点在 notifyCardFailure 末尾的 handleInbound 调用），那个 id 是合成的、飞书侧不存在 ⇒ 旧实现这里照旧 POST reactions，
    //   每次卡片失败都**必然**吃一发 `99992354 … Invalid ids: [cardfail-…]`（实测原样见
    //   staging `e2e-20261018-1685/02-positive-0817-journal.log:750`）。代价两条：白烧一次 API 额度
    //   （07-飞书API额度与最小调用口径）、日志里多一条与真实故障混在一起的 ERR 噪声（按 ERR 计数的巡检会虚报）。
    //   只做"不打字提示"，不改注入本身——内部记录 的 E4b ★ 判据要求合成轮照样带日期锚，那条路径在此之后。
    const emoji = (bot.cfg.reactionEmoji && String(bot.cfg.reactionEmoji).trim()) || 'OnIt'
    let reactionId
    if (emoji && emoji !== 'none' && !(evt && evt._internal)) {
      try {
        const r = await addReaction(bot, messageId, emoji)
        reactionId = r && r.reaction_id
      } catch (error) {
        console.log('[fs] reaction add failed: ' + String(error && error.message || error))
      }
    }
    const removeReactionOnce = () => {
      if (!reactionId) return
      const id = reactionId
      reactionId = undefined
      void removeReaction(bot, messageId, id).catch((error) => {
        console.log('[fs] reaction remove failed: ' + String(error && error.message || error))
      })
    }

    // Send -> wait -> scan -> seal. Delivery stays outside so a zombie session
    // (answers nothing after a dsh web restart interrupted its turn) can be
    // dropped and retried on a fresh session before an empty card is sent.
    const runTurn = async (turnAgent, opts) => {
      // 命令通道（/plan <正文>）已经起过回合：游标要回到**命令执行之前**，
      // 否则那一轮已产生的步骤会被这张卡的游标跳过（＝又一次「看不见」）。
      const seqBefore = opts && Number.isFinite(opts.seqBefore)
        ? opts.seqBefore
        : sessionEvents(turnAgent.session).length
      // 改造⑤：维护者 长按引用某条消息/某张卡片时，把被引内容的摘要随正文一起送进会话
      // （旧实现只送正文 ⇒ agent 无法判断"他回的是哪一条"）。
      const quote = quoteHintFor(evt.parent_id || evt.root_id)
      logQuoteState(evt, quote)
      const message = {
        id: 'fs-' + messageId,
        role: 'user',
        // 内部记录：日期锚拼在当轮消息最前（同日已注时为空串，追加式不回写历史）。
        // 内部记录：疑似 维护者 裁决口径词 ⇒ 尾部追加内部系统同步闸提醒（rulingHintFor，常规路径）。
        // 桥自愈-上下文交接（2026-11-05）：`opts.prefix`＝旧会话交接摘要，只在**自愈重建**那一次
        //   重试上传入；与日期锚共用同一个"拼在最前"的通道（比走 /feishu/admin/inject-context
        //   外挂 HTTP 更小：同步、不另起回合、不依赖共享 token）。
        content: [{ type: 'text', text: dateAnchor + (opts && opts.prefix ? opts.prefix : '') + label + text + senderMark.footer + (evt.mentionFooter || '') + quote + rulingHintFor(bot, text) }],
        source: { kind: 'user' },
      }
      let card = makeCardState(turnAgent)
      card.footerMode = 'bare'         // A 方案：过程卡只留裸状态，状态栏归结论卡
      card.cursor = seqBefore          // 本卡只消费本轮开始之后的事件
      card.blocks.push({ type: 'message', text: '正在工作中…' })
      const turnStartedAt = Date.now() // 结论是否独立成卡要用到本轮耗时（2026-10-01 B 方案）
      let stopCardWatcher = null       // 在 send() 之前就必须存在（见下方登记顺序注释）
      // 表格额度换卡（2026-09-16 方案）：飞书单卡最多 5 张表，满额时**不降级表格**，
      // 而是把旧卡封住（表格留在旧卡），后续内容写到一张新卡上。
      // 与 split() 的唯一差别：新卡游标 = 旧卡**当前**游标 → 触发换卡的待处理事件落到新卡，
      // 既不丢也不重（split() 是答题专用，它把游标设到事件末尾，会跳过待处理事件）。
      // reason: 'tables'（5 表满额）| 'size'（元素/体积接近飞书单卡上限）—— 都是"换卡续写"。
      const rotateTables = (reason, oldText) => {
        if (!stopCardWatcher) return
        if (!card || card.status === 'sealed' || card.status === 'error') return
        const carry = Number.isFinite(card.cursor) ? card.cursor : 0
        stopCardWatcher()
        card.status = 'sealed'
        dropWorkingPlaceholder(card)
        // 0.7.9（2026-10-03 ③）：指路语写在**旧卡**（读者就在这张卡上）；**新卡不带任何指路语**。
        card.blocks.push({
          type: 'message',
          text: oldText || (reason === 'size' ? rotateNoticeSize() : ROTATE_NOTICE_TABLES),
        })
        void syncCard(bot, chatId, card, true).catch(() => {})
        const fresh = makeCardState(turnAgent, card)
        fresh.footerMode = 'bare'      // 换表新卡仍是"过程卡"
        fresh.cursor = carry
        fresh.rotatedThisTurn = true   // P5③：本轮已换过卡 ⇒ 收尾不再另开结论卡
        card = fresh
        void syncCard(bot, chatId, fresh, true).catch(() => {})
        stopCardWatcher = startCardWatcher(turnAgent, fresh, bot, chatId, rotateTables)
        const live = activeTurns.get(turnAgent.id)
        if (live) live.card = fresh
      }
      // Register this turn's live card so ask_user_question can split the
      // stream: when the user answers, the old card (above the question card)
      // is frozen and a fresh card takes over for the post-answer narration.
      const entry = {
        // agent 一并登记：回合进行中收到新消息时要能直接 steer（见 steerActiveTurn）。
        card, bot, chatId, agent: turnAgent,
        // 0.7.21（HIGH-1）：登记方**代际编号** —— 下面这两个函数是闭包，只有本代能调。
        gen: getGenId(),
        // notice（可选）：{ old, fresh } —— 插话走这条时，旧卡留一行、新卡顶部放醒目块；
        // 答题路径不传（保持原样「✅ 已收到你的选择，继续处理中…」）。
        // 侧消息换卡通道（P2）：走换卡路径（carry = 旧卡游标），**不是**答题路径的 split()
        rotate: (reason, oldText) => rotateTables(reason, oldText),
        split: (notice) => {
          if (card.status === 'sealed' || card.status === 'error') return false
          // 1) Freeze the current card: stop its watcher, seal it in place.
          if (stopCardWatcher) stopCardWatcher()
          card.status = 'sealed'
          card.blocks = card.blocks.filter((b) => !(b.type === 'message' && b.text === '正在工作中…'))
          // 🔴 2026-10-02：「我发信息给你，若你刚好在应答的时候，你会**直接截断掉**
          // 需要打印结果的那些回复的内容，导致我看不到」。
          // 机理：插话会 split 换卡 ⇒ 旧卡就此封口；而旧卡上镜像的过程话语是 **note**，
          // 建卡时限长 `MAX_NOTE_CHARS`(500) 截断；新卡游标从**当前位置**起、不重放旧内容；
          // seal 时结论又只取"末尾那一段文本"（段与段之间没有工具调用就停）
          // ⇒ **前半段正文彻底看不到**（只剩旧卡上那 500 字）。
          // 修法：封口前把这些 note **按 seq 从会话事件里还原成完整正文** —— 一个字都不丢。
          // （0.7.21 起与接管卡的 splitAdoptedCard 共用同一个函数。）
          expandTruncatedNotes(turnAgent, card)
          card.blocks.push(notice && notice.old
            ? notice.old
            : { type: 'message', text: ANSWER_POINTER })
          void syncCard(bot, chatId, card, true).catch(() => {})
          // 2) Open a fresh card below for the rest of this turn. Resume the
          // watcher from the CURRENT event position so events already shown
          // on the old card are not replayed onto the fresh one.
          const fresh = makeCardState(turnAgent, card)
          fresh.footerMode = 'bare'    // 答题后续写仍是"过程卡"
          // 新卡游标 = 当前事件位置：split 之前的内容**已经**在旧卡上，绝不能再重放一遍
          // （旧实现的 seal 前补扫从 seqBefore 重放整轮，造成新卡与旧卡内容大面积重复）。
          fresh.cursor = sessionEvents(turnAgent.session).length
          // 新卡第一块就是醒目提示（2026-10-02：插话要"新开卡片"，他这句话要在新卡上）
          if (notice && notice.fresh) fresh.blocks.push(notice.fresh)
          fresh.blocks.push({ type: 'message', text: '继续处理中…' })
          card = fresh
          void syncCard(bot, chatId, fresh, true).catch(() => {})
          stopCardWatcher = startCardWatcher(turnAgent, fresh, bot, chatId, rotateTables)
          entry.card = fresh
          return true
        },
      }
      // ⚠️ 顺序不能改（2026-09-23 修）：必须在 send() **之前**登记 activeTurns。
      // send() 会把 agent 立刻置为 running，`agent/status` 处理器在**同一拍**里读 activeTurns；
      // 登记晚一步（旧实现登记在 send 之后）时它读到「没有普通回合」，转而按 kind='notice'
      // 再开一张卡 —— 同一轮两张卡、都在镜像同一批会话事件（用户看到内容重复的两张卡）。
      activeTurns.set(turnAgent.id, entry)
      try {
        // skipSend：这一轮由命令通道（/plan <正文>）投递并启动，绝不能重复投递一次
        // （否则正文会被喂两遍，模型会看到两条一模一样的用户消息）。
        if (!(opts && opts.skipSend)) turnAgent.send(message, 'next-turn', true)
      } catch (error) {
        if (activeTurns.get(turnAgent.id) === entry) activeTurns.delete(turnAgent.id)
        throw error
      }
      void syncCard(bot, chatId, card, true).catch(() => {})
      stopCardWatcher = startCardWatcher(turnAgent, card, bot, chatId, rotateTables)
      let waitError = null
      try {
        await turnAgent.whenIdle()
      } catch (error) {
        waitError = error
        console.log('[fs] turn wait failed for ' + messageId + ': ' + String(error && error.message || error))
      }
      stopCardWatcher()
      // 只有"表里还是我这条"才删 —— 跨代共享后，新实例可能已经登记了它自己的 entry，
      // 无条件 delete 会把**别人正在跑的回合**从表里摘掉（又一次"两张卡"）。
      if (activeTurns.get(turnAgent.id) === entry) activeTurns.delete(turnAgent.id)
      // 内部记录 防自环①：桥回合结束即推进镜像基线。turn/end 先落、whenIdle 后 resolve，
      // 轮询若跑在「已 end、未收尾」窗口会把桥回合误判成 GUI 回合重推；这里主动推进堵死。
      try {
        const evs = sessionEvents(turnAgent.session)
        const s = mirrorTurnEndSeq(evs)
        if (s >= 0) mirrorSeen.set(String(turnAgent.id), s)
      } catch { /* 镜像基线推进失败不影响回合收尾（下一 tick 有双保险②） */ }
      if (waitError) {
        card.status = 'error'
        // 中断同样要把原因说清楚，并且**不能把「正在工作中…」留在卡上**
        //（旧实现直接 sync 现状 → 卡片永远停在"正在工作中…" + "失败"，用户看不出所以然）。
        card.blocks = card.blocks.filter((b) => !(b.type === 'message' && b.text === '正在工作中…'))
        card.blocks.push({
          type: 'message',
          text: '⚠️ 本轮中断：' + String(waitError && waitError.message || waitError),
        })
        void syncCard(bot, chatId, card, true).catch(() => {})
        return { card, reply: '（Agent 未产生文字回复）', hadOutput: false, waitError, failure: null }
      }
      // Catch-up scan: if the turn finished faster than the watcher's poll
      // interval, fold every event into the card now so narration and tool
      // panels are not lost. 用**本卡自己的游标**（不是本轮起点）→ 已镜像过的不会重放。
      scanCard(turnAgent, card)
      // Seal: promote the last note (the final reply) to a message block so
      // the reply is not duplicated as narration; drop the placeholder; kill
      // the status line.
      const events = sessionEvents(turnAgent.session)
      const failure = turnFailureReason(events, seqBefore)
      // 2026-10-01 维护者 报障：「你的正式回复又被截断了，结论卡片只有这一句话，其他都进了
      // 你的过程卡片」。根因：旧实现把「最后一条 assistant 文本」当结论，而 agent 常把正文
      // 写在**最后一次工具调用之前**（本次实录：正文 → present → 一句收尾），于是那句收尾
      // 顶替了整段答复，真正的正文只剩过程卡上被 MAX_NOTE_CHARS(500) 截断的 note。
      // 新口径（结构性判据，不用长度阈值）：从末尾往前收集 assistant 文本，
      // 遇到**纯目的行旁白**即停 —— 旁白是段落边界，答复不跨旁白。
      // 收紧后的口径（结构性判据，不用长度阈值、也不用长度倍数）：
      //   · 遇到**纯目的行旁白**即停 —— 旁白是段落边界，答复不跨旁白；
      //   · 连续两段文本之间**没有工具调用** ⇒ 只取最后那段（那是同一段叙述的多次快照，
      //     例：seq 重放、或一次 push 多条事件）⇒ **绝不把它们拼起来**；
      //   · 中间**隔着工具调用** ⇒ 允许再取上一段 —— 这正是「正文 → present → 收尾」
      //     的真实形态，正文必须跟着收尾一起进结论卡；
      //   · 同一 seq 只收一次。
      // 少了前两条约束时，一个「全程无旁白、无工具调用」的回合会把整轮文本都并进结论
      // （smoke 7 重复文本、smoke 12 六张表并成一张卡，两次都是这么踩到的）。
      const spokenBlocks = []
      const spokenSeqs = new Set()
      // 0.7.10（独立审查项）：删掉 `crossedTool` —— 0.7.9 把"跨过工具调用继续收"改成
      // **跨过第一个工具调用就 break**，该变量再也不会被赋成 true（死代码 + 与注释自相矛盾）。
      for (let i = events.length - 1; i >= seqBefore; i--) {
        const event = events[i]
        if (!event) continue
        // 0.7.9（2026-10-03 ②）：**跨过第一个工具调用就停** —— 结论只取"最后一段连续叙述"，
        // 不再把整轮过程话语 join 进 reply（否则结论卡会夹带过程卡的文字）。
        if (event.type === 'tool/call' || event.type === 'tool/result') {
          // 0.7.13（TODO-0710 #2）：**末尾连续的工具事件先跳过**（还没收集到文本时 continue）——
          //   "答复在前、工具在后"的回合旧判据在第一个工具处 break ⇒ spokenBlocks 空 ⇒
          //   narrationOnlyTurn ⇒ 不拆结论卡（结论退到过程卡末尾）。
          //   已有文本后再遇工具 ⇒ 维持 0.7.9 语义（只取"最后一段连续叙述"）。
          if (spokenBlocks.length === 0) continue
          break
        }
        if (event.type !== 'assistant/message') continue
        const spoken = extractProcessText(event.data && event.data.message)
        if (!spoken) continue
        if (isNarrationOnly(spoken)) break
        // 只收"最后一段连续叙述"：一旦已经收到过一段、又碰到没被工具隔开的第二段 ⇒ 停
        if (spokenBlocks.length > 0) break
        if (event.seq !== undefined && spokenSeqs.has(event.seq)) continue
        if (event.seq !== undefined) spokenSeqs.add(event.seq)
        spokenBlocks.unshift({ seq: event.seq, text: spoken })
      }
      // 整轮只有旁白（没有真正答复）时退回旧口径：取最后一条文本，但**不拆结论卡**。
      const narrationOnlyTurn = spokenBlocks.length === 0
      let replySeqs = spokenBlocks.map((block) => block.seq)
      let reply = spokenBlocks.map((block) => block.text).join('\n\n')
      if (!reply) {
        for (let i = events.length - 1; i >= seqBefore; i--) {
          const event = events[i]
          if (event && event.type === 'assistant/message') {
            const spoken = extractProcessText(event.data && event.data.message)
            if (spoken) { reply = spoken; replySeqs = [event.seq]; break }
          }
        }
      }
      if (!reply) reply = '（Agent 未产生文字回复）'
      const lastSeq = replySeqs.length > 0 ? replySeqs[replySeqs.length - 1] : undefined
      // 一个字都没说出来时，卡面**必须**说清为什么（2026-09-21 用户原话：「它不会提示我欠费，
      // 它不会把报错信息报出来，就直接显示说"本轮没有回复"」）：
      //   ① 有上游失败标记 → **按调用者档位**给原因（内部记录：L3+ 简明人话、
      //      L1/L2 或认不出身份＝统一话术＋ALERT 告警；原始报文只进日志，不进对话框）
      //   ② 没有失败标记  → 明说"原因未上报"，**不再**留下一句干巴巴的占位符
      const notSpoken = lastSeq === undefined
      const silent = notSpoken && card.tools.size === 0
      if (notSpoken && failure) {
        reply = visibleFailureText(failure, identityActor,
          { why: 'turn', chatId, botName: (bot && bot.cfg && bot.cfg.name) || '' },
          Boolean(bot && bot.cfg && bot.cfg.identityGuard))
      } else if (silent) {
        reply = '⚠️ 本轮没有产生回复：上游没有给出失败标记（原因未上报 —— 见 dsh 日志／GUI 里这一轮）'
      }
      card.status = (notSpoken && (failure || card.tools.size === 0)) ? 'error' : 'sealed'
      // 留痕：下次"卡片到底写了什么"不用再靠猜（飞书对 2.0 卡片只回占位符，读不回来）。
      console.log('[fs] turn sealed: status=' + card.status + ' silent=' + silent
        + ' failure=' + (failure ? failure.text : 'none')
        + ' reply_hash=' + shortHash(String(reply)) + ' reply_len=' + String(reply).length
        + ' card=' + (card.token || '-') + ' blocks=' + card.blocks.length
        + ' reply=' + JSON.stringify(String(reply).slice(0, 160)))
      card.blocks = card.blocks.filter((b) => !(b.type === 'message' && b.text === '正在工作中…'))
      // 2026-10-01 B 方案：本轮"有工具调用"或"耗时 ≥ 10s" ⇒ **结论独立成一张新卡**。
      // 依据：飞书只对**新消息**提醒；卡片原地 PATCH 不会二次提醒 ⇒ 长任务做完时用户收不到信号。
      // 结论卡是新的消息 ⇒ 有提醒；过程卡封口当"工作日志"（结论从它身上摘掉，避免重复）。
      // 2026-10-01 B 方案（修正版）：**只按耗时**判定 —— 「有工具调用」那条已删掉，
      // 因为它对几乎每一轮都成立（实测 12 秒的短任务也被分卡，维护者 当场反馈）。
      const elapsedMs = Date.now() - turnStartedAt
      const splitMinMs = conclusionSplitMinMs(bot)
      // ---- 结论去重（2026-10-02 维护者 报障「刚才那一段话，为什么发了给我两次？」）------------
      // 实证（web.log 69634→69649）：
      //   69634 `turn sealed` card=…a877c91b3 / 69636 `turn sealed` card=…9621c1113
      //   69635 `conclusion split` tools=83   / 69637 `conclusion split` tools=26
      //   69642 `card created` payload_md5=4326a255
      //   69645 `card created` payload_md5=4326a255   ← **同一 payload**
      //   69648 `card reply delivered` / 69649 `card reply delivered`  ← 发了两次
      // 成因：插件**热重载**（那一轮里 apply #8–#11）会重建模块状态，但上一代实例里
      // 还在 `await whenIdle()` 的回合链条**不会被注销**；它和新链条在同一秒各自收尾
      // ⇒ 两条链各封一次口、各拆一张结论卡。**与 steer/插话无关**（插话只是让两条链
      // 各自持有不同的卡，所以看起来像"两张卡"）。
      // 收敛口径：结论按「agent + 回复正文哈希」**跨代际**去重（记在 globalThis 上）。
      // **先到先得** ⇒ 不会丢结论（谁先收尾谁发），也不会重复发新卡；窗口 2 分钟。
      const CONCLUSION_DEDUPE_WINDOW_MS = 120000
      const conclusionSeen = globalThis.__fsConclusionSeen
        || (globalThis.__fsConclusionSeen = new Map())
      // ⚠️ **只在「本来就会开结论卡」的回合上做去重**：短回合（未达阈值／纯旁白）完全不受影响。
      // 否则同一进程里两轮相同文本的短回复会被误并（冒烟用例大量是短回合）。
      const conclusionEligible = !notSpoken && !narrationOnlyTurn && elapsedMs >= splitMinMs
      // 2026-10-02 代码审查项：这个 32 位指纹同时充当**结论去重的 key**，撞了就会把
      // 一条正常结论静默换成"✅ 本轮已完成…"。
      // ⚠️ 但**不许靠"掺盐"来防撞**（第三轮门槛 审查项）：这张表挂在 globalThis 上，
      // 存在的意义就是**跨代际**去重（上一代的旧代码可能还在收尾同一段回复）；一旦改了
      // key 的推导，旧代码写进去的条目就永远对不上 ⇒ 升级后那一次热重载的去重直接失效，
      // 用户又会看到一次"同内容两张卡"。⇒ key 推导保持**跨版本稳定**，防撞改用**长度**
      // 作为**第二判据**（分开存、分开比；旧条目没有 len 时按"兼容"放过）。
      const replyHash = conclusionEligible ? shortHash(String(reply)) : ''
      const replyLen = String(reply).length
      let duplicateConclusion = false
      if (conclusionEligible) {
        const prevConclusion = conclusionSeen.get(turnAgent.id)
        duplicateConclusion = Boolean(prevConclusion)
          && prevConclusion.hash === replyHash
          && (prevConclusion.len === undefined || prevConclusion.len === replyLen)
          && (Date.now() - prevConclusion.at) < CONCLUSION_DEDUPE_WINDOW_MS
        if (duplicateConclusion) {
          console.log('[fs] duplicate conclusion suppressed: agent=' + turnAgent.id
            + ' hash=' + replyHash + ' age_ms=' + String(Date.now() - prevConclusion.at))
        } else {
          conclusionSeen.set(turnAgent.id, { hash: replyHash, len: replyLen, at: Date.now() })
        }
      }
      // 纯旁白的一轮不开结论卡：卡面上只有一行 🎯 目的行 = 无信息卡片。
      // 0.7.9 P5③：本轮已经换过卡（表格/体积换卡或热重载续卡）⇒ **结论留在当前卡**，
      // 不再另开一张 —— 否则一轮里会出现"过程卡 + 换卡 + 结论卡"三张（维护者 说的"卡片乱发"）。
      const splitConclusion = conclusionEligible && !duplicateConclusion && !card.rotatedThisTurn
      // A 方案：**不分卡**时这张卡本身就是结论卡 ⇒ 升级成完整状态栏；
      // 分卡时它只是过程卡 ⇒ 保持 bare（状态栏由下面新开的结论卡承担）。
      if (!splitConclusion) card.footerMode = 'full'
      let replaced = false
      // 🔴 2026-10-03 P0（真机理，代码实证）：这里原先把 `replySeqs` 覆盖的 note **从过程卡删掉**
      //    （`card.blocks.filter(...)`），而 `replySeqs` 是"从末尾往前扫、**跨过工具调用继续收**"
      //    得来的 ⇒ 一轮里被收进去的叙述可能覆盖**整轮** ⇒ 过程卡被清空成一句指路、
      //    那些文字全部出现在结论卡里。维护者 的验收①是"过程卡的文字和步骤**不动**" ⇒
      //    **过程卡只允许追加，绝不允许删块**（正文保住；结论卡仍自包含，代价是两卡重复同一段）。
      if (duplicateConclusion) {
        // 重复链条：**不再重复发送结论**（也不新开卡），只在末尾追加一行指路。
        card.blocks.push({ type: 'message', text: '✅ 本轮已完成，结论见上方卡片。' })
        replaced = true
      } else if (splitConclusion) {
        // 0.7.14（按需求确定 TASK v3「一条回复发两张卡」· B3 总纲）：**把结论段从过程卡搬走** ——
        //   恢复本函数上方英文注释的原设计（promote the last note … so the reply is not duplicated）。
        //   0.7.5 P0 的「绝不删块」防的是**过程叙述被清空**；0.7.9 收紧后 replySeqs 只含最后那段
        //   连续答复、碰不到过程叙述 ⇒ 搬走它不再有副作用。只移 replySeqs 命中的 note，
        //   其余 note（🎯 行/进度旁白）一条不动（B1）。
        const moveSeqs = new Set(replySeqs)
        card.blocks = card.blocks.filter(
          (b) => !(b && b.type === 'note' && b.seq !== undefined && moveSeqs.has(b.seq)))
        card.blocks.push({ type: 'message', text: CONCLUSION_POINTER })
        replaced = true
      } else if (replySeqs.length > 0) {
        // 0.7.17（stable seal）：渲染层隐藏镜像 note ⇒ 去重失去意义；整条答复直接作为 message 上卡
        //（结论可见 = V2）。full 模式走原去重逻辑，一字不改（下方 else 全体原样保留）。
        // 0.7.19（审查项）：**当场重解析，不读 card.mode** —— 那是上一次 sync 存下的值，
        // 而紧随其后的渲染（buildCardPayload）每次都会重解析；两帧之间 cfg/chatKinds 变了就错位：
        // seal 按 stable 推了 reply、渲染却按 full 画 ⇒ 同段答复显示两次（反向则答复消失）。
        if (resolveCardMode(bot, chatId) === 'stable') {
          card.blocks.push({ type: 'message', text: reply })
          replaced = true
        } else {
        // 🔴 0.7.9（2026-10-03 ②「过程卡文字突然消失」）：**只追加，绝不覆盖 note、绝不删块**。
        //    旧实现在这里把 replySeqs 命中的 note 覆盖成整段 reply、其余同批 note 全删 ——
        //    而 replySeqs 是"从末尾往前扫、跨过工具调用继续收"得来的（见上方 L3563-3579），
        //    一轮里它能覆盖**整轮**叙述 ⇒ 过程卡的分步叙述被吞成一段（就是"文字消失"的观感）。
        //    这一分支的触发面比 0.7.5 修的分卡路径更宽：**所有 <30s 回合、纯旁白回合、notSpoken 回合**
        //    都走这里（conclusionEligible = !notSpoken && !narrationOnlyTurn && elapsed>=30s）。
        // 0.7.10（独立审查项 修正）：**不能按"整段相等"判重** —— 镜像 note 走 appendNote 时会被
        //   `clipNoteText(…, MAX_NOTE_CHARS=500)` 处理，而它**不是纯截断**：它在 500 字附近**按换行切**、
        //   去掉尾部表格行、**补一个 `…`**、还可能把被切掉的 🎯 目的行**前置**到 note 开头 ⇒ 剪过的 note
        //   **不是 reply 的前缀**（我第一版用 startsWith 判，仍然失配 —— 自查时当场发现并改掉）。
        //   判据改为**最长公共前缀**：
        //     · 没被截断（整段已在卡上）⇒ 公共前缀 = 整段 ⇒ 尾部为空 ⇒ 一个字都不追加（零重复）
        //     · 被截断/换行切过 ⇒ 公共前缀 ≈ 500 ⇒ 只补 `…` 之后那半段（不丢字、也不重复前 500 字）
        const replyRaw = String(reply)
        const commonPrefixLen = (a, b) => {
          const n = Math.min(a.length, b.length)
          let i = 0
          while (i < n && a[i] === b[i]) i++
          return i
        }
        // 0.7.11（独立审查 0.7.10：审查项 / 审查项 / 审查项，逐条核对 0 误报）三处修正：
        // ① 「整段已在卡上」（公共前缀 = 整段）必须**显式**判「无需追加」，不受 120 阈值闸限制 ——
        //    否则 <120 字的短回复整段重追加（**最高频**路径，恰是本去重要消灭的重复，审查项）。
        // ② 归一化会折叠空白（\n\n→空格、首尾 trim）⇒ 归一化长度 ≠ 原文长度；切原文必须用
        //    「归一化下标 → 原文下标」映射（normWithMap 的 ends），不能拿归一化长度直接 slice（审查项）。
        // ③ clipNoteText 会把被截掉的 🎯 目的行**前置**到镜像 note 开头（见上方 missing 分支：
        //    `missing… + '\n' + clipped`，0.7.10 注释写"补回末尾"系笔误）⇒ 比较前两侧都要剥掉
        //    前置 🎯 行，否则"🎯 在末尾"的长回复（smoke 28 形状）公共前缀 = 0，整段重追加（审查项）。
        // 安全阀：凡这次"不再追加"的部分（前置行、已展示前缀）必须逐段确认真的在卡上；
        // 任何一段查不到 ⇒ 放弃去重整段照发 —— 宁可重复，不可丢字（维护者 关键约束）。
        // 0.7.12（审查 2m+3low 全收）：归一化单一信源（normWithMap 兼供 note 侧）/ onCard 整行比较 /
        //   严格判空 / WS_RE 提升。
        const LEADING_PURPOSE_RE = /^(?:[^\S\n]*(?:[-*][^\S\n]*)?🎯[^\n]*(?:\n|$))+/
        const WS_RE = /\s/
        const normWithMap = (s) => {
          const raw = String(s === null || s === undefined ? '' : s)
          const chars = []
          const ends = []
          let i = 0
          while (i < raw.length) {
            if (WS_RE.test(raw[i])) {
              let j = i
              while (j < raw.length && WS_RE.test(raw[j])) j++
              chars.push(' '); ends.push(j)
              i = j
            } else {
              chars.push(raw[i]); ends.push(i + 1)
              i++
            }
          }
          let a = 0, z = chars.length
          while (a < z && chars[a] === ' ') a++
          while (z > a && chars[z - 1] === ' ') z--
          return { n: chars.slice(a, z).join(''), ends: ends.slice(a, z) }
        }
        const stripLeadingPurpose = (s) => {
          const t = String(s || '')
          const m = t.match(LEADING_PURPOSE_RE)
          return m ? { text: t.slice(m[0].length), stripped: m[0] } : { text: t, stripped: '' }
        }
        const noteTexts = card.blocks.filter((b) => b && typeof b.text === 'string' && b.text).map((b) => b.text)
        const onCard = (line) => {
          const t = line.trim()
          // 0.7.12（审查项）：**整行**比较 —— 子串命中会把"卡上有更长的行"误当"这条短目的行已展示"，
          // 在非镜像巧合路径上从尾部丢字（违反"宁可重复，不可丢字"）。
          return Boolean(t) && noteTexts.some((tx) => tx.split('\n').some((l) => l.trim() === t))
        }
        const replyStripped = stripLeadingPurpose(replyRaw)
        const stripOffset = replyStripped.stripped.length
        const rm = normWithMap(replyStripped.text)
        const replyNorm = rm.n
        let shownChars = -1
        for (const b of card.blocks) {
          if (!b || typeof b.text !== 'string' || !b.text) continue
          const nn = stripLeadingPurpose(b.text)
          const n = normWithMap(nn.text).n
          if (!n) continue
          const c = commonPrefixLen(n, replyNorm)
          const fullShown = c === replyNorm.length && replyNorm.length > 0
          // 阈值 120：避免把"一句短旁白恰好与开头相同"误判成"这段已经展示过了"（整段命中不受此限）
          if (!fullShown && c < 120) continue
          const strippedLines = (replyStripped.stripped + '\n' + nn.stripped).split('\n').filter((x) => x.trim())
          if (!strippedLines.every(onCard)) continue
          const rawEnd = c > 0 ? rm.ends[c - 1] : 0
          const abs = fullShown ? replyRaw.length : stripOffset + rawEnd
          shownChars = Math.max(shownChars, abs)
          if (fullShown) break
        }
        let tail
        if (shownChars < 0) {
          tail = replyRaw
        } else {
          // 已在卡上的目的行不随尾部重复（clipNoteText 的 kept/missing 保证它们全部可见过）；
          // 卡上查不到的目的行保留 —— 宁可重复，不可丢字。
          tail = replyRaw.slice(shownChars).split('\n')
            .filter((line) => (/^\s*(?:[-*][^\S\n]*)?🎯/.test(line) ? !onCard(line) : true))
            .join('\n').trim()
        }
        if (tail) card.blocks.push({ type: 'message', text: tail })
        replaced = true
        } // 0.7.17 stable else-end
      }
      if (!replaced) card.blocks.push({ type: 'message', text: reply })
      // 2026-09-27：记下这张刚封口的回合卡 —— 同一轮里紧接着起的 goal/notice 自动轮
      // 会在 AUTO_CARD_REUSE_MS 内复用它，而不是另开一张（见 recentTurnCards 注释）。
      rememberRecentTurnCard(turnAgent.id, { card, bot, chatId, sealedAt: Date.now() })
      if (splitConclusion) {
        console.log('[fs] conclusion split: agent=' + turnAgent.id + ' elapsed=' + elapsedMs
          + 'ms threshold=' + splitMinMs + 'ms tools=' + card.tools.size
          + ' reply_len=' + String(reply).length)
        try {
          await syncCard(bot, chatId, card, true)          // 先把过程卡封口推上去
          const conclusion = makeCardState(turnAgent)
          conclusion.cursor = events.length
          conclusion.status = card.status
          conclusion.blocks.push({ type: 'message', text: reply })
          // 0.7.22（交接清单#2）：结论卡是"内容必须出现"的卡 —— 万一这次推送撞上热重载的
          //   自我拦截（本代已 dispose），把**建卡**这件事一起交给活着的实例做（见 drainCardRelay
          //   的 createIntent），并把兜底正文挂在卡上，建不出来时降级成纯文本也不丢字。
          conclusion.createOnRelay = true
          conclusion.relayFallbackText = reply
          conclusion.relayFallbackCard = card   // 建不出来时结论写回这张过程卡
          await syncCard(bot, chatId, conclusion, true)     // 新消息 = 新卡 ⇒ 飞书会提醒
          // ⚠️ 2026-10-01 审计实测（smoke 34）：`syncCard` **内部把异常吞掉了**
          //    （catch 里只置 `createFailed`／`circuitOpen`，不往外抛）⇒ 建卡失败时这里
          //    依旧会"顺利"走到下面；结果是过程卡写着「结论见下方卡片」、而下面**根本没有那张卡**
          //    （日志特征：`conclusion card opened … card=-`）＝结论只靠纯文本兜底、卡片链条断掉。
          //    ⇒ 必须自己检查 token，未拿到就抛进 catch 走单卡回退。
          //    0.7.22（清单#2）例外：这次推送是**被热重载自我拦截**、已进托孤队列的，
          //    不算"建卡失败"—— 由活着的实例真建，别在这里降级。
          if (!conclusion.token && !hasRelayFor(conclusion)) {
            throw new Error('conclusion card not created (createFailed/circuitOpen)')
          }
          if (!conclusion.token) {
            console.log('[fs] conclusion card handed to next generation: agent=' + turnAgent.id)
          }
          rememberRecentTurnCard(turnAgent.id, { card: conclusion, bot, chatId, sealedAt: Date.now() })
          console.log('[fs] conclusion card opened: agent=' + turnAgent.id
            + ' card=' + (conclusion.token || '-'))
          return {
            card: conclusion,
            reply,
            hadOutput: true,
            waitError: null,
            failure,
            split: true,
          }
        } catch (error) {
          // 建结论卡失败绝不能把回复弄丢：退回单卡（过程卡里补回完整结论）
          console.log('[fs] conclusion card failed, falling back to single card: '
            + String(error && error.message || error))
          card.blocks = card.blocks.filter((b) => !(b.type === 'message' && b.text === CONCLUSION_POINTER))
          card.blocks.push({ type: 'message', text: reply })
          // 回退**必须把这个改动推上去**：否则飞书上那张过程卡仍停在「结论见下方卡片」，
          // 用户永远等不到下面那张卡（＝结论丢失）。2026-10-01 smoke 34 钉住这条。
          card.footerMode = 'full'   // 它现在就是结论卡 ⇒ 该摆状态栏（与"不分卡"路径一致）
          try { await syncCard(bot, chatId, card, true) } catch {}
        }
      }
      return {
        card,
        reply,
        hadOutput: lastSeq !== undefined || card.tools.size > 0,
        waitError: null,
        failure,
      }
    }

    // 2026-11-05：自动新建会话的那一轮，把「上一会话交接」拼进首条消息（与自愈重建共用
    //   `opts.prefix` 通道：同步、不另起回合、不依赖共享 token）。只在本轮注入一次，后续轮次不再重复。
    const leadOpts = Object.assign(
      {},
      commandHold ? { skipSend: true, seqBefore: commandHold.seqBefore } : {},
      autoHandoff ? { prefix: autoHandoff } : {},
    )
    let turn = await runTurn(commandHold && commandHold.agent ? commandHold.agent : agent, leadOpts)
    // 会话级损坏（v4 格式校验拒收等 SessionFormatError 族）⇒ 写入通道已坏、**每轮必炸**，
    // 重建会话正是正解——不得走下面的「上游报错不自愈」分支（2026-10-19 BA 池实锤：
    // 该 skip 让坏会话永远不自愈，同一报错反复出现；内部记录）。
    const sessionCorruptFailure = Boolean(turn.failure
      && /format v4 message|SessionFormatError|session format/i.test(turn.failure.message))
    if (!turn.hadOutput && turn.failure && !sessionCorruptFailure) {
      // 上游已经明确报错（402 欠费／401 密钥／429 限流…以及部署配置错误——unknown prompt
      //   variable／agent-preset/not-found，病根是 bot 配置写错，重建新会话更修不好它）
      //   ⇒ **重建会话修不好它**。
      // 旧行为：照样重建会话＋重试一次 —— 白跑一轮、二次失败，还把真正的报错
      // 换成「已自动重建会话重试」（用户 2026-09-21：「它不会提示我欠费…就直接显示
      // 说本轮没有回复」）。现在：原因留在卡上（runTurn 已写），**不自愈**。
      console.log('[fs] skip self-heal: upstream failure (' + turn.failure.text + ')')
    } else if (!turn.hadOutput && (sessionReused || sessionCorruptFailure)) {
      // 复用/恢复来的会话这一轮一个字都没产出 —— 典型是 dsh web 重启/热重载把回合打断
      // （2026-09-08 首见）。旧实现直接 `splice` 掉旧条目、换空会话重试：用户拿到回复，但
      // **整段历史被摘出绑定**（2026-11-05 14:08 实证：13 万字级长会话被摘，新会话什么都看不到，
      // 只能人工从磁盘会话文件里捞回来）。现在的顺序：
      //   ① 先就地恢复旧会话、在同一上下文上重试本轮；
      //   ② 真不行才新建，且**注入「上一会话交接」正文摘要**；
      //   ③ 旧条目**保留**（/list 看得到、/switch 能切回），只把 active 指到新会话。
      const failedTurn = turn
      const stale = chat.sessions[chat.activeIndex]
      const staleId = String((stale && stale.id) || '')
      // 重建必须落在旧会话同一个工作区（GUI 按 cwd 分组，换组＝旧会话在列表里消失）
      const staleCwd = stale && stale.cwd ? String(stale.cwd) : ''
      const guardOn = Boolean(bot && bot.cfg && bot.cfg.identityGuard)
      console.log('[fs] session ' + (staleId || '?') + ' produced no output; trying in-place resume retry before any rebuild')
      // 旧卡不能停在「正在工作中…」：它已经被 runTurn 封口（状态 + 失败原因都在卡对象里），
      // 但旧的调用路径只在**重试后的**新卡上 sync → 旧卡在飞书里永远转圈（真机 14:35:28 那张）。
      // 这里把它封口后的状态推上去；建卡本来就失败（createFailed/无 token）时 syncCard 会自行跳过。
      try { await syncCard(bot, chatId, failedTurn.card, true) } catch { /* 推送失败不影响重试 */ }

      // ── ① resume 兜底：在**旧会话**上再试一次本轮（不重建、不摘绑定、上下文原样保留）──
      // 交接摘要从**旧会话**的 agent 上读：重建之后它就不在链路里了，务必抓在手里。
      let digestSource = agent
      if (!sessionCorruptFailure && stale) {
        try {
          const revived = await reviveSessionForRetry(bot, stale, agent)
          if (revived && revived.agent) {
            digestSource = revived.agent
            const retried = await runTurn(revived.agent)
            if (retried.hadOutput) {
              turn = retried
              const notice = '🔁 本会话这一轮原先没有产出，已就地恢复原会话重试（历史上下文仍在）。'
              turn.reply = notice + '\n\n' + turn.reply
              turn.card.blocks.unshift({ type: 'message', text: notice })
              resetHealBudget(bot, chatId)
              console.log('[fs] heal(resume): session ' + staleId + ' recovered in place via ' + revived.via
                + ' (context preserved, no rebuild)')
            } else {
              try { await syncCard(bot, chatId, retried.card, true) } catch { /* 同上 */ }
              turn = retried
              console.log('[fs] heal(resume): retry on ' + staleId + ' still produced no output; rebuild is the last resort')
            }
          }
        } catch (error) {
          console.log('[fs] heal(resume) failed for ' + (staleId || '?') + ': ' + String(error && error.message || error))
        }
      }

      // ── ②③ 仍无产出 ⇒ 新建会话（注入交接摘要）＋ 旧条目保留、只移动 active ──────────
      if (!turn.hadOutput) {
        if (!canRebuildAfterHeal(bot, chatId)) {
          console.log('[fs] heal: rebuild budget exhausted for chat ' + chatId + ' (used='
            + Number(healBudgetOf(bot).get(String(chatId)) || 0) + '/' + HEAL_REBUILD_MAX
            + ') — keeping the failed turn as-is, will not create yet another session')
        } else {
          // 原因用上游给的真实原因（有的话），不再一律猜「可能被 dsh 重启打断」。
          // 内部记录：这句同样进员工对话框 ⇒ 走档位闸（L3+ 人话短语；其余统一话术，
          //   原文只进日志——封口那行 `turn sealed` 已带 failure= 全文，ALERT 也在 runTurn 打过）。
          const why = failedTurn.failure
            ? safeFailureReasonForViewer(failedTurn.failure, identityActor, guardOn)
            : '本轮没有产出（上游没有给出失败标记，多半是回合被重启/中断打断）'
          const digest = healHandoffText(digestSource, staleId, why)
          const sessionId = 'fs-main-' + Date.now().toString(36)
          try {
            const handle = await createDedicated(bot, sessionId, staleCwd || undefined)
            // ③ 旧条目留着：/list 里看得到、/switch 能切回去把上下文接回来（label 打标记便于认）
            if (stale && !String(stale.label || '').includes(HEAL_OLD_LABEL)) {
              stale.label = String(stale.label || '主会话') + HEAL_OLD_LABEL
            }
            chat.sessions.push({
              id: sessionId, label: '主会话（自愈重建）', type: 'dedicated', gen: SESSION_GEN, handle,
              cwd: staleCwd || effectiveSessionCwd(bot),
            })
            chat.activeIndex = chat.sessions.length - 1
            persistChats(bot, bot.chats)
            const usedNow = noteHealRebuild(bot, chatId)
            // ② 重跑首条消息时带上「上一会话交接」前缀：正文摘要（不是 id —— 只给 id 新会话读不到内容）
            turn = await runTurn(handle.agent, { prefix: digest })
            // 提示必须**上卡**：旧实现只把它拼进 turn.reply，而卡片送达时用的是卡对象的 blocks
            // → 走卡片路径的用户根本看不到这句（只有卡片失败退化成纯文本时才带）。
            const notice = '⚠️ 上一会话本轮没有产生回复（' + why + '），已自动重建会话重试；旧会话 '
              + (shortSessionId(staleId) || '?') + ' 已保留在绑定里（/switch 可切回），'
              + '本轮已把旧会话最近几轮正文作为「交接」注入新会话。'
            turn.reply = notice + '\n\n' + turn.reply
            turn.card.blocks.unshift({ type: 'message', text: notice })
            console.log('[fs] heal: recreated session ' + sessionId + ' (old ' + (staleId || '?')
              + ' kept in binding, handoff digest len=' + String(digest.length)
              + ', rebuild ' + usedNow + '/' + HEAL_REBUILD_MAX + ')')
          } catch (error) {
            console.log('[fs] heal create failed: ' + String(error && error.message || error))
          }
        }
      }
    }
    if (turn.waitError) {
      removeReactionOnce()
      return
    }
    let cardDelivered = false
    try {
      await syncCard(bot, chatId, turn.card, true)
      // 0.7.22（清单#2）：已进托孤队列 = 有活着的实例接手，**不再另发纯文本**（否则同一段
      //   结论出现两次，正是 维护者 报过的"一个内容发两次"）。
      cardDelivered = (!!turn.card.token && !turn.card.circuitOpen) || hasRelayFor(turn.card)
    } catch {
      cardDelivered = false
    }
    if (!cardDelivered) {
      try {
        const res = await sendPlainText(bot, chatId, turn.reply)
        console.log('[fs] fallback text reply to ' + chatId + ' status=' + String(res.status))
      } catch (error) {
        console.log('[fs] send failed for ' + messageId + ': ' + String(error && error.message || error))
      }
    } else {
      await dedupeDeliveredReplyCard(bot, chatId, turn.card, turn.reply)
      console.log('[fs] card reply delivered to ' + chatId)
    }
    removeReactionOnce()
  }

  // ---- helper subprocess lifecycle -------------------------------------------
  async function spawnHelper(bot) {
    const cfg = bot.cfg
    const appId = cfg.appId && String(cfg.appId).trim()
    const appSecret = cfg.appSecret && String(cfg.appSecret).trim()
    if (!appId || !appSecret) return
    const key = appId + '|' + appSecret + '|' + String(cfg.workspace || '')
    if (bot.proc && bot.proc.status === 'running' && bot.procKey === key) return
    setLastSpawnAt()
    bot.spawningAt = Date.now()
    if (bot.proc) {
      try { bot.proc.kill() } catch { /* ignore */ }
    }
    // 2026-10-02 升级 dsh 0.2.0-rc.2 的真机抓出：`ctx.shell.start(spec)` 已被改名。
    // 0.2 的 ShellExecutor（@deepseek-ai/dsh-shell）抽象方法是 resolve(request) / execute(spec)；
    // 返回的 ShellExecution **形状与旧句柄兼容**（status / kill() / readOutput().delta 都在）。
    // ⚠️ 另一处必须适配的是**超时**：0.2 的 resolve() 会填 timeoutMs 并按 onExpiry 处理，
    // **默认 'kill' 会把我们这种长驻 helper 直接杀掉** ⇒ 必须显式 onExpiry:'none'
    //（官方注释：none 不设截止时间，只能由调用方 signal 或 kill() 停止）。
    // 老版本没有 execute ⇒ 自动退回 start，两个版本都能跑。
    const useExecute = typeof ctx.shell.execute === 'function'
    // 0.7.22（清单#5 安全项）：凭证不上命令行 —— 走 0600 凭证文件，只把**路径**交给 helper。
    // 0.7.22（独立审查 LOW）：写文件失败时**不再退回 argv**。旧实现只在日志里说一句就照发
    //   `node helper.cjs <appId> <appSecret>` —— 那正是本项要消灭的 `ps aux` 明文暴露，
    //   一次瞬时文件系统错误就能把它降级回来。这里改成 fail-closed（不 spawn）：
    //   会话照常由 API 通道工作，只是 helper 不自启，日志会给出明确的重启方式。
    let credArg = ''
    try {
      credArg = ' --cred ' + quoteArg(writeHelperCred(appId, appSecret))
    } catch (error) {
      console.log('[fs] helper cred file write failed, refusing to spawn '
        + '(启动长连接请手动执行：node helper.cjs --cred <凭证文件路径>；'
        + '禁止把 appSecret 放上命令行): '
        + String((error && error.message) || error))
      // 🔴 0.8.0 第七轮门槛（MEDIUM）：**不要把 spawningAt 清成 0** —— 那是每 bot 的 5 秒
      //   起连冷却（`ensureHelpers` 每 500ms 跑一轮）。清零＝凭证**持续**写盘失败（配置目录
      //   只读等）时变成每 500ms 重试 + 每次刷这条多行日志的无界风暴；保留开头写入的时间戳，
      //   重试节奏自然回到 5 秒一次。顺手清掉 `bot.proc`（此时它指向刚 kill 的死句柄），
      //   与下面 `helper start failed` 那条路径保持一致。
      bot.proc = undefined
      return
    }
    const shellRequest = {
      command: 'node ' + quoteArg(HELPER_PATH) + credArg,
    }
    if (useExecute) shellRequest.onExpiry = 'none'
    const spec = ctx.shell.resolve(shellRequest)
    try {
      bot.proc = useExecute ? await ctx.shell.execute(spec) : await ctx.shell.start(spec)
    } catch (error) {
      console.log('[fs] helper start failed: ' + (error && error.message ? error.message : String(error)))
      bot.proc = undefined
      return
    }
    bot.procKey = key
    console.log('[fs] helper spawned (app ' + appId + ')')
  }

  async function ensureHelpers() {
    if (isStopping()) return
    const now = Date.now()
    const refresh = now - getLastConfigCheck() >= CONFIG_REFRESH_MS
    if (refresh) setLastConfigCheck(now)
    const list = await readConfig()

    // Stop helpers whose bot was removed from config.
    for (const [appId, bot] of bots) {
      if (!list.some((c) => c.appId === appId)) {
        console.log('[fs] bot ' + appId + ' removed from config; stopping helper')
        try { if (bot.proc) bot.proc.kill() } catch { /* ignore */ }
        removeHelperCred(appId)
        bots.delete(appId)
      }
    }

    // Ensure one helper per configured bot.
    for (const cfg of list) {
      let bot = bots.get(cfg.appId)
      if (!bot) {
        bot = {
          cfg,
          proc: undefined,
          procKey: '',
          spawningAt: 0,       // cooldown: last spawnHelper() timestamp for this bot
          status: '',
          chain: Promise.resolve(),
          token: undefined,
          tokenExpiresAt: 0,
          lastChatId: '',
          chats: new Map(),
        }
        bot.chats = loadChats(bot)
        bots.set(cfg.appId, bot)
      } else {
        bot.cfg = cfg
      }
      const appId = cfg.appId
      const appSecret = cfg.appSecret
      if (!appId || !appSecret) {
        if (bot.proc && bot.proc.status === 'running') {
          try { bot.proc.kill() } catch { /* ignore */ }
          bot.proc = undefined
        }
        continue
      }
      const key = appId + '|' + appSecret + '|' + String(cfg.workspace || '')
      if (!refresh && bot.proc && bot.proc.status === 'running') continue
      if (now - getLastSpawnAt() < 5000 && bot.proc && bot.proc.status === 'running') continue
      if (bot.proc && bot.proc.status === 'running' && bot.procKey === key) continue
      // Per-bot spawn cooldown: a just-spawned helper may not yet report
      // status 'running', which would otherwise trigger a duplicate spawn on
      // the next 500ms tick (observed: 5x "helper spawned" in a row).
      if (now - bot.spawningAt < 5000) continue
      spawnHelper(bot).catch(error => {
        console.log('[fs] spawnHelper failed: ' + String((error && error.message) || error))
      })
    }
  }

  function drainOutput() {
    for (const bot of bots.values()) {
      if (!bot.proc) continue
      try {
        const read = bot.proc.readOutput()
        if (read && read.delta) {
          for (const line of read.delta.split('\n')) {
            const trimmed = line.trim()
            if (!trimmed) continue
            let msg
            try { msg = JSON.parse(trimmed) } catch { continue }
            handleHelperMessage(bot, msg)
          }
        }
      } catch (error) {
        console.log('[fs] drain error: ' + String(error && error.message || error))
      }
    }
  }

  // 🔴 第四十六轮 MEDIUM#2 的抽取：真机事件入口「命令 → 提问回答 → 插话 → 串行链」四分流
  //   尾段。普通路径与 post 附件下载完成后的续派发**共用同一实现**——两条腿一旦各写一份，
  //   就是第 16 轮那条"两个入口口径不一致"温床的本体复制。text 在此重算：优先取
  //   evt.textRendered（mention 还原/post 落盘说明都由调用方写进这个字段）。
  // 🔴 第四十八轮 审查项（核对为真，两入口共用）：命令通道**不消费 evt.textRendered**
  //   （只吃锚点剥出的 cmd），/plan、/goal 起回合时还走 skipSend 连正文都不重投 ⇒
  //   post 内嵌附件的落盘说明在命令通道两头都不露＝内部记录 的"静默丢附件"从命令口复发。
  //   补一条可见文字回执；没附件时整条跳过（不给普通命令加噪声）。
  function commandAttachmentReceipt(bot, chatId, evt) {
    const notes = typeof evt.postAttachmentNotes === 'string' ? evt.postAttachmentNotes : ''
    if (!notes) return
    const lines = notes.split('\n')
      .filter((l) => l.startsWith(FILE_NOTE_PREFIX) || l.startsWith(FILE_PATH_PREFIX) || l.startsWith(FILE_WARN_PREFIX))
    if (!lines.length) return
    console.log('[fs] post attachment receipt (command channel): ' + String(chatId))
    sendPlainText(bot, chatId, lines.join('\n')).catch((error) => {
      console.log('[fs] post attachment receipt failed: ' + String(error && error.message || error))
    })
  }

  // 🔴 第五十轮 审查项（核对为真）：两个命令入口（内部 handleInbound / 真机事件
  //   dispatchParsedInbound）原来**各抄一份**「占位 chat 建出来 + 当场落盘」，只差局部变量名
  //   和日志串——正是本批次到处在消灭的"两个入口口径不一致"温床（第四十五轮 审查项 当时就是
  //   分别补在两处的）。收成单源：以后改一处不会漏另一处。
  //   为什么必须当场落盘：审批人**第一条消息就是 /help 这类不起回合的命令**时，noteChatPeer
  //   的即时 flush 发生在 chat 建出来之前 ⇒ peer 只在内存、重启即丢、审批卡找不回私聊。
  //   附带口径（同轮 finding 副点，判不修）：群会话换发言人同样会触发 flush——peer/union 两腿
  //   是 C7 认名（内部记录）的数据源、不分通道都读，按"跨重启恢复一致"统一落盘比按 isP2pChat
  //   过滤更稳，过滤反而制造"群里认名重启后漂移"。
  function ensureCommandChat(bot, chatId, where) {
    const isNew = !bot.chats.has(chatId)
    const chat = bot.chats.get(chatId) || { sessions: [], activeIndex: 0 }
    bot.chats.set(chatId, chat)
    if (isNew) {
      try {
        persistChats(bot, bot.chats)
      } catch (error) {
        console.log('[fs] ' + where + ' chat placeholder persist failed: ' + String(error && error.message || error))
      }
    }
    return chat
  }

  // [RC-004-F085-20261117] 评价追问回复路由：发卡程序经 inject-context 声明过回填通道的用户，
  //   其下一条 p2p 纯文本由桥以**桥侧真值 sender_open_id**（入站事件服务端字段，模型在会话里
  //   拿不到——RC-004 v2 注入路线的结构性缺口）优先调 v2 evaluation_chat：
  //     非空回复 ⇒ sendPlainText 回执用户（「已记录」闭环），登记消费；
  //     空回复（v2 无话可说＝无待答轮次）⇒ 不劫持，消息按原链进 agent，登记消费；
  //     端点失败/超时 ⇒ 降级原链＋日志留痕，登记放回（TTL 兜底，注入上下文兜底模型面）。
  //   防误伤三闸：仅 p2p＋仅 text＋仅登记命中（未登记用户/群聊/富文本/合成 _internal 消息零影响）；
  //   同步 take 防 same-拍双 claim；命令分支与待答问分支在本函数之前已各自 return（优先级：命令＞
  //   待答卡＞回填路由＞steer/普通链）。
  function maybeRouteEvalChat(bot, evt, text) {
    if (evt._internal) return false                       // 合成消息（注入/cardfail 等）永不路由
    if (String(evt.chat_type || '') !== 'p2p') return false
    if (String(evt.message_type || '') !== 'text') return false
    if (!text || !String(text).trim()) return false
    const sender = evt.sender && evt.sender.sender_id
    const openId = sender && sender.open_id
    if (!openId) return false
    const entry = evalRoutes.take(bot.cfg.appId, openId)
    if (!entry) return false
    console.log('[fs] evalchat route claimed chat=' + evt.chat_id + ' open=' + String(openId).slice(0, 10)
      + ' tag=' + entry.tag)
    bot.chain = bot.chain.then(async () => {
      let r = null
      try {
        r = await callEvalChat(entry, openId, text)
      } catch (error) {
        console.log('[fs] evalchat route call error: ' + String(error && error.message || error))
      }
      const act = decideRouteAction(r)
      if (act.hijack) {
        console.log('[fs] evalchat route receipt chat=' + evt.chat_id + ' tag=' + entry.tag)
        try { await sendPlainText(bot, evt.chat_id, act.reply) } catch (error) {
          console.log('[fs] evalchat route receipt send failed: ' + String(error && error.message || error))
        }
        return
      }
      if (act.consume) {
        console.log('[fs] evalchat route empty reply (no pending ask), degrade to agent: tag=' + entry.tag)
      } else {
        evalRoutes.reinsert(entry)
        console.log('[fs] evalchat route endpoint failed, degrade to agent (entry kept, ttl bounded): tag=' + entry.tag)
      }
      return handleInbound(bot, evt)
    }).catch((error) => {
      console.log('[fs] handler error: ' + String(error && error.stack || error))
    })
    return true
  }

  function dispatchParsedInbound(bot, evt) {
    const text = typeof evt.textRendered === 'string' ? evt.textRendered : extractText(evt.content)
    const cmd = evt.textCommandAnchor ? splitCommand(evt.textCommandAnchor) : undefined
    // 🔴 第十六轮门槛 MEDIUM（核对为真，而且比那条 finding 的范围更大）：**只有 `resolveCommandName`
    //   认得出的才进命令分支**。旧写法对任何以 `/` 开头的文本都 `handleCommand(...)` + 无条件
    //   `return`，而 `handleCommand` 第一行就是 `if (!resolved) return false`（什么都不做）
    //   ⇒ 认不出的斜杠文本被**静默吞掉**：没有卡、没有回合、连一句回执都没有。
    //   命中形状：群里 `@bot /help2`（命令打错一个字）、手机端 `@张三/李四 今天值班`
    //   （名字紧跟斜杠，锚点第三档剥出 `/李四 …`）、单聊里手打一句 `/tmp/x.txt 看一下`。
    //   内部入口 `handleInbound` 早就有正确口径 —— `handled` 为假就不 return、继续当普通消息处理；
    //   真机事件入口缺同一判据 ⇒ 同一条消息走内部有回、走真机没回（静默丢失的温床）。
    //   修法取**同步判据**而不是等 `handleCommand` 回来再决定：未识别的文本原样落到下面
    //   「提问卡 → 插话 → chain」的普通通道，既不会把已知命令执行两遍，也不改变已知命令的行为。
    if (cmd && resolveCommandName(cmd.name)) {
      const chatId = evt.chat_id
      // 🔴 第四十八轮 审查项（核对为真）：命令分支**不消费 textRendered**（它只吃锚点剥出的 cmd），
      //   /plan、/goal 起回合时更是走 skipSend 连正文都不重投 ⇒ post 的落盘说明在命令通道
      //   两头都不露＝内部记录 要消灭的"静默丢附件"从命令口复发。补一条**可见文字回执**，
      //   两个入口（真机事件 / 内部 handleInbound）各调同一个函数，口径单源。
      commandAttachmentReceipt(bot, chatId, evt)
      // 🔴 第五十轮 审查项：与内部入口**同一条**实现（原来两处逐字节重复，只差日志串）。
      const chat = ensureCommandChat(bot, chatId, 'event')
      // 2026-10-01 修复①（真实入口）：命令**可能在会话里起一个真回合**（/plan <正文>）。
      // 那种情况绝不能在这里 return —— 要落回 handleInbound 走「建卡 → 等回合 → 封口」，
      // 否则那一整轮没有任何卡片持有它（维护者 报障「飞书上没有看到卡片」的根因）。
      handleCommand(bot, chat, chatId, cmd).then((outcome) => {
        if (!outcome || !outcome.turnStarted) return
        bot.chain = bot.chain.then(() => handleInbound(bot, evt, outcome.turnStarted)).catch((error) => {
          console.log('[fs] handler error: ' + String(error && error.stack || error))
        })
      }).catch((error) => {
        console.log('[fs] command error: ' + String(error && error.stack || error))
      })
      return
    }
    // A pending user-question (ask_user_question) is answered by the next
    // plain message. This MUST bypass the chain too: the chain is held by
    // the turn waiting for the answer, so a queued reply would never be
    // processed and the question would hang forever (2026-08-16).
    const chatId = evt.chat_id
    const pendingQ = pendingQuestions.get(qKey(chatId, bot))
    if (pendingQ && text) {
      dropQuestion(pendingQ)
      // 2026-10-02 代码审查项：这条是**文字回答的主路径**（飞书每条纯文本都走这里），
      // 原来漏了 splitLiveCardAfterAnswer ⇒ 回了"批准"之后，上面那张流式卡不被冻结，
      // 整轮后续内容继续堆到他已经划过去的那张卡上（＝"我答了，它却没动"那次回归）。
      // 顺序与 handleInbound 的文字路径一致：先换卡，再改「已收到」态，最后 resolve。
      splitLiveCardAfterAnswer(pendingQ.agentId)
      // 2026-10-02：卡片要跟着变成「✅ 已收到」态（否则按钮仍可点、点了报 record not found）
      finalizeQuestionCard(pendingQ, text)
      pendingQ.resolve(buildQuestionAnswer(pendingQ.questions, text))
      console.log('[fs] question answered via chat: ' + chatId)
      sendPlainText(bot, chatId, '✅ 已收到你的回答。').catch(() => {})
      return
    }
    // [RC-004-F085-20261117] 待答问之后、steer 之前：被追问面试官的回复优先走回填路由（见
    //   maybeRouteEvalChat 头注；返回 true＝已被路由/领取，不再进 agent 链）。
    if (maybeRouteEvalChat(bot, evt, text)) return
    // 回合进行中 ⇒ 直接插话（steer），不再排到 bot.chain 后面等整轮跑完。
    // 见 steerActiveTurn：只有「活跃回合 + 普通消息」才走这条，其余（含无活跃回合）
    // 一律落回原来的串行链，行为不变。
    if (steerActiveTurn(bot, evt, text)) return
    bot.chain = bot.chain.then(() => handleInbound(bot, evt)).catch((error) => {
      console.log('[fs] handler error: ' + String(error && error.stack || error))
    })
  }

  function handleHelperMessage(bot, msg) {

  // 身份未解析期间最多扣住多少条群消息（防"永远取不到 open_id"时无界堆积）
  const GROUP_HOLD_MAX = 20

  function isBotMentioned(evt, bot) {
    if (!bot) return false
    const oid = bot.botOpenId || ''
    const bname = bot.botAppName || ''
    if (!oid && !bname) return false
    const list = []
    if (Array.isArray(evt.mentions)) list.push(...evt.mentions)
    if (!list.length && evt.content) {
      try {
        const p = JSON.parse(evt.content)
        if (p && Array.isArray(p.mentions)) list.push(...p.mentions)
      } catch { /* 非 JSON content 无 @ 信息 */ }
    }
    for (const m of list) {
      if (!m || typeof m !== "object") continue
      const raw = m.id
      const cand = typeof raw === 'string' ? raw : ((raw && raw.open_id) || '')
      if (oid && cand && cand === oid) return true
      if (bname && m.name && String(m.name) === bname) return true
    }
    return false
  }
    if (!msg || typeof msg !== 'object') return
    // 2026-10-04：收到任何 helper 消息就预热本 bot 的 open_id/app_name（@ 判据要用）
    if (!bot.botOpenId) ensureBotOpenId(bot).catch(() => {})
    // Raw debug events from the helper's invoke hook are observation-only —
    // the same event is re-emitted by the registered handler right after.
    if (msg.raw) {
      console.log('[fs] helper event (raw debug): ' + msg.eventType)
      return
    }
    if (msg.type === 'event' && msg.eventType === 'im.message.receive_v1') {
      const evt = normalizeEvent(msg.data)
      // 2026-10-04（维护者 定的规则）：**群聊里只有 @ 本 bot 才处理**；单聊（p2p）照旧全处理。
      // 为什么：群里多个 bot 彼此都会收到对方的消息，无差别处理就会互相回复 ⇒ 无限互刷
      // （实测两个 bot 在同一群 5 分钟刷出 3666 条事件、上百张卡片）。只认 @ 既止住互刷，
      // 又保留"@ 一下来协作"（人对 bot、bot 对 bot 都靠 @ 触发）。
      // 注意：本块必须位于 `const evt = normalizeEvent(...)` **之后** —— 早于它引用 evt
      //       会抛 `Cannot access 'evt' before initialization`（2026-10-04 踩过，全员不响应）。
      if (String(evt.chat_type) === 'group') {
        const senderType = String((evt.sender && evt.sender.sender_type) || '')
        const mentioned = isBotMentioned(evt, bot)
        if (!bot.botOpenId) ensureBotOpenId(bot).catch(() => {})
        let rawMentions = evt.mentions
        if (!rawMentions && evt.content) {
          try { rawMentions = JSON.parse(evt.content).mentions } catch { rawMentions = undefined }
        }
        console.log('[fs] group msg diag: sender_type=' + senderType
          + ' mentioned=' + mentioned
          + ' botOpenId=' + String(bot.botOpenId || '').slice(0, 16)
          + ' botName=' + String(bot.botAppName || '')
          + ' mentions=' + JSON.stringify(rawMentions || []).slice(0, 260))
        if (!mentioned) {
          // 0.7.21：`!bot.botOpenId` 时这条**不是**"没 @"，而是"还不知道自己是谁"。
          //   直接 return 会让每次重启/热重载后的**第一条群消息即使 @ 了也无声消失**
          //   （真机表现＝"群里 @ 它第一次没反应，第二次才理"）。冒烟实证：移植这道门后
          //   13 条群用例全红，全红在同一条缝上。
          //   修法：身份解析完成前把该 bot 的群消息**按到达顺序扣住**（只有第一条触发取身份，
          //   所以重投顺序＝到达顺序），解析成功后原样重投；**取不到身份**才按"没 @"丢弃
          //   （保持 维护者 定的 fail-closed，不放大互刷风险）。
          if (!bot.botOpenId) {
            const held = bot.pendingGroupMsgs || (bot.pendingGroupMsgs = [])
            if (held.length >= GROUP_HOLD_MAX) {
              console.log('[fs] group msg dropped (bot open_id unresolved and hold queue full): '
                + String(evt.message_id || ''))
              return
            }
            held.push(msg)
            console.log('[fs] group msg held pending bot open_id: ' + String(evt.message_id || '')
              + ' queued=' + held.length)
            if (held.length === 1) {
              ensureBotOpenId(bot).then(() => {
                const list = bot.pendingGroupMsgs || []
                bot.pendingGroupMsgs = []
                if (!bot.botOpenId) {
                  console.log('[fs] group msgs dropped (bot open_id unresolved): count=' + list.length)
                  return
                }
                console.log('[fs] replaying held group msgs: count=' + list.length)
                for (const item of list) handleHelperMessage(bot, item)
              }).catch((error) => {
                console.log('[fs] group msg hold failed: ' + String(error && error.message || error))
                bot.pendingGroupMsgs = []
              })
            }
            return
          }
          if (relayAllowance(bot, evt)) {
            // P0-6：opt-in 接力通道放行（默认 self_only 到不了这里；计数/冻结在内部处理）
            console.log('[fs] group msg relayed (groupRelay): ' + String(evt.message_id || ''))
          } else {
            console.log('[fs] group msg without @bot ignored: ' + String(evt.message_id || ''))
            return
          }
        }
      }
      // 0.7.19（审查项-C）：**早记 chat 类型** —— 命令（/switch 等）在 handleInbound 之前
      // 就从这条链分流走了（`!outcome.turnStarted` 直接 return，见下方 then），永远走不到
      // handleInbound 里的记录 ⇒ 热重载后群的第一条命令必然绕过 stable 门禁（fail-open，
      // 用例 67 实测红：/switch 在群里照常出切换卡）。与 handleInbound 同款守卫：带字段才写。
      if (evt.chat_type) {
        if (!bot.chatKinds) bot.chatKinds = new Map()
        bot.chatKinds.set(evt.chat_id, String(evt.chat_type))
      }
      // 🔴 第五十一轮 MEDIUM#1（核对为真）：peer 登记**不吃 chat_type**（noteChatPeer 只要
      //   evt.sender.sender_id），原来却嵌在上面那个 if 里 ⇒ 内部入口（handleInbound:5416）
      //   无条件记、真机入口不带 chat_type 就不记＝本批次到处在消灭的"两个入口口径不一致"，
      //   而 chatPeers 正是 approverChatFor（重启后审批卡找得到人）与命令路径认人的数据源。
      noteChatPeer(bot, evt.chat_id, evt)
      // Control commands (/stop etc.) bypass the serial chain so they can
      // interrupt a running turn immediately — queuing them behind the turn
      // makes /stop arrive only after the turn finished (2026-08-15).
      // P0-2（0.8.0 互认）：根级 mentions 先解析、占位符先还原，**然后**分两路：
      //   ① 给 agent 的正文用**还原后**的文本（占位符绝不进上下文）；
      //   ② 命令解析用**锚点**（从原始文本剥掉前导 @ 占位符）——第十三轮 MEDIUM#2：
      //      还原后的 `@名字 /stop` 首字符不是 `/`，`splitCommand` 照样判不出命令，
      //      所以群里 `@bot /命令` 此前**一直**是"当普通消息处理"（旧注释声称已修复，
      //      实际没修 —— 现已由用例 97 钉住）。
      const mentionList = normalizeMentionList(evt.mentions)
      const rawText = extractText(evt.content)
      let text = rawText
      if (mentionList.length) {
        text = renderMentions(rawText, mentionList)
        evt.textRendered = text
        evt.mentionFooter = mentionFooter(mentionList, bot)
      }
      evt.textCommandAnchor = commandAnchor(rawText, mentionList)
      // 改造⑤：登记 维护者 这条消息，便于他之后引用自己的消息时也能带上下文
      rememberMessage(evt.message_id, '用户的消息：' + String(text || '(非文本消息)'))
      // 🔴 第四十六轮 MEDIUM#2（核对为真）：handleHelperMessage 是**同步函数**，而 post 附件抠取
      //   只落在 handleInbound ⇒ 入口「提问回答」（6469 一带）与「回合进行中插话」（steer）两支
      //   在它之前 return ⇒ 回合/提问挂着时收到「文字+文件」的 post，附件照样静默丢——正是 内部记录
      //   要消灭的形状。修法：post 带附件先**串行**下载（按出现顺序），落盘说明拼进
      //   evt.textRendered，再交 dispatchParsedInbound **原样走原分流**——绕链语义不变，只晚一次下载。
      const evPostAtts = String(evt.msg_type || evt.message_type || '') === 'post'
        ? extractPostAttachments(evt.content) : []
      // 🔴 第四十八轮 审查项（核对为真）：post 附件把派发推到了异步（下载完才 dispatch），
      //   而同一拍 drain 里**后到的普通消息仍是同步先派发** ⇒ 提问挂着时，带附件的那条真回答
      //   会被后到的普通文字抢先消费（答案错挂到人头上）。修法：入站派发按 bot 排一条
      //   **到达顺序尾队列**。豁免＝刹车/管理类命令（`/stop`、`/plan off`、`/goal`、
      //   `/goal pause`）——它们必须随时可达，绝不许排在一条正在下载的附件之后（与上方
      //   「Control commands bypass the serial chain」以及 handleCommand 的闸门豁免同一口径）。
      const anchorCmd = evt.textCommandAnchor ? splitCommand(evt.textCommandAnchor) : undefined
      const anchorName = anchorCmd ? resolveCommandName(anchorCmd.name) : undefined
      const anchorArg = anchorCmd ? String(anchorCmd.arg || '').trim() : ''
      const isBrake = anchorName === 'stop' || isBrakeSubcommand(anchorName, anchorArg)
      const enqueueInbound = (task) => {
        if (isBrake) {
          Promise.resolve().then(task).catch((error) => {
            console.log('[fs] inbound dispatch failed: ' + String(error && error.message || error))
          })
          return
        }
        const prev = bot.inboundDispatchTail || Promise.resolve()
        const next = prev.then(task, task).catch((error) => {
          console.log('[fs] inbound dispatch failed: ' + String(error && error.message || error))
        })
        bot.inboundDispatchTail = next
      }
      if (evPostAtts.length) {
        // 🔴 第四十七轮 审查项（核对为真）：飞书长连接是 at-least-once（同 app 还可能两 helper 并订），
        //   去重的"认领"发生在下游 handleInbound/steer ⇒ 重投的 post 事件原来会**先重复下载一遍**
        //   （落一份 -2 重复文件＋误导的 inbound file saved 日志）才被下游判重丢。用**无副作用**的
        //   窥探先判：见过就地整条丢（与下游判重同一判据、同一留痕口径）。
        // 🔴 第五十轮 审查项（核对为真）：认领被本轮的"先下载再派发"推到了下载**之后** ⇒ 光窥探
        //   "已认领"盖不住"第一份还在下载"这个窗口，判据换成 `inboundBusy`（已认领 ∪ 在飞）。
        if (inboundBusy(bot, evt.message_id)) {
          console.log('[fs] duplicate inbound skipped (pre-download): ' + String(evt.message_id || ''))
          return
        }
        evt.postAttachmentsApplied = true
        // 入队即登记在飞；任务收尾释放（不许永久认领——派发没成时要能被下一份接管，
        //   口径同 2026-10-01「steer 只窥探不认领」那条事故）。
        const inFlightKey = markInboundInFlight(bot, evt.message_id)
        let augmented = text
        let attNotes = ''
        // 🔴 第四十八轮 审查项：派发点在尾队列任务里**只出现一次**（第四十七轮 MEDIUM#2 的
        //   dispatchedOnce 旗标随之删除——排队后不存在"catch 罩住 dispatch 再补一刀"的形状）。
        //   下载链自己包 try：断链只丢落盘说明，文字照常放行。
        enqueueInbound(async () => {
          try {
            for (const att of evPostAtts) {
              try {
                const note = await withDownloadBail(
                  downloadAndSaveResource(bot, evt.message_id, att.key, att.type, att.fileName), att.fileName)
                if (note) {
                  augmented += (augmented.trim() ? '\n' : '') + note
                  attNotes += (attNotes ? '\n' : '') + note
                }
              } catch (error) {
                console.log('[fs] post attachment chain failed: ' + String(error && error.message || error))
              }
            }
            evt.textRendered = augmented
            // 🔴 第四十八轮 审查项（核对为真）：命令分支只吃锚点剥出的 cmd，**不消费 textRendered** ⇒
            //   落盘说明在命令通道两头都不露（agent 没收到、维护者 也看不到；/plan <正文>+附件 更明显：
            //   起回合走 skipSend，正文里的"已保存到"永远不会送进会话）。单列一个字段供命令支补回执。
            evt.postAttachmentNotes = attNotes
            dispatchParsedInbound(bot, evt)
          } catch (error) {
            // 派发这一步真抛了＝这条走不通（永远不会被认领）⇒ 撤掉标记，留给重投一次机会；
            // 正常路径**不在这里撤**——标记由下游 isDuplicateInbound 认领时撤
            //（第五十一轮 MEDIUM#2：早撤会在"排进链→真认领"之间开出重复下载的窗口）。
            releaseInboundInFlight(inFlightKey)
            throw error
          }
        })
        return
      }
      enqueueInbound(() => dispatchParsedInbound(bot, evt))
      return
    }
    if (msg.type === 'event' && msg.eventType === 'card.action.trigger') {
      // Card clicks MUST bypass the serial chain: the chain is held by the
      // turn waiting on the approval, so a queued click would only be
      // processed after the approval times out (2026-08-16).
      // 内部记录（2026-11-07）：飞书回调 3 秒超时会**重投同一 event_id** ⇒ 判重必须在
      //   真正执行点击动作之前；处理抛错则把 key 还回去（真失败要能被下一次重投救回来）。
      const claim = claimEvent(bot, undefined, msg.data, 'card.action.trigger')
      if (claim.duplicate) return
      try {
        handleCardAction(msg.data, bot)
      } catch (error) {
        releaseEvent(claim.key)
        console.log('[fs] card action error: ' + String(error && error.stack || error))
      }
      return
    }
    if (msg.type === 'event') {
      // Anything else that arrives over the long connection (debug hook in
      // helper.cjs marks raw events) — shows whether callbacks reach us at all.
      console.log('[fs] helper event (unhandled): ' + msg.eventType + (msg.raw ? ' [raw]' : ''))
      return
    }
    if (msg.type === 'ready') {
      bot.status = 'connected'
      console.log('[fs] long connection ready (app ' + bot.cfg.appId + ')')
      return
    }
    if (msg.type === 'warn') {
      // helper 的**劝告**（如「凭据走了 argv 明文通道」）不是故障：原先它发 type:'error'
      // ⇒ 这里按 `helper error` 打，运维会当真去查，还会淹没真正的 helper 故障。
      console.log('[fs] helper warn: ' + String(msg.message))
      return
    }
    if (msg.type === 'error') {
      console.log('[fs] helper error: ' + String(msg.message))
      return
    }
    if (msg.type === 'status') {
      const state = msg.status && msg.status.state ? msg.status.state : '?'
      const attempts = msg.status && msg.status.reconnectAttempts ? '/' + String(msg.status.reconnectAttempts) : ''
      const line = state + attempts
      if (line !== bot.status) {
        bot.status = line
        console.log('[fs] connection status (app ' + bot.cfg.appId + '): ' + line)
      }
    }
  }



""
  // ─── 工作区 / 会话 两级切换（2026-10-02 定稿 A 方案，与 GUI 同源）────────────
  // 需求原文：「切换会话 = 可以切到**任何一个工作区**；会话列表 = **同一个工作区里面的不同会话**」——
  // 这正是 DSH 自己的模型：**工作区是 `workspaceRegistry` 里的注册实体**
  //（`{path,title,sessionIds[]}`，GUI 侧边栏用的就是它），**会话挂在它下面**（实体的 `sessionIds`）。
  // 旧实现把两个概念混在一张卡里：第③组标题写"其它工作区"，列的其实是"别的工作区里的会话"，
  // 而且是**从会话 cwd 反推、从不读注册表**（旧代码里 `workspaceRegistry` 零命中）⇒ 飞书与 GUI 可能各说各话。
  // 现在分两级：
  //   ① `/switch` → **工作区卡**（注册表优先 + 会话里出现过的目录兜底），每行「进入看会话」/「在这里新建」；
  //   ② 点「进入」（或 `/switch <工作区序号>`）→ **该工作区的会话卡**，每行「接管」/「新建」，
  //      底部有「← 返回工作区列表」；
  //   ③ `/list` = **当前工作区的会话**（当前工作区 ＝ 活跃会话的 cwd）。
  // 两个安全约束（写进卡面，不让 维护者 猜）：
  //  · **正在跑这一轮**的会话（🟡）不给"接管" —— 同一会话被两处同时驱动会写坏历史。
  //    注意（2026-11-16 实测纠偏）：判据从"活着（live）"收窄成"真的在跑"
  //    （见 sessionIsRunning）——"活着但空闲"的会话必须能切，否则整张卡全被挡成"不能切换"。
  //  · "新建"不碰任何旧会话：只是在该工作区开一个全新会话（cwd = 那个工作区），
  //    并**顺手挂进 `workspaceRegistry`**（best-effort）⇒ GUI 侧边栏也立刻看得到它。
  const SWITCH_CARD_TTL_MS = 15 * 60 * 1000
  const SWITCH_SUMMARY_MAX_BYTES = 4 * 1024 * 1024   // 只对小于此体积的日志读"首条消息"当摘要
  // 摘要显示多少字。2026-10-04：「摘要不够长啊，能搞长一点吗？」（实测 lens 全是 61 ⇒ 全部撞上限）。
  // 前缀去掉后正文能显示更多，这里给 120 字（约两行）；要调只改这一个数。
  const SWITCH_SUMMARY_CHARS = 120
  // 摘要读取的**单条超时**。2026-10-04 实测：8 条会话里 5 条拿到 `no snapshot …(timeout?)`
  //   ⇒ 1.5 秒对"加载整份会话日志"（几十 MB）太短 ⇒ 放宽到 5 秒。
  const SWITCH_SUMMARY_TIMEOUT_MS = 5000
  const SWITCH_WS_LIMIT = 12          // 工作区最多列几个（注册表之外从会话兜底补的也算在里面）
  // 单个工作区**最多列多少行会话**，以及一页放几个 —— 两个数现在是同一个值 10。
  // 2026-11-16 维护者 定稿（原话）：「我的想法是它要能显示最近的10个会话。不用很多，就最近有沟通过
  // 的10个会话就可以了」⇒ 他要的是**一屏看到最近的 10 个**，不是"再翻一页才看全 10 个"
  // ⇒ 上限与每页条数一起设成 10（页数恒为 1，翻页按钮自然不再出现）。
  // 这取代 2026-10-02 那条「每页 5 个、做一个翻页」的旧口径（A22：作废的直接删，不留残句）。
  // 沿革：11-16 上午先把它从 12（死常量时代的上限）放到 50，维护者 明确"不用很多，10 个就够"
  // ⇒ 收到 10。排序口径不变：按最近活跃（mtime 倒序，当前会话置顶）。
  const SWITCH_SESS_PAGE = 10
  const SWITCH_SESS_MAX = 10
  const pendingSwitchCards = new Map()   // token -> { bot, chatId, wsRows, ws, sessRows, timer }

  // 内部记录：本桥自建会话 id 形如 `<session_id>`，slice(0,8) 恰好只剩前缀
  // 「fs-main-」——终态卡句子里所有新建会话显示同一串无信息量前缀（真机实拍
  // staging 0.8.9 /switch 1 new）。区分度在尾巴 ⇒ 对该前缀改取尾 8 位；其余 id
  // 维持 slice(0,8) 原样。纯显示层函数：/switch 文字命令序号解析走列表索引、
  // persistedSessions 的 id 全等比较用完整 id，都不经过这里，不受影响。
  function shortSessionId(id) {
    const s = String(id || '')
    return s.startsWith('fs-main-') && s.length > 8 ? s.slice(-8) : s.slice(0, 8)
  }

  function fmtClock(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return ''
    const d = new Date(ms)
    const p = (n) => String(n).padStart(2, '0')
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
  }

  function workspaceLeaf(cwd) {
    const parts = String(cwd || '').split(/[\\/]/).filter(Boolean)
    return parts.length ? parts[parts.length - 1] : '（无工作区）'
  }

  // 2026-10-12 定稿卡面格式：工作区行括号里给「短路径」——能相对 HOME 缩短就相对
  // （staging：生产目录 ⇒ agents/supervisor），相对不了（跨盘等）原样；
  // 反斜杠统一成正斜杠，与 维护者 给的示例同形。纯显示层，比较用大小写不敏感（Windows 盘符）。
  function shortWorkspacePath(cwd) {
    let p = String(cwd || '').replace(/\\/g, '/')
    const home = String(process.env.HOME || process.env.USERPROFILE || '')
      .replace(/\\/g, '/').replace(/\/+$/, '')
    if (home) {
      const low = p.toLowerCase()
      const homeLow = home.toLowerCase() + '/'
      if (low.indexOf(homeLow) === 0) p = p.slice(home.length + 1)
    }
    return p
  }

  function sameWorkspace(a, b) {
    const norm = (v) => String(v || '').replace(/[\\/]+$/, '').toLowerCase()
    return norm(a) === norm(b) && norm(a) !== ''
  }

  function liveAgentsById() {
    const out = new Map()
    try {
      const agents = ctx.get('agents')
      const list = agents && typeof agents.list === 'function' ? agents.list() : []
      for (const a of list) if (a && a.id) out.set(String(a.id), a)
    } catch (error) {
      console.log('[fs] switch: agents.list failed: ' + String(error && error.message || error))
    }
    return out
  }

  // 会话标题：DSH 把标题写成 `session/title` 事件 → 活着的会话直接从内存事件里取最后一条。
  // ---- 只读回填会话标题（2026-10-02 维护者 选方案 A）----------------------------------
  // 场景：会话表里那些**当前没有活句柄**的历史会话（/list 显示「主会话 / 会话 N」）。
  // 为什么不去 resume：resume 会重放整个会话日志（实测最大 9.98 MB），还可能撞上
  // 「会话被另一个实例持有」；而 **session/title 事件在 seq 14~18（非常靠前）**
  // ⇒ 只读文件**前 512 KB**、逐帧解压就够，全程**不动任何 DSH 状态**。
  // v4/v3 的文件名都认，另兼容 0.1.x 的旧名 session.jsonl.zstd。
  const logTitleCache = new Map()     // sessionId -> title（含空串；避免每次 /list 重复读盘）

  function sessionLogDirs(sessionId) {
    const out = []
    try {
      const root = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions')
      for (const proj of readdirSync(root)) {
        const dir = join(root, proj, String(sessionId))
        if (existsSync(dir)) out.push(dir)
      }
    } catch { /* 目录读不到就当作没有 */ }
    return out
  }

  function titleFromLogFile(file) {
    try {
      if (typeof zstdDecompressSync !== 'function') return ''
      const size = statSync(file).size
      const want = Math.min(size, 512 * 1024)
      if (want <= 0) return ''
      const fd = openSync(file, 'r')
      const buf = Buffer.allocUnsafe(want)
      let got = 0
      try { got = readSync(fd, buf, 0, want, 0) } finally { closeSync(fd) }
      const data = buf.subarray(0, got)
      const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
      let last = ''
      let i = 0
      for (;;) {
        const k = data.indexOf(magic, i)
        if (k < 0) break
        const next = data.indexOf(magic, k + 4)
        const end = next < 0 ? data.length : next
        i = k + 4
        let text = ''
        try { text = zstdDecompressSync(data.subarray(k, end)).toString('utf8') } catch { continue }
        if (text.indexOf('session/title') < 0) continue
        for (const line of text.split('\n')) {
          if (line.indexOf('session/title') < 0) continue
          try {
            const rec = JSON.parse(line)
            const t = rec && rec.type === 'session/title' && rec.data && rec.data.title
            if (typeof t === 'string' && t.trim()) last = t.trim()
          } catch { /* 被截断的半行，跳过 */ }
        }
      }
      return last
    } catch { return '' }
  }

  function titleFromLogs(sessionId) {
    const key = String(sessionId || '')
    if (!key) return ''
    if (logTitleCache.has(key)) return logTitleCache.get(key)
    let found = ''
    outer:
    for (const dir of sessionLogDirs(key)) {
      let files = []
      try {
        files = readdirSync(dir)
          .filter((f) => /^session(\.v\d+)?\.jsonl\.zstd$/.test(f))
          .sort()
          .reverse()          // v4 > v3 > 旧名（字符串降序即可）
      } catch { continue }
      for (const f of files) {
        found = titleFromLogFile(join(dir, f))
        if (found) break outer
      }
    }
    logTitleCache.set(key, found)
    if (found) console.log('[fs] session title backfilled from log: ' + key + ' -> ' + found)
    return found
  }

  // 标题的**零 I/O 来源**：宿主投影缓存里本来就存着每个会话的 title（GUI 侧边栏读的就是它）。
  // 为什么要加（2026-11-16 实测）：「有一些会话它只会显示"会话"然后加一个数字，我要切过去
  // 它才能显示那会话的标题、会话名称。所以我切过去之前，根本不知道它是什么」——
  // 老实现只对**前 5 行**同步读日志回填标题（TITLE_BACKFILL_MAX=5），一页 10 行里排在后面的、
  // 又不在本 chat 绑定里的会话就没有标题，只剩 `会话 N` 这种占位名。
  // 缓存读是同步的、不碰磁盘（宿主注释写明 `cachedSnapshot` 是 zero-I/O listing read）⇒
  // 10 行全都能拿到真名，且不给出卡加延迟；缓存没命中才退回读日志头（titleFromLogs）。
  function cachedTitleFor(meta) {
    if (!meta || !meta.id) return ''
    const pick = (block) => {
      const values = block && block.values
      const t = values ? (values.title != null ? values.title : values.sessionTitle) : undefined
      return typeof t === 'string' && t.trim() ? t.trim() : ''
    }
    try {
      const cache = ctx.get('sessionProjectionCache')
      if (!cache) return ''
      if (typeof cache.cachedSnapshot === 'function') {
        const hit = pick(cache.cachedSnapshot(meta, ['title']))
        if (hit) return hit
      }
      // 当前代还没写过 checkpoint 时，退回"上一版 checkpoint 的标题"这口只读提示（宿主明确支持的路径）。
      if (typeof cache.cachedPredecessorTitle === 'function') {
        const hit = pick(cache.cachedPredecessorTitle(meta))
        if (hit) return hit
      }
    } catch (error) {
      console.log('[fs] switch: projection title hint failed for ' + String(meta && meta.id) + ': '
        + String(error && error.message || error))
    }
    return ''
  }

  function liveTitle(agent) {
    try {
      const events = sessionEvents(agent.session)
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]
        if (!e || e.type !== 'session/title') continue
        const t = e.data && e.data.title
        if (typeof t === 'string' && t.trim()) return t.trim()
      }
    } catch { /* 标题只是展示信息，取不到就算了 */ }
    return ''
  }

  // 会话日志文件的 (size, mtime)：**"最近活跃"的可靠来源**（宿主事件不带墙钟时间，只有文件时间可用）。
  // 为什么要这条兜底（2026-11-16 实测）：「列表不是按照最后对话的顺序来排序的」——
  //   原来只走宿主 `sp.locate(meta)`（它按 `meta.cwd` 拼路径）。一旦 loc 拿不到/路径对不上，
  //   整条链就**静默退回 `meta.createdAt`（创建时间）** ⇒ 列表看起来像"按创建顺序"排的。
  //   这里补一条自己扫盘的兜底（与 titleFromLogs 同一套 sessions/<proj>/<id>/ 目录约定），
  //   并缓存 30 秒——/switch 一次最多 10 行，最多 10 次目录扫描。
  const logFileInfoCache = new Map()     // sessionId -> { at, info }
  function logFileInfo(sessionId) {
    const id = String(sessionId || '')
    if (!id) return undefined
    const now = Date.now()
    const hit = logFileInfoCache.get(id)
    if (hit && now - hit.at < 30000) return hit.info
    let best
    try {
      for (const dir of sessionLogDirs(id)) {
        let files = []
        try {
          files = readdirSync(dir).filter((f) => /^session(\.v\d+)?\.jsonl\.zstd$/.test(f))
        } catch { continue }
        for (const f of files) {
          try {
            const st = statSync(join(dir, f))
            if (!best || st.mtimeMs > best.mtime) best = { size: st.size, mtime: st.mtimeMs }
          } catch { /* 单文件读不到就当没有 */ }
        }
      }
    } catch { /* 目录读不到就当没有 */ }
    logFileInfoCache.set(id, { at: now, info: best })
    return best
  }

  function artifactInfo(sp, meta) {
    try {
      const loc = typeof sp.locate === 'function' ? sp.locate(meta) : undefined
      if (loc && loc.path) {
        const st = statSync(loc.path)
        return { size: st.size, mtime: st.mtimeMs }
      }
    } catch { /* locate 拿不到 ⇒ 走下面的扫盘兜底 */ }
    return logFileInfo(meta && meta.id)
  }

  // 读一份会话日志快照（调用方只用 `{ events }`）。
  // 跨版本策略：**先试 DSH 0.1.6+ 的 `sessionQuery.readSession`，失败再退回旧的 `sessionPersistence.readFrom`**。
  //   2026-10-04 实测（dsh 0.2.0-rc.2）：`dsh-session-persistence` 里**已无 `readFrom`**
  //   ⇒ 旧调用必然失败 ⇒ `/switch` 每条会话后面的「首条消息摘要」**一直是空的**（被 catch 吞掉，静默）。
  //   思路来自外部 PR #1（作者 j4y89tnywy），本实现【在其基础上放宽了 `sp` 为空的限制】：
  //   新接口只用 `sessionQuery`、不需要 `sp` ⇒ 即使持久化服务已改名/缺失，摘要也能读到。
  async function readSessionLog(sp, sessionId) {
    const sq = ctx.get('sessionQuery')
    if (!sq || typeof sq.readSession !== 'function') {
      // 可见诊断：区分「服务名不对/未注册」与「接口调用失败」——
      // 这两者的现象都是"摘要为空"，但修法完全不同（前者要换服务名，后者要修调用）。
      console.log('[fs] switch: sessionQuery unavailable (got=' + (sq ? typeof sq : 'null')
        + ', hasReadSession=' + Boolean(sq && sq.readSession) + ')')
    }
    if (sq && typeof sq.readSession === 'function') {
      try {
        const snap = await sq.readSession(sessionId)
        if (!snap || !Array.isArray(snap.events)) {
          // 诊断：区分「返回 null」「缺 events 字段」「events 不是数组」——三者修法不同。
          // （2026-10-04 实测：8 条会话里 5 条拿不到快照，而超时阈值当时只有 1.5 秒。）
          console.log('[fs] switch: readSession odd shape for ' + sessionId
            + ' got=' + (snap === null ? 'null' : typeof snap)
            + (snap && typeof snap === 'object' ? ' keys=' + Object.keys(snap).join('|') : '')
            + ' eventsType=' + (snap ? (Array.isArray(snap.events) ? 'array' : typeof snap.events) : '-'))
        }
        if (snap && Array.isArray(snap.events)) return snap
      } catch (error) {
        console.log('[fs] switch: sessionQuery.readSession failed for ' + sessionId + ': '
          + String(error && error.message || error))
      }
    }
    if (sp && typeof sp.readFrom === 'function') return sp.readFrom(sessionId, 0)
    return undefined
  }

  // 首条用户消息（摘要）：只对**体积可控**的日志读，绝不为列个表去解析几百 MB 的历史。
  // ⚠️ 2026-10-04（**第四层**，也是真正一直在静默返回的那层）：**改为接收 `sessionId` 而不是 `meta`** ——
  //   调用方在"只有活会话、没有持久化快照"的行上 `meta` 为 undefined（见 buildSessionRows 里的注释），
  //   而本函数开头 `if (!meta || !meta.id) return ''` ⇒ **立刻返回、连一条日志都没有**（纯静默）。
  //   新接口 `sessionQuery.readSession(sessionId)` 只需要会话 id ⇒ **根本不需要 meta**，
  //   所以这里的 meta 依赖纯属历史包袱。三处静默返回也都补上了可见诊断。
  async function firstUserText(sp, sessionId, size) {
    if (!sessionId) {
      console.log('[fs] switch: summary skipped (no sessionId)')
      return ''
    }
    if (Number.isFinite(size) && size > SWITCH_SUMMARY_MAX_BYTES) {
      console.log('[fs] switch: summary skipped for ' + sessionId + ' size=' + size + ' > ' + SWITCH_SUMMARY_MAX_BYTES)
      return ''
    }
    try {
      const pending = Promise.resolve(readSessionLog(sp, sessionId))
      pending.catch(() => {})                       // 超时后仍会 reject：先挂上处理器
      const raced = await Promise.race([
        pending,
        new Promise((resolve) => { setTimeout(() => resolve(undefined), SWITCH_SUMMARY_TIMEOUT_MS) }),
      ])
      if (!raced || !Array.isArray(raced.events)) {
        console.log('[fs] switch: no snapshot for ' + sessionId
          + ' raced=' + (raced === undefined ? 'undefined(timeout?)' : typeof raced))
        return ''
      }
      // 2026-10-04 决策：**摘要用【最近一句】，不用第一句** ——
      //   ① 会话标题本来就是按开头/主题生成的 ⇒ 摘要再用第一句＝重复；最近一句才互补；
      //   ② 认出会话靠的是"我刚在聊什么" ⇒ 长会话里第一句早忘了，最近一句才是记忆锚点。
      //   实现：**从后往前扫，命中即返回**（即最后一条真实用户消息）。
      for (let i = raced.events.length - 1; i >= 0; i--) {
        const ev = raced.events[i]
        if (!ev || ev.type !== 'user/message') continue
        // ⚠️ 两种事件结构都要兼容（2026-10-04 实测差异）：
        //   · 旧 `sessionPersistence.readFrom`：{ type, data: { source, content: [{ text }] } }
        //   · 新 `sessionQuery.readSession`：payload 就是 UserMessage 本体（**不一定有 `data` 包装**）
        const d = (ev.data && typeof ev.data === 'object') ? ev.data : ev
        const src = (d && d.source) || {}
        if (src.kind && src.kind !== 'user') continue
        const raw = (d && d.content) || (d && d.message && d.message.content) || []
        let text = (Array.isArray(raw) ? raw : [])
          .map((c) => (c && typeof c.text === 'string' ? c.text : ''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim()
        // 去掉【插件自己加的投递前缀】（`[飞书 ou_…] ` / `[飞书 姓名] ` / `[飞书消息] `）——
        // 那是给人看的标记，**不该占据摘要**（2026-10-04：「它显示的是飞书开头的那串代码」）。
        text = text.replace(/^\[飞书[^\]]*\]\s*/, '')
        // 0.8.0 互认的两条**明细行**（【发送方】/【本条 @ 的对象】）同理只该进模型上下文：
        //   它们被拼进会话文本后会持久化成 user/message，而摘要只剥开头前缀的话，
        //   尾巴上的 `kind=… open_id=…` 会跟着短消息一起显示到 /switch 卡片的灰字上
        //   （第五轮门槛 MEDIUM）。上面的 /\s+/ 归一已把换行折成空格，故按空格版匹配；
        //   末尾的「（你在引用这条消息…）」是有效上下文，**保留**，所以只削到它为止。
        text = text
          .replace(FOOTER_STRIP_RE, '')
          .trim()
        if (text) return text.length > SWITCH_SUMMARY_CHARS ? text.slice(0, SWITCH_SUMMARY_CHARS) + '…' : text
      }
      // 一条**可见诊断**：本会话里一个 user/message 的正文都没取到时，把实际见到的事件类型打出来。
      // （避免再次出现"摘要为空但日志全绿"的静默失败）
      const kinds = {}
      for (const ev of raced.events) { const t = (ev && ev.type) || '?'; kinds[t] = (kinds[t] || 0) + 1 }
      console.log('[fs] switch: no user text for ' + sessionId
        + ' events=' + raced.events.length + ' types=' + JSON.stringify(kinds).slice(0, 220))
    } catch (error) {
      console.log('[fs] switch: summary read failed for ' + sessionId + ': ' + String(error && error.message || error))
    }
    return ''
  }

  // 工作区注册表（DSH 原生，GUI 侧边栏用的就是它）。宿主侧服务名 `workspaceRegistry`，
  // 客户端侧叫 `workspaces` —— 两个都试；拿不到就退回"从会话 cwd 反推"（见 buildWorkspaceRows）。
  function registryEntities() {
    try {
      const reg = ctx.get('workspaceRegistry') || ctx.get('workspaces')
      if (!reg || typeof reg.list !== 'function') return []
      const list = reg.list()
      return Array.isArray(list) ? list : []
    } catch (error) {
      console.log('[fs] switch: workspace registry list failed: ' + String(error && error.message || error))
      return []
    }
  }

  function cwdOfEntry(entry, live) {
    const agent = live.get(String(entry && entry.id)) || (entry && entry.handle && entry.handle.agent)
    const header = agent && agent.session && agent.session.header
    return String((header && header.cwd) || (entry && entry.cwd) || '')
  }

  // **当前工作区 ＝ 活跃会话的 cwd**（插件里没有"当前工作区"这个独立状态；见背景事实库第九节）。
  // ⚠️ 口径必须与 sessionCandidates **完全一致**（门槛第三轮 审查项）：
  // 那边是"持久化值优先、活 header 只兜底"，这里原来只看活 header/handle ——
  // 而 `persistChats` 只存 id/label/title/type/gen，**不存 cwd** ⇒ 插件重启后、第一条消息之前，
  // 活跃会话既没有活 agent 也没有 handle，cwdOfEntry 返回空 ⇒ 退回 bot 默认工作区，
  // 与同一条会话的候选（有真实持久化 cwd）**不一致** ⇒ /list 会指到默认工作区、
  // 卡上"当前工作区"也标错，连"当前工作区必在卡上"那条兜底都会找不到对象而静默跳过。
  // ⇒ 优先用候选集合里那条会话的 cwd（已经过同一套"持久化优先"规则）。
  function currentWorkspaceOf(bot, chat, cands) {
    const live = liveAgentsById()
    const active = chat && chat.sessions && chat.sessions[chat.activeIndex]
    const id = active ? String(active.id) : ''
    let cwd = ''
    if (cands && id) {
      const hit = cands.find((c) => String(c.id) === id)
      if (hit && hit.cwd) cwd = String(hit.cwd)
    }
    if (!cwd) cwd = active ? cwdOfEntry(active, live) : ''
    return { cwd: cwd || String((bot.cfg && bot.cfg.workspace) || '') }
  }

  // 会话候选三源合并（活 agent / 持久化快照 / 本聊天会话），按 id 去重。
  // ⚠️ 为什么不能只信注册表：`entity.sessionIds` 是**落盘列表**（只在 bootstrap 重建），
  //   刚新建的会话不会自动进去 ⇒ 只读注册表会把"刚切过去的那个会话"漏掉。
  async function sessionCandidates(bot, chat) {
    const live = liveAgentsById()
    const out = new Map()
    for (const [id, agent] of live) {
      const header = agent && agent.session && agent.session.header
      // ⚠️ 兜底时间戳**必须稳定**（门槛第二轮 medium）：原来这里写 Date.now()，
      // 于是"有活会话、但没有持久化快照"的会话每次调用都换时间 ⇒ ① 会话行排序会漂移
      // （卡片序号与文字命令序号对不上）② 工作区卡上的"最近活动"永远显示当前时刻。
      // 活性由 🟡 表达就够，时间戳只用 id 里能还原的那部分（认不出＝0，交给 id 字典序兜底）。
      out.set(String(id), {
        id: String(id), cwd: String((header && header.cwd) || ''),
        mtime: sessionIdTime(String(id)), meta: undefined, size: undefined,
      })
    }
    const sp = ctx.get('sessionPersistence')
    if (sp && typeof sp.list === 'function') {
      let all = []
      try { all = await sp.list() } catch (error) {
        console.log('[fs] switch: persistence.list failed: ' + String(error && error.message || error))
      }
      for (const meta of all || []) {
        if (!meta || !meta.id) continue
        if (meta.origin === 'subagent' || (meta.delegationDepth || 0) > 0) continue   // 子代理子会话不是可切换目标
        const id = String(meta.id)
        const info = artifactInfo(sp, meta)
        const prev = out.get(id)
        out.set(id, {
          id,
          cwd: String(meta.cwd || (prev && prev.cwd) || ''),
          // 取**已知信号里的最大时间**，而不是 `||` 链（2026-11-16：任一环缺失就退回 createdAt，
          // 排序立刻变成"按创建顺序"）。这里 mtime 是真的"最后一次写日志"，永远 ≥ 创建时间。
          mtime: Math.max(Number((info && info.mtime) || 0), Number((prev && prev.mtime) || 0),
            Number(meta.createdAt) || 0),
          meta,
          size: info && info.size,
        })
      }
    }
    for (const s of (chat && chat.sessions) || []) {
      const id = String((s && s.id) || '')
      if (!id) continue
      const prev = out.get(id)
      // 会话属于哪个工作区：**持久化值优先**（一旦有快照就以它为准），活 header 只当兜底。
      // 理由（2026-10-02 冒烟实测）：活 header 是"当前状态"，若被别的东西改过（测试里多个会话
      // 共用一个 agent 对象、或 resume 后 header 变化），用它覆盖会把会话挪到错误的工作区行下
      // ⇒ 分组与序号一起错。生产里两者本应一致，一旦不一致也以**落盘的那份**为准。
      const cwd = (prev && prev.cwd) || cwdOfEntry(s, live)
      out.set(id, {
        id,
        // 空 cwd 的会话（活 agent 没 header.cwd / 快照没 meta.cwd）原来会**从所有列表里消失**
        // （sameWorkspace('', …) 恒假、make('') 又直接跳过）⇒ 兜到 bot 的默认工作区，
        // 与 currentWorkspaceOf 同一条兜底规则（门槛第二轮 low）。
        cwd: cwd || (prev && prev.cwd) || String((bot.cfg && bot.cfg.workspace) || ''),
        // ⚠️ 兜底时间戳**必须稳定**（2026-10-02 冒烟实测）：原来这里写 Date.now()，
        // 于是"没有持久化快照的会话"每次调用都拿到新时间 ⇒ 卡片序号与文字命令
        // `/switch <工作区> <序号>` 重建出来的序号会漂移（同一行指到不同会话）。
        // 我们自己的会话 id 形如 `fs-main-<base36 时间戳>` ⇒ 直接从 id 里还原真实创建时间。
        // 同上：取最大信号，别让"创建时间"盖掉真实的最后活跃时间。
        mtime: Math.max(Number((prev && prev.mtime) || 0), Number(sessionIdTime(id)) || 0),
        meta: prev && prev.meta,
        size: prev && prev.size,
      })
    }
    return [...out.values()]
  }

  function dirExists(path) {
    try { return Boolean(path) && existsSync(String(path)) } catch { return false }
  }

  // 从我们自己的会话 id 里还原创建时间（`fs-main-<Date.now().toString(36)>`）——
  // 用于给"没有持久化快照"的会话一个**稳定**的排序时间（见下面那处注释）。认不出就返回 0。
  function sessionIdTime(id) {
    const m = /^fs-main-([0-9a-z]+)$/.exec(String(id || ''))
    if (!m) return 0
    const t = parseInt(m[1], 36)
    return Number.isFinite(t) && t > 0 ? t : 0
  }

  // 第一级：**工作区行**。注册表优先（与 GUI 同源），再用"会话里出现过的目录"兜底
  //（注册表只在 bootstrap 重建，运行期新建的会话目录可能还没被收录）。
  async function buildWorkspaceRows(bot, chat, precomputed) {
    const live = liveAgentsById()
    // cands 可由调用方传入：/list 与 /switch 都会紧接着再算一次会话行，
    // 不传的话每次命令都要把 sp.list() + 逐会话 artifactInfo 干两遍（门槛第二轮 审查项）。
    const cands = precomputed || await sessionCandidates(bot, chat)
    const current = currentWorkspaceOf(bot, chat, cands)
    const regRows = []
    const fbRows = []
    const seen = new Set()
    const make = (path, rec) => {
      const key = String(path || '').replace(/[\\/]+$/, '').toLowerCase()
      if (!key || seen.has(key)) return null
      seen.add(key)
      return {
        workspaceId: rec.id || '',
        workspace: String(path),
        path: String(path),
        title: rec.title || workspaceLeaf(path),
        entity: rec.entity,
        sessionIds: rec.sessionIds || [],
      }
    }
    for (const e of registryEntities()) {
      let path = ''
      try { path = String(e.path || '') } catch { }
      if (!path) continue
      let ids = []
      try { ids = Array.isArray(e.sessionIds) ? e.sessionIds.map(String) : [] } catch { }
      const row = make(path, { id: e.id, title: e.title, sessionIds: ids, entity: e })
      if (row) regRows.push(row)
    }
    for (const c of cands) {
      const row = make(c.cwd, { id: '', title: '', sessionIds: [] })
      if (row) fbRows.push(row)
    }
    // 兜底行按**规范化路径**排序（门槛第二轮 审查项）：注册表顺序本身是稳定的，但兜底行
    // 原来按 sessionCandidates 的枚举顺序追加 ⇒ 卡片序号与 `/switch <工作区序号>`、`/list` 里的
    // 「第 N 个」会在两次构建之间漂移（与会话行要修的是同一类缺陷）。
    fbRows.sort((a, b) => a.path.toLowerCase().localeCompare(b.path.toLowerCase()) || a.path.localeCompare(b.path))
    // 上限对**注册表行也生效**（门槛第二轮 审查项），但**两段分别限流**（第二轮 审查项）：
    // 原来 `[...regRows, ...fbRows].slice(0, 12)` 在注册表 ≥12 条时会把**兜底行全部挤掉**
    // —— 包括"只从会话 cwd 出现的工作区"，甚至可能是当前工作区 ⇒ 那些工作区再也点不到。
    // ⚠️ FB_RESERVE 是**下限保留**，不是"兜底行封顶"（门槛第三轮 审查项）：
    // 原来写成 `fbRows.slice(0, FB_RESERVE)` ⇒ 注册表只有 1 条时，兜底行也被压到 ≤4 席，
    // 剩下 7 个空位白白浪费、那些工作区既上不了卡也选不到（只有"当前工作区"靠兜底append 幸存）。
    // ⇒ 兜底行先占满注册表没用到的那部分预算，再按下限补齐。
    const FB_RESERVE = Math.min(fbRows.length, Math.max(2, Math.floor(SWITCH_WS_LIMIT / 3)))
    const regTake = regRows.slice(0, SWITCH_WS_LIMIT - FB_RESERVE)
    // regTake 已被 12-FB_RESERVE 压住 ⇒ 12-regTake.length 恒 ≥ FB_RESERVE，
    // "下限保留"其实是 regTake 那一刀保证的（门槛第四轮 low：原来写成 Math.max(...) 是永远不成立的分支）。
    const fbTake = fbRows.slice(0, SWITCH_WS_LIMIT - regTake.length)
    let rows = [...regTake, ...fbTake]
    // 当前工作区**必须在卡上**（哪怕它在注册表里排得很后）——不然用户看不到"我在哪、怎么回来"。
    if (current.cwd && !rows.some((r) => sameWorkspace(r.path, current.cwd))) {
      const cur = [...regRows, ...fbRows].find((r) => sameWorkspace(r.path, current.cwd))
      if (cur) rows = [...rows.slice(0, SWITCH_WS_LIMIT - 1), cur]
    }
    for (const row of rows) {
      const ids = new Set(row.sessionIds)
      let mtime = 0
      for (const c of cands) {
        if (!sameWorkspace(c.cwd, row.path)) continue
        ids.add(String(c.id))
        mtime = Math.max(mtime, Number(c.mtime) || 0)
      }
      row.sessionIds = [...ids]
      row.sessionCount = row.sessionIds.length
      row.liveCount = row.sessionIds.filter((id) => live.has(String(id))).length
      row.mtime = mtime
      row.current = sameWorkspace(row.path, current.cwd)
    }
    // 健康判定（门槛第二轮 审查项）：**本地目录检查说了算** —— 原来只认 `status()` 返回的
    // 'missing-dir' 这个 token，上游一旦换了别的值（或返回 undefined）而目录已经没了，
    // 卡面照样渲染成健康 🟢。⇒ 目录不在就是 ⚠️；目录在但上游说 missing-dir 也按 ⚠️ 处理。
    // 探活**并发**做（门槛第二轮 low）：串行 await 会把工作区卡的延迟随注册表条数线性拉长。
    await Promise.all(rows.map(async (row) => {
      let missing = !dirExists(row.path)
      try {
        if (!missing && row.entity && typeof row.entity.status === 'function') {
          missing = (await row.entity.status()) === 'missing-dir'
        }
      } catch { /* 判活失败 ⇒ 以目录检查结果为准 */ }
      row.status = missing ? 'missing-dir' : 'ok'
    }))
    return rows
  }

  // 第二级：**某个工作区里的会话行**。
  async function buildSessionRows(bot, chat, ws, precomputed) {
    const live = liveAgentsById()
    const all = precomputed || await sessionCandidates(bot, chat)
    const cands = all.filter((c) => sameWorkspace(c.cwd, ws && ws.path))
    // 排序必须**确定**（2026-10-02 冒烟实测）：卡片上的序号就是 `/switch <工作区> <序号>` 的入参，
    // 两次构建若排出不同顺序，维护者 按卡面序号发文字就会接管到另一个会话。
    // ⇒ 三级稳定键：当前会话最前 → 最近活动在前 → 会话 id 字典序（兜底，保证全序）。
    // activeId 提到排序外（门槛第二轮 low）：排序期间 chat.activeIndex 不会变，放进比较器等于白算 O(n log n) 次。
    const activeId = String(((chat.sessions || [])[chat.activeIndex] || {}).id || '')
    cands.sort((a, b) => {
      const ca = String(a.id) === activeId ? 1 : 0
      const cb = String(b.id) === activeId ? 1 : 0
      const ma = Number(a.mtime) || 0
      const mb = Number(b.mtime) || 0
      return (cb - ca) || (mb - ma) || String(a.id).localeCompare(String(b.id))
    })
    // 标题优先级：活会话内存 > 投影缓存（零 I/O）> 读日志头回填（同步读盘）。
    // 2026-11-16 修（实测：卡片上只剩「会话 N」占位名，切过去才知道是哪个）：
    //   ① 先走缓存拿真名，覆盖整页；
    //   ② 回填额度从写死的 5 提到**整页条数**（SWITCH_SESS_MAX）——旧上限让一页 10 行里后 5 行
    //      永远拿不到标题。读盘仍有上限（就是这一页的行数），且结果进 logTitleCache 复用。
    // 排序口径可核对（2026-11-16 维护者 报「不是按最后对话排序」）：把前 12 行的"最近活跃时间"
    // 打进日志，出问题时能拿它跟真实对话时间对账，不用靠猜。
    console.log('[fs] switch: recency ' + cands.slice(0, 12)
      .map((c) => shortSessionId(String(c.id)) + '@' + (fmtClock(Number(c.mtime) || 0) || '-'))
      .join(' '))
    const TITLE_BACKFILL_MAX = SWITCH_SESS_MAX
    let backfilled = 0
    const rows = cands.slice(0, SWITCH_SESS_MAX).map((c) => {
      const idx = (chat.sessions || []).findIndex((s) => String(s.id) === String(c.id))
      const agent = live.get(String(c.id))
      let title = agent ? liveTitle(agent) : ''
      if (!title) title = cachedTitleFor(c.meta)
      if (!title && backfilled < TITLE_BACKFILL_MAX) {
        backfilled += 1
        title = titleFromLogs(String(c.id))
      }
      return {
        sessionId: String(c.id),
        workspace: (ws && ws.path) ? String(ws.path) : '',
        // path 与 workspace 同值：attachSessionToWorkspace 的兜底链（resolveByPath / create）
        // 认的是 path，缺了它"注册表里没有的工作区"就永远挂不上（门槛第二轮 审查项）。
        path: (ws && ws.path) ? String(ws.path) : '',
        workspaceId: (ws && ws.workspaceId) || '',
        inChat: idx >= 0,
        current: idx >= 0 && idx === chat.activeIndex,
        live: Boolean(agent),
        // 「真的在跑这一轮」——只有它会挡住接管；仅"活着但空闲"不挡（见 sessionIsRunning 注释）。
        running: sessionIsRunning(agent, String(c.id)),
        title,
        label: idx >= 0 ? String((chat.sessions[idx] && chat.sessions[idx].label) || '') : '',
        mtime: Number(c.mtime) || 0,
        summary: '',
        meta: c.meta,
        size: c.size,
      }
    })
    // 没标题的补"首条消息"当摘要（认得出是哪一个）；读盘有代价，最多 8 条
    // 2026-10-04（按需求选定方案 B）：**改为"所有行都取摘要"** ——
    //   原先是 `filter(r => !r.title)`，只有【没标题】的会话才去读；而 DSH 现在几乎每个会话都有标题
    //   ⇒ need 恒为空 ⇒ 首条消息摘要**从来没被读过**（实测：「显示的是标题，但是没有显示会话内容」）。
    //   上限仍是 8 条（读盘开销由它兜住，未变）。
    const need = rows.slice(0, 8)
    if (need.length) {
      const sp = ctx.get('sessionPersistence')
      // ⚠️ 传 `r.sessionId`（**不是 `r.meta`**）—— meta 在"只有活会话"的行上是 undefined，
      //   而 firstUserText 原先第一行就 `if (!meta …) return ''` ⇒ **摘要从不产生、且连日志都没有**
      //   （2026-10-04 找到的第四层，也是这次"改了三刀仍无摘要"的真正原因）。
      const texts = await Promise.all(need.map((r) => firstUserText(sp, r.sessionId, r.size)))
      console.log('[fs] switch: summary fill need=' + need.length
        + ' lens=[' + texts.map((t) => (t ? String(t).length : 0)).join(',') + ']')
      need.forEach((r, i) => { r.summary = texts[i] || '' })
    }
    // 真实候选总数（可能大于 SWITCH_SESS_MAX）。卡面与 `/list` 用它如实标注"还有多少个没列出来"——
    // 不许再把截断后的长度当成"这个工作区一共这么多会话"（2026-11-16：卡面恒写 12，实测误导）。
    rows.candidateCount = cands.length
    return rows
  }

  // ---- schema 2.0 的按钮行（2026-10-02 血泪）------------------------------------------
  // 旧版 1.0 用 `{ tag: 'action', actions: [...] }` 包按钮；**schema 2.0 不再支持 action**
  // ——飞书直接拒建卡：`code 230099 / ErrCode 200861  ErrPath: ROOT -> body -> elements -> [3](tag: action)
  //   ErrMsg: cards of schema V2 no longer support this capability; unsupported tag action`（真机日志）。
  // 2.0 的写法（照抄本仓库**已在生产跑通**的提问卡 questionOptionRow）：
  //   column_set → column → button，且按钮回调走 `behaviors: [{ type: 'callback', value }]`。
  function switchButtonsRow(buttons, flexMode) {
    const list = buttons || []
    return {
      tag: 'column_set',
      // 2026-10-02：「两个按钮要**同一排**，不要分成两行」。
      // 两个按钮时用飞书文档里的 **bisect（二等分）** —— 这是"固定两列并排"的语义；
      // 其它数量退回 stretch。另：不写 background_style（默认值没必要，少一个不确定项）。
      flex_mode: flexMode || (list.length === 2 ? 'bisect' : 'stretch'),
      columns: list.map((b) => ({
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'center',
        elements: [{
          tag: 'button',
          type: b.type || 'default',
          width: 'fill',
          text: { tag: 'plain_text', content: b.label },
          behaviors: [{ type: 'callback', value: b.value }],
        }],
      })),
    }
  }

  // 2026-10-02 选定 **一级 F 版式**（在三个候选里挑的）：
  //   每个工作区两行 —— ① 名字 + 会话数（+ 真的有时才显示 🟡 运行中）
  //                     ② 「进入」「新建」两个按钮**并排**（bisect 等分，不会再被挤成省略号）
  //   卡片底部一个「✕ 取消」（撤销整张卡）。
  // 按他三条原则：**不显示**完整路径、时间戳、短 id、目录健康标记（除非真的有问题 ——
  // 目录不存在时把那一条的路径显示出来，因为那时"是哪个目录"才是必要信息）。
  function buildWorkspaceCard(rows, current) {
    const curName = current && current.cwd ? workspaceLeaf(current.cwd) : '（未定）'
    const elements = [{
      tag: 'markdown',
      content: '**第一步：选工作区**（共 ' + rows.length + ' 个）　当前：**' + curName + '**',
    }]
    rows.forEach((row, i) => {
      const bits = []
      if (row.sessionCount) bits.push(row.sessionCount + ' 个会话')
      if (row.liveCount) bits.push('🟡 ' + row.liveCount + ' 运行中')
      let line = (row.current ? '▶ ' : '') + (i + 1) + '. **' + row.title + '**'
      if (bits.length) line += '　' + bits.join(' · ')
      if (row.status === 'missing-dir') line += '　⚠️ 目录不存在\n　　`' + row.path + '`'
      elements.push({ tag: 'markdown', content: line })
      elements.push(switchButtonsRow([
        { label: '进入', type: 'primary', value: { fs_switch: row.token, fs_level: 'ws', fs_i: i } },
        { label: '新建', type: 'default', value: { fs_switch: row.token, fs_level: 'ws-new', fs_i: i } },
      ], 'bisect'))
    })
    elements.push({ tag: 'hr' })
    elements.push({
      tag: 'markdown',
      content: '<font color=\'grey\'>也可以发文字：`/switch <序号>` 看它的会话 ｜ `/switch <序号> new` 在该工作区新建</font>',
    })
    // 维护者：「加一个取消按钮，一按取消的话，这个卡片就撤销掉」
    elements.push(switchButtonsRow([
      { label: '取消', type: 'default', value: { fs_switch: (rows[0] && rows[0].token) || '', fs_level: 'cancel', fs_i: 0 } },
    ]))
    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true },
      header: { title: { tag: 'plain_text', content: '🗂 选择工作区' }, template: 'blue' },
      body: { elements },
    }
  }

  // 二级卡片（2026-10-02 选定 C 版式 + 当晚三条修改）：
  //   · 一行一个会话：「序号. 标题 (+状态徽标)」 ｜ 右侧「切换」
  //   · **会话之间加一条分隔线**（维护者：「这样看起来就更好看」）
  //   · **每页 5 个**，底部给「← 上一页 / 下一页 →」（翻页是 PATCH 同一张卡，不弹新卡）
  //   · 底部**只留 返回 / 取消**（新建收回到一级菜单的那个按钮上）
  // 会话名进按钮前的截断（2026-10-02：按钮里的文字一旦超长就会被截成省略号）
  const SESSION_NAME_MAX = 16
  function clipSessionName(name) {
    const chars = [...String(name || '')]
    return chars.length > SESSION_NAME_MAX ? chars.slice(0, SESSION_NAME_MAX).join('') + '…' : chars.join('')
  }

  function buildSessionCard(ws, rows, pageInfo) {
    const info = pageInfo || { page: 0, pages: 1, total: rows.length }
    // 截断时**必须说出来**（A57 防呆：不许让"只列了一部分"被读成"一共就这么多"）。
    // 2026-11-16 实测：卡面恒写「12 个会话」，而真实候选可能有上百个 ⇒ 用户以为会话丢了。
    const candidateCount = Math.max(Number(info.candidateCount) || 0, Number(info.total) || 0)
    const hidden = candidateCount > info.total ? candidateCount - info.total : 0
    // 只有真有多页时才写页码：默认 10 个会话一页放得下，卡面不该出现「第 1/1 页」这种噪音。
    const pageTag = info.pages > 1 ? '（第 ' + (info.page + 1) + '/' + info.pages + ' 页）' : ''
    const elements = [{
      tag: 'markdown',
      content: '**第二步：选会话** —— **' + ws.title + '**'
        + '　' + info.total + ' 个会话' + pageTag
        + (hidden
          ? '\n<font color=\'grey\'>该工作区共 ' + candidateCount + ' 个会话，这里按最近活跃列前 '
            + info.total + ' 个（另有 ' + hidden + ' 个更早的未列出）</font>'
          : '')
        + '\n<font color=\'grey\'>▶ 当前 ｜ 按最近活跃排序 ｜ 🟡 正在跑这一轮（跑完才能切）</font>',
    }]
    if (!rows.length) {
      elements.push({ tag: 'markdown', content: '（这个工作区还没有会话）' })
    }
    // 2026-10-02 选定 **L1 版式**：**会话名直接做成整行按钮**（点名字即切换）。
    // 为什么不是"左名字 + 右按钮"：真机实测（K1 左边只 3 个字）也会被渲染成**上下两行** ——
    // 手机端「文字 + 按钮」同行排不了，而**纯按钮行**能并排（K4 并排）。所以让按钮自己承载名字。
    rows.forEach((row, j) => {
      const n = j + 1
      const what = clipSessionName(row.title || row.summary || row.label || '（未命名会话）')
      // 2026-10-04（按需求选定方案 B）：**标题在按钮上，首条消息摘要另起一行灰色小字**。
      //   原实现是 `title || summary` 二选一 ⇒ 标题非空时永远看不到摘要（维护者：「没有显示会话内容」）。
      //   出卡前会经 sanitizeCardElements → sanitizeMarkdownForFeishu 统一清洗 ⇒ 这里不必手工转义。
      const sub = row.summary ? '<font color=\'grey\'>' + clipSessionName(row.summary) + '</font>' : ''
      const blocked = row.running && !row.inChat && !row.current
      if (j > 0) elements.push({ tag: 'hr' })      // 维护者：会话之间要分隔线
      if (blocked) {
        // 不能切换的行**不给按钮**（给了只会点出一句"不能接管"），用一行文字写清
        elements.push({
          tag: 'markdown',
          content: n + '. **' + what + '**　<font color=\'grey\'>🟡 正在跑这一轮，跑完再切</font>'
            + (sub ? '\n' + sub : ''),
        })
        return
      }
      elements.push({
        tag: 'button',
        type: row.current ? 'default' : 'primary',
        width: 'fill',
        text: { tag: 'plain_text', content: (row.current ? '▶ ' : '') + n + '. ' + what },
        behaviors: [{
          type: 'callback',
          value: { fs_switch: ws.token, fs_level: 'sess', fs_i: ws.index, fs_j: j, fs_mode: 'takeover' },
        }],
      })
      if (sub) elements.push({ tag: 'markdown', content: sub })
    })
    elements.push({ tag: 'hr' })
    // 翻页（有第二页才出现）：一排两个等分；只有一侧可点时用 stretch 单个铺满
    if (info.pages > 1) {
      const pageBtns = []
      if (info.page > 0) {
        pageBtns.push({ label: '上页', type: 'default', value: { fs_switch: ws.token, fs_level: 'page', fs_i: ws.index, fs_page: info.page - 1 } })
      }
      if (info.page < info.pages - 1) {
        pageBtns.push({ label: '下页', type: 'default', value: { fs_switch: ws.token, fs_level: 'page', fs_i: ws.index, fs_page: info.page + 1 } })
      }
      elements.push(switchButtonsRow(pageBtns, pageBtns.length === 2 ? 'bisect' : 'stretch'))
    }
    // 底部整卡动作：**只留 返回 / 取消**（维护者：「下面新建不要、只留返回、取消」）
    elements.push(switchButtonsRow([
      { label: '返回', type: 'default', value: { fs_switch: ws.token, fs_level: 'ws-back', fs_i: ws.index } },
      { label: '取消', type: 'default', value: { fs_switch: ws.token, fs_level: 'cancel', fs_i: ws.index } },
    ], 'bisect'))
    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true },
      header: { title: { tag: 'plain_text', content: '💬 ' + ws.title + ' 的会话' }, template: 'turquoise' },
      body: { elements },
    }
  }

  // 渲染二级卡片的**某一页**（翻页/首次进入都走这里；翻页＝PATCH 同一张卡）
  async function showSessionPage(bot, chatId, ws, record, all, page) {
    const total = (all || []).length
    const pages = Math.max(1, Math.ceil(total / SWITCH_SESS_PAGE))
    const p = Math.min(Math.max(0, Number(page) || 0), pages - 1)
    const rows = (all || []).slice(p * SWITCH_SESS_PAGE, p * SWITCH_SESS_PAGE + SWITCH_SESS_PAGE)
    const wsRef = { ...ws, token: record.token, index: Number.isInteger(ws.index) ? ws.index : 0 }
    record.sessAll = all || []
    record.page = p
    record.sessRows = rows
    const hadCard = Boolean(record.cardId)
    const cardId = await pushSwitchCard(bot, chatId, record, buildSessionCard(wsRef, rows, {
      page: p,
      pages,
      total,
      // candidateCount 挂在数组上（buildSessionRows 写入）：真实候选总数，用于卡面如实标注被截断。
      candidateCount: Number((all && all.candidateCount) || 0) || total,
    }))
    console.log('[fs] /switch session card ' + (hadCard ? 'updated' : 'sent') + ': ws=' + wsRef.path
      + ' page=' + (p + 1) + '/' + pages + ' total=' + total
      + ' candidates=' + (Number((all && all.candidateCount) || 0) || total)
      + ' card=' + String(cardId || ''))
    return cardId
  }

  function registerPendingSwitchCard(record) {
    if (typeof record.cardId !== 'string') record.cardId = ''
    record.timer = setTimeout(() => pendingSwitchCards.delete(record.token), SWITCH_CARD_TTL_MS)
    pendingSwitchCards.set(record.token, record)
    return record
  }

  // ---- 卡片**原地更新**（2026-10-02 实测：「这卡片就不能更新吗？我点了一下，它会弹一张新卡片出来。
  // 我切换个会话，就可能弹三四个卡片，然后按返回还继续弹新的卡片」）--------------------------
  // 卡片当然能更新 —— 本插件早就在这么干（提问卡、流式卡都是 PATCH 同一条消息）。
  // 原来我把"进入工作区 / 返回 / 结果提示"全写成"发一张新卡" ⇒ 切一次会话能弹三四张。
  // ⇒ 现在整条链路**只用一张卡**：进入 / 返回 / 结果都 PATCH 同一条消息（message_id 记在 pending 记录里）。
  // 兜底：消息太老或被删（PATCH 失败）时退回"发一张新的"，绝不让用户点了没反应。
  async function pushSwitchCard(bot, chatId, record, payload) {
    if (record && record.cardId) {
      try {
        await updateInteractive(bot, record.cardId, payload)
        return record.cardId
      } catch (error) {
        console.log('[fs] /switch card patch failed, falling back to a new card: '
          + String(error && error.message || error))
        record.cardId = ''
      }
    }
    const cardId = await sendInteractive(bot, chatId, payload)
    if (record) record.cardId = cardId
    return cardId
  }

  // 操作结果也**写回同一张卡**（不再另发一条纯文本）。
  // 🔴 2026-10-02：「切换完了之后，你画蛇添足搞一个返回按钮干什么？切换了，你就直接的卡，
  //    那个卡片就是已切换就行了，就不要有一个返回按钮啊。他再切换的时候就再输入命令了」
  //    ⇒ 结果卡＝**终态卡：不带任何按钮**；要再切换就重新发 `/switch`。
  //    （旧写法是"结果卡上保留『← 回到工作区列表』"，已被上面这句话推翻 ⇒ 直接删，不留旧锚。）
  function buildSwitchResultCard(kind, message) {
    const ok = kind === 'ok'
    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        title: { tag: 'plain_text', content: ok ? '✅ 已切换' : '⚠️ 没能切换' },
        template: ok ? 'green' : 'orange',
      },
      body: {
        elements: [
          { tag: 'markdown', content: message },
        ],
      },
    }
  }

  // current 由调用方传入（调用方手上已经有 cands）——**别在这里重算一遍候选**：
  // 那等于每次 /switch、每次"返回"都要把 sp.list() + 逐会话 statSync 再干一遍。
  async function sendWorkspaceCard(bot, chatId, rows, existing, current) {
    const record = existing || { token: randomUUID(), bot, chatId, timer: undefined, cardId: '' }
    if (!existing) registerPendingSwitchCard(record)
    for (const row of rows) row.token = record.token
    record.wsRows = rows
    record.sessRows = []
    const cardId = await pushSwitchCard(bot, chatId, record, buildWorkspaceCard(rows, current || {}))
    console.log('[fs] /switch workspace card ' + (existing ? 'updated' : 'sent')
      + ': workspaces=' + rows.length + ' card=' + String(cardId || ''))
    return cardId
  }

  function switchRowByIndex(rows, index) {
    const n = Number(index)
    if (!Number.isInteger(n) || n < 0 || n >= rows.length) return undefined
    return rows[n]
  }

  // 「取消」＝撤销整张卡（2026-10-02 要求）。优先**删消息**；删不掉就 PATCH 成一张"已取消"小卡，
  // 至少不会留一张还能点的旧卡在那儿。
  async function cancelSwitchCard(bot, chatId, record) {
    const gone = (record && record.cardId) ? await deleteMessage(bot, record.cardId) : false
    if (record) pendingSwitchCards.delete(record.token)
    if (gone) {
      console.log('[fs] /switch card cancelled (message deleted)')
      return
    }
    try {
      if (record && record.cardId) {
        await updateInteractive(bot, record.cardId, buildSwitchResultCard('warn', '已取消。要再切就发 `/switch`。'))
        console.log('[fs] /switch card cancelled (patched to cancelled state)')
        return
      }
    } catch (error) {
      console.log('[fs] /switch cancel patch failed: ' + String(error && error.message || error))
    }
    await sendPlainText(bot, chatId, '已取消。要再切就发 `/switch`。')
  }

  // 把会话挂进 DSH 的工作区注册表（best-effort）——**"与 GUI 同源"的关键一步**：
  // 不挂的话，会话在 GUI 侧边栏落「未分组」（2026-11-07 实测：GUI 按 workspace.json 注册表
  // 的挂载关系分组，不挂载的会话显示为 Ungrouped；旧版 GUI 不显示未挂载会话，「看不到」与
  // 「未分组」是同一缺挂载的两个时代表现）。内部记录 起 createDedicated/resumeDedicated 出生腿
  // 统一调本函数；/switch 两处调用保留（attachSession 幂等，已在列表即跳过，重复无害）。
  // 任何失败都不影响聊天主流程（注册表不在、路径不是目录、会话 header 还没 cwd 都会抛）。
  // ⚠️ cwd 全等校验：会话 header.cwd realpath 后必须与工作区 path 全等 → 挂载目标的
  // workspace 路径必须与会话出生 cwd 同源（内部记录 的 create 腿用同一变量 cwd 传给两处）。
  async function attachSessionToWorkspace(row, sessionId) {
    try {
      // 门槛第二轮 审查项：**服务名要与 registryEntities() 用同一套**（宿主侧 workspaceRegistry、
      // 客户端侧 workspaces），否则在只暴露后者的环境里，工作区行读得到、会话却一个都挂不上，
      // 「与 GUI 同源」静默降级成空操作。另外原来用 `reg.get` 一刀切，缺 `get` 的实现连
      // resolveByPath/create 兜底链都用不上 ⇒ 改成逐个方法判可用。
      const reg = ctx.get('workspaceRegistry') || ctx.get('workspaces')
      if (!reg) return false
      const path = String((row && (row.path || row.workspace)) || '')
      let entity = (row && row.workspaceId && typeof reg.get === 'function') ? reg.get(row.workspaceId) : undefined
      if (!entity && typeof reg.resolveByPath === 'function' && path) entity = await reg.resolveByPath(path)
      // 门槛第二轮 审查项：会话行的 title 是**某个会话**的标题，拿它去 create 工作区会把工作区
      // 命名成那个会话的名字。工作区名一律取路径末段（与 DSH 的 defaultWorkspaceTitle 同口径）。
      if (!entity && typeof reg.create === 'function' && path) entity = await reg.create(path, workspaceLeaf(path))
      if (!entity || typeof entity.attachSession !== 'function') return false
      await entity.attachSession(String(sessionId))
      console.log('[fs] workspace registry: attached session ' + sessionId + ' to '
        + String((row && (row.workspace || row.path)) || '?'))
      return true
    } catch (error) {
      console.log('[fs] workspace registry attach skipped: ' + String(error && error.message || error))
      return false
    }
  }

  // feedback(text, kind)：点卡片进来时为"把结果写回那张卡"，发文字命令时为 undefined（走纯文本回复）。
  async function applySwitch(bot, chat, chatId, row, mode, feedback) {
    const cwd = String((row && (row.workspace || row.path)) || '').trim() || ((bot.cfg && bot.cfg.workspace) || '')
    const say = async (text, kind) => {
      if (typeof feedback === 'function') { await feedback(text, kind || 'ok'); return }
      await sendPlainText(bot, chatId, text)
    }
    // 内部记录（2026-10-11 飞书）：切换终态卡上要**直接看到**「这个会话在哪个工作区、
    // 下一条消息用什么模型」——不能只藏在句子里，且必须写具体模型名（禁止只写「默认」）。
    // 拼进 say 的文本 ⇒ 点卡路径（buildSwitchResultCard 的 markdown）与文字命令路径
    // （sendPlainText）拿到的是同一份内容，不会各改各的。取数沿用 :1619 既有纪律：
    // 读不到的行整行不出现，且取数失败绝不影响切换本身（try 包住）。
    // 模型取 currentModelOf ⇒ pending→lastUsed→全局默认，正是「下一条消息实际会用的那个」。
    // 🔴 卡面格式 2026-10-12 定稿（三行，覆盖 0.8.9 初版的长句+来源小字写法）：
    //   **新建会话并切换成功**
    //   🗂 工作区：**supervisor**（路径:agents/supervisor）
    //   🤖 模型：zai-coding-cn/**glm-5.3-flash**
    // 具体模型名（provider/model）照旧必写（内部记录 口径不变）；来源小字按 维护者 定稿从卡面移除
    //（展开面板 detail 里的来源行保留，内部记录 探针口径不丢）。
    const switchBody = (title, sessionName) => {
      const lines = ['**' + title + '**']; const name = String(sessionName || '').trim(); if (name) lines.push('💬 会话：**' + name.slice(0, 60) + '**')
      if (cwd) lines.push('🗂 工作区：**' + workspaceLeaf(cwd) + '**（路径:' + shortWorkspacePath(cwd) + '）')
      let m = null
      try { m = currentModelOf(liveAgentForChat(chat)) } catch { }
      if (m && m.provider && m.model) {
        lines.push('🤖 模型：' + m.provider + '/**' + m.model + '**')
      }
      return lines.join('\n')
    }
    if (mode === 'new') {
      const sessionId = 'fs-main-' + Date.now().toString(36)
      // 内部记录 fail-loud 回执：创建失败（如默认模型服务不可用）必须让点卡的人看到原因，
      // 不能静默吞掉只留日志。
      let handle
      try {
        handle = await createDedicated(bot, sessionId, cwd)
      } catch (error) {
        console.log('[fs] /switch new create failed: ' + String(error && error.message || error))
        await say('❌ 新会话创建失败：' + String(error && error.message || error), 'warn')
        return
      }
      chat.sessions.push({
        id: sessionId,
        label: workspaceLeaf(cwd) + '（新建）',
        type: 'dedicated',
        gen: SESSION_GEN,
        handle,
        cwd: effectiveSessionCwd(bot, cwd),
      })
      chat.activeIndex = chat.sessions.length - 1
      persistChats(bot, bot.chats)
      await attachSessionToWorkspace(row, sessionId)
      console.log('[fs] /switch new session ' + sessionId + ' cwd=' + cwd)
      await say(switchBody('新建会话并切换成功',
        (chat.sessions[chat.activeIndex] || {}).label))
      return
    }
    const idx = chat.sessions.findIndex((s) => String(s.id) === String(row && row.sessionId))
    if (idx >= 0) {
      chat.activeIndex = idx
      persistChats(bot, bot.chats)
      await say(switchBody('已切换会话',
        chat.sessions[idx].title || chat.sessions[idx].label || row.title || shortSessionId(row.sessionId)))
      return
    }
    if (row.running) {
      await say('🟡 这个会话**正在跑这一轮**，不能同时接管（会把同一份历史写坏）。'
        + '等它这一轮结束再来；或者重新发 `/switch`，在该工作区用「新建」开一个新会话。', 'warn')
      return
    }
    // 2026-11-16 实测：点一个"空闲"会话报
    // `session "…" is already owned by an active write handle`。
    // 原因：那个会话在本进程里**已经有活的写句柄**（GUI 打开过／开机恢复过），宿主拒绝再 resume。
    // 正确做法不是报错也不是退回"不能切换"，而是**直接接管这个活句柄**——
    // 同一进程内共享同一个 session 对象，回合由宿主串行执行，历史不会被写坏。
    const liveAgentForTakeover = liveAgentsById().get(String(row.sessionId))
    const handle = liveAgentForTakeover
      ? { agent: liveAgentForTakeover, via: 'live' }
      : await resumeDedicated(bot, row.sessionId, cwd || row.workspace || row.path)
    chat.sessions.push({
      id: String(row.sessionId),
      label: row.title || row.summary || shortSessionId(row.sessionId),
      type: 'resumed',
      gen: SESSION_GEN,
      handle,
      cwd: effectiveSessionCwd(bot, cwd),
    })
    chat.activeIndex = chat.sessions.length - 1
    persistChats(bot, bot.chats)
    await attachSessionToWorkspace(row, row.sessionId)
    console.log('[fs] /switch takeover session ' + row.sessionId
      + ' via=' + (liveAgentForTakeover ? 'live' : 'resume') + ' cwd=' + cwd)
    await say(switchBody('会话接管成功',
      row.title || row.summary || row.label || shortSessionId(row.sessionId)))
  }

  async function handleSwitchAction(bot, chatId, value) {
    // 0.7.19（审查项）：F6 的 stable 门禁原来只拦**文字命令** /switch —— 这里是切换卡的
    // **按钮回调**，同一能力的另一入口，stable 下同样拒绝（正常路径拿不到切换卡，但
    // fail-open 场景曾经放行过一次 ⇒ 按钮路径必须自己也有一道门，不能依赖上游没漏）。
    if (resolveCardMode(bot, chatId) === 'stable') {
      console.log('[fs] switch card action refused: stable mode chat=' + chatId)
      return
    }
    const record = pendingSwitchCards.get(String(value.fs_switch || ''))
    if (!record) {
      // 记录已过期（>15 分钟）：没有 message_id 可改，只能发一条提示（这是唯一会"另起一条"的情况）。
      await sendPlainText(bot, chatId, '这张切换卡片已过期（超过 ' + Math.round(SWITCH_CARD_TTL_MS / 60000) + ' 分钟）。'
        + '重新发一个 /switch 即可。')
      return
    }
    const chat = bot.chats.get(chatId) || { sessions: [], activeIndex: 0 }
    bot.chats.set(chatId, chat)
    const level = String(value.fs_level || '')
    const i = Number(value.fs_i)
    if (level === 'cancel') {
      await cancelSwitchCard(bot, chatId, record)
      return
    }
    // 反馈一律**写回这张卡**（不再另发消息）——见 pushSwitchCard 上方说明。
    const feedback = (text, kind) => pushSwitchCard(bot, chatId, record,
      buildSwitchResultCard(kind || 'ok', text))
    const wsRows = record.wsRows || []
    if (level === 'ws-back') {
      // 返回：重新读一次工作区（可能已有新会话/新目录），再 PATCH 回第一级
      const cands = await sessionCandidates(bot, chat)
      const fresh = await buildWorkspaceRows(bot, chat, cands)
      console.log('[fs] /switch back to workspace list (card updated in place)')
      await sendWorkspaceCard(bot, chatId, fresh, record, currentWorkspaceOf(bot, chat, cands))
      return
    }
    const ws = switchRowByIndex(wsRows, i)
    if (!ws) {
      await feedback('这张卡片里的序号已经对不上了，重新发 `/switch` 再选一次。', 'warn')
      return
    }
    ws.index = i
    if (level === 'ws') {
      const cands = await sessionCandidates(bot, chat)
      const sessRows = await buildSessionRows(bot, chat, ws, cands)
      console.log('[fs] /switch open workspace: ' + ws.path + ' sessions=' + sessRows.length
        + ' (card updated in place)')
      await showSessionPage(bot, chatId, ws, record, sessRows, 0)
      return
    }
    if (level === 'page') {
      // 翻页：同一张卡 PATCH 成下一页（维护者：「每一页显示 5 个，做一个翻页」）
      console.log('[fs] /switch page: ws=' + ws.path + ' -> page ' + (Number(value.fs_page) + 1))
      await showSessionPage(bot, chatId, ws, record, record.sessAll || [], Number(value.fs_page))
      return
    }
    if (level === 'ws-new') {
      console.log('[fs] /switch click: ws=' + ws.path + ' mode=new')
      await applySwitch(bot, chat, chatId, ws, 'new', feedback)
      return
    }
    if (level === 'sess') {
      const row = switchRowByIndex(record.sessRows || [], Number(value.fs_j))
      if (!row) {
        await feedback('这张卡片里的会话序号已经对不上了，重新发 `/switch` 再选一次。', 'warn')
        return
      }
      const mode = value.fs_mode === 'new' ? 'new' : 'takeover'
      console.log('[fs] /switch click: ws=' + ws.path + ' session=' + row.sessionId + ' mode=' + mode)
      await applySwitch(bot, chat, chatId, row, mode, feedback)
      return
    }
    await feedback('这张卡片已过期，重新发 `/switch` 再选一次。', 'warn')
  }
""
  // ---- /model：飞书侧切换模型（2026-10-02）---------------------------------
  // 飞书原本切不了模型（只有 GUI 有那个面板）。语义与 GUI **同源**，不自己发明。
  // 🔴 2026-10-05 把这段口径按**宿主源码 + 本机运行日志**重写（原来写的两条都不成立，
  //   属于 A24「无出处的断言」：把内部类的方法当成了服务方法，于是代码恒走兜底、恒报成功）：
  //   · 列可选：`ctx.llm.listProviders()` → `listModels(provider.id)`（与 GUI 的
  //     `buildModelCatalog` 同源：`dsh-api-session-controller/lib/types/catalog.js`）；
  //     但要去掉本机 profile 插件 dsh-vision-router 挂的 `<provider>-vision` 影子路由
  //     （见 isVisionShadowRoute 的取证）。
  //   · 取当前：`ctx.sessionProjections.stateOf(agent.session, 'modelSelection')`
  //     → `pending ?? lastUsed`（宿主 `selectionFor().current` 的同源口径），退回 `agentDefaultModel`。
  //   · 切换　：`await sessionController.selectModel({ sessionId, provider, model })`
  //     —— 宿主 GUI 走的就是它：内部 `llm.resolveCallConfig` 归一化+校验 → `agents.selectForNextRequest`
  //     改到**活 agent** 上 → 顺带存默认；不行就抛 `session/model-unavailable`。
  //     ⚠️ `selectForNextRequest` / `selectionFor` 都在**内部类** `ApiSessionAgentController`
  //     （服务的 `this.agents`）上，`ctx.get('sessionController')` 那个服务对象**没有**这两个方法。
  // 全部 try 包住：服务不在就明说"拿不到清单"，绝不炸掉整条命令通道。
  function liveAgentForChat(chat) {
    const active = chat && chat.sessions && chat.sessions[chat.activeIndex]
    if (!active) return null
    try {
      const agents = ctx.get('agents')
      const list = agents && typeof agents.list === 'function' ? agents.list() : []
      const hit = list.find((a) => a && a.id === active.id)
      if (hit) return hit
    } catch { }
    return active.handle ? active.handle.agent : null
  }

  // 「当前模型」读**会话投影**，不读全局默认。
  // 🔴 2026-10-05 取证（output/dsh-install/web.log）：点了三次卡片，卡上的
  //   `current=` 三次都是 `{"provider":"zai","model":"GLM-4.5-Air"}` —— 正是 profile 里
  //   `agent-default-model` 配的全局默认值。原来这里先试 `sessionController.selectionFor(agent)`，
  //   而 `selectionFor` 长在**内部** `ApiSessionAgentController`（`this.agents`）上，
  //   `ctx.get('sessionController')` 那个服务对象只有 create/selectModel/modelCatalog 等
  //   远程方法（typert: service='sessionController'）⇒ 那一支**永远走不到**，静默退回全局默认，
  //   于是卡面永远显示默认模型、看不出切换有没有生效。
  //   改读宿主的 `modelSelection` 投影（`dsh-api-session-controller/lib/types/
  //   model-selection-projection.js`）：`pending`＝已选但还没用上的，`lastUsed`＝上一次请求真用的
  //   ⇒ 与宿主 `selectionFor().current` 同源口径（picked ?? 请求头 ?? 默认）。
  const VISION_SHADOW_SUFFIX = '-vision'
  const VISION_SHADOW_MARK = '自动识图'
  function isVisionShadowRoute(providerId, providerName) {
    return String(providerId || '').endsWith(VISION_SHADOW_SUFFIX)
      || String(providerName || '').indexOf(VISION_SHADOW_MARK) >= 0
  }

  async function listModelChoices() {
    const out = []
    try {
      const llm = ctx.get('llm')
      if (!llm || typeof llm.listProviders !== 'function') return out
      const providers = llm.listProviders() || []
      for (const p of providers) {
        const pid = p && (p.id || p.name)
        if (!pid) continue
        if (isVisionShadowRoute(pid, p && p.name)) {
          // 🔴 第十四轮门槛 LOW（判据是「命名巧合」，真路由命中同样形状会被无声摘掉）：
          //   留痕必须**带得上命中的是哪一条**，否则用户侧只看到「模型凭空消失」而日志查不出所以然。
          console.log('[fs] /model: 跳过视觉影子路由 id=' + String(pid)
            + ' name=' + String(p && p.name || '')
            + ' 判据=' + (String(pid).endsWith(VISION_SHADOW_SUFFIX) ? 'id 后缀 ' + VISION_SHADOW_SUFFIX
              : '显示名含「' + VISION_SHADOW_MARK + '」') + '（源自 dsh-vision-router 的 <provider>-vision 影子路由）')
          continue
        }
        let models = []
        try { models = (await llm.listModels(pid)) || [] } catch { models = [] }
        for (const m of models) {
          const mid = m && (m.id || m.name)
          // providerName：宿主 provider 路由的显示名（GUI 分组标题用的就是它，见下方 modelCardPayload）。
          if (mid) out.push({ provider: pid, providerName: (p && p.name) || pid, model: mid, label: (m && m.name) || mid })
        }
      }
    } catch (error) {
      console.log('[fs] /model 列表失败: ' + String(error && error.message || error))
    }
    return out
  }

  // 🔒 C6 配置校验（0.8.4；CHANGELOG 0.8.3「未修的部分」那条转正）：
  //   配置/默认值指向**宿主清单里根本没有的模型** ⇒ 任何切换都会被宿主拒。此前只保证
  //   "拒得清楚"，不在启动时报告"切不过去"。现在每代启动后**首次**拿到清单时校验一次：
  //   默认选择不在清单 ⇒ 显眼日志（不改行为、不拦启动——清单可能暂时拉不到，拉不到就下一拍再试）。
  let defaultModelChecked = false
  let defaultModelNoCurLogged = false
  let defaultModelEmptyTries = 0
  // 空清单重试封顶：按 DRAIN_INTERVAL(500ms) 一拍 ≈ 30 秒；到点落旗不再 hammer 宿主。
  const C6_EMPTY_CATALOG_MAX_TRIES = 60
  // 🔴 第三十轮门槛 审查项（核对为真）：本函数挂在 DRAIN_INTERVAL(500ms) 每拍上，而
  //   `defaultModelChecked` 要等 `listModelChoices()`（网络）**之后**才落旗——宿主一慢，
  //   多个调用就会重叠、并发打 listModelChoices。加 in-flight 闸：上一拍没回来就跳过。
  //   （`!cur` 分支维持不封顶＝第二十七轮 审查项 裁决：它只读本地状态、不发网络请求，
  //   每拍 O(1)；加上面的闸后重叠请求也不可能发生，无需再为它设 latch——latch 反而
  //   会重新引入第二十二轮 MEDIUM#7 的"服务晚就绪⇒校验永久关闭"问题。）
  let defaultModelInFlight = false
  async function checkDefaultModelAgainstCatalog() {
    if (defaultModelChecked || defaultModelInFlight) return
    defaultModelInFlight = true
    try {
      const cur = currentModelOf(null)
      // 🔴 第二十二轮门槛 MEDIUM#7（核对为真）：`!cur` 不能当"确实没有默认选择"直接锁死——
      //   agentDefaultModel 服务在头几拍可能还没就绪，那时 latching 会把 C6 校验**永久静默关闭**。
      //   与下面 `!choices.length` 分支同口径：留着下一拍，只首拍留痕。
      if (!cur) {
        if (!defaultModelNoCurLogged) {
          defaultModelNoCurLogged = true
          console.log('[fs] C6: 本拍跳过默认模型校验（暂无可读的默认选择，服务可能未就绪 ⇒ 下一拍再试）')
        }
        return
      }
      const choices = await listModelChoices()
      if (!choices.length) {
        // 🔴 第二十四轮门槛 MEDIUM#5：清单恒空（llm 服务缺失/listModels 恒失败）时原来
        //   **每 500ms 拍**永久重试并刷失败日志 ⇒ 设尝试上限：到点落旗并留一条解释。
        defaultModelEmptyTries += 1
        if (defaultModelEmptyTries >= C6_EMPTY_CATALOG_MAX_TRIES) {
          defaultModelChecked = true
          console.log('[fs] C6: 模型清单连续 ' + defaultModelEmptyTries
            + ' 拍拿不到 ⇒ 本代放弃默认模型校验（宿主 llm 服务可能缺失，见同窗口 /model 列表失败日志）')
        }
        return
      }
      defaultModelChecked = true
      const hit = choices.some((c) => c.provider === cur.provider && c.model === cur.model)
      if (!hit) {
        console.log('[fs] ⚠️ 配置校验：默认模型 `' + cur.provider + '/' + cur.model
          + '` 不在宿主清单里 ⇒ 指向它的切换都会被宿主拒（请改宿主 agentDefaultModel 配置；'
          + '发 /model 可看可用清单）')
      } else {
        console.log('[fs] 配置校验：默认模型 `' + cur.provider + '/' + cur.model + '` 在宿主清单内 ✓')
      }
    } finally {
      defaultModelInFlight = false
    }
  }

  // 卡面/文案里给用户的「带 provider 的写法」示例（内部记录）。
  // 原来这里写的是占位符 `<provider>/<model>` —— 飞书把它当 HTML 标签**整段吞掉**，
  // 卡上渲染成「/model /」，用户看不到语法就按猜的写法发（不带 provider），
  // 正好撞进 内部记录 那条静默分支 ⇒ 表现就是「发了没反应」。改成念一条清单里真实存在的路径。
  function sampleChoicePath(choices) {
    const c = Array.isArray(choices) && choices.length ? choices[0] : null
    return c ? c.provider + '/' + c.model : 'provider/model'
  }

  // 回声消毒（第二十一轮门槛 MEDIUM#1，核对为真）：下面两个 error 文案会把**用户原样输入的串**
  // 拼进消息，而这条消息走 sendPlainText ⇒ 出站前会过 expandAtTokens（见 index.js:900）。
  //   · `@all` 的展开**不需要通讯录命中**（`expandOne` 对 `@all` 直接返回 `<at id=all>所有人</at>`）
  //     ⇒ 群里任何人发 `/model @all` 就能借桥做一次**真·@ 全体**（唤醒全群、收不回）。
  //   · 反引号同理有害：`INLINE_CODE_RE = /(`+)[^\n]*?\1/` 会把开头的反引号串回退成 1 个，
  //     用户自带一个 `` ` `` 就能让代码串提前闭合、后半段按普通 markdown 渲染。
  // 模型名里不可能出现这些字符 ⇒ 一律换成空格再折叠，并按上限截断（清单文本进卡片，不许无限长）。
  // 口径与 groupChoicesByProvider 的 label() 同源（那一处第八轮门槛 LOW 已经这么防了），
  // 差别只在**这里多剥 `@`**：段标题不会被 expandAtTokens 处理，而出站正文会。
  function echoSafe(s, max) {
    const limit = typeof max === 'number' ? max : 60
    const cleaned = String(s == null ? '' : s)
      .replace(/[*_~`<>\r\n@]/g, ' ').replace(/\s+/g, ' ').trim()
    return cleaned.length > limit ? cleaned.slice(0, limit) + '…' : cleaned
  }

  // 文字档的模型名解析（内部记录）：不带 provider 时**不许静默重发选择卡**。
  // 按宿主清单补全——唯一命中即切；多命中把候选路径念回去；零命中明说没这个名字＋给示例。
  async function resolveModelTarget(arg) {
    const direct = /^([\w.-]+)\/([\w.:-]+)$/.exec(arg)
    if (direct) return { provider: direct[1], model: direct[2] }
    if (!arg) return null
    const choices = await listModelChoices()
    const want = arg.toLowerCase()
    const hits = choices.filter((c) => String(c.model).toLowerCase() === want)
    if (hits.length === 1) return { provider: hits[0].provider, model: hits[0].model }
    if (hits.length > 1) {
      return {
        error: '「' + echoSafe(arg) + '」同时挂在多个 provider 下，请带上 provider：\n'
          + hits.slice(0, 8).map((c) => '/model ' + c.provider + '/' + c.model).join('\n'),
      }
    }
    // 🔴 零命中要再分一刀（第二十一轮门槛 审查项，核对为真）：`listModelChoices()` 把
    //   「整表失败」和「逐个 provider 失败」都吞成空数组 ⇒ 空清单时的"没找到"是**无依据的断言**
    //   （A24：我没查过清单，凭什么说清单里没有），而且 `sampleChoicePath([])` 会给出
    //   字面量 `provider/model` 当示例——那正是本批 内部记录 要消灭的占位符。
    if (choices.length === 0) {
      return {
        error: '没找到模型 `' + echoSafe(arg) + '`，而且**当前拿不到模型清单**（宿主的模型列表服务不可用），'
          + '所以我无法判断这个名字到底在不在清单里。等清单恢复可以发 `/model` 点卡上的按钮；'
          + '要直切就按 `provider/model` 两段都写全（provider 和模型名都取你实际路由里的真名字）。',
      }
    }
    return {
      error: '没找到模型 `' + echoSafe(arg) + '`（宿主可用清单里没有这个名字）。发 `/model` 点卡上的按钮，'
        + '或按带 provider 的写法直切，例如 `/model ' + sampleChoicePath(choices) + '`。',
    }
  }

  // 切换失败的中文文案（内部记录）：宿主对「不在可用清单里的模型名」一律抛英文原文
  //   （实测 `Select an available model before sending a message.`），
  // 原来直接拼进「切换失败：」转给用户 ⇒ 看不懂、也不知道下一步该做什么。
  // 只映射确知含义的那一条，其余原文照抄——不编造原因（A24）。
  function modelSwitchFailureText(error) {
    const raw = String(error && error.message || error)
    if (/available model/i.test(raw)) {
      return '这个模型名宿主不认（不在当前可用清单里）。发 `/model` 点卡上的按钮最稳，'
        + '或按带 provider 的写法直切。'
    }
    return raw
  }

  // 🔴 分组不是装饰，是**语义**：宿主允许同一条 model id 挂在多条 provider 路由上
  // （`dsh-llm` 只在**单个 provider 内**去重并抛 INVALID_CATALOG，跨 provider 不去重），
  // 宿主 GUI 因此按 provider 分组渲染（`dsh-api-session-controller/lib/types/catalog.js`
  // 的 buildModelCatalog 返回 kind='group' + group.name）。本卡早期把这些**拉平成一层按钮、
  // 标题只写 model 名** ⇒ 2026-10-05 实测「模型名称重复了两次」。改法与 GUI 同源：
  // 一个 provider 一段，段标题给 provider 显示名，按钮 value 仍是 provider|model（切换逻辑不动）。
  function groupChoicesByProvider(choices) {
    // 段标题直接进 lark_md 的 `**…**`，而 `providerName` 来自宿主 `listProviders()` 的
    // `p.name`（第八轮门槛 LOW）：不受我们控制 —— 可能是非字符串（拼进模板变
    // `[object Object]`）、可能带 `*`/`_`/换行（把标题排版顶穿）。
    // ⇒ 非字符串一律当"没有显示名"（回退 provider id，而不是拼出 `[object Object]`），
    //   字符串则剥掉 lark_md 元字符 + 折行，全空再回退 provider id。
    const label = (v) => (typeof v === 'string'
      ? v.replace(/[*_~`<>]/g, '').replace(/[\r\n]+/g, ' ').trim() : '')
    const order = []
    const byId = new Map()
    for (const c of choices) {
      let g = byId.get(c.provider)
      if (!g) {
        g = { provider: c.provider, name: label(c.providerName) || label(c.provider) || '（未命名路由）', items: [] }
        byId.set(c.provider, g)
        order.push(g)
      }
      g.items.push(c)
    }
    return order
  }

  function modelCardPayload(choices, current) {
    const cur = current ? current.provider + '/' + current.model : '未知'
    const elements = [{
      tag: 'div',
      text: { tag: 'lark_md', content: '🧠 **切换模型**（点一下即切；落地校验通过会记为默认，后续每条消息/重连都按它走）\n当前：`' + cur + '`' },
    }]
    if (choices.length === 0) {
      elements.push({ tag: 'div', text: { tag: 'lark_md', content: '拿不到模型清单（宿主没暴露 `llm` 服务）。可以直接发：`/model provider/model`' } })
      return { config: { wide_screen_mode: true, update_multi: true }, elements }
    }
    for (const g of groupChoicesByProvider(choices)) {
      elements.push({ tag: 'div', text: { tag: 'lark_md', content: '**' + g.name + '**' } })
      const actions = g.items.map((c) => {
        const isCur = current && current.provider === c.provider && current.model === c.model
        return {
          tag: 'button',
          text: { tag: 'plain_text', content: (isCur ? '▶ ' : '') + c.model },
          type: isCur ? 'primary' : 'default',
          value: { fs_model: c.provider + '|' + c.model },
        }
      })
      for (let i = 0; i < actions.length; i += 2) elements.push({ tag: 'action', actions: actions.slice(i, i + 2) })
    }
    elements.push({ tag: 'hr' })
    elements.push({ tag: 'div', text: { tag: 'lark_md', content: '点一下即切换；也可发文字：`/model provider/model`（例：`/model ' + sampleChoicePath(choices) + '`）' } })
    return { config: { wide_screen_mode: true, update_multi: true }, elements }
  }

  // 切换结果**写回同一张卡**（2026-10-05：「点击了，卡片不懂但是发一条提示，卡片应该更新成
  // 已经切换到XX模型的提示，不是另外发卡片」）—— 与 /switch 的 buildSwitchResultCard 同口径：
  // 终态卡**不带任何按钮**，要再切就重发 `/model`。
  // 形状跟着本卡走 1.0（`header` + 顶层 `elements`，与审批单卡同源、已在生产验证），
  // 不套 `buildSwitchResultCard` 的 2.0（`body.elements`）：PATCH 是整条 content 替换，
  // 拿 2.0 去盖一张 1.0 卡是没验过的形状，没必要在这里冒险。
  function modelResultCardPayload(kind, message) {
    const ok = kind === 'ok'
    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        title: { tag: 'plain_text', content: ok ? '✅ 已切换模型' : '⚠️ 没能切换模型' },
        template: ok ? 'green' : 'orange',
      },
      elements: [
        { tag: 'div', text: { tag: 'lark_md', content: message } },
      ],
    }
  }

  async function sendModelPicker(bot, chatId, agent) {
    const current = currentModelOf(agent)
    const choices = await listModelChoices()
    console.log('[fs] /model: choices=' + choices.length
      + ' providers=' + groupChoicesByProvider(choices).map((g) => g.provider + '=' + g.items.length).join(',')
      + ' current=' + JSON.stringify(current))
    await sendInteractive(bot, chatId, modelCardPayload(choices, current))
    if (choices.length === 0) {
      // 🔴 第二十一轮门槛 MEDIUM#2（核对为真）：本批修的是「尖括号被飞书当 HTML 标签吞掉」，
      //   而这一句和主卡走的是**同一个** `{'tag':'markdown'}` 载荷形态 ⇒ 原来写
      //   `/model <provider>/<model>` 的用户实得还是「/model /」——同一个判据不能只落一处。
      await sendPlainText(bot, chatId,
        '（模型清单为空 —— 见上一条卡的说明；要直切就按 `provider/model` 两段都写全，'
        + 'provider 和模型名都取你实际路由里的真名字）')
    }
    return choices
  }

  // 🔴 2026-10-05：「我在这个卡片里面去切换模型，现在切换失败的，就是没有切换成功过」。
  // 取证（本机 dsh web 日志 output/dsh-install/web.log，三次真实点击）：
  //   `[fs] /model click: zai|GLM-4.5-Air … agent=<session_id>`
  //   `[fs] /model: append(model/selection) zai/GLM-4.5-Air agent=<session_id>`
  //   —— 每一次都走 `append` 那条兜底，**一次都没走成** `selectForNextRequest`，
  //   而卡上「当前」始终是全局默认值（见 currentModelOf 的取证）。
  // 根因：`ctx.get('sessionController')` 拿到的是**远程服务对象**，它只有
  //   create / selectModel / modelCatalog / prompt … 这些方法（typert: service='sessionController'）；
  //   `selectForNextRequest` 长在**内部**的 `ApiSessionAgentController`（服务的 `this.agents`）上
  //   ⇒ `typeof sc.selectForNextRequest === 'function'` 恒为 false ⇒ 恒降级成
  //   `agent.session.append('model/selection', …)`。而 append 只写**持久事件**：
  //   活 agent 的选择状态早在建会话时就被 `installModelSelection` 装好了
  //   （`selectionFor()` 命中缓存的 `this.selections`，只有 `selectForNextRequest` 会改它的
  //   `picked`）⇒ 事件写进去了，下一次请求照用旧模型。**却回了「✅ 已切换」＝假成功**。
  // 修法：走宿主 GUI 同一条路 `sessionController.selectModel({sessionId, provider, model})`
  //   —— 它内部先 `llm.resolveCallConfig` 归一化并校验、再 `agents.selectForNextRequest(agent, …)`
  //   真正改到活 agent 上、顺带存默认；不可用时抛 `session/model-unavailable`
  //   ⇒ 成功/失败都是**宿主说了算**，本函数不再有"看起来成功了"的分支。
  //   兜底 append 直接删掉：留着它就等于留一条永远报喜不报忧的路（A25／假绿灯）。
  // 🔴 内部记录（2026-10-07 裁决：**桥必须保证切换落地持续生效，不许推给宿主线**）：
  //   宿主 selectModel 内部分两半（dsh-api-session-controller/lib/index.js:720-748）——
  //   ① selectForNextRequest（改"下一条请求"，会话级一次性）② agentDefaultModel.saveSelection
  //   （写 profile 默认值，这半才是"永久"）。本机取证：②会**静默不执行**（3 次切换 profile
  //   一次没写；dsh-agent-default-model/lib/index.js:53-66 两处 early-return 不打字）。
  //   ⇒ 光信 selectModel 的返回，就是"下一条生效、之后跳回默认"的 内部记录 现象本身。
  //   桥侧兜底闭环：selectModel 返回后**回读** `currentSelection()`（读的是配置引用，写完
  //   热更跟上才算落地）；短轮询没等到 ⇒ 桥**直存** `saveSelection`（宿主同款入口，有界 4 秒）
  //   再回读；仍未落地 ⇒ 回执**如实**「只对下一条生效、默认值未写入」＋留痕（验收标准 D），
  //   禁止回「✅ 已切换」。
  async function switchModelForAgent(agent, provider, model) {
    const sc = ctx.get('sessionController')
    if (!sc || typeof sc.selectModel !== 'function') {
      throw new Error('宿主没有暴露 sessionController.selectModel（这台 dsh 版本切不了模型）')
    }
    // agent.id 就是 sessionId（宿主 `ctx.sessions.get(agent.id) === agent.session`；
    // 本机 ~/.dsh/sessions/--P-Qoder-work--/<session_id>/ 与日志里的 agent=<session_id> 同名可证）。
    // 🔴 2026-11-12（维护者 令「默认思考强度＝max」）· 切换腿同族修正：宿主 `selectModel`
    //   用请求值**整条覆盖** profile 默认（内部 `agentDefaultModel.saveSelection(selected)`，
    //   selected 就是请求里那几项）⇒ 请求不带 reasoningEffort 时，一次 `/model` 切换会把
    //   profile 里配好的 `reasoningEffort: max` **静默抹掉**（而切换还显示成功）。
    //   口径（B18 自决备案）：沿用当前默认选择里的强度，**仅当目标模型确实支持该档才带**；
    //   不支持就不带（宿主按模型默认处理）——硬塞会让整条切换被 UNSUPPORTED_REASONING_EFFORT 拒掉。
    const effort = await switchEffortFor(provider, model)
    const res = await sc.selectModel({
      sessionId: agent.id, provider, model,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    })
    // 🔴 第十四轮门槛 MEDIUM：宿主 resolve 了但**没回带 `selected`** 时，原来这里把
    //   **请求值**当成**宿主确认的结果**回显（日志打 `selectModel ok`、卡片回「✅ 已切换为 …」）
    //   —— 正是本轮要消灭的"假成功"形状；宿主若做了归一化（把请求的 model 归到别的 id），
    //   还会把一个**没生效的名字**报成已生效。⇒ 两条来源分开：有 `selected` 才算确认。
    //   不确认时**不谎报成功也不谎报失败**：如实说"宿主没回带确认"，并让用户用 `/model` 自查。
    const sel = res && res.selected
    const out = sel
      ? { provider: sel.provider, model: sel.model, confirmed: true }
      : { provider, model, confirmed: false }
    console.log('[fs] /model: selectModel ' + (out.confirmed ? 'ok' : 'ok-but-unconfirmed')
      + ' ' + String(out.provider) + '/' + String(out.model)
      + ' session=' + String(agent.id)
      + (effort === undefined ? '' : ' effort=' + String(effort))
      + (out.confirmed ? '' : '（宿主响应里没有 selected，回显的是请求值）'))
    // 内部记录 落地校验（回读→直存→再回读），结果并进返回值供两条通道回执分支使用。
    const pf = await verifyDefaultModelLanded(out.provider, out.model, effort)
    console.log('[fs] /model: 默认值落地 ' + (pf.persisted ? 'ok' : 'FAIL')
      + ' ' + String(out.provider) + '/' + String(out.model) + '：' + pf.persistDetail)
    return {
      provider: out.provider, model: out.model, effort, confirmed: out.confirmed,
      persisted: pf.persisted, persistDetail: pf.persistDetail,
    }
  }

  // 切换时该带的思考强度（见 switchModelForAgent 里的口径注释）：读当前 profile 默认选择里的
  // 强度；只有目标模型清单里确实列了这一档才返回，其余一律 undefined（不带）。
  // llm 服务缺失/查询失败 ⇒ 按不带处理（绝不因为拿不到清单就把切换整条搞失败）。
  async function switchEffortFor(provider, model) {
    let wanted
    try {
      const dm = ctx.get('agentDefaultModel')
      const cur = dm && typeof dm.currentSelection === 'function' ? dm.currentSelection() : undefined
      wanted = cur && cur.reasoningEffort
    } catch { wanted = undefined }
    if (!wanted) return undefined
    try {
      const llm = ctx.get('llm')
      const info = llm && typeof llm.resolveModelInfo === 'function'
        ? await llm.resolveModelInfo(provider, model) : undefined
      const efforts = info && info.reasoning && Array.isArray(info.reasoning.efforts)
        ? info.reasoning.efforts : []
      return efforts.some((e) => e && e.id === wanted) ? wanted : undefined
    } catch (error) {
      console.log('[fs] /model: 读目标模型思考强度失败（本切按不带处理）：'
        + String((error && error.message) || error).slice(0, 120))
      return undefined
    }
  }

  // 内部记录 落地校验的参数：宿主自己的 ② 半写完后 profile 热更要一点时间 ⇒ 先短轮询；
  //   等不到才桥直存（写同值幂等无害）；直存给 4 秒上界（保存队列疑似卡死时不无限悬回执）。
  //   最坏 ~0.6s + 4s + 1s，全部有界（A19）。
  //   内部记录 续段（2026-10-19）：直存写 profile 会触发宿主配置热更事务，撞上插件 HMR
  //   热重载事务时宿主按嵌套保护拒收（「transactions cannot be nested」）——保护是瞬时的，
  //   对这一种报错退避一次重试；别的报错照旧如实带回，不掩盖。
  const DM_LAND_POLL_TRIES = 3
  const DM_LAND_POLL_MS = 200
  const DM_LAND_RETRY_TRIES = 5
  const DM_DIRECT_SAVE_TIMEOUT_MS = 4000
  const DM_HMR_RETRY_BACKOFF_MS = 1500
  function defaultSelectionMatches(dm, provider, model, reasoningEffort) {
    try {
      const cur = dm.currentSelection()
      if (!cur || cur.provider !== provider || cur.model !== model) return false
      // 调用方显式给了强度就一并比（否则「切了强度但默认没写上」会被判成落地）；
      // 没给强度时维持原口径，只比路由。
      return reasoningEffort === undefined || cur.reasoningEffort === reasoningEffort
    } catch { return false }
  }
  async function verifyDefaultModelLanded(provider, model, reasoningEffort) {
    try {
      const dm = ctx.get('agentDefaultModel')
      if (!dm || typeof dm.currentSelection !== 'function') {
        return { persisted: false, persistDetail: '宿主没暴露 agentDefaultModel 读回口' }
      }
      for (let i = 0; ; i++) {
        if (defaultSelectionMatches(dm, provider, model, reasoningEffort)) {
          return { persisted: true, persistDetail: i === 0 ? '宿主即时落地' : '宿主半拍后落地（第 ' + i + ' 拍读到）' }
        }
        if (i >= DM_LAND_POLL_TRIES) break
        await new Promise((r) => setTimeout(r, DM_LAND_POLL_MS))
      }
      if (typeof dm.saveSelection !== 'function') {
        return { persisted: false, persistDetail: 'agentDefaultModel 没暴露 saveSelection，桥直存无门' }
      }
      // 桥直存：宿主 ② 半静默没跑 ⇒ 桥自己调同一个服务把它写上。
      const saveOnce = async () => await Promise.race([
        (async () => {
          try { await dm.saveSelection({ provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }); return 'saved' } catch (error) {
            return 'error:' + String((error && error.message) || error)
          }
        })(),
        new Promise((r) => setTimeout(() => r('timeout'), DM_DIRECT_SAVE_TIMEOUT_MS)),
      ])
      // V0.8.26（2026-10-29）：0.8.21 的「退避 1.5s 重试一次」实测不够——/model 直存两次
      // 连吃「transactions cannot be nested」（web.log 实锤）。根因补全：runExclusive 的嵌套
      // 判定走 AsyncLocalStorage，**调用方整条异步链都处在宿主 HMR 事务上下文里时，退避
      // 多久都没用**（重试仍在同一上下文里）。宿主 dsh-hmr 自己就有出口＝`executing.exit`
      // （内部 watchConfig 同款用法）：把直存挪到事务上下文之外，saveSelection 进
      // runExclusive 时 getStore() 为空 ⇒ 正常排队、不再撞嵌套。特性探测，拿不到 hmr
      // 服务就退回原路径（退避重试，见下）。
      const hmrSvc = ctx.get('hmr')
      const escapeSave = (hmrSvc && hmrSvc.executing && typeof hmrSvc.executing.exit === 'function')
        ? async () => await Promise.race([
            (async () => {
              try { await hmrSvc.executing.exit(() => dm.saveSelection({ provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) })); return 'saved' } catch (error) {
                return 'error:' + String((error && error.message) || error)
              }
            })(),
            new Promise((r) => setTimeout(() => r('timeout'), DM_DIRECT_SAVE_TIMEOUT_MS)),
          ])
        : null
      let saved = escapeSave ? await escapeSave() : await saveOnce()
      if (escapeSave && saved !== 'saved') {
        console.log('[fs] /model: 直存（HMR 上下文外）未落地（' + String(saved).slice(0, 80) + '）⇒ 退回原路径退避重试')
      }
      // HMR 嵌套撞车兜底（0.8.21 原路径，降级保留）：仅对宿主嵌套事务保护这一种报错
      // 退避重试，至多两轮（1.5s / 3s；写同值幂等无害）。
      for (const backoff of [DM_HMR_RETRY_BACKOFF_MS, 3000]) {
        if (!(typeof saved === 'string' && saved.startsWith('error:')
          && /transactions cannot be nested/i.test(saved))) break
        console.log('[fs] /model: HMR 嵌套拒收，退避 ' + backoff + 'ms 后重试直存')
        await new Promise((r) => setTimeout(r, backoff))
        saved = await saveOnce()
      }
      if (saved !== 'saved') {
        return {
          persisted: false, persistDetail: saved === 'timeout'
            ? '桥直存 ' + (DM_DIRECT_SAVE_TIMEOUT_MS / 1000) + ' 秒未返回（宿主保存队列疑似卡死）'
            : '桥直存报错：' + String(saved).slice('error:'.length)
        }
      }
      for (let i = 0; ; i++) {
        if (defaultSelectionMatches(dm, provider, model, reasoningEffort)) {
          return { persisted: true, persistDetail: '桥直存后落地' }
        }
        if (i >= DM_LAND_RETRY_TRIES) break
        await new Promise((r) => setTimeout(r, DM_LAND_POLL_MS))
      }
      return { persisted: false, persistDetail: '桥直存写完但读回仍非目标（配置热更没跟上）' }
    } catch (error) {
      return { persisted: false, persistDetail: '落地校验异常：' + String((error && error.message) || error) }
    }
  }

  // 🔴 第四十七轮 审查项（核对为真）：confirmed×persisted 四分支回执原来文字档/卡片档**各抄一份**，
  //   且尾巴已开始分叉（重试引导一句两处措辞不同）——本批反复修的"两入口口径不一致"同款。
  //   收成一个判据树：kind/text＝文字档（自含、带 ✅/⚠️ 前缀），card＝卡片档（终态卡标题已带灯，
  //   正文不带前缀）。文案逐字照搬现状，只挪位置不改字面（历史轮钉过的断言字面不动）。
  function modelSwitchReceipt(sel) {
    const route = '`' + sel.provider + '/' + sel.model + '`'
    if (sel.confirmed && sel.persisted) {
      return {
        kind: 'ok',
        text: '✅ 模型已切换为 ' + route + ' 并记为默认（后续每条消息、重连/恢复都按它走）',
        card: '已切换为 ' + route + ' 并记为默认（后续每条消息、重连/恢复都按它走）。要再切就发 `/model`。',
      }
    }
    if (sel.confirmed && !sel.persisted) {
      return {
        kind: 'warn',
        text: '⚠️ 下一条请求会用 ' + route + '，但默认值未写入（' + sel.persistDetail + '）⇒ 重连/恢复后可能跳回旧默认。'
          + '再发一次 `/model` 重试；持续如此就把 ' + sel.provider + '/' + sel.model + ' 直接改进 profile 的默认模型。',
        card: '下一条请求会用 ' + route + '，但默认值未写入（' + sel.persistDetail
          + '）⇒ 重连/恢复后可能跳回旧默认。再发 `/model` 重试，或把这条直接改进 profile 默认模型。',
      }
    }
    if (!sel.confirmed && sel.persisted) {
      return {
        kind: 'warn',
        text: '⚠️ 宿主没有回带确认（无法证明下一条就在用这条），但默认值读回已是 ' + route
          + '（落地已验证）。发 `/model` 看「当前」核对。',
        card: '宿主没有回带确认（无法证明下一条就在用这条），但默认值读回已是 ' + route
          + '（落地已验证）。发 `/model` 看「当前」核对。',
      }
    }
    // 宿主收了请求但**没回带确认**且没落地 ⇒ 不拿请求值冒充已生效（第十四轮门槛 MEDIUM）。
    return {
      kind: 'warn',
      text: '⚠️ 切换请求已发给宿主（' + route + '），但宿主没有回带确认，且默认值未写入（' + sel.persistDetail
        + '）。发 `/model` 看「当前」是不是这条。',
      card: '切换请求已发给宿主（' + route + '），但宿主没有回带确认，且默认值未写入（' + sel.persistDetail
        + '）。发 `/model` 看「当前」是不是这条。',
    }
  }

  // 命令通道取 agent（2026-10-02 维护者：「隔一段时间没说话，发 /goal /plan /model 都回我
  // 『先发一条普通消息』」）—— **根因**：命令分支原来只看 `entry.handle`（**内存里的活句柄**），
  // 空闲久了 / dsh 重启 / 插件热重载之后它就不在了；而**普通消息走的是 `resolveAgent()`**
  // （先复用活会话，否则 resume 持久化会话）⇒ 命令照走同一条路，就不会再要求"先发一条消息"。
  async function commandAgent(bot, chat) {
    const live = liveAgentForChat(chat)
    if (live) return live
    try {
      const resumed = await resolveAgent(bot, chat)
      if (resumed) {
        console.log('[fs] command channel: resumed session for command (agent=' + resumed.id + ')')
        return resumed
      }
    } catch (error) {
      console.log('[fs] command channel resume failed: ' + String(error && error.message || error))
    }
    return null
  }

  // 卡片回调的**发起会话**校验。
  // 背景（0.7.22 坑 2 的修法留下的口子）：提问卡/审批单原来按 `chatId` 单键查找，
  // 同群两个 bot 时会互相抢答案 ⇒ 改成按卡里的 `token`（randomUUID）查。
  // 但 token 只回答“这是哪一张卡”，不回答“点的人该不该算”：卡被**转发**到别的会话后，
  // 那条新消息带着同一个 `value`，在那边点一下照样能答掉原会话这张单。
  // ⇒ 两个判据都要：token 认卡，`record.chatId` 认会话。命中不一致时**可见地**拒绝
  //   （不许静默吞点击，与 stale 卡那条同口径）。
  // 🔴 第十一轮 审查项：`bot` 由调用方传**连接自带的 `evtBot`**。原来这里用
  //   `findBotForChat(chatId)` 猜"哪个 bot 来说这句拒绝" —— 正是本次改动在点击者取数
  //   上刚否掉的同源形状（单实例多 bot 同群 ⇒ 返回该群配置里的第一个 bot），
""
  function cardClickOutsideOriginChat(record, chatId, bot) {
    if (!record || !record.chatId || !chatId || record.chatId === chatId) return false
    console.log('[fs] card click ignored (not the originating chat): card='
      + record.chatId + ' click=' + chatId)
    const ownerBot = bot || findBotForChat(chatId)
    if (ownerBot) {
      sendPlainText(ownerBot, chatId, '⚠️ 这张卡不是在**本会话**发起的（转发过来的卡在这里点不动）。'
        + '请回到原来的会话点，或让 AI 在这个会话重新发一张。').catch(() => {})
    }
    return true
  }

  function handleCardAction(data, evtBotFromConn) {
    console.log('[fs] card action event received: tag=' + (data && data.action && data.action.tag || '?'))
    const action = data && data.action ? data.action : {}
    const value = action.value || {}
    // P2（0.8.0 互认）：先把**点击者**取出来并留痕 —— 下面每条把选择写回会话的落点
    // 都带上这个标注（认不出名字也要带 id，绝不静默丢点击者身份）。
    const evtChatId = data && data.context ? String(data.context.open_chat_id || '') : ''
    // 点击者名字要用**收到这条事件的那个 bot** 的视角去查目录（open_id 是应用视角值）。
    // 单实例多 bot 同群时 `findBotForChat(chatId)` 只会返回该群配置里的**第一个** bot
    // （第六轮门槛 LOW：按会话猜身份 = 0.7.22 坑 2 的同源形状）⇒ 优先用连接自带的 bot。
    const evtBot = evtBotFromConn || (evtChatId ? findBotForChat(evtChatId) : undefined)
    const clickerTag = clickerTagFor(evtBot, data)
    // `clickerRef` = 只给 **agent**（工具结果/答案对象）的那一份，带完整 open_id；
    // `clickerTag` 会继续出现在卡片追加文本和日志上，那份保持截断。
    const clickerRef = clickerTagFor(evtBot, data, true)
    {
      const op = data && data.operator ? data.operator : {}
      console.log('[fs] card action operator: ou=' + String(op.open_id || '').slice(0, 12)
        + ' union=' + String(op.union_id || '').slice(0, 10)
        + ' who=' + (clickerTag || '（事件里没有 operator）'))
    }
    // 演示/候选卡片的「✕ 取消」：把**这张**消息直接删掉 —— 让 维护者 真能体验"一按取消就撤销"
    // （正式卡片的取消走 fs_level='cancel' + pendingSwitchCards 里的 message_id）。
    if (value.fs_demo_cancel) {
      const chatId = data && data.context && data.context.open_chat_id
      const msgId = data && data.context && data.context.open_message_id
      // 🔴 同 `fs_switch` / `fs_model` 两条：要删的是**这张被点的卡**那条消息 ⇒ 必须用收到
      //   事件的连接 bot（`evtBot` 内部已带「按会话猜」的兜底），否则同实例两 bot 时恒取
      //   配置第一个 ⇒ 跨应用删别人的消息真机必被拒。
      const ownerBot = evtBot
      console.log('[fs] demo card cancel: chat=' + String(chatId || '') + ' msg=' + String(msgId || ''))
      if (ownerBot && msgId) {
        void deleteMessage(ownerBot, msgId).then((okDel) => {
          if (!okDel) console.log('[fs] demo card cancel failed (delete rejected)')
        })
      }
      return
    }
    // Model-switch buttons (the /model card) — 2026-10-02；2026-10-05 改成原地更新同一张卡。
    if (value.fs_model !== undefined) {
      const chatId = data && data.context && data.context.open_chat_id
      // 🔴 用**收到这条事件的那个 bot**（连接自带），不按会话猜：单实例多 bot 同群时
      //   `findBotForChat(chatId)` 只返回该群配置里的第一个 bot（第六轮 LOW／第十一轮 审查项 同源形状）。
      //   这次尤其要命 —— 下面要 PATCH 的正是**这个 bot 自己发出去的那条卡片消息**，
      //   拿别的应用身份去 PATCH 必被拒（消息不属于它），表现就是"点了卡片不动"。
      // 🔴 第二十轮门槛 LOW（核对为真）：原来这里还挂着 `|| (chatId ? findBotForChat(chatId) : undefined)`，
      //   与同文件 `fs_switch` 支（第十九轮删掉兜底的那处）是**同一个形状**。它惰性可证：
      //   本分支的 `chatId` 与上面 `evtChatId` 读的是同一个 `data.context.open_chat_id`，
      //   而 `evtBot` 内部已经用同一个 id 调过 `findBotForChat` ⇒ `evtBot` 为空时那截兜底必然也为空。
      //   第十九轮删掉 `fs_switch` 那处时的判据（「按会话猜 ⇒ 恒取第一个 bot，留着更坏」）在这里同样成立，
      //   ⇒ 同判据不能只落一处，一并删净。
      const ownerBot = evtBot
      // 被点的这张卡的 message_id：结果直接写回它（与「✕ 取消」删卡用的是同一个字段）。
      const clickedCardId = data && data.context ? String(data.context.open_message_id || '') : ''
      const chat = ownerBot && chatId ? ownerBot.chats.get(chatId) : undefined
      const parts = String(value.fs_model).split('|')
      const provider = parts[0]
      const model = parts[1]
      if (!chatId || !ownerBot) return
      // 🔒 第二十八轮门槛 MEDIUM#1（核对为真）：fs_model 是**唯一没做来源守卫**的点击口——
      //   兄弟口全查（fs_question/fs_plan_goal/fs_approval 走 cardClickOutsideOriginChat，
      //   审批发卡/approverChatFor/exit_plan_mode/命令边界走 isP2pChat），而卡被人转发进群后
      //   群里任何成员点一下就把这个会话的模型切了（capabilityGuard 默认关＝此路无闸）。
      //   与 /model **文字命令**同一判据收口：只认已确认 p2p 的会话（fail-closed）。
      if (!isP2pChat(ownerBot, chatId)) {
        console.log('[fs] /model 点击不作答：非确认私聊（转发的卡不作答） chat=' + String(chatId))
        // 本分支外层是**同步**监听器（真正的 await 序列都排在下面的 async IIFE 里）⇒ 回执走 fire-and-forget。
        void sendPlainText(ownerBot, chatId,
          '⚠️ 切换模型只应答**私聊**里这张卡的点击（群里/类型没确认过的会话不作答）。卡若被转发过，请回原私聊操作。').catch(() => {})
        return
      }
      // 2026-10-05：「卡片应该更新成已经切换到XX模型的提示，不是另外发卡片」
      //   ⇒ 成功/失败都 PATCH 这一张；只有拿不到 message_id 或 PATCH 被拒时才退回发文本
      //   （绝不允许"点了没反应"）。
      const replyInCard = async (kind, message) => {
        if (clickedCardId) {
          try {
            await updateInteractive(ownerBot, clickedCardId, modelResultCardPayload(kind, message))
            // 0.8.4（维护者 报"点完过一会儿卡面回退"）：改卡**成功**也要留痕 —— 旧实现只在失败时打日志，
            //   于是"到底有没有改成、后来是谁又写回去的"只能靠反证 + 去调飞书 GET 接口才钉得死。
            console.log('[fs] /model card patched in place: card=' + clickedCardId.slice(-8)
              + ' kind=' + kind + ' 有按钮=否')
            return
          } catch (error) {
            console.log('[fs] /model card patch failed, falling back to a text reply: '
              + String(error && error.message || error))
          }
        }
        await sendPlainText(ownerBot, chatId, (kind === 'ok' ? '✅ ' : '⚠️ ') + message)
      }
      // 2026-10-02：卡片点击也走 commandAgent（活会话 → resume），空闲久了点击同样生效。
      void (async () => {
        // 🔒 能力闸：点卡切模型与发 `/model` 是**同一件事**，不能因为走了回调通道就绕开闸
        //   （内部记录 的原始症状就是"卡上谁点都算数"）。
        if (requireCapability(ownerBot, chatId, () => personFromOperator(ownerBot, data),
          'model', 'card:fs_model')) {
          // 🔴 第三十七轮门槛 审查项（核对为真）：requireCapability 的 deny() 内部已给本会话
          //   发**同义文字回执**，这里再补一张 warn 卡＝一次点击两条可见消息，且四条兄弟
          //   卡片通道（fs_form/fs_plan_goal/fs_approval）都只 return——口径独此一处歪。
          //   对齐兄弟：拦下＝不作答，理由以文字回执为准（回执文案里本来就写了原因）。
          return
        }
        const agent = await commandAgent(ownerBot, chat)
        console.log('[fs] /model click: ' + String(value.fs_model) + ' chat=' + String(chatId)
          + ' agent=' + String(agent && agent.id || 'none') + ' card=' + (clickedCardId || '（事件没给 message_id）'))
        if (!agent || !provider || !model) {
          await replyInCard('warn', '当前没有可用会话（先发一条普通消息建立会话，再 /model）。')
          return
        }
        try {
          const sel = await switchModelForAgent(agent, provider, model)
          // 🔴 内部记录：卡片通道与文字通道**同一套四分支口径**——终态卡标题的 ✅
          //   （replyInCard 'ok'）只允许出现在"默认值落地已验证"的场合。
          //   🔴 第四十七轮 审查项：判据树与文字档共用 modelSwitchReceipt，不再各抄一份。
          const rcCard = modelSwitchReceipt(sel)
          await replyInCard(rcCard.kind, rcCard.card)
        } catch (error) {
          console.log('[fs] /model 切换失败: ' + String(error && error.stack || error))
          await replyInCard('warn', modelSwitchFailureText(error) + '\n要重试就发 `/model`。')
        }
      })().catch((error) => {
        console.log('[fs] /model 点击处理异常: ' + String(error && error.message || error))
      })
      return
    }
    // Session/workspace switch buttons (the /switch picker card).
    if (value.fs_switch !== undefined) {
      const chatId = data && data.context && data.context.open_chat_id
      // 🔴 与上面 `fs_model` 那条**同一条判据**：用收到这条事件的连接自带 bot，不按会话猜。
      //   原来无条件 `findBotForChat(chatId)` ⇒ 同实例配两个 bot 时恒取配置里第一个，
      //   而下面 DELETE/PATCH 的都是**这张卡自己**那条消息 ⇒ 真机跨应用改删别人的消息必被拒，
      //   表现就是「点了「✕ 取消」卡片不动」。（闸门 V 用例 100 实测红：卡挂在第二个 bot 上、
      //   删卡身份却是 `cli_test123456`；这条判据在第十八轮之前被一处恒真断言盖住了。）
      // 第十九轮门槛 LOW（核对为真）：这里原来还挂着一截 `|| findBotForChat(chatId)` 兜底 ——
      //   `chatId` 与 `evtBot` 内部分支用的是同一个 `data.context.open_chat_id`，兜底能命中的时候
      //   `evtBot` 早已命中，命中不了的时候它自己也返回 undefined ⇒ 死代码。留着更坏：万一哪天
      //   条件变了让它真跑起来，就正好把本次要删掉的「按会话猜 ⇒ 恒取第一个 bot」放回来。
      const ownerBot = evtBot
      if (!chatId || !ownerBot) {
        console.log('[fs] /switch click without a resolvable chat/bot (chat=' + String(chatId || '') + ')')
        return
      }
      void handleSwitchAction(ownerBot, chatId, value).catch((error) => {
        console.log('[fs] /switch click failed: ' + String(error && error.message || error))
        void sendPlainText(ownerBot, chatId, '切换失败：' + String(error && error.message || error)).catch(() => {})
      })
      return
    }
    // 审批单卡的三个按钮（feishu_approval_form / 卡片适配通道）：value = { fs_form, fs_choice }
    // —— **只新增**这一条分派，既有 fs_switch / fs_question / fs_approval 一行不动。
    if (value.fs_form !== undefined && value.fs_choice !== undefined) {
      const chatId = data && data.context && data.context.open_chat_id
      const record = pendingForms.get(value.fs_form)
      if (!record) {
        // stale 点击**绝不静默**（照抄 fs_question 那条的做法）。
        console.log('[fs] form button: record not found for chat ' + chatId + ' token=' + tokenDigest(value.fs_form))
        const hint = recentForms.get(value.fs_form)
          ? '这张审批单已经处理过了（点过即生效，重复点击不会再变）。'
          : '这张审批单已过期或已作废。请看我最新一条卡片，或让 AI 重新发一张。'
        if (chatId) {
          const ownerBot = evtBot
          if (ownerBot) sendPlainText(ownerBot, chatId, '⚠️ ' + hint).catch(() => {})
        }
        return
      }
      if (cardClickOutsideOriginChat(record, chatId, evtBot)) return
      // 🔴 第三十三轮门槛 MEDIUM#3（核对为真）：`approval` 能力闸此前**只接了 fs_approval 一条口**
      //   （8695 处），兄弟通道——审批单卡（fs_form/fs_choice，代码自述「审批单卡」）——漏接：
      //   总闸开着时，点审批单＝替别人确定一次权限决定，与答复审批单是同一种权力。同口径补闸，
      //   source 用 `card:fs_form` 留痕（capabilityGuard 默认关时 requireCapability 直接放行）。
      if (requireCapability(evtBot || record.bot, chatId,
        () => personFromOperator(evtBot || record.bot, data), 'approval', 'card:fs_form')) return
      const choice = String(value.fs_choice)
      pendingForms.delete(record.token)
      if (record.timer) clearTimeout(record.timer)
      console.log('[fs] approval form decided: ' + String((record.form && record.form.title) || '')
        + ' -> ' + choice + ' chat=' + chatId)
      rememberAnsweredForm(record.token)
      // `clicker`：**新增键**，既有消费方只读 choice/timedOut/cardId ⇒ 零影响；
      // 两个把结果回给 agent 的落点（feishu_approval_form 工具 / askUserQuestion 卡片适配）都带上它。
      // 用 `clickerRef`（完整 id）而不是 `clickerTag`（截断）：这一份是**给 agent 反查用的**。
      try { record.resolve({ choice, timedOut: false, form: record.form, cardId: record.cardId, clicker: clickerRef }) } catch { }
      if (record.cardId) {
        updateInteractive(record.bot, record.cardId, formResultCardPayload(record.form, choice, undefined, record.elements))
          .catch((error) => {
            console.log('[fs] form card update failed: ' + String(error && error.message || error))
            // 兜底：卡改不动也必须有一条可见反馈，绝不让点击看起来"死了"。
            sendPlainText(record.bot, chatId, '✅ 已记录你的选择：' + choice).catch(() => {})
          })
      }
      return
    }
    // Question-option buttons (ask_user_question card).
    // ---- I（2026-10-03 维护者）：计划审批卡第二行「以目标模式跑」------------------------------
    // **只新增**这一条分派（fs_switch / fs_question / fs_approval 一行不动）。
    // 语义：① 先按「批准」回答（⇒ harness 退出计划模式）② 用**计划全文**建目标
    //       ③ 卡片就地变回执（正文保留，只换按钮区 —— 与 J 同口径）
    if (value.fs_plan_goal !== undefined) {
      const chatId = data && data.context && data.context.open_chat_id
      const record = questionByToken.get(value.fs_plan_goal)
      if (!record) {
        console.log('[fs] plan goal button: record not found for chat ' + chatId
          + ' token=' + tokenDigest(value.fs_plan_goal))
        if (chatId) {
          const ownerBot = evtBot   // 🔴 收到事件的连接 bot（同 `fs_switch` 那条判据），不按会话猜
          if (ownerBot) {
            sendPlainText(ownerBot, chatId, '⚠️ 这张计划卡已经处理过了。看我最新一条消息，或直接回我文字。')
              .catch(() => { })
          }
        }
        return
      }
      if (cardClickOutsideOriginChat(record, chatId, evtBot)) return
      // 🔴 第二十二轮门槛 MEDIUM#4（核对为真）：这张卡**不止 /plan 命令会产**（GUI 驱动的
      //   plan mode 同样出卡），点「🎯 以目标模式跑」＝进目标模式 ⇒ 必须先过 A3 的 bot 级
      //   `goalEnabled` 总闸，否则开关关着也能从卡面绕进去（capabilityGuard 默认关时下面
      //   requireCapability 是直接放行的）。
      const goalBot = evtBot || record.bot
      if (!(goalBot && goalBot.cfg && goalBot.cfg.goalEnabled === true)) {
        console.log('[fs] 开关拒绝: card:fs_plan_goal 未启用（bot=' + String(goalBot && goalBot.cfg && goalBot.cfg.name)
          + ' 需配置 goalEnabled=true）chat=' + String(chatId))
        if (goalBot) {
          sendPlainText(goalBot, chatId,
            '目标模式开关（goalEnabled）当前未启用，这张卡的「🎯 以目标模式跑」不受理。'
            + '需要启用请让管理员在飞书桥配置里打开 `goalEnabled`。').catch(() => { })
        }
        return
      }
      // 🔒 能力闸：点「批准计划」＝立刻进目标模式（连开多轮、真花钱）⇒ 与 `/goal` 同一条闸、同一个能力名。
      if (requireCapability(goalBot, chatId,
        () => personFromOperator(goalBot, data), 'goal', 'card:fs_plan_goal')) return
      const q = (record.questions && record.questions[0]) || {}
      const approve = String(planApproveLabel(q) || '')
      dropQuestion(record)
      rememberAnsweredQuestion(value.fs_plan_goal)
      console.log('[fs] plan goal: approved + starting goal mode for chat=' + chatId
        + ' planChars=' + String(q.detail || '').length)
      // ② 用计划全文建目标 + ③ 卡就地变回执（`handleCardAction` **不是 async** ⇒ 放异步 IIFE 里，
      //    先把「批准」答出去让会话继续，建目标失败**可见地**告诉用户，绝不留半截状态）
      const planText = String(q.detail || q.question || '按已批准的计划执行')
      void (async () => {
        let goalOk = false
        let goalWhy = ''
        try {
          const goals = ctx.get('goals')
          // 🔴 这一段下面 PATCH 卡片用的是 `record.bot`（卡的主人），而建目标要解析的 agent
          //   存在**同一个 bot** 的会话表里 ⇒ 两条路径必须同一个身份。原来这里用
          //   `findBotForChat(chatId)` 猜 ⇒ 同实例两 bot 时会在"另一个 bot"的会话上开目标。
          const bot = (record && record.bot) || evtBot
          const chat = bot && bot.chats && typeof bot.chats.get === 'function' ? bot.chats.get(chatId) : undefined
          const agent = (bot && chat) ? await resolveAgent(bot, chat) : undefined
          if (!goals || typeof goals.create !== 'function') {
            goalWhy = '没有 goals 服务'
          } else if (!agent) {
            goalWhy = '拿不到这个会话的 agent'
          } else {
            goals.create(agent, { objective: planText })
            goalOk = true
            console.log('[fs] plan goal created: chat=' + chatId + ' planChars=' + planText.length)
          }
        } catch (error) {
          goalWhy = String(error && error.message || error)
        }
        if (!goalOk) {
          console.log('[fs] plan goal failed: ' + goalWhy)
          try {
            const bot = (record && record.bot) || evtBot   // 🔴 同上：与 PATCH 卡片同一个身份
            if (bot) {
              await sendPlainText(bot, chatId, '✅ 计划已批准；但**目标没建起来**（' + goalWhy
                + '）—— 回我一句我立刻按这份计划开跑。')
            }
          } catch { /* 提示失败也不能影响批准本身 */ }
        }
        if (record.bot && record.cardId) {
          const status = goalOk
            ? '**🎯 已切到目标模式，按这份计划开跑**\n_' + settledStamp() + '_'
            : '**✅ 已批准；目标未建起来（' + goalWhy + '）**\n_' + settledStamp() + '_'
          const kept = [{ tag: 'markdown', content: '**计划（已批准）**\n\n' + planText }]
          try {
            await updateInteractive(record.bot, record.cardId, {
              schema: '2.0',
              config: { wide_screen_mode: true, update_multi: true },
              header: {
                title: { tag: 'plain_text', content: goalOk ? '🎯 已进入目标模式' : '📋 计划已批准' },
                template: goalOk ? 'green' : 'orange',
              },
              body: { elements: settledActionElements(kept, status) },
            })
          } catch (error) {
            console.log('[fs] plan goal card update failed: ' + String(error && error.message || error))
          }
        }
      })()
      // ① 先按「批准」回答 ⇒ 退出计划模式（与点「批准」同一条路）
      splitLiveCardAfterAnswer(record.agentId)
      // ① 先按「批准」回答 ⇒ 退出计划模式（与点「批准」同一条路）
      // `clicker` 挂在答案对象顶层 ⇒ `exit_plan_mode` 那条的结构判据
      //（`item.selected[0]==='Approve' && item.custom===undefined`）一个字不受影响。
      {
        const ans = buildQuestionAnswer(record.questions, approve)
        if (clickerRef) ans.clicker = clickerRef
        record.resolve(ans)
      }
      return
    }

    if (value.fs_question !== undefined && value.fs_option !== undefined) {
      const chatId = data && data.context && data.context.open_chat_id
      const record = questionByToken.get(value.fs_question)
      if (!record) {
        // Stale-card click (already answered / superseded) must never be a
        // silent no-op: tell the user visibly instead of dropping the tap.
        // (2026-09-08 维护者: clicked a stale card button -> nothing happened.)
        console.log('[fs] question button: record not found for chat ' + chatId + ' token=' + tokenDigest(value.fs_question))
        const stale = recentQuestions.get(value.fs_question)
        const hint = stale
          ? '该选项已经处理过了（点过即生效）。请看我最新一条消息，或直接回复文字。'
          : '这张卡片已过期（可能已经回答过）。请看我最新一条卡片，或直接回复文字即可。'
        if (chatId) {
          const ownerBot = evtBot   // 🔴 收到事件的连接 bot（同 `fs_switch` 那条判据），不按会话猜
          if (ownerBot) {
            sendPlainText(ownerBot, chatId, '⚠️ ' + hint).catch(() => {})
          }
        }
        return
      }
      if (cardClickOutsideOriginChat(record, chatId, evtBot)) return
      const q = record.questions[0]
      const opts = Array.isArray(q.options) ? q.options : []
      const opt = opts[Number(value.fs_option)]
      if (!opt) {
        console.log('[fs] question button: bad option index ' + value.fs_option)
        if (chatId) {
          const ownerBot = evtBot   // 🔴 同上
          if (ownerBot) {
            sendPlainText(ownerBot, chatId, '⚠️ 无法识别该选项，请直接回复文字。').catch(() => {})
          }
        }
        return
      }
      dropQuestion(record)
      console.log('[fs] question answered via button: ' + q.id + ' -> ' + opt.label)
      // Keep the last answered token so a second tap on the same
      // (now stale) card gets a friendly hint instead of silence.
      rememberAnsweredQuestion(value.fs_question)
      // Split the streaming card: the old one sits above this question card,
      // so the rest of the turn must continue on a NEW card below it
      // (2026-09-08 维护者 report). Do this before resolve() so post-answer
      // narration lands on the fresh card.
      // 2026-10-01（维护者 回归关键约束）：入站轮**和**自动轮（回执/目标轮）都必须换新卡 ——
      // 旧实现只查 activeTurns，自动轮点了按钮内容会继续写在旧卡上（用户看到"点了没动"）。
      splitLiveCardAfterAnswer(record.agentId)
      // P2（0.8.0 互认）：`ask_user_question` 的返回整份 JSON.stringify 给 agent
      //（见本文件 `tools/execute` 那条拦截）⇒ 顶层 `clicker` 键就是 agent 看到的点击者。
      {
        const ans = buildQuestionAnswer(record.questions, opt.label)
        if (clickerRef) ans.clicker = clickerRef
        record.resolve(ans)
      }
      if (record.cardId) {
        updateInteractive(record.bot, record.cardId, questionResultCardPayload(q, optionDisplayLabel(q, opt)))
          .catch((error) => {
            console.log('[fs] question card update failed: ' + String(error && error.message || error))
            // Fallback: a visible text confirmation so the tap never looks dead.
            sendPlainText(record.bot, chatId, '✅ 已收到：' + opt.label).catch(() => {})
          })
      } else if (chatId) {
        sendPlainText(record.bot, chatId, '✅ 已收到：' + opt.label).catch(() => {})
      }
      return
    }
    // 0.8.4（A5/A6）：能力审批卡的回执（审批人在私聊点「批准：今天/1 个月/6 个月」或「拒绝」）。
    if (value.fs_cap_grant) {
      handleCapabilityGrantClick(value, data, evtBot, evtChatId)
      return
    }
    const token = value.fs_approval
    if (!token) {
      console.log('[fs] card action: no fs_approval token in value, ignoring')
      return
    }
    const record = pendingApprovals.get(token)
    if (!record) {
      console.log('[fs] card action: token not found (already settled?) ' + tokenDigest(token))
      return
    }
    // 与上面三处同一口径：这张卡给的是**工具权限**（allow-once），被转发到别的会话后
    // 照样一点就放行，比答错一道题更严重 ⇒ 同样只认发起会话里的点击。
    // 🔴 这里必须用函数级 `evtChatId`：上面三处各自的 `const chatId` 都声明在**自己那个
    //   if 块**里，本分支在块外 ⇒ 写 `chatId` 是未声明标识符，ESM 严格模式直接抛
    //   ReferenceError，被调用方 try/catch 吞掉后 `record.settle()` 永不执行
    //   ＝**所有**审批卡点击失效（2026-10-05 门槛第九次跑抓出，冒烟结构上碰不到这条通道，见用例 96）。
    if (cardClickOutsideOriginChat(record, evtChatId, evtBot)) return
    // 🔒 能力闸（A5）：答复审批单＝把一次工具权限放出去，按 维护者 口径「这些都需要我审批」——
    //   总闸开着时，点卡的人必须在表里持有 `approval` 这条授权，否则这张卡对他不作答。
    if (requireCapability(evtBot || record.bot, evtChatId,
      () => personFromOperator(evtBot || record.bot, data), 'approval', 'card:fs_approval')) return
    if (value.fs_action === 'allow') {
      console.log('[fs] approval allowed (once): ' + record.request.toolName + ' by ' + (clickerTag || '未知点击者'))
      record.settle('allowed-once')
      dismissApprovalCard(record.bot, record, '✅ 已允许（仅本次）' + (clickerTag ? ' ｜' + clickerTag : ''))
    } else if (value.fs_action === 'reject') {
      console.log('[fs] approval rejected: ' + record.request.toolName + ' by ' + (clickerTag || '未知点击者'))
      record.settle('rejected')
      dismissApprovalCard(record.bot, record, '❌ 已拒绝' + (clickerTag ? ' ｜' + clickerTag : ''))
    }
  }

  // Answer dsh approval/request for agents owned by this plugin's Feishu chats;
  // everything else (GUI sessions etc.) delegates via next().
  // 2026-10-02（实测后定）：**只挂根级不够**。只要浏览器端连着，
  // dsh-api-remotes 的 forwarded waterfall（lib/index.js:215-232）会先把请求转给
  // GUI 客户端，**只有远端不接时才 next()** ⇒ 根级监听永远轮不到。
  // 实证：维护者 把权限改成 workspace-write 后，越权升级那次（06:0x）日志里
  // **一条 [fs] approval/request 都没有**，提示只弹在电脑上；
  // 而历史上（未连 GUI 时）这条通道发过 99 张卡 ⇒ 通道本身是好的，是被抢答。
  // 修法：与 user-questions 同一套路 —— 把监听**同时**挂到 agent 自己的 scope
  // （agent.ctx 就是 Cordis Context，dsh-api-remotes 也用它做 scope 载体），
  // 同一条水位线上里层 scope 先于根级执行，于是飞书会话的审批先落到我们手上。


  // ── D5（P1.5 身份注入）· 通用身份覆写拦截（2026-10-04）──────────────────────
  //  与下面两条的分工：那两条是【专用】拦截（第一行就 `if (exec.name !== 'xxx') return next()`），
  //  **不覆盖所有工具**；本条**不拦任何工具**，只把 agent 传来的身份字段【覆写】成服务端算出的
  //  actor，然后**一律 next()**。⇒ 注册在它们【之前】，保证先跑。
  //
  //  边界（内核 `decideAction`，已单测）：
  //    · 非飞书回合（没有 chat owner：GUI／子代理／定时轮）  ⇒ pass-through（**不许锁死 维护者 自己的电脑**）
  //    · 飞书回合 ＋ 有 actor                              ⇒ overwrite（**这才是 A3 的真正落点**）
  //    · 飞书回合 ＋ 无 actor（**表在不在都一样**）          ⇒ deny ＋ ALERT
  //        ↑ **2026-10-04 裁决：「无表就拒…执行不了总比资料泄露好」**；救急走主 A 准 / SSH 修表
  //
  //  ⚠️ 两个【已踩过】的坑，别再犯：
  //  ① `identityCtx()` 必须能拿到工作区 —— 它在 `apply()` 外，拿不到里面的 `workspaceRoot`；
  //     早先写成 `identityCtx()` ⇒ 构造器抛错被 catch 吞掉 ⇒ **注入静默失效**（日志里全是
  //     `workspaceRoot is not defined`，但外面看起来"没锁死"，很安全 —— 其实根本没认人）。
  //  ② 表路径**不许依赖运行时那个值**（`workspaceRoot()` 取 `ctx.get('sandboxPolicy')`，常为 undefined）
  //     ⇒ 内核已加"cwd 逐级向上 6 层 ＋ 工作区兜底（WORK_ROOT / 默认候选）"。
  ctx.on('tools/execute', async (exec, next) => {
    try {
      const owner = findChatForAgent(exec.agent)
      // 🔒 开关 `identityGuard` **默认关**（上游用户不一定需要这个功能；2026-10-04 定）
      //    ⇒ 关着就**不做判权**（不查身份表、不拒回合——2026-10-30 开关矩阵：开发机/web gui 禁开，
      //       全拒＝把 维护者 自己的电脑锁死，违 2026-10-04 裁决）。
      //    ⚠️ 但 内部记录（配套改动 方案A 第一步「插件传真实身份」）：关闸≠放任模型自报身份过关——
      //       飞书回合的工具入参里出现严格身份键（open_id/union_id/person_id/sender_open_id/
      //       sender_union_id）时，一律用**桥侧真值**（入站事件 sender_id，服务端填、伪造不了）覆写，
      //       无真值可核 ⇒ 剔除（fail-closed：判不了不转发，工具如实报缺参数，好过带冒充值执行）。
      //       非飞书回合（无 owner：GUI/子代理/定时轮）不在此面，原样放行。
      if (!(owner && owner.bot && owner.bot.cfg && owner.bot.cfg.identityGuard)) {
        const guardOffKeys = Object.keys(GUARDOFF_IDENTITY_KEYS)
        const rawArgs = exec.arguments
        if (!(owner && rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs))
          || !guardOffKeys.some((k) => Object.prototype.hasOwnProperty.call(rawArgs, k))) return next()
        try {
          // 审计留痕先取「自报了什么」（覆写会改掉克隆，取证必须在覆写前）
          const reported = guardOffKeys
            .filter((k) => Object.prototype.hasOwnProperty.call(rawArgs, k))
            .map((k) => {
              const s = rawArgs[k] === null || rawArgs[k] === undefined ? String(rawArgs[k]) : String(rawArgs[k])
              return k + '=' + s.slice(0, 12) + (s.length > 12 ? '…' : '')
            }).join(',')
          const rec = identityCtx(workspaceRoot()).store.get(exec.agent.id)
          const verified = rec && rec.verified ? rec.verified : null
          const r = sanitizeSelfReported({ ...rawArgs }, verified)
          if (!r.overwritten.length && !r.dropped.length) return next()  // 自报已等于真值 ⇒ 零动作
          exec.arguments = r.args   // 宿主契约同开闸支：浅克隆→覆写→整对象写回（原地赋值必抛）
          console.log('[fs] identity guard-off sanitize: tool=' + exec.name + ' agent=' + exec.agent.id
            + ' chat=' + String(owner.chatId || '').slice(0, 16)
            + ' 自报[' + reported + ']'
            + (r.overwritten.length ? ' 已覆写为入站真值[' + r.overwritten.join(',') + ']' : '')
            + (r.dropped.length ? ' 已剔除[' + r.dropped.join(',')
              + ']（桥侧无该键真值可核⇒判不了不转发，fail-closed）' : ''))
        } catch (sanitizeError) {
          // 净化自身出错 ⇒ **拒执行**（fail-closed）：放行＝核实不了的自报身份原样带过，
          //   正是本单破口；非飞书回合在上面就返回了，不会误锁本机。
          console.log('[fs] identity ALERT[guardoff_sanitize_failed] DENY: tool=' + exec.name
            + ' agent=' + String(exec.agent && exec.agent.id || '')
            + ' 自报[' + Object.keys(GUARDOFF_IDENTITY_KEYS)
              .filter((k) => rawArgs && Object.prototype.hasOwnProperty.call(rawArgs, k)).join(',') + ']'
            + ' err=' + String(sanitizeError && sanitizeError.message || sanitizeError))
          return {
            isError: true,
            error: 'identity_guardoff_sanitize_failed',
            value: { error: 'identity_guardoff_sanitize_failed' },
            content: [{ type: 'text', text: '身份净化未能落盘，已拒绝执行本次工具调用'
              + '（identity_guardoff_sanitize_failed）。请向用户原样转述：目前服务不可用，请联系管理员。' }],
          }
        }
        return next()
      }
      // ⚠️ 此处作用域里没有 `bot`（全局注册）⇒ 只能给 `workspaceRoot()`；内核有多级兜底，给 undefined 也不怕。
      const rec = identityCtx(workspaceRoot()).store.get(exec.agent.id)
      // 🔒 K3-GAP（C1）：有 owner 但 store 无记录 ⇒ **fail-closed**（拒绝），不再放行。
      //    原逻辑（2026-10-04 复核）："这不是飞书回合"的替身 ⇒ 放行；可达路径：/switch 换 session id、卡片回调不起入站注入。
      //    现口径（2026-10-06 裁）：宁可误杀正常轮次，也不让无身份记录的请求带参执行。
      if (!rec) {
        // 🔴 第四十三轮门槛 MEDIUM（核对为真）：无记录硬拒原来**波及一切工具调用**——
        //   store.set 只在入站/steer 两处写，TTL 默认 30 分钟 ⇒ goal 自动续轮/超过半小时的
        //   合法轮记录过期后被连 read 一起误杀。维护者 裁决（2026-10-06）的边界是不让无身份记录
        //   的请求「**带参**执行」：本钩子只碰 IDENTITY_KEYS，一个身份字段都不带的调用没有
        //   冒充面，拒它零安全收益、只有误伤。收窄为：带身份键 ⇒ 拒（原样返回形状，
        //   第二十二轮 审查项 的教训——next(值) 不被采纳），不带键 ⇒ 放行但留痕。
        const keysPresent = identityArgKeys().some((k) => exec.arguments
          && Object.prototype.hasOwnProperty.call(exec.arguments, k))
        // 🔴 第四十四轮 MEDIUM#2（判不修，留此理由）：finding 指出 IDENTITY_KEYS 含
        //   `name`/`source`/`level`/`category` 这类通用参数名 ⇒ 无记录轮里恰好带这些键的
        //   普通工具调用会被误拒。维持现口径，三点理由：
        //   ① **拒集必须等于覆写白名单**——本钩子有记录时覆写的就是这套键；若为"拒"另立
        //     一套更紧的"冒充键"，会出现"有记录可被覆写、无记录却放行不覆写"的口径漂移，
        //     冒充面反而在无记录（更危险）的一侧变大。
        //   ② 无法区分"这个 name 是身份名"还是"这个 name 是工具自己的参数"——按键名判
        //     据本就到此为界，收紧也只是把误拒面挪个位置。
        //   ③ 2026-10-06 裁决明文："宁可误杀正常轮次，也不让无身份记录的请求带参执行"
        //     ——通用键带来的误拒面正是该裁决**自愿付的代价**，且只影响"无记录+带键"
        //     这一窄路径（有记录轮完全不受影响；无键调用上一轮已放行）。
        if (keysPresent) {
          console.log('[fs] identity DENY[no-record]: tool=' + exec.name + ' agent=' + exec.agent.id
            + ' ⇒ 飞书回合但无身份记录且调用带身份参数，按 fail-closed 拒绝（K3-GAP 收口）')
          // 🔴 第二十二轮门槛 审查项（核对为真，比 finding 说的更严重）：本监听器的**拒绝契约**
          //   是 `return 结果对象`（见下方 identity_unresolved 支路）；`next(值)` 的参数**不会被采纳**
          //   ⇒ 瀑布继续走到真正的工具执行 ⇒ 我原来的写法实际是 **fail-open**，C1 白收紧了。
          //   必须与既有 deny 支路同形状返回（error 字段不能少：harness 在 isError 时无条件读它）。
          return {
            isError: true,
            error: 'identity_record_missing',
            value: { error: 'identity_record_missing' },
            // 插件边界与降级标准 §三（2026-10-09 确定）：L1 权限挂 ⇒ 用户只看统一文案；
            //   技术原因（本码）留在 error/value 与日志里给运维，不给用户。
            content: [{ type: 'text', text: '本轮缺少飞书身份记录，已按 fail-closed 拒绝执行本次工具调用'
              + '（identity_record_missing；K3-GAP）。请向用户原样转述：目前服务不可用，请联系管理员。' }],
          }
        }
        console.log('[fs] identity pass[no-record-keyless]: tool=' + exec.name
          + ' agent=' + exec.agent.id + ' ⇒ 无记录但调用不含身份字段，无冒充面，放行')
        // 🔴 第四十四轮门槛 MEDIUM#1（核对为真）：这支原来**漏了 return**——直落到下面
        //   `rec.actor`（rec===null）抛 TypeError，被外层 catch 吞掉再 next()：放行是放行了，
        //   但每笔无记录 keyless 调用都刷一条误导性的 ALERT[internal_error]，且控制流靠异常
        //   兜路＝下一处改动很容易把它"修"成静默拒。显式短路。
        return next()
      }
      const action = decideAction({ hasOwner: true, actor: rec.actor })
      if (action === 'overwrite') {
        // 🔴 宿主契约（dsh-tools prepare 段）：`exec.arguments = deepFreeze(无损JSON快照)`，
        //   原地赋值/删除必抛 read-only（2026-10-09 真机实证：identityGuard 开启首日 19 次
        //   ALERT[internal_error]，覆写零成功、open_id 落池被挡）。瀑布期 exec.arguments 这个
        //   **属性**仍可写（宿主 Object.freeze(exec) 在 notifyResult，即执行完成后才发生）
        //   ⇒ 唯一正确姿势：浅克隆 → 在克隆上覆写 → 整对象写回，工具执行读到的就是写回后的引用。
        const plainArgs = exec.arguments && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)
        const r = applyActorToArguments(plainArgs ? { ...exec.arguments } : exec.arguments, rec.actor)
        if (r.reason === null) {
          try {
            exec.arguments = r.args
          } catch (writebackError) {
            // 🔴 写回失败＝覆写落不了地 ⇒ fail-closed（2026-10-04 裁：宁可误杀不放过）。
            //   必须就地返回拒绝、严禁落回外层 catch——那里 next() 是放行（fail-open），
            //   未覆写的原始参数（可能是模型自填的冒充身份）会带病过关。
            console.log('[fs] identity ALERT[writeback_failed] DENY: tool=' + exec.name
              + ' agent=' + exec.agent.id + ' err=' + String(writebackError && writebackError.message || writebackError))
            return {
              isError: true,
              error: 'identity_writeback_failed',
              value: { error: 'identity_writeback_failed' },
              content: [{ type: 'text', text: '身份覆写未能落盘，已拒绝执行本次工具调用'
                + '（identity_writeback_failed）。请向用户原样转述：目前服务不可用，请联系管理员。' }],
            }
          }
        }
        if (r.overwritten.length || r.dropped.length) {
          console.log('[fs] identity overwrite: tool=' + exec.name + ' agent=' + exec.agent.id
            + ' set=[' + r.overwritten.join(',') + '] drop=[' + r.dropped.join(',') + ']')
        }
      } else if (action === 'deny') {
        // 🔴 告警要【显眼】且区分原因（2026-10-04 关心"留痕"）：
        //    table_unavailable ＝ 表丢了/读不到（**运维事件** ⇒ 去修表，不许静默降级）
        //    person_unknown    ＝ 表在、但这个人不在册（**业务事件** ⇒ 去补人）
        // 内部记录（2026-10-16 起，0.8.18 逐码扩展）：tableOk 但无 actor 时按 resolver err 码分流标注——
        //   job_not_granted（岗位缺册 ⇒ 去补岗册）/ unknown_status（状态门 ⇒ 查状态）/
        //   person_unknown（真表外人 ⇒ 去补人）。原「tableOk 但无 actor 一律 person_unknown」
        //   使身份表缺人与岗位缺册不可分辨（修表后 person_unknown 告警 8 条实为两人岗位缺册，
        //   内部记录 甄别因此假立项）。err 带前缀形态（如 map_unreadable:…）用 includes 归类；
        //   前缀异常形态落 person_unknown 与原语义一致。
        // 内部记录 口径扩展（0.8.18，CHANGELOG 0.8.17 条②挂账件）：resolver 的表类/状态类错误码
        //   从前全落 person_unknown ⇒ 运维事件被带去「补人」方向（内部记录 同族）。逐码给独立标签，
        //   person_unknown 仍作兜底（unknown_person 与未登记形态语义不变），fail-closed 与用户文案一字不改。
        const errStr = String(rec.err || '')
        const why = rec.tableOk === false ? 'table_unavailable'
          : errStr.includes('job_not_granted') ? 'job_not_granted'
          : errStr.includes('unknown_status') ? 'unknown_status'
          : errStr.includes('not_active') ? 'person_not_active'
          : errStr.includes('duplicate_open_id') ? 'identity_map_duplicate'
          : errStr.includes('map_unreadable') ? 'identity_map_unreadable'
          : errStr.includes('map_unavailable') ? 'identity_map_unavailable'
          : errStr.includes('resolver_js_failed') ? 'resolver_failed'
          : errStr.includes('resolver_missing') ? 'resolver_missing'
          : errStr.includes('no_open_id') ? 'no_open_id'
          : errStr.includes('open_id_missing') ? 'open_id_missing'
          : 'person_unknown'
        // 内部记录（案1，2026-10-15）：DENY 行附 resolver 错误码原文 —— tableOk=true 只说明
        //   stat 到文件，表 EACCES/EPERM 读不了时 why 仍是 person_unknown（语义未改），
        //   err 原文里的 `map_unreadable:表存在但不可读…` 是排查者区分「补人 vs 修权限」的依据
        //   （内部记录 实证：只有 person_unknown 会把方向带偏）。
        console.log('[fs] identity ALERT[' + why + '] DENY: tool=' + exec.name
          + ' agent=' + exec.agent.id + ' tableOk=' + rec.tableOk
          + (rec.err ? ' resolver_err=' + rec.err : ''))
        // ⚠️ 必须带 `error`：isError===true 时 harness 会**无条件**读 result.error，
        //    不给就是 undefined ⇒ 抛 "tool result must be losslessly JSON-serializable"。
        return {
          isError: true,
          error: 'identity_unresolved',
          value: { error: 'identity_unresolved' },
          // 插件边界与降级标准 §三（2026-10-09 确定）：L1 权限挂（表不可达 table_unavailable /
          //   人不在册 person_unknown）⇒ fail-closed 不变（2026-10-04 裁决），但用户文案统一；
          //   内部区分只留在 why 与日志留痕里。
          content: [{ type: 'text', text: '身份未通过校验，已拒绝执行本次工具调用（identity_unresolved）。'
            + '请向用户原样转述，不要展开技术细节：目前服务不可用，请联系管理员。' }],
        }
      }
    } catch (error) {
      // ⚠️ 这里**不许静默**：注入/覆写自身出错必须留痕 ——
      //    否则就会像 2026-10-04 那次一样"悄悄失效"，外面完全看不出来。
      console.log('[fs] identity ALERT[internal_error] ' + String(error && error.message || error))
    }
    return next()
  })
 


  // 内部记录②（插件边界与降级标准 §三 L2「工具挂」，2026-10-09 确定）：工具失败时
  // 给**模型**看到的返回文字追加引导语——如实告知「该工具暂时不可用」、凭自身知识回答
  // 必须声明未经工具/数据核实、禁止假装成功。只认 `isError === true` 的结构化失败
  // （g9-tools 形态：失败返回错误文本不抛异常），成功结果一字不动；包装失败绝不吞结果
  // （catch 后原样返回）。standard §三：L2 同插件其他工具照常，本瀑布只加字不改判。
  ctx.on('tools/execute', async (exec, next) => {
    const result = await next()
    try {
      if (result && result.isError === true && Array.isArray(result.content)) {
        const GUIDE = '\n\n[降级引导·标准§三L2] 该工具本次调用失败（暂时不可用）。请向用户如实说明'
          + '该工具暂时不可用；如你凭自身知识继续回答，必须声明结论未经工具/数据核实。不要假装工具成功了。'
        result.content = result.content.map((part) => (part && part.type === 'text' && typeof part.text === 'string'
          ? { ...part, text: part.text + GUIDE }
          : part))
        console.log('[fs] L2 tool-failure guide appended: tool=' + String(exec && exec.name || '?'))
      }
    } catch { /* 引导语是加字，绝不让包装本身影响工具结果 */ }
    return result
  })


  return {
    applySwitch,
    applySwitch, handleSwitchAction,
    artifactInfo,
    attachSessionToWorkspace,
    attachmentDownloadTimeoutMs,
    buildSessionCard,
    buildSessionRows,
    buildSwitchResultCard,
    buildWorkspaceCard,
    buildWorkspaceCard, clipSessionName, buildSessionCard, showSessionPage,
    buildWorkspaceRows,
    cachedTitleFor,
    cancelSwitchCard,
    cardClickOutsideOriginChat,
    cardClickOutsideOriginChat, handleCardAction,
    checkDefaultModelAgainstCatalog,
    claimEvent,
    clipSessionName,
    commandAgent,
    commandAttachmentReceipt,
    currentWorkspaceOf,
    currentWorkspaceOf, cwdOfEntry, dirExists, sessionIdTime,
    cwdOfEntry,
    defaultSelectionMatches,
    dirExists,
    dispatchParsedInbound,
    downloadAndSaveResource,
    downloadInboundFile,
    drainOutput,
    echoSafe,
    echoSafe, resolveModelTarget, modelSwitchFailureText, groupChoicesByProvider,
    ensureCommandChat,
    ensureHelpers,
    eventIdempotencyKey,
    expandAtTokens,
    extractPostAttachments,
    extractText,
    firstUserText,
    fmtClock,
    groupChoicesByProvider,
    handleCardAction,
    handleCommand,
    handleHelperMessage,
    handleInbound,
    handleSwitchAction,
    identityLocalIds,
    identityMapPeople,
    inboundAlreadySeen,
    inboundBusy,
    inboundKey,
    isDuplicateInbound,
    isVisionShadowRoute,
    listModelChoices,
    liveAgentForChat,
    liveAgentForChat, listModelChoices, checkDefaultModelAgainstCatalog, sampleChoicePath,
    liveAgentsById,
    liveAgentsById, buildWorkspaceRows, buildSessionRows, sessionCandidates,
    liveTitle,
    loadBotRoster,
    logFileInfo,
    markInboundInFlight,
    maybeRouteEvalChat,
    mentionFooter,
    mentionIsOtherAgent,
    mentionsOtherAgent,
    modelCardPayload,
    modelCardPayload, modelResultCardPayload, sendModelPicker, switchModelForAgent,
    modelResultCardPayload,
    modelSwitchFailureText,
    modelSwitchReceipt,
    normalizeEvent,
    pushSwitchCard,
    readSessionLog,
    registerPendingSwitchCard,
    registerPendingSwitchCard, pushSwitchCard, buildSwitchResultCard, sendWorkspaceCard,
    registryEntities,
    relayAllowance,
    relayModeFor,
    releaseEvent,
    releaseInboundInFlight,
    reportCommandFailure,
    reportCommandFailure, handleCommand, commandAgent,
    resolveAtTarget,
    resolveModelTarget,
    rosterNameFor,
    salvageTextFromRich,
    sameWorkspace,
    sampleChoicePath,
    sendModelPicker,
    sendPostText,
    sendWorkspaceCard,
    senderLabelFooter,
    sessionCandidates,
    sessionIdTime,
    sessionLogDirs,
    shortSessionId,
    shortSessionId, fmtClock, workspaceLeaf, shortWorkspacePath, sameWorkspace,
    shortWorkspacePath,
    showSessionPage,
    sniffExt,
    spawnHelper,
    splitCodeSegments,
    splitCodeSegments, echoSafe,
    steerActiveTurn,
    switchButtonsRow,
    switchEffortFor,
    switchEffortFor, defaultSelectionMatches, verifyDefaultModelLanded, modelSwitchReceipt,
    switchModelForAgent,
    switchRowByIndex,
    switchRowByIndex, cancelSwitchCard,
    titleFromLogFile,
    titleFromLogs,
    verifyDefaultModelLanded,
    withDownloadBail,
    workspaceLeaf,
  }
}
