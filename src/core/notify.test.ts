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
import { buildDigest, buildSchedule, parseAt } from './notify'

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

describe('v8.119 待办时刻表', () => {
  it('只取未完成、没顺延出去、且时刻合法的待办', () => {
    const d = detail({
      todos: [
        { ...todo('写周报'), time: '9:00' } as never,
        { ...todo('已做完', true), time: '10:00' } as never,
        { ...todo('没设时刻') } as never,
        { ...todo('顺延走了'), time: '11:00', rolledTo: '2026-12-08' } as never,
        { ...todo('时刻乱写'), time: '25:70' } as never,
      ],
    })
    expect(buildSchedule(d)).toEqual([
      { id: '写周报', text: '写周报', at: '09:00', kind: 'at' },
    ])
  })

  it('截止型与提醒型分开传，文案才能分清「开始」和「截止」', () => {
    const d = detail({
      todos: [
        { ...todo('交房租'), time: '17:20', timeType: 'due', deadline: '2026-12-07' } as never,
        { ...todo('开会'), time: '15:00', timeType: 'at' } as never,
        { ...todo('老数据'), time: '16:00' } as never,
      ],
    })
    expect(buildSchedule(d).map((i) => `${i.text}:${i.kind}`)).toEqual([
      '交房租:due',
      '开会:at',
      '老数据:at',
    ])
  })

  it('截止型只在截止当天提醒，未到期的不进表', () => {
    const d = detail({
      todos: [
        { ...todo('后天截止'), time: '17:20', timeType: 'due', deadline: '2026-12-09' } as never,
        { ...todo('今天截止'), time: '17:20', timeType: 'due', deadline: '2026-12-07' } as never,
        { ...todo('无截止日的截止型'), time: '17:20', timeType: 'due' } as never,
      ],
    })
    expect(buildSchedule(d).map((i) => i.text)).toEqual(['今天截止'])
  })

  it('parseAt 补零与越界', () => {
    expect(parseAt('9:05')).toBe('09:05')
    expect(parseAt('09:05')).toBe('09:05')
    expect(parseAt('24:00')).toBeNull()
    expect(parseAt('12:60')).toBeNull()
    expect(parseAt('')).toBeNull()
    expect(parseAt(undefined)).toBeNull()
  })
})
