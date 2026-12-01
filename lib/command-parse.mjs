// lib/command-parse.mjs — pure command-routing parse layer (leaf module).
// Extracted from index.js during modular split along the command axis:
// the /command table, token splitting, command-name resolution, quote/argument
// parsing, mention rendering and at-target classification, p2p gate list.
// No import from index.js (acyclic); index.js imports these bindings back.


export const COMMANDS = ['help', 'new', 'switch', 'list', 'plan', 'goal', 'compact', 'stop', 'model']

// 会话名上限：与 /list 单行、/switch 卡片行的渲染宽度匹配（超了就换行糊成一坨）。


export const NEW_NAME_MAX = 60


export function splitCommand(text) {
  const trimmed = (text || '').trim()
  if (!trimmed.startsWith('/')) return undefined
  const parts = trimmed.slice(1).split(/\s+/)
  // rawArg = 命令名之后的**原始**文本（保留换行）。arg 保持"压平"形态，
  // 现有消费者（/goal /plan /switch）不受影响；/new 需要 rawArg 才能只取首行。
  const rest = trimmed.slice(1)
  const sp = rest.search(/\s/)
  const rawArg = sp < 0 ? '' : rest.slice(sp)
  return { name: (parts[0] || '').toLowerCase(), arg: parts.slice(1).join(' '), rawArg }
}

// 命令锚点：把**开头**连续的 @ 占位符剥掉，再交给 splitCommand。
// 🔴 为什么不能直接喂还原后的文本（第十三轮门槛 MEDIUM#2）：`splitCommand` 要求首字符是
//   `/`，而群里 `@bot /stop` 还原后是 `@名字 /stop` ⇒ 前导的 @ 让命令**永远**识别不了。
//   （上一轮 P0-2 只解决了「送进解析器的是 `@_user_1` 占位符」这一层，锚点问题原样留着，
//   注释却写成「命令锚点照旧成立」——那是没验证过的断言。）
// 🔴 为什么按占位符**精确 token** 剥而不是 `^@\S+\s+`：飞书的 @ 名字可以带空格
//   （`@DSH 员工bot /stop`），按非空白截会截掉半截、剩下的正文不再是命令。
// 只剥开头那几个；正文里的 @ 交回 renderMentions 还原成名字 ⇒ `/plan 请 @某人 介入`
// 的参数不会把占位符漏给 agent（本文件口径：占位符绝不进 agent 上下文）。
// 🔴 第十五轮门槛 MEDIUM#3（核对为真）：锚点喂的是 `extractText()` 的**输出**，而它
//   并不总是占位符形态 —— 两种已在生产出现的形态会让 `t.startsWith(m.key)` 永不命中：
//     ① 手机端纯文本里 content 自带 `mentions:[{key,denote_text}]` ⇒ 占位符**已被换成
//        denote_text**（`张三 /stop`，连 `@` 都没有）；
//     ② PC 端 post 富文本的 `at`/`person` 元素没有 key 字段 ⇒ 还原成 `@名字 /stop`。
//   ⇒ 三种形态都参加匹配：占位符 / `@名字` / **裸名字且紧跟 `/`**（切法见下面第十七轮
//   审查项 —— 同一起始位置取**最长**匹配，不是「先命中先切」）。
//   第三档为什么要限制紧跟 `/`：不限制就会把 `张三 你好` 这类正文的名字剥掉。
//   🔴 但"紧跟 `/`"本身**不足以**保证安全 —— 认不出的命令（`@张三/李四 今天值班`）
//   照样会被判成命令，而命令分支过去是**无条件 return** ⇒ 消息被静默吞。那一条由
//   第十六轮门槛在**事件入口**统一修（见 `im.message.receive_v1` 里 `cmd && resolveCommandName(...)`
//   那条守卫），锚点这层不做二次判定 —— 同一个判据放两处会漂移。
//   ⚠️ 本轮同时纠正上一版注释里的一处**不准**：原先写「否则 `张三 你好` 会被误剥、
//   把非命令读成命令」，实际 `张三 你好` 剥掉名字后首字符不是 `/`，`splitCommand`
//   本来就返回 undefined —— 那一例无论有没有守卫都无害，真正会出事的是紧跟 `/`
//   而命令名不认识的那一类（判据要写对，否则后人会照着错的理由加回缺陷）。
//   🔴 第十七轮门槛 审查项（核对为真）：**按名单顺序先命中先切**会踩「名字互为前缀」——
//   正文 `@张三丰 /stop`、mentionList 里 `张三` 排在 `张三丰` 前面时，`张三` 这一档先
//   命中 ⇒ 切成 `丰 /stop` ⇒ 后面谁都匹配不上 ⇒ 命令判成普通消息（用户视角：说了没执行，
//   只是多回一句）。占位符同理（`@_user_1` 是 `@_user_12` 的前缀，@ 满 10 人以上的群会踩）。
//   修法：**同一起始位置取最长匹配** —— 三种 token 一起参加比较，谁切得最多用谁。
//   不给 `@名字` 那一档补右边界（补了会把「名字后紧跟正文」的既有剥法改掉），
//   前缀问题在前缀层面解决。


