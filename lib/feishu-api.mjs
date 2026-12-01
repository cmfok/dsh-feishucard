// lib/feishu-api.mjs — Feishu REST primitives (leaf module, no inbound deps).
// Extracted from index.js during modular split: HTTP with deadline, tenant
// token cache (kept on the bot object), message delete, reactions, bot open_id
// resolution, and the sha256 token digest used for log-safe card tokens. Pure
// stateless layer; higher layers stay in index.js.

import { createHash } from 'node:crypto'

export const HTTP_JSON_TIMEOUT_MS = 15000      // 常规 API（token/消息/卡片/表情）默认时限
export const HTTP_UPLOAD_TIMEOUT_MS = 60000    // 图片/文件上传与入站资源下载放宽到 60s
export async function fetchWithDeadline(url, options, timeoutMs) {
  const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : HTTP_JSON_TIMEOUT_MS
  const deadline = AbortSignal.timeout(ms)
  const signal = options && options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
  try {
    return await fetch(url, { ...options, signal })
  } catch (error) {
    if (deadline.aborted) {
      throw new Error('HTTP 请求超时（timeout）' + ms + 'ms: '
        + String((options && options.method) || 'GET') + ' ' + String(url).slice(0, 200))
    }
    throw error
  }
}
export async function httpJson(url, method, headers, body, signal, timeoutMs) {
  try {
    const response = await fetchWithDeadline(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal ? { signal } : {}),
    }, timeoutMs)
    const text = await response.text()
    return { status: response.status, text }
  } catch (error) {
    // 读 body 阶段被 deadline 掐断时 undici 抛 TimeoutError（英文报文）——统一补上
    // 「超时」字样；fetchWithDeadline 已改写的超时报文不再重复加前缀。
    let msg = String(error && error.message || error)
    if (error && error.name === 'TimeoutError' && !/超时/.test(msg)) {
      msg = 'HTTP 请求超时（timeout）: ' + msg
    }
    return { status: 0, text: msg }
  }
}

export function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// 内部记录（2026-10-16）：回调动作令牌（审批卡 fs_approval / 审批单 fs_form / 问题卡 fs_question /
//   能力申请 fs_cap_grant / 计划卡 fs_plan_goal 的 randomUUID）**不整串进日志**——日志只留
//   sha256 前 10 位短摘要：排障要的是「两行日志能不能对上同一张卡」，摘要可关联、不可逆推原文。
//   与 shortHash（djb2 载荷指纹）分工：令牌摘要必须走密码学散列，不能用可碰撞的指纹凑数。
//   Modular split moved it here from index.js so every card domain logs through one import.
export function tokenDigest(token) {
  return createHash('sha256').update(String(token == null ? '' : token)).digest('hex').slice(0, 10)
}

// ---- Feishu REST ---------------------------------------------------------
export async function tenantAccessToken(bot, appId, appSecret) {
  const now = Date.now()
  if (bot.token && bot.tokenExpiresAt > now + 60000) return bot.token
  const res = await httpJson(
    'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
    'POST',
    { 'Content-Type': 'application/json' },
    { app_id: appId, app_secret: appSecret },
  )
  const parsed = parseJson(res.text)
  if (parsed && parsed.code === 0 && typeof parsed.tenant_access_token === 'string') {
    bot.token = parsed.tenant_access_token
    bot.tokenExpiresAt = now + (Number(parsed.expire) || 7200) * 1000
    return bot.token
  }
  throw new Error('tenant_access_token failed: ' + (res.text || JSON.stringify(res)))
}


// 删掉一条自己发的消息（2026-10-02 维护者：「加一个取消按钮，一按取消，这个卡片就撤销掉」）
export async function deleteMessage(bot, messageId) {
  if (!bot || !messageId) return false
  try {
    const accessToken = await tenantAccessToken(bot, bot.cfg.appId, bot.cfg.appSecret)
    const res = await httpJson(
      'https://open.feishu.cn/open-apis/im/v1/messages/' + encodeURIComponent(messageId),
      'DELETE',
      { Authorization: 'Bearer ' + accessToken },
      undefined,
    )
    const parsed = parseJson(res.text)
    const okDel = res.status >= 200 && res.status < 300 && parsed && parsed.code === 0
    if (!okDel) {
      console.log('[fs] delete message failed: status=' + res.status + ' '
        + String(res.text || '').slice(0, 160))
    }
    return okDel
  } catch (error) {
    console.log('[fs] delete message error: ' + String(error && error.message || error))
    return false
  }
}

