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
  enabled: boolean
  morning: string
  evening: string
}

export const DEFAULT_NOTIFY_PREFS: NotifyPrefs = {
  enabled: true,
  morning: '09:00',
  evening: '17:20',
}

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
