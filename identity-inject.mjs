/**
 * identity-inject.mjs —— D5「身份注入」内核（ESM 版，插件仓库内可 import）
 *
 * 来源：工作目录（已自证 18/18），
 *       本文件只是把导出方式换成 ESM（本仓库是 `export function apply` 的 ESM 插件）。
 *
 * 规格依据：NODE1 v3 §2.5
 *   · 入站：handleInbound 取 event.sender.sender_id.open_id → resolveActor → 存【本轮上下文】
 *   · 工具：ctx.on('tools/execute') 把 agent 传来的任何身份字段【覆写】成该 actor
 *
 * 🔴 安全边界（2026-10-04 亲自定，三条）：
 *   1. **身份识别不发审批卡**（"你是谁"不问 维护者；"你能看什么"才问）
 *   2. **认不出不弹卡片、不问姓名** —— AI 自己解决（需求原文：
 *      「不弹卡片啊，你现在都不会认不出人，而且这个链路已经通了，应该直接 ai 处理啊，
 *        为什么还是想着人来介入」）
 *   3. **表不可达 ＝ 认不出 ⇒ 拒**（fail-closed）。需求原文：
 *      「**无表就拒应该是最好的，最稳的。因为你执行不了，总比资料泄露好吧**」。
 *      ⚠️ 本条原先写的是"表不可达**必须降级放行**" —— 那是**裁决之前**的旧口径；
 *      它留在这里会与下文「§3 无 actor 怎么办」的 fail-closed 说明**直接矛盾**，故删。
 *      **唯一仍然放行的**：这个回合**根本不是飞书来的**（GUI／子代理／定时轮）——
 *      否则会把本机自己锁死（2026-10-04 实测过一次）。
 *
 * 自测：`node identity-inject.mjs --selftest`
 *
 * 版本：V0.10-26110101（2026-11-01）
 * 变更记录：
 *   V0.10-26110101 2026-11-01 —— 内部记录（配套改动 方案 A 第一步「插件传真实身份」）：
 *     ① 新增别名键 `IDENTITY_ALIAS_KEYS`（sender_open_id/sender_union_id → actor 真值字段）并入
 *       `applyActorToArguments` 覆写面——开闸时模型自报的 sender_open_id 同样被覆写/剔除（此前
 *       白名单只认 open_id 本尊，G5 约面链用的 sender_open_id 不在覆写面内，属冒充面漏项）。
 *     ② 新增关闸侧净化 `sanitizeSelfReported`：飞书回合＋identityGuard 关 ⇒ 桥不做判权（开关矩阵），
 *       但身份键入参**不再原样转发**——有桥侧真值 ⇒ 覆写；无真值/真值不合形状 ⇒ 剔除＋留痕。
 *       不整体拒回合（那是开闸语义；关闸全拒＝锁 维护者 本机，违 2026-10-04 裁决）。
 *     ③ 新增入参校验 `verifiedIdField`（类型/长度≤64/字符集 [A-Za-z0-9_-]），形状不符＝当真值缺失，
 *       按「判不了不转发」处理，不编造兜底。`--selftest` 增第 8 节钉住以上三件。
 *   V0.9-26103101 2026-10-31 —— fix-4（根级规则 A17 硬编码盘符）：`assetCandidates` 第③级兜底不再直接
 *     写死旧默认工作区路径数组，改为**优先读 `WORK_ROOT` 环境变量**；env 缺失时才回落默认候选
 *     并向 stderr 打一行提示（每进程一次，避免现网无 env 时直接坏）。判定顺序与返回值形状不变。
 *     同文件其余盘符字面量仅存在于注释/历史来源说明（第 4、66-67、490 行），非执行路径，不改。
 *   V0.8-26102902 2026-10-29 —— 内部记录 第4项收尾：`--selftest` parity 段自己的解释器探测
 *     仍是空 `catch`，parity 被跳过时看不出为什么（与 `currentPython()` 同族）。改为逐候选记
 *     退出码/抛出原因，并写进「跳过 parity」那行；只动自测输出，不改解析与判定。
 *   V0.8-26102901 2026-10-29 —— 内部记录（内部记录 第4项续）：
 *     `currentPython()` 探测解释器时的静默 catch 改显式留痕——逐候选记「名称＋错误码/退出码/信号」，
 *     三个候选全挂时向 stderr 打一条明确告警。🔴 探测结果与回退语义不变（仍 `return 'python3'`），
 *     调用方契约不受影响；只加可见性。
 *   V0.8-26102201 2026-10-22 —— 内部记录 第4项（内部记录 §5）：
 *     本地增量表 `identity_map.local.json` 的读态不再被空 `catch` 无声吞 ⇒ 新增 `noteLocalMapRead`
 *     显式留痕（absent／parse_fail／unreadable 三态，只记状态＋路径＋错误码＋影响，不落文件内容）。
 *     🔴 判定语义与降级行为不变（读不到增量照旧只用主表解析，不新增崩溃路径）。
 *     同轮：`--selftest` 增 5c 节（四态 + 去重 + 内容零泄漏断言）。本地仓改动，未部署。
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

/** actor 里允许/必须被覆写的身份字段（白名单，规格 §2.5 定死） */
export const IDENTITY_KEYS = Object.freeze([
  'name', 'open_id', 'union_id', 'person_id',
  'level', 'category', 'scopes', 'channels', 'grants', 'source',
])

// ── 内部记录（配套改动 方案 A 第一步「插件传真实身份」）· 别名键与关闸净化 ──────────
/**
 * 别名入参键 → actor 真值字段（映射值是 actor 上的键名）。
 * G5 约面链请求体的 `sender_open_id` 字段名即出自这类工具入参——此前白名单只认
 * `open_id` 本尊，模型自报的 sender_open_id 桥侧**看都不看**，属冒充面漏项。
 * 开闸支：与白名单同构——有真值覆写、无真值剔除；actor 永远带 open_id
 * （resolveActorJs 契约「🔴 actor 必须回带 open_id」），union_id 空串 ⇒ 剔除。
 */
export const IDENTITY_ALIAS_KEYS = Object.freeze({
  sender_open_id: 'open_id',
  sender_union_id: 'union_id',
})

/**
 * 🔴 关闸支的严格身份键（键 → verified 记录里的真值字段；'' ＝桥侧无真值来源，一律剔除）。
 * 刻意**不含** name/level/category/scopes/channels/grants/source 这类通用名键——
 * 单点误拒面见 index.js「第四十四轮 MEDIUM#2」注释；关闸侧只处理「谁」这几张卡。
 * person_id 没有桥侧真值来源（要查身份表，而关闸=不查表）⇒ 判不了 ⇒ 不转发（剔除），
 * 这正是 fail-closed：**宁可工具拿不到身份参数如实报错，也不转发一个核实不了的冒充值**。
 */
export const GUARDOFF_IDENTITY_KEYS = Object.freeze({
  open_id: 'open_id',
  union_id: 'union_id',
  person_id: '',
  sender_open_id: 'open_id',
  sender_union_id: 'union_id',
})

/** 「调用是否带身份键」的完整键集＝覆写白名单＋别名键（拒集＝覆写面，口径同源，别分家） */
export function identityArgKeys () {
  return IDENTITY_KEYS.concat(Object.keys(IDENTITY_ALIAS_KEYS))
}

/**
 * 桥侧真值 id 的入参校验（A18/安全基线：类型/长度/字符集）——**入站权威字段也要过这道闸**：
 * 事件字段虽是飞书服务端填的，但它会被拼进日志、比对与转发，形状不符（超长/带空白符号/非字符串）
 * ＝不可信来源被伪造或截断污染 ⇒ 返回 ''（按「无真值」处理 ⇒ 关闸支剔除自报键，绝不编造兜底）。
 */
export function verifiedIdField (raw) {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s || s.length > 64 || !/^[A-Za-z0-9_-]+$/.test(s)) return ''
  return s
}

/** 默认表路径（服务器）；可用环境变量 MAILBOX_IDENTITY_MAP 覆盖 */
export const DEFAULT_MAP_PATH = '/opt/scripts/G9/identity_map.json'
export const DEFAULT_JOBGRANTS_PATH = '/opt/scripts/G9/job_grants.json'
/** 默认 resolver 路径（服务器）；可用环境变量 MAILBOX_RESOLVER 覆盖 */
export const DEFAULT_RESOLVER_PATH = '/opt/scripts/G9/resolve_actor.py'

// fix-4（2026-10-31）：WORK_ROOT 未设置时的回落提示只打一次（每进程）
let __warnedNoWorkRoot = false

/**
 * 资产（表 / resolver）路径解析 —— **一律【跟着工作区】走，不写死机器路径**（2026-10-04 要求）。
 *
 * 候选顺序（取第一个存在的）：
 *   1. **环境变量**（`MAILBOX_IDENTITY_MAP` / `MAILBOX_RESOLVER`）—— 部署时覆盖用
 *   2. **服务器固定路径** 服务器脚本 —— 8 个员工 bot 的生产位置
 *   3. 🔑 **`<工作区>/output/g9-identity/…`** —— 任何开发机都成立：
 *        · 调用方传入的工作区、cwd 逐级向上，再兜底 `WORK_ROOT` 环境变量（V0.9 起，A17）
 *        · `WORK_ROOT` 未设置时才回落到已知开发机位置（兼容旧形态，并打一次提示）
 *      ⇒ 因为表就放在**工作区里**，**Syncthing 会把它同步到各开发机** ⇒ **各机都不会被锁死**。
 *
 * ⚠️ **必须是"相对工作区"、不是"相对本文件"**：插件代码住在别人的仓库里
 *    （`内部项目`），而**工作区根才是被同步的那一层**。
 * ⚠️ **也不写死盘符**（`P:` / `D:`）—— 两台开发机的盘符不同，写死等于只在其中一台上有效。
 */