export function commandAnchor(rawText, mentionList) {
  let rest = String(rawText || '')
  for (;;) {
    const t = rest.replace(/^[\s　]+/, '')
    let cut = 0
    for (const m of mentionList || []) {
      if (!m) continue
      // 三个候选档位：占位符 → `@名字` → 裸名字且紧跟命令字符
      if (m.key && t.startsWith(m.key) && m.key.length > cut) cut = m.key.length
      if (!m.name) continue
      const at = '@' + m.name
      if (t.startsWith(at) && at.length > cut) cut = at.length
      if (t.startsWith(m.name) && /^[\s　]*\//.test(t.slice(m.name.length)) && m.name.length > cut) {
        cut = m.name.length
      }
    }
    if (!cut) break
    rest = t.slice(cut)
  }
  return renderMentions(rest.trim(), mentionList)
}


export function resolveCommandName(name) {
  if (!name) return undefined
  const exact = COMMANDS.find((c) => c === name)
  if (exact) return exact
  const prefix = COMMANDS.find((c) => c.startsWith(name))
  return prefix
}

// 🔴 第四十九轮 审查项（核对为真）：**刹车清单必须有唯一来源**。入站派发尾队列（内部记录 附件下载
//   排队）原来只豁免 `/stop`，而 handleCommand 的 `isManageCmd` 认 `/plan off`、`/goal`（无参＝
//   查状态）、`/goal pause` 同为"随叫随到"——两套判据并存＝目标跑着、附件正挂在下载里时
//   `/goal pause` 排在它后面，锁车论证（第三十六/三十四轮）当场失效。判据收成这一个函数，
//   两处共用；`stop` 只在调用方按名判（它无子命令，不属"管理类子命令"语义）。
//   ⚠️ 大小写口径与第二十七轮 MEDIUM#2 一致：只认原样小写子命令，大写一律先过闸门。


export function isBrakeSubcommand(resolved, rawArg) {
  if (resolved === 'plan') return rawArg === 'off'
  if (resolved === 'goal') return !rawArg || /^pause(\s|$)/.test(rawArg)
  return false
}

// `/goal` 的正文由 harness 的 command-goal 实现渲染（英文标签：Goal created /
// Status / Objective / Rounds）。这里只在"刚启动一轮目标"时补一句中文说明，
// 让 维护者 知道接下来飞书上会发生什么 —— 每轮一张进度卡，不需要他催。


export const GOAL_START_HINT = '（目标模式下我会自动一轮一轮接着干；每一轮的进度都会在这张聊天里开卡更新，'
  + '轮结束封口写「本轮结束」。随时 /goal 查看状态，/goal pause 暂停。）'


export function normalizeGoalReply(text) {
  const body = String(text || '').trim() || 'ok'
  if (/^Goal (created|resumed)/iu.test(body)) return body + '\n\n' + GOAL_START_HINT
  return body
}

// ---- 把命令失败回注给 agent（2026-10-01：「报错能不能直接知道、提醒到 agent？」）----
// 背景：斜杠命令（/compact、/goal…）是在**会话链之外**处理的 —— 命令炸了，用户看到一句报错，
// 而 agent 完全不知道（它那一轮早结束了）。真机事故：`/compact` 报 TypeError，
// agent 直到 维护者 把错误贴过来才知道 → 属于"能自愈却等用户救"。
// 做法：① 先建一张卡承接 agent 被唤醒后的这一轮（复用自动卡机制）
//      ② 把失败注入会话并**唤醒** agent（新开一轮）→ 它会排查并用人话回给用户。


