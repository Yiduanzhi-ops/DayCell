/**
 * 桌面提醒摘要（v8.118）测试。
 *
 * 只验口径，不验排版：
 *  - 待办 / 习惯 / 目标推进三路都要算上，且推进的条目不在 todos 里不双算
 *  - 早间今天没安排 → 空标题（Rust 侧据此静默）
 *  - 晚间全部完成 → 正向一条，不是催促
 */
import { describe, expect, it } from 'vitest'
import type { DayDetail } from '@/core/aggregate'
import type { TodoRecord } from '@/core/types'
import { buildDigest } from './notify'

function detail(over: Partial<DayDetail>): DayDetail {
  return {
    date: '2026-12-07' as DayDetail['date'],
    summary: { todoTotal: 0, todoDone: 0, habitTotal: 0, habitDone: 0 } as unknown as DayDetail['summary'],
    todos: [],
    overdueTrace: [],
    notes: [],
    expenses: [],
    anniversaries: [],
    annivDones: [],
    lunar: null,
    prevDayRollable: 0,
    habits: [],
    review: null,
    progress: [],
    ...over,
  }
}

const todo = (text: string, done = false): TodoRecord =>
  ({ id: text, type: 'todo', date: '2026-12-07', text, done }) as TodoRecord

describe('v8.118 桌面提醒摘要', () => {
  it('早间：三路合计，点名未打卡的条目', () => {
    const d = detail({
      todos: [todo('写周报'), todo('回邮件', true)],
      habits: [
        { id: 'h1', name: '练字', freq: { kind: 'daily' } as never, done: false },
        { id: 'h2', name: '跑步', freq: { kind: 'daily' } as never, done: true },
      ],
      progress: [
        {
          goalId: 'g1',
          goalTitle: '考研',
          stageTitle: null,
          items: [
            { subtaskId: 's1', todoId: 't1', text: '背单词', done: false, days: 1, recent: [] } as never,
          ],
        },
      ],
    })
    const r = buildDigest(d, 'morning')
    expect(r.title).toBe('今天 5 件，还差 3 项')
    // 3 项只点名 2 条，剩下 1 条用省略号，不写「等 1 项」（怪）
    expect(r.body).toBe('写周报、练字…')
  })

  it('早间：今天本来就没安排 → 空标题（不打扰）', () => {
    const r = buildDigest(detail({}), 'morning')
    expect(r.title).toBe('')
    expect(r.body).toBe('')
  })

  it('早间：全都完成了也不报错', () => {
    const r = buildDigest(detail({ todos: [todo('写周报', true)], habits: [] }), 'morning')
    expect(r.title).toBe('今天 1 件')
    expect(r.body).toBe('已经全部完成，收工。')
  })

  it('晚间：全部完成 → 正向一条', () => {
    const r = buildDigest(detail({ todos: [todo('写周报', true), todo('回邮件', true)] }), 'evening')
    expect(r.title).toBe('今天全部完成')
    expect(r.body).toBe('2 件都清了，收工。')
  })

  it('晚间：有剩余 → 标题给数量，正文点名并折叠超出部分', () => {
    const d = detail({
      todos: [todo('写周报'), todo('回邮件'), todo('订机票'), todo('交房租')],
    })
    const r = buildDigest(d, 'evening')
    expect(r.title).toBe('还有 4 项没打卡')
    expect(r.body).toBe('写周报、回邮件 等 2 项')
  })

  it('晚间：没安排 → 不打扰', () => {
    expect(buildDigest(detail({}), 'evening').title).toBe('')
  })
})