export function assetCandidates (workspaceRoot, envName, serverPath, relPath) {
  const out = []
  const env = process.env[envName]
  if (env) out.push(env)
  out.push(serverPath)
  // ① 调用方给的工作区（最准）
  if (workspaceRoot) out.push(path.join(workspaceRoot, relPath))
  // ② 🔴 **从 cwd 逐级向上找** —— 不能只信调用方：
  //    2026-10-04 实测，`index.js` 的 `workspaceRoot()` 依赖 `ctx.get('sandboxPolicy')`，
  //    取不到就返回 `undefined` ⇒ 回退 `process.cwd()` ⇒ **那不是工作区** ⇒ 找不到表。
  //    逐级向上找（最多 6 层）能覆盖"cwd 在工作区子目录里"的各种情形。
  try {
    let d = process.cwd()
    for (let i = 0; i < 6 && d; i++) {
      out.push(path.join(d, relPath))
      const up = path.dirname(d)
      if (!up || up === d) break
      d = up
    }
  } catch { /* 取不到 cwd 就跳过这一级 */ }
  // ③ **跨机标准变量 WORK_ROOT**（根级规则 A17：work 区路径一律 env 驱动，禁写死盘符；
  //    每机各一份用户级值，由本机环境注入）
  const workRoot = String(process.env.WORK_ROOT || '').trim()
  if (workRoot) out.push(path.join(workRoot, relPath))
  else {
    // 兜底回落：本机没配 WORK_ROOT 时用两台已知开发机位置（保留旧形态，避免现网直接坏）。
    // 每进程只喊一次，避免每次路径解析都刷屏；提示落 stderr，不污染 stdout 契约。
    if (!__warnedNoWorkRoot) {
      __warnedNoWorkRoot = true
      try { process.stderr.write('[identity-inject] WORK_ROOT 环境变量未设置，已回落到已知盘符候选（A17：建议为本机设置 WORK_ROOT）\n') } catch { /* stderr 不可写不拦路径解析 */ }
    }
    for (const ws of ['<workspace>', 'P:/Qoder/work', 'D:/Work']) out.push(path.join(ws, relPath))
  }
  return out
}

const MAP_REL = path.join('output', 'g9-identity', 'identity_map.json')
const RESOLVER_REL = path.join('output', 'g9-identity', 'resolve_actor.py')
// 岗位授权表（契约 §四：grants/writable_scopes/item_grants 挂岗位，resolveActor 真查它）
const JOBGRANTS_REL = path.join('AIAD', 'G9-Agent基座', 'agent', 'job_grants.json')

export function mapCandidates (workspaceRoot) {
  return assetCandidates(workspaceRoot, 'MAILBOX_IDENTITY_MAP', DEFAULT_MAP_PATH, MAP_REL)
}
export function resolverCandidates (workspaceRoot) {
  return assetCandidates(workspaceRoot, 'MAILBOX_RESOLVER', DEFAULT_RESOLVER_PATH, RESOLVER_REL)
}
export function jobGrantsCandidates (workspaceRoot) {
  return assetCandidates(workspaceRoot, 'MAILBOX_JOB_GRANTS', DEFAULT_JOBGRANTS_PATH, JOBGRANTS_REL)
}

export function pickFrom (candidates, fallback) {
  for (const c of candidates) {
    try { if (fs.statSync(c).isFile()) return c } catch { /* 试下一个 */ }
  }
  return candidates[0] || fallback
}

export function pickMapPath (workspaceRoot) {
  return pickFrom(mapCandidates(workspaceRoot), DEFAULT_MAP_PATH)
}
export function pickResolverPath (workspaceRoot) {
  return pickFrom(resolverCandidates(workspaceRoot), DEFAULT_RESOLVER_PATH)
}
export function pickJobGrantsPath (workspaceRoot) {
  return pickFrom(jobGrantsCandidates(workspaceRoot), DEFAULT_JOBGRANTS_PATH)
}

// 🔑 **本地增量表路径**（第十三轮 MEDIUM#3：导出面，别再让"读不读增量"变成两处各自的私事）
//    每台一份，**放在工作区之外**（`~/.dsh-feishucard/`）⇒ **天然不参与 Syncthing**
//    ⇒ HOME / 办公机 **各写各的**（两台 bot 的 app_id 不同），**不会互相覆盖**
//      （主表是共享的、只读；增量只补 `open_ids{本机 bot 的 app_id}`）。
//    2026-10-04 关切：「表放工作区会同步到公司电脑，那公司和服务器也不会被锁死」——
//    主表共享解决"读得到"，本地增量解决"各自认得出"。
export function localMapPath () {
  if (process.env.MAILBOX_IDENTITY_LOCAL) return process.env.MAILBOX_IDENTITY_LOCAL
  try { return path.join(os.homedir(), '.dsh-feishucard', 'identity_map.local.json') } catch { return '' }
}

// ───────────────────────────────────────────────────────────────────────────
// 1) 本轮上下文：索引 agentId；`(chat_id, message_id)` 作溯源字段
//    ⚠️ 只活在内存，**不掺进 bot.chats / persistChats**（那是 per-chat 的持久结构）
// ───────────────────────────────────────────────────────────────────────────
export class TurnIdentityStore {
  constructor ({ ttlMs = 30 * 60 * 1000 } = {}) {
    this.ttlMs = ttlMs
    this.byAgent = new Map()
  }

  set (agentId, { actor, chatId, messageId, tableOk, err, verified }) {
    this.byAgent.set(String(agentId), {
      actor: actor || null,
      chatId: chatId || '',
      messageId: messageId || '',
      tableOk: tableOk !== false,
      // 内部记录（案1，2026-10-15）：resolver 错误码原文随 rec 透传，供调用侧 DENY
      // 告警行附带打印 —— tableOk 只说「stat 到文件」，读不了（EACCES/EPERM）全靠这里可见。
      err: err || null,
      // 内部记录（配套改动 方案A）：关闸支的「桥侧真值」——入站事件 sender_id 校验后的
      // { open_id, union_id }（不做判权、不查表，只为覆写模型自报身份提供权威值）。
      verified: (verified && typeof verified === 'object') ? verified : null,
      at: Date.now(),
    })
  }

  get (agentId, now = Date.now()) {
    const rec = this.byAgent.get(String(agentId))
    if (!rec) return null
    if (now - rec.at > this.ttlMs) { this.byAgent.delete(String(agentId)); return null }
    return rec
  }

  clear (agentId) { this.byAgent.delete(String(agentId)) }
  size () { return this.byAgent.size }
}

// ───────────────────────────────────────────────────────────────────────────
// 2) 覆写逻辑（纯函数 —— 单测主战场）
//    · 只碰 IDENTITY_KEYS，不动其它入参（不误伤工具）
//    · agent 传了、actor 也有的 ⇒ 以 actor 为准
//    · agent 传了、actor **没有**的 ⇒ **删除**（不许用 actor 里没有的字段绕过）
//    · agent 没传的 ⇒ **不新增**
// ───────────────────────────────────────────────────────────────────────────
export function applyActorToArguments (args, actor, keys = IDENTITY_KEYS) {
  const overwritten = []
  const dropped = []
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { args, overwritten, dropped, reason: 'arguments-not-an-object' }
  }
  if (!actor || typeof actor !== 'object') {
    return { args, overwritten, dropped, reason: 'no-actor' }
  }
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(args, k)) continue
    const has = Object.prototype.hasOwnProperty.call(actor, k) && actor[k] !== undefined && actor[k] !== null
    if (has) {
      if (k === 'name') {
        // V1.1（维护者 台账 H 系列）：注入 name 处 display_name 优先（自助称呼列，纯显示），兜底真名 name
        const shown = (actor.display_name !== undefined && actor.display_name !== null && actor.display_name !== '')
          ? actor.display_name : actor.name
        if (args[k] !== shown) overwritten.push(k)
        args[k] = shown
        continue
      }
      if (args[k] !== actor[k]) overwritten.push(k)
      args[k] = actor[k]
    } else {
      delete args[k]
      dropped.push(k)
    }
  }
  // 内部记录（配套改动 方案 A）：别名键（sender_open_id 等）按映射字段取 actor 真值，
  //   口径与白名单逐字一致——有真值覆写、actor 没有（空串/缺失）⇒ 剔除、不许带病过关。
  for (const [k, field] of Object.entries(IDENTITY_ALIAS_KEYS)) {
    if (!Object.prototype.hasOwnProperty.call(args, k)) continue
    const truth = Object.prototype.hasOwnProperty.call(actor, field) ? actor[field] : undefined
    if (truth !== undefined && truth !== null && truth !== '') {
      if (args[k] !== truth) overwritten.push(k)
      args[k] = truth
    } else {
      delete args[k]
      dropped.push(k)
    }
  }
  return { args, overwritten, dropped, reason: null }
}

// ───────────────────────────────────────────────────────────────────────────
// 2b) 内部记录 · 关闸侧「不采信自报身份」（配套改动 方案 A 第一步：插件传真实身份）
//     飞书回合＋identityGuard 关 ⇒ 桥**不做判权**（2026-10-30 开关矩阵：开发机/web gui 禁开），
//     但身份键入参不能再原样转发给工具：
//       · 有桥侧真值（入站事件 sender_id 记录在册且形状合规）⇒ 覆写成真值；
//       · 无真值（记录过期/未落/形状不符/键本身无真值来源如 person_id）⇒ 剔除。
//     🔴 不整体拒回合——拒绝整轮是开闸语义，关闸侧照搬＝把 维护者 自己的电脑锁死
//        （2026-10-04 实测事故口径）；也🔴不「保留自报值当兜底」——那正是本单破口本身。
//     调用侧（index.js tools/execute）负责把 overwritten/dropped 落成中文审计留痕。
// ───────────────────────────────────────────────────────────────────────────
export function sanitizeSelfReported (args, verified) {
  const overwritten = []
  const dropped = []
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { args, overwritten, dropped, touched: false, reason: 'arguments-not-an-object' }
  }
  const v = (verified && typeof verified === 'object') ? verified : null
  let touched = false
  for (const [k, field] of Object.entries(GUARDOFF_IDENTITY_KEYS)) {
    if (!Object.prototype.hasOwnProperty.call(args, k)) continue
    touched = true
    const truth = v && field ? v[field] : ''
    if (truth) {
      if (args[k] !== truth) { args[k] = truth; overwritten.push(k) }
    } else {
      delete args[k]
      dropped.push(k)
    }
  }
  return { args, overwritten, dropped, touched, reason: null }
}

