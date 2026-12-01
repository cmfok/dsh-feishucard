
// lib/user-question.mjs -- ask_user_question / plan-review over Feishu cards.
// Modular split: extracted from index.js; shared closure state of
// the old apply() arrives via `deps`. rememberBounded is a pure module-level
// export because the approval-form domain (lib/approval-card.mjs) shares the
// same bounded "recently answered" bookkeeping.
// Selftest: node selftest-approval-cards-20261130.mjs

import { randomUUID } from 'node:crypto'
import { isP2pChat } from './command-parse.mjs'

  const RECENT_ANSWER_TTL_MS = 24 * 60 * 60 * 1000
  const RECENT_ANSWER_MAX = 200

export function rememberBounded(map, token) {
    const now = Date.now()
    for (const [key, value] of Array.from(map)) {
      if (now - (Number(value && value.answeredAt) || 0) > RECENT_ANSWER_TTL_MS) map.delete(key)
    }
    while (map.size >= RECENT_ANSWER_MAX) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
    // 同一个 token 被重复回答时，`map.set` 只改值**不改插入位置** ⇒ 这个刚被点过的
    // token 会排在队首，下次超限先把它淘汰掉（「你已回答过」的提示就此失效）。
    // 先删后插 = 位置跟着最近一次回答走。
    map.delete(token)
    map.set(token, { answeredAt: now })
  }

