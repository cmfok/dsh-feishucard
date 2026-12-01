
// lib/approval-card.mjs -- approval / capability / approval-form card domain.
// Modular split: extracted from index.js; the shared closure state
// of the old apply() comes in through the `deps` object. Event/f waterfall and
// tools registrations happen inline inside the factory, at the same relative
// order as before, so apply() just wires this once and destructures the names
// it still uses below.
// Pure pieces live at module scope; everything that touches bots/ctx stays in
// the factory. Selftest: node selftest-approval-cards-20261130.mjs

import { join } from 'node:path'
import {
  existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, chmodSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { parseJson } from './feishu-api.mjs'
import { isP2pChat } from './command-parse.mjs'
import { identityGuardOn } from '../identity-inject.mjs'
import { rememberBounded } from './user-question.mjs'

export function createApprovalCards(deps) {
  const {
    ctx, bots, configDir, readConfig, agentScopeDisposers,
    sendInteractive, updateInteractive, sendPlainText, tokenDigest, isP2pChat,
    rosterNameFor, rememberMessage, persistChats,
  } = deps

  // ==== 0.8.4 A5/A6：能力审批表 `capability_grants.json` ================================
  // 2026-10-06 原话：「这个身份他有没有获得审批。可能去读一个表，如果他有这一个能力的
  //   审批的情况下，他就有这个功能。**如果现在不是这么实现的话，就不行**」
  //   ＋「所有的功能开关我来批准，批准以后就入表，批准的有效期我可以在卡片上面选，
  //     默认是今天/1个月/6个月」＋「审批有效期完了之后，就发个提醒告诉这个人『审批已过期』，
  //     他要再申请的话，就让他再发起申请」。
  // 表位置 = `configDir()`（与 `bot_roster.json` 同目录）⇒ 服务器上那份是**权威源**，
  //   本地开发机各有一份同结构副本；路径全部由 `FS_CONFIG_DIR`/`configDir()` 驱动（A17）。
  // 🔒 总闸 `capabilityGuard` **默认关**（维护者：「身份闸先全关，我要验证的时候挑一个账号来做验证」）：
  //   关＝不查表（与今日行为一致，部署 0.8.4 不会把任何人锁在外面）；
  //   开＝查表，**查不到 / 已过期 / 表读不出 ⇒ 一律拒**（fail-closed，2026-10-04「宁愿拒绝」）。
  const CAPABILITY_KEYS = ['model', 'goal', 'plan', 'approval']
  const CAPABILITY_LABELS = { model: '切换模型', goal: '目标模式', plan: '计划模式', approval: '答复审批单' }
  // 有效期三档（按需求确定的三档，默认 `today`）。`today` 按**服务器本地时区**的当天 23:59:59 到期。
  const GRANT_TERMS = { today: '今天', month: '1 个月', halfyear: '6 个月' }
  const GRANT_TERM_KEYS = ['today', 'month', 'halfyear']

  function grantsPath() { return join(configDir(), 'capability_grants.json') }

  // 为什么这里**不做 mtime 缓存**（与 roster/identity_map 相反）：写表要走 read-modify-write，
  // 缓存会让两次批准互相覆盖；而本函数只在"被闸拦下/被批准/到期扫描"这三条低频路径上调用，
  // 不在每条入站消息路径上，读一次盘的代价可接受。
  function loadGrants() {
    let raw
    try {
      raw = readFileSync(grantsPath(), 'utf8').replace(/^\uFEFF/, '')
    } catch (error) {
      // 🔴 第三十二轮门槛 MEDIUM#1（核对为真）：读失败必须**分型**——ENOENT＝文件还没建＝
      //   正常初始态（谁都没被批过）；其余（EACCES/EMFILE/瞬时不可读）＝**读不到**，
      //   调用方拿这个标志中止"读-改-写"，否则整表覆盖会把临时 I/O 错误放大成永久丢授权。
      if (error && error.code === 'ENOENT') return { rows: [], readFailed: false }
      console.log('[fs] capability table read failed（按未获授权读，但写回方必须中止）: '
        + String(error && error.message || error))
      return { rows: [], readFailed: true }
    }
    try {
      const d = JSON.parse(raw)
      return { rows: Array.isArray(d && d.grants) ? d.grants : [], readFailed: false }
    } catch (error) {
      // 表坏了＝**谁都没有授权**（fail-closed），但必须喊出来，否则表现是"批了却没生效"。
      // 🔴 同轮 MEDIUM#1：坏表同样置 readFailed——"按未获授权读"是给判定用的，
      //   绝不能反过来成为"把整表重写成空/单行"的许可。
      console.log('[fs] capability table unreadable ⇒ 按未获授权处理: '
        + String(error && error.message || error))
      return { rows: [], readFailed: true }
    }
  }

  function writeGrants(rows) {
    const p = grantsPath()
    const tmp = p + '.tmp-' + process.pid
    try {
      mkdirSync(configDir(), { recursive: true })
      writeFileSync(tmp, JSON.stringify({ version: 1, grants: rows }, null, 2), { mode: 0o600 })
      // 表里存的是"谁在什么时间被批了什么能力"＝人员授权记录 ⇒ 明确收到 0600，
      // 不让同机其他账号读到（`mode` 在文件已存在时不生效，故再 chmod 一次）。
      try { chmodSync(tmp, 0o600) } catch { /* 某些文件系统不支持，忽略 */ }
      renameSync(tmp, p)
      try { chmodSync(p, 0o600) } catch { /* 同上 */ }
      return { ok: true }
    } catch (error) {
      try { if (existsSync(tmp)) unlinkSync(tmp) } catch { /* 清理失败不掩盖原错误 */ }
      console.log('[fs] capability table write failed: ' + String(error && error.message || error))
      return { ok: false, error: String(error && error.message || error) }
    }
  }

  function endOfLocalDay(atMs) {
    const d = new Date(atMs)
    d.setHours(23, 59, 59, 999)
    return d
  }
  function addMonths(atMs, months) {
    const d = new Date(atMs)
    const day = d.getDate()
    d.setDate(1)
    d.setMonth(d.getMonth() + months)
    // 1/31 + 1 个月不能变成 3/3：钳到该月最后一天
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()
    d.setDate(Math.min(day, last))
    return d
  }
  function grantExpiryIso(term, atMs) {
    if (term === 'halfyear') return addMonths(atMs, 6).toISOString()
    if (term === 'month') return addMonths(atMs, 1).toISOString()
    return endOfLocalDay(atMs).toISOString()
  }
  function grantExpired(row, atMs) {
    const exp = Date.parse(String((row && row.expires_at) || ''))
    // 🔴 第二十四轮门槛 审查项：漏传时基的调用点会让 `exp <= undefined`（NaN 比较）恒假 ⇒
    //   过期判定被**静默关闭**（fail-open）——正是上一轮 sweep 踩过的坑，从签名上堵死。
    const now = Number.isFinite(atMs) ? atMs : Date.now()
    return !Number.isFinite(exp) || exp <= now   // 没有可用到期时间＝视为已过期（fail-closed）
  }
  // 人怎么算同一个人：`union_id` 优先（跨应用稳定），否则比 `open_id`（本应用视角）。
  // **两个都拿不到＝不匹配**（不许按名字猜 ⇒ 改名/重名会把权限发给错的人）。
  function grantMatchesPerson(row, person) {
    if (!row || !person) return false
    if (person.union_id && row.union_id && person.union_id === row.union_id) return true
    if (person.open_id && row.open_id && person.open_id === row.open_id) return true
    return false
  }
  function findActiveGrant(person, capability, atMs) {
    // 🔴 第四十二轮门槛 审查项（核对为真，**判不修**——人级口径正是本批裁决原文）：匹配
    //   不带 app_id ＝ 有意为之。开关与表的分工在 handleCommand 开关闸注释里写死：
    //   开关问"这个 bot 有没有这项功能"，表问"**这个人**有没有"（2026-10-06：
    //   「所有的功能开关我来批准，批准以后就入表」）。同租户 union_id 跨应用稳定、审批
    //   出口同一人 ⇒ 人在 A bot 获批在 B bot 同效是**预期行为**，逐 bot 收紧属口径变更
    //   （要改先改裁决），不是漏洞。row.app_id 只作审批来源留痕，不参与判权。
    // 🔴 第四十三轮门槛 审查项（核对为真）：原来把 loadGrants 的 readFailed 丢掉——瞬时
    //   读失败（EACCES/EMFILE）被当成"没批过"：既给申请人发"还没获批"，又向审批人**新起
    //   一张批了也存不进去**的申请卡（recordCapabilityGrant 在 readFailed 时中止入库）。
    //   把标志带给判定方，读失败单立拒因、不发申请。
    const now = atMs || Date.now()
    const { rows, readFailed } = loadGrants()
    for (const row of rows) {
      if (!row || String(row.capability) !== String(capability)) continue
      if (!grantMatchesPerson(row, person)) continue
      if (grantExpired(row, now)) continue
      return { grant: row, readFailed: Boolean(readFailed) }
    }
    return { grant: undefined, readFailed: Boolean(readFailed) }
  }

  // 卡片点击一侧的人（`data.operator` 三件套都是本应用视角值）。
  function personFromOperator(bot, data) {
    const op = data && data.operator ? data.operator : {}
    const openId = String(op.open_id || '')
    const unionId = String(op.union_id || '')
    return { open_id: openId, union_id: unionId, name: rosterNameFor(bot, openId, unionId) }
  }

  function localTimeOf(iso) {
    const ms = Date.parse(String(iso || ''))
    if (!Number.isFinite(ms)) return String(iso || '（无到期时间）')
    try {
      return new Date(ms).toLocaleString('zh-CN', { hour12: false })
    } catch { return new Date(ms).toISOString() }
  }

  // 到期提醒的去重：同一行只提醒一次 —— 🔴 第二十四轮门槛 MEDIUM#4（核对为真）后，
  //   标记从内存 Set 改存**行本身**（`notified` 字段随表持久化）：过期行永不从表里删，
  //   内存集合要么无限涨、要么（全清/逐出）让被丢的 id 每 30 分钟被再提醒一遍——契约照样破。
  //   存行里 ⇒ 集合与表同界、重启后也不重发（比原口径「重启后最多再提醒一次」更严），逐出逻辑整个不需要了。
  // 🔴 第二十五轮门槛 审查项（核对为真）：标记时机再收紧一步——**发送 resolve 之后**才写行并落盘。
  //   发送是异步的：网络/接口瞬失也先标＝提醒被永久吞掉（24 轮修的同步形态在异步支路的残留）。
  //   `inFlightNotices` 只圈住"在途"窗口防并发重发（代内闭包，重启自然清空）。
  const inFlightNotices = new Set()
  function sweepExpiredGrants(nowMs) {
    // 🔴 第五十二轮 审查项（核对后**不加守卫**，理由写在这里）：本行故意只取 `rows`。
    //   门槛建议补 `if (readFailed) return`，但那条**危害链在本函数里不成立**：顶快照
    //   `rows` 只用于**遍历**，打标落盘走的是 then 内 `const fresh = loadGrants()` 重读
    //   ＋`fresh.readFailed` 守卫（第三十二轮 MEDIUM#1 已钉，见本函数 then 内那段注释）⇒ 即使
    //   将来 `loadGrants` 改成"读失败也返回部分行"，被落盘的仍是重读快照，**不会**
    //   用这里的空/残表整表覆盖。读失败时 `rows` 为空 ⇒ 本窗白扫一拍，下一窗自愈。
    //   补一条当前不可达的分支既无判别格可钉（无可观测差异），又会让人误以为"这里在防覆盖"。
    const { rows } = loadGrants()
    for (const row of rows) {
      if (!row || !row.id || !grantExpired(row, nowMs)) continue
      if (row.notified || inFlightNotices.has(row.id)) continue
      const bot = bots.get(String(row.app_id || ''))
      const chatId = String(row.requester_chat_id || '')
      if (!bot || !chatId) {   // 发不出去（该 bot/会话不在了）＝跳过，但**必须留痕**，
        console.log('[fs] capability expired notice skipped: bot=' + (bot ? 'ok' : 'missing('
          + String(row.app_id || '') + ')') + ' chat=' + (chatId || 'missing'))
        continue               // 🔴 且**不打标记**：标记写在发送之前＝通知被这一拍吃掉（r10 实测：
      }                          //   apply 期注册定时器的即时一拍 bots 表还没建好，行被标 notified 后
                                 //   提醒永远发不出去）。发得出去才算"提醒过"，发不出去留给下一窗。
      const label = CAPABILITY_LABELS[row.capability] || String(row.capability)
      inFlightNotices.add(row.id)
      sendPlainText(bot, chatId,
        '⌛ 你的「' + label + '」审批**已过期**（有效期到 ' + localTimeOf(row.expires_at) + '）。'
        + '需要用就再发一次指令，我会重新向审批人发起申请。')
        .then((res) => {
          // 🔴 第三十轮门槛 MEDIUM#1（核对为真）：sendPlainText **从不因投递失败而 reject**——
          //   httpJson 把网络错误吞成 `{status:0}`，降级重试也只是"再试一次后照样 resolve"。
          //   所以 resolve 出来≠送达：不判返回值就打标＝"没送到"也被记成"提醒过"，
          //   过期通知被永久吞掉（r10 的异步残留形态，25/26 轮只修了 reject 侧）。
          //   判据与 sendPlainText 内部同款：**2xx 且 code=0** 才算送达。
          const parsed = parseJson(res && res.text)
          const okSent = res && res.status >= 200 && res.status < 300 && parsed && parsed.code === 0
          if (!okSent) {
            console.log('[fs] capability expired notice send failed（不打标，留给下一窗重发）: status='
              + String(res && res.status) + ' body=' + String(res && res.text || '').slice(0, 120))
            return
          }
          // 🔴 第二十六轮门槛 MEDIUM#2（核对为真）：不许回写 sweep 顶部的**陈旧快照**——
          //   发送窗口里审批点击会走 recordCapabilityGrant（读表→加行→落盘），整表回写旧快照
          //   会把刚获批的新行**静默吞掉**（回执"已批准"，表里却没有这条授权）。
          //   改法：then 内**重读表**、按 id 翻标记——读-改-写落在同一个同步片内，不留交错窗口。
          // 🔴 第三十二轮门槛 MEDIUM#1（核对为真）：重读**失败**（readFailed）时表内容是假的空 ⇒
          //   继续 writeGrants 等于"一次瞬时 I/O 错误清空全部授权"。中止本次打标，留给下一窗。
          //   行查无同理：本表只增不删（第二十七轮 审查项 口径），"读成功但没有这行"＝异常，
          //   宁可不写也不把来路不明的快照落盘。
          const fresh = loadGrants()
          if (fresh.readFailed) {
            console.log('[fs] capability expired notice: 重读授权表失败 ⇒ 跳过打标（不整表回写，下一窗重发）')
            return
          }
          const target = fresh.rows.find((r) => r && r.id === row.id)
          if (!target) {
            console.log('[fs] capability expired notice: 表里找不到该行（id=' + String(row.id)
              + '）⇒ 跳过回写（表只增不删，查无＝异常，不拿空快照覆盖）')
            return
          }
          target.notified = true
          if (!writeGrants(fresh.rows).ok) {
            // 🔴 第三十六轮门槛 审查项（核对为真）：原来写「重启后重发一次」**低估了自己**——
            //   标记没落盘＝盘上还是 notified:false，而**每一拍** sweep（30 分钟定时器 + 能力
            //   拒绝时的惰性清扫）都从盘上重读 ⇒ 提醒会**逐窗重发**，直到某次写成功为止。
            //   行为本身是对的（送达优先、宁重发不漏发），错的是注释；按真实语义改写。
            console.log('[fs] capability expiry-notified write failed（提醒已送达，标记没落盘 ⇒ 每个清扫窗口都会重发，直到写成功）')
          }
          console.log('[fs] capability expired notice: cap=' + row.capability + ' person='
            + String(row.name || row.open_id || '').slice(0, 20) + ' chat=' + chatId)
        })
        .catch((error) => {
          console.log('[fs] capability expired notice send failed（不打标，留给下一窗重发）: '
            + String(error && error.message || error))
        })
        .finally(() => { inFlightNotices.delete(row.id) })
    }
    // 第二十七轮 审查项：原来的 `sent` 计数是死码——两处调用点（requireCapability 顺带扫、
    //   30 分钟定时器）都不看返回值；"发了几条"的观测价值已经由每行一条
    //   `capability expired notice: …` 留痕承担。删。
  }

  // P2（0.8.0 agent 互认）：卡片**点击者**身份。
  // 取证 V3（2026-10-05 真机）：`card.action.trigger` 的 `data.operator` =
  //   { user_id, open_id, union_id }，全部是**本应用视角**的值。
  // 🔒 与 P0-3 同口径：这里只作**识别旁证**（把名字带进写回会话的答案），
  //   授权仍只走 resolver.resolve(openId)→store —— 认出点击者 ≠ 给他任何权限。
  // 🔴 第八轮（2026-10-05）判过的那道"截断"在**本函数里不能一刀切**，两个方向都有代价：
  //   · 卡片/日志侧（`dismissApprovalCard` 的追加文本、console 留痕）⇒ **必须截断**，
  //     完整 id 进会话可见文本 = B3 隐私红区、用例 92 第三条钉着日志口径。
  //   · 回给 agent 的那一份（`clicker` 字段 → 工具结果）⇒ **必须完整**，
  //     与第八轮把 `senderLabelFooter`/`mentionFooter` 改成给完整 id 同一个理由：
  //     agent 拿半截 id 去通讯录反查必然 99992351（认不出名字时这条信息等于没有）。
  // ⇒ 用 `full` 参数分流，同一个函数，两个口径，不许再复制出一份漂移。
  function clickerTagFor(bot, data, full) {
    const op = data && data.operator ? data.operator : null
    const ou = String((op && op.open_id) || '')
    const union = String((op && op.union_id) || '')
    if (!ou && !union) return ''
    const name = rosterNameFor(bot, ou, union)
    // 🔴 0.8.43（2026-11-21 维护者 令，与【发送方】同一口径）：权限模式关着 ⇒ **回给 agent 的
    //   那一份（`full=true`）也只留名字、不带 id**。关闸不判权，id 塞给 agent 只能拿去通讯录
    //   反查。卡片/日志那一侧（`full=false`）照旧截断 id —— 那是给人排查用的，不喂模型。
    if (full && !identityGuardOn(bot)) return '[点击者 ' + (name || '未署名') + ']'
    // 🔴 截断分支同样要 `ou || union`（2026-10-05 门槛第十一轮 审查项）：原来写死
    //   `ou.slice(0, 8)` ⇒ 回调只带 union_id 时得到**空串**，卡面/日志渲染成
    //   `[点击者 未署名|]` —— 这一支的目的本来就是"留一个截断 id"，全丢掉等于没留。
    const idTag = full ? (ou || union) : (ou || union).slice(0, 8)
    return '[点击者 ' + (name || '未署名') + '|' + idTag + ']'
  }

  // ---- approval cards (dsh approval/request -> Feishu card with buttons) -----
  const pendingApprovals = new Map()     // token -> record { bot, chatId, request, settle, timer, cardId }
  // 2026-09-16 用户反馈：3 分钟太短，人常常不在手机前，卡就自动过期被拒了（实测拦掉一条
  // 正常的 git push）。改为 10 分钟；卡片文案由本常量推导，别再写死数字（原来文案里
  // 硬编码了"3 分钟"，改常量不改文案会自相矛盾）。
  const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000
  const APPROVAL_TIMEOUT_MIN = Math.round(APPROVAL_TIMEOUT_MS / 60000)


  function findChatForAgent(agent) {
    if (!agent) return undefined
    const key = String(agent.id || '')
    for (const bot of bots.values()) {
      for (const [chatId, chat] of bot.chats) {
        for (const s of chat.sessions || []) {
          // 2026-10-02 真机诊断（日志：[fs] agent/status skip: no chat owner <session_id>）：
          // 原来**只按活着的 handle 匹配**，而 handle **不落盘** —— HMR 重载/重启一重建插件内存态就丢；
          // 目标轮又不经过消息路径去 resolveAgent 补 handle ⇒ 认不出归属 ⇒ 目标卡被静默跳过。
          // 会话 id 就是 agent id（生产实测两者同为 fs-main-*）且**已落盘**，按它匹配跨重载稳定。
          if (key && String(s.id) === key) return { bot, chatId }
          if (s.handle && s.handle.agent === agent) return { bot, chatId }
        }
      }
    }
    return undefined
  }

  // Look up which bot owns a chat id (for replying from card-action callbacks
  // where we only know open_chat_id, e.g. stale question-card taps).
  function findBotForChat(chatId) {
    if (!chatId) return undefined
    for (const bot of bots.values()) {
      if (bot.chats && bot.chats.has(chatId)) return bot
    }
    // Fall back to the bot that most recently heard from this chat.
    for (const bot of bots.values()) {
      if (bot.lastChatId === chatId) return bot
    }
    return undefined
  }

  // J（2026-10-03 维护者）：「审批卡它是一个**特殊的存在**，点了以后**不应该把旧的内容清掉**，
  //   就应该把**两个按钮那个位置**变成"你已经审批过了"」。
  // ⇒ 所有审批类卡片点完之后：**正文原样保留**，只把 `action` 那一行换成状态行。
  //   （旧实现两处都不对：计划/工具审批卡**直接撤回消息**；审批单卡**整卡重建成两行回执**。）
  function settledActionElements(elements, statusLine) {
    const out = (Array.isArray(elements) ? elements : []).map((el) => (el && typeof el === 'object' ? { ...el } : el))
    const line = { tag: 'markdown', content: String(statusLine || '') }
    // 判据要兼容**三种**动作行写法（本仓历史上都出现过）：
    //   · `tag:'action'`（+actions[]）· `tag:'column_set'`（列里装 button）· 单个 button / interactive_container
    const isActionRow = (el) => {
      if (!el || typeof el !== 'object') return false
      if (el.tag === 'action' || el.tag === 'button' || el.tag === 'interactive_container') return true
      if (el.tag === 'column_set' && Array.isArray(el.columns)) {
        return el.columns.some((c) => Array.isArray(c && c.elements)
          && c.elements.some((e) => e && (e.tag === 'button' || e.tag === 'interactive_container')))
      }
      return false
    }
    for (let i = out.length - 1; i >= 0; i--) {
      if (isActionRow(out[i])) {
        out[i] = line
        return out
      }
    }
    out.push(line)
    return out
  }
  function settledStamp() {
    try {
      return new Date().toLocaleString('zh-CN', { hour12: false })
    } catch { return new Date().toISOString() }
  }

  function approvalCardPayload(toolName, reason, token) {
    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: { title: { tag: 'plain_text', content: '🔒 需要你的确认' }, template: 'orange' },
      elements: [
          {
            tag: 'div',
            text: {
              tag: 'lark_md',
              content: '**工具**：`' + toolName + '`\n**说明**：' + (reason || '（无说明）')
                + '\n\n是否允许执行（仅本次）？\n⏰ ' + APPROVAL_TIMEOUT_MIN + ' 分钟内未操作将自动拒绝。',
            },
          },
        {
          tag: 'action',
          actions: [
            { tag: 'button', text: { tag: 'plain_text', content: '✅ 允许一次' }, type: 'primary', value: { fs_approval: token, fs_action: 'allow' } },
            { tag: 'button', text: { tag: 'plain_text', content: '❌ 拒绝' }, type: 'danger', value: { fs_approval: token, fs_action: 'reject' } },
          ],
        },
      ],
    }
  }

  function approvalResultCardPayload(toolName, label, originalElements) {
    const status = '**' + String(label) + '**\n_' + settledStamp() + '_'
    if (Array.isArray(originalElements) && originalElements.length) {
      // J：正文留着，只换按钮行（2026-10-03）
      return {
        config: { wide_screen_mode: true, update_multi: true },
        header: { title: { tag: 'plain_text', content: '🔒 需要你的确认' }, template: 'blue' },
        elements: settledActionElements(originalElements, status),
      }
    }
    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: { title: { tag: 'plain_text', content: '🔒 需要你的确认' }, template: 'blue' },
      elements: [
        {
          tag: 'div',
          text: { tag: 'lark_md', content: '**工具**：`' + toolName + '`\n**结果**：' + label },
        },
      ],
    }
  }

  // J（2026-10-03 维护者 定稿）：审批卡点完**不再撤回消息**、也不再重建卡 ——
  //   就地 PATCH 同一张卡：**正文原样**，只把 action 行换成「你已经审批过了」。
  //   （旧实现是 DELETE 撤回；撤回失败时走的那条"就地更新"分支调的 `updateApprovalCard` **全文件未定义**
  //    ⇒ 真机一旦撤回失败就会抛 ReferenceError、卡停在原样、还留一条 unhandled rejection。）
  async function updateApprovalCard(bot, record, label) {
    if (!record || !record.cardId) return
    try {
      await updateInteractive(bot, record.cardId,
        approvalResultCardPayload(record.request && record.request.toolName, label, record.elements))
      console.log('[fs] approval card updated in place: '
        + String((record.request && record.request.toolName) || '') + ' -> ' + String(label))
    } catch (error) {
      // 审查项：就地更新失败时卡上**按钮还在**、但 token 已被 settle 清掉 ⇒ 再点就是
      // "点了没反应"。补一条纯文本回执（与提问卡/审批单卡两条路一致）：总要有人告诉用户"记下了"。
      console.log('[fs] approval card update failed: ' + String(error && error.message || error))
      const chatId = record.chatId || bot.lastChatId || ''
      if (chatId) {
        void sendPlainText(bot, chatId, '✅ 已记录你的审批：' + String(label || '')).catch(() => { })
      }
    }
  }

  async function dismissApprovalCard(bot, record, label) {
    if (!record || !record.cardId) return
    await updateApprovalCard(bot, record, label)
  }

  function askApprovalCard(bot, chatId, request) {
    // 🔒 审批单只在私聊（2026-10-06：「审批单只能私聊，不能发群。这就直接解决了身份的问题了」）：
    //   群里的审批卡＝任何翻到这条消息的人都能点"允许一次"，等于把审批权发给全群。
    //   判据只认入站事件带回来的 `chat_type`（拿不到＝不按会话猜，与两模式那处同源）。
    // 🔴 第二十三轮门槛 MEDIUM#5（核对为真）：原来是**黑名单**（只拒确认过的群）⇒ 类型未知
    //   的会话（kind 没记过/旧状态恢复时没有该字段）会被当成合法私聊，审批卡进群。与本批
    //   `approverChatFor` 的白名单同口径：**只认已确认为 p2p 的会话**（fail-closed）。
    //   第二十七轮 审查项：判据收进唯一入口 `isP2pChat`（本函数是四处消费点之一）。
    if (!isP2pChat(bot, chatId)) {
      console.log('[fs] approval refused (chat not known p2p): kind='
        + String((bot && bot.chatKinds && bot.chatKinds.get(String(chatId))) || '未知')
        + ' tool=' + String(request.toolName) + ' chat=' + String(chatId) + ' ⇒ 审批单只在私聊发')
      void sendPlainText(bot, chatId,
        '⚠️ 这一步需要审批，但**审批单只发在已确认的私聊会话**（群里谁都能点；会话类型没确认过＝不敢发）。请在私聊里继续这个操作。').catch(() => {})
      // 🔴 第三十轮门槛 审查项（核对为真）：这里原来回 'rejected'，与**真人点拒绝**同一个值 ⇒
      //   预执行审批钩子把"没发过卡"误报成"用户在飞书拒绝"（8906 的映射按 'rejected' 判拒绝）。
      //   改用框架词表内的 'unavailable'：dsh-user-approval/lib/index.js 文档口径「an answerer that
      //   cannot produce a decision yields 'unavailable' (fail closed)」——拒绝语义不变（仍不放行），
      //   但审计/回执能分清"渠道不可用（未发卡）"与"用户拒绝"。
      return Promise.resolve('unavailable')
    }
    const token = randomUUID()
    const record = {
      bot, chatId, request,
      settle: undefined, timer: undefined, signalOff: undefined, cardId: undefined,
    }
    return new Promise((resolve) => {
      let settled = false
      const settle = (outcome) => {
        if (settled) return
        settled = true
        if (record.timer) clearTimeout(record.timer)
        if (record.signalOff) record.signalOff()
        pendingApprovals.delete(token)
        resolve(outcome)
      }
      record.settle = settle
      pendingApprovals.set(token, record)
      record.timer = setTimeout(() => {
        console.log('[fs] approval timed out, auto-reject: ' + request.toolName)
        dismissApprovalCard(bot, record, '⏰ 已超时（自动拒绝）')
        settle('rejected')
      }, APPROVAL_TIMEOUT_MS)
      if (request.signal && typeof request.signal.addEventListener === 'function') {
        const onAbort = () => {
          console.log('[fs] approval cancelled (agent aborted): ' + request.toolName)
          settle('cancelled')
        }
        request.signal.addEventListener('abort', onAbort)
        record.signalOff = () => request.signal.removeEventListener('abort', onAbort)
      }
      // J：留一份**原始正文**（点完之后只把 action 行换成状态行，别的原样保留）
      const cardPayload = approvalCardPayload(request.toolName, request.reason, token)
      record.elements = cardPayload.elements
      sendInteractive(bot, chatId, cardPayload)
        .then((msgId) => {
          record.cardId = msgId
          console.log('[fs] approval card sent: ' + request.toolName + ' token=' + tokenDigest(token))
        })
        .catch((error) => {
          console.log('[fs] approval card send failed: ' + String(error && error.message || error))
          // Text fallback (same policy as the streaming card): never silently
          // grant, but tell the user the approval could not be delivered.
          sendPlainText(bot, chatId, '⚠️ 审批卡片发送失败（已自动拒绝该操作）——工具：' + request.toolName)
            .catch(() => {})
          settle('rejected')
        })
    })
  }

  // ==== 0.8.4 A5/A6：能力闸的"申请—批准"通道 ==========================================
  // 当事人没有某能力的有效授权 ⇒ ①当场给一句可见回执（绝不静默吞）②向**审批人私聊**发一张
  // 带有效期三档（今天/1 个月/6 个月）的申请卡；批了才**入表**，表就是那把开关。
  // 审批卡只走私聊（与 B1 同一条边界：群里的卡谁翻到都能点＝把审批权发给全群）。
  const CAP_REQUEST_TIMEOUT_MS = 30 * 60 * 1000
  const pendingCapRequests = new Map()   // token -> record { bot, capability, person, requesterChatId, cardId, timer }

  // 审批人在哪：只认「本 bot 已经记得的**私聊**会话」里 open_id 等于审批人的那一条。
  // 没聊过 ⇒ 找不到会话，发不出去（`sendInteractive` 只吃 chat_id，不能凭 open_id 发）。
  function approverChatFor(bot) {
    const cfg = (bot && bot.cfg) || {}
    const want = String(cfg.capabilityApproverOpenId || cfg.ownerOpenId || '')
    if (!want || !bot.chatPeers) return ''
    for (const [chatId, ou] of bot.chatPeers) {
      if (ou !== want) continue
      // 🔴 第二十二轮门槛 MEDIUM#5（核对为真）：判据必须是**白名单**不是黑名单 ——
      //   原来只排 `kind==='group'`，kind 未知（会话从没带 chat_type 入站过）的会话会被当私聊，
      //   审批卡（申请人＋能力＋批准按钮）就可能整张发进群，正撞 B1「审批只私聊」的裁决反面。
      if (!isP2pChat(bot, chatId)) continue   // 第二十七轮 审查项：同走唯一入口
      return chatId
    }
    return ''
  }
  function approverOpenId(bot) {
    const cfg = (bot && bot.cfg) || {}
    return String(cfg.capabilityApproverOpenId || cfg.ownerOpenId || '')
  }

  // 记住「这条会话最近一次是谁在说话」——审批卡只能发到**会话**（`sendInteractive` 吃 chat_id，
  // 不能凭 open_id 发），所以要先有一条他私聊过本 bot 的记录才找得到那条会话。
  // 只记 open_id（服务端事件自带，伪造不了），不记名字。
  function noteChatPeer(bot, chatId, evt) {
    if (!bot || !chatId || !evt) return
    const sid = evt.sender && evt.sender.sender_id
    const ou = sid && sid.open_id
    if (!ou) return
    if (!bot.chatPeers) bot.chatPeers = new Map()
    const peerKey = String(chatId)
    const prevOu = bot.chatPeers.get(peerKey)
    bot.chatPeers.set(peerKey, String(ou))
    // C7（内部记录）：同一条入站事件也带 union_id（跨应用稳定值）——命令路径按人认名时
    //   `rosterNameFor(bot, ou, '')` 只有 people.views[本 bot 视角] 一条命中路径，员工在
    //   别的 bot 视角发的 ou 就查不到 ⇒ 名字退化成"未署名"（纯显示降级）。补记 union 作第二条腿。
    // 🔴 第二十二轮门槛 MEDIUM#3（核对为真）：union 腿必须与 ou 腿**成对写**（无值写空串）。
    //   原来只在有 union_id 时写 ⇒ 同会话后来者不带 union_id 时，`chatPeers` 换到新发言人、
    //   `chatPeerUnions` 还留着**上一个人**的 union ⇒ 命令路径拼出的 person 混两个人，
    //   而 grantMatchesPerson 优先比 union ⇒ 会用前一个人的授权判后一个人的请求。
    const un = sid && sid.union_id
    if (!bot.chatPeerUnions) bot.chatPeerUnions = new Map()
    const prevUn = bot.chatPeerUnions.get(peerKey)
    bot.chatPeerUnions.set(peerKey, String(un || ''))
    // 🔴 第四十四轮 MEDIUM#4（核对为真）：peer 只在内存更新、`persistChats` 不在这条入站
    //   常规路径上 ⇒ 「重启后找不到审批人私聊」的契约对**已存在会话**不成立（state 文件
    //   里始终没有 peer 字段，approverChatFor 重启后返回空串、审批卡发不出去）。
    //   修法：值**真的变了**（首次观测/换发言人）才落盘 —— 同会话同人发消息不重复写文件，
    //   无需节流；会话尚未建立时这次 flush 只刷别的 chat，本 chat 由建会话路径的
    //   persistChats 带上 peer（届时 map 里已有值）。
    if (prevOu !== String(ou) || prevUn !== String(un || '')) {
      // 🔴 第四十七轮 审查项（核对为真）：persistChats 是**同步全量写盘**——群里发言人交替
      //   ⇒ 旧写法每条消息一次阻塞写。按消费方分档：p2p 是审批人契约（approverChatFor）的
      //   消费侧，必须即时落盘；群侧 peer/union 只服务 C7 重启后显示名（越早越好、非硬契约），
      //   合并成旗标由既有节拍**一拍一次**统一刷（正确性不变，写盘次数封顶）。
      if (isP2pChat(bot, peerKey)) {
        try {
          persistChats(bot, bot.chats)
        } catch (error) {
          console.log('[fs] peer flush failed: ' + String(error && error.message || error))
        }
      } else {
        bot.peerFlushPending = true
      }
    }
  }

  // 🔴 第四十九轮 LOW（index.js:10395，核对为真）：群侧 peer 合并落盘的**消费方必须有两个**——
  //   周期节拍（正常路径）与生命周期清理（热重载/停机）。原来只有前者 ⇒ 最后一次节拍之后、
  //   dispose 之前换的发言人会被静默丢弃（`peerFlushPending` 挂在被丢弃的 bot 对象上），
  //   C7 重启后显示名就停在旧人。清理里补一刷，写盘失败按节拍同口径留痕、不阻塞停机。
  // 🔴 第五十轮 审查项（核对为真）：旗标**只在写成功之后**才清——原来先清后写，写盘一抛就
  //   "旗标已落、盘上没变"，节拍路径还有下一拍可补，停机路径没有下一拍＝那份 peer 永久丢，
  //   与上面立的契约正相反。留着的代价是"写盘恒失败时每拍重刷一次并刷日志"，这是
  //   宁可吵、不可默默丢（与 persistChats 失败必须留痕的既有口径同源）。
  function flushPendingPeerChanges() {
    for (const bot of bots.values()) {
      if (!bot.peerFlushPending || !bot.chats) continue
      try {
        persistChats(bot, bot.chats)
        bot.peerFlushPending = false
      } catch (error) {
        console.log('[fs] peer coalesced flush failed: ' + String(error && error.message || error))
      }
    }
  }

  function capRequestCardPayload(person, capability, requesterLabel, token) {
    const label = CAPABILITY_LABELS[capability] || String(capability)
    const who = String(person.name || (person.open_id || '').slice(0, 12) + '…')
    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: { title: { tag: 'plain_text', content: '🔑 能力审批申请' }, template: 'orange' },
      elements: [
        {
          tag: 'div',
          text: {
            tag: 'lark_md',
            content: '**申请人**：' + who + '\n**能力**：' + label + '（`' + capability + '）'
              + (requesterLabel ? '\n**在哪要用的**：' + requesterLabel : '')
              + '\n\n点下面任一档＝批准该能力并**写入审批表**（到期自动失效，需要重新申请）。\n⏰ '
              + Math.round(CAP_REQUEST_TIMEOUT_MS / 60000) + ' 分钟内未操作自动拒绝。',
          },
        },
        {
          tag: 'action',
          actions: GRANT_TERM_KEYS.map((term, i) => ({
            tag: 'button',
            text: { tag: 'plain_text', content: '✅ 批准：' + GRANT_TERMS[term] },
            type: i === 0 ? 'primary' : 'default',
            value: { fs_cap_grant: token, fs_cap_action: term },
          })).concat([{
            tag: 'button',
            text: { tag: 'plain_text', content: '❌ 拒绝' },
            type: 'danger',
            value: { fs_cap_grant: token, fs_cap_action: 'deny' },
          }]),
        },
      ],
    }
  }
  function capResultCardPayload(person, capability, statusLine) {
    const label = CAPABILITY_LABELS[capability] || String(capability)
    // 🔴 第二十九轮门槛 审查项（核对为真）：`person` 此前是**收了不渲染**的死参数——
    //   审批人连办几单分不清这张结果卡对应谁的申请；申请卡打了**申请人**，两张卡同口径
    //   （截断规则照抄申请卡：名字优先，ou_ 只上前 12 位）。
    const who = String((person && person.name)
      || ((person && person.open_id ? String(person.open_id).slice(0, 12) : '') + '…'))
    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: { title: { tag: 'plain_text', content: '🔑 能力审批申请' }, template: 'blue' },
      elements: [{
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: '**申请人**：' + who + '\n**能力**：' + label + '（`' + capability + '）\n**结果**：'
            + statusLine + '\n_' + settledStamp() + '_',
        },
      }],
    }
  }

  // 把一次批准写进表（read-modify-write 在 `writeGrants` 里做）。返回行或 null。
  function recordCapabilityGrant(bot, record, term) {
    const now = Date.now()
    const row = {
      id: randomUUID(),
      capability: String(record.capability),
      open_id: String(record.person.open_id || ''),
      union_id: String(record.person.union_id || ''),
      name: String(record.person.name || ''),
      app_id: String((bot && bot.cfg && bot.cfg.appId) || ''),
      requester_chat_id: String(record.requesterChatId || ''),
      term: String(term),
      granted_at: new Date(now).toISOString(),
      expires_at: grantExpiryIso(term, now),
      granted_by: String(record.approverOpenId || ''),
    }
    // 🔴 第三十二轮门槛 MEDIUM#1（核对为真）：同 sweep——读失败时 rows 是**假的空表**，
    //   push 后整表回写＝只留这一行、抹掉全部历史授权。中止入库，批卡侧给可见失败。
    const { rows, readFailed } = loadGrants()
    if (readFailed) {
      console.log('[fs] capability grant NOT recorded：授权表读失败 ⇒ 拒绝整表回写（防一次瞬时错误清空全表）cap='
        + row.capability + ' person=' + String(row.open_id || row.union_id || '').slice(0, 20))
      return null
    }
    rows.push(row)
    if (!writeGrants(rows).ok) return null
    return row
  }

  // 返回 true＝申请卡**已发出或已在途**（受理成功）；false＝投递不出去。
  // 🔴 第二十二轮门槛 MEDIUM#6/#8（核对为真）：调用方（requireCapability）按这个返回值决定
  //   回执措辞——原来这里发不出去也照发"已发起申请"，用户收到两条互相矛盾的回执。
  // 🔴 同轮 LOW（dedup）：同一人+同一能力重复点指令会在审批人那里叠多张卡，各带各的 30 分钟
  //   定时器，批一张不撤其它 ⇒ 这里改为复用已在途的申请（只把通知落点更新为最新一次请求的会话）。
  function askCapabilityGrant(bot, requesterChatId, person, capability, source) {
    const samePerson = (a, b) => Boolean(a && b && (
      (a.open_id && b.open_id && a.open_id === b.open_id)
      || (a.union_id && b.union_id && a.union_id === b.union_id)))
    for (const rec of pendingCapRequests.values()) {
      if (rec.bot !== bot || rec.capability !== capability) continue
      if (!samePerson(rec.person, person)) continue
      if (requesterChatId) rec.requesterChatId = String(requesterChatId)
      console.log('[fs] capability request already pending ⇒ 复用（不重复发审批卡）: cap=' + capability)
      return true
    }
    const approverChat = approverChatFor(bot)
    if (!approverChat) {
      // 发不出去也要让当事人知道"为什么没下文"，不要让他以为点了没用。
      console.log('[fs] capability request cannot be delivered: no p2p chat on record for approver'
        + ' cap=' + capability)
      sendPlainText(bot, requesterChatId,
        '🔑 已记下你的「' + (CAPABILITY_LABELS[capability] || capability) + '」申请，'
        + '但我这边**还没找到审批人的私聊会话**（审批卡只能走私聊）。'
        + '请让审批人先私聊本 bot 一次，再重发这条指令。').catch(() => {})
      return false
    }
    const token = randomUUID()
    const record = {
      bot, capability, person, requesterChatId,
      approverChat, approverOpenId: approverOpenId(bot),
      cardId: '', timer: undefined,
    }
    record.timer = setTimeout(() => {
      if (!pendingCapRequests.has(token)) return
      pendingCapRequests.delete(token)
      console.log('[fs] capability request timed out: cap=' + capability)
      if (record.cardId) {
        updateInteractive(bot, record.cardId,
          capResultCardPayload(person, capability, '⏰ 已超时（自动拒绝）')).catch(() => {})
      }
      // 🔴 第二十九轮门槛 审查项（核对为真）：超时是全批**唯一没给申请人交代**的出口——
      //   拒绝/批准/投递失败/找不到审批人四条都回了可见回执，唯独这里申请人被告知
      //   "批了我会通知你"后就无限等。同口径补一条超时回执（不作答≠不吭声）。
      if (record.requesterChatId) {
        sendPlainText(bot, record.requesterChatId,
          '⌛ 你的「' + (CAPABILITY_LABELS[capability] || capability)
          + '」申请超时未处理（自动拒绝）。需要的话再发一次指令重新申请。').catch(() => {})
      }
    }, CAP_REQUEST_TIMEOUT_MS)
    pendingCapRequests.set(token, record)
    sendInteractive(bot, approverChat, capRequestCardPayload(person, capability, source, token))
      .then((msgId) => {
        record.cardId = msgId
        console.log('[fs] capability request card sent: cap=' + capability
          + ' to_approver_chat=' + String(approverChat).slice(-8) + ' token=' + tokenDigest(token))
      })
      .catch((error) => {
        if (record.timer) clearTimeout(record.timer)
        pendingCapRequests.delete(token)
        console.log('[fs] capability request card send failed: ' + String(error && error.message || error))
        sendPlainText(bot, requesterChatId,
          '⚠️ 能力申请发不出去（审批卡投递失败），本次按**未批准**处理。').catch(() => {})
      })
    return true
  }

  // 闸口本身：**同步**返回 true＝已拦下（回执与申请卡异步发出），false＝放行。
  // 为什么不做成 async：`fs_plan_goal` 那条点击分支是同步代码，为了一个闸门去重构整段
  // （把同步流改成 IIFE）不值得，而且同步判完立刻返回才是这里要的语义。
  // 🔴 第三十六轮门槛 审查项（核对为真）：`person` 允许传 **getter**——名字解析要读
  //   bot_roster（文件系统 I/O＋查无时一条 roster miss 日志），总闸关的通道原来在
  //   **调用方参数里**就把这些做完了，违反「总闸关＝今日行为一字不差」（本函数 6839 行
  //   口径）。改成总闸判过之后才解析，off 路径零 I/O、零新日志。
  function requireCapability(bot, chatId, person, capability, source) {
    const deny = (receipt) => {
      if (receipt) void sendPlainText(bot, chatId, receipt).catch(() => {})
      return true
    }
    if (!(bot && bot.cfg && bot.cfg.capabilityGuard === true)) return false   // 总闸关＝今日行为
    if (typeof person === 'function') person = person()
    if (CAPABILITY_KEYS.indexOf(capability) < 0) {
      // 未知能力名＝代码写错了；宁可不放行也不给一个"查不到但放行"的口子
      console.log('[fs] capability UNKNOWN key=' + String(capability) + ' ⇒ 按未获授权处理')
      return deny('⚠️ 这一步要查的能力名不在登记表里（桥的内部错误），本次不放行。')
    }
    const now = Date.now()
    const who = String((person && (person.name || person.open_id || person.union_id)) || '')
    if (!person || (!person.open_id && !person.union_id)) {
      // 认不出是谁 ⇒ 拒（fail-closed，与 identityGuard 同口径：宁可拒绝也不放行）
      console.log('[fs] capability DENY(no_identity): cap=' + capability + ' src=' + String(source))
      return deny('🔒 这一步需要能力审批，但我认不出你的身份（事件里没有可用的 open_id），因此不能放行。')
    }
    const { grant, readFailed } = findActiveGrant(person, capability, now)
    if (grant) {
      console.log('[fs] capability OK: cap=' + capability + ' who=' + who.slice(0, 20)
        + ' 到期=' + localTimeOf(grant.expires_at) + ' src=' + String(source))
      return false
    }
    // 🔴 第四十三轮门槛 审查项（核对为真）：表**读不到**≠没批过——不能按"没获批"走发起
    //   申请的老路（那张卡批了也存不进去：recordCapabilityGrant 在 readFailed 时中止入库），
    //   更不能让审批人吃一张注定失败的卡。单立拒因：只喊重试/修表，不发申请。
    if (readFailed) {
      console.log('[fs] capability DENY(table_unreadable): cap=' + capability + ' who=' + who.slice(0, 20)
        + ' src=' + String(source) + ' ⇒ 不发起申请（存不进去的申请卡只会制造第二次"批了没生效"）')
      return deny('🔒 能力登记表此刻**读不出来**（I/O 或格式错误），按未获授权处理但不发起申请——'
        + '稍后重试；持续如此请管理员检查 capability_grants.json。')
    }
    sweepExpiredGrants(now)
    console.log('[fs] capability DENY(no_grant): cap=' + capability + ' who=' + who.slice(0, 20)
      + ' src=' + String(source) + ' ⇒ 向审批人发起申请')
    // 🔴 第二十二轮门槛 MEDIUM#8（核对为真）：回执必须反映**真实投递结果**——
    //   askCapabilityGrant 投不出去时自己已发过解释性回执，这里不能再谎报"已发起申请"。
    const delivered = askCapabilityGrant(bot, chatId, person, capability, source)
    if (!delivered) return true
    // 🔴 第二十五轮门槛 MEDIUM#2（核对为真）：**同步回执不许承诺"已发给审批人"**——
    //   卡片投递是异步的，sendInteractive 失败时 catch 会再发一条"发不出去"，两条并排＝自相矛盾
    //   （上一轮只修了同步的"找不到审批人"支路，异步支路漏了）。"申请已受理"不承诺送达；
    //   **成功侧不发追加回执**（第二十七轮 审查项 判决：审查核实 .then 实际只落日志、
    //   旧注释却许诺"补一条已发到审批人私聊"——按现状修注释。不加回执：再发一条会让申请人
    //   连着吃「受理回执＋送达回执＋批准通知」三条，噪音大于价值；失败侧 catch 已有
    //   "发不出去"可见兜底，语义闭环在"批了我会通知你"上）。
    return deny('🔒 「' + (CAPABILITY_LABELS[capability] || capability) + '」这个能力你还没有获批。'
      + '已受理你的申请并转交审批（批准时当场选有效期：今天/1 个月/6 个月），批了我会通知你。')
  }

  // 审批卡点击：点的人必须是**审批人本人**（私聊 + open_id 相等），否则不作答。
  function handleCapabilityGrantClick(value, data, evtBot, evtChatId) {
    const token = value.fs_cap_grant
    const record = pendingCapRequests.get(token)
    if (!record) {
      console.log('[fs] capability click ignored (no pending request for token): ' + tokenDigest(token))
      // 🔴 第二十六轮门槛 审查项（核对为真）：失效卡的点击不许**只留日志**——30 分钟超时清理
      //   只在 PATCH 成功时才把卡改灰，PATCH 失败 ⇒ 卡还在、记录已没，审批人点「批准」
      //   毫无反应。与 fs_question/fs_plan_goal 同一口径：给点击者可见回执（不作答≠不吭声）。
      if (evtBot && evtChatId) {
        sendPlainText(evtBot, evtChatId,
          '⚠️ 这张能力审批卡已失效（已处理或已超时）。需要的话让本人重发一次指令，我会重新发起申请。').catch(() => {})
      }
      return true
    }
    const clicker = personFromOperator(evtBot || record.bot, data)
    const want = String(record.approverOpenId || '')
    // 审批人身份只认配置里写的那个 open_id（本应用视角值）——配置没写＝谁都不认（fail-closed）。
    const isApprover = Boolean(want && clicker.open_id && clicker.open_id === want)
    if (!isApprover) {
      // 转发的卡/群里点的/别人点的 —— 一律不作答（作答＝把审批权送给点击的人）
      console.log('[fs] capability click NOT the approver: click='
        + String(clicker.open_id || '').slice(0, 12) + '… ⇒ 不作答')
      if (evtBot && evtChatId) {
        sendPlainText(evtBot, evtChatId,
          '⚠️ 这张能力审批卡不是发给你本人的，点了不作答。').catch(() => {})
      }
      return true
    }
    if (record.approverChat && evtChatId && evtChatId !== record.approverChat) {
      console.log('[fs] capability click outside approver chat ⇒ 不作答')
      // 🔴 第二十八轮门槛 审查项（核对为真）：能走到这里说明点击者**就是**审批人本人
      //   （卡被转发到别的会话）——兄弟分支全给可见回执，唯独这条静默吞。不作答≠不吭声。
      if (evtBot || record.bot) {
        sendPlainText(evtBot || record.bot, evtChatId,
          '⚠️ 这张能力审批卡要在它原本的会话里点才作答（转发/换会话的点击不作答）。').catch(() => {})
      }
      return true
    }
    const action = String(value.fs_cap_action || '')
    // 🔴 第二十二轮门槛 审查项（核对为真）：原来先删记录再校验 action ⇒ 不认识的动作
    //   会让卡片永久停在 pending（记录已没了下文，再点只会"no pending request"）。
    //   把校验提到删除之前：不认识的动作＝不作答也不销账，30 分钟超时兜底照常生效。
    if (action !== 'deny' && GRANT_TERM_KEYS.indexOf(action) < 0) {
      console.log('[fs] capability click with unknown action: ' + action)
      return true
    }
    pendingCapRequests.delete(token)
    if (record.timer) clearTimeout(record.timer)
    const bot = evtBot || record.bot
    const finish = (statusLine, patched) => {
      // 🔴 第四十三轮门槛 审查项（核对为真）：PATCH 失败原来**只打一行日志**——此时记录已删、
      //   批准其实已生效，审批人再点只会走 no pending 支路，这一次点击表现为「点了没反应」；
      //   与同文件兄弟站点（updateApprovalCard、fs_question、/model 点击）「改不动就退回纯文本」
      //   一律口径不一致，也违反本批「不作答≠不吭声」。补同款降级。
      if (record.cardId) {
        updateInteractive(bot, record.cardId, patched).catch((error) => {
          console.log('[fs] capability card patch failed: ' + String(error && error.message || error))
          sendPlainText(bot, record.approverChat, statusLine).catch(() => {})
        })
      }
      else sendPlainText(bot, record.approverChat, statusLine).catch(() => {})
    }
    if (action === 'deny') {
      console.log('[fs] capability denied by approver: cap=' + record.capability)
      finish('❌ 已拒绝', capResultCardPayload(record.person, record.capability, '❌ 审批人已拒绝'))
      if (record.requesterChatId) {
        sendPlainText(bot, record.requesterChatId,
          '🚫 你的「' + (CAPABILITY_LABELS[record.capability] || record.capability)
          + '」申请已被拒绝。需要的话再发一次指令重新申请。').catch(() => {})
      }
      return true
    }
    const row = recordCapabilityGrant(bot, record, action)
    if (!row) {
      // 写表失败 ⇒ 明确告诉审批人"没落成"，不能让他以为点了就生效（0.8.3 缺陷 A 的同形状）
      finish('⚠️ 批准未落表（写入失败，见日志）',
        capResultCardPayload(record.person, record.capability, '⚠️ 批准未落表（写入失败）'))
      return true
    }
    console.log('[fs] capability granted: cap=' + row.capability + ' who=' + (row.name || row.open_id).slice(0, 20)
      + ' term=' + row.term + ' 到期=' + localTimeOf(row.expires_at))
    finish('✅ 已批准', capResultCardPayload(record.person, record.capability,
      '✅ 已批准「' + (CAPABILITY_LABELS[row.capability] || row.capability) + '」，有效期至 '
      + localTimeOf(row.expires_at)))
    if (record.requesterChatId) {
      sendPlainText(bot, record.requesterChatId,
        '✅ 你的「' + (CAPABILITY_LABELS[row.capability] || row.capability) + '」已获批，'
        + '有效期至 ' + localTimeOf(row.expires_at) + '。现在重发一次指令就能用了。').catch(() => {})
    }
    return true
  }

  function handleApprovalRequest(request, next, hop) {
    const agentId = request && request.agent ? request.agent.id : '?'
    console.log('[fs] approval/request[' + hop + '] received: tool=' + (request && request.toolName)
      + ' agent=' + agentId + ' callId=' + (request && request.callId || 'none')
      + ' reason=' + String((request && request.reason) || '').slice(0, 140))
    const owner = findChatForAgent(request.agent)
    if (!owner) {
      console.log('[fs] approval/request[' + hop + ']: no chat owner for agent ' + agentId + ', delegating')
      return next()
    }
    console.log('[fs] approval/request[' + hop + ']: owner found, asking via card')
    return askApprovalCard(owner.bot, owner.chatId, request)
  }

  // 每个飞书 agent 只挂一次；WeakSet 随 agent 回收失效，不泄漏、不需手工注销。
  const approvalBoundAgents = new WeakSet()
  function bindFeishuAgentApproval(agent) {
    if (!agent || typeof agent !== 'object') return
    if (approvalBoundAgents.has(agent)) return
    const scope = agent.ctx
    if (!scope || typeof scope.on !== 'function') return
    approvalBoundAgents.add(agent)
    // 2026-10-02 代码审查 high#1：**必须**留住 disposer —— agent.ctx 活得比插件代际长，
    // 不注销就是每次热重载都往同一个 agent 上再叠一条（老闭包钉住整代插件状态，
    // 且瀑布流里最早的监听先被调用 ⇒ 可能是上一代在应答）。注销点见 ctx.effect。
    // cordis 的 `Scope#on` **确实返回 disposer**（`@deepseek-ai/cordis/lib/index.js:371` 的 JSDoc：
    // "@returns a disposer removing the listener; `true` if it was still registered"）⇒ 这不是猜的 API。
    // 但**取不到时必须喊出来**（2026-10-02 审查项）：一旦上游改了返回值，
    // 监听会在每一代静默叠加，而日志里一个字都没有 —— 那样这条修复就成了"沉默的空操作"。
    const off = scope.on('approval/request', (request, next) => handleApprovalRequest(request, next, 'agent-scope'))
    if (typeof off === 'function') agentScopeDisposers.push(off)
    else console.log('[fs] approval/request: ⚠️ agent 作用域 disposer 不可用（监听可能跨代叠加）')
    console.log('[fs] approval/request: bound to agent scope for ' + agent.id)
  }

  ctx.on('approval/request', (request, next) => handleApprovalRequest(request, next, 'root'))

  // ---- 审批服务直连：绕开 GUI 桥接的抢答（2026-10-02，维护者 报障后定）------------------
  // 现象：维护者 把权限改成 workspace-write + ask 后，越权请求**只弹电脑、飞书收不到卡**。
  // 取证（都可复现）：
  //   · 本会话日志里策略确实是 `ask`（`approval/policy` seq=3017），**不是 never 短路**；
  //   · 升级 0.2 之后 `[fs] approval/request received` 出现 **0 次**（0.1.x 时代有 70 次）；
  //   · 根级挂过、agent scope 也挂过（`bound to agent scope for …` 有行），**都没轮到**；
  //   · 维护者 明确确认：那两次越权请求他都是**在电脑上**看到的。
  // 原因：dsh-api-remotes 的 forwarded waterfall（lib/index.js:215-232）在根级**更早注册**，
  //   只要浏览器端连着就把请求收进队列交给 GUI 客户端，**只有远端不接才 next()**
  //   ⇒ 插件监听永远排在它后面（0.2 新增的转发是这次倒退的来源）。
  // 破法（不改 harness 一行）：工具取审批服务是**按对象**取的 ——
  //   `dsh-tool-pwsh/lib/index.js:341`、`dsh-tool-bash`、`dsh-tool-fs` 都是
  //   `approver: ctx.get("approval")` ⇒ 把这个服务实例的 `decide` 包一层就够了。
  //   **只包 `decide`**（政策判定 + 征求答案那一步）；`request()` 原样保留 ——
  //   它负责写 `approval/asked` / `approval/decided` 审计对，绝不能绕过。
  //   重载安全：包装只装一次，`decide` 这个 relay 每次 apply 都被重新赋值，
  //   因此 HMR 后不会指向上一代插件的旧状态。
  // 关键约束：非飞书会话（GUI / 子代理）一律 return null 交回原逻辑，绝不吞别人的审批。
  const FS_APPROVAL_BRIDGE = globalThis.__fsApprovalBridge
    || (globalThis.__fsApprovalBridge = { decide: null, original: null, service: null })

  // 判断"这个方法是不是本桥包出来的"（2026-10-02 真机取证后补）：
  // 判据**不能落在对象身份上** —— 实测每次热重载 `ctx.get('approval')` 都给出**新的代理对象**
  // （日志里 `实例已更换，重新包装 decide()` 每代都打一次），而属性写入落到**同一个底层服务**上。
  // 若照"身份不同就重包"办，`original` 会指向上一代自己那个 wrapper，**每代再叠一层**
  // （层数＝热重载次数；非飞书审批要逐层下沉，且最老那层理论上仍可能应答 —— 正是 high#1 的同类隐患）。
  // ⇒ 三重判据：① 我们打的标记 ② 就是我们上一次装的那个函数 ③ 兜底看函数源码里的标识符
  //   （③ 只为认领**加标记之前**那几代已经装进去的旧包装层，认出来就补标记、绝不再包）。
  function isOurApprovalWrapper(fn) {
    if (typeof fn !== 'function') return false
    if (fn.__fsApprovalBridgeWrapped) return true
    if (FS_APPROVAL_BRIDGE.wrapper && fn === FS_APPROVAL_BRIDGE.wrapper) return true
    try { return /FS_APPROVAL_BRIDGE/.test(Function.prototype.toString.call(fn)) } catch { return false }
  }

  function installApprovalBridge() {
    const approval = ctx.get('approval')
    if (!approval || typeof approval.decide !== 'function') return false
    const current = approval.decide
    // ① 已经包过了（同一个底层服务，只是代理对象又换了新的）⇒ 只刷新指向，**绝不叠第二层**。
    if (isOurApprovalWrapper(current)) {
      try { current.__fsApprovalBridgeWrapped = true } catch { }
      FS_APPROVAL_BRIDGE.service = approval
      return true
    }
    // ② 真换了一个**没被包过的**实例（审批插件重载/升级）⇒ 依实例重包（审查项 原意）。
    if (FS_APPROVAL_BRIDGE.original) console.log('[fs] approval[service]: 发现未被包装的实例，重包 decide()')
    FS_APPROVAL_BRIDGE.service = approval
    FS_APPROVAL_BRIDGE.original = current.bind(approval)
    const wrapper = function (req, session) {
      const relay = FS_APPROVAL_BRIDGE.decide
      if (typeof relay === 'function') {
        let out
        try { out = relay(req, session) } catch (error) {
          console.log('[fs] approval[service] relay error, delegating: ' + String(error && error.message || error))
          out = null
        }
        if (out) return out
      }
      return FS_APPROVAL_BRIDGE.original(req, session)
    }
    wrapper.__fsApprovalBridgeWrapped = true
    FS_APPROVAL_BRIDGE.wrapper = wrapper
    approval.decide = wrapper
    console.log('[fs] approval[service]: decide() wrapped for Feishu（只包一层）')
    return true
  }

  FS_APPROVAL_BRIDGE.decide = (req, session) => {
    if (!APPROVAL_ON_FEISHU) return null
    const agent = req && req.agent
    if (!agent) return null
    try {
      const service = FS_APPROVAL_BRIDGE.service
      // 策略 = never 时交回原逻辑（它会直接返回 rejected）—— 不替 harness 改语义。
      if (service && typeof service.effectivePolicy === 'function'
        && service.effectivePolicy(session) === 'never') return null
    } catch { }
    if (req.signal && req.signal.aborted) return Promise.resolve('cancelled')
    const owner = findChatForAgent(agent)
    if (!owner) return null                            // GUI / 子代理：交回原链路
    console.log('[fs] approval[service] asking on Feishu: tool=' + req.toolName
      + ' agent=' + agent.id + ' reason=' + String(req.reason || '').slice(0, 140))
    return askApprovalCard(owner.bot, owner.chatId, req)
  }

  installApprovalBridge()

  // ---- 审批前置拦截：把"审计类 ask"搬到飞书（2026-09-16 经评审确定）--------------------
  // 为什么要自己拦：审计插件返回 {kind:"ask"} 后，主程序走它自己的 `ctx.approval`
  // （PC 一次性提示），**绕开**我们已有的 `approval/request` 卡片链路 —— 实机日志已验证：
  // 5 次 `sentinel: ask`（01:49 / 05:50 / 05:55 / 05:56×2）**没有一次**走到 approval/request，
  // 所以飞书上根本收不到卡，维护者 只能在电脑上点。
  // 修法：在**更前面的** `tools/pre-execute` 自己拦 —— 发飞书卡、等点击、再决定放行/拦截。
  // 这样 `ctx.approval` 根本不会被触发，审批只出现在飞书。
  // 开关（2026-10-02 **维护者 改口径**）：原话「手机上得要能审批才行，**不可以关了**」
  // ⇒ **默认开启**。显式关闭：设 DSH_FEISHU_APPROVAL=0（或 false/off/no）。
  // 旧口径（2026-09-16「他给的是 danger-full-access，审批不该由插件再加一道，
  // 默认关闭」）已按 A20-⑤ 作废：现在默认值为 on，且不再依赖环境变量。
  const APPROVAL_ON_FEISHU = !/^(0|false|off|no)$/i.test(String(process.env.DSH_FEISHU_APPROVAL ?? '1').trim())
  // 需要确认的两类（**故意收窄**：只拦"外发数据"和"工作区外写入"，避免把常用操作都拦下来）
  //
  // 2026-09-16 收窄（经评审确定）：原正则尾部的 `nc ` 是**两个字母加一个空格**，
  // 太短，极易在多行命令拼接后误命中，把纯读操作判成"联网/外发命令"并弹审批卡；
  // 维护者 未及时点 → 命令直接被拒（实测白费一轮排查）。
  // 现处理：
  //   ① 所有词都加 `\b` 词边界（避免路径/文件名里出现 ssh、ftp 等子串被误判）；
  //   ② `nc` 要求后接空白 + 短横线（`\bnc\s+-`），即真实的 netcat 调用形式，
  //      纯文本里出现 "nc " 不再触发；
  //   ③ 补上常被忽略的真实外发命令：`socat`、`telnet`、`Test-NetConnection`、`tracert`。
  const EGRESS_CMD_RE = /(\bcurl\b|\bwget\b|\bInvoke-WebRequest\b|\biwr\b|\bncat\b|\bsocat\b|\btelnet\b|\bssh\b|\bscp\b|\bsftp\b|\bftp\b|\bnc\s+-|\bTest-NetConnection\b)/i
  const SHELL_TOOLS = /^(terminal|pwsh|powershell|shell|exec|bash|cmd)$/i
  const WRITE_TOOLS = /^(write|write_file|patch|edit|edit_file|apply_patch)$/i
  let lastChat = null          // { bot, chatId }：最近收到消息的会话，用于兜底定位

  function normPath(v) {
    return String(v || '').split(String.fromCharCode(92)).join('/').toLowerCase()
  }
  function workspaceOf(bot) {
    return normPath(bot && (bot.workspace || (bot.config && bot.config.workspace) || ''))
  }
  // 返回"需要确认的理由"，null = 放行
  function approvalReasonFor(exec, bot) {
    const name = String((exec && exec.name) || '')
    const args = (exec && (exec.arguments || exec.args)) || {}
    if (SHELL_TOOLS.test(name)) {
      const cmd = String(args.command || args.cmd || '')
      // 只测**命令主体**：砍掉 '#' 之后的注释（PowerShell 注释里提到 curl 也拦 = 误报，
      // 2026-09-16 实测被拦过一条 `Write-Output ... # 旧正则会拦这条`）
      const body = String(cmd).split('#')[0]
      if (body && EGRESS_CMD_RE.test(body)) return '联网/外发命令：' + body.split(' ').filter(Boolean).join(' ').slice(0, 140)
      return null
    }
    if (WRITE_TOOLS.test(name)) {
      const target = String(args.path || args.file_path || args.filename || '')
      const ws = workspaceOf(bot)
      if (target && ws && !normPath(target).startsWith(ws)) return '工作区外写入：' + target.slice(0, 160)
      return null
    }
    return null
  }
  function ownerForExec(exec) {
    const agent = exec && exec.agent
    if (agent) {
      const hit = findChatForAgent(agent)
      if (hit) return hit
    }
    return lastChat                      // 兜底：最近活跃会话（拿不到 agent 时）
  }
  // 读取该 agent **本会话当前**的沙箱档位（dsh-sandbox-policy 的服务 API）。
  // 用途：判断"用户是不是已经授了全权" —— 是的话插件就不该再加一道审批。
  function currentSandboxMode(agent) {
    try {
      const sp = ctx.get('sandboxPolicy')
      if (!sp || typeof sp.resolve !== 'function') return undefined
      const session = agent && agent.session
      const policy = sp.resolve(session === undefined ? {} : { session })
      return policy && policy.mode
    } catch { return undefined }
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    const pass = () => (typeof next === 'function' ? next() : undefined)
    // 2026-10-02：审批服务可能在本插件 apply 之后才就绪 ⇒ 每次执行工具前补装一次（幂等）。
    installApprovalBridge()
    // 2026-10-02：**最关键的一处挂载点**。越权升级的审批请求是在**工具执行过程中**
    // 由工具自己发起的（dsh-sandbox 的 approveEscalation → ctx.approval.request），
    // 所以只要在 pre-execute 时把审批水位线挂到该 agent 的 scope 上，
    // 那一次 escalation 就一定落在我们手上（WeakSet 幂等，不会重复挂）。
    bindFeishuAgentApproval(exec && exec.agent)
    if (!APPROVAL_ON_FEISHU) return pass()
    // 🔴 2026-10-02 维护者 质问「为什么推送到仓库要我审批呢？我已经给了全部权限给你了呀」：
    // 这道闸（外发命令 / 工作区外写入）过去**不看会话档位**，于是在 `danger-full-access`
    // （用户已授全权）下也照弹。实证：那次 `git push` 里
    // `$env:GIT_SSH_COMMAND = 'ssh …'` 命中 `\bssh\b` ⇒ 连发两张卡
    // （token `4438db21` / `92b5e4b3`），而 维护者 根本没授权过任何限制。
    // ⇒ **用户已授全权时，插件不再加一道**（恢复 2026-09-16「他给的是完全访问，
    //   审批不该由插件再加一道」的本意）。
    // ⚠️ 真正的"越权升级"审批**不受影响**：那种请求只在会话来**受限**时才产生，
    //    走的是上面的审批服务 `decide()` 直连（`sandbox_permissions` ⇒ 请求升级 ⇒ 弹卡）。
    if (currentSandboxMode(exec && exec.agent) === 'danger-full-access') return pass()
    try {
      const owner = ownerForExec(exec)
      if (!owner) return pass()
      const reason = approvalReasonFor(exec, owner.bot)
      if (!reason) return pass()
      console.log('[fs] approval needed (pre-execute): ' + String(exec && exec.name) + ' — ' + reason)
      const outcome = await askApprovalCard(owner.bot, owner.chatId,
        { toolName: String(exec && exec.name || 'tool'), reason })
      // 注意：askApprovalCard 的返回值是 'allowed-once' / 可能还有 'allowed-always' /
      // 'rejected' / 'cancelled' —— 旧代码写 `=== 'allowed'` **永远不成立**，
      // 导致"你在飞书点了允许，agent 收到的却是拒绝"（2026-09-16 实机日志抓到）。
      // 现在按前缀判定，并把原始值打进日志，便于以后一眼确认。
      const verdict = String(outcome || '')
      if (verdict.indexOf('allowed') === 0) {
        console.log('[fs] approval granted on Feishu (' + verdict + '): ' + String(exec && exec.name))
        return pass()
      }
      console.log('[fs] approval ' + outcome + ' on Feishu — denying: ' + String(exec && exec.name))
      // 🔴 第三十轮门槛 审查项：'unavailable'＝**根本没发卡**（非确认私聊被拒发，上面已自发说明），
      //   不得误报成"用户在飞书拒绝"；真拒绝才是 'rejected'。
      const denyWho = { rejected: '拒绝', unavailable: '的会话不是已确认的私聊（审批单没发出去）' }
      return { kind: 'deny', reason: '用户在飞书' + (denyWho[String(outcome)] || '未在时限内确认') + '：' + reason }
    } catch (error) {
      // 出错一律放行（保持原有行为，绝不因审批自身故障把 agent 卡死）；但记日志
      console.log('[fs] approval hook error (passing through): ' + String(error && error.message || error))
      return pass()
    }
  })

  // ---- 审批单卡（approval form）· 2026-10-03 新增通道 --------------------------------
  // 需求方原话：AI 要发「权限变更审批单」，需要**在飞书里可读、可点**；而 ask_user_question 发出来的
  // 简卡是「一个问题 + 一排无色按钮」，信息全堆成一坨，读不了。
  // 硬要求（逐条落在下面）：**一张卡只装一个人、一件事**；30 分钟超时要**可见地**说明（不静默）；
  // 点击后卡必须变（回执卡），旧卡再点给可见提示而不是静默失败。
  // 与既有三类分派（`fs_switch` / `fs_question` / `fs_approval`）**完全并存** —— 只新增 `fs_form` / `fs_choice`。
  const FORM_TIMEOUT_MIN = 30
  // ⚠️ 两张表都挂 `globalThis`（**跨插件代际**）—— 与 `activeTurns` / `liveCardRegistry` /
  //    `recentTurnCards` 同一套理由：热重载会重建每代的模块状态，而**卡片留在飞书上**。
  //    若只放本代闭包：重载后用户点那张单子 ⇒ 新一代的 handleCardAction 查不到 token ⇒
  //    「这张单已过期」——可他明明刚要处理它（真机里每一次保存都会造成这种窗口）。
  //    挂全局后：点击仍被认出、**真实选择写回卡面**（唯一拿不到的是"上一代那条工具调用的返回值"，
  //    因为那一轮早被重载掐断了）。
  const pendingForms = globalThis.__fsPendingForms || (globalThis.__fsPendingForms = new Map())
  const recentForms = globalThis.__fsRecentForms || (globalThis.__fsRecentForms = new Map())
  // 0.7.22 同类修复：审批单也改成按 **token** 索引（原来按 chatId 单键 ⇒ 同群两 bot、或同一会话
  //   两张单时，后一张 `set` 覆盖前一张的 record ⇒ 先那张单点按钮必判 "record not found"，
  //   用户点了没反应、AI 那头干等到 30 分钟超时）。token 是 randomUUID，本身就是唯一键。
  //   代价是这张表不再天然有界 ⇒ 与 recentQuestions 同一套 TTL + 上限回收。
  function rememberAnsweredForm(token) { rememberBounded(recentForms, token) }
  // 操作按钮（2026-10-03 真机反馈：**只要两个** —— 「✍️ 我要改」已删，有意见直接回消息）。
  const FORM_ACTIONS = [
    { label: '✅ 采纳', choice: '采纳', type: 'primary' },
    { label: '❌ 驳回', choice: '驳回', type: 'danger' },
  ]
  // 变化图标：🔹不变 / 🔸收窄 / 🔷放宽 / ➕新增 / ➖取消（技能那条用 ✅ 表示不变）
  const FORM_CHANGE_ICON = { same: '🔹', narrow: '🔸', expand: '🔷', add: '➕', remove: '➖' }

  function formLineText(item) {
    const it = (item && typeof item === 'object') ? item : { text: item }
    const kind = String(it.change || it.kind || 'same')
    const icon = FORM_CHANGE_ICON[kind] || '🔹'
    return icon + ' ' + String(it.text || it.label || '')
  }

  function formSectionText(title, lines, render) {
    const list = (Array.isArray(lines) ? lines : [])
      .filter((x) => String((x && typeof x === 'object') ? (x.text || x.label || '') : x || '').trim() !== '')
    if (!list.length) return null
    return { title, body: list.map(render).join('\n') }
  }

  /** 审批单卡的版式（需求方给定：卡头蓝 · 双列字段 · ①~⑥ 分区 · 带色操作行）。 */
  function approvalFormCardPayload(form, token) {
    const f = (form && typeof form === 'object') ? form : {}
    const elements = []
    // 字段区（2026-10-03 真机反馈）：
    //   · **短值**（单号 / 置信度…）⇒ `div + fields(is_short:true)` 两列并排，省地方；
    //   · **长值**（变更类型 / 证据来源…）⇒ **单独一行**（挤在框里读不了，需求原文"因为它是长文本，
    //     不要在那个框里面"）。
    //   判定：字段显式给 `short: true/false` 就听它的；没给就按"值是否短且单行"自动判。
    const meta = (Array.isArray(f.meta) ? f.meta : []).filter((p) => p && (p.label || p.value))
    const fieldValue = (p) => String(p && p.value === undefined ? '' : p.value)
    const fieldLabel = (p) => String((p && p.label) || '')
    // 短/长 的判据（维护者 真机例子：`单号=BG-2026-1003-01` 要与「置信度」并排，而
    //   `变更类型=身份标签（数据域收窄）` 要独占一行 —— **按纯长度分不开**（16 字 vs 11 字））：
    //   ① 字段显式给 `short: true/false` ⇒ 听它的；
    //   ② 否则：**含中日韩文字 ⇒ 当长文本**（独占一行）；纯 ASCII/数字且 ≤24 字 ⇒ 短值（两列并排）。
    //      ⇒ 单号/置信度/日期/编号这类天然并排，句子类的中文值天然独占一行。
    const CJK_RE = /[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/
    const isShortField = (p) => {
      if (p && typeof p.short === 'boolean') return p.short
      const v = fieldValue(p)
      if (!v || v.includes('\n')) return false
      if (CJK_RE.test(v)) return false
      return v.length <= 24
    }
    const shortFields = meta.filter(isShortField)
    const longFields = meta.filter((p) => !isShortField(p))
    if (shortFields.length) {
      elements.push({
        tag: 'div',
        fields: shortFields.map((p) => ({
          is_short: true,
          text: { tag: 'lark_md', content: '**' + fieldLabel(p) + '**\n' + fieldValue(p) },
        })),
      })
    }
    for (const p of longFields) {
      elements.push({ tag: 'markdown', content: '**' + fieldLabel(p) + '**\n' + fieldValue(p) })
    }
    // 分区（2026-10-03 泛化）：调用方可以直接给 `sections: [{title, lines}]` 用**任意**审批单，
    // 也可以只用本仓的「身份标签」预设字段（categories/skills/evidence/impact/risk）。
    // 两者都给时以 `sections` 为准；泛化的 title 若没自带序号，自动补 ①~⑩（保持同一种观感）。
    const CIRCLED = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩']
    const generic = (Array.isArray(f.sections) ? f.sections : [])
      .map((s, i) => {
        const rawTitle = String((s && s.title) || '')
        const lines = (Array.isArray(s && s.lines) ? s.lines : []).map((x) => String(x))
        if (!rawTitle && !lines.length) return null
        const title = /^[①-⑩]/.test(rawTitle) ? rawTitle : ((CIRCLED[i] || String(i + 1)) + ' ' + rawTitle).trim()
        return { title, body: lines.join('\n') }
      })
      .filter(Boolean)
    const preset = [
      formSectionText('① 类别 × L 档 变化', f.categories, formLineText),
      formSectionText('② 技能变化', f.skills, formLineText),
      formSectionText('③ 证据（原文）', f.evidence, (s) => '> ' + String(s).split('\n').join('\n> ')),
      formSectionText('④ 影响面（改完他获得什么）', f.impact, (s) => '• ' + String(s)),
      formSectionText('⑤ 不批的后果', f.risk, (s) => '• ' + String(s)),
    ].filter(Boolean)
    const sections = generic.length ? generic : preset
    for (const s of sections) {
      if (elements.length) elements.push({ tag: 'hr' })
      elements.push({ tag: 'markdown', content: '**' + s.title + '**' })
      elements.push({ tag: 'markdown', content: s.body })
    }
    // 操作行（2026-10-03 真机反馈）：**不要「⑥ 操作」这行标题**，按钮也**只留两个** ——
    //   `采纳`(primary 蓝) / `驳回`(danger 红)。「✍️ 我要改」已删（维护者 要提意见直接回消息即可）。
    elements.push({ tag: 'hr' })
    elements.push({
      tag: 'column_set',
      flex_mode: 'bisect',
      columns: FORM_ACTIONS.map((a) => ({
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'center',
        elements: [{
          tag: 'button',
          type: a.type,
          width: 'fill',
          text: { tag: 'plain_text', content: a.label },
          behaviors: [{ type: 'callback', value: { fs_form: token, fs_choice: a.choice } }],
        }],
      })),
    })
    elements.push({
      tag: 'markdown',
      content: '<font color=\'grey\'>⏰ ' + FORM_TIMEOUT_MIN + ' 分钟内未操作将**自动作废**（会在这里说明，不会替你默认通过）。'
        + '一张卡只装一个人、一件事。</font>',
    })
    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        title: { tag: 'plain_text', content: '📋 ' + String(f.title || '审批单') },
        template: 'blue',
      },
      body: { elements },
    }
  }

  /** 点完后的回执卡（就地替换，旧卡不再可点）。 */
  function formResultCardPayload(form, choice, note, originalElements) {
    const f = (form && typeof form === 'object') ? form : {}
    const status = '**✅ 你已经审批过了：' + String(choice) + '**'
      + (note ? '\n' + String(note) : '')
      + '\n_' + settledStamp() + '_'
    const template = choice === '驳回' ? 'red' : (choice === '改' ? 'orange' : 'green')
    // J（2026-10-03 维护者）：「点了以后不应该把旧的内容清掉，就应该把两个按钮那个位置变成
    //   '你已经审批过了'」⇒ 审批单卡**正文（字段区 + ①~⑤ 分区）全部保留**，只换掉 action 行。
    if (Array.isArray(originalElements) && originalElements.length) {
      return {
        schema: '2.0',
        config: { wide_screen_mode: true, update_multi: true },
        header: {
          title: { tag: 'plain_text', content: '📋 ' + String(f.title || '审批单') },
          template,
        },
        body: { elements: settledActionElements(originalElements, status) },
      }
    }
    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        title: { tag: 'plain_text', content: '📋 ' + String(f.title || '审批单') },
        template,
      },
      body: {
        elements: [
          { tag: 'markdown', content: '**已记录你的选择：' + String(choice) + '**' },
          {
            tag: 'markdown',
            content: String(note || (choice === '改'
              ? '请直接把要改的地方回复给我（例如"只加台账回填，别动舆情抓取"）。'
              : '这张单已回执 —— 重复点击不会再生效。')),
          },
        ],
      },
    }
  }

  // 发一张审批单卡并**等他点选**（Promise 模式仿 askUserQuestion；30 分钟定时器）。
  // 超时/中止都**可见**：既把卡改成回执/超时态，也发一条纯文本说明（硬要求：不许静默）。
  function askApprovalForm(bot, chatId, form, signal) {
    // 🔴 第三十三轮门槛 MEDIUM#3（核对为真）：审批单是 `askApprovalCard` 的**兄弟通道**，
    //   维护者 裁决口径「审批单只发在已确认的私聊会话，群里谁都能点」——fs_approval 那条有
    //   isP2pChat 闸，这条一直漏着：群里触发 / 工具指定群 chatId 时整张审批单卡（采纳/驳回）
    //   发进群，任何群成员一点就替会话主人确定。同判据（fail-closed）补闸，且不作答≠不吭声：
    //   给该会话一句可见回执。返回带 refused 标记，工具落点据此给 agent 明确拒绝理由。
    if (!isP2pChat(bot, chatId)) {
      console.log('[fs] approval form refused (chat not known p2p): kind='
        + String((bot && bot.chatKinds && bot.chatKinds.get(String(chatId))) || '未知')
        + ' title=' + String((form && form.title) || '') + ' chat=' + String(chatId)
        + ' ⇒ 审批单只在私聊发')
      void sendPlainText(bot, chatId,
        '⚠️ 有一张审批单「' + String((form && form.title) || '') + '」要发，但**审批单只发在已确认的私聊会话**'
        + '（群里谁翻到都能点＝把审批权发给全群）。请在私聊里继续这个操作。').catch(() => {})
      return Promise.resolve({ choice: '', timedOut: false, refused: 'non-p2p' })
    }
    return new Promise((resolve, reject) => {
      const record = {
        resolve, reject, form, timer: undefined, token: randomUUID(), cardId: undefined, bot, chatId,
      }
      pendingForms.set(record.token, record)
      record.timer = setTimeout(() => {
        if (pendingForms.get(record.token) === record) pendingForms.delete(record.token)
        console.log('[fs] approval form timed out: ' + String((form && form.title) || '') + ' chat=' + chatId)
        if (record.cardId) {
          void updateInteractive(record.bot, record.cardId, formResultCardPayload(form, '（超时未操作）',
            '⏰ 已超过 ' + FORM_TIMEOUT_MIN + ' 分钟未操作，这张单**自动作废**。要办的话请让 AI 重新发一张。',
            record.elements)).catch(() => {})
        }
        void sendPlainText(record.bot, chatId, '⏰ 审批单「' + String((form && form.title) || '') + '」超过 '
          + FORM_TIMEOUT_MIN + ' 分钟未操作，**已自动作废**（没有替你默认通过或驳回）。').catch(() => {})
        resolve({ choice: '', timedOut: true })
      }, FORM_TIMEOUT_MIN * 60 * 1000)
      if (signal && typeof signal.addEventListener === 'function') {
        const onAbort = () => {
          if (pendingForms.get(record.token) === record) pendingForms.delete(record.token)
          clearTimeout(record.timer)
          if (record.cardId) {
            void updateInteractive(record.bot, record.cardId, formResultCardPayload(form, '（已作废）',
              '这一轮已经结束了，这张单作废 —— 要办的话请让 AI 重新发一张。', record.elements)).catch(() => {})
          }
          reject(new Error('approval form aborted'))
        }
        signal.addEventListener('abort', onAbort)
      }
      // J：留一份原始正文（点完/超时/作废都只换 action 行，正文不清）
      const formCard = approvalFormCardPayload(form, record.token)
      record.elements = formCard && formCard.body && formCard.body.elements
      sendInteractive(bot, chatId, formCard)
        .then((msgId) => {
          record.cardId = msgId
          try { rememberMessage(msgId, 'bot 的审批单：' + String((form && form.title) || '')) } catch { }
          console.log('[fs] approval form sent: ' + String((form && form.title) || '')
            + ' token=' + tokenDigest(record.token) + ' msg=' + String(msgId || ''))
        })
        .catch((error) => {
          console.log('[fs] approval form send failed: ' + String(error && error.message || error))
          if (pendingForms.get(record.token) === record) pendingForms.delete(record.token)
          clearTimeout(record.timer)
          reject(new Error('approval form send failed: ' + String(error && error.message || error)))
        })
    })
  }

  // 文字回答后把问题卡**就地改成「✅ 已收到」态**（2026-10-02 实测：原先只有**按钮**路径
  // 会更新卡片，文字回答后卡片原封不动 ⇒ 按钮仍可点、点了报
  // 「question button: record not found for chat …」，用户以为没生效）。

  // ---- 审批单卡工具（`feishu_approval_form`）· 2026-10-03 任务④ 方案 a ----------------
  // AI 显式调它 → 本插件发卡 → **等点击**（最长 30 分钟）→ 把选择当**工具结果**返回给 AI。
  // 目标会话自动取「调用方 agent 所在的飞书会话」（`exec.agent` → `findChatForAgent`）——
  // AI 不用传 chatId；拿不到飞书归属就明确报错，**绝不瞎发到别人的会话**。
  // 规矩：**一张卡只装一个人、一件事**（description 里写给 AI 看）。
  const approvalFormTool = defineTool({
    name: 'feishu_approval_form',
    description: 'Send one "approval form" card to the Feishu chat of the calling agent and WAIT for the human to tap '
      + '采纳 / 驳回; the tapped choice is returned as this tool\'s result. '
      + 'One card = ONE person and ONE matter (never pack several people\'s changes into one card). '
      + 'Layout: short meta fields (单号/置信度…) sit two-per-row, long values (变更类型/证据来源…) each get their own line, '
      + 'then sections ① category × L-level changes ② skill changes ③ evidence quotes ④ impact ⑤ consequence of not approving, '
      + 'then a two-button action row. '
      + 'If nobody taps within 30 minutes the form is voided (and that is said visibly in the chat).',
    parameters: {
      title: { type: 'string', required: true, description: 'Card title incl. the person, e.g. 身份标签变更单 · 曹伟轩' },
      meta: {
        type: 'array',
        description: 'Field pairs (单号 / 变更类型 / 置信度 / 证据来源 …): [{label, value}]. '
          + 'Short ASCII-ish values (单号/置信度/日期…) are laid out two-per-row; CJK sentence-like values '
          + '(变更类型/证据来源…) each get their own full-width line. Set short:true/false to force either way.',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string', required: true },
            value: { type: 'string', required: true },
            short: { type: 'boolean', description: 'optional: force two-per-row (true) or own line (false)' },
          },
          additionalProperties: false,
        },
      },
      categories: {
        type: 'array',
        description: '① category × L-level changes: [{text, change}] with change = same(🔹unchanged) | narrow(🔸narrowed) | expand(🔷widened)',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string', required: true },
            change: { type: 'string', description: 'same | narrow | expand (default same)' },
          },
          additionalProperties: false,
        },
      },
      skills: {
        type: 'array',
        description: '② skill changes: [{text, change}] with change = add(➕) | remove(➖) | same(✅)',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string', required: true },
            change: { type: 'string', description: 'add | remove | same (default same)' },
          },
          additionalProperties: false,
        },
      },
      evidence: {
        type: 'array',
        description: '③ evidence quotes — each item is rendered as a block quote',
        items: { type: 'string' },
      },
      impact: { type: 'array', description: '④ impact — what he gains after the change (one line each)', items: { type: 'string' } },
      risk: { type: 'array', description: '⑤ consequence of NOT approving (one line each)', items: { type: 'string' } },
      preset: {
        type: 'string',
        description: 'Optional preset for the section titles: "identity-tag" (default when the domain fields below are used) '
          + 'or "custom" (use `sections` instead).',
      },
      sections: {
        type: 'array',
        description: 'Generic alternative to the ①~⑤ domain fields: [{title, lines}] — any approval type. '
          + 'Titles get an automatic ①~⑩ prefix when they do not carry one. When given, it replaces the domain sections.',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', required: true },
            lines: { type: 'array', items: { type: 'string' }, required: true },
          },
          additionalProperties: false,
        },
      },
      chatId: { type: 'string', description: 'Optional explicit target chat (oc_...); defaults to the calling agent\'s Feishu chat.' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', required: true },
          choice: { type: 'string', required: true },
          timedOut: { type: 'boolean', required: true },
          cardId: { type: 'string', required: true },
          // P2（0.8.0 互认）：execute() 会返回 clicker，schema 不声明它 ⇒ additionalProperties:false
          //   直接把这一项判成非法输出（严格校验时整条结果被丢）。不声明=契约撒谎。
          clicker: { type: 'string' },
          detail: { type: 'string', required: true },
        },
        additionalProperties: false,
      },
      render: (args, value) => [{
        type: 'text',
        text: 'feishu_approval_form -> ' + JSON.stringify(value),
      }],
    },
    timeoutMs: (FORM_TIMEOUT_MIN + 2) * 60 * 1000,
    async execute(args, exec) {
      const a = (args && typeof args === 'object') ? args : {}
      const owner = findChatForAgent(exec && exec.agent)
      const explicit = typeof a.chatId === 'string' && a.chatId.trim() ? a.chatId.trim() : ''
      const target = explicit || (owner && owner.chatId) || ''
      // bot 解析：**只认"这个会话属于哪个 bot"**（调用方 agent 给的 / 按 chatId 查）。
      // ⚠️ 故意**不**沿用 feishu_send 那条"最近收到消息的 bot"兜底：那条会把非飞书会话
      //    （GUI／子代理）的调用发到**别人的**会话去 —— 审批单是给具体某个人的，
      //    发错人比不发严重得多（需求原文：绝不瞎发到别人的会话）。
      let bot = (owner && owner.bot) || (target ? findBotForChat(target) : undefined)
      if (!bot) {
        // 兜底（严格、不猜）：**只配了一个 bot** 时"发给谁"没有歧义 ⇒ 用它；
        // 多个 bot 而认不出归属 ⇒ 直接拒绝（宁可让 AI 拿到明确失败，也不发错人）。
        // 这一段同时修掉一个真实场景：bot 刚从配置里增删过、`chats` 还没回填的空窗。
        try {
          const list = await readConfig()
          if (Array.isArray(list) && list.length === 1) {
            bot = bots.get(list[0].appId) || { cfg: list[0], lastChatId: '' }
          }
        } catch { /* 读配置失败就走下面的明确报错 */ }
      }
      console.log('[fs] approval form target: agent=' + String((exec && exec.agent && exec.agent.id) || '-')
        + ' owner=' + String((owner && owner.chatId) || '-') + ' explicit=' + String(explicit || '-')
        + ' chat=' + String(target || '-') + ' bot=' + (bot ? String((bot.cfg && bot.cfg.appId) || 'yes') : 'no'))
      if (!target || !bot) {
        return {
          ok: false, choice: '', timedOut: false, cardId: '',
          detail: '这个会话不是飞书会话（或拿不到飞书归属），审批单卡无处可发。'
            + '（chatId=' + String(explicit || '-') + ' bot=' + (bot ? 'yes' : 'no') + '）',
        }
      }
      // 可选通道（2026-10-03）：**默认关** —— 对外发布时"多一个工具、多一种卡"对别人是噪声，
      // 所以配置里没显式打开 `approvalForm` 的 bot 一律拒绝（连卡都不发）。
      // 注意：bot.cfg 由 `ensureHelpers()` 每 10 秒重读一次 ⇒ 改配置**不用重启**就生效。
      if (bot.cfg && bot.cfg.approvalForm !== true) {
        console.log('[fs] approval form refused: bot=' + String((bot.cfg && bot.cfg.appId) || '?')
          + ' approvalForm 未开启')
        return {
          ok: false, choice: '', timedOut: false, cardId: '',
          detail: '这个会话的 bot 没打开审批单通道：在 ~/.dsh-feishucard/feishu.config.json 里给该 bot 加 '
            + '"approvalForm": true（改完 10 秒内自动生效，不用重启）。',
        }
      }
      const form = {
        title: String(a.title || '审批单'),
        meta: a.meta, categories: a.categories, skills: a.skills,
        evidence: a.evidence, impact: a.impact, risk: a.risk,
        preset: a.preset, sections: a.sections,
      }
      try {
        const out = await askApprovalForm(bot, target, form, exec && exec.signal)
        // 🔴 第三十三轮门槛 MEDIUM#3：`askApprovalForm` 入口的 p2p 边界拒发（见该函数注释）
        //   以 `refused:'non-p2p'` 返回——工具必须把"没发卡"如实报给 agent，不许伪装成功。
        if (out && out.refused === 'non-p2p') {
          return {
            ok: false, choice: '', timedOut: false, cardId: '',
            detail: '审批单只发在**已确认的私聊会话**（该会话是群或类型未确认，卡没发出去；'
              + '会话里已给过可见说明）。请让用户在私聊里继续这个操作。',
          }
        }
        const choice = out && out.choice ? String(out.choice) : ''
        return {
          ok: true,
          choice,
          timedOut: Boolean(out && out.timedOut),
          cardId: String((out && out.cardId) || ''),
          // P2（0.8.0 互认）：谁点的这张单，agent 必须能看到（认不出名字也要带 id 前缀）。
          clicker: String((out && out.clicker) || ''),
          detail: choice
            ? '他点了：' + choice + '（卡已就地改成回执卡）'
              + (out && out.clicker ? ' ' + out.clicker : '')
            : '超过 ' + FORM_TIMEOUT_MIN + ' 分钟没操作，这张单已作废（现场有可见说明）。',
        }
      } catch (error) {
        return {
          ok: false, choice: '', timedOut: false, cardId: '',
          detail: String(error && error.message || error),
        }
      }
    },
  })
  // 注册策略（2026-10-03 维护者 定稿 **方案 B**）：**始终注册**这个工具 ——
  // 这样 Agent 能**主动告诉用户**"这里有个审批单通道、要不要开"；"开不开"仍由**用户/配置**决定：
  // 该 bot 没写 `approvalForm: true` 时，调用会被**明确拒绝**，并把"怎么打开"写在返回里（AI 可直接转告）。
  //（0.6.2～0.6.4 是"没开就不注册"＝零噪声，但 Agent 无从提示 ⇒ 维护者 明确切到 B。）
  ctx.effect(() => {
    try {
      const disposer = ctx.tools.register(approvalFormTool)
      console.log('[fs] approval form tool registered（方案 B：始终注册；是否可用按各 bot 的 approvalForm 判定）')
      return () => { try { if (typeof disposer === 'function') disposer() } catch { /* 卸载失败不影响别的 */ } }
    } catch (error) {
      console.log('[fs] approval form tool registration failed: ' + String(error && error.message || error))
      return () => { }
    }
  })

  return {
    findChatForAgent, findBotForChat,
    pendingApprovals, askApprovalCard, approvalCardPayload, approvalResultCardPayload,
    updateApprovalCard, dismissApprovalCard, settledActionElements, settledStamp,
    handleApprovalRequest, bindFeishuAgentApproval, installApprovalBridge,
    personFromOperator, clickerTagFor, localTimeOf, findActiveGrant, sweepExpiredGrants,
    grantsPath, loadGrants, writeGrants, endOfLocalDay, addMonths, grantExpiryIso, grantExpired,
    grantMatchesPerson, recordCapabilityGrant,
    requireCapability, askCapabilityGrant, handleCapabilityGrantClick,
    noteChatPeer, flushPendingPeerChanges, approverChatFor, approverOpenId,
    CAPABILITY_KEYS, CAPABILITY_LABELS, GRANT_TERMS, GRANT_TERM_KEYS,
    pendingForms, recentForms, rememberAnsweredForm,
    approvalFormCardPayload, formResultCardPayload, askApprovalForm,
    formLineText, formSectionText,
  }
}