// ───────────────────────────────────────────────────────────────────────────
// 3) 🔴「无 actor 怎么办」—— 2026-10-04 亲自裁决：**一律拒绝（fail-closed）**
//
//    **需求原文：「**无表就拒应该是最好的，最稳的。因为你执行不了，总比资料泄露好吧**」
//    救急手段（维护者 同日给出）：①「主 A 准」这个不公开的身份可临时救急
//                            ② 我可以 SSH 上服务器直接修表
//    ⇒ **所以「表不可达」不再是放行理由** —— 它只是"确认不了身份"的一种情形。
//
//    只有一种放行：**这个回合根本不是飞书来的**（GUI／子代理／定时轮）——
//    那时**不要求飞书身份**（否则你本人在自己电脑上会被锁死，2026-10-04 已实测过一次）。
//
//    hasOwner=false（非飞书回合：GUI／子代理／定时轮）      ⇒ pass-through
//    hasOwner=true  ＋ actor                              ⇒ overwrite
//    hasOwner=true  ＋ 无 actor（**无论表在不在**）          ⇒ deny  ← 维护者 裁决
// ───────────────────────────────────────────────────────────────────────────
/**
 * 🔴 2026-10-04 裁决：**无表就拒**（fail-closed）。
 *    需求原文：「**无表就拒应该是最好的，最稳的。因为你执行不了，总比资料泄露好吧**」
 *    救急手段（维护者 同日给出）：①「主 A 准」这个不公开的身份可临时救急；
 *                            ② 可以 SSH 上服务器直接修表。
 *
 * 只有一种放行：**这个回合根本不是飞书来的**（GUI／子代理／定时轮）——
 * 那时**不要求飞书身份**（否则你本人在自己电脑上会被锁死，2026-10-04 已实测过一次）。
 *
 *   hasOwner=false（非飞书回合：GUI／子代理／定时轮）  ⇒ pass-through
 *   hasOwner=true  ＋ actor                        ⇒ overwrite
 *   hasOwner=true  ＋ 无 actor（**表在不在都一样**）  ⇒ deny
 *
 * ⚠️ `tableOk` **不再参与放行判断** —— 它只用于**告警文案**（区分"表丢了"与"这人不认识"）；
 *    留痕在调用侧（`index.js` 的 `tools/execute` 拦截）做。
 */
export function decideAction ({ hasOwner, actor }) {
  if (!hasOwner) return 'pass-through'
  if (actor) return 'overwrite'
  return 'deny'
}

// ───────────────────────────────────────────────────────────────────────────
// 4) 跨语言：resolveActor 是 Python，插件是 Node
//    只在【入站】调一次（不是每次工具调用）＋ 进程内缓存（按 open_id）
//    失败一律返回 { actor:null, err }，**绝不抛**（一条消息失败不该影响整机）
//
//    0.8.0（互认改造 P0-5）：**默认走纯 JS 镜像**（resolveActorJs），只有显式设
//    `MAILBOX_RESOLVER_FORCE_PY=1` 才 spawnSync Python —— 服务器上 python3 /
//    resolve_actor.py 只要有一个不在，旧实现就 resolver_missing ⇒ fail-closed 把
//    所有飞书回合拒掉（认人链路被一台机器的环境卡死）。JS 路径零外部依赖；
//    两口径由 `--selftest` 的 parity 断言钉住（漂移当场暴露）。
// ───────────────────────────────────────────────────────────────────────────

const E_MAP_UNAVAILABLE = 'map_unavailable'
const E_NO_OPEN_ID = 'no_open_id'
const E_UNKNOWN_PERSON = 'unknown_person'
const E_DUPLICATE = 'duplicate_open_id'
const E_MISSING = 'open_id_missing'
const E_NOT_GRANTED = 'job_not_granted'
const E_NOT_ACTIVE = 'not_active'
const E_UNKNOWN_STATUS = 'unknown_status'
// 在职口径（契约 §五 V1.2 定死，2026-10-09 收口 内部记录；与 resolve_actor.py 逐字一致）：
//   离职三态 ⇒ not_active（正常拒绝，≠ 不认识）；
//   「可上岗」只含 在职 —— 兼职/待入职（维护者 V1.2 裁决均不可上岗）与其余一切状态
//   （未填 / 未来新状态）⇒ unknown_status 拒。旧版「其余一律正常」是 fail-open：
//   HRM 冒出新状态 ⇒ 这人自动获得权限 —— 该断言已翻转，别再改回去。
const INACTIVE_STATUS = new Set(['离职', '终止办理', '兼职终止'])
const ACTIVE_STATUS = new Set(['在职'])

/** 容错读映射表（镜像 py `_load`）：对象直接用；非空字符串按 JSON 解析；其余 = map_unavailable */
function loadMapJs (raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    try { return JSON.parse(raw.replace(/^\uFEFF/, '')) } catch { throw new Error(E_MAP_UNAVAILABLE) }
  }
  throw new Error(E_MAP_UNAVAILABLE)
}

/**
 * 内部记录（案1 最小修，2026-10-15）：主表读文件异常 → resolver err 文案（导出＝供变异自测直测）。
 *
 * EACCES/EPERM ＝ 表文件**在**但读不了（属组/权限位问题）——此前只会吐
 * `resolver_js_failed:EACCES: permission…`，而 tableOk 仍是 true ⇒ DENY 告警打
 * person_unknown，排查者误判「表在、人不在册」去走「补人」方向（内部记录 实证中招）。
 * 此处显式标注「表存在但不可读…非未登记」并附错误码原文（DENY 行由调用侧附带打印）。
 *
 * 🔴 只改失败文案，**不改 tableOk 返回语义**（案2 会改语义影响下游告警文案，弃用待另批）。
 */
export function mapMainReadError (e) {
  const msg = String(e && e.message || e)
  const ec = e && e.code
  if (ec === 'EACCES' || ec === 'EPERM') {
    return 'map_unreadable:表存在但不可读（属组/权限位问题），非未登记｜' + ec + ': ' + msg.slice(0, 80)
  }
  return msg === E_MAP_UNAVAILABLE ? E_MAP_UNAVAILABLE : 'resolver_js_failed:' + msg.slice(0, 60)
}

/**
 * 内部记录 第4项（2026-10-22）：本地增量表 `identity_map.local.json` 的读态 ⇒ **显式留痕**
 * （导出＝供 `--selftest` 直测；与上面 `mapMainReadError` 同族，都是"失败要能看见"）。
 *
 * 先说定性（本项要判的「真缺件 vs 设计上就不该有」）：**设计上就不是必装件**。
 *   · 路径在 `~/.dsh-feishucard/`（`localMapPath()`，工作区**之外** ⇒ 天然不参与同步、各机各写）；
 *   · 本仓 `.gitignore` 第 12 行明确把它排除在仓库之外 ⇒ 仓内"缺件"是设计；
 *   · README「身份表放哪」写的是「每台机器**可**另放一份」，`INTERFACE.md` 第 3 行默认值列
 *     「未设（用默认路径）」；它只按 name 给主表**补** `open_ids`，缺了主表照常解析。
 *   ⇒ 生产 生产目录 没有它＝设计内状态，不是功能缺位。
 * 但"设计内正常"不等于"出事也不许看见"：旧实现把「没有表」「表坏了」「读不了」三种情形
 * 一并吞成同一个无声降级，真出权限/内容问题时日志零线索（WO 所说的「静默失效」）。
 *
 * 三态：`absent`（无此文件／不是普通文件，设计内）／`parse_fail`（内容不可用）／
 *       `unreadable`（stat 或读失败，附错误码，EACCES/EPERM 属此类）。
 * 🔴 只记 状态＋路径＋错误码＋影响，**绝不落文件内容**（A13/A14：那是身份映射）。
 * 🔴 `resolve()` 是每条入站消息的热路径 ⇒ 同一（状态＋路径＋错误码）只打一次，不刷日志。
 * 返回落账的那一行；重复（未打）返回空串 —— 供自测直接断言，摘掉留痕语句即变红。
 */
const LOCAL_MAP_IMPACT = {
  absent: '本机无增量表 ⇒ 仅按主表解析（设计内状态）',
  parse_fail: '增量表内容不可用 ⇒ 本次降级为仅主表解析（只在增量里登记的 ou 认不出）',
  unreadable: '增量表读不了 ⇒ 本次降级为仅主表解析（只在增量里登记的 ou 认不出；查属组/权限位）',
}
const localMapNotes = new Set()

export function noteLocalMapRead (lp, why) {
  const isErr = why && typeof why === 'object'
  const code = (isErr && why.code) ? String(why.code) : ''
  const msg = isErr ? String(why.message || why) : String(why || '')
  let state
  if (msg === 'absent' || code === 'ENOENT' || code === 'ENOTDIR') state = 'absent'
  else if (msg === E_MAP_UNAVAILABLE) state = 'parse_fail'
  else state = 'unreadable'
  const key = state + '|' + lp + '|' + code
  if (localMapNotes.has(key)) return ''
  localMapNotes.add(key)
  const line = '[fs] identity-local ' + state + ' path=' + lp +
    ' code=' + (code || 'none') + ' impact=' + LOCAL_MAP_IMPACT[state]
  console.log(line)
  return line
}
const arrCopyJs = (x) => (Array.isArray(x) ? x.slice() : [])
const objCopyJs = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? { ...x } : {})