export function createUserQuestions(deps) {
  const {
    ctx, agentScopeDisposers, sendInteractive, updateInteractive, sendPlainText,
    tokenDigest, isP2pChat, rememberMessage, findChatForAgent, getPlanModeRef,
    askApprovalForm,
  } = deps

  // ---- user questions (ask_user_question over Feishu, plugin-only) ----------
  // We intercept the ask_user_question tool dispatch on the tools/execute
  // waterfall — no harness source changes needed, so the open-source plugin
  // works on stock DSH builds. The question goes out as a plain message; the
  // next message in the chat is the answer, returned as the tool result.
  // 0.7.22（交接清单#3）：**多 bot 同群串扰**修复。原先两张表都按 `chatId` 索引 ——
  //   同一个群里 A、B 两个 bot 各弹一张提问卡时，后弹的 `set(chatId)` 直接**覆盖**前一张的
  //   record，于是先那张卡无论点按钮还是回文字都"没反应"（record 已经不是它的了）。
  //   按可用信息分两条通道：
  //   · 文字回答路径（只有 bot+chat 可用，拿不到 token）⇒ 键加 **appId**（与 0b13f1d 的
  //     入站/文件去重同一口径）。
  //   · 卡片按钮路径 ⇒ 改按 **token** 索引。卡片里本来就嵌了 `randomUUID` 的 token，
  //     它是唯一键，天然不串；`findBotForChat(chatId)` 在同群两 bot 下本身就是猜的。
  const pendingQuestions = new Map()    // qKey(chatId, bot) -> { resolve, reject, questions, timer, token, bot }
  const questionByToken = new Map()     // token -> record（卡片按钮回调的唯一真相）
  const recentQuestions = new Map()     // token -> { answeredAt }（点已处理过的旧卡时给友好提示）
  const qKey = (chatId, bot) => String((bot && bot.cfg && bot.cfg.appId) || '') + '|' + String(chatId || '')
  function putQuestion(record) {
    pendingQuestions.set(qKey(record.chatId, record.bot), record)
    questionByToken.set(record.token, record)
  }
  function dropQuestion(record) {
    if (!record) return
    const k = qKey(record.chatId, record.bot)
    if (pendingQuestions.get(k) === record) pendingQuestions.delete(k)
    questionByToken.delete(record.token)
    if (record.timer) clearTimeout(record.timer)
  }
  // 0.7.22（独立审查 LOW）：这张表按 token 键后**只增不删**（旧实现按 chatId，天然有界），
  //   长驻进程会随问答数无限增长。它只影响"点旧卡"时的提示措辞 ⇒ TTL 回收 + 数量上限兜底。
  //   同一套上界也给审批单的 recentForms 用（0.7.22 同类修复后它也变成 token 键）。
  // 0.7.22 复跑审查（LOW）：TTL 清扫 + 上限淘汰抽成一个函数 —— 提问卡与审批单两张表
  //   共用同一套上界，各写一份的话改常量时要改两处（必然漏一处）。
  function rememberAnsweredQuestion(token) { rememberBounded(recentQuestions, token) }

  // ---- 计划审查（plan review）----------------------------------------------------
  // 2026-10-01 维护者 报障：「计划模式退出的时候，我收不到你的退出申请」。
  // 根因：`exit_plan_mode` 调的是 `ctx.userQuestions.ask(...)` **服务**
  // （`dsh-plan-mode/lib/index.js:261`），**不经过** `ask_user_question` 工具 ⇒
  // 本插件原先只拦 `tools/execute` 那条（见本文件末尾），拦不到它 ⇒ 申请只发给了
  // 连着长连接的 GUI 客户端，飞书这边什么都收不到。
  // 修法：补一条与 `approval/request` **同构**的水位线 `user-questions/request`
  // （见下面的监听）；`userQuestions` 服务正是从这条水位线取答案
  // （`dsh-user-questions/lib/index.js:69`）。
  function isPlanReview(q) {
    return Boolean(q && q.intent && q.intent.kind === 'plan-review')
  }
  /** harness 判"批准"判的是**选项 label 本身**（plan-mode 里硬约定为 `Approve`）。 */
  function planApproveLabel(q) {
    const label = q && q.intent ? q.intent.approve : undefined
    return typeof label === 'string' && label !== '' ? label : undefined
  }
  /** 卡面文案可以中文化，但回传 harness 的 `selected` 必须仍是**原 label**。 */
  function optionDisplayLabel(q, option) {
    const label = String(option && option.label || '')
    if (!isPlanReview(q)) return label
    if (label === planApproveLabel(q)) return '批准并执行（退出计划模式）'
    if (/keep planning/i.test(label)) return '继续修改（留在计划模式，回我文字即可）'
    return label
  }
  function questionHint(q) {
    return isPlanReview(q)
      ? '点「批准」＝ 我退出计划模式、按这份计划开工；点「拒绝」或直接回我文字 ＝ 我按你的意见改（留在计划模式）。'
      : '点右侧「选它」按钮，或直接回复文字。'
  }
  // 批准标签是英文 `Approve`（harness 硬约定），而 维护者 习惯回中文 ⇒ **整条消息精确命中**
  // 下面这几个词时按批准处理；带任何补充说明（例："同意，但第 2 步改一下"）都不算，
  // 仍按"继续修改"的反馈回给模型。方向是刻意选的：误判成"留在计划模式"可恢复，
  // 误判成"已批准"不可恢复（会立刻开工）。
  const PLAN_APPROVE_ALIASES = ['approve', '批准', '同意', '确认']

  function buildQuestionAnswer(questions, text) {
    return {
      answers: questions.map((q) => {
        const opts = q.options || []
        const trimmed = String(text || '').trim()
        if (opts.length === 0) return { id: q.id, selected: [], custom: text }
        const approve = isPlanReview(q) ? planApproveLabel(q) : undefined
        if (approve !== undefined
          && PLAN_APPROVE_ALIASES.includes(trimmed.replace(/[。．.!！,，\s]+$/, '').toLowerCase())) {
          return { id: q.id, selected: [approve] }
        }
        const num = parseInt(trimmed, 10)
        if (Number.isFinite(num) && num >= 1 && num <= opts.length) {
          return { id: q.id, selected: [opts[num - 1].label] }
        }
        const hit = opts.find((o) => o.label === trimmed
          || o.label.includes(trimmed) || trimmed.includes(o.label))
        if (hit) return { id: q.id, selected: [hit.label] }
        return { id: q.id, selected: [], custom: trimmed }
      }),
    }
  }

  // Question card (option rows). 2026-10-01（改造④，维护者 定稿 A4）：
  // 飞书**按钮文字只能是 plain_text、单行、≤100 字符**（官方 JSON 2.0 文档），
  // 把选项做成按钮必然被截断成 `…`（实测"按钮上面全部都是显示三个点"）。
  // 改法：选项**正文**交给 markdown（自动换行、无长度限制），按钮只负责"选这一项"；
  // 每选项一行分栏，`flex_mode:'stretch'` ⇒ 宽屏并排、**窄屏自动上下堆叠**（按钮占整行，不可能被挤）。
  // 同时**去掉旧的 5 个按钮上限**：布局不再依赖 action 行的容量，选项再多也不会被静默丢弃。
  const QUESTION_TEXT_WEIGHT = 4
  const QUESTION_BUTTON_WEIGHT = 1

  // 选项按钮的**颜色规则**（2026-10-03 任务③）：飞书按钮带 `type` 才有色（不传就是灰的）。
  //   优先级：option 上显式写的 > 「否定/危险」词义 > 第一个选项 primary > 其余 default。
  // 向后兼容：不传任何字段也不报错（走下面的默认规则）；显式值只认飞书支持的枚举。
  const QUESTION_BUTTON_TYPES = ['default', 'primary', 'danger', 'primary_filled', 'danger_filled', 'text']
  function optionButtonType(option, displayLabel, index) {
    const explicit = String((option && (option.buttonType || option.button_type || option.type)) || '').toLowerCase()
    if (QUESTION_BUTTON_TYPES.includes(explicit)) return explicit
    const label = String(displayLabel !== undefined ? displayLabel : ((option && option.label) || ''))
    if (/驳回|拒绝|拒绝|取消|不同意|不批|否决|reject|deny|refuse|cancel|no\b/i.test(label)) return 'danger'
    return index === 0 ? 'primary' : 'default'
  }

  // I（2026-10-03 维护者）：「做完计划以后习惯性地想让你以这个计划为准、去开目标模式，但现在这个承接链是断的」
  //   ⇒ 计划审批卡**另开一行**放整行按钮「以目标模式跑」；点它 = ① 先按「批准」回答（退出计划模式）
  //     ② 用**计划全文**建目标 ③ 卡片就地变回执（正文保留，只换按钮区 —— 与 J 同一口径）。
  function planGoalRow(token) {
    return {
      tag: 'column_set',
      flex_mode: 'stretch',
      columns: [{
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'center',
        elements: [{
          tag: 'button',
          type: 'primary',
          width: 'fill',
          text: { tag: 'plain_text', content: '🎯 以目标模式跑' },
          behaviors: [{ type: 'callback', value: { fs_plan_goal: token } }],
        }],
      }],
    }
  }

  function questionOptionRow(option, token, index, displayLabel) {
    const shown = displayLabel !== undefined
      ? String(displayLabel)
      : String(option && option.label || '（无标签）')
    return {
      tag: 'column_set',
      flex_mode: 'stretch',
      background_style: 'default',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: QUESTION_TEXT_WEIGHT,
          vertical_align: 'center',
          elements: [{ tag: 'markdown', content: '**' + (index + 1) + '.** ' + shown }],
        },
        {
          tag: 'column',
          width: 'weighted',
          weight: QUESTION_BUTTON_WEIGHT,
          vertical_align: 'center',
          elements: [{
            tag: 'button',
            type: optionButtonType(option, shown, index),
            width: 'fill',
            text: { tag: 'plain_text', content: '选它' },
            behaviors: [{ type: 'callback', value: { fs_question: token, fs_option: index } }],
          }],
        },
      ],
    }
  }

  // 计划审批卡专用的「两个按钮」布局（2026-10-02 维护者：「审批文字+按钮+拒绝文字+按钮 ⇒
  // 文字放到按钮上，审批绿、拒绝红」）。为什么是这个形状：
  //   · 飞书 2.0 按钮**没有绿色**（官方枚举 default / primary / danger / text / primary_text /
  //     danger_text / primary_filled / danger_filled / laser）⇒「绿」只能落在**绿底块**上：
  //     column.background_style='green-50'（区块背景语义，本仓 steer 提示已在用同一套色板）；
  //   · 两个按钮**同一排**（flex_mode:'bisect' 两等分）—— 2026-10-02 定的口径；
  //   · 文案固定 2 字（窄列按钮超过 2 字会被截成省略号，见 smoke 用例 48）；
  //   · 回调**协议不动**：仍是 { fs_question, fs_option }，回传 harness 的仍是原 label
  //     （Approve / Keep planning，由 buildQuestionAnswer 负责中文别名映射）。
  // 找不到 approve 标签、或凑不出第二项时返回 null ⇒ 调用方回退旧布局（绝不把审批卡搞成没按钮）。
  // 审批按钮文案（2026-10-02 真机定稿：绿块 + 白字，居中）。
  // ⚠️ 加粗必须在 `<font>` 外面 —— 写成 `<font color='white'>**批准</font>**` 会在真机上
  // 把标签原文当普通文字漏出来（维护者 看到的"一串英文"）。
  const PLAN_APPROVE_TEXT = "**<font color='white'>批准</font>**"

  function planReviewButtonsRow(q, token) {
    const opts = Array.isArray(q.options) ? q.options : []
    if (opts.length < 2) return null
    const approveLabel = String(planApproveLabel(q) || '')
    const approveIndex = opts.findIndex((o) => String((o && o.label) || '') === approveLabel)
    if (approveIndex < 0) return null
    const rejectIndex = opts.findIndex((_, i) => i !== approveIndex)
    if (rejectIndex < 0) return null
    // 「批准」= **整个色块可点击**（interactive_container）+ 深绿底 —— 两处实测教训（维护者 真机）：
    //   ① `column.background_style` 官方注明"**需客户端 v7.9+**"，维护者 手机上根本没渲染；
    //   ② 就算渲染了也被 `width:'fill'` 的按钮整列铺满盖住 ⇒ 一样看不到绿。
    //   ⇒ 绿只能靠"整块可点击的容器"来做（容器内部没有按钮，绿底不会被盖）。
    // 文字两个坑（第一版真机都踩了，维护者 逐条指出）：
    //   · 必须 `text_align:'center'`，否则左对齐；
    //   · 加粗必须写在 `<font>` **外面**：`<font color='white'>**批准</font>**` 这种跨标签嵌套
    //     不合法，飞书会把标签原文当普通文字显示出来（维护者 看到的"一串英文"）。
    const approveBlock = {
      tag: 'interactive_container',
      width: 'fill',
      background_style: 'green-600',
      corner_radius: '6px',
      padding: '8px 12px 8px 12px',
      horizontal_align: 'center',
      vertical_align: 'center',
      behaviors: [{ type: 'callback', value: { fs_question: token, fs_option: approveIndex } }],
      elements: [{ tag: 'markdown', content: PLAN_APPROVE_TEXT, text_align: 'center' }],
    }
    const rejectBtn = {
      tag: 'button', type: 'danger_filled', width: 'fill',
      text: { tag: 'plain_text', content: '拒绝' },
      behaviors: [{ type: 'callback', value: { fs_question: token, fs_option: rejectIndex } }],
    }
    return {
      tag: 'column_set',
      flex_mode: 'bisect',
      columns: [
        { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [approveBlock] },
        { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [rejectBtn] },   // 「拒绝红」＝ 红底白字
      ],
    }
  }

  function questionCardPayload(q, token) {
    const opts = Array.isArray(q.options) ? q.options : []
    const plan = isPlanReview(q)
    const planButtons = plan ? planReviewButtonsRow(q, token) : null
    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        title: {
          tag: 'plain_text',
          content: plan ? '📋 计划已写好，等你批准' : '❓ 需要你的回答',
        },
        template: plan ? 'orange' : 'blue',
      },
      body: {
        elements: [
          {
            tag: 'markdown',
            content: '**' + (plan ? '批准后我退出计划模式、按这份计划开工' : q.question) + '**'
              + (q.detail ? '\n\n' + q.detail : '')
              + '\n\n' + questionHint(q),
          },
          ...(planButtons
            // 行1＝批准/拒绝（原样）· 行2＝整行「以目标模式跑」（I，2026-10-03）
            ? [planButtons, planGoalRow(token)]
            : opts.map((option, index) => questionOptionRow(option, token, index, optionDisplayLabel(q, option)))),
        ],
      },
    }
  }

  function questionResultCardPayload(q, label) {
    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        title: {
          tag: 'plain_text',
          content: isPlanReview(q) ? '📋 计划已写好，等你批准' : '❓ 需要你的回答',
        },
        template: 'green',
      },
      body: {
        elements: [
          { tag: 'markdown', content: '**' + (isPlanReview(q) ? '计划审查' : q.question) + '**\n\n✅ 已收到：' + label },
        ],
      },
    }
  }

  // 复用按钮路径同一套 payload 与 recentQuestions 登记。
  function finalizeQuestionCard(record, text) {
    try {
      const answered = buildQuestionAnswer(record.questions, text)
      const first = (answered.answers && answered.answers[0]) || {}
      const opt = ((record.q && record.q.options) || []).find((o) => first.selected[0] === o.label)
      const label = opt ? optionDisplayLabel(record.q, opt) : (first.custom || '（已收到）')
      if (record.cardId) {
        void updateInteractive(record.bot, record.cardId,
          questionResultCardPayload(record.q, label)).catch(() => {})
      }
      // 登记"最后回答过的 token"：再点这张旧卡时给友好提示，而不是静默失败。
      rememberAnsweredQuestion(record.token)
    } catch (error) {
      console.log('[fs] finalize question card failed: ' + String(error && error.message || error))
    }
  }

  function askUserQuestion(bot, chatId, questions, signal, agentId) {
    // 卡片适配通道（任务④ 的第二条入口，2026-10-03）：`questions[0].card` 存在时渲染成**审批单卡**
    // （而不是"文字 + 选它"的简卡），点击结果仍按 question-answer 的形状回传
    // （`selected: [选择]`）—— 这样走 askUserQuestion 的调用方**零改动**就能拿到选择。
    // 向后兼容：只有显式带 `card` 才走这条；不带一个字都不受影响。
    // 开关（2026-10-03）：审批单是**可选通道**，默认关 —— 只有该 bot 在
    // `feishu.config.json` 里显式写了 `"approvalForm": true` 才认这条 `card` 适配；
    // 没开的 bot 原样走普通提问卡（与 0.6.0 之前完全一致）。
    const formOn = Boolean(bot && bot.cfg && bot.cfg.approvalForm === true)
    const qCard = questions && questions[0] && questions[0].card
    if (qCard && typeof qCard === 'object' && formOn) {
      const q0 = questions[0]
      return askApprovalForm(bot, chatId, qCard, signal).then((out) => {
        const choice = out && out.choice ? String(out.choice) : ''
        // 🔴 第三十三轮门槛 MEDIUM#3：入口 p2p 边界拒发时（`refused:'non-p2p'`）措辞必须如实
        //   ——不能报成"未操作"（那会让 agent 以为卡发出去了只是没人点）。
        console.log('[fs] approval form answered: ' + String(q0.id || '') + ' -> '
          + (choice || (out && out.refused ? '（非确认私聊拒发）' : '（未操作）')))
        // 🔴 第三十四轮门槛 审查项（核对为真）：嵌套三元违反仓规（「嵌套三元改 if/else」），
        //   先把无点击时的兜底措辞摊平（文案逐字不变，111/113 断言钉的是值）。
        let fallbackNote = '（未操作）'
        if (out && out.refused) fallbackNote = '（审批单只在已确认私聊发，这张卡没发出去）'
        else if (out && out.timedOut) fallbackNote = '（超时未操作）'
        return {
          answers: [choice
            ? { id: q0.id, selected: [choice] }
            : { id: q0.id, selected: [], custom: fallbackNote }],
          ...(out && out.refused ? { refused: out.refused } : {}),
          // P2（0.8.0 互认）：点击者随答案回给 agent（顶层新键，既有判据不看它）。
          ...(out && out.clicker ? { clicker: out.clicker } : {}),
        }
      })
    }
    return new Promise((resolve, reject) => {
      const q = questions[0]
      const opts = Array.isArray(q.options) ? q.options : []
      const record = {
        resolve, reject, questions, timer: undefined, token: randomUUID(),
        cardId: undefined, bot, chatId, q, agentId,
      }
      putQuestion(record)
      record.timer = setTimeout(() => {
        dropQuestion(record)
        reject(new Error('question timed out (30 min, no reply)'))
      }, 30 * 60 * 1000)
      if (signal && typeof signal.addEventListener === 'function') {
        const onAbort = () => {
          dropQuestion(record)
          clearTimeout(record.timer)
          reject(new Error('ask_user_question aborted'))
        }
        signal.addEventListener('abort', onAbort)
      }
      // Options fit on buttons -> interactive card; otherwise plain text.
      if (opts.length > 0) {
        sendInteractive(bot, chatId, questionCardPayload(q, record.token))
          .then((msgId) => {
            record.cardId = msgId
            // 2026-10-01 真机抓出：问题卡**没进消息索引** ⇒ 维护者 引用它时只能看到「内容未登记」。
            // 这里补登记（与纯文本/流式卡同一套 rememberMessage）。
            try { rememberMessage(msgId, 'bot 的问题卡：' + String(q.question || '').replace(/\s+/g, ' ').slice(0, 60)) } catch {}
            console.log('[fs] question card sent: ' + q.id + ' token=' + tokenDigest(record.token))
          })
          .catch((error) => {
            console.log('[fs] question card send failed: ' + String(error && error.message || error))
            dropQuestion(record)
            clearTimeout(record.timer)
            reject(new Error('question card send failed: ' + String(error && error.message || error)))
          })
        return
      }
      const lines = ['❓ **需要你的回答**', '', '**' + q.question + '**']
      if (q.detail) lines.push('', q.detail)
      lines.push('', '直接回复即可。')
      sendPlainText(bot, chatId, lines.join('\n')).catch((error) => {
        dropQuestion(record)
        clearTimeout(record.timer)
        reject(new Error('question send failed: ' + String(error && error.message || error)))
      })
    })
  }

  // Take over ask_user_question for Feishu-owned agents: answer the question
  // in the chat and return a normal tool success, so stock DSH works as-is.

  // ---- 计划审查：在【工具层】拦 exit_plan_mode（2026-10-02 换的通道）-------------------
  // 背景：把 user-questions/request 监听下沉到 agent.ctx **仍然拿不到** ——
  // 真机实测（2026-10-02 00:4x）日志里只有注册行
  // 「user-questions/request: bound to agent scope for <session_id>」，
  // **没有任何** [agent-scope] / [root] 的接管行；harness 侧收到的是
  // 「The user dismissed the plan review to speak instead」⇒ 请求被 GUI 侧整条吃掉
  // （dsh-api-remotes 的 forwarded waterfall 先答，只有远端不接才 next()）。
  // exit_plan_mode 是 **工具**（dsh-plan-mode/lib/index.js:231 的 ctx.tools.register），
  // 与 ask_user_question 同一个 dispatch；而本插件在 tools/execute 上拦 ask_user_question
  // 是**线上验证过可用**的 ⇒ 换到这条通道，飞书侧 100% 拿得到。

  // 关键约束：非飞书会话（GUI／子代理）一律 next()，绝不吞别人的提问。
  ctx.on('tools/execute', async (exec, next) => {
    const planModeRef = getPlanModeRef()  // declared in index.js (harness service injection)
    if (exec.name !== 'exit_plan_mode') return next()
    const owner = findChatForAgent(exec.agent)
    if (!owner) return next()
    // 🔴 第二十五轮门槛 MEDIUM#4（核对为真）：计划审查卡＝「批准/继续计划」+「🎯 以目标模式跑」
    //   这类**真人点按钮**的卡，与 askApprovalCard/approverChatFor/命令边界同一条 B1 口径——
    //   只进**已确认为 p2p** 的会话。GUI 把群会话拖进计划模式时不接管（next() 走原生通道），
    //   否则群里任何成员都能替会话主人批计划/开目标（capabilityGuard 默认关时更是无闸）。
    //   第二十七轮 审查项：判据同走唯一入口 `isP2pChat`。
    if (!isP2pChat(owner.bot, owner.chatId)) {
      console.log('[fs] exit_plan_mode 不接管：会话非确认私聊（不往群里投可点审批卡） chat='
        + String(owner.chatId))
      return next()
    }
    const plan = String((exec.arguments && exec.arguments.plan) || '')
    if (!plan.trim()) return next()
    console.log('[fs] exit_plan_mode intercepted for ' + exec.agent.id + ' plan_len=' + plan.length)
    const answer = await askUserQuestion(owner.bot, owner.chatId, [{
      id: 'plan-review',
      header: 'Plan review',
      question: 'Approve this plan and leave plan mode?',
      detail: plan,
      options: [
        { label: 'Approve', description: 'Leave plan mode; the plan is carried out from the next step.' },
        { label: 'Keep planning', description: 'Stay in plan mode; feedback goes back to the model.' },
      ],
      intent: { kind: 'plan-review', approve: 'Approve' },
    }], exec.signal, exec.agent.id)
    const item = (Array.isArray(answer.answers) ? answer.answers : []).find((e) => e.id === 'plan-review')
    const approved = Boolean(item) && Array.isArray(item.selected) && item.selected.length === 1
      && item.selected[0] === 'Approve' && item.custom === undefined
    if (approved) {
      // 退出计划模式：**必须让 harness 自己记一笔**（它会 append plan/mode 事件）。
      // 2026-10-02 真机抓出：ctx.inject(['planMode']) 在本环境**从不触发**
      //（profile bundle 跨 scope ⇒ planModeRef 恒为 null），日志实证
      //   plan approved on Feishu … exit=unavailable(planMode 服务未注入)
      // ⇒ 那样只是"我口头告诉模型已退出"，会话里并没有真的退出
      //   （下一轮系统提示仍会写 You are in plan mode，等于把模型骗了）。
      // 改走**命令注册表**的 /plan off —— 与 /plan 命令同一条**已验证可用**的通道
      // （handleCommand 的 plan 分支就是这么调的），由 dsh-plan-mode 自己执行 set(agent,false)。
      let exitNote = ''
      try {
        const commands = ctx.get('commands')
        if (commands && typeof commands.execute === 'function') {
          const r = await commands.execute(exec.agent, '/plan off', [], new AbortController().signal)
          const txt = r && r.result && r.result.text ? r.result.text : 'ok'
          exitNote = 'exit via /plan off: ' + txt
        } else if (planModeRef && typeof planModeRef.set === 'function') {
          exitNote = 'exit=' + String(planModeRef.set(exec.agent, false))
        } else {
          exitNote = 'exit=unavailable(既无 commands 也无 planMode)'
        }
      } catch (error) {
        exitNote = 'exit failed: ' + String(error && error.message || error)
      }
      console.log('[fs] plan approved on Feishu: agent=' + exec.agent.id + ' ' + exitNote)
      return {
        isError: false,
        value: { approved: true },
        content: [{
          type: 'text',
          text: 'Plan approved — plan mode exited; carry out the plan starting with your next step.'
            + (exitNote.indexOf('failed') >= 0 || exitNote.indexOf('unavailable') >= 0
              ? ' (note: ' + exitNote + ')'
              : ''),
        }],
      }
    }
    const feedback = (item && typeof item.custom === 'string') ? item.custom : ''
    console.log('[fs] plan kept in planning on Feishu: agent=' + exec.agent.id
      + ' feedback_len=' + feedback.length)
    // ⚠️ 这里**必须抛错**，不能返回 { isError: true }：
    // dsh-tools 的 materializeFinalResult() 在 isError===true 时会**无条件**写入
    //   error: result.error
    // 而我们不提供 error ⇒ 其值为 undefined ⇒ dsh-util-values 的 walkJsonValue() 对
    //   typeof current !== 'object'（undefined 命中）
    // 直接判"不可序列化" ⇒ harness 抛
    //   tool result must be losslessly JSON-serializable
    //（2026-10-02 真机实测：我收到的就是这个报错，**不是**用户的反馈。）
    // dsh-plan-mode 自己的 execute 走「继续修改」时也是抛错 ⇒ 与它完全同路，
    // 由 harness 统一转成合法的错误工具结果。
    // 文案与 dsh-plan-mode 原文逐字一致，模型行为不变。
    throw new Error(feedback === ''
      ? 'The user chose to keep planning; revise the plan and present it again.'
      : 'The user chose to keep planning; their feedback: ' + feedback)
  })

  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'ask_user_question') return next()
    const owner = findChatForAgent(exec.agent)
    if (!owner) return next()
    console.log('[fs] ask_user_question intercepted for ' + exec.agent.id)
    const args = exec.arguments || {}
    const questions = Array.isArray(args.questions) ? args.questions : []
    if (questions.length === 0) return next()
    const answer = await askUserQuestion(owner.bot, owner.chatId, questions, exec.signal, exec.agent.id)
    return {
      isError: false,
      value: answer,
      content: [{ type: 'text', text: JSON.stringify(answer) }],
    }
  })

  // ---- 计划审查 / 其它 UI 提问：接管 `user-questions/request` 水位线 ----------------
  // 与上面那条 `tools/execute` 拦截的分工：
  //   · `ask_user_question` **工具** → 工具层拦（上面那条，走 exec.arguments）
  //   · `exit_plan_mode` 等直接调 `ctx.userQuestions.ask()` 的调用方 → 服务层拦（这条）
  // `userQuestions.ask` 的派发方式是 `ctx.waterfall(scopeTarget(agent, agent),
  // 'user-questions/request', …)`（dsh-user-questions/lib/index.js:69），与本插件已线上
  // 验证可用的 `approval/request` 完全同构（dsh-user-approval/lib/index.js:179）⇒
  // 根级 `ctx.on` 能收到。只接管飞书自己的会话：`findChatForAgent` 找不到 owner
  // （GUI 会话、子代理等）一律 `next()` 交回 harness，绝不吞掉别人的提问。
  // 2026-10-01 真机复现（维护者 报障「计划在电脑端有、飞书收不到」）：**只挂根级 ctx 不够**。
  // user-questions/request 同时被 GUI 桥接（dsh-api-remotes 的 forwarded waterfall：
  // 事件白名单 lib/index.js:17-25，转发实现 forwardWaterfall lib/index.js:187-204）——
  // 桥接把请求转给浏览器客户端，**只有远端不接时才 next()** ⇒ 只要 GUI 连着，根级监听
  // 永远轮不到（实测：本实例日志里 [fs] user-questions/request 出现 **0 次**）。
  // 修法：把监听**同时**挂到 agent 自己的 scope（agent.ctx.on；Agent 接口里
  // readonly ctx: Context 就是 Cordis Context，dsh-api-remotes 也用它做 scope 载体）
  // —— 同一条水位线上里层 scope 先于根级执行，于是飞书会话的提问先落到我们手上；
  // 非飞书 agent 依旧 next() 交回，绝不吞别人的提问（关键约束，smoke 42 守着）。
  function handleUserQuestionRequest(request, next, hop) {
    const agent = request && request.agent
    const questions = Array.isArray(request && request.questions) ? request.questions : []
    const kind = questions[0] && questions[0].intent && questions[0].intent.kind
    console.log('[fs] user-questions/request[' + hop + ']: agent=' + (agent && agent.id || '?')
      + ' n=' + questions.length + ' kind=' + (kind || 'plain')
      + ' plan_len=' + String((questions[0] && questions[0].detail) || '').length)
    if (!agent || questions.length === 0) return next()
    const owner = findChatForAgent(agent)
    if (!owner) {
      console.log('[fs] user-questions/request[' + hop + ']: no chat owner for agent ' + agent.id + ', delegating')
      return next()
    }
    console.log('[fs] user-questions/request[' + hop + ']: owner found, asking via card'
      + (kind === 'plan-review' ? ' (plan review)' : ''))
    // 🔴 第三十二轮门槛 MEDIUM#2（核对为真）：群会话的 exit_plan_mode 在工具层被闸住 next() 后，
    //   原生通道**照样会发一条 plan-review 提问**进这条水位线——本服务层入口当时没判 p2p，
    //   计划审批卡（Approve/继续修改）还是会渲染进群，"不往群里投可点审批卡"只在半条路上成立。
    //   闸必须落在这个**唯一收口点**：工具层与这里的 plan-review 卡出自同一个 questionCardPayload
    //   （词面「计划已写好」），判据也必须是同一个 isP2pChat。
    //   ⚠️ 只闸 plan-review 这一种：普通提问卡是群协作的既有功能（用例 85/88/89 的转交提问），
    //   全量设闸会把群里合法的提问一并打死。
    // 🔴 第四十二轮门槛 审查项（核对为真）：局部布尔原来叫 `isPlanReview`，把 9104 的
    //   同名 helper **遮蔽**整段函数体——今天没调用点所以不是活 bug，但下一个在这里
    //   想用 helper 的人会拿到布尔当场 TypeError。局部改名，helper 名让出来。
    const planReviewGate = kind === 'plan-review'
      || String((questions[0] && questions[0].id) || '') === 'plan-review'
    if (planReviewGate && !isP2pChat(owner.bot, owner.chatId)) {
      console.log('[fs] plan-review 卡不作答：会话非确认私聊（群原生通道的计划审批也不发卡，转交原生 next） chat='
        + String(owner.chatId))
      return next()
    }
    return askUserQuestion(owner.bot, owner.chatId, questions, request.signal, agent.id)
  }

  // 每个飞书 agent 只挂一次；WeakSet 随 agent 回收失效，不泄漏、不需手工注销。
  const questionBoundAgents = new WeakSet()
  function bindFeishuAgentQuestions(agent) {
    if (!agent || typeof agent !== 'object') return
    if (questionBoundAgents.has(agent)) return
    const scope = agent.ctx
    if (!scope || typeof scope.on !== 'function') return
    questionBoundAgents.add(agent)
    // 2026-10-02 代码审查 high#1：同 approval —— agent.ctx 长生命周期，disposer 必须留住。
    const off = scope.on('user-questions/request', (request, next) => handleUserQuestionRequest(request, next, 'agent-scope'))
    if (typeof off === 'function') agentScopeDisposers.push(off)
    else console.log('[fs] user-questions/request: ⚠️ agent 作用域 disposer 不可用（监听可能跨代叠加）')
    console.log('[fs] user-questions/request: bound to agent scope for ' + agent.id)
  }

  ctx.on('user-questions/request', (request, next) => handleUserQuestionRequest(request, next, 'root'))

  return {
    pendingQuestions, questionByToken, recentQuestions,
    qKey, putQuestion, dropQuestion, rememberAnsweredQuestion,
    finalizeQuestionCard, askUserQuestion,
    isPlanReview, planApproveLabel, buildQuestionAnswer, questionCardPayload, questionResultCardPayload,
    optionDisplayLabel, optionButtonType, questionHint, planReviewButtonsRow, planGoalRow,
    handleUserQuestionRequest, bindFeishuAgentQuestions,
  }
}
