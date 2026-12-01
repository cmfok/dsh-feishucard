// lib/session-state.mjs -- per-bot config/state files, date anchor, dedicated
// agent sessions (create/resume/preset mount), empty-reply heal budget, chat
// bookkeeping (loadChats/persistChats) and the preset-mount probe.
// Modular split: extracted from index.js; shared closure state of
// the old apply() arrives via `deps`. Selftest:
// node selftest-session-state-20261130.mjs

import { homedir } from 'node:os'

import {
  chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, unlinkSync,
} from 'node:fs'

import { createHash } from 'node:crypto'

import { dirname, join } from 'node:path'

import { buildHealHandoff } from '../heal-handoff.mjs'
import { modelSourceText, sessionEvents } from './card-render.mjs'


export function createSessionState(deps) {
  const {
    ctx, FOOTER_STRIP_RE, SESSION_GEN, attachSessionToWorkspace, currentModelOf,
    getLoadMessageIndex,
  } = deps

  // ---- config -------------------------------------------------------------
  // Config/state live under ~/.dsh-feishucard by default; FS_CONFIG_DIR
  // overrides the base directory (used by tests, and for multi-profile
  // setups).
  const configDir = () => process.env.FS_CONFIG_DIR || join(homedir(), '.dsh-feishucard')
  const configPath = () => join(configDir(), 'feishu.config.json')
  const statePathFor = (appId) => join(
    configDir(), 'state-' + String(appId).replace(/[^a-zA-Z0-9]/g, '') + '.json',
  )

  // One-time migration: if our own config dir has no config yet but the
  // legacy ecosystem path (~/.cc-connect, used by the third-party plugin we
  // replaced) has one, copy it over so users keep their bots without
  // re-entering credentials. Runs once at boot.
  function migrateLegacyConfig() {
    try {
      const own = configPath()
      if (existsSync(own)) return
      const legacy = join(homedir(), '.cc-connect', 'feishu.config.json')
      if (!existsSync(legacy)) return
      mkdirSync(configDir(), { recursive: true })
      writeFileSync(own, readFileSync(legacy, 'utf8'))
      console.log('[fs] migrated config from legacy ' + legacy + ' to ' + own)
    } catch (error) {
      console.log('[fs] legacy config migration skipped: ' + String(error && error.message || error))
    }
  }

  // ---- 内部记录 日期锚注入器（2026-10-14 定稿，双条件 ≤1次/天/会话，追加式）--------
  // 背景：长会话跨天续跑、内核与桥都不注入日期、get_now 授权断裂（内部记录）⇒ 模型只能
  // 从历史旧日期「猜今天」（实锤：10-14 当天日报被记成 10-10）。判据一行话：state.last
  // 不等于今天 ⇒ 注（首次出现＝无记录；跨天＝日期变了）；同日 ⇒ 不注（天然去重）。
  // 锚是纯数据一行、拼在当轮消息最前（**追加式不回写历史**——改历史=缓存失效，维护者 明确关注点）；
  // 状态按 "<appId>|<chatId>" 记最近注入日期，落盘 date-anchor.json（同 message-index 目录）。
  // 状态丢失（删档/换机）＝所有 chat 按新会话多注一次锚，幂等无害，无需复杂重建。
  const dateAnchorState = new Map()     // "<appId>|<chatId>" -> 'YYYY-MM-DD'
  const WEEKDAYS_CN = ['日', '一', '二', '三', '四', '五', '六']
  function dateAnchorPath() {
    return join(configDir(), 'date-anchor.json')
  }
  function localDateStr(d = new Date()) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
  }
  function loadDateAnchorState() {
    try {
      const obj = JSON.parse(readFileSync(dateAnchorPath(), 'utf8') || '{}')
      for (const [k, v] of Object.entries(obj || {})) {
        if (k && typeof v === 'string') dateAnchorState.set(k, v)
      }
      if (dateAnchorState.size > 0) console.log('[fs] date-anchor state loaded: ' + dateAnchorState.size + ' chats')
    } catch { /* 无文件＝全新状态：各 chat 按新会话注一次锚 */ }
  }
  // 返回今天的锚行（含尾换行）或 ''（同日已注/判据异常——锚失败绝不挡消息）。
  // 用服务器本地时区（生产 CST）。
  // 0.8.16 更正（修法 7）：旧注释举的三个例子里**只有一个仍成立**——「卡片失败回执」那条
  //   `handleInbound(bot, {…, _internal: true, …})`（卡片被拒后回注的系统提示）至今在跑，且与本判断
  //   同径：内部记录 端到端 E4b ★判别条实测过「某 chat 当天首进 agent 的是这条合成轮 ⇒ 它照样带锚并写状态」。
  //   「热重载续跑」的注入腿 2026-10-04 已整段删除（见本文件 hot reload notice 处说明），「归档调度」代码里从来没有。
  //   另记一条边界：命令失败回注那条走 `agent.send`、不经 `handleInbound` ⇒ **天然不带锚**，别把它算进"合成轮"。
  function dateAnchorFor(bot, chatId) {
    try {
      const now = new Date()
      const today = localDateStr(now)
      const key = String((bot.cfg && bot.cfg.appId) || '') + '|' + String(chatId || '')
      if (dateAnchorState.get(key) === today) return ''
      dateAnchorState.set(key, today)
      try { writeFileSync(dateAnchorPath(), JSON.stringify(Object.fromEntries(dateAnchorState))) } catch { }
      return '【日期锚】' + today + ' 星期' + WEEKDAYS_CN[now.getDay()] + '\n'
    } catch (error) {
      console.log('[fs] date-anchor judge failed (skip): ' + String(error && error.message || error))
      return ''
    }
  }
  loadDateAnchorState()

  // Explicit init called right after cardSend is constructed in index.js so
  // getLoadMessageIndex() never hits cardSend's TDZ during createSessionState().
  function loadMessageIndexNow() {
    try {
      const fn = typeof getLoadMessageIndex === 'function' ? getLoadMessageIndex() : null
      const loaded = typeof fn === 'function' ? fn() : 0
      if (loaded > 0) console.log('[fs] message index loaded: ' + loaded + ' entries')
      return loaded
    } catch (error) {
      console.log('[fs] message index load skipped: ' + String(error && error.message || error))
      return 0
    }
  }

  const workspaceRoot = () => {
    const sp = ctx.get('sandboxPolicy')
    return sp && typeof sp.workspaceRoot === 'string' ? sp.workspaceRoot : undefined
  }

  // Accept { bots: [...] } and the legacy single-bot object shape.
  function normalizeConfig(raw) {
    const value = raw && typeof raw === 'object' ? raw : {}
    let list = Array.isArray(value.bots) ? value.bots : []
    if (list.length === 0 && typeof value.appId === 'string' && value.appId) {
      list = [value]
    }
    const cleaned = []
    for (const bot of list) {
      if (!bot || typeof bot !== 'object') continue
      const appId = typeof bot.appId === 'string' ? bot.appId.trim() : ''
      if (!appId) continue
      cleaned.push({
        name: typeof bot.name === 'string' && bot.name.trim() ? bot.name.trim() : appId,
        workspace: typeof bot.workspace === 'string' ? bot.workspace : '',
        fileInbox: typeof bot.fileInbox === 'string' ? bot.fileInbox.trim() : '',
        appId,
        appSecret: typeof bot.appSecret === 'string' ? bot.appSecret : '',
        reactionEmoji: typeof bot.reactionEmoji === 'string' ? bot.reactionEmoji : undefined,
        ownerOpenId: typeof bot.ownerOpenId === 'string' ? bot.ownerOpenId : '',
        // 2026-09-16：目标模式（goal round）过程卡开关；未设置=开（可用环境变量全局关）
        notifyGoalRounds: typeof bot.notifyGoalRounds === 'boolean' ? bot.notifyGoalRounds : undefined,
        // 2026-09-21：后台回执轮（子代理／后台 job 完成把模型唤醒）过程卡开关；未设置=开
        notifyAgentNotices: typeof bot.notifyAgentNotices === 'boolean' ? bot.notifyAgentNotices : undefined,
        // 2026-10-01 修复（smoke 38 抓出）：此前**漏在白名单外** ⇒ 配置里写了也被丢掉，
        // 文档承诺的「bot 配置优先（10s 热读、免重启）」实际不成立（只有 env／默认值生效）。
        splitConclusionMinMs: (Number.isFinite(Number(bot.splitConclusionMinMs)) && Number(bot.splitConclusionMinMs) >= 0)
          ? Number(bot.splitConclusionMinMs) : undefined,
        // 2026-10-03：审批单卡通道开关（**默认关**——不写就是关）。
        // ⚠️ 必须进白名单：本函数是**白名单归一化**，漏在这里 ⇒ 配置里写了也被丢掉
        //（本仓在 splitConclusionMinMs 上踩过一模一样的坑，见上面那条注释）。
        approvalForm: typeof bot.approvalForm === 'boolean' ? bot.approvalForm : undefined,
        // 0.7.17（两模式）：full（缺省＝现状行为）| stable（员工显示层收起）。热读，10 秒生效。
        // ⚠️ 必须进白名单：本函数是白名单归一化，漏在这里 ⇒ 配置里写了也被丢（splitConclusionMinMs 同坑）。
        mode: (typeof bot.mode === 'string' && bot.mode.toLowerCase() === 'stable') ? 'stable' : undefined,
        // 0.7.18（身份闸门）：**默认关** —— 不写就是关（上游用户不一定需要这个功能；2026-10-04 定）。
        // 打开后：入站按 `open_id` 查身份表 ⇒ 工具入参里的身份字段一律被覆写成表里的真值；
        //        拿不到身份则拒绝执行（fail-closed）。
        // 关闭时（内部记录·配套改动 方案A 第一步起）：不判权，但**也不再原样转发模型自报身份**——
        //        飞书回合入参里的严格身份键（open_id/union_id/person_id/sender_open_id/sender_union_id）
        //        用入站事件权威值覆写、无真值可核则剔除＋`identity guard-off sanitize` 留痕；
        //        非飞书回合（GUI/子代理/定时）不受影响。开闸环境见 decisions/2026-10-30-identityGuard机器开关矩阵.md。
        // ⚠️ 必须进白名单：本函数是白名单归一化，漏在这里 ⇒ 配置里写了也被丢（splitConclusionMinMs 同坑）。
        identityGuard: typeof bot.identityGuard === 'boolean' ? bot.identityGuard : undefined,
        // 0.8.4（A5/A6 能力审批表）：**默认关**（2026-10-06「身份闸先全关，验证时挑一个账号」）。
        // 打开后：切模型/目标模式/计划模式/答复审批单这四类动作先查 `capability_grants.json`，
        //        无有效授权 ⇒ 拒 + 向审批人私聊发申请卡（有效期三档由审批人选）。
        // 审批人 open_id 不写则回落 `ownerOpenId`。⚠️ 白名单坑同 splitConclusionMinMs。
        capabilityGuard: typeof bot.capabilityGuard === 'boolean' ? bot.capabilityGuard : undefined,
        capabilityApproverOpenId: typeof bot.capabilityApproverOpenId === 'string'
          && bot.capabilityApproverOpenId ? bot.capabilityApproverOpenId : undefined,
        // 0.8.4（A2/A3 两模式独立开关，维护者 内部记录「三个独立开关，默认全关」＋ 内部记录「plan/goal
        // 至今没有真开关」）：**默认关** —— 不写就是关。关 ⇒ `/plan`、`/goal` 不受理（可见回执），
        // 加上 approvalForm 共三个正交开关。开 ⇒ 还要过能力闸（按人查表，A5）。
        // ⚠️ 白名单坑同 splitConclusionMinMs。
        planEnabled: typeof bot.planEnabled === 'boolean' ? bot.planEnabled : undefined,
        goalEnabled: typeof bot.goalEnabled === 'boolean' ? bot.goalEnabled : undefined,
        // 0.8.0（P0-6 可选接力）：**默认 self_only = 现状门一字不动**（2026-10-04 防互刷裁决）。
        // mentions_any=转"@了任意其它 bot"的消息；all=全部群消息转发；off=全部丢弃。
        // groupRelayChats 按群覆盖（oc_x -> 模式）。⚠️ 白名单坑同 splitConclusionMinMs。
        groupRelay: ['mentions_any', 'all', 'off', 'self_only'].includes(bot.groupRelay)
          ? bot.groupRelay : undefined,
        groupRelayChats: (bot.groupRelayChats && typeof bot.groupRelayChats === 'object')
          ? Object.fromEntries(Object.entries(bot.groupRelayChats)
            .filter(([, v]) => ['mentions_any', 'all', 'off', 'self_only'].includes(String(v)))
            .map(([k, v]) => [String(k), String(v)]))
          : undefined,
        // 0.8.5（内部记录 per-bot 预设）：**默认不写＝挂全局默认预设（现行为一字不动）**。
        // 写了 ⇒ 该 bot 的 create/resume 会话按 id 挂载指定 agent 预设（registry `mount(ctx, id?)`
        // 官方通道）；id 不存在 ⇒ registry 抛 agent-preset/not-found ⇒ mount 失败日志可见，
        // **不做静默回落**（回落＝把配置错误捂成正常）。用途：把第三方工具只挂进专用预设、
        // 各 bot 指定各自预设，收掉「default 预设＝全员可见」的跨 bot 暴露面。
        // ⚠️ 必须进白名单：本函数是白名单归一化，漏在这里 ⇒ 配置里写了也被丢（splitConclusionMinMs 同坑）。
        agentPreset: (typeof bot.agentPreset === 'string' && bot.agentPreset.trim())
          ? bot.agentPreset.trim() : undefined,
      })
    }
    return cleaned
  }

  // 0.7.22（交接清单#5 安全项）：helper 的凭证改走**文件路径**，不再上命令行。
  //   原因：`node helper.cjs <appId> <appSecret>` 里的 appSecret 原文会被同机任何
  //   账号 `ps aux` 看到（服务器上有 7 个 agt* 账号）。文件落在配置目录内，与
  //   feishu.config.json 同级、同暴露面，权限收紧到 0600。
  //   文件名用 appId 的 sha256（0.7.22 独立审查 LOW）：脱敏字符直接删除会让
  //   `cli_a+1` 与 `cli_a1` 映射到同一个文件 ⇒ 一个 helper 可能读到另一个 bot 的凭证。
  //   保留可读前缀只为便于人工排查，唯一性由哈希保证。
  const credPathFor = (appId) => join(
    configDir(),
    'helper-cred-' + String(appId).replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)
    + '-' + createHash('sha256').update(String(appId)).digest('hex').slice(0, 12) + '.json',
  )
  function writeHelperCred(appId, appSecret) {
    const target = credPathFor(appId)
    mkdirSync(configDir(), { recursive: true })
    writeFileSync(target, JSON.stringify({ appId, appSecret }), { mode: 0o600 })
    // Windows 忽略 mode，Linux/macOS 上覆盖写也可能沿用旧权限 → 显式 chmod
    try { chmodSync(target, 0o600) } catch { /* 尽力而为 */ }
    return target
  }
  // 只在 bot 从配置里被删除时清 —— **不在 helper 停止/dispose 时清**：
  //   ① 热重载后新代会立刻重新 spawn，而删除与"新代写文件→helper 首次读"之间存在竞争窗口，
  //      删早了会把自家连接打死（实测 --cred 读不到时 helper 直接中止，这是有意为之的 fail-closed）；
  //   ② 同一个 appSecret 本来就明文常驻在同目录的 feishu.config.json 里，
  //      多留一个 0600 副本不增加暴露面。真要收窄得先解决配置本身。
  function removeHelperCred(appId) {
    try { unlinkSync(credPathFor(appId)) } catch { /* 不存在或无权限：无需处理 */ }
  }

  async function readConfig() {
    try {
      const target = configPath()
      if (!existsSync(target)) return []
      return normalizeConfig(JSON.parse(readFileSync(target, 'utf8')))
    } catch {
      return []
    }
  }

  function readState(appId) {
    try {
      const target = statePathFor(appId)
      if (!existsSync(target)) return { chats: {} }
      const parsed = JSON.parse(readFileSync(target, 'utf8'))
      return parsed && typeof parsed === 'object' && parsed.chats ? parsed : { chats: {} }
    } catch {
      return { chats: {} }
    }
  }

  function writeState(appId, state) {
    // 🔴 第三十五轮门槛 MEDIUM（核对为真）：`p`/`tmp` 原来声明在 try **块内**，块级作用域 ⇒
    //   下面 catch 里的清理引用不到，ReferenceError 被内层空 catch 静默吞掉——第 34 轮那次
    //   「清理口径对齐」的修复实际**从未生效**。提到函数作用域（writeGrants 本来就是这个形状）。
    const p = statePathFor(appId)
    const tmp = p + '.tmp-' + process.pid
    try {
      mkdirSync(configDir(), { recursive: true })
      // 🔴 第二十四轮门槛 审查项：state 现在带 `peer`/`peerUnion`（按人身份），与同批的
      //   capability_grants.json 同口径收到 0600（同机多账号共存，见 README 账号台账）。
      // 🔴 第三十三轮门槛 MEDIUM#1（核对为真）：直写**先截断再写满**——中间断电/SIGKILL 会留
      //   半截 JSON ⇒ 下次 readState 走 catch 返回 `{ chats:{} }`，**该 bot 的全部会话与身份
      //   映射一起丢**（不只这一次写入失败）。改与 writeGrants 同款原子写：tmp → chmod → rename。
      writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
      try { chmodSync(tmp, 0o600) } catch { /* 某些文件系统不支持，忽略 */ }
      renameSync(tmp, p)
      try { chmodSync(p, 0o600) } catch { /* 同上 */ }
    } catch (error) {
      // 🔴 第三十四轮门槛 审查项（核对为真）：writeGrants 失败时清 tmp，writeState 原来只记日志
      //   ——半截 `*.tmp-<pid>` 留在配置目录里（同形状已发生漂移）。清理口径对齐。
      //   抽公共 atomicWriteJson 判**不修**：两处载荷形状不同（裸对象 vs version 包装）、返回契约
      //   不同（writeGrants 要 ok 旗标供调用方拒写），两处各自有冒烟流水兜行为，合并的反证成本大于收益。
      try { if (existsSync(tmp)) unlinkSync(tmp) } catch { /* 清理失败不掩盖原错误 */ }
      console.log('[fs] state save failed: ' + String(error && error.message || error))
    }
  }

  // ---- dedicated agent sessions --------------------------------------------
  const defaultAgentOptions = () => {
    const selection = ctx.get('agentDefaultModel')
    const selected = selection && typeof selection.currentSelection === 'function'
      ? selection.currentSelection() : undefined
    if (!selected) return undefined
    // 🔴 2026-11-12（维护者 令「默认思考强度＝max」）：默认选择是**三项** {provider, model,
    //   reasoningEffort}，这里原来只透传前两项 ⇒ 宿主按「只选了模型」建 agent，思考强度
    //   落回模型自身默认档。实证：GUI 会话 cb153775… 的 request/header 是
    //   {"provider":"opencode-go","model":"deepseek-v4.1-flash","reasoningEffort":"max"}，
    //   而飞书会话的 header 只有前两项（缺 reasoningEffort）——同一个宿主、同一份 profile 默认，
    //   差别只在桥这行少抄了第三项。补上；默认值没有强度时照旧不带（模型自己决定）。
    return {
      provider: selected.provider,
      model: selected.model,
      ...(selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort }),
    }
  }

  // Compose the standard agent preset (fs/bash/web/... bundles) onto an agent
  // context — sessions created/resumed without it only expose plugin-owned
  // tools (feishu_send): the "飞书新会话没有工具" failure (2026-09-08, dsh
  // 0.1.2-rc.1). Mirrors the GUI session factory (presets.mount from setup).
  // 0.8.16（修法 2/3/5）：挂载腿的三件事——
  //   ① 成功日志带上 sessionId，「挂载成功」这句话将来能对上具体会话（修法 3）；
  //   ② **配置无效 ≠ 挂载丢失**：registry 报「预设不在册」(agent-preset/not-found) 时打一条
  //      CRIT 说明并登记该会话，让 ensurePresetTools **拒绝**为它自动重建（修法 2）——重建既
  //      救不回预设（配置没改就还是查无此名），又要烧掉一次自动重建额度、还把员工历史隔离一次；
  //   ③ 挂载结果里能拿到的**预设 id / 预设声明的工具名**登记到 bot，供 内部记录 判定按「该 bot
  //      实际挂载的预设」来问，不再凭硬编码的单个招牌键（修法 1 的主判据）。
  const PRESET_MOUNT_INFO_MAX = 200   // 每个会话一条，超上限从头清（防长跑进程无界增长）
  let presetServiceMissingWarned = false   // 修法 5：服务不在的日志每进程只报一次（防每条消息刷一行）

  function rememberPresetMount(bot, sessionId, info) {
    if (!bot || !sessionId) return
    const map = bot.presetMountInfo || (bot.presetMountInfo = new Map())
    if (map.size >= PRESET_MOUNT_INFO_MAX) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
    map.set(String(sessionId), info)
  }

  async function mountStandardPreset(bot, agentCtx, sessionId) {
    const presets = agentCtx.get('agentPresets')
    if (!presets) {
      // 修法 5（FN1 出口）：旧字节在这里**静默 return**，于是「这个会话压根没走挂载」和
      // 「挂载成功」在日志里长得一模一样（假阴性）。现在留一条可判定的日志。
      if (!presetServiceMissingWarned) {
        presetServiceMissingWarned = true
        console.log('[fs] ⚠️ agentPresets 服务不在（宿主未暴露）⇒ 预设挂载整体跳过；'
          + '此后「挂载丢失」判定不具备依据（本日志每进程只报一次）session=' + String(sessionId || '-'))
      }
      return
    }
    // 0.8.5（内部记录 per-bot 预设）：bot 配置 `agentPreset` ⇒ 按 id 挂载；
    // 不写 ⇒ undefined ⇒ registry 回落全局默认（registry `mount(ctx, id?)` 官方通道，
    // `id ?? defaultId`——行为与旧版一字不动）。id 不存在 ⇒ registry 抛
    // agent-preset/not-found ⇒ 走下方 catch：日志可见、**不静默回落**（回落会把
    // 错配置捂成「看起来正常」，与本仓「拒得清楚」口径一致）。
    const wanted = (bot && bot.cfg && bot.cfg.agentPreset) || undefined
    const tag = wanted
      ? ' (bot=' + String(bot.cfg.name || bot.cfg.appId) + ', agentPreset=' + wanted + ')'
      : ''
    try {
      const preset = await presets.mount(agentCtx, wanted)
      const presetId = String((preset && preset.id) || wanted || 'default')
      console.log('[fs] standard agent preset mounted: ' + presetId + tag
        + ' session=' + String(sessionId || '-'))
      // 宿主若把预设声明的工具名带出来（数组，元素可为字符串或 {name}），登记下来供判定用。
      const declared = []
      try {
        const raw = (preset && (preset.tools || preset.toolNames)) || []
        if (Array.isArray(raw)) {
          for (const item of raw) {
            const n = typeof item === 'string' ? item : String((item && item.name) || '')
            if (n) declared.push(n)
          }
        }
      } catch { /* 形态不符：按「拿不到集合」处理，走下面的保守判据 */ }
      // 挂载成功 ⇒ 撤销这条会话的「配置无效」登记（配置被修好后重建腿重新可用）。
      rememberPresetMount(bot, sessionId, { id: presetId, names: declared, failed: false })
    } catch (error) {
      const message = String(error && error.message || error)
      console.log('[fs] preset mount failed: ' + message + tag
        + ' session=' + String(sessionId || '-'))
      // 修法 2：区分「预设不在册（配置无效）」与「挂载过程本身出错（挂载丢失）」。
      const notFound = String((error && error.code) || '') === 'agent-preset/not-found'
        || /unknown agent preset|agent[- ]preset[/ ]not[- ]found/i.test(message)
      if (notFound) {
        console.log('[fs] CRIT 预设不在册＝**配置无效**（不是挂载丢失）：'
          + String(bot.cfg.name || bot.cfg.appId) + ' 要求 agentPreset='
          + String(wanted || '（未配置，默认预设查无）') + ' session=' + String(sessionId || '-')
          + ' ⇒ 拒绝触发自动重建（重建救不回配置错误，还要烧重建额度并把员工历史隔离一次），请改 bot 配置')
        rememberPresetMount(bot, sessionId, {
          id: String(wanted || 'default'), names: [], failed: true, reason: 'not-found',
        })
      } else {
        rememberPresetMount(bot, sessionId, { id: String(wanted || 'default'), names: [], failed: true })
      }
    }
  }

  // 内部记录 同族修法（0.8.20 段①）：默认模型退避与绑定读回原先**只长在 create 腿**，
  // resume/switch 腿既不读回也不留痕 ⇒ 生产绝大多数轮次（走 resume）根本没有 binding 行，
  // 「首条到底绑没绑上模型」平时物理不可观测。抽成共用件，两腿同口径。
  // retry 只给 create 腿开：内部记录 的退避是给「宿主头几拍服务还没注册」这个启动竞态用的；
  //   resume 腿的触发条件是「本进程还没这个会话的句柄」＝重启后每条会话的首个入站，
  //   而入站回合按 bot 串行（bot.chain），在这里空等 1.5 秒会把同 bot 的其它会话一起顶住，
  //   而它换不来任何信息——本单的牙齿是读回留痕，不是重试。
  // strictThrow 同理只给 create 腿：resume 腿抛错会掉进「恢复失败→自动新建」，
  //   等于把一次恢复变成杀会话重建，爆炸半径远大于收益，所以 resume 腿只响亮留痕、不抛。
  async function agentOptionsWithRetry(label, strictThrow, retry) {
    let agentOptions = defaultAgentOptions()
    for (let i = 0; !agentOptions && retry && i < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      agentOptions = defaultAgentOptions()
    }
    if (!agentOptions) {
      const dm = ctx.get('agentDefaultModel')
      if (!dm && strictThrow) {
        throw new Error('agentDefaultModel 服务不可用（重试 3×500ms 仍拿不到）——拒绝创建无模型会话（fail-loud）')
      }
      if (!dm) {
        console.log('[fs] ⚠️ 默认模型拿不到（agentDefaultModel 服务不在）——不带 agentOptions 继续'
          + label + '（此处不抛：抛会被判成恢复失败并自动新建会话），落库校验见下一行')
        return agentOptions
      }
      console.log('[fs] ⚠️ 默认模型选择为空（服务在、无默认配置或未就绪）——按宿主回落继续'
        + label + '，落库校验见下一行')
    }
    return agentOptions
  }

  // 原先这里是个空 catch：探针自身出问题时**整行消失**，读的人以为是"没建会话"。
  // 改成把吞掉的原因打出来——宁可多一行噪音，也不要再造一次假零条。
  function logModelBinding(legTag, sessionId, agent) {
    const head = '[fs] session model binding check' + (legTag ? ' (' + legTag + ')' : '') + ': ' + sessionId
    try {
      const landed = currentModelOf(agent)
      console.log(head + ' → '
        + (landed && landed.provider
          ? landed.provider + '/' + landed.model + '（' + modelSourceText(landed.source) + '）'
          : 'NONE（宿主未落库 ⚠️ 桥只留痕，saveSelection 无门补写不了）'))
    } catch (e) {
      console.log(head + ' → 读回失败（探针自身异常：'
        + String((e && e.message) || e).slice(0, 80) + '）')
    }
  }

  // 会话实际落在哪个工作区：显式 override > bot.cfg.workspace > 当前工作区根。
  // 🔴 2026-11-05（维护者 报「出错新建会话后，旧会话在 DSH GUI 里不见了」）：这个值必须跟会话条目
  //   一起落盘（persistChats 的 cwd 字段），重建会话时再继承回来。否则重建只能退回 cfg.workspace
  //   —— bot 的 workspace 一经改过（实证：工作目录 → 工作目录），新旧会话就分属两个 GUI 工作区
  //   分组，旧会话在列表里"凭空消失"，只能去 sessions 目录里翻（实证：237 个旧会话被移进
  //   sessions-archive\20261105-oldzone\--P-Qoder-work--）。
  function effectiveSessionCwd(bot, cwdOverride) {
    const cfg = bot.cfg || {}
    return (cwdOverride && String(cwdOverride).trim())
      || (cfg.workspace && String(cfg.workspace).trim()) || workspaceRoot() || undefined
  }

  async function createDedicated(bot, sessionId, cwdOverride) {
    const agents = ctx.get('agents')
    if (!agents) throw new Error('agents service unavailable')
    const cfg = bot.cfg
    // 内部记录（维护者 报障：/new 后首条消息没绑定模型，第二条才正常）：agentDefaultModel
    // 在宿主头几拍可能还没就绪（与下方 C6 校验 MEDIUM#7 注释同证），defaultAgentOptions()
    // 偶发拿不到 ⇒ agents.create 不带 agentOptions ⇒ 会话无模型选择落库，首条请求落
    // fallback。按记录建议三步：①短暂退避重试（3×500ms）；②重试后仍拿不到 ⇒ 区分两种
    // 情形——服务整个不在＝异常环境 fail-loud 抛错（调用方给用户回执，不许静默建无模型
    // 会话）；服务在但无默认选择＝宿主语义允许回落，按旧行为继续＋醒目留痕；
    // ③创建后读回校验落库并打日志（saveSelection 无门、补写做不到——见
    // verifyDefaultModelLanded 的记录；留痕即 内部记录 探针：卡上写 X 实际用 Y 即复现证据）。
    const agentOptions = await agentOptionsWithRetry('创建', true, true)
    // 内部记录 出生即挂工作区（2026-11-07 确定方案A）：cwd 与 meta.cwd 同源同值，attach 的
    // realpath 全等校验（dsh-workspace entity.js:80）必过；attachSessionToWorkspace 内部
    // 全 try/catch fail-open，挂载失败绝不影响创建本身。失败形态＝日志 workspace registry
    // attach skipped，会话照旧能用、只是落 GUI「未分组」。
    const cwd = effectiveSessionCwd(bot, cwdOverride)
    const handle = await agents.create({
      sessionId,
      meta: { cwd },
      ...(agentOptions ? { agentOptions } : {}),
      setup: (agentCtx) => mountStandardPreset(bot, agentCtx, sessionId),
    })
    logModelBinding('', sessionId, handle && handle.agent)
    await attachSessionToWorkspace({ workspace: cwd }, sessionId)
    return handle
  }

  async function resumeDedicated(bot, sessionId, cwdHint) {
    const agents = ctx.get('agents')
    if (!agents) throw new Error('agents service unavailable')
    const agentOptions = await agentOptionsWithRetry('恢复', false, false)
    const handle = await agents.resume({
      resumeSessionId: sessionId,
      ...(agentOptions ? { agentOptions } : {}),
      setup: (agentCtx) => mountStandardPreset(bot, agentCtx, sessionId),
    })
    // 与 create 腿对称的读回（内部记录 判据可达性）：这一行以前不存在，
    // 所以"resume 后首条没模型"只能靠新建会话的偶然样本去抓。
    logModelBinding('resume', sessionId, handle && handle.agent)
    // 内部记录 恢复腿同补挂载：cwdHint 须是非空字符串才采用（4629 调用点历史上传的第三参
    // mainAgent 是对象，不做类型防护会被拼成 "[object Object]" 去建垃圾工作区）；
    // 无 hint 回落 bot 工作区；attach 的 realpath 校验用会话 header.cwd 判，目标选偏即静默
    // 跳过（fail-open），不影响恢复。
    const attachCwd = (typeof cwdHint === 'string' && cwdHint.trim())
      ? cwdHint : (bot.cfg && bot.cfg.workspace) || ''
    await attachSessionToWorkspace({ workspace: attachCwd }, sessionId)
    return handle
  }

  // ---- 空回复自愈：就地恢复 + 交接摘要（2026-11-05 · 桥自愈-上下文交接）------------
  // 实证故障（维护者 判「桥必须改」）：私聊 oc_<redacted> 的长会话
  //   <session_id>（11-03 建、当天 13 万字级设计讨论）在 11-05 14:08 被旧自愈逻辑判
  //   「本轮无产出」⇒ splice 掉绑定、新建空会话 <session_id> ⇒ 整条上下文断线，只能人工
  //   从磁盘会话文件里捞回来。三条口径（缺一不闭环）：
  //   ① 先**就地恢复旧会话**、在同一上下文上重试一次（旧会话文件通常完好，直接判死＝白扔一段历史）；
  //   ② 真的必须新建时，把旧会话尾部正文拼成「上一会话交接」前缀注入首条消息
  //      （只给 id 没用：见顶部 import 处 zstd 首帧那条注释）；
  //   ③ 旧条目**不再 splice** —— 留在 chat.sessions 里，/list 看得到、/switch 能切回。
  // 🔴 防无限重建：重建额度挂在 bot 上（进程内），连续 2 次仍无产出就停手，成功一轮即回满；
  //    ③ 之后旧条目不再自删，若不设额度，病态 chat 会一次一条地把 sessions 撑爆。
  const HEAL_REBUILD_MAX = 2
  const HEAL_OLD_LABEL = '｜已交接'
  function healBudgetOf(bot) {
    if (!bot.healRebuilds) bot.healRebuilds = new Map()
    return bot.healRebuilds
  }
  function canRebuildAfterHeal(bot, chatId) {
    return Number(healBudgetOf(bot).get(String(chatId)) || 0) < HEAL_REBUILD_MAX
  }
  function noteHealRebuild(bot, chatId) {
    const key = String(chatId)
    const used = Number(healBudgetOf(bot).get(key) || 0) + 1
    healBudgetOf(bot).set(key, used)
    return used
  }
  function resetHealBudget(bot, chatId) {
    healBudgetOf(bot).delete(String(chatId))
  }
  // 「恢复」的两种形态：本进程已有活句柄 ⇒ 就是它（同一上下文，直接重试）；
  // 句柄不在（重启后首条、或上一代实例已死）⇒ 真 resume 落盘会话。
  // ⚠️ 不无条件调 resumeDedicated：会话在本进程活着时 DSH 会以
  //   「cannot prepare session while it is live」拒收，那样每次恢复都必然落进重建腿 —— 等于没做 ①。
  async function reviveSessionForRetry(bot, entry, prevAgent) {
    if (prevAgent && prevAgent.session) return { agent: prevAgent, via: 'live' }
    if (entry && entry.handle && entry.handle.agent) return { agent: entry.handle.agent, via: 'handle' }
    const handle = await resumeDedicated(bot, entry && entry.id, entry && entry.cwd)
    if (entry) entry.handle = handle
    return { agent: handle.agent, via: 'resume' }
  }
  // 交接摘要：只读旧会话的**事件流**（正文以 text 块存在 events 里；工具明细与 reasoning
  // 不是 text 块 ⇒ 天然不进摘要）；取不到就返回带 id/原因的骨架，绝不让新会话连"有个前任"都不知道。
  // opts.keptInBinding=false ⇒ 旧条目已不在绑定里（loadChats 按世代丢弃的 legacy 会话），
  //   交接骨架里就不许再写「/switch 可切回」（A18 禁编造兜底：话术必须与实际状态一致）。
  function healHandoffText(sourceAgent, oldSessionId, reason, opts) {
    const o = opts || {}
    const keptInBinding = o.keptInBinding !== false
    let events = []
    try {
      events = sourceAgent && sourceAgent.session ? sessionEvents(sourceAgent.session) : []
    } catch (e) {
      console.log('[fs] heal: handoff events read failed: ' + String(e && e.message || e))
    }
    try {
      return buildHealHandoff({ events, oldSessionId, reason, keptInBinding, footerStripRe: FOOTER_STRIP_RE })
    } catch (e) {
      console.log('[fs] heal: handoff build failed, using skeleton: ' + String(e && e.message || e))
      return buildHealHandoff({ events: [], oldSessionId, reason, keptInBinding })
    }
  }

  // ---- chat/session bookkeeping ---------------------------------------------
  function loadChats(bot) {
    const state = readState(bot.cfg.appId)
    const chats = new Map()
    for (const [chatId, record] of Object.entries(state.chats || {})) {
      let sessions = Array.isArray(record && record.sessions) ? record.sessions : []
      // Sessions persisted before SESSION_GEN 2 were created without the
      // standard-preset mount and only expose feishu_send — reuse would keep
      // them tool-less forever, so drop them once; the next inbound message
      // auto-creates a fully tooled session for the chat.
      const legacy = sessions.filter((s) => s && s.type === 'dedicated' && s.gen !== SESSION_GEN)
      if (legacy.length > 0) {
        console.log('[fs] dropping ' + legacy.length + ' legacy session(s) created without standard tools: '
          + legacy.map((s) => s.id).join(', '))
        // 2026-11-05：被丢弃的 id 记一手 —— 本进程随后若给该 chat 自动新建会话，交接摘要里
        //   至少能交代「上一次是哪个会话、为什么没了」（不再静默清空）。
        if (!bot.droppedLegacyIds) bot.droppedLegacyIds = new Map()
        bot.droppedLegacyIds.set(chatId, legacy.map((s) => String((s && s.id) || '')).filter(Boolean))
        sessions = sessions.filter((s) => !(s && s.type === 'dedicated' && s.gen !== SESSION_GEN))
      }
      const activeId = record && record.active
      let activeIndex = 0
      if (activeId) {
        const idx = sessions.findIndex((s) => s && s.id === activeId)
        if (idx >= 0) activeIndex = idx
      }
      chats.set(chatId, {
        sessions, activeIndex,
        // 内部记录 熔断计数挂在 **chat 记录**上进落盘，不挂在会话条目上：heal（空回复自愈）会
        // **换掉当前 active 条目**（旧实现是 splice 掉再 push；2026-11-05 起改为 push 新条目、
        // 旧条目保留、只移动 active —— 见 handleInbound 自愈块），per-entry 计数要么被抹平、
        // 要么跟着被保留的旧条目一起失效 ＝ 熔断形同虚设（2026-10-17 全量冒烟 N3 实测：第二次仍重建，日志两条）。
        // 旧 state 没这个字段 ⇒ 0。
        remounts: Number(record && record.remounts) || 0,
      })
      // 0.7.19（审查项-B）：把落盘的 chat 类型恢复回内存 —— 热重载/重启后 chatKinds 是
      // 空的，没有这步「群 ⇒ 恒 stable」只能靠下一条真消息自愈；无入站的主动推卡（goal/自动轮卡、
      // 换卡）在恢复前会按 cfg（缺省 full）渲染，把过程叙述泄露给群（用例 69 实测红）。
      // 旧 state 没有 kind 字段 ⇒ 不写 ⇒ 与旧行为一致（等下一条带 chat_type 的入站补上）。
      const kind = record && record.kind
      if (kind === 'group' || kind === 'p2p') {
        if (!bot.chatKinds) bot.chatKinds = new Map()
        bot.chatKinds.set(chatId, String(kind))
      }
      // 0.8.4：会话↔发言人的对应关系同样要跨重启恢复（否则重启后审批卡找不到审批人的私聊）。
      const peer = record && record.peer
      if (typeof peer === 'string' && peer) {
        if (!bot.chatPeers) bot.chatPeers = new Map()
        bot.chatPeers.set(chatId, peer)
      }
      // C7：union 腿同样跨重启恢复（缺省＝旧 state 没有该字段 ⇒ 不写，与 kind/peer 同规则）。
      const peerUnion = record && record.peerUnion
      if (typeof peerUnion === 'string' && peerUnion) {
        if (!bot.chatPeerUnions) bot.chatPeerUnions = new Map()
        bot.chatPeerUnions.set(chatId, peerUnion)
      }
    }
    return chats
  }

  function persistChats(bot, chats) {
    const state = { chats: {} }
    for (const [chatId, chat] of chats) {
      const active = chat.sessions[chat.activeIndex]
      state.chats[chatId] = {
        // title：dsh 自己生成的会话标题（session/title 事件）。只有活着的会话读得到，
        // 所以在这里落盘 —— 重启后 /list、/switch 仍能显示真名而不是「主会话 / 会话 N」。
        sessions: chat.sessions.map((s) => ({
          id: s.id, label: s.label, title: s.title, type: s.type, gen: s.gen,
          // 2026-11-05：会话所属工作区（= 会话首帧 meta.cwd）随条目落盘。GUI 就是按它分组列会话；
          //   不存的话，bot 的 workspace 一改就再也找不回「旧会话该归到哪个分组」，重建只能退回
          //   当前 cfg.workspace ⇒ 旧会话在 GUI 列表里消失（实证见 effectiveSessionCwd 处注释）。
          cwd: s.cwd,
        })),
        // 内部记录 熔断计数（挂 chat 级，见 loadChats :3725-3731 的说明）：0 次不写字段，
        // 与 kind/peer 同规则（undefined 被 JSON 丢弃）；跨进程重启靠它继续拦住第二次重建。
        remounts: Number(chat.remounts) > 0 ? Number(chat.remounts) : undefined,
        active: active ? active.id : (chat.sessions[0] ? chat.sessions[0].id : 'main'),
        // 0.7.19（审查项-B）：chat 类型随 chats 一起落盘（undefined 会被 JSON 丢弃 ⇒
        // 没记过的 chat 不写字段）。kind 只在 bot.chatKinds 里，persistChats 的 9 个调用点
        // 都传 bot ⇒ 这里直接读。用例 68 锚这个字段。
        kind: bot.chatKinds && bot.chatKinds.get(chatId)
          ? String(bot.chatKinds.get(chatId)) : undefined,
        // 0.8.4（能力审批）：这条会话最近一次说话的人 ⇒ 重启后还能找到审批人的私聊会话。
        peer: bot.chatPeers && bot.chatPeers.get(chatId)
          ? String(bot.chatPeers.get(chatId)) : undefined,
        // C7（内部记录）：union 腿（跨应用稳定 id）随 peer 一起落盘。
        peerUnion: bot.chatPeerUnions && bot.chatPeerUnions.get(chatId)
          ? String(bot.chatPeerUnions.get(chatId)) : undefined,
      }
    }
    writeState(bot.cfg.appId, state)
  }

  // ---- 内部记录 根治 B：resume/revive 腿挂载检测（2026-10-14，staging 落码待审批上产）----
  // 生产实证（内部记录）：hr bot 接管旧会话后 journal 照打「preset mounted」，但被接管
  // 会话的模型目录缺 preset 工具（jlog 7/7 reason=resume；内部记录 修正诊断进一步实证新会话
  // 同样可能缺）。检测手段：宿主 tools 服务按 agent 视角查 'read'（tool-fs 的招牌工具，
  // 三张 preset 都声明）——不可见即挂载丢失。
  // 保守边界：探测自身异常（服务不在/接口变化）⇒ 不判缺失不重建，只留日志——误杀好会话
  // = 丢历史，比带病放行更贵；只有 'read' 明确缺席才触发重建。
  // 0.8.16（修法 1）判据重构：**判定键不再硬编码在判据分支里**。
  //   主判据＝「这条会话实际挂载的预设所声明的工具集合」（挂载腿从 registry 返回值里带出来，
  //   见 mountStandardPreset 的 rememberPresetMount）——逐键按 agent 视角问宿主 tools 服务，
  //   **一个都看不见**才判挂载丢失（看见任意一个即放行，避免把「预设本来就没有某个键」误杀）。
  //   拿不到集合时（宿主 registry 不声明工具名／旧夹具只提供 get）走保守兜底：**对所有 bot**——
  //   默认预设与专用预设一视同仁——退回 0.8.15 的招牌键探针 DEFAULT_PRESET_SIGNATURE_TOOLS
  //   （tool-fs 的读文件工具，标准预设必然声明）。内部记录 裁决（2026-10-17 选 1）：实测生产与
  //   staging 宿主 AgentPreset 均无工具集合字段 ⇒ 主判据 declared 恒空必落兜底，若专用预设在此
  //   不判定就等于把 0.8.15 已有的自动重建保护从 hr bot 身上撤掉（保护面倒退）；退回探针后误杀
  //   代价＝「预设本来没招牌键」的 bot 被判缺失一次，由重建腿的 chat 级熔断限「每聊天最多一次」。
  //   CRIT「退回兜底」在判出缺失时每次留痕（异常路径，频率＝故障频率），把「退回兜底
  //   （宿主不提供声明集合）」与「探测不可用」「真没丢」三种可观测态区分开。
  const DEFAULT_PRESET_SIGNATURE_TOOLS = ['read']
  let probeShapeWarned = false

  function presetToolsMissing(bot, sessionId, agent) {
    let tools = null
    try {
      tools = ctx.get('tools')
    } catch (error) {
      console.log('[fs] preset tools probe failed (no rebuild): ' + String(error && error.message || error))
      return false
    }
    if (!tools || typeof tools.get !== 'function') {
      // 修法 5（FN1 出口，原 :3798 的静默 return false）：宿主接口形态不符 ⇒ 探测**根本不可用**，
      //   不等于「工具都在」。每进程留一次痕（防每条消息刷一行），日志不含重建关键字。
      if (!probeShapeWarned) {
        probeShapeWarned = true
        console.log('[fs] ⚠️ 挂载丢失探测不可用：宿主 tools 服务没有 get 接口 ⇒ 本轮起不判定、不重建'
          + '（这是探测面缺失，不是「工具确实在」）session=' + String(sessionId || '-'))
      }
      return false
    }
    const info = bot && bot.presetMountInfo ? bot.presetMountInfo.get(String(sessionId || '')) : null
    const declared = info && Array.isArray(info.names) ? info.names : []
    if (declared.length > 0) {
      // 主判据：按该 bot 实际挂载预设声明的工具集合逐键探测。
      const visible = declared.filter((name) => tools.get(name, agent) !== undefined)
      if (visible.length === declared.length) return false
      if (visible.length > 0) {
        // 部分可见 ⇒ 预设那一份确实挂上了（只是个别键不在），不按挂载丢失重建。
        console.log('[fs] 预设 ' + String((info && info.id) || 'default') + ' 声明的工具部分可见（'
          + visible.length + '/' + declared.length + '）⇒ 不判挂载丢失 session=' + String(sessionId || '-'))
        return false
      }
      console.log('[fs] 预设 ' + String((info && info.id) || 'default') + ' 声明的 ' + declared.length
        + ' 个工具按 agent 视角**全部不可见** ⇒ 判挂载丢失 session=' + String(sessionId || '-'))
      return true
    }
    // 兜底判据（内部记录 选 1 收口）：拿不到声明集合 ⇒ 不分默认/专用预设，一律退回 0.8.15
    //   招牌键探针——保护面不倒退（专用预设 bot 也保住自动重建）。误杀代价＝「预设本来没有
    //   招牌键」的 bot 被判缺失一次，由重建腿 chat 级熔断限「每聊天最多一次」。
    //   CRIT 在**判出缺失**时每次留痕：这是异常路径（正常 bot 探针可见），频率＝故障频率，
    //   不与修法 5 的常态探测路径共用每进程一次的节流——生产诊断时每条消息都能看到
    //   「这个 bot 仍在兜底判定且仍缺失」，与重建（首条）/熔断（后续）日志互相印证。
    const missing = DEFAULT_PRESET_SIGNATURE_TOOLS.every((name) => tools.get(name, agent) === undefined)
    if (missing) {
      console.log('[fs] CRIT 预设声明集合不可得（宿主不提供）⇒ 退回 0.8.15 招牌键探针判定挂载丢失'
        + '（这是退回兜底，不是宿主没坏；误杀由重建熔断限每聊天一次）session=' + String(sessionId || '-'))
    }
    return missing
  }

  // 探测失败（缺工具）⇒ 自动重建一个全新 dedicated 会话替换当前条目（chat 指针/落盘同步
  // 更新）。重建失败 ⇒ 带病放行原 agent 并留日志（收发至少还通）。只挂 resolveAgent 统一
  // 出口（入站消息主路径）；/switch 的手工 resume 腿本轮不动（影响面收窄，见单 内部记录）。
  //
  // 🔴 单次熔断（2026-10-16 止血，本函数原缺）：真病灶（宿主按 agent 视角的行级可见性分叉，
  //   或该 bot 用的是不含 tool-fs 的 preset）并没有被本函数治好——重建出来的新会话照样探不到
  //   'read'。没有熔断时**每一条入站消息都重建一次**：每次换 id ⇒ 旧会话被隔离、员工历史对其
  //   永久丢失；label 无限累加；每轮一次 persistChats 写盘。故**同一条聊天**最多自动重建一次，
  //   第二次仍判定缺失只留日志、原 agent 带病放行（保持既有 fail-open 语义，不新增拒答）。
  //   计数落在 chat 记录（chat.remounts）并经 persistChats 落盘 ⇒ 跨进程重启同样生效，
  //   且不会因为 heal 换掉 active 条目（旧实现 splice＋push，2026-11-05 起改为 push 新条目＋
  //   保留旧条目，见 handleInbound 自愈块）而失效（挂 entry 上必失效，见 loadChats 处说明）。
  const REMOUNT_LABEL = '（挂载丢失已自动重建）'

  async function ensurePresetTools(bot, chat, agent) {
    const activeEntry = chat.sessions[chat.activeIndex]
    const currentSessionId = activeEntry ? String(activeEntry.id || '') : ''
    if (!agent || !presetToolsMissing(bot, currentSessionId, agent)) return agent
    const entry = activeEntry
    if (!entry) return agent                       // 无从落标记：不重建，带病放行
    // 🔴 0.8.16（修法 2）：**配置无效不走重建腿**。挂载那一步如果报的是「预设不在册」
    //   （agent-preset/not-found），病根是 bot 配置写错，不是这条会话的挂载掉了——重建一条
    //   新会话既救不回预设（配置没改还是查无此名），又要白烧一次自动重建额度、还把员工历史
    //   隔离一次（真实代价）。这里只喊话，不重建、也不计熔断。
    const mountInfo = bot.presetMountInfo ? bot.presetMountInfo.get(currentSessionId) : null
    if (mountInfo && mountInfo.failed && mountInfo.reason === 'not-found') {
      console.log('[fs] CRIT 跳过自动重建：会话 ' + entry.id
        + ' 的预设不在册（配置无效，不是挂载丢失），请先改 bot 的 agentPreset 配置')
      return agent
    }
    // 🔴 计数读 chat 级（不是 entry 级）：heal 会换掉 active 指向的条目，per-entry 计数活不过
    //   下一条消息 ⇒ 熔断失效（2026-10-17 冒烟 N3 实测「第二次仍重建、日志两条」即此）。
    if (Number(chat.remounts) >= 1) {
      console.log('[fs] preset tools still missing on ' + entry.id
        + ' — auto-rebuild already attempted ' + Number(chat.remounts) + ' time(s), skipping (fail-open)')
      return agent
    }
    const oldId = entry.id
    console.log('[fs] preset tools missing on ' + oldId + ' (mount lost) — rebuilding session')
    try {
      const sessionId = 'fs-main-' + Date.now().toString(36)
      // 0.8.16（修法 4）：重建必须**沿用原会话的 cwd**，不能用默认工作目录。
      //   会话的工作区就是它的 cwd（本文件口径「当前工作区＝活跃会话的 cwd」），换目录重建
      //   等于把这条会话挪到别的工作区：/list 的分组、工作区相对路径、已读文件的位置全变，
      //   员工看到的还是「同一条会话」。取不到 cwd 时才按原有回落链（bot.workspace → 根）。
      const originalCwd = String((agent.session && agent.session.header && agent.session.header.cwd)
        || entry.cwd || '')
      const handle = await createDedicated(bot, sessionId, originalCwd || undefined)
      chat.remounts = Number(chat.remounts || 0) + 1
      entry.id = sessionId
      // label 幂等：已带该标注不再叠加（防多次重建把字符串无限增长糊掉 /list 单行渲染宽度）。
      const baseLabel = String(entry.label || '会话')
      entry.label = baseLabel.includes(REMOUNT_LABEL) ? baseLabel : baseLabel + REMOUNT_LABEL
      entry.title = undefined
      entry.type = 'dedicated'
      entry.gen = SESSION_GEN
      entry.handle = handle
      persistChats(bot, bot.chats)
      console.log('[fs] rebuilt session ' + sessionId + ' replacing ' + oldId
        + ' cwd=' + (originalCwd || '（未取到，按默认工作区）'))
      return handle.agent
    } catch (error) {
      console.log('[fs] rebuild failed, falling back to original agent ' + oldId + ': '
        + String(error && error.message || error))
      return agent
    }
  }

  // Resolve the live agent handle for a chat's active session.
  async function resolveAgent(bot, chat, mainAgent) {
    const entry = chat.sessions[chat.activeIndex]
    if (!entry) return undefined
    if (entry.type === 'main') return undefined          // legacy marker -> recreate
    if (entry.handle) return ensurePresetTools(bot, chat, entry.handle.agent)
    // (1) The session may already be LIVE in this process: DSH restores
    //     sessions on boot (and the GUI may hold them). resume would be
    //     rejected with "cannot prepare session while it is live", but the
    //     live agent still carries the full conversation — reuse it directly
    //     so context is preserved across restarts.
    try {
      const agents = ctx.get('agents')
      const list = agents && typeof agents.list === 'function' ? agents.list() : []
      const live = list.find((a) => a && a.id === entry.id)
      if (live) {
        entry.handle = { agent: live }
        console.log('[fs] reused live session ' + entry.id + ' (context preserved)')
        return ensurePresetTools(bot, chat, live)
      }
    } catch (error) {
      console.log('[fs] live lookup failed: ' + String(error && error.message || error))
    }
    // (2) Otherwise try resume (prepares the persisted session).
    try {
      const handle = await resumeDedicated(bot, entry.id, mainAgent)
      entry.handle = handle
      return ensurePresetTools(bot, chat, handle.agent)
    } catch (error) {
      console.log('[fs] resume failed for ' + entry.id + ': ' + String(error && error.message || error))
      return undefined
    }
  }

  return {
    configDir, configPath, statePathFor, migrateLegacyConfig, loadMessageIndexNow,
    dateAnchorPath, localDateStr, loadDateAnchorState, dateAnchorFor, dateAnchorState, WEEKDAYS_CN,
    workspaceRoot, normalizeConfig, credPathFor, writeHelperCred, removeHelperCred,
    readConfig, readState, writeState,
    defaultAgentOptions, rememberPresetMount, mountStandardPreset, agentOptionsWithRetry,
    logModelBinding, effectiveSessionCwd, createDedicated, resumeDedicated,
    healBudgetOf, canRebuildAfterHeal, noteHealRebuild, resetHealBudget,
    reviveSessionForRetry, healHandoffText, loadChats, persistChats,
    HEAL_OLD_LABEL, HEAL_REBUILD_MAX,
    presetToolsMissing, ensurePresetTools, resolveAgent,
  }
}