/**
 * resolve_actor.py::resolveActor 的**逐行镜像**（不读文件/不起进程）。
 * ⚠️ 不是"纯"：会把 `localMap` 的 `open_ids` **就地合并进传进来的 `identityMap.people`**
 *   （镜像 py 的 setdefault+update 语义）。调用方必须传**当场 parse 出来的**映射，
 *   不许复用/缓存同一份对象（第六轮门槛 LOW）。
 * `localMap` 对应 identity_map.local.json 的合并（按 name 匹配、只补 open_ids，
 * 镜像 makeResolver 内嵌 Python 的 lp 段）。返回 { actor, err }，绝不抛。
 */
export function resolveActorJs (openId, identityMap, localMap, jobGrants) {
  // ① open_id 本身缺失
  if (!openId || !String(openId).trim()) return { actor: null, err: E_NO_OPEN_ID }
  // ② 映射表可用性
  let m
  try { m = loadMapJs(identityMap) } catch (e) { return { actor: null, err: String(e && e.message || e) } }
  if (!m || typeof m !== 'object' || !Array.isArray(m.people)) return { actor: null, err: E_MAP_UNAVAILABLE }
  // 本地增量合并（镜像 py：后出现的同名覆盖 byname；只 setdefault+update open_ids）
  if (localMap && typeof localMap === 'object' && Array.isArray(localMap.people)) {
    const byName = new Map()
    for (const p of m.people) byName.set((p && p.name !== undefined ? p.name : null), p)
    for (const per of localMap.people) {
      const tgt = byName.get((per && per.name !== undefined ? per.name : null))
      if (!tgt) continue
      if (!tgt.open_ids || typeof tgt.open_ids !== 'object' || Array.isArray(tgt.open_ids)) tgt.open_ids = {}
      Object.assign(tgt.open_ids, objCopyJs(per && per.open_ids))
    }
  }
  // ③ open_ids 缓存反查（app 无关：扫所有人的所有 app；同一人多 app 命中只算一条）
  const hits = []
  for (const person of m.people) {
    const ids = (person && person.open_ids) || {}
    for (const ou of Object.values(objCopyJs(ids))) {
      if (ou === openId) { hits.push(person); break }
    }
  }
  if (hits.length > 1) return { actor: null, err: E_DUPLICATE }   // ≥2 人 ⇒ 判表损坏
  if (!hits.length) {
    // pending 里显式列出的人 ⇒ open_id_missing（等补），否则彻底未知
    for (const p of (Array.isArray(m.pending) ? m.pending : [])) {
      if (p && p.open_id === openId) return { actor: null, err: E_MISSING }
    }
    return { actor: null, err: E_UNKNOWN_PERSON }
  }
  const person = hits[0]
  // ④ 在职校验（契约 §五 V1.2：离职三态 ⇒ not_active；其余必须是在职，否则 unknown_status）
  const st = String(person.status || '').trim()
  if (INACTIVE_STATUS.has(st)) return { actor: null, err: E_NOT_ACTIVE }
  if (!ACTIVE_STATUS.has(st)) return { actor: null, err: E_UNKNOWN_STATUS }
  // ⑤ 岗位授权：job_id 真查岗位表（契约 §三：非空即过 = 空判，作废；卡号 ≠ 岗位）。
  //    岗位表缺失/坏表 ⇒ 集合为空 ⇒ 全拒（fail-closed，不许因缺表放行）。
  const jid = String(person.job_id || '').trim()
  let job = null
  if (jid && jobGrants && typeof jobGrants === 'object' && Array.isArray(jobGrants.jobs)) {
    for (const j of jobGrants.jobs) {
      if (j && typeof j === 'object' && String(j.id || '').trim() === jid) { job = j; break }
    }
  }
  if (!job) return { actor: null, err: E_NOT_GRANTED }
  // ⑥ 组装 actor（键序与 py 逐字一致，parity 断言直接 stringify 比对）——契约 §二 13 字段：
  //    判定 8（grants/writable_scopes/item_grants 从岗位表现取，人级不存 grants，§四）＋
  //    标识/追溯 5。🔴 open_id 必须回带：不带会被内核【删除】而非覆写。
  return {
    actor: {
      // V1.1（2026-10-15，维护者 台账 H 系列）：新增 display_name（纯显示，兜底 name）；
      // name 保持真名（契约原语义）；「注入 name 处 display_name 优先」在
      // applyActorToArguments 的 name 键覆写处生效 —— 判权路径零改动。
      name: (person.name === undefined || person.name === null) ? '' : person.name,
      display_name: (person.display_name === undefined || person.display_name === null || person.display_name === '')
        ? ((person.name === undefined || person.name === null) ? '' : person.name)
        : person.display_name,
      scopes: arrCopyJs(person.scopes),
      grants: objCopyJs(job.grants),
      extra_grants: objCopyJs(person.extra_grants),
      extra_grants_until: objCopyJs(person.extra_grants_until),
      writable_scopes: arrCopyJs(job.writable_scopes),
      is_cm: Boolean(person.is_cm),
      item_grants: objCopyJs(job.item_grants),
      open_id: String(openId),
      union_id: String(person.union_id || ''),
      person_id: String(person.person_id || ''),
      job_id: jid,
      source: 'identity_map@v' + String(m.v === undefined || m.v === null ? '?' : m.v),
    },
    err: null,
  }
}

function readTextNoBom (p) {
  return fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
}