export function isP2pChat(bot, chatId) {
  return Boolean(bot) && Boolean(bot.chatKinds)
    && bot.chatKinds.get(String(chatId)) === 'p2p'
}

// 🔒 第二十八轮门槛 审查项：私聊边界受理范围的**唯一清单**。
// 🔴 第四十二轮门槛 审查项（核对为真，口径更正）：本表判据不是"会产出可点卡片"——
//   /switch 也渲染可点卡（工作区/会话卡）却不在表中（confirmed 群里 stable 模式对它是
//   纯文本拒答，卡泄漏不可达，维持不收编）。真口径＝**会改动本会话模型/计划/目标**的
//   动作才进这张表。
// 🔴 第三十三轮门槛 审查项（注释口径修正，维持不合并的裁决）：受闸命令的"名册"实际分散在
//   **四处**（本表 · MODE_SWITCH 开关位 · COMMAND_CAPABILITY 能力名映射 · CAPABILITY_KEYS
//   总闸白名单）＋CAPABILITY_LABELS 一处文案表——旧注释写"三处"少报了一处，本身就是
//   注释漂移。为什么不合并成单张注册表：四张表的**维度不同**（是否发卡/开关键名/能力名/
//   可批能力全集），强行合一会把"闸只拦进入不拦刹车"这类分支语义挤进一个布尔；
//   一致性目前由冒烟逐命令钉死（用例 106/107/108/111 按命令×闸门矩阵断言，漏接线会红）。
//   新增"要点卡"的命令时**四处都要看**，边界闸这一维度至少不再靠内联枚举各写各的。


export const P2P_GATE_COMMANDS = ['model', 'goal', 'plan']


export function normalizeMentionList(mentions) {
  if (!Array.isArray(mentions)) return []
  const list = []
  for (const m of mentions) {
    if (!m || typeof m !== 'object') continue
    const id = typeof m.id === 'string' ? { open_id: m.id } : (m.id || {})
    list.push({
      key: typeof m.key === 'string' ? m.key : '',
      name: typeof m.name === 'string' ? m.name.trim() : '',
      openId: typeof id.open_id === 'string' ? id.open_id : '',
      unionId: typeof id.union_id === 'string' ? id.union_id : '',
      type: typeof m.mentioned_type === 'string' ? m.mentioned_type : '',
    })
  }
  return list
}

// `@_user_N` 占位符 → `@姓名`；没名字兜底 `@某人`（不许把占位符漏给 agent）。


export function renderMentions(text, list) {
  if (!text || !list || !list.length) return text
  let out = text
  for (const m of list) {
    if (!m.key) continue
    out = out.split(m.key).join(m.name ? '@' + m.name : '@某人')
  }
  return out
}

// 「`mentioned_type` 这个值算不算一个 agent（bot/应用）」——🔴 **两处口径必须同源**
// （第十三轮门槛 审查项）：明细行原来只把 `'bot'` 当 bot、`'app'` 落进 `user`，而
// `mentionIsOtherAgent` 认 `'bot'` 与 `'app'` ⇒ 同一个字段在本文件里被读成两种意思。
// 真机取证：bot 发消息时 `mentioned_type` 实测为 `'bot'`（见上方 P0-3 注释），`'app'`
// 是同族值（应用维度回调），两者都不是自然人。


export function mentionedTypeIsAgent(type) {
  const t = String(type || '')
  return t === 'bot' || t === 'app'
}

// 明细行：**只**拼进送 agent 的会话文本，绝不进卡片（守 B3/B4 用例 61/57）。
// 🔴 id 在这里【不截断】：agent 拿这两个明细去调 contact API
//    反查身份，截断的 id 必然 99992351 invalid id。截断只适用于卡片与日志 —— 会话文本是给
//    agent 的输入，不是给用户看的面子；卡片那一侧仍由用例 85/93 钉死「不带 id」。
// 🔴 2026-11-21 维护者 令：**两条明细行（本条与下方的【发送方】）只在权限模式开着时生成**。
//    关着闸的意义就是「这部署不认人、不判权」，那 agent 也就没有理由拿到任何飞书身份 ——
//    给了它唯一能做的就是拿去调 contact API 反查，正是关闸时最不该发生的事。


export function quoteArg(value) {
  return '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}
