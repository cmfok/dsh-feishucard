// lib/card-watcher.mjs -- cross-generation card relay queue, live card watcher
// (table/size rotation, stall notices, orphan sealing), hot-reload card
// adoption, and reload interrupt announcements.
// Modular split: extracted from index.js; shared closure state arrives via
// `deps`. Selftest: node selftest-card-watcher-20261130.mjs

import { __turnIdentity } from '../identity-inject.mjs'
import {
  ANSWER_POINTER,
  CARD_MAX_TABLES,
  CARD_ROTATE_BLOCKS,
  CARD_ROTATE_BYTES,
  CARD_ROTATE_MIN_BLOCKS_FOR_BYTE_CHECK,
  CONCLUSION_POINTER,
  ROTATE_NOTICE_TABLES,
  SIDE_NOTICE_OLD,
  blocksBytes,
  dropWorkingPlaceholder,
  extractProcessText,
  makeCardState,
  nextCardStamp,
  rotateNoticeSize,
  rulerBlocks,
  sessionEvents,
  turnFailureReason,
  visibleFailureText,
} from './card-render.mjs'

export const CARD_RELAY_TTL_MS = 60000
export const CARD_RELAY_MAX = 24
export const RELOAD_NOTICE_WINDOW_MS = 120000

export function createCardWatcher(deps) {
  const {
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
    setGenerationDisposed,
    syncCard,
    scanCard,
    sendPlainText,
    shortHash,
    cardTableCount,
    findBotForChat,
    liveAgentsById,
    lastAssistantTextSince,
    mirrorTurnEndSeq,
    appendCardNotice,
    rotateLiveCardForChat,
  } = deps

  // Cross-generation card push relay queue (shared via globalThis).
  const cardRelay = globalThis.__fsCardRelay || (globalThis.__fsCardRelay = [])

  function relayCardPush(card, chatId, bot) {
    if (!card || !chatId) return
    if (cardRelay.some((it) => it.card === card)) return
    cardRelay.push({
      card,
      chatId,
      at: Date.now(),
      appId: String((bot && bot.cfg && bot.cfg.appId) || ''),
    })
    if (cardRelay.length > CARD_RELAY_MAX) {
      const evicted = cardRelay.splice(0, cardRelay.length - CARD_RELAY_MAX)
      for (const it of evicted) {
        const c = it && it.card
        if (c && !c.token && c.createOnRelay === true) {
          const owner = (it.appId && bots.get(it.appId)) || findBotForChat(it.chatId)
          console.log('[fs] relayed card push evicted (queue full), degrading: chat=' + it.chatId)
          relayCreateFallback(owner, it.chatId, c)
        }
      }
    }
    console.log('[fs] card push handed to next generation: chat=' + chatId
      + ' card=' + String(card.token || '-').slice(-8) + ' queued=' + cardRelay.length)
  }

  const hasRelayFor = (card) => Boolean(card) && cardRelay.some((it) => it.card === card
    && (it.card.token ? !it.card.circuitOpen : it.card.createOnRelay === true))

  function relayCreateFallback(bot, chatId, card) {
    if (card && card.relayFallbackDone) return
    const text = String((card && card.relayFallbackText) || '')
    if (!bot || !text) {
      console.log('[fs] relayed card create lost (no bot or no fallback text): chat=' + chatId)
      return
    }
    if (card) card.relayFallbackDone = true
    const holder = card && card.relayFallbackCard
    const holderPushable = Boolean(holder && holder.token
      && !holder.circuitOpen && Date.now() >= Number(holder.retryUntil || 0))
    if (holderPushable) {
      holder.blocks = (holder.blocks || [])
        .filter((b) => !(b && b.type === 'message' && b.text === CONCLUSION_POINTER))
      if (!(holder.blocks || []).some((b) => b && b.type === 'message' && b.text === text)) {
        holder.blocks.push({ type: 'message', text })
      }
      holder.footerMode = 'full'
      console.log('[fs] relayed card create degraded onto the process card: chat=' + chatId)
      const syncedBefore = Number(holder.lastSyncAt || 0)
      const rescuedBefore = Boolean(holder.rescued)
      try {
        void syncCard(bot, chatId, holder, true)
          .catch(() => { })
          .then(() => {
            const willBeRetried = Boolean(holder.token) && !holder.circuitOpen && !holder.rescued
              && Number(holder.retryUntil || 0) > Date.now()
            const delivered = (Number(holder.lastSyncAt || 0) > syncedBefore
              && Number(holder.failCount || 0) === 0)
              || Boolean(holder.rescued) !== rescuedBefore
              || cardRelay.some((queued) => queued.card === holder)
              || willBeRetried
            if (delivered) return
            console.log('[fs] relayed card degrade not delivered, falling back to plain text: chat=' + chatId)
            card.relayFallbackDone = false
            try { void sendPlainText(bot, chatId, text).catch(() => { }) } catch { }
          })
      } catch { }
      return
    }
    console.log('[fs] relayed card create degraded to plain text: chat=' + chatId)
    try { void sendPlainText(bot, chatId, text).catch(() => { }) } catch { }
  }

  function drainCardRelay() {
    if (!cardRelay.length) return
    const now = Date.now()
    for (let i = cardRelay.length - 1; i >= 0; i--) {
      const it = cardRelay[i]
      if (Number(it.card.lastPushedAt || 0) > it.at) {
        cardRelay.splice(i, 1)
        continue
      }
      const relayTtlFrom = Math.max(it.at, Number(it.card.retryUntil || 0))
      const createIntent = !it.card.token && it.card.createOnRelay === true
      if (!it.card.token && !createIntent) {
        if (now >= Number(it.card.retryUntil || 0) && now - relayTtlFrom > CARD_RELAY_TTL_MS) {
          console.log('[fs] relayed card push dropped (card never existed in this chat): chat=' + it.chatId)
          cardRelay.splice(i, 1)
        }
        continue
      }
      if (now < Number(it.card.retryUntil || 0)) continue
      const bot = (it.appId && bots.get(it.appId)) || findBotForChat(it.chatId)
      if (!bot) {
        if (now - relayTtlFrom > CARD_RELAY_TTL_MS) {
          console.log('[fs] relayed card push dropped (no bot for this chat within '
            + Math.round(CARD_RELAY_TTL_MS / 1000) + 's): card=' + String(it.card.token || '-').slice(-8)
            + (createIntent ? ' CONCLUSION LOST (no bot channel)' : ''))
          cardRelay.splice(i, 1)
        }
        break
      }
      const push = syncCard(bot, it.chatId, it.card, true).catch(() => { })
      if (createIntent) {
        void push.then(() => {
          if (cardRelay.some((queued) => queued.card === it.card)) {
            console.log('[fs] relayed card push re-queued mid-flight, not degrading: chat=' + it.chatId
              + ' card=' + String(it.card.token || '-').slice(-8))
            return
          }
          const degraded = !it.card.token && !it.card.rescued
          console.log('[fs] relayed card push ' + (degraded ? 'degraded' : 'delivered')
            + ': chat=' + it.chatId + ' card=' + String(it.card.token || '-').slice(-8))
          if (degraded) relayCreateFallback(bot, it.chatId, it.card)
        }).catch((error) => {
          console.log('[fs] relayed card push settle error: ' + String(error && error.message || error))
        })
      } else {
        console.log('[fs] relayed card push delivered: chat=' + it.chatId
          + ' card=' + String(it.card.token || '-').slice(-8))
      }
      cardRelay.splice(i, 1)
      break
    }
  }

  // Per-generation watcher registry + cross-generation adoptable card registry.
  const liveCardWatchers = new Set()
  const liveCardRegistry = globalThis.__fsLiveCards || (globalThis.__fsLiveCards = new Map())

  function agentIsRunning(agent) {
    try {
      const st = agent && agent.status
      if (st === 'idle') return false
      if (st === 'running') return true
      return true
    } catch { return true }
  }

  function sessionIsRunning(agent, sessionId) {
    try {
      if (!agent) return false
      if (String(agent.status || '') === 'running') return true
      const key = String(sessionId || (agent && agent.id) || '')
      return Boolean(key) && activeTurns.has(key)
    } catch { return false }
  }

  function liveCardForChat(chatId) {
    const hit = (e) => (e && e.card && e.card.status === 'running'
      && String(e.chatId || '') === String(chatId || '') ? e : null)
    for (const e of liveCardWatchers) { const found = hit(e); if (found) return found }
    for (const e of liveCardRegistry.values()) { const found = hit(e); if (found) return found }
    return null
  }

  function isLiveCardForChat(chatId, card) {
    if (!card) return false
    const seen = new Set()
    const stale = (entry) => {
      const oc = entry && entry.card
      if (!oc || oc === card || seen.has(oc)) return false
      seen.add(oc)
      return String(entry.chatId || '') === String(chatId || '')
        && oc.status === 'running'
        && Number(oc.bornSeq || 0) > Number(card.bornSeq || 0)
    }
    for (const entry of liveCardWatchers) { if (stale(entry)) return false }
    for (const entry of liveCardRegistry.values()) { if (stale(entry)) return false }
    return true
  }

  function sealFinishedAfterReload(agent, card, bot, chatId, why) {
    console.log('[fs] orphan card sealed after reload: chat=' + chatId
      + ' card=' + String((card.token || '-')).slice(-8) + ' why=' + why)
    card.sealing = true
    try { scanCard(agent, card) } catch (error) {
      console.log('[fs] orphan seal catch-up scan failed: ' + String(error && error.message || error))
    }
    card.status = 'sealed'
    card.idleMinutes = 0
    card.idleKind = ''
    dropWorkingPlaceholder(card)
    card.blocks.push({
      type: 'message',
      text: '♻️ 插件热重载：这一轮此刻已经不在跑了，卡面却还停在「正在工作中…'
        + '」（收尾那次卡片更新丢了，**由本实例补的封口**）。'
        + '卡上的内容就是它跑到哪儿的全部内容；你的请求没有丢，要继续请再发一句。',
    })
    try { void syncCard(bot, chatId, card, true).catch(() => { }) } catch { }
  }

  function closeAutoRoundCard(agent, card, bot, chatId, openedAt, kind, why, byReload) {
    if (!card) return
    card.sealing = true
    try { scanCard(agent, card) } catch (error) {
      console.log('[fs] goal catch-up scan failed: ' + String(error && error.message || error))
    }
    const closing = lastAssistantTextSince(agent, openedAt || 0)
    let promoted = false
    if (closing.seq !== undefined) {
      for (let i = card.blocks.length - 1; i >= 0; i--) {
        const block = card.blocks[i]
        if (block.type === 'note' && block.seq === closing.seq) {
          card.blocks[i] = { type: 'message', text: closing.text }
          promoted = true
          break
        }
      }
    }
    if (!promoted && closing.text) card.blocks.push({ type: 'message', text: closing.text })
    const failure = turnFailureReason(sessionEvents(agent.session), openedAt || 0)
    if (failure && !closing.text) {
      card.blocks.push({
        type: 'message',
        text: visibleFailureText(failure,
          (__turnIdentity && __turnIdentity.get(agent && agent.id) || {}).actor,
          { why: 'auto_round', chatId, botName: (bot && bot.cfg && bot.cfg.name) || '' },
          Boolean(bot && bot.cfg && bot.cfg.identityGuard)),
      })
    } else if (!closing.text && card.tools.size === 0) {
      card.blocks.push({ type: 'message', text: '⚠️ 本轮没有产生回复：上游没有给出失败标记（原因未上报 —— 见 dsh 日志／GUI）' })
    }
    const silent = !closing.text && card.tools.size === 0
    card.status = (failure || silent) ? 'error' : 'sealed'
    card.blocks.push({ type: 'message', text: (failure || silent) ? '❌ 本轮失败' : '✅ 本轮结束' })
    if (byReload) {
      card.blocks.push({
        type: 'message',
        text: '♻️ 插件热重载：这一轮**内容已经跑完**，只是收尾那次卡片更新丢了 ⇒ 由本实例补的封口。',
      })
    }
    console.log('[fs] auto card sealed: agent=' + String(agent && agent.id) + ' kind=' + (kind || 'goal')
      + ' failure=' + (failure ? failure.text : 'none') + ' silent=' + silent
      + (why ? ' why=' + why : '')
      + ' closing_hash=' + shortHash(String(closing.text || '')) + ' closing_len=' + String(closing.text || '').length
      + ' card=' + (card.token || '-') + ' blocks=' + card.blocks.length)
    try { void syncCard(bot, chatId, card, true).catch(() => { }) } catch { }
    try {
      const seq = mirrorTurnEndSeq(sessionEvents(agent.session))
      if (seq >= 0) mirrorSeen.set(String(agent && agent.id), seq)
    } catch { /* mirrorTick fallback covers this if advance fails */ }
  }

  function startCardWatcher(agent, card, bot, chatId, onTableBudget) {
    const entry = { agent, card, bot, chatId, stop: null }
    card.onSizeBudget = onTableBudget
    const sealAsFinished = (why) => {
      const re = liveCardRegistry.get(String(agent && agent.id))
      if (re && re.card === card && re.autoKind) {
        closeAutoRoundCard(agent, card, bot, chatId, Number(re.autoOpenedAt || 0), re.autoKind, why, true)
      } else {
        sealFinishedAfterReload(agent, card, bot, chatId, why)
      }
      try { stop() } catch { }
    }
    const timer = setInterval(() => {
      if (card.sealing) return
      try {
        const pendingNow = sessionEvents(agent.session)
        if (typeof onTableBudget === 'function') {
          const pending = pendingNow
          const from = Number.isFinite(card.cursor) ? card.cursor : 0
          if (pending.length > from) {
            if (cardTableCount(card) >= CARD_MAX_TABLES) { onTableBudget('tables'); return }
            const ruler = rulerBlocks(card)
            const overBlocks = ruler.length > CARD_ROTATE_BLOCKS
            const blocksB = !overBlocks && card.blocks.length > CARD_ROTATE_MIN_BLOCKS_FOR_BYTE_CHECK
              ? blocksBytes(ruler) : 0
            if (overBlocks || blocksB > CARD_ROTATE_BYTES) {
              console.log('[fs] coarse size ruler rotate: rulerBlocks=' + ruler.length
                + ' rawBlocks=' + card.blocks.length
                + ' blocksBytes=' + blocksB + ' limit=' + CARD_ROTATE_BYTES
                + ' mode=' + String(card.mode || '?') + ' card=' + String(card.token || '-').slice(-8))
              onTableBudget('size'); return
            }
          }
        }
        if (scanCard(agent, card, pendingNow)) {
          card.lastEventAt = Date.now()
          card.idleMinutes = 0
          card.idleKind = ''
          card.stallNotifiedAt = 0
          card.idleSince = 0
          void syncCard(bot, chatId, card, false).catch(() => {})
        } else if (card.status === 'running' && card.lastEventAt) {
          const mins = Math.floor((Date.now() - card.lastEventAt) / 60000)
          const pendingTools = Number(card.pendingTools || 0)
          const kind = pendingTools > 0 ? 'tools' : 'silent'
          if (kind === 'tools') {
            const running = [...card.tools.values()].filter((t) => t && t.status === 'running')
            card.idleToolName = running.length ? String(running[running.length - 1].name || '') : ''
          }
          const ownerAlive = activeTurns.has(String(agent && agent.id))
            || autoCards.has(String(agent && agent.id))
          const turnAlive = agentIsRunning(agent)
          if (!agentIsRunning(agent) && !ownerAlive) {
            if (!card.idleSince) card.idleSince = Date.now()
            if (Date.now() - card.idleSince >= CARD_ORPHAN_SEAL_MS) {
              sealAsFinished('turn finished but seal lost with the old generation')
              return
            }
          } else {
            card.idleSince = 0
          }
          const next = (mins >= DSH_IDLE_NOTICE_MIN && turnAlive) ? mins : 0
          if (next !== card.idleMinutes) {
            card.idleMinutes = next
            card.idleKind = next > 0 ? kind : ''
            void syncCard(bot, chatId, card, false).catch(() => {})
          }
          const threshold = kind === 'tools' ? DSH_TOOL_NOTICE_MIN : DSH_STALL_NOTICE_MIN
          if (mins >= threshold
            && Date.now() - Number(card.stallNotifiedAt || 0) >= DSH_NOTICE_REPEAT_MS) {
            if (!isLiveCardForChat(chatId, card)) {
              console.log('[fs] stall notice suppressed: stale card chat=' + chatId
                + ' card=' + String((card.token || '-')).slice(-8) + ' kind=' + kind + ' mins=' + mins)
              card.status = 'sealed'
              dropWorkingPlaceholder(card)
              try { void syncCard(bot, chatId, card, true).catch(() => { }) } catch { }
              try { stop() } catch { }
              return
            }
            if (!agentIsRunning(agent)) {
              console.log('[fs] stall notice suppressed: agent idle (turn already over) chat=' + chatId
                + ' card=' + String((card.token || '-')).slice(-8) + ' kind=' + kind + ' mins=' + mins)
              card.stallNotifiedAt = Date.now()
              return
            }
            if (Number(card.stallNoticeCount || 0) >= DSH_STALL_NOTICE_MAX) {
              console.log('[fs] stall notice suppressed: reached cap chat=' + chatId
                + ' card=' + String((card.token || '-')).slice(-8) + ' kind=' + kind
                + ' mins=' + mins + ' count=' + card.stallNoticeCount)
              card.stallNotifiedAt = Date.now()
              return
            }
            card.stallNotifiedAt = Date.now()
            const running = [...card.tools.values()].filter((t) => t && t.status === 'running')
            const toolName = card.idleToolName || (running.length ? String(running[running.length - 1].name || '') : '')
            const note = kind === 'tools'
              ? '🔧 我还在跑工具' + (toolName ? ' `' + toolName + '`' : '')
                + '（已 ' + mins + ' 分钟）。这是**正常**的，不是卡住 —— 跑完我会继续往下做。'
              : '⏳ 上游已经 ' + mins + ' 分钟**没有回包**（模型侧卡住／网络慢，不是卡片坏了，'
                + '也不是我在埋头干活）。这一轮还挂着：发 /stop 结束它，或者直接再说一句都行。'
                + '（同一轮最多提醒 ' + DSH_STALL_NOTICE_MAX + ' 次，之后不再刷屏。）'
            if (kind === 'tools') {
              card.stallNoticeCount = Number(card.stallNoticeCount || 0) + 1
              appendCardNotice(bot, chatId, '🔧 还在跑', note, 'grey-50')
              console.log('[fs] stall notice -> card only (tools running): chat=' + chatId + ' mins=' + mins)
            } else {
              void sendPlainText(bot, chatId, note).then(() => {
                card.stallNoticeCount = Number(card.stallNoticeCount || 0) + 1
                console.log('[fs] stall notice sent: chat=' + chatId + ' kind=' + kind + ' mins=' + mins)
                rotateLiveCardForChat(chatId, SIDE_NOTICE_OLD)
              }, (error) => {
                console.log('[fs] stall notice send failed (额度不扣，等下一个静默窗口重试): '
                  + String(error && error.message || error))
              })
            }
          }
        }
      } catch (error) {
        console.log('[fs] card watcher error: ' + String(error && error.message || error))
      }
    }, CARD_POLL_INTERVAL)

    const stop = () => {
      clearInterval(timer)
      liveCardWatchers.delete(entry)
      if (liveCardRegistry.get(String(agent.id)) === entry) liveCardRegistry.delete(String(agent.id))
      if (card.onSizeBudget === onTableBudget) card.onSizeBudget = null
    }

    const staleCandidates = []
    const staleSeen = new Set()
    for (const e of liveCardWatchers) {
      if (e && e.card && !staleSeen.has(e.card)) { staleSeen.add(e.card); staleCandidates.push(e) }
    }
    for (const e of liveCardRegistry.values()) {
      if (e && e.card && !staleSeen.has(e.card)) { staleSeen.add(e.card); staleCandidates.push(e) }
    }
    for (const old of staleCandidates) {
      const oldCard = old && old.card
      if (!old || old === entry || oldCard === card) continue
      if (String(old.agent && old.agent.id) !== String(agent && agent.id)) continue
      try { old.stop() } catch { }
      if (oldCard && oldCard.status === 'running') {
        oldCard.sealing = true
        oldCard.status = 'sealed'
        dropWorkingPlaceholder(oldCard)
        oldCard.blocks.push({
          type: 'message',
          text: oldCard.failedTooLarge
            ? rotateNoticeSize()
            : '✅ 本卡已收口，后续内容见下方新卡。',
        })
        try { void syncCard(old.bot, old.chatId, oldCard, true).catch(() => { }) } catch { }
      }
      const bornOf = (c) => (c && c.bornSeq !== undefined && c.bornSeq !== null ? String(c.bornSeq) : '-')
      console.log('[fs] stale watcher stopped: agent=' + String(agent && agent.id)
        + ' old=' + String((oldCard && oldCard.token) || '-').slice(-8)
        + ' new=' + String((card && card.token) || '-').slice(-8)
        + ' born=' + bornOf(oldCard) + '/' + bornOf(card))
    }
    entry.stop = stop
    liveCardWatchers.add(entry)
    liveCardRegistry.set(String(agent.id), entry)
    return stop
  }

  function disposeWatcherOnUnload() {
    setGenerationDisposed(true)
    console.log('[fs] dispose(热重载): 本代已标记 disposed（此后本代一切卡片推送被拦截）')
    try {
      const interrupted = []
      for (const [agentId, entry] of Array.from(activeTurns)) {
        if (!entry || !entry.bot || !entry.chatId) continue
        interrupted.push({
          sessionId: String(agentId),
          chatId: String(entry.chatId),
          appId: String((entry.bot.cfg && entry.bot.cfg.appId) || ''),
        })
      }
      if (interrupted.length > 0) {
        globalThis.__fsReloadHint = { at: Date.now(), items: interrupted }
        console.log('[fs] dispose(热重载): 登记 ' + interrupted.length + ' 个可能被中断的回合（由新实例播报）')
      }
    } catch (error) {
      console.log('[fs] dispose(热重载): 登记中断线索失败 ' + String(error && error.message || error))
    }
    try {
      let unbound = 0
      for (const off of agentScopeDisposers.splice(0)) {
        try { off() } catch (error) {
          console.log('[fs] dispose(热重载): 某个 agent 作用域监听注销失败 ' + String(error && error.message || error))
        } finally { unbound += 1 }
      }
      if (unbound > 0) console.log('[fs] dispose(热重载): 注销 ' + unbound + ' 个 agent 作用域监听（防跨代叠加）')
    } catch (error) {
      console.log('[fs] dispose(热重载): 注销 agent 作用域监听失败 ' + String(error && error.message || error))
    }
    const keep = Array.from(liveCardRegistry.entries())
    const n = liveCardWatchers.size
    for (const entry of Array.from(liveCardWatchers)) {
      try { entry.stop() } catch { }
    }
    for (const [key, value] of keep) {
      if (!liveCardRegistry.has(key)) liveCardRegistry.set(key, value)
    }
    if (n > 0) console.log('[fs] dispose(热重载): 停掉 ' + n + ' 个 watcher（卡片留给新实例续卡）')
    for (const timer of cardRetryTimers.values()) { try { clearTimeout(timer) } catch { } }
    cardRetryTimers.clear()
  }

  function markAutoRound(agent, kind, openedAt) {
    const re = liveCardRegistry.get(String(agent && agent.id))
    if (!re) return
    re.autoKind = kind || 'goal'
    re.autoOpenedAt = Number(openedAt || 0)
  }

  function rotateAdoptedCard(agent, reason, oldText) {
    const key = String(agent && agent.id)
    const entry = liveCardRegistry.get(key)
    if (!entry || !entry.card) return
    const old = entry.card
    const fresh = makeCardState(agent, old)
    fresh.cursor = old.cursor
    fresh.footerMode = 'bare'
    old.sealing = true
    old.status = 'sealed'
    dropWorkingPlaceholder(old)
    old.blocks.push({
      type: 'message',
      text: oldText || (reason === 'size' ? rotateNoticeSize() : ROTATE_NOTICE_TABLES),
    })
    try { void syncCard(entry.bot, entry.chatId, old, true).catch(() => { }) } catch { }
    try { void syncCard(entry.bot, entry.chatId, fresh, true).catch(() => { }) } catch { }
    entry.card = fresh
    if (entry.stop) { try { entry.stop() } catch { } }
    const keepKind = entry.autoKind
    const keepOpenedAt = entry.autoOpenedAt
    entry.stop = startCardWatcher(agent, fresh, entry.bot, entry.chatId, (r) => rotateAdoptedCard(agent, r))
    if (keepKind) markAutoRound(agent, keepKind, keepOpenedAt)
    console.log('[fs] 续卡通道：表格换卡 card=' + String(fresh.token || '-').slice(-8))
  }

  function expandTruncatedNotes(agent, card) {
    try {
      const liveEvents = sessionEvents(agent.session)
      let expanded = 0
      for (let i = 0; i < card.blocks.length; i++) {
        const b = card.blocks[i]
        if (!b || b.type !== 'note' || b.seq === undefined) continue
        let full = ''
        for (let k = liveEvents.length - 1; k >= 0; k--) {
          const ev = liveEvents[k]
          if (!ev || ev.seq === undefined) continue
          if (ev.seq === b.seq) {
            if (ev.type === 'assistant/message') full = extractProcessText(ev.data && ev.data.message)
            break
          }
          if (ev.seq < b.seq) break
        }
        if (full && full.length > String(b.text || '').length) {
          card.blocks[i] = { type: 'note', seq: b.seq, text: full }
          expanded++
        }
      }
      if (expanded > 0) console.log('[fs] 插话封口：还原 ' + expanded + ' 段被截断的过程正文')
    } catch (error) {
      console.log('[fs] 插话封口还原失败（不影响换卡）: ' + String(error && error.message || error))
    }
  }

  function splitAdoptedCard(agent, notice) {
    const entry = liveCardRegistry.get(String(agent && agent.id))
    if (!entry || !entry.card || entry.card.status !== 'running') return false
    const old = entry.card
    expandTruncatedNotes(agent, old)
    const fresh = makeCardState(agent, old)
    fresh.cursor = sessionEvents(agent.session).length
    fresh.footerMode = 'bare'
    old.sealing = true
    old.status = 'sealed'
    dropWorkingPlaceholder(old)
    old.blocks.push((notice && notice.old)
      || { type: 'message', text: ANSWER_POINTER })
    try { void syncCard(entry.bot, entry.chatId, old, true).catch(() => { }) } catch { }
    if (notice && notice.fresh) fresh.blocks.push(notice.fresh)
    fresh.blocks.push({ type: 'message', text: '继续处理中…' })
    try { void syncCard(entry.bot, entry.chatId, fresh, true).catch(() => { }) } catch { }
    entry.card = fresh
    if (entry.stop) { try { entry.stop() } catch { } }
    const keepKind75 = entry.autoKind
    const keepOpenedAt75 = entry.autoOpenedAt
    entry.stop = startCardWatcher(agent, fresh, entry.bot, entry.chatId, (r) => rotateAdoptedCard(agent, r))
    if (keepKind75) markAutoRound(agent, keepKind75, keepOpenedAt75)
    console.log('[fs] 续卡通道：插话/答题换卡 card=' + String(fresh.token || '-').slice(-8))
    return true
  }

  // Called synchronously during apply() right after cardSend + cardWatcher are ready.
  function adoptLiveCardsOnBoot() {
    for (const [key, entry] of Array.from(liveCardRegistry.entries())) {
      try {
        const card = entry && entry.card
        if (!entry || !card || !entry.agent || !entry.bot || !entry.chatId
          || card.status === 'sealed' || card.status === 'error') {
          liveCardRegistry.delete(key)
          continue
        }
        const idleFor = Date.now() - Number(card.lastEventAt || 0)
        if (!agentIsRunning(entry.agent) && !activeTurns.has(key) && !autoCards.has(key)
          && idleFor >= CARD_ORPHAN_SEAL_MS) {
          if (entry.autoKind) {
            closeAutoRoundCard(entry.agent, card, entry.bot, entry.chatId,
              Number(entry.autoOpenedAt || 0), entry.autoKind, 'adopt-skip: auto round over', true)
          } else {
            sealFinishedAfterReload(entry.agent, card, entry.bot, entry.chatId,
              'adopt-skip: agent idle and turn not owned')
          }
          liveCardRegistry.delete(key)
          console.log('[fs] 热重载续卡：补封口（不接管）agent=' + key
            + ' card=' + String(card.token || '-').slice(-8) + ' idleFor=' + idleFor + 'ms')
          continue
        }
        if (!isLiveCardForChat(entry.chatId, card)) {
          card.sealing = true
          card.status = 'sealed'
          dropWorkingPlaceholder(card)
          card.blocks.push({ type: 'message', text: '♻️ 插件热重载：本卡已不是当前这张，停止更新（后续内容见下方卡片）。' })
          try { void syncCard(entry.bot, entry.chatId, card, true).catch(() => { }) } catch { }
          liveCardRegistry.delete(key)
          console.log('[fs] 热重载续卡：跳过（已不是当前卡）agent=' + key
            + ' card=' + String(card.token || '-').slice(-8))
          continue
        }
        card.bornSeq = nextCardStamp()
        let caughtUp = false
        try { caughtUp = Boolean(scanCard(entry.agent, card)) } catch (error) {
          console.log('[fs] 热重载续卡补扫失败: ' + String(error && error.message || error))
        }
        if (caughtUp) card.lastEventAt = Date.now()
        const unpushed = Number(card.lastScannedAt || 0) > Number(card.lastPushedAt || 0)
        if (caughtUp || unpushed) {
          try { void syncCard(entry.bot, entry.chatId, card, true).catch(() => { }) } catch { }
        }
        console.log('[fs] 热重载续卡：接管 agent=' + key + ' card=' + String(card.token || '-').slice(-8)
          + ' blocks=' + card.blocks.length + ' catchup=' + caughtUp + ' unpushed=' + unpushed)
        const keepKindAdopt = entry.autoKind
        const keepOpenedAtAdopt = entry.autoOpenedAt
        entry.stop = startCardWatcher(entry.agent, card, entry.bot, entry.chatId, (r) => rotateAdoptedCard(entry.agent, r))
        if (keepKindAdopt) markAutoRound(entry.agent, keepKindAdopt, keepOpenedAtAdopt)
      } catch (error) {
        console.log('[fs] 热重载续卡失败（不影响其它功能）: ' + String(error && error.message || error))
      }
    }
  }

  function reviveCardForChat(sessionId, chatId, bot) {
    try {
      const agent = liveAgentsById().get(String(sessionId))
      if (!agent) return { kind: 'no-agent' }
      if (!agentIsRunning(agent)) return { kind: 'idle', agent }
      if (liveCardForChat(chatId)) return { kind: 'mirrored', agent }
      const card = makeCardState(agent)
      card.cursor = sessionEvents(agent.session).length
      card.blocks.push({
        type: 'message',
        text: '♻️ 插件热重载：这一轮仍在进行，旧卡没跟过来 —— 已新建这张卡**从当前进度继续**'
          + '（不重发之前的内容，也不让 agent 重跑）。',
      })
      void syncCard(bot, chatId, card, true).catch(() => { })
      startCardWatcher(agent, card, bot, chatId, (r) => rotateAdoptedCard(agent, r))
      console.log('[fs] reload revive: new card chat=' + chatId + ' agent=' + sessionId
        + ' cursor=' + card.cursor)
      return { kind: 'revived', agent, card }
    } catch (error) {
      console.log('[fs] reload revive failed: ' + String(error && error.message || error))
      return { kind: 'unknown' }
    }
  }

  function reloadNoticeText(kind) {
    if (kind === 'mirrored') {
      return '♻️ 插件已热重载：**这一轮没被打断，还在跑**，卡片继续在原来那张上更新。'
        + '我没有给 agent 发任何消息，也不会让它重跑。'
    }
    if (kind === 'revived') {
      return '♻️ 插件已热重载：这一轮还在跑，但原来的卡片没跟到新实例 —— '
        + '已**新建一张卡从当前进度继续镜像**（之前的内容不重发，agent 也不会重跑）。'
    }
    if (kind === 'idle') {
      return '♻️ 插件已热重载：这一轮此刻已经不在跑了（跑完或被重载打断，dsh 没上报是哪种）。'
        + '卡面若还停在「正在工作中…」，本实例会补一次封口；你的请求没有丢，要继续请再发一句。'
    }
    if (kind === 'no-agent') {
      return '♻️ 插件已热重载：这个会话的 agent 已不在本实例（多半 dsh 也重启了），这一轮我没有接管。'
        + '要继续请再发一句。'
    }
    return '♻️ 插件已热重载：这一轮的接管状态我暂时判不准（原因已记日志 '
      + '`[fs] reload revive failed`）。如果卡片停住了，你回我一句即可。'
  }

  function announceReloadInterrupts(attempt) {
    const hint = globalThis.__fsReloadHint
    if (!hint) return
    const items = Array.isArray(hint.items) ? hint.items : []
    const tries = Number(attempt) || 0
    if (!items.length || Date.now() - Number(hint.at || 0) > RELOAD_NOTICE_WINDOW_MS) {
      globalThis.__fsReloadHint = null
      return
    }
    if (bots.size === 0) {
      if (tries < 30) setTimeout(() => announceReloadInterrupts(tries + 1), 300)
      return
    }
    globalThis.__fsReloadHint = null
    const notified = globalThis.__fsReloadNotified || (globalThis.__fsReloadNotified = new Map())
    for (const [key, at] of Array.from(notified)) {
      if (Date.now() - Number(at || 0) > RELOAD_NOTICE_WINDOW_MS) notified.delete(key)
    }
    for (const item of items) {
      try {
        const sessionId = String((item && item.sessionId) || '')
        const chatId = String((item && item.chatId) || '')
        if (!sessionId || !chatId) continue
        if (notified.has(sessionId)) continue
        const bot = bots.get(String((item && item.appId) || '')) || Array.from(bots.values())[0]
        if (!bot) continue
        notified.set(sessionId, Date.now())
        const state = reviveCardForChat(sessionId, chatId, bot)
        const reloadNotice = reloadNoticeText(state.kind)
        if (state.kind === 'mirrored' || state.kind === 'revived') {
          appendCardNotice(bot, chatId, '♻️ 已热重载', reloadNotice, 'grey-50')
        } else {
          void sendPlainText(bot, chatId, reloadNotice).catch(() => { })
        }
        console.log('[fs] hot reload interrupt notice: agent=' + sessionId + ' chat=' + chatId
          + ' state=' + state.kind)
      } catch (error) {
        console.log('[fs] hot reload interrupt notice failed: ' + String(error && error.message || error))
      }
    }
  }

  return {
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
    disposeWatcherOnUnload,
    markAutoRound,
    rotateAdoptedCard,
    expandTruncatedNotes,
    splitAdoptedCard,
    adoptLiveCardsOnBoot,
    reviveCardForChat,
    reloadNoticeText,
    announceReloadInterrupts,
  }
}