export function makeResolver ({ mapPath = null,
                              resolverPath = null,
                              jobGrantsPath = null,
                              workspaceRoot = null,
                              python = null, timeoutMs = 8000 } = {}) {
  const cache = new Map()
  let cachedTableSig = null

  // python 解释器也要探测：服务器叫 `python3`，Windows 上通常只有 `python` / `py`
  //（2026-10-04 实测：写死 `python3` ⇒ 本机 `resolver_no_json`）
  let cachedPython = null

  // 内部记录（2026-10-29）：探测失败必须留痕。
  // 旧实现 `catch { /* 试下一个 */ }` 把「命令不存在（ENOENT）／退出码非 0／超时（ETIMEDOUT）」
  // 一并无声吞掉，三个候选都不可用时只剩一句 `return 'python3'` —— 事后日志里只能看到
  // `resolver_no_json`，根本不知道是解释器起不来。现逐个候选记下 名称＋错误码/退出码/信号，
  // 全挂时向 stderr 打一条明确告警。🔴 只加可见性：返回语义不变（仍回退 `'python3'`，不新增抛出路径）。
  function probeFailDetail (r) {
    if (r && r.error) {
      const code = String(r.error.code || r.error.message || r.error)
      return 'error=' + code.slice(0, 60) + (code === 'ETIMEDOUT' ? '(超时)' : '')
    }
    if (r && r.signal) return 'signal=' + r.signal
    return 'exit=' + String(r ? r.status : '?') +
      ' stdout=' + JSON.stringify(String((r && r.stdout) || '').trim().slice(0, 20))
  }
  function currentPython () {
    if (python) return python
    if (process.env.MAILBOX_PYTHON) return process.env.MAILBOX_PYTHON
    if (cachedPython) return cachedPython
    const failures = []
    for (const c of ['python3', 'python', 'py']) {
      try {
        const r = spawnSync(c, ['-c', 'print(1)'], { encoding: 'utf8', timeout: 5000 })
        if (String(r.stdout || '').trim() === '1') { cachedPython = c; return c }
        failures.push(c + ':' + probeFailDetail(r))
      } catch (e) {
        // spawnSync 本身抛（参数非法等）也要记下，同样不许静默
        failures.push(c + ':throw=' + String((e && e.code) || (e && e.message) || e).slice(0, 60))
      }
    }
    console.warn('[fs] identity-python probe_fail 候选全部不可用 ⇒ 回退 python3（原语义不变）：' +
      failures.join('；'))
    return (cachedPython = 'python3')
  }

  // **动态取路径**：显式入参 ＞ 环境变量 ＞ 服务器固定路径 ＞ `<工作区>/output/g9-identity/`
  // ⇒ 每次调用都重新判 ⇒ 表放进来 / 移走立刻生效，不必等热重载；
  // ⇒ **跟着工作区走**，所以 不同开发机工作区都能找到（2026-10-04 要求）。
  function currentMapPath () {
    if (mapPath) return mapPath
    if (process.env.MAILBOX_IDENTITY_MAP) return process.env.MAILBOX_IDENTITY_MAP
    return pickMapPath(workspaceRoot)
  }
  function currentJobGrantsPath () {
    if (jobGrantsPath) return jobGrantsPath
    if (process.env.MAILBOX_JOB_GRANTS) return process.env.MAILBOX_JOB_GRANTS
    return pickJobGrantsPath(workspaceRoot)
  }
  function currentResolverPath () {
    if (resolverPath) return resolverPath
    if (process.env.MAILBOX_RESOLVER) return process.env.MAILBOX_RESOLVER
    return pickResolverPath(workspaceRoot)
  }
  function tableOk () {
    try { return fs.statSync(currentMapPath()).isFile() } catch { return false }
  }

  return {
    get mapPath () { return currentMapPath() },
    tableOk,
    resolve (openId) {
      const mp = currentMapPath()
      if (!openId) return { actor: null, err: 'no_open_id', tableOk: tableOk() }
      if (!tableOk()) return { actor: null, err: 'map_unavailable', tableOk: false }
      const forcePy = process.env.MAILBOX_RESOLVER_FORCE_PY === '1'
      const rp = currentResolverPath()
      if (forcePy && !fs.existsSync(rp)) return { actor: null, err: 'resolver_missing', tableOk: true }
      // 表换了（mtime 变）⇒ 清缓存，避免"旧身份"
      // 输入换了 ⇒ 清缓存，避免"旧身份"。签名要覆盖**四样**：主表 mtime、本地增量 mtime、
      // 岗位表 mtime、forcePy。（岗位表进签名：改岗位授权必须在换缓存前生效，内部记录 真查链路）
      try {
        let sig = String(fs.statSync(mp).mtimeMs)
        const lp0 = localMapPath()
        if (lp0) {
          try { if (fs.statSync(lp0).isFile()) sig += '|local=' + fs.statSync(lp0).mtimeMs } catch { /* 无增量表 */ }
        }
        const jp0 = currentJobGrantsPath()
        if (jp0) {
          try { if (fs.statSync(jp0).isFile()) sig += '|jg=' + fs.statSync(jp0).mtimeMs } catch { /* 无岗位表 */ }
        }
        sig += '|py=' + (forcePy ? '1' : '0')
        if (cachedTableSig !== null && sig !== cachedTableSig) cache.clear()
        cachedTableSig = sig
      } catch { /* 读不到 mtime 就用旧缓存 */ }
      if (cache.has(openId)) return { ...cache.get(openId), tableOk: true }
      // 岗位授权表加载（契约 §三：job_id 真查；读不到 ⇒ {} ⇒ fail-closed 全拒 job_not_granted）
      let jg = null
      {
        const jp = currentJobGrantsPath()
        try {
          if (jp && fs.statSync(jp).isFile()) jg = JSON.parse(readTextNoBom(jp))
        } catch { jg = null }
      }
      if (!forcePy) {
        // 0.8.0（P0-5）：默认纯 JS —— 主表 ＋ 本地增量（增量只补 open_ids）解析后直调镜像函数。
        let res
        try {
          const mainMap = loadMapJs(readTextNoBom(mp))
          let local = null
          const lp = localMapPath()
          if (lp) {
            // 内部记录 第4项：此处原为 `catch { local = null }` 空吞（WO 原文所指的 `identity-inject.mjs:437`
            // 静默 catch；行号系 2026-10-15 版快照，现移到本行附近）。「无表／坏表／读不了」三种情形
            // 从前无声降级成同一副样子，真出权限或内容问题时日志零线索。现只加留痕，
            // 🔴 **降级行为一字不改**：仍按"没有增量表"继续用主表解析，不新增抛出路径。
            try {
              if (fs.statSync(lp).isFile()) local = loadMapJs(readTextNoBom(lp))
              else noteLocalMapRead(lp, 'absent')
            } catch (e) {
              local = null
              noteLocalMapRead(lp, e)
            }
          }
          const r = resolveActorJs(openId, mainMap, local, jg)
          res = { actor: r.actor || null, err: r.err || null, tableOk: true }
        } catch (e) {
          // 🔴 错误码归一（第十一轮门槛 审查项）：`loadMapJs` 抛的就是文档里的
          //   `map_unavailable`（README「解析接口」错误码清单）。原来无条件加前缀 ⇒
          //   同一份坏主表，JS 通道吐 `resolver_js_failed:map_unavailable`、
          //   Python 通道吐 `map_unavailable`，两条通道的口径**不等价**。
          //   现在：文档内的码原样透出，其它异常才带 `resolver_js_failed:` 前缀（那是"意外"，本来就该可见）。
          //   EACCES/EPERM 分支见 mapMainReadError（内部记录 案1）。
          res = { actor: null, err: mapMainReadError(e), tableOk: true }
        }
        cache.set(openId, res)
        return res
      }
      // 主表 ＋ **本地增量** 合并后再解析（增量只补 `open_ids`；其余字段以主表为准）；
      // 岗位授权表路径一并传入（resolveActor 第三参，契约 §三 真查岗位）
      const code = [
        'import json,sys,os',
        'sys.path.insert(0, sys.argv[1])',
        'from resolve_actor import resolveActor',
        'm = json.load(open(sys.argv[2], encoding="utf-8-sig"))',
        'lp = sys.argv[4] if len(sys.argv) > 4 else ""',
        'if lp and os.path.isfile(lp):',
        '    loc = json.load(open(lp, encoding="utf-8-sig"))',
        '    byname = {p.get("name"): p for p in m.get("people", [])}',
        '    for per in loc.get("people", []):',
        '        tgt = byname.get(per.get("name"))',
        '        if tgt is not None:',
        '            tgt.setdefault("open_ids", {}).update(per.get("open_ids") or {})',
        'jg = {}',
        'jp = sys.argv[5] if len(sys.argv) > 5 else ""',
        'if jp and os.path.isfile(jp):',
        '    try: jg = json.load(open(jp, encoding="utf-8-sig"))',
        '    except Exception: jg = {}',
        'a, e = resolveActor(sys.argv[3], m, jg)',
        'print(json.dumps({"actor": a, "err": e}, ensure_ascii=True))',
      ].join('\n')
      let out
      try {
        const r = spawnSync(currentPython(), ['-c', code, path.dirname(rp), mp, openId, localMapPath(), currentJobGrantsPath()],
          { encoding: 'utf8', timeout: timeoutMs, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
        out = String(r.stdout || '').trim()
      } catch (e) {
        return { actor: null, err: 'resolver_failed:' + String(e && e.message || e).slice(0, 60), tableOk: true }
      }
      // ⚠️ 必须取【第一个】`{` —— 2026-10-04 实测：actor 里含 `grants: {}` / `extra_grants: {}`
      //    这类**嵌套空对象**，用 lastIndexOf('{') 会从那个空对象开始切 ⇒ JSON.parse 必失败
      //    （表现为 resolver_bad_json，且**只在"认得人"时出现** —— 认不出的人 payload 里没有 `{}`，
      //     所以症状看起来时好时坏，极易误判成"编码问题"）。
      const i = out.indexOf('{')
      if (i < 0) return { actor: null, err: 'resolver_no_json', tableOk: true }
      let d
      try { d = JSON.parse(out.slice(i)) } catch { return { actor: null, err: 'resolver_bad_json', tableOk: true } }
      const res = { actor: d.actor || null, err: d.err || null, tableOk: true }
      cache.set(openId, res)
      return res
    },
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 自测（`node identity-inject.mjs --selftest`）—— 与 resolve_actor.py 一样"自带自测"
// ───────────────────────────────────────────────────────────────────────────
export function selftest () {
  let pass = 0; let fail = 0
  const ok = (c, label) => { if (c) { pass++; console.log('  ✅ ' + label) } else { fail++; console.log('  ❌ ' + label) } }

  console.log('── 1) decideAction：无表就拒（2026-10-04 定案）──')
  ok(decideAction({ hasOwner: false, actor: null }) === 'pass-through',
    '非飞书回合（GUI/子代理）⇒ 放行（**不许把维护者自己的电脑锁死** —— 2026-10-04 实测过一次）')
  ok(decideAction({ hasOwner: true, actor: { name: 'x' } }) === 'overwrite', '飞书回合 ＋ 有 actor ⇒ 覆写')
  ok(decideAction({ hasOwner: true, actor: null }) === 'deny', '🔴 飞书回合 ＋ 无 actor ⇒ 拒绝')
  ok(decideAction({ hasOwner: true, actor: null, tableOk: false }) === 'deny',
    '🔴 **表不可达也照样拒**（执行不了总比泄露好；救急走本地特权/SSH 修表）')
  ok(decideAction({ hasOwner: true, actor: null, tableOk: true }) === 'deny',
    '🔴 表可达但认不出这个人 ⇒ 同样拒（两者本质一样：拿不到身份）')

  console.log('── 2) applyActorToArguments：核心自证「塞别人身份必被覆写」──')
  const actor = { name: '示例用户', display_name: '示例称呼', open_id: 'ou_cm', union_id: 'on_cm', scopes: ['公司'] }
  const evil = { name: '老板', open_id: 'ou_boss', scopes: ['全部'], query: 'SELECT 1' }
  const r1 = applyActorToArguments(evil, actor)
  ok(evil.name === '示例称呼', '① 伪造的 name 被覆写，且取 display_name 优先（V1.1）——注入 name=称呼')
  ok(evil.open_id === 'ou_cm', '① 伪造的 open_id 被覆写')
  ok(JSON.stringify(evil.scopes) === JSON.stringify(['公司']), '① 伪造的 scopes 被覆写')
  ok(evil.query === 'SELECT 1', '① 非身份字段（query）原样保留 —— 不误伤工具入参')
  ok(r1.overwritten.sort().join(',') === 'name,open_id,scopes', '① 覆写清单准确：' + r1.overwritten.sort().join(','))

  console.log('── 3) 边界：删除权 / 不新增 / 非对象 ──')
  const evil2 = { name: '示例用户', secret_grant: 'super' }
  applyActorToArguments(evil2, actor, ['name', 'secret_grant'])
  ok(evil2.secret_grant === undefined, '② actor 没有的白名单字段 ⇒ 删除（不许绕过）')
  const minimal = { query: 'x' }
  applyActorToArguments(minimal, actor)
  ok(!('name' in minimal), '③ agent 没传的身份字段 ⇒ 不新增（最小惊讶）')
  ok(applyActorToArguments('nope', actor).reason === 'arguments-not-an-object', '④ 非对象 arguments ⇒ 安全返回，不抛')
  ok(applyActorToArguments({ name: 'x' }, null).reason === 'no-actor', '⑤ 无 actor ⇒ 不动入参')

  console.log('── 4) TurnIdentityStore ──')
  const st = new TurnIdentityStore({ ttlMs: 1000 })
  st.set('agent-1', { actor, chatId: 'oc_1', messageId: 'om_1' })
  const rec = st.get('agent-1')
  ok(rec && rec.actor.name === '示例用户', '存/取正常')
  ok(rec.chatId === 'oc_1' && rec.messageId === 'om_1', '规格要的 (chat_id, message_id) 作溯源字段保留')
  ok(st.get('agent-1', Date.now() + 5000) === null, '过期即视为"无 actor"')
  ok(st.size() === 0, '过期读取顺手清理，不泄漏')

  console.log('── 5) resolver：失败必须返回错误、不抛 ──')
  const r = makeResolver({ mapPath: '/nonexistent/identity_map.json' })
  ok(r.resolve('ou_x').err === 'map_unavailable', '表不存在 ⇒ map_unavailable（tableOk=false **仅供告警文案**；上层按 fail-closed 拒，不再据此放行）')
  ok(r.resolve('').err === 'no_open_id', '空 open_id ⇒ no_open_id')

  console.log('── 5b) 变异自测：EACCES ⇒ 显式「表存在但不可读」──')
  const eAcc = Object.assign(new Error('permission denied, open x'), { code: 'EACCES' })
  ok(mapMainReadError(eAcc).includes('map_unreadable') &&
     mapMainReadError(eAcc).includes('表存在但不可读') &&
     mapMainReadError(eAcc).includes('非未登记'),
    'EACCES ⇒ map_unreadable 显式标注（表在但读不了 ≠ 未登记，误判根因封堵）')
  ok(mapMainReadError(eAcc).includes('EACCES'), '标注附错误码原文（排查者直接读码）')
  ok(mapMainReadError(Object.assign(new Error('x'), { code: 'EPERM' })).includes('map_unreadable'), 'EPERM 同判')
  ok(mapMainReadError(new Error('map_unavailable')) === 'map_unavailable', '坏 JSON 仍原样吐 map_unavailable（JS/Py 两通道口径等价不回归）')
  ok(mapMainReadError(new Error('boom')).startsWith('resolver_js_failed:'), '其余异常仍走 resolver_js_failed 前缀')
  // 端到端变异：真实表文件（stat 过 ⇒ tableOk=true 的前提）+ 注入 readFileSync EACCES。
  // Windows 无 chmod 语义，标准变异法＝patch 读函数；statSync 不 patch，走真实路径。
  // 夹具人带 job_id＋岗位表（岗位链路 fail-closed：无岗位 ⇒ job_not_granted，与本自测无关）。
  {
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'tbl1364-'))
    try {
      const mapF = path.join(td, 'identity_map.json')
      fs.writeFileSync(mapF, JSON.stringify({ v: 1, people: [
        { union_id: 'on_1364', open_ids: { c: 'ou_1364_ok' }, name: 'T1364',
          job_id: 'J1364', status: '在职' },
      ] }))
      const jgF = path.join(td, 'job_grants.json')
      fs.writeFileSync(jgF, JSON.stringify({ v: 1, jobs: [
        { id: 'J1364', grants: {}, writable_scopes: [], item_grants: {} },
      ] }))
      const realRead = fs.readFileSync
      try {
        fs.readFileSync = (p, enc) => {
          if (String(p) === mapF) throw Object.assign(new Error('permission denied, open ' + p), { code: 'EACCES' })
          return realRead(p, enc)
        }
        const bad = makeResolver({ mapPath: mapF, jobGrantsPath: jgF }).resolve('ou_1364_ok')
        ok(bad.err && bad.err.includes('map_unreadable') && bad.err.includes('表存在但不可读'),
          '端到端 EACCES ⇒ DENY err 显式标注「表存在但不可读」')
        ok(bad.tableOk === true, 'tableOk 语义不变（案1 只改失败文案，案2 改语义弃用待另批）')
      } finally {
        fs.readFileSync = realRead
      }
      const good = makeResolver({ mapPath: mapF, jobGrantsPath: jgF }).resolve('ou_1364_ok')
      ok(good.actor && good.actor.name === 'T1364', '正常场景行为不变（读得到表照常认人）')
    } finally {
      fs.rmSync(td, { recursive: true, force: true })
    }
  }

  console.log('── 5c) 本地增量表读态必须显式留痕（旧＝空 catch 无声吞）──')
  {
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'tbl1866-'))
    const mapF = path.join(td, 'identity_map.json')
    const jgF = path.join(td, 'job_grants.json')
    // 第二个人 open_ids 为空 ＋ 名字带独特串 ⇒ ①只在增量里才认得出 ②留痕若泄漏内容立刻被抓
    const LOCAL_NAME = '本机增量人_勿泄漏_1866'
    const LOCAL_OU = 'ou_1866_local_view'
    fs.writeFileSync(mapF, JSON.stringify({ v: 1, people: [
      { union_id: 'on_1866', open_ids: { cli_main: 'ou_1866_main' }, name: 'T1866', job_id: 'J1866', status: '在职' },
      { union_id: 'on_1866_loc', open_ids: {}, name: LOCAL_NAME, job_id: 'J1866', status: '在职' },
    ] }))
    fs.writeFileSync(jgF, JSON.stringify({ v: 1, jobs: [
      { id: 'J1866', grants: {}, writable_scopes: [], item_grants: {} },
    ] }))
    const GOOD_LOCAL = path.join(td, 'identity_map.local.good.json')
    const BAD_LOCAL = path.join(td, 'identity_map.local.bad.json')
    const ACC_LOCAL = path.join(td, 'identity_map.local.eacces.json')
    const MISSING_LOCAL = path.join(td, 'identity_map.local.missing.json')
    const localFix = (ou) => JSON.stringify({ v: 1, people: [{ name: LOCAL_NAME, open_ids: { cli_local1866: ou } }] })
    fs.writeFileSync(GOOD_LOCAL, localFix(LOCAL_OU))
    fs.writeFileSync(BAD_LOCAL, '{ 这不是合法 JSON')
    fs.writeFileSync(ACC_LOCAL, localFix(LOCAL_OU))

    const prevLocal = process.env.MAILBOX_IDENTITY_LOCAL
    // 只截留痕行，其余（含本自测自己的 ✅/❌ 行）原样输出
    const realLog1866 = console.log
    const capture = (fn) => {
      const lines = []
      console.log = (...a) => { const s = a.join(' '); if (s.includes('[fs] identity-local')) lines.push(s); else realLog1866(s) }
      try { fn() } finally { console.log = realLog1866 }
      return lines
    }
    try {
      // ① 正常态：增量合并生效 ⇒ 认得出只在增量里的人，且一行留痕都不打（不误报）
      process.env.MAILBOX_IDENTITY_LOCAL = GOOD_LOCAL
      let res = null
      let lines = capture(() => { res = makeResolver({ mapPath: mapF, jobGrantsPath: jgF }).resolve(LOCAL_OU) })
      ok(res.actor && res.actor.name === LOCAL_NAME, '① 正常态：增量照常合并（只在增量里的 ou 认得出，语义不变）')
      ok(lines.length === 0, '① 正常态：不打任何留痕行 ｜ 实得 ' + lines.length + ' 行')

      // ② 缺失态：打且只打一行 absent，降级行为与旧实现逐字一致
      process.env.MAILBOX_IDENTITY_LOCAL = MISSING_LOCAL
      lines = capture(() => { res = makeResolver({ mapPath: mapF, jobGrantsPath: jgF }).resolve(LOCAL_OU) })
      ok(lines.length === 1 && lines[0].includes('identity-local absent'),
        '② 缺失态：留痕一行且状态=absent（旧实现此处零输出＝静默失效本体） ｜ 实得 ' + JSON.stringify(lines))
      const L2 = lines[0] || '(无留痕行)'
      ok(L2.includes('path=' + MISSING_LOCAL) && L2.includes('impact='),
        '② 缺失态：留痕自带路径＋影响说明（排查者不用猜）')
      ok(res.err === 'unknown_person' && res.actor === null,
        '② 缺失态：降级行为不变（只在增量里的人仍认不出，fail-closed 照旧拒）')

      // ③ 坏 JSON：状态必须是 parse_fail（旧实现与"无表"同一个无声形状）＋ 去重
      process.env.MAILBOX_IDENTITY_LOCAL = BAD_LOCAL
      let rBad = null
      lines = capture(() => { res = (rBad = makeResolver({ mapPath: mapF, jobGrantsPath: jgF })).resolve(LOCAL_OU) })
      ok(lines.length === 1 && lines[0].includes('identity-local parse_fail'),
        '③ 坏 JSON：留痕状态=parse_fail（与 absent 可区分） ｜ 实得 ' + JSON.stringify(lines))
      const L3 = lines[0] || '(无留痕行)'
      ok(L3.includes('parse_fail') && !L3.includes(LOCAL_NAME) && !L3.includes(LOCAL_OU) && !L3.includes('这不是合法 JSON'),
        '③ 坏 JSON：🔴 留痕不含文件内容（A13/A14，只许状态/路径/码/影响）')
      ok(res.err === 'unknown_person', '③ 坏 JSON：不抛异常、降级为仅主表（行为不变）')
      let ghost = null
      const linesDup = capture(() => { ghost = rBad.resolve('ou_1866_ghost') })
      ok(linesDup.length === 0 && ghost.err === 'unknown_person',
        '③b 去重：同因第二次不刷日志（resolve 是每条入站消息的热路径），解析照旧降级')

      // ④ 权限拒：unreadable＋错误码原文（读 leg 注入，与 5b 同款变异手法）
      process.env.MAILBOX_IDENTITY_LOCAL = ACC_LOCAL
      const realRead = fs.readFileSync
      let resAcc = null
      fs.readFileSync = (p, enc) => {
        if (String(p) === ACC_LOCAL) throw Object.assign(new Error('permission denied, open ' + p), { code: 'EACCES' })
        return realRead(p, enc)
      }
      try {
        lines = capture(() => { resAcc = makeResolver({ mapPath: mapF, jobGrantsPath: jgF }).resolve(LOCAL_OU) })
      } finally { fs.readFileSync = realRead }
      ok(lines.length === 1 && lines[0].includes('identity-local unreadable') && lines[0].includes('code=EACCES'),
        '④ 权限拒：留痕状态=unreadable＋附错误码原文（旧实现把 EACCES 也吞成"无表"） ｜ 实得 ' + JSON.stringify(lines))
      const L4 = lines[0] || '(无留痕行)'
      ok(L4.includes('unreadable') && !L4.includes(LOCAL_OU) && !L4.includes(LOCAL_NAME),
        '④ 权限拒：留痕同样不含文件内容')
      ok(resAcc.err === 'unknown_person', '④ 权限拒：降级行为不变（不崩、只用主表）')

      // ⑤ 导出面直测（返回落账行本体 ＋ 分类口径）
      let dAbsent = ''; let dAcc = ''; let dParse = ''; let dNoEnt = ''
      const dl = capture(() => {
        dAbsent = noteLocalMapRead(path.join(td, 'direct-absent.json'), 'absent')
        dAcc = noteLocalMapRead(path.join(td, 'direct-eacces.json'), Object.assign(new Error('denied'), { code: 'EACCES' }))
        dParse = noteLocalMapRead(path.join(td, 'direct-parse.json'), new Error('map_unavailable'))
        dNoEnt = noteLocalMapRead(path.join(td, 'direct-noent.json'), Object.assign(new Error('no such file'), { code: 'ENOENT' }))
      })
      ok(dAbsent.startsWith('[fs] identity-local absent path=') && dl.length === 4, '⑤ 直测：absent 行本体＋每态各打一行')
      ok(dAcc.includes('unreadable') && dAcc.includes('code=EACCES'), '⑤ 直测：EACCES ⇒ unreadable')
      ok(dParse.includes('parse_fail'), '⑤ 直测：map_unavailable ⇒ parse_fail')
      ok(dNoEnt.includes('absent') && dNoEnt.includes('code=ENOENT'), '⑤ 直测：ENOENT ⇒ absent（statSync 抛的"没表"不误报成故障）')
      let dDup = 'x'
      capture(() => { dDup = noteLocalMapRead(path.join(td, 'direct-eacces.json'), Object.assign(new Error('denied'), { code: 'EACCES' })) })
      ok(dDup === '', '⑤ 直测：同（状态＋路径＋码）第二次返回空串＝未重复落账')
    } finally {
      if (prevLocal === undefined) delete process.env.MAILBOX_IDENTITY_LOCAL
      else process.env.MAILBOX_IDENTITY_LOCAL = prevLocal
      fs.rmSync(td, { recursive: true, force: true })
    }
  }

  console.log('── 6) resolveActorJs：resolve_actor.py 的纯 JS 镜像（无 python3 也能认人）──')
  // 夹具与 resolve_actor.py __main__ 的 MAP **逐字段一致** —— 两边同一套题才算镜像。
  // 岗位授权夹具 JOBG 同理镜像 py 的 JG（契约 §三：job_id 真查 jobs[].id，卡号≠岗位）。
  const JOBG = {
    v: 1, jobs: [
      { id: '电商运营助理', card: 'CR-POST-20261003-01', grants: { 销售: 'L2', 财务: 'L1' },
        item_grants: { '财务|净利': 'L2' }, writable_scopes: [] },
      { id: '运营', card: 'CR-POST-20261003-02', grants: { 销售: 'L2', 财务: 'L1' },
        item_grants: {}, writable_scopes: ['业务线:天猫'] },
    ],
  }
  const FIX6 = {
    v: 1, people: [
      { union_id: 'on_cm', open_ids: { cli_main: 'ou_cm_main', cli_hr: 'ou_cm_hr' },
        person_id: 'P-001', name: '示例用户', job_id: '电商运营助理',
        channels: ['main'], is_cm: true,
        status: '在职', scopes: ['公司'], extra_grants: {}, extra_grants_until: {} },
      { union_id: 'on_wgh', open_ids: { cli_main: 'ou_wgh_main' }, name: '伍国衡', job_id: '', status: '在职' },
      { union_id: 'on_gone', open_ids: { cli_main: 'ou_gone_main' }, name: '离职者', status: '离职' },
      { union_id: 'on_pt', open_ids: { cli_main: 'ou_pt_main' }, name: '兼职者', job_id: 'J-PT', status: '兼职' },
      { union_id: 'on_pre', open_ids: { cli_main: 'ou_pre_main' }, name: '待入职者', job_id: 'J-PRE', status: '待入职' },
      { union_id: 'on_new', open_ids: { cli_main: 'ou_new_main' }, name: '新状态者', job_id: '电商运营助理', status: '停薪留职' },
    ],
    pending: [{ name: '李四', open_id: 'ou_lisi_unk', reason: 'union_id 未取到' }],
  }
  const CASES6 = [
    ['ou_cm_main', 'OK:示例用户'], ['ou_cm_hr', 'OK:示例用户'],
    ['ou_pt_main', 'unknown_status'], ['ou_pre_main', 'unknown_status'],
    ['ou_new_main', 'unknown_status'],
    ['ou_unk', 'unknown_person'], ['ou_lisi_unk', 'open_id_missing'],
    ['', 'no_open_id'], ['ou_wgh_main', 'job_not_granted'],
    ['ou_gone_main', 'not_active'], ['ou_nobody_main', 'unknown_person'],
  ]
  const cloneFix = () => JSON.parse(JSON.stringify(FIX6))
  for (const [ou, want] of CASES6) {
    const rr = resolveActorJs(ou, cloneFix(), null, JOBG)
    const got = rr.err || ('OK:' + rr.actor.name)
    ok(got === want, 'JS 镜像：' + (ou || '(空)') + ' → ' + got + (got === want ? '' : '（期望 ' + want + '）'))
  }
  {
    const dup = cloneFix(); dup.people.push(JSON.parse(JSON.stringify(FIX6.people[0])))
    ok(resolveActorJs('ou_cm_main', dup, null, JOBG).err === 'duplicate_open_id', 'JS 镜像：两人共用 open_id ⇒ duplicate_open_id（判表损坏）')
    const withOpenId = resolveActorJs('ou_cm_main', cloneFix(), null, JOBG)
    ok(withOpenId.actor.open_id === 'ou_cm_main', 'JS 镜像：🔴 actor 必须回带 open_id（不带会被内核【删除】而非覆写）')
    // 内部记录 收口 13 字段 ＋ V1.1 display_name ⇒ 14 字段不多不少（契约 §二；channels 已移除）
    ok(Object.keys(withOpenId.actor).length === 14 &&
       withOpenId.actor.writable_scopes.length === 0 &&
       withOpenId.actor.is_cm === true &&
       withOpenId.actor.item_grants['财务|净利'] === 'L2' &&
       withOpenId.actor.union_id === 'on_cm' && withOpenId.actor.job_id === '电商运营助理' &&
       withOpenId.actor.display_name === '示例用户' && withOpenId.actor.name === '示例用户',
      'JS 镜像：14 字段（display_name 兜底 name ＋ 挂岗位现取 grants/writable_scopes/item_grants ＋ is_cm/union_id/job_id）')
    // V4：审批卡号冒充 job_id ⇒ 必须拒（卡号在 jobs[].card，不在 .id）
    const cardFix = cloneFix(); cardFix.people[0].job_id = 'CR-POST-20261003-01'
    ok(resolveActorJs('ou_cm_main', cardFix, null, JOBG).err === 'job_not_granted',
      'V4：卡号冒充 job_id ⇒ job_not_granted（真查岗位表，不再非空即过）')
    // fail-closed：岗位表缺失 ⇒ 即使在职＋真岗位也拒
    ok(resolveActorJs('ou_cm_main', cloneFix(), null, null).err === 'job_not_granted',
      '岗位表缺失 ⇒ fail-closed 全拒（不许因缺表放行）')
    ok(resolveActorJs('ou_cm_main', '\uFEFF' + JSON.stringify(FIX6), null, JOBG).actor.name === '示例用户',
      'JS 镜像：字符串表带 BOM（utf-8-sig 落盘）也能解析')
    const merged = resolveActorJs('ou_cm_local', cloneFix(),
      { people: [{ name: '示例用户', open_ids: { cli_local2: 'ou_cm_local' } }] }, JOBG)
    ok(merged.actor && merged.actor.name === '示例用户', 'JS 镜像：本地增量按 name 合并 open_ids（本机 bot 的 ou 也能认）')
    ok(resolveActorJs('ou_cm_local', cloneFix(), null, JOBG).err === 'unknown_person',
      'JS 镜像：不合并本地增量时该 ou 仍是 unknown_person（合并没漏判成放行）')
  }

  console.log('── 7) parity：JS 与 Python 同夹具逐字段一致（漂移当场暴露）──')
  {
    const pyScript = path.join(path.dirname(fileURLToPath(import.meta.url)),
      'scripts', 'resolve_actor.py')
    let pyBin = ''
    // 内部记录（2026-10-29）同族空吞：自测里的探测也要留痕，否则「跳过 parity」看不出原因
    const pyFails = []
    for (const c of ['python3', 'python', 'py']) {
      try {
        const pr = spawnSync(c, ['-c', 'print(1)'], { encoding: 'utf8', timeout: 5000 })
        if (String(pr.stdout || '').trim() === '1') { pyBin = c; break }
        // spawnSync 不走 throw 报 ENOENT（例：PATH 里没这个命令）⇒ 先看 error.code，别只打 exit=null
        pyFails.push(c + ':' + (pr.error
          ? 'error=' + String(pr.error.code || pr.error.message || pr.error).slice(0, 40)
          : pr.signal ? 'signal=' + pr.signal : 'exit=' + String(pr.status)))
      } catch (e) {
        pyFails.push(c + ':throw=' + String((e && e.code) || (e && e.message) || e).slice(0, 40))
      }
    }
    if (!pyBin || !fs.existsSync(pyScript)) {
      console.log('  ⚠️ 本机没有可用的 python / resolve_actor.py ⇒ parity 对照**跳过**'
        + '（探测失败：' + (pyFails.join('；') || 'python 可执行但 resolve_actor.py 缺失') + '；'
        + 'JS 夹具断言照常全跑；服务器定版前需在有 python 的机器上补跑一次）')
    } else {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-parity-'))
      const mapFile = path.join(tmp, 'identity_map.json')
      const localFile = path.join(tmp, 'identity_map.local.json')
      const jgFile = path.join(tmp, 'job_grants.json')
      fs.writeFileSync(mapFile, JSON.stringify(FIX6), 'utf8')
      fs.writeFileSync(localFile, JSON.stringify({ people: [{ name: '示例用户', open_ids: { cli_local2: 'ou_cm_local' } }] }), 'utf8')
      fs.writeFileSync(jgFile, JSON.stringify(JOBG), 'utf8')
      const prevLocal = process.env.MAILBOX_IDENTITY_LOCAL
      process.env.MAILBOX_IDENTITY_LOCAL = localFile
      try {
        const rJs = makeResolver({ mapPath: mapFile, resolverPath: pyScript, python: pyBin, jobGrantsPath: jgFile })
        const rPy = makeResolver({ mapPath: mapFile, resolverPath: pyScript, python: pyBin, jobGrantsPath: jgFile })
        // ⚠️ FORCE_PY 是**每次 resolve() 调用时**读的 ⇒ 必须逐条切换，不能全程挂着
        //   （否则 JS 那半边也走了 Python 进程，比对的是「自己 vs 自己」= 假绿灯）。
        const prevForce = process.env.MAILBOX_RESOLVER_FORCE_PY
        const restoreForce = () => {
          if (prevForce) process.env.MAILBOX_RESOLVER_FORCE_PY = prevForce
          else delete process.env.MAILBOX_RESOLVER_FORCE_PY
        }
        const norm = (x) => JSON.stringify(x, (k, v) => (v && typeof v === 'object' && !Array.isArray(v))
          ? Object.fromEntries(Object.keys(v).sort().map((kk) => [kk, v[kk]])) : v)
        let drift = 0; let checked = 0
        for (const ou of ['ou_cm_main', 'ou_cm_hr', 'ou_pt_main', 'ou_new_main', 'ou_unk', 'ou_lisi_unk', 'ou_gone_main', 'ou_wgh_main', 'ou_cm_local']) {
          delete process.env.MAILBOX_RESOLVER_FORCE_PY
          const a = rJs.resolve(ou)
          process.env.MAILBOX_RESOLVER_FORCE_PY = '1'
          let b
          try { b = rPy.resolve(ou) } finally { restoreForce() }
          checked++
          const same = norm({ actor: a.actor, err: a.err }) === norm({ actor: b.actor, err: b.err })
          if (!same) { drift++; console.log('    差异 ' + ou + '：JS=' + norm({ actor: a.actor, err: a.err }) + ' PY=' + norm({ actor: b.actor, err: b.err })) }
        }
        ok(drift === 0, 'JS/Py 同夹具 ' + checked + ' 条逐字段一致（含本地增量合并的 ou_cm_local）'
          + (drift ? '：漂移 ' + drift + ' 条' : ''))
        restoreForce()
      } finally {
        if (prevLocal === undefined) delete process.env.MAILBOX_IDENTITY_LOCAL
        else process.env.MAILBOX_IDENTITY_LOCAL = prevLocal
        try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* 临时目录留给系统回收 */ }
      }
    }
  }

  console.log('── 8) （需求 方案A 第一步）：别名覆写 + 关闸净化 + 真值形状校验 ──')
  {
    // ① 开闸支：模型自报 sender_open_id 冒用他人 ⇒ 必须被 actor 真值覆写（旧字节＝白名单不含
    //    该键，冒充值原样过关 ⇒ 本条红）。actor.union_id 空串 ⇒ sender_union_id 被【剔除】。
    const actor8 = { name: '示例用户', open_id: 'ou_cm8', union_id: '', scopes: ['公司'] }
    const evil8 = { sender_open_id: 'ou_boss8', sender_union_id: 'on_faked', query: 'SELECT 1' }
    const r8 = applyActorToArguments(evil8, actor8)
    ok(evil8.sender_open_id === 'ou_cm8', '① 自报 sender_open_id 被覆写为 actor 真值')
    ok(!('sender_union_id' in evil8), '① actor 无 union_id ⇒ 自报 sender_union_id 被剔除（不转发核实不了的值）')
    ok(evil8.query === 'SELECT 1', '① 非身份键（query）不误伤')
    ok(r8.overwritten.includes('sender_open_id'), '① 覆写清单含别名键（审计留痕的数据源）')

    // ② 关闸支·有真值：自报他人 ou ⇒ 覆写；person_id 桥侧无真值来源 ⇒ 一律剔除；name 不误伤。
    const verified8 = { open_id: 'ou_real8', union_id: 'on_real8' }
    const off8 = { open_id: 'ou_boss8', sender_open_id: 'ou_boss8', person_id: 'P-998', name: '老板' }
    const s8 = sanitizeSelfReported(off8, verified8)
    ok(off8.open_id === 'ou_real8' && off8.sender_open_id === 'ou_real8',
      '② 关闸＋有桥侧真值 ⇒ open_id/sender_open_id 一律覆写为入站真值')
    ok(!('person_id' in off8), '② person_id 无桥侧真值来源 ⇒ 剔除（判不了不转发，非编造兜底）')
    ok(off8.name === '老板', '② 关闸支不碰通用名键 name（关闸＝不认人，只堵身份卡）')
    ok(s8.overwritten.length === 2 && s8.dropped.length === 1 && s8.touched === true,
      '② 覆写/剔除计数准确：set=[' + s8.overwritten.join(',') + '] drop=[' + s8.dropped.join(',') + ']')

    // ③ 关闸支·无真值（记录缺失/过期）⇒ fail-closed＝身份键全剔除，而不是放行自报值。
    const off3 = { open_id: 'ou_spoof3', sender_open_id: 'ou_spoof3', file_path: 'a.md' }
    const s3 = sanitizeSelfReported(off3, null)
    ok(!('open_id' in off3) && !('sender_open_id' in off3), '③ 无真值可核 ⇒ 自报身份键全剔除（fail-closed）')
    ok(off3.file_path === 'a.md' && s3.touched === true, '③ 非身份键保留；touched=true ⇒ 调用侧必打审计行')
    const s3b = sanitizeSelfReported(off3, null)
    ok(s3b.touched === false, '③ 已净化的参数二次进入＝零触发（不重复覆写/留痕）')
    ok(sanitizeSelfReported('nope', verified8).reason === 'arguments-not-an-object', '③ 非对象入参安全返回不抛')

    // ④ 形状校验（类型/长度/字符集）：不符＝当真值缺失，绝不允许畸形串进覆写值/日志比对。
    ok(verifiedIdField('ou_Ab9-x_123') === 'ou_Ab9-x_123', '④ 合法 ou 原样通过')
    ok(verifiedIdField('') === '' && verifiedIdField(undefined) === '' && verifiedIdField(123) === '',
      '④ 空/非字符串 ⇒ 拒（返回空串＝按无真值处理）')
    ok(verifiedIdField('ou ' + 'x'.repeat(70)) === '' || verifiedIdField('ou ' + 'x'.repeat(70)).length <= 64,
      '④ 超长 ⇒ 拒')
    ok(verifiedIdField('ou_bad id;rm -rf') === '' && verifiedIdField('ou_中文') === '',
      '④ 字符集外的（空格/分号/非 ASCII）⇒ 拒，杜绝注入面进日志与比对')
  }

  console.log('')
  console.log('自测通过 ' + pass + ' ｜ 失败 ' + fail)
  return fail === 0 ? 0 : 1
}

