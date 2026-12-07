/**
 * 桌面提醒摘要（v8.118）——纯函数，Rust 不重算业务口径，只负责到点叫人。
 *
 * 口径与今日视图保持一致：
 *  - 待办：`detail.todos` 里未勾选的
 *  - 习惯：`detail.habits` 里今日未打卡的（已暂停/不命中的本来就不在里面）
 *  - 目标推进：`detail.progress` 各组里未打卡的子任务（它们不在 todos 里，不双算）
 *
 * 返回空 title 表示「今天没什么要提醒的」，Rust 侧据此静默不发。
 */
import type { DayDetail } from '@/core/aggregate'

export type DigestSlot = 'morning' | 'evening'

/** 桌面提醒偏好（时间用本地 "HH:MM"） */
export interface NotifyPrefs {
  /** 总开关：关掉之后早晚摘要与待办提醒都不发 */
  enabled: boolean
  morning: string
  evening: string
  /** 待办到点前的单独提醒（v8.119） */
  todoEnabled: boolean
  /** 提前多少分钟（全局一个值，默认 10） */
  leadMin: number
}

export const DEFAULT_NOTIFY_PREFS: NotifyPrefs = {
  enabled: true,
  morning: '09:00',
  evening: '17:20',
  todoEnabled: true,
  leadMin: 10,
}

/** 提前量的可选档位（设置页下拉） */
export const LEAD_OPTIONS = [5, 10, 15, 30] as const

export interface Digest {
  title: string
  body: string
}

/**
 * 正文里最多点名的条数。
 * 系统横幅正文大约 22 个汉字宽，点名 3 条 + 「等 N 项」必折行；
 * 数字交给标题承担（「今天 5 件，还差 3 项」），正文只列名字，保持一行。
 */
const MAX_NAMES = 2
/** 单个名字超过这个长度就截断，避免通知正文被系统折成两行以上 */
const NAME_MAX = 10

function clip(s: string): string {
  const t = s.trim()
  return t.length > NAME_MAX ? `${t.slice(0, NAME_MAX)}…` : t
}

function joinNames(list: string[], max: number): string {
  const shown = list.slice(0, max).map(clip)
  const rest = list.length - shown.length
  // rest 是「没点名的条数」，不是总数：10 项点名 3 条，剩下的是 7 条
  if (rest === 0) return shown.join('、')
  return rest === 1 ? `${shown.join('、')}…` : `${shown.join('、')} 等 ${rest} 项`
}

interface Counts {
  total: number
  /** 今天还没打卡的条目名，按「待办 → 习惯 → 目标推进」排序 */
  pending: string[]
}

function count(detail: DayDetail): Counts {
  const undoneTodos = detail.todos.filter((t) => !t.done && !t.rolledTo)
  const undoneHabits = detail.habits.filter((h) => !h.done)
  const undoneProgress = detail.progress.flatMap((g) =>
    g.items.filter((it) => !it.done).map((it) => it.text)
  )

  const total =
    detail.todos.filter((t) => !t.rolledTo).length + detail.habits.length +
    detail.progress.reduce((n, g) => n + g.items.length, 0)

  const pending = [
    ...undoneTodos.map((t) => t.text),
    ...undoneHabits.map((h) => h.name),
    ...undoneProgress,
  ]

  return { total, pending }
}

export function buildDigest(detail: DayDetail, slot: DigestSlot): Digest {
  const { total, pending } = count(detail)

  if (slot === 'morning') {
    // 今天本来就没安排 → 不打扰
    if (total === 0) return { title: '', body: '' }
    if (pending.length === 0) {
      return { title: `今天 ${total} 件`, body: '已经全部完成，收工。' }
    }
    return {
      title: `今天 ${total} 件，还差 ${pending.length} 项`,
      body: joinNames(pending, MAX_NAMES),
    }
  }

  // 晚间：全部完成也发一条正向的，避免永远只收到催促
  if (total === 0) return { title: '', body: '' }
  if (pending.length === 0) {
    return { title: '今天全部完成', body: `${total} 件都清了，收工。` }
  }
  return {
    title: `还有 ${pending.length} 项没打卡`,
    body: joinNames(pending, MAX_NAMES),
  }
}

// ---------------- 待办到点提醒（v8.119） ----------------

/** 'at' = 提醒/开始时刻；'due' = 截止时刻（与 TodoRecord.timeType 同义） */
export type ScheduleKind = 'at' | 'due'

/**
 * 推给 Rust 的一条「时刻表」。Rust 不存业务，只按 at 到点叫人，
 * 所以这里必须把文案要用的东西一起带上（主窗口被销毁时也能发）。
 */
export interface ScheduleItem {
  id: string
  text: string
  /** 本地 'HH:mm'，已补零 */
  at: string
  kind: ScheduleKind
}

/** 'H:mm' / 'HH:mm' 都认；越界返回 null（不认识的时刻宁可不提醒） */
export function parseAt(t?: string): string | null {
  if (!t) return null
  const m = /^(\d{1,2}):(\d{2})$/.exec(t.trim())
  if (!m) return null
  const h = Number(m[1])
  const mi = Number(m[2])
  if (h > 23 || mi > 59) return null
  return `${String(h).padStart(2, '0')}:${m[2]}`
}

/**
 * 取「今天值得按点提醒的待办」。
 * 规则：未完成、没被顺延出去、设了时刻。截止型（due）与提醒型（at）都进表，
 * 由 Rust 侧决定文案与补发窗口——两种语义的差别只在措辞和 grace，不在数据。
 */
export function buildSchedule(detail: DayDetail): ScheduleItem[] {
  const out: ScheduleItem[] = []
  for (const t of detail.todos) {
    if (t.done || t.rolledTo) continue
    const at = parseAt(t.time)
    if (!at) continue
    const kind: ScheduleKind = t.timeType === 'due' ? 'due' : 'at'
    // 截止型带 deadline 时，未到期也会天天出现在置顶组——只有今天就是截止日才喊，
    // 否则「12/10 截止」的活在 12/7 下午就会被提醒一次，纯属噪音。
    if (kind === 'due' && t.deadline !== detail.date) continue
    out.push({ id: t.id, text: t.text, at, kind })
  }
  return out
}