// 2026-10-03 F（维护者：卡片的任何报错，用户要看得见、**Agent 也要收到**）：
// 「发送前最后一道保险」。飞书对卡片是**整张卡一起拒**：只要里面有一个非法片段
//（本地图片路径、不支持的 HTML 标签），正文会**连坐一起丢** —— 真机原话：
//   `code 230099 / ErrCode 200570 / card contains invalid image keys / image key 工作目录
// 而 `sendPlainText` **本身也是发卡片**（下面的 elements/tag:'markdown'）⇒ 兜底会**同因再挂**，
// 于是两条路一起哑、用户那边就是"干着干着突然停了"。
// ⇒ 所以把清洗放在**这一个唯一收口点**上：任何纯文本兜底都自动免疫。
// ⚠️ 只剥"飞书真不支持/会整卡被拒"的东西；**`<font>` 是要保留的**（卡片 markdown 支持颜色），
//    之前那个坑是**跨标签嵌套**（`<font>**X**</font>`），那个在 P1-5 的发卡链里按"已知好形态"修正。
// 卡片 markdown **不支持**的 HTML 标签（会整卡被拒 / 把标签原文漏给用户）——
// **一处定义**：stripUnsendable（纯文本兜底）与 sanitizeMarkdownForFeishu（发卡前清洗）共用，
// 免得两份黑名单各改各的（独立审查项）。


export async function addReaction(bot, messageId, emoji) {
  const accessToken = await tenantAccessToken(bot, bot.cfg.appId, bot.cfg.appSecret)
  const res = await httpJson(
    'https://open.feishu.cn/open-apis/im/v1/messages/' + encodeURIComponent(messageId) + '/reactions',
    'POST',
    { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessToken },
    { reaction_type: { emoji_type: emoji } },
  )
  const parsed = parseJson(res.text)
  if (!(res.status >= 200 && res.status < 300) || !parsed || parsed.code !== 0) {
    throw new Error('reaction create failed: ' + (res.text || JSON.stringify(res)))
  }
  return parsed.data && parsed.data.reaction_id ? { reaction_id: parsed.data.reaction_id } : {}
}

export async function removeReaction(bot, messageId, reactionId) {
  const accessToken = await tenantAccessToken(bot, bot.cfg.appId, bot.cfg.appSecret)
  return httpJson(
    'https://open.feishu.cn/open-apis/im/v1/messages/' + encodeURIComponent(messageId)
      + '/reactions/' + encodeURIComponent(reactionId),
    'DELETE',
    { Authorization: 'Bearer ' + accessToken },
    undefined,
  )
}

// ---- streaming card state machine ---------------------------------------
// 2026-10-01（改造③）：卡片必须知道自己是**哪个 agent** 的 —— 底部「目标条」
// （目标全文/状态/上下文/缓存命中）要从该 agent 的会话里现读。
// 不传 agent 时保持 null：buildCardPayload 见到 null 就整块跳过（优雅降级）。
// 建卡那一刻的**计划模式真值**：回扫会话事件里最后一条 `plan/mode`（一条都没有 ⇒ false）。
// 计划模式是**会话级**、跨回合存活，而 `plan/mode` 只在"开关那一刻"落一条 ⇒
// 只按新事件更新会让"开关之后才建的卡"一直显示普通模式（独立审查项）。


// 2026-10-04：取本 bot 的 open_id / app_name（群聊"@ 才回复"的判据）。缓存；失败留空。
// 0.7.21：**并发去重** —— 入站预热和群判据的"扣住等重投"会在同一拍各调一次，
//   不去重就是每条冷启动群消息白发两个请求；失败时清掉在途标记，下一条允许重试。
export async function ensureBotOpenId(bot) {
  if (bot.botOpenId) return bot.botOpenId
  if (bot.botOpenIdInFlight) return bot.botOpenIdInFlight
  bot.botOpenIdInFlight = (async () => {
    try {
      const accessToken = await tenantAccessToken(bot, bot.cfg.appId, bot.cfg.appSecret)
      const res = await httpJson(
        'https://open.feishu.cn/open-apis/bot/v3/info',
        'GET',
        { Authorization: 'Bearer ' + accessToken },
      )
      const parsed = parseJson(res.text)
      const oid = parsed && parsed.bot && parsed.bot.open_id
      if (typeof oid === "string" && oid) {
        bot.botOpenId = oid
        bot.botAppName = (parsed.bot && parsed.bot.app_name) || ''
        console.log('[fs] bot open_id resolved: ' + oid.slice(0, 12) + ' name=' + bot.botAppName)
      } else {
        console.log('[fs] bot open_id NOT resolved: ' + String(res.text || '').slice(0, 160))
      }
    } catch (error) {
      console.log('[fs] bot open_id fetch failed: ' + String(error && error.message || error))
    } finally {
      bot.botOpenIdInFlight = null
    }
    return bot.botOpenId || ''
  })()
  return bot.botOpenIdInFlight
}

// 群聊里这条消息是否 @ 了本 bot。
// 飞书 mention 的 `id` 有两种形态：① 字符串 open_id ② 对象 {open_id,...}；
// 且 open_id 是"应用视角"的值（跨应用/跨查询方不同）⇒ 再加 app_name 兜底。