// 直接 `node identity-inject.mjs --selftest` 时跑自测（被 import 时不跑）
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  if (process.argv.includes('--selftest')) process.exit(selftest())
  console.log('用法：node identity-inject.mjs --selftest')
}

// ── host-side identity glue (moved from index.js during modular split) ──
// Singletons live here now: one store/resolver per process, shared by all bots.
export let __turnIdentity = null
export let __identityResolver = null

// ⚠️ `workspaceRoot` 是 `apply()` 内的局部（index.js:356），**模块级的本函数访问不到** ——
//    2026-10-04 实测踩过：这里写成 `workspaceRoot()` ⇒ 每次抛 `workspaceRoot is not defined`，
//    而调用处的 try/catch 把它**静默吞掉** ⇒ **身份注入悄悄失效**（`rec` 始终为 null，
//    看起来"没被锁死"很安全，其实**根本没在认人**）。
//    ⇒ **必须由调用方把工作区传进来**（三个调用点都在 `apply()` 作用域内，拿得到）。
export function identityCtx (ws) {
  if (!__turnIdentity) __turnIdentity = new TurnIdentityStore()
  // 🔑 表/resolver 的路径**跟着工作区走**（2026-10-04 要求）：
  //    服务器 服务器脚本 优先，其次 `<工作区>/output/g9-identity/`。
  //    ⇒ 表放在工作区里 ⇒ **Syncthing 会把它同步到各开发机** ⇒ HOME(工作目录) 与
  //      办公机(工作目录) 都找得到，**两台都不会被锁死**。不写死任何盘符。
  if (!__identityResolver) __identityResolver = makeResolver({ workspaceRoot: ws || process.cwd() })
  return { store: __turnIdentity, resolver: __identityResolver }
}
// P1-1（0.8.0 互认出站）：主表路径 —— resolver 已建就直接复用它选定的路径（含工作区探测），
// 没建过则独立探测一次。出站 @ 的 name→id 兜底解析只读这张表。
export function identityMapPath () {
  try { return __identityResolver ? __identityResolver.mapPath : pickMapPath(null) } catch { return '' }
}

export function identityGuardOn(bot) {
  return Boolean(bot && bot.cfg && bot.cfg.identityGuard)
}
