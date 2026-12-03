/**
 * aggregate 层测试。
 *
 * 三类重点：
 *  1. **算得对**：进度排除 rolledTo、分类汇总降序、E21 归并、墓碑排除、E4 农历降级
 *  2. **查得少**：CORE-API §6 的查询次数是硬契约，用间谍断言，退化即失败
 *  3. **形状稳**：月恒 42 格、周恒 7 行、顺序确定（React key 与快照测试都依赖它）
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeClock, type FakeClock } from '../clock'
import { createSeqIdGen } from '../id'
import type { AnniversaryResolution, LunarApi, LunarInfo } from '../lunar'
import { createRepos, DEFAULT_CATEGORIES, type Repos } from '../repo'
import { createMemoryStore } from '../store/memory'
import type { RecordStore } from '../store/types'
import type { DateKey } from '../types'
import { createAggregates, DELETED_CAT_LABEL, type Aggregates } from './index'
import { addDays, dowOf, keyOf } from '../date'

const k = (s: string): DateKey => s as DateKey

// ---------------------------------------------------------------------------
// 假农历：可控、同步、不引入 lunar-typescript（真库要动态 import，测试里是纯负担）
// ---------------------------------------------------------------------------

/** 农历日 → 各年的公历落点。键形如 '2026|08-15' */
type LunarAnnivMap = Record<string, string>

function fakeLunar(
  infos: Record<string, LunarInfo>,
  anniv: LunarAnnivMap = {},
): LunarApi {
  return {
    lunarOf: (key) => infos[key] ?? null,
    lunarAnniversary: (lunarDate, year): AnniversaryResolution => {
      const mmdd = lunarDate.slice(5)
      const hit = anniv[`${year}|${mmdd}`]
      return {
        key: hit ? k(hit) : null,
        usedFallbackMonth: false,
        usedFallbackDay: false,
      }
    },
    supportedRange: () => ({ from: k('1900-01-01'), to: k('2100-12-31') }),
  }
}

const LUNAR: Record<string, LunarInfo> = {
  '2026-09-29': { lunarDay: '十九', lunarMonth: '八', isLeapMonth: false },
  '2026-09-25': { lunarDay: '十五', lunarMonth: '八', isLeapMonth: false, festival: '中秋节' },
  '2026-09-07': { lunarDay: '廿六', lunarMonth: '七', isLeapMonth: false, solarTerm: '白露' },
  '2026-10-02': { lunarDay: '廿二', lunarMonth: '八', isLeapMonth: false },
}

// ---------------------------------------------------------------------------

let store: RecordStore
let repos: Repos
let agg: Aggregates
let catId: Record<string, string>
let clock: FakeClock

beforeEach(async () => {
  clock = createFakeClock(1_700_000_000_000)
  store = createMemoryStore({ now: clock })
  await store.init()
  repos = createRepos({ store, now: clock, idGen: createSeqIdGen() })
  await repos.categories.seedDefaults()
  agg = createAggregates({ store, repos, lunar: fakeLunar(LUNAR, { '2026|10-02': '2026-10-02' }) })

  const m = await repos.categories.nameMap()
  catId = {}
  for (const [id, name] of m) catId[name] = id
})

/**
 * 造一天的数据。
 *
 * ⚠️ **每条记录之间推进时钟**：否则 createdAt 全部相同，顺序会落到 sortDated 的
 *    id 字典序兜底上，"按创建顺序返回"这个断言就测不到真东西了。
 */
async function seedDay(
  date: string,
  o: { todos?: number; done?: number; notes?: number; expenses?: Array<[string, number]> } = {},
): Promise<void> {
  for (let i = 0; i < (o.todos ?? 0); i++) {
    const t = await repos.todos.create(k(date), `${date} 待办${i + 1}`)
    clock.advance(1000)
    if (i < (o.done ?? 0)) await repos.todos.toggle(t.id)
  }
  for (let i = 0; i < (o.notes ?? 0); i++) {
    await repos.notes.create(k(date), `${date} 想法${i + 1}`)
    clock.advance(1000)
  }
  for (const [name, cents] of o.expenses ?? []) {
    await repos.expenses.create(k(date), { amountCents: cents, catId: catId[name]!, note: name })
    clock.advance(1000)
  }
}

// ===========================================================================

describe('aggregateDay — 单日指示器', () => {
  it('计数、金额、isEmpty', async () => {
    await seedDay('2026-09-29', { todos: 3, done: 1, notes: 2, expenses: [['餐饮', 2850], ['交通', 1000]] })
    const d = await agg.aggregateDay(k('2026-09-29'))

    expect(d.date).toBe('2026-09-29')
    expect(d.todoDone).toBe(1)
    expect(d.todoTotal).toBe(3)
    expect(d.noteCount).toBe(2)
    expect(d.costCents).toBe(3850)
    expect(d.isEmpty).toBe(false)
  })

  it('空的一天：三类全 0、isEmpty 为 true', async () => {
    const d = await agg.aggregateDay(k('2026-09-21'))
    expect(d).toMatchObject({ todoDone: 0, todoTotal: 0, noteCount: 0, costCents: 0, isEmpty: true })
    expect(d.byCat).toEqual([])
  })

  it('byCat 金额降序，且带分类名', async () => {
    await seedDay('2026-09-29', {
      expenses: [['餐饮', 1000], ['交通', 5000], ['购物', 3000], ['娱乐', 3000]],
    })
    const d = await agg.aggregateDay(k('2026-09-29'))
    expect(d.byCat.map((c) => c.name)).toEqual(['交通', '购物', '娱乐', '餐饮'])
    expect(d.byCat.map((c) => c.cents)).toEqual([5000, 3000, 3000, 1000])
  })

  it('同额分类按 catId 升序 —— 输出必须确定，否则 React key 会抖', async () => {
    await seedDay('2026-09-29', { expenses: [['娱乐', 3000], ['购物', 3000]] })
    const a = await agg.aggregateDay(k('2026-09-29'))
    const b = await agg.aggregateDay(k('2026-09-29'))
    expect(a.byCat).toEqual(b.byCat)
    expect(a.byCat[0]!.catId < a.byCat[1]!.catId).toBe(true)
  })

  it('同分类多笔合并成一行', async () => {
    await seedDay('2026-09-29', { expenses: [['餐饮', 1000], ['餐饮', 2000], ['交通', 500]] })
    const d = await agg.aggregateDay(k('2026-09-29'))
    expect(d.byCat).toHaveLength(2)
    expect(d.byCat[0]).toMatchObject({ name: '餐饮', cents: 3000 })
  })

  it('★ PRD US-04：进度排除已顺延出去的待办', async () => {
    await seedDay('2026-09-28', { todos: 3, done: 1 })
    await repos.todos.rollOver(k('2026-09-28'), k('2026-09-29'))

    const from = await agg.aggregateDay(k('2026-09-28'))
    // 原 3 条、完成 1 条、顺延 2 条 → 这天只剩 1 条且已完成
    expect(from.todoDone).toBe(1)
    expect(from.todoTotal).toBe(1)

    const to = await agg.aggregateDay(k('2026-09-29'))
    expect(to.todoTotal).toBe(2)
    expect(to.todoDone).toBe(0)
  })

  it('软删除的记录不计入任何数字', async () => {
    await seedDay('2026-09-29', { todos: 2, notes: 2, expenses: [['餐饮', 1000]] })
    const t = (await repos.todos.byDate(k('2026-09-29')))[0]!
    const n = (await repos.notes.byDate(k('2026-09-29')))[0]!
    const e = (await repos.expenses.byDate(k('2026-09-29')))[0]!
    await repos.todos.softDelete(t.id)
    await repos.notes.softDelete(n.id)
    await repos.expenses.softDelete(e.id)

    const d = await agg.aggregateDay(k('2026-09-29'))
    expect(d.todoTotal).toBe(1)
    expect(d.noteCount).toBe(1)
    expect(d.costCents).toBe(0)
    expect(d.byCat).toEqual([])
  })

  it('label 由 cellLabel 决定：节日 > 纪念日 > 节气 > 农历', async () => {
    await repos.anniversaries.create({ title: '妈妈生日', date: '2000-10-02', isLunar: true, repeat: 'yearly' })
    const midAutumn = await agg.aggregateDay(k('2026-09-25'))
    expect(midAutumn.label.text).toBe('中秋节')

    const term = await agg.aggregateDay(k('2026-09-07'))
    expect(term.label.text).toBe('白露')

    const anniv = await agg.aggregateDay(k('2026-10-02'))
    expect(anniv.anniversaries).toEqual(['妈妈生日'])
    expect(anniv.label.text).toBe('妈妈生日')

    const plain = await agg.aggregateDay(k('2026-09-29'))
    expect(plain.label.text).toBe('十九')
  })

  it('★ PRD E4：农历库不可用时不抛错，label 降级、公历纪念日照常', async () => {
    const noLunar = createAggregates({ store, repos, lunar: null })
    await repos.anniversaries.create({ title: '结婚纪念', date: '2020-09-29', isLunar: false, repeat: 'yearly' })
    await repos.anniversaries.create({ title: '妈妈生日', date: '2000-10-02', isLunar: true, repeat: 'yearly' })
    await seedDay('2026-09-29', { notes: 1 })

    const d = await noLunar.aggregateDay(k('2026-09-29'))
    expect(d.anniversaries).toEqual(['结婚纪念']) // 农历那条整类跳过
    expect(d.label.text).toBe('结婚纪念')
    expect(d.noteCount).toBe(1)
  })

  it('★ PRD E21：分类被删 → 这笔钱并进「其他」，不单独成行', async () => {
    const tmp = await repos.categories.create('临时')
    await seedDay('2026-09-29', { expenses: [['其他', 1000]] })
    await repos.expenses.create(k('2026-09-29'), { amountCents: 2500, catId: tmp.id, note: 'x' })
    await repos.categories.softDelete(tmp.id)

    const d = await agg.aggregateDay(k('2026-09-29'))
    expect(d.costCents).toBe(3500) // 总额不受影响：钱确实花掉了
    expect(d.byCat).toHaveLength(1)
    expect(d.byCat[0]).toMatchObject({ name: '其他', cents: 3500 })
  })

  it('★ PRD E21 极端情况：连「其他」也被删了 → 显示「已删除分类」', async () => {
    const tmp = await repos.categories.create('临时')
    await repos.expenses.create(k('2026-09-29'), { amountCents: 2500, catId: tmp.id, note: 'x' })
    await repos.categories.softDelete(tmp.id)
    await repos.categories.softDelete(catId['其他']!)

    const d = await agg.aggregateDay(k('2026-09-29'))
    expect(d.costCents).toBe(2500)
    expect(d.byCat).toHaveLength(1)
    expect(d.byCat[0]!.name).toBe(DELETED_CAT_LABEL)
  })

  it('分类改名后需 invalidate()，否则显示旧名（缓存的代价，写在契约里）', async () => {
    await seedDay('2026-09-29', { expenses: [['餐饮', 1000]] })
    expect((await agg.aggregateDay(k('2026-09-29'))).byCat[0]!.name).toBe('餐饮')

    await repos.categories.rename(catId['餐饮']!, '吃喝')
    expect((await agg.aggregateDay(k('2026-09-29'))).byCat[0]!.name).toBe('餐饮') // 仍是缓存

    agg.invalidate()
    expect((await agg.aggregateDay(k('2026-09-29'))).byCat[0]!.name).toBe('吃喝')
  })
})

describe('aggregateWeek — 恒 7 行', () => {
  it('返回 7 天，周一开头，含选中日', async () => {
    const { days } = await agg.aggregateWeek(k('2026-09-29')) // 周二
    expect(days).toHaveLength(7)
    expect(days.map((d) => d.date)).toEqual([
      '2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01',
      '2026-10-02', '2026-10-03', '2026-10-04',
    ])
  })

  it('weekStartsOn=0 时改成周日开头', async () => {
    const { days } = await agg.aggregateWeek(k('2026-09-29'), { weekStartsOn: 0 })
    expect(days[0]!.date).toBe('2026-09-27')
    expect(days).toHaveLength(7)
  })

  it('total 汇总三类，daysWithNotes 只数有想法的天', async () => {
    await seedDay('2026-09-28', { todos: 2, done: 2, notes: 1, expenses: [['餐饮', 1000]] })
    await seedDay('2026-09-29', { todos: 3, done: 1, notes: 2, expenses: [['交通', 2000]] })
    await seedDay('2026-09-30', { todos: 1, done: 0 })

    const { total } = await agg.aggregateWeek(k('2026-09-29'))
    expect(total).toEqual({ todoDone: 3, todoTotal: 6, daysWithNotes: 2, costCents: 3000 })
  })

  it('★ 查询次数：一周只发 1 次 byDateAll（CORE-API §6）', async () => {
    const spy = vi.spyOn(store, 'byDateAll')
    await agg.aggregateWeek(k('2026-09-29'))
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]).toEqual(['2026-09-28', '2026-10-04'])
  })

  it('周行带正文预览：待办前 3、想法前 2（US-08）', async () => {
    await seedDay('2026-09-29', { todos: 5, done: 1, notes: 3 })
    const { days } = await agg.aggregateWeek(k('2026-09-29'))
    const tue = days[1]!
    expect(tue.todoPreview.map((t) => t.text)).toEqual([
      '2026-09-29 待办1', '2026-09-29 待办2', '2026-09-29 待办3',
    ]) // 已完成的也在前 3（周行要划线显示），只有 rolledTo 才排除
    expect(tue.notePreview.map((n) => n.text)).toEqual(['2026-09-29 想法1', '2026-09-29 想法2'])
  })

  it('v8.104 预览按时间排：有时间的升序在前、没时间的沉底，截止型仍置顶', async () => {
    const d = k('2026-09-29')
    // 先造没时间的（原序在前），再造有时间的：排序必须能把有时间的提到前面
    await repos.todos.create(d, '没时间的事')
    clock.advance(1000)
    await repos.todos.create(d, '下午开会', null, '15:00')
    clock.advance(1000)
    await repos.todos.create(d, '早上跑步', null, '07:00')
    clock.advance(1000)
    // 截止型即使没时间也排最前（既有 DDL 置顶语义）
    await repos.todos.create(d, '交周报', d)

    const { days } = await agg.aggregateWeek(k('2026-09-29'))
    const tue = days[1]!
    expect(tue.todoPreview.map((t) => t.text)).toEqual(['交周报', '早上跑步', '下午开会'])
    expect(tue.todoTotal).toBe(4) // 排序只改预览取样，不动计数
  })

  it('预览排除已顺延出去的待办；来源日不再显示痕迹（v8.79 连痕迹也不留）', async () => {
    await seedDay('2026-09-28', { todos: 2 })
    await repos.todos.rollOver(k('2026-09-28'), k('2026-09-29'))
    const { days } = await agg.aggregateWeek(k('2026-09-29'))
    const mon = days[0]! // 09-28：原有 2 条都顺延出去了
    expect(mon.todoPreview).toHaveLength(0)
    expect(mon.todoTotal).toBe(0)
    const tue = days[1]! // 09-29：顺延来的 2 条，带 rolledFrom
    expect(tue.todoPreview.map((t) => t.rolledFrom)).toEqual(['2026-09-28', '2026-09-28'])
  })

  it('★ 逾期完成的截止任务：归位完成日，截止日留痕迹，周汇总只算一次', async () => {
    const t = await repos.todos.create(k('2026-09-28'), '逾期交报告', '2026-09-28')
    clock.advance(1000)
    await repos.todos.toggle(t.id, k('2026-10-02'))

    const { days, total } = await agg.aggregateWeek(k('2026-09-29'))
    const mon = days[0]! // 09-28：截止日，任务是后来才完成的
    const fri = days[4]! // 10-02：完成日

    expect(mon.todoTotal).toBe(0)
    expect(mon.overdueTrace).toEqual([
      { id: t.id, text: '逾期交报告', doneOn: '2026-10-02' },
    ])
    expect(mon.isEmpty).toBe(false) // 有痕迹不算空白的一天

    expect(fri.todoDone).toBe(1)
    expect(fri.todoTotal).toBe(1)
    expect(fri.todoPreview.map((x) => x.text)).toEqual(['逾期交报告'])
    expect(fri.todoPreview[0]!.done).toBe(true)

    // 同一周内：截止日痕迹不计数，只有完成日计入 → 不是 1/2 或 2/2
    expect(total.todoDone).toBe(1)
    expect(total.todoTotal).toBe(1)
  })

  it('v8.98 日视图：截止日显示「截止日未完成」痕迹，完成日显示已完成', async () => {
    const t = await repos.todos.create(k('2026-09-28'), '逾期交报告', '2026-09-28')
    clock.advance(1000)
    await repos.todos.toggle(t.id, k('2026-10-02'))

    // 截止日：任务已被完成日吸走，todos 为空；只留一条历史痕迹，不进 0/1
    const mon = await agg.aggregateDayDetail(k('2026-09-28'))
    expect(mon.todos).toHaveLength(0)
    expect(mon.overdueTrace).toEqual([
      { id: t.id, text: '逾期交报告', doneOn: '2026-10-02' },
    ])
    expect(mon.summary.todoDone).toBe(0)
    expect(mon.summary.todoTotal).toBe(0)
    expect(mon.summary.isEmpty).toBe(false) // 有痕迹不算“这一天还什么都没有”

    // 完成日：正常已完成，不再重复留痕迹
    const fri = await agg.aggregateDayDetail(k('2026-10-02'))
    expect(fri.todos.map((x) => x.text)).toEqual(['逾期交报告'])
    expect(fri.todos[0]!.done).toBe(true)
    expect(fri.overdueTrace).toEqual([])
  })

  it('v8.98 提醒型不生成日视图逾期痕迹：即使完成日晚于提醒日', async () => {
    const t = await repos.todos.create(
      k('2026-09-28'),
      '提醒喝水',
      '2026-09-28',
      '18:00',
      undefined,
      undefined,
      'at',
    )
    clock.advance(1000)
    await repos.todos.toggle(t.id, k('2026-10-02'))

    const mon = await agg.aggregateDayDetail(k('2026-09-28'))
    expect(mon.overdueTrace).toEqual([])
  })

  it('按时完成的截止任务只在完成日显示，截止日不留痕迹', async () => {
    const t = await repos.todos.create(k('2026-09-29'), '按时交报告', '2026-09-29')
    clock.advance(1000)
    await repos.todos.toggle(t.id, k('2026-09-29'))

    const { days, total } = await agg.aggregateWeek(k('2026-09-29'))
    const tue = days[1]!
    expect(tue.todoPreview.map((x) => x.text)).toEqual(['按时交报告'])
    expect(tue.todoPreview[0]!.done).toBe(true)
    expect(tue.overdueTrace).toEqual([])
    expect(total).toMatchObject({ todoDone: 1, todoTotal: 1 })
  })

  it('未完成的截止任务只留在截止日那一行，不逐日注入', async () => {
    await repos.todos.create(k('2026-09-30'), '未完成报告', '2026-09-30')
    const { days, total } = await agg.aggregateWeek(k('2026-09-29'))
    const wed = days[2]!
    expect(wed.todoPreview.map((x) => x.text)).toEqual(['未完成报告'])
    expect(wed.todoDone).toBe(0)
    expect(wed.todoTotal).toBe(1)
    expect(days.filter((d) => d.todoTotal > 0).map((d) => d.date)).toEqual(['2026-09-30'])
    expect(total).toMatchObject({ todoDone: 0, todoTotal: 1 })
  })

  it('截止日在上一周、完成日在本周：上一周留痕迹，本周显示已完成', async () => {
    const t = await repos.todos.create(k('2026-09-28'), '跨周完成', '2026-09-28')
    clock.advance(1000)
    await repos.todos.toggle(t.id, k('2026-10-05'))

    const prev = await agg.aggregateWeek(k('2026-09-29'))
    const prevMon = prev.days[0]!
    expect(prevMon.overdueTrace.map((x) => x.id)).toEqual([t.id])
    expect(prevMon.todoTotal).toBe(0)

    const next = await agg.aggregateWeek(k('2026-10-05'))
    const nextMon = next.days[0]!
    expect(nextMon.todoDone).toBe(1)
    expect(nextMon.todoTotal).toBe(1)
    expect(nextMon.todoPreview.map((x) => x.text)).toEqual(['跨周完成'])
    expect(next.total).toMatchObject({ todoDone: 1, todoTotal: 1 })
  })

  it('lunarDay 给 UI 拼「中秋节 · 十五」（label 被节日占用时的副标签）', async () => {
    const { days } = await agg.aggregateWeek(k('2026-09-25'))
    const fri = days.find((d) => d.date === '2026-09-25')!
    expect(fri.label.text).toBe('中秋节')
    expect(fri.lunarDay).toBe('十五')
  })
})

describe('aggregateMonth — 恒 42 格', () => {
  it('返回 42 天，首格是本月 1 号所在周的周一', async () => {
    const days = await agg.aggregateMonth(k('2026-09-15'))
    expect(days).toHaveLength(42)
    expect(days[0]!.date).toBe('2026-08-31') // 2026-09-01 是周二
    expect(days[41]!.date).toBe('2026-10-11')
  })

  it('邻月补齐日也照常聚合（视图不需要自己判断）', async () => {
    await seedDay('2026-08-31', { notes: 1 })
    const days = await agg.aggregateMonth(k('2026-09-15'))
    expect(days[0]!.noteCount).toBe(1)
  })

  it('★ 查询次数：42 格只发 1 次 byDateAll，**不逐日查询**（CORE-API §6）', async () => {
    const spy = vi.spyOn(store, 'byDateAll')
    await agg.aggregateMonth(k('2026-09-15'))
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]).toEqual(['2026-08-31', '2026-10-11'])
  })

  it('★ 禁止用 all() 拿内容记录：全程不调用 store.all 于三个内容表', async () => {
    const spy = vi.spyOn(store, 'all')
    await agg.aggregateMonth(k('2026-09-15'))
    const stores = spy.mock.calls.map((c) => c[0])
    expect(stores.filter((s) => s === 'todos' || s === 'notes' || s === 'expenses')).toEqual([])
    // 只允许 anniversaries / categories 这两张小表走 all()
    expect(new Set(stores)).toEqual(new Set(['anniversaries', 'categories']))
  })

  it('跨年那一格：月视图覆盖到两个年份，纪念日按各自年份解析', async () => {
    await repos.anniversaries.create({ title: '元旦', date: '2020-01-01', isLunar: false, repeat: 'yearly' })
    const days = await agg.aggregateMonth(k('2026-12-15'))
    expect(days[0]!.date).toBe('2026-11-30')
    const newYear = days.find((d) => d.date === '2027-01-01')
    expect(newYear?.anniversaries).toEqual(['元旦'])
  })

  it('一次性纪念日（repeat=none）只在自己那一天出现', async () => {
    await repos.anniversaries.create({ title: '搬家', date: '2026-09-20', isLunar: false, repeat: 'none' })
    const days = await agg.aggregateMonth(k('2026-09-15'))
    expect(days.find((d) => d.date === '2026-09-20')?.anniversaries).toEqual(['搬家'])
    expect(days.filter((d) => d.anniversaries.includes('搬家'))).toHaveLength(1)
  })
})

describe('monthSummary — 标题栏', () => {
  it('只数本月的天，不含月格补齐的邻月日期', async () => {
    await seedDay('2026-08-31', { notes: 1, expenses: [['餐饮', 9999]] }) // 上月，不该计入
    await seedDay('2026-09-05', { todos: 1 })
    await seedDay('2026-09-06', { notes: 1, expenses: [['交通', 1000]] })
    await seedDay('2026-10-01', { notes: 1 }) // 下月，不该计入

    const s = await agg.monthSummary(k('2026-09-15'))
    expect(s.daysWithRecords).toBe(2)
    expect(s.costCents).toBe(1000)
  })

  it('整月无记录 → 0 / 0', async () => {
    expect(await agg.monthSummary(k('2026-09-15'))).toEqual({ daysWithRecords: 0, costCents: 0 })
  })

  it('只有纪念日的一天**算**有记录吗？—— 不算，纪念日不是用户写的东西', async () => {
    await repos.anniversaries.create({ title: '搬家', date: '2026-09-20', isLunar: false, repeat: 'none' })
    const s = await agg.monthSummary(k('2026-09-15'))
    expect(s.daysWithRecords).toBe(0)
  })
})

describe('aggregateDayDetail — v6 首屏关键路径', () => {
  it('返回全文记录，summary 与 aggregateDay 一致', async () => {
    await seedDay('2026-09-29', { todos: 2, done: 1, notes: 1, expenses: [['餐饮', 2850]] })
    const detail = await agg.aggregateDayDetail(k('2026-09-29'))
    const plain = await agg.aggregateDay(k('2026-09-29'))

    expect(detail.todos).toHaveLength(2)
    expect(detail.todos[0]!.text).toBe('2026-09-29 待办1')
    expect(detail.notes).toHaveLength(1)
    expect(detail.expenses).toHaveLength(1)
    expect(detail.summary).toEqual(plain)
  })

  it('v8.79 已顺延出去的源记录不再进入日详情（历史日不留删不掉的痕迹）', async () => {
    await seedDay('2026-09-28', { todos: 2 })
    await repos.todos.rollOver(k('2026-09-28'), k('2026-09-29'))

    const d = await agg.aggregateDayDetail(k('2026-09-28'))
    expect(d.todos).toHaveLength(0) // 内容已搬到 09-29，源日不再显示
    expect(d.summary.todoTotal).toBe(0)
    expect(d.summary.isEmpty).toBe(true) // 空态口径与展示一致

    const to = await agg.aggregateDayDetail(k('2026-09-29'))
    expect(to.todos).toHaveLength(2)
    expect(to.todos.every((t) => t.rolledFrom === '2026-09-28')).toBe(true)
  })

  it('★ prevDayRollable：昨天未完成且未顺延的条数，一次查询顺带拿到', async () => {
    await seedDay('2026-09-28', { todos: 3, done: 1 })
    const d = await agg.aggregateDayDetail(k('2026-09-29'))
    expect(d.prevDayRollable).toBe(2)
  })

  it('昨天全完成 / 已顺延过 → 0（PRD E10：为 0 时不显示横幅）', async () => {
    await seedDay('2026-09-28', { todos: 2, done: 2 })
    expect((await agg.aggregateDayDetail(k('2026-09-29'))).prevDayRollable).toBe(0)

    await seedDay('2026-09-30', { todos: 2 })
    await repos.todos.rollOver(k('2026-09-30'), k('2026-10-01'))
    expect((await agg.aggregateDayDetail(k('2026-10-01'))).prevDayRollable).toBe(0)
  })

  it('★ 查询次数：**1 次** byDateAll 同时覆盖昨天和今天，不为顺延横幅多查一次', async () => {
    const spy = vi.spyOn(store, 'byDateAll')
    await agg.aggregateDayDetail(k('2026-09-29'))
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]).toEqual(['2026-09-28', '2026-09-29'])
  })

  it('v8.20 aggregateDayDetail 带当日习惯（该做的+打卡态；暂停/不命中排除）', async () => {
    await repos.habits.create({ name: '喝水', freq: { kind: 'daily' } })
    const weekly = await repos.habits.create({ name: '周一周三跑', freq: { kind: 'weekly', weekdays: [1, 3] } })
    const paused = await repos.habits.create({ name: '暂停的', freq: { kind: 'daily' } })
    await repos.habits.update(paused.id, { paused: true })
    await repos.checkins.toggle(k('2026-09-28'), weekly.id)

    // 2026-09-29 是周二（dow=2）：daily 命中、weekly 不命中、paused 排除
    const tue = await agg.aggregateDayDetail(k('2026-09-29'))
    expect(tue.habits.map((h) => h.name)).toEqual(['喝水'])
    expect(tue.habits[0]!.done).toBe(false)

    // 2026-10-01 是周四（dow=4）：只有 daily 命中，weekly 不命中
    const thu = await agg.aggregateDayDetail(k('2026-10-01'))
    expect(thu.habits.map((h) => h.name)).toEqual(['喝水'])

    // 2026-09-28 是周一（dow=1）：weekly 命中且已打卡
    const mon = await agg.aggregateDayDetail(k('2026-09-28'))
    expect(mon.habits.map((h) => h.name)).toEqual(['喝水', '周一周三跑'])
    expect(mon.habits.find((h) => h.id === weekly.id)?.done).toBe(true)
  })

  it('v8.57 习惯只从「设定那天」起出现：创建日之前的日期不再显示（日详情与今日习惯区块口径一致）', async () => {
    const h = await repos.habits.create({ name: '喝水', freq: { kind: 'daily' } })
    const created = keyOf(h.createdAt) // 习惯设定日（假时钟 2023-11-15 附近，测试不硬编码）
    const before = addDays(created, -1)

    // 设定前一天的日详情 → 习惯不出现（bug：此前会全量显示到史前日子）
    expect((await agg.aggregateDayDetail(before)).habits).toEqual([])
    // 设定当天 → 出现且未打卡
    const same = await agg.aggregateDayDetail(created)
    expect(same.habits.map((x) => x.name)).toEqual(['喝水'])
    expect(same.habits[0]!.done).toBe(false)
    // 设定后 → 仍出现
    expect((await agg.aggregateDayDetail(addDays(created, 1))).habits.map((x) => x.name)).toEqual(['喝水'])
    // habitDay（今日习惯区块）口径一致
    expect((await agg.habitDay(before)).items).toEqual([])
    expect((await agg.habitDay(created)).items.map((x) => x.name)).toEqual(['喝水'])
  })

  it('v8.57 每周习惯同样只从设定周起出现：设定前命中星期的那天不显示、设定后命中日正常显示', async () => {
    const w = await repos.habits.create({ name: '周一周三跑', freq: { kind: 'weekly', weekdays: [1, 3] } })
    const created = keyOf(w.createdAt)
    // 从设定日往回找第一个命中周一/周三的日子（必然早于设定日）
    let d = created
    do { d = addDays(d, -1) } while (![1, 3].includes(dowOf(d)))
    expect((await agg.aggregateDayDetail(d)).habits.map((x) => x.name)).toEqual([])
    // 设定日之后下一个命中日 → 正常出现
    let n = created
    do { n = addDays(n, 1) } while (![1, 3].includes(dowOf(n)))
    expect((await agg.aggregateDayDetail(n)).habits.map((x) => x.name)).toEqual(['周一周三跑'])
  })

  it('翻日时不重查分类表（缓存生效，CORE-API §6）', async () => {
    const spy = vi.spyOn(repos.categories, 'nameMap')
    await agg.aggregateDayDetail(k('2026-09-29'))
    await agg.aggregateDayDetail(k('2026-09-30'))
    await agg.aggregateDayDetail(k('2026-10-01'))
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('lunar 字段：有农历时给对象，库不可用时给 null（PRD E4）', async () => {
    expect((await agg.aggregateDayDetail(k('2026-09-29'))).lunar).toEqual(LUNAR['2026-09-29'])
    expect((await agg.aggregateDayDetail(k('2026-09-20'))).lunar).toBeNull() // 假农历表里没有

    const noLunar = createAggregates({ store, repos, lunar: null })
    expect((await noLunar.aggregateDayDetail(k('2026-09-29'))).lunar).toBeNull()
  })

  it('anniversaries 返回**完整记录**（日视图要显示"第几个周年"，不只是标题）', async () => {
    await repos.anniversaries.create({ title: '结婚纪念', date: '2020-09-29', isLunar: false, repeat: 'yearly' })
    const d = await agg.aggregateDayDetail(k('2026-09-29'))
    expect(d.anniversaries).toHaveLength(1)
    expect(d.anniversaries[0]).toMatchObject({ title: '结婚纪念', isLunar: false, repeat: 'yearly' })
    expect(d.summary.anniversaries).toEqual(['结婚纪念'])
  })

  it('空白日：三类皆空 → isEmpty 为 true，供 v6.1 的自动展开表单判定', async () => {
    await repos.anniversaries.create({ title: '搬家', date: '2026-09-20', isLunar: false, repeat: 'none' })
    const d = await agg.aggregateDayDetail(k('2026-09-20'))
    // 有纪念日，但用户什么也没写 → 仍然算空白
    expect(d.summary.anniversaries).toEqual(['搬家'])
    expect(d.summary.isEmpty).toBe(true)
    expect(d.todos).toEqual([])
  })

  it('1 月 1 日：prevDay 跨年不炸', async () => {
    await seedDay('2025-12-31', { todos: 2 })
    const d = await agg.aggregateDayDetail(k('2026-01-01'))
    expect(d.prevDayRollable).toBe(2)
  })
})

describe('v8.53 活跃 DDL 待办注入（每天出现）', () => {
  it('未完成的 DDL 待办出现在任意一天，且置顶按截止日升序', async () => {
    // 两条 DDL（挂在自己的截止日上）+ 当天本地普通待办
    await repos.todos.create(k('2026-10-25'), '交作业', '2026-10-25')
    clock.advance(1000)
    await repos.todos.create(k('2026-10-23'), '还书', '2026-10-23')
    clock.advance(1000)
    await seedDay('2026-10-21', { todos: 1 }) // 本地普通待办

    const d = await agg.aggregateDayDetail(k('2026-10-21'))
    // DDL 置顶（截止日升序：10-23 还书 → 10-25 交作业），普通待办殿后
    expect(d.todos.map((t) => t.deadline ?? '')).toEqual(['2026-10-23', '2026-10-25', ''])
    expect(d.todos[0]!.text).toBe('还书')
    expect(d.todos[2]!.text).toBe('2026-10-21 待办1')
    // 进度不含注入的 DDL：当天只有 1 条本地待办
    expect(d.summary.todoTotal).toBe(1)
    expect(d.todos).toHaveLength(3)
  })

  it('截止日当天去重：不出现两条同一条 DDL', async () => {
    await repos.todos.create(k('2026-10-25'), '交作业', '2026-10-25')
    const d = await agg.aggregateDayDetail(k('2026-10-25'))
    expect(d.todos.filter((t) => t.text === '交作业')).toHaveLength(1)
  })

  it('v8.60 完成当天保留显示（勾选态），次日起消失；删除后消失；取消完成恢复', async () => {
    // DDL 挂载在 10-20，10-21 之前每天注入
    clock.set(new Date(2026, 9, 20).getTime())
    const t = await repos.todos.create(k('2026-10-20'), '交作业', '2026-10-25')
    expect((await agg.aggregateDayDetail(k('2026-10-21'))).todos).toHaveLength(1)

    // 10-23 完成：当天仍显示（已完成勾选态），不"突然消失"
    clock.set(new Date(2026, 9, 23).getTime())
    await repos.todos.toggle(t.id)
    const onDoneDay = await agg.aggregateDayDetail(k('2026-10-23'))
    expect(onDoneDay.todos).toHaveLength(1)
    expect(onDoneDay.todos[0]!.done).toBe(true)

    // 完成次日 10-24：不再注入（从今天视图自然消失）
    expect((await agg.aggregateDayDetail(k('2026-10-24'))).todos).toHaveLength(0)

    // 取消完成 → 重新每天出现
    await repos.todos.toggle(t.id)
    expect((await agg.aggregateDayDetail(k('2026-10-24'))).todos).toHaveLength(1)
    expect((await agg.aggregateDayDetail(k('2026-10-24'))).todos[0]!.done).toBe(false)

    // 再次完成并删除 → 消失
    clock.set(new Date(2026, 9, 24).getTime())
    await repos.todos.toggle(t.id)
    await repos.todos.softDelete(t.id)
    expect((await agg.aggregateDayDetail(k('2026-10-24'))).todos).toHaveLength(0)
  })

  it('v8.95 截止型逾期未完成：今天仍可见；今天勾完成只算今天', async () => {
    clock.set(new Date(2026, 10, 9).getTime())
    const t = await repos.todos.create(k('2026-11-05'), '还书', '2026-11-05')
    // 11-09 今天：未完成，按 DDL 每日注入
    const todayBefore = await agg.aggregateDayDetail(k('2026-11-09'))
    expect(todayBefore.todos.map((x) => x.text)).toContain('还书')
    expect(todayBefore.todos.find((x) => x.id === t.id)!.done).toBe(false)

    // 今天勾完成：完成归属今天
    await repos.todos.toggle(t.id, k('2026-11-09'))
    const todayAfter = await agg.aggregateDayDetail(k('2026-11-09'))
    expect(todayAfter.todos.find((x) => x.id === t.id)!.done).toBe(true)
    // 原截止日不再显示（已完成只归完成日）
    expect((await agg.aggregateDayDetail(k('2026-11-05'))).todos.map((x) => x.text)).not.toContain('还书')
  })

  it('v8.95 翻回过去某天勾完成：只留在那一天，今天不再因 doneAt 出现', async () => {
    // 今天 = 11-09，待办归属 11-05（带截止日 → 每天注入）
    clock.set(new Date(2026, 10, 9).getTime())
    const t = await repos.todos.create(k('2026-11-05'), '补交周报', '2026-11-05')
    expect((await agg.aggregateDayDetail(k('2026-11-09'))).todos).toHaveLength(1)

    // 翻回 11-05，在那天勾完成（viewDate = 11-05）
    await repos.todos.toggle(t.id, k('2026-11-05'))
    expect((await repos.todos.byId(t.id)).doneOn).toBe(k('2026-11-05'))

    // 11-05 当天：保留显示、已完成（完成归属日命中）
    const past = await agg.aggregateDayDetail(k('2026-11-05'))
    expect(past.todos).toHaveLength(1)
    expect(past.todos[0]!.done).toBe(true)

    // 今天 11-09（doneAt 真实点击日）：完成归属是 11-05，今天不得出现，也不得计入今天
    const today = await agg.aggregateDayDetail(k('2026-11-09'))
    expect(today.todos).toHaveLength(0)
    // 其他日子（11-06）同样不注入
    expect((await agg.aggregateDayDetail(k('2026-11-06'))).todos).toHaveLength(0)

    // 回到 11-05 取消完成 → 重新每天出现
    await repos.todos.toggle(t.id, k('2026-11-05'))
    expect((await agg.aggregateDayDetail(k('2026-11-09'))).todos).toHaveLength(1)
  })

  it('v8.79 逾期完成后：截止日（date=deadline 的本地桶）不再显示，只在完成当天保留', async () => {
    clock.set(new Date(2026, 9, 25).getTime())
    const t = await repos.todos.create(k('2026-10-25'), '还书', '2026-10-25')

    // 未完成时截止日当然显示
    expect((await agg.aggregateDayDetail(k('2026-10-25'))).todos).toHaveLength(1)

    // 10-28 才完成（逾期）
    clock.set(new Date(2026, 9, 28).getTime())
    await repos.todos.toggle(t.id)

    // 完成当天保留（带「逾期完成」标注）
    const onDone = await agg.aggregateDayDetail(k('2026-10-28'))
    expect(onDone.todos).toHaveLength(1)
    expect(onDone.todos[0]!.done).toBe(true)

    // 截止日 10-25 历史格不再挂着这条已完成的待办，但 v8.98 起会留一条截止日痕迹
    expect((await agg.aggregateDayDetail(k('2026-10-25'))).todos).toHaveLength(0)
    const mon = await agg.aggregateDayDetail(k('2026-10-25'))
    expect(mon.overdueTrace).toEqual([{ id: t.id, text: '还书', doneOn: '2026-10-28' }])
    expect(mon.summary.isEmpty).toBe(false)

    // 中间日 10-26 / 10-27 也不显示
    expect((await agg.aggregateDayDetail(k('2026-10-26'))).todos).toHaveLength(0)
    expect((await agg.aggregateDayDetail(k('2026-10-27'))).todos).toHaveLength(0)

    // 周视图行预览同一口径（否则周行还挂着那条已完成的）
    const week = await agg.aggregateWeek(k('2026-10-25'))
    const sun = week.days.find((d) => d.date === '2026-10-25')!
    expect(sun.todoPreview.map((t) => t.text)).not.toContain('还书')
  })

  it('DDL 待办不参与顺延（isRollable 排除）', async () => {
    await repos.todos.create(k('2026-10-20'), 'DDL任务', '2026-10-25')
    await seedDay('2026-10-20', { todos: 1 }) // 普通待办
    const r = await repos.todos.rollOver(k('2026-10-20'), k('2026-10-21'))
    // 只顺延了普通待办；DDL 任务留在原地且无 rolledTo 标记
    expect(r.moved).toHaveLength(1)
    expect(r.moved[0]!.text).toBe('2026-10-20 待办1')
    const left = await repos.todos.byDate(k('2026-10-20'))
    expect(left.some((t) => t.text === 'DDL任务' && !t.rolledTo)).toBe(true)
  })

  it('v9.2.3 提醒型（timeType=at）不逐日注入：只在提醒日期当天显示', async () => {
    // 提醒型待办挂在提醒日（date=deadline=10-25），创建于 10-20
    await repos.todos.create(k('2026-10-25'), '健身提醒', '2026-10-25', '18:00', undefined, undefined, 'at')
    // 提醒日前一天：不出现（不同于截止型逐日注入）
    expect((await agg.aggregateDayDetail(k('2026-10-24'))).todos).toHaveLength(0)
    // 提醒日当天：本地格子可见
    expect((await agg.aggregateDayDetail(k('2026-10-25'))).todos.map((t) => t.text)).toContain('健身提醒')
    // 对比：同日创建的截止型在提醒日前一天仍注入
    await repos.todos.create(k('2026-10-25'), '交作业', '2026-10-25', '18:00', undefined, undefined, 'due')
    expect((await agg.aggregateDayDetail(k('2026-10-24'))).todos.map((t) => t.text)).toContain('交作业')
  })

  it('v8.95 提醒型只属于提醒日：过去补勾也不进今天', async () => {
    clock.set(new Date(2026, 10, 9).getTime())
    const t = await repos.todos.create(k('2026-11-05'), '吃药提醒', '2026-11-05', '18:00', undefined, undefined, 'at')
    // 提醒日之后（今天 11-09）：不注入
    expect((await agg.aggregateDayDetail(k('2026-11-09'))).todos.map((x) => x.text)).not.toContain('吃药提醒')
    // 翻回 11-05 补勾：只留在提醒日
    await repos.todos.toggle(t.id, k('2026-11-05'))
    const past = await agg.aggregateDayDetail(k('2026-11-05'))
    expect(past.todos.find((x) => x.id === t.id)!.done).toBe(true)
    expect((await agg.aggregateDayDetail(k('2026-11-09'))).todos).toHaveLength(0)
  })

  it('v8.75 提醒型只选类型不填时刻：timeType 也落库，未来日提醒不会提前出现', async () => {
    // 未来日建「提醒型」但没填具体时刻——旧实现 timeType 只在有 time 时才写，
    // 丢失后被按 due 推导 → 逐日注入（未来日提醒今天也能看到）。v8.75 起独立落库。
    await repos.todos.create(k('2026-10-25'), '取快递提醒', '2026-10-25', undefined, undefined, undefined, 'at')
    const saved = await repos.todos.byDate(k('2026-10-25'))
    expect(saved[0]?.timeType).toBe('at')
    // 提醒日之前：不注入；当天：可见
    expect((await agg.aggregateDayDetail(k('2026-10-24'))).todos.map((t) => t.text)).not.toContain('取快递提醒')
    expect((await agg.aggregateDayDetail(k('2026-10-25'))).todos.map((t) => t.text)).toContain('取快递提醒')
  })

  it('v8.97 提醒型编辑改日期后只属于新提醒日：旧日消失、新日出现', async () => {
    // 模拟：10-25 创建的截止型待办，编辑切成提醒型并把提醒日期改到 10-28
    const t = await repos.todos.create(k('2026-10-25'), '改期提醒', '2026-10-25', '18:00', undefined, undefined, 'due')
    await repos.todos.setDeadline(t.id, '2026-10-28')
    await repos.todos.setTime(t.id, '18:00', 'at')
    // 中间两天（10-26/10-27）：提醒型不逐日注入，不出现
    expect((await agg.aggregateDayDetail(k('2026-10-26'))).todos.map((x) => x.text)).not.toContain('改期提醒')
    expect((await agg.aggregateDayDetail(k('2026-10-27'))).todos.map((x) => x.text)).not.toContain('改期提醒')
    // 旧创建日：改期即移动，旧日不再保留，也不计入当天进度
    const old = await agg.aggregateDayDetail(k('2026-10-25'))
    expect(old.todos.map((x) => x.text)).not.toContain('改期提醒')
    expect(old.summary.todoTotal).toBe(0)
    // 新提醒日期 10-28：只在当天出现
    expect((await agg.aggregateDayDetail(k('2026-10-28'))).todos.map((x) => x.text)).toContain('改期提醒')
    expect((await repos.todos.byId(t.id)).date).toBe(k('2026-10-28'))
  })

  it('v8.97 历史错位提醒记录读取时只在 deadline 显示，并可归位', async () => {
    // 直接造一条旧数据：date=10-25，deadline=10-28，timeType='at'
    const t = await repos.todos.create(k('2026-10-25'), '旧错位提醒', '2026-10-28', '18:00', undefined, undefined, 'at')
    await store.put('todos', { ...t, date: k('2026-10-25') })
    // 旧日期不显示、不计数；新日期显示
    const old = await agg.aggregateDayDetail(k('2026-10-25'))
    expect(old.todos.map((x) => x.text)).not.toContain('旧错位提醒')
    expect(old.summary.todoTotal).toBe(0)
    expect((await agg.aggregateDayDetail(k('2026-10-28'))).todos.map((x) => x.text)).toContain('旧错位提醒')
    // 归一化后 date 跟随 deadline
    expect(await repos.todos.normalizeReminderDates()).toBe(1)
    expect((await repos.todos.byId(t.id)).date).toBe(k('2026-10-28'))
  })

  it('v8.63 子任务「加入今日待办」的待办不参与顺延（当天有效）', async () => {
    // 建子任务待办（v9.2.2 起 create 第 5 参 subtaskId，第 4 参为 time）
    const st = await repos.todos.create(k('2026-10-20'), '背单词', undefined, undefined, 'st-1')
    await seedDay('2026-10-20', { todos: 1 }) // 普通待办
    const r = await repos.todos.rollOver(k('2026-10-20'), k('2026-10-21'))
    // 只顺延普通待办；子任务待办留在原地、无 rolledTo
    expect(r.moved).toHaveLength(1)
    expect(r.moved[0]!.text).toBe('2026-10-20 待办1')
    const left = await repos.todos.byDate(k('2026-10-20'))
    expect(left.some((t) => t.id === st.id && !t.rolledTo)).toBe(true)
  })

  it('v8.54 只从创建当天起注入：创建日之前的史前日子不再出现', async () => {
    // 创建于 2026-10-22（本地时区），截止 10-25
    clock.set(new Date(2026, 9, 22).getTime())
    await repos.todos.create(k('2026-10-25'), '交作业', '2026-10-25')
    // 10-21（创建前一天）：不注入
    expect((await agg.aggregateDayDetail(k('2026-10-21'))).todos).toHaveLength(0)
    // 10-22（创建当天）：注入
    const onDay = await agg.aggregateDayDetail(k('2026-10-22'))
    expect(onDay.todos.map((t) => t.text)).toContain('交作业')
    // 截止日 10-25：注入且本地副本去重（只 1 条）
    const onDue = await agg.aggregateDayDetail(k('2026-10-25'))
    expect(onDue.todos.filter((t) => t.text === '交作业')).toHaveLength(1)
  })
})

describe('纪念日解析（公历 / 农历 / 一次性 / 脏数据）', () => {
  it('一次性农历纪念日只在自己那一年出现（repeat=none + isLunar）', async () => {
    await repos.anniversaries.create({ title: '那天的事', date: '2026-10-02', isLunar: true, repeat: 'none' })

    // 2026 命中：假农历表里 '2026|10-02' → 2026-10-02
    const this_year = await agg.aggregateMonth(k('2026-09-15'))
    expect(this_year.find((d) => d.date === '2026-10-02')?.anniversaries).toEqual(['那天的事'])

    // 2027 不命中：repeat=none 不做年份替换，落点仍是 2026-10-02，被区间过滤掉
    const next_year = await agg.aggregateMonth(k('2027-09-15'))
    expect(next_year.some((d) => d.anniversaries.includes('那天的事'))).toBe(false)
  })

  it('农历纪念日在 dayDetail.anniversaries 里返回完整记录（日视图要显示 isLunar / 闰月）', async () => {
    await repos.anniversaries.create({
      title: '妈妈生日', date: '2000-10-02', isLunar: true, repeat: 'yearly', isLeapMonth: false,
    })
    const d = await agg.aggregateDayDetail(k('2026-10-02'))
    expect(d.anniversaries).toHaveLength(1)
    expect(d.anniversaries[0]).toMatchObject({ title: '妈妈生日', isLunar: true, repeat: 'yearly' })
    expect(d.summary.anniversaries).toEqual(['妈妈生日'])
  })

  it('一次性农历纪念日在 dayDetail 里也取得到', async () => {
    await repos.anniversaries.create({ title: '一次性', date: '2026-10-02', isLunar: true, repeat: 'none' })
    const d = await agg.aggregateDayDetail(k('2026-10-02'))
    expect(d.anniversaries.map((a) => a.title)).toEqual(['一次性'])
  })

  it('同一天多个纪念日：label 只放第一个，extra 记剩下的数量', async () => {
    await repos.anniversaries.create({ title: '甲', date: '2020-09-29', isLunar: false, repeat: 'yearly' })
    await repos.anniversaries.create({ title: '乙', date: '2021-09-29', isLunar: false, repeat: 'yearly' })
    const d = await agg.aggregateDay(k('2026-09-29'))
    expect(d.anniversaries).toHaveLength(2)
    expect(d.label.text).toBe('甲')
    expect(d.label.extra).toBe(1)
  })

  it('★ date 字段损坏的纪念日不会让月视图崩掉（防御分支）', async () => {
    // 绕过 repo 的校验直接写脏数据：模拟导入了一份被手工改坏的备份
    await store.put('anniversaries', {
      id: 'bad-1', type: 'anniversary', title: '脏数据', date: '不是日期',
      isLunar: true, repeat: 'yearly', createdAt: 1, updatedAt: 1, deleted: false,
    })
    await store.put('anniversaries', {
      id: 'bad-2', type: 'anniversary', title: '脏数据2', date: '2026-13-45',
      isLunar: false, repeat: 'none', createdAt: 1, updatedAt: 1, deleted: false,
    })

    const days = await agg.aggregateMonth(k('2026-09-15'))
    expect(days).toHaveLength(42)
    expect(days.some((d) => d.anniversaries.some((t) => t.startsWith('脏数据')))).toBe(false)

    // dayDetail 同样不能炸
    const d = await agg.aggregateDayDetail(k('2026-09-29'))
    expect(d.anniversaries).toEqual([])
  })

  it('已软删除的纪念日不出现', async () => {
    const a = await repos.anniversaries.create({ title: '不再纪念', date: '2020-09-29', isLunar: false, repeat: 'yearly' })
    await repos.anniversaries.softDelete(a.id)
    expect((await agg.aggregateDay(k('2026-09-29'))).anniversaries).toEqual([])
    expect((await agg.aggregateDayDetail(k('2026-09-29'))).anniversaries).toEqual([])
  })

  it('weekly：每周同星期几命中（date 只取星期）', async () => {
    // 2026-10-07 是周三；date 只是参考日期
    await repos.anniversaries.create({ title: '每周例会', date: '2026-10-07', isLunar: false, repeat: 'weekly' })

    // 9 月视图 42 格覆盖 8/31~10/11：其中的周三都命中
    const days = await agg.aggregateMonth(k('2026-09-15'))
    for (const d of ['2026-09-02', '2026-09-09', '2026-09-16', '2026-09-23', '2026-09-30', '2026-10-07']) {
      expect(days.find((x) => x.date === d)?.anniversaries).toEqual(['每周例会'])
    }
    expect(days.find((x) => x.date === '2026-09-08')?.anniversaries ?? []).toEqual([]) // 周二不命中

    // 日视图是任意日查询，不限于网格：10/21（周三）也能取到
    const detail = await agg.aggregateDayDetail(k('2026-10-21'))
    expect(detail.anniversaries.map((a) => a.title)).toEqual(['每周例会'])
    expect(detail.anniversaries[0]).toMatchObject({ repeat: 'weekly', isLunar: false })
  })

  it('monthly：每月同日号命中，不存在的日期不命中', async () => {
    await repos.anniversaries.create({ title: '还信用卡', date: '2026-01-15', isLunar: false, repeat: 'monthly' })
    // 9 月视图 42 格覆盖 8/31~10/11：其中的 15 号命中
    const days = await agg.aggregateMonth(k('2026-09-15'))
    expect(days.find((x) => x.date === '2026-09-15')?.anniversaries).toEqual(['还信用卡'])
    expect(days.find((x) => x.date === '2026-08-31')?.anniversaries ?? []).toEqual([]) // 31 号不命中
    expect(days.find((x) => x.date === '2026-09-14')?.anniversaries ?? []).toEqual([])
  })

  it('monthly 31 号：没有 31 号的月份不命中', async () => {
    await repos.anniversaries.create({ title: '月底', date: '2026-01-31', isLunar: false, repeat: 'monthly' })
    // 2 月视图（1/26~3/8）：1/31 命中（1 月有 31 号），2/28 不命中（2 月无 31 号）
    const feb = await agg.aggregateMonth(k('2026-02-15'))
    expect(feb.find((x) => x.date === '2026-01-31')?.anniversaries).toEqual(['月底'])
    expect(feb.find((x) => x.date === '2026-02-28')?.anniversaries ?? []).toEqual([])
    // 3 月视图：3/31 命中、3/30 不命中
    const mar = await agg.aggregateMonth(k('2026-03-15'))
    expect(mar.find((x) => x.date === '2026-03-31')?.anniversaries).toEqual(['月底'])
    expect(mar.find((x) => x.date === '2026-03-30')?.anniversaries ?? []).toEqual([])
  })
})

describe('默认分类完整性', () => {
  it('seedDefaults 的 8 个分类都能被 byCat 正确命名', async () => {
    for (const name of DEFAULT_CATEGORIES) {
      await repos.expenses.create(k('2026-09-29'), { amountCents: 100, catId: catId[name]!, note: '' })
    }
    const d = await agg.aggregateDay(k('2026-09-29'))
    expect(d.byCat.map((c) => c.name).sort()).toEqual([...DEFAULT_CATEGORIES].sort())
    expect(d.costCents).toBe(800)
  })
})

describe('notesAll — v8.13 想法列表数据源', () => {
  it('全量活想法：date 降序、同日 createdAt 降序（最新在最上）；墓碑排除；返回拷贝', async () => {
    await repos.notes.create(k('2026-09-28'), '昨天第一条')
    clock.advance(5000)
    await repos.notes.create(k('2026-09-28'), '昨天第二条（更新）')
    clock.advance(5000)
    await repos.notes.create(k('2026-09-29'), '今天第一条')
    clock.advance(5000)
    const del = await repos.notes.create(k('2026-09-25'), '已删除')
    clock.advance(5000)
    await repos.notes.softDelete(del.id)

    const all = await agg.notesAll()
    expect(all.map((n) => n.text)).toEqual(['今天第一条', '昨天第二条（更新）', '昨天第一条'])
    expect(all.map((n) => n.date)).toEqual(['2026-09-29', '2026-09-28', '2026-09-28'])

    // 返回拷贝：改动不污染 store 内引用
    all[0]!.text = 'x'
    const again = await agg.notesAll()
    expect(again[0]!.text).toBe('今天第一条')
  })

  it('没有想法时返回空数组', async () => {
    expect(await agg.notesAll()).toEqual([])
  })

  it('v8.24 收藏置顶：pinned 的排最前（跨日期），同收藏态再按时间倒序', async () => {
    await repos.notes.create(k('2026-09-26'), '旧想法-准备收藏')
    clock.advance(5000)
    const mid = await repos.notes.create(k('2026-09-28'), '中间想法-收藏')
    clock.advance(5000)
    await repos.notes.create(k('2026-09-29'), '最新想法')

    // 收藏中间那条（日期不是最新的）→ 应置顶
    await repos.notes.setPinned(mid.id, true)
    const all = await agg.notesAll()
    expect(all.map((n) => n.text)).toEqual(['中间想法-收藏', '最新想法', '旧想法-准备收藏'])

    // 取消收藏 → 恢复时间倒序
    await repos.notes.setPinned(mid.id, false)
    const again = await agg.notesAll()
    expect(again.map((n) => n.text)).toEqual(['最新想法', '中间想法-收藏', '旧想法-准备收藏'])
    expect(again.every((n) => !n.pinned)).toBe(true)
  })
})

describe('reviewsAll + hasReview — v8.42 复盘', () => {
  it('全量活复盘：日期倒序；墓碑排除；返回拷贝', async () => {
    await repos.reviews.upsert(k('2026-09-27'), '周一复盘')
    clock.advance(5000)
    await repos.reviews.upsert(k('2026-09-29'), '周三复盘')
    clock.advance(5000)
    await repos.reviews.upsert(k('2026-09-28'), '周二复盘')
    clock.advance(5000)
    await repos.reviews.softDeleteByDate(k('2026-09-27'))

    const all = await agg.reviewsAll()
    expect(all.map((r) => r.date)).toEqual(['2026-09-29', '2026-09-28'])

    // 返回拷贝
    all[0]!.text = 'x'
    expect((await agg.reviewsAll())[0]!.text).toBe('周三复盘')
  })

  it('aggregateDay：hasReview 随复盘有无翻转', async () => {
    expect((await agg.aggregateDay(k('2026-09-29'))).hasReview).toBe(false)
    await repos.reviews.upsert(k('2026-09-29'), '写了')
    expect((await agg.aggregateDay(k('2026-09-29'))).hasReview).toBe(true)
    await repos.reviews.softDeleteByDate(k('2026-09-29'))
    expect((await agg.aggregateDay(k('2026-09-29'))).hasReview).toBe(false)
  })

  it('aggregateDayDetail：review 返回 {id,text}，无复盘为 null', async () => {
    await repos.reviews.upsert(k('2026-09-29'), '多行\n复盘内容')
    const d = await agg.aggregateDayDetail(k('2026-09-29'))
    expect(d.review?.text).toBe('多行\n复盘内容')
    expect(typeof d.review?.id).toBe('string')
    expect((await agg.aggregateDayDetail(k('2026-09-28'))).review).toBeNull()
  })

  it('aggregateWeek：reviewPreview 携带当日复盘正文，无复盘为 null（v8.52）', async () => {
    // 2026-09-29 是周二（该周 28 周一 ~ 10-04 周日）
    await repos.reviews.upsert(k('2026-09-29'), '今天收尾：跑完 5 公里，读完一章书')
    const { days } = await agg.aggregateWeek(k('2026-09-29'))
    const tue = days.find((d) => d.date === '2026-09-29')!
    expect(tue.hasReview).toBe(true)
    expect(tue.reviewPreview?.text).toBe('今天收尾：跑完 5 公里，读完一章书')
    expect(typeof tue.reviewPreview?.id).toBe('string')
    const mon = days.find((d) => d.date === '2026-09-28')!
    expect(mon.hasReview).toBe(false)
    expect(mon.reviewPreview).toBeNull()
  })

  it('aggregateWeek：habitPreview 每日列出应打卡习惯 + 打卡态；设定之前的日子不出现（v8.62）', async () => {
    // daily 习惯 + 只在周四出现的 weekly 习惯（dowOf：0=周日）
    const run = await repos.habits.create({ name: '跑步', freq: { kind: 'daily' } })
    await repos.habits.create({ name: '读书', freq: { kind: 'weekly', weekdays: [4] } })
    const created = keyOf(run.createdAt)

    // 设定日前一天 → 两条都还没设定 → 空
    const before = addDays(created, -1)
    let week = await agg.aggregateWeek(before)
    expect(week.days.find((d) => d.date === before)!.habitPreview).toHaveLength(0)

    // 设定日 → 跑步出现（daily 当天必出现）；未打卡
    week = await agg.aggregateWeek(created)
    const createdDay = week.days.find((d) => d.date === created)!
    expect(createdDay.habitPreview.some((h) => h.name === '跑步')).toBe(true)
    expect(createdDay.habitPreview.find((h) => h.name === '跑步')!.done).toBe(false)

    // 打卡后：done = true
    await repos.checkins.toggle(created, run.id)
    week = await agg.aggregateWeek(created)
    expect(week.days.find((d) => d.date === created)!.habitPreview.find((h) => h.name === '跑步')!.done).toBe(true)

    // 设定日之后的第一个周四：跑步（daily）+ 读书（weekly 命中周四）都出现
    let thu = created
    do { thu = addDays(thu, 1) } while (dowOf(thu) !== 4)
    week = await agg.aggregateWeek(thu)
    const thuDay = week.days.find((d) => d.date === thu)!
    expect(thuDay.habitPreview.map((h) => h.name).sort()).toEqual(['跑步', '读书'].sort())
  })

  it('没有复盘时返回空数组', async () => {
    expect(await agg.reviewsAll()).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// v8.107 今日「目标推进」
// ---------------------------------------------------------------------------

describe('v8.107 目标推进（DayDetail.progress）', () => {
  const D = k('2026-09-29')

  /** 建一个目标 + 阶段 + 子任务，并把子任务「挑进今天」 */
  async function seedProgress(title = '背单词', stageTitle = '第二阶段') {
    const g = await repos.goals.create({ title: '考研', note: '' })
    const s = await repos.stages.create({ goalId: g.id, title: stageTitle })
    const st = await repos.subtasks.create({ goalId: g.id, title, stageId: s.id })
    const todo = await repos.todos.create(D, title, undefined, undefined, st.id, g.title)
    return { g, s, st, todo }
  }

  it('按目标分组；待办列表与计数不再含它；最近 6 天（含今天）只认 workDates', async () => {
    const { st } = await seedProgress()
    await repos.todos.create(D, '买牛奶')
    await repos.subtasks.setWork(st.id, k('2026-09-28'), true)
    await repos.subtasks.setWork(st.id, k('2026-09-25'), true)

    const d = await agg.aggregateDayDetail(D)
    // 不双显：待办里只剩普通待办，0/1 计数也不再含推进项
    expect(d.todos.map((t) => t.text)).toEqual(['买牛奶'])
    expect(d.summary.todoTotal).toBe(1)
    expect(d.summary.todoDone).toBe(0)

    expect(d.progress).toHaveLength(1)
    const grp = d.progress[0]!
    expect(grp.goalTitle).toBe('考研')
    // v8.108 组头按位置补序号：这条阶段是老数据里存死「第二阶段」但实际是唯一阶段，
    // 序号以位置为准（与详情页 stageDisplayTitle(title, index) 同规则）
    expect(grp.stageTitle).toBe('第一阶段')
    expect(grp.items).toHaveLength(1)
    const item = grp.items[0]!
    expect(item.text).toBe('背单词')
    expect(item.days).toBe(2)
    expect(item.done).toBe(false)
    // 最近 6 天 = 9/24 9/25 9/26 9/27 9/28 + 今天 9/29，最右一格是今天
    expect(item.recent).toEqual([false, true, false, false, true, false])
  })

  it('v9.69 同日同子任务两条未删除待办只显示一条，且优先已打卡那条的 todoId', async () => {
    const { st, todo } = await seedProgress()
    // 模拟竞态/跨设备同步留下的第二条同 subtaskId 待办
    const dup = await repos.todos.create(D, '背单词', undefined, undefined, st.id, '考研')
    expect((await agg.aggregateDayDetail(D)).progress[0]!.items).toHaveLength(1)

    // 后一条已打卡：聚合仍只有一条，打卡态与可操作 todoId 都指向后一条
    await repos.todos.toggle(dup.id, D)
    await repos.subtasks.setWork(st.id, D, true)
    const d = await agg.aggregateDayDetail(D)
    expect(d.progress[0]!.items).toHaveLength(1)
    expect(d.progress[0]!.items[0]!.done).toBe(true)
    expect(d.progress[0]!.items[0]!.todoId).toBe(dup.id)
    expect(d.progress[0]!.items[0]!.todoId).not.toBe(todo.id)
    // 不双显：待办计数与普通待办列表仍排除全部推进行
    expect(d.summary.todoTotal).toBe(0)
    expect(d.todos).toEqual([])
  })

  it('只有推进项时不算空日；打卡 done=true 但子任务本身仍未完成', async () => {
    const { st, todo } = await seedProgress()

    const before = await agg.aggregateDayDetail(D)
    expect(before.summary.isEmpty).toBe(false)
    expect(before.summary.todoTotal).toBe(0)

    // 与 store.toggleTodo 同序：勾待办 + setWork 写当天打卡
    await repos.subtasks.setWork(st.id, D, true)
    await repos.todos.toggle(todo.id, D)
    const after = await agg.aggregateDayDetail(D)
    expect(after.progress[0]!.items[0]!.done).toBe(true)
    expect(after.progress[0]!.items[0]!.days).toBe(1)
    // 今天的打卡落在最右一格（v8.109：点阵窗口含今天）
    expect(after.progress[0]!.items[0]!.recent).toEqual([false, false, false, false, false, true])
    // 打卡 ≠ 完成：子任务自身仍是未完成
    const sub = (await repos.subtasks.byGoal(st.goalId)).find((x) => x.id === st.id)!
    expect(sub.done).toBe(false)
  })

  it('v9.66 未来日期：pinned 子任务以只读虚拟行投影；今天与过去不投影、不写库', async () => {
    const g = await repos.goals.create({ title: '考研', note: '' })
    const s = await repos.stages.create({ goalId: g.id, title: '基础' })
    const st = await repos.subtasks.create({ goalId: g.id, title: '背单词', stageId: s.id })
    await repos.subtasks.setPinned(st.id, true)

    const tomorrow = k('2026-09-30')
    // today 显式传 D，否则会按真实系统日期判断「未来」
    const d = await agg.aggregateDayDetail(tomorrow, { today: D })
    expect(d.progress).toHaveLength(1)
    const item = d.progress[0]!.items[0]!
    expect(item.virtual).toBe(true)
    expect(item.todoId).toBe('')
    expect(item.done).toBe(false)
    expect(item.recent).toEqual([false, false, false, false, false, false])
    // 投影不落库：目标日仍然没有实体待办
    expect(await repos.todos.byDate(tomorrow)).toHaveLength(0)

    // 今天不掺虚拟行（今天应由 materializePinned 生成实体行）
    expect((await agg.aggregateDayDetail(D, { today: D })).progress).toHaveLength(0)
    // 过去不回溯投影
    expect((await agg.aggregateDayDetail(k('2026-09-28'), { today: D })).progress).toHaveLength(0)

    // 已完成的子任务即使还 pinned 也不再投影
    await repos.subtasks.setDone(st.id, true)
    expect((await agg.aggregateDayDetail(tomorrow, { today: D })).progress).toHaveLength(0)
  })

  it('v9.68 周视图：未来日期不再预览 pinned 子任务，周行预览与合计都不含推进项', async () => {
    const g = await repos.goals.create({ title: '考研', note: '' })
    const s = await repos.stages.create({ goalId: g.id, title: '基础' })
    const st = await repos.subtasks.create({ goalId: g.id, title: '背单词', stageId: s.id })
    await repos.subtasks.setPinned(st.id, true)

    const week = await agg.aggregateWeek(D, { today: D })
    const tomorrow = week.days.find((x) => x.date === k('2026-09-30'))!
    expect(tomorrow.todoPreview.map((t) => t.text)).not.toContain('背单词')
    expect(tomorrow.todoTotal).toBe(0)
    expect(week.total.todoTotal).toBe(0)
  })

  it('v9.68 周视图只保留普通待办：当天已有推进任务时 preview/计数/整周合计都不混入', async () => {
    await seedProgress()
    await repos.todos.create(D, '买牛奶')

    const week = await agg.aggregateWeek(D)
    const today = week.days.find((x) => x.date === D)!
    expect(today.todoPreview.map((t) => t.text)).toEqual(['买牛奶'])
    expect(today.todoTotal).toBe(1)
    expect(week.total.todoTotal).toBe(1)

    // 日视图仍把同一条推进任务放在「目标推进」里，底层数据没有被删
    const detail = await agg.aggregateDayDetail(D)
    expect(detail.todos.map((t) => t.text)).toEqual(['买牛奶'])
    expect(detail.progress[0]!.items.map((x) => x.text)).toEqual(['背单词'])
  })

  it('子任务无阶段归属时退到目标的当前阶段；子任务被删则整条不渲染', async () => {
    const g = await repos.goals.create({ title: '考公', note: '' })
    const s = await repos.stages.create({ goalId: g.id, title: '基础' })
    await repos.stages.setCurrent(s.id)
    const st = await repos.subtasks.create({ goalId: g.id, title: '刷行测' })
    await repos.todos.create(D, '刷行测', undefined, undefined, st.id, g.title)

    const d1 = await agg.aggregateDayDetail(D)
    // v8.108 组头补阶段序号（唯一阶段 → 第一阶段）
    expect(d1.progress[0]!.stageTitle).toBe('第一阶段 · 基础')

    await repos.subtasks.softDelete(st.id)
    const d2 = await agg.aggregateDayDetail(D)
    expect(d2.progress).toHaveLength(0)
  })

  it('v8.108 组头带「第N阶段」：序号按同目标阶段 createdAt 升序，名字前面拼回来', async () => {
    const g = await repos.goals.create({ title: '考研', note: '' })
    const s1 = await repos.stages.create({ goalId: g.id, title: '打基础' })
    const s2 = await repos.stages.create({ goalId: g.id, title: '第二阶段 · 刷真题' })
    const st1 = await repos.subtasks.create({ goalId: g.id, title: '背单词', stageId: s1.id })
    const st2 = await repos.subtasks.create({ goalId: g.id, title: '做套卷', stageId: s2.id })
    await repos.todos.create(D, '背单词', undefined, undefined, st1.id, g.title)
    await repos.todos.create(D, '做套卷', undefined, undefined, st2.id, g.title)

    const d = await agg.aggregateDayDetail(D)
    expect(d.progress).toHaveLength(1)
    const items = d.progress[0]!.items.map((x) => x.text)
    expect(items).toEqual(['背单词', '做套卷'])
    // 老数据里存死的「第二阶段 · 」不重复叠加
    const titles = new Map(d.progress[0]!.items.map((x) => [x.text, x]))
    expect(titles.size).toBe(2)
    expect(d.progress[0]!.stageTitle).toBe('第一阶段 · 打基础')

    const st2Todo = (await repos.todos.byDate(D)).find((t) => t.subtaskId === st2.id)!
    expect(st2Todo).toBeTruthy()
    // 单独把第二条挑进今天（另一目标分组会分开，所以这里直接查另一天）
    const D2 = k('2026-09-30')
    await repos.todos.create(D2, '做套卷', undefined, undefined, st2.id, g.title)
    const d2 = await agg.aggregateDayDetail(D2)
    expect(d2.progress[0]!.stageTitle).toBe('第二阶段 · 刷真题')
  })
})

// ---------------------------------------------------------------------------
// v8.117 目标推进：组可拖（progressOrder）+ 组内按打卡状态自动排
// ---------------------------------------------------------------------------

describe('v8.117 目标推进排序', () => {
  const D = k('2026-09-29')
  /** 测试用可控时钟：只有 advance 才会推进 createdAt，setTimeout 没用 */
  const tick = (): void => {
    clock.advance(1)
  }

  /** 一个目标 + 一个子任务，挑进今天 */
  async function seedGoalWithSub(goalTitle: string, subTitle: string) {
    const g = await repos.goals.create({ title: goalTitle, note: '' })
    const st = await repos.subtasks.create({ goalId: g.id, title: subTitle })
    await repos.todos.create(D, subTitle, undefined, undefined, st.id, g.title)
    return { g, st }
  }

  it('组内：未打卡在上、已打卡沉底；同状态内仍按子任务创建顺序', async () => {
    const g = await repos.goals.create({ title: '考研', note: '' })
    const a = await repos.subtasks.create({ goalId: g.id, title: '背单词' })
    tick()
    const b = await repos.subtasks.create({ goalId: g.id, title: '做套卷' })
    tick()
    const c = await repos.subtasks.create({ goalId: g.id, title: '改错题' })
    const ta = await repos.todos.create(D, '背单词', undefined, undefined, a.id, g.title)
    await repos.todos.create(D, '做套卷', undefined, undefined, b.id, g.title)
    await repos.todos.create(D, '改错题', undefined, undefined, c.id, g.title)

    const before = await agg.aggregateDayDetail(D)
    expect(before.progress[0]!.items.map((x) => x.text)).toEqual(['背单词', '做套卷', '改错题'])

    // 把最早那条打卡 → 它该沉到组尾，其余保持创建顺序
    await repos.todos.toggle(ta.id, D)
    const after = await agg.aggregateDayDetail(D)
    expect(after.progress[0]!.items.map((x) => x.text)).toEqual(['做套卷', '改错题', '背单词'])
    expect(after.progress[0]!.items.map((x) => x.done)).toEqual([false, false, true])
  })

  it('组间：写过的 progressOrder 决定先后，未写的沉底且不打乱已排好的顺序', async () => {
    const g1 = await seedGoalWithSub('目标甲', '甲任务')
    tick()
    const g2 = await seedGoalWithSub('目标乙', '乙任务')

    // 默认按「组内最早子任务 createdAt」→ 甲在前
    expect((await agg.aggregateDayDetail(D)).progress.map((x) => x.goalTitle)).toEqual(['目标甲', '目标乙'])

    // 只给乙写 0：有手工序号的排在前
    await repos.goals.setProgressOrder(g2.g.id, 0)
    expect((await agg.aggregateDayDetail(D)).progress.map((x) => x.goalTitle)).toEqual(['目标乙', '目标甲'])

    // 两个都写：按序号升序
    await repos.goals.setProgressOrder(g1.g.id, 0)
    await repos.goals.setProgressOrder(g2.g.id, 1)
    expect((await agg.aggregateDayDetail(D)).progress.map((x) => x.goalTitle)).toEqual(['目标甲', '目标乙'])

    // 新挑进来一个没排过的目标 → 沉底，不挤动前两个
    await seedGoalWithSub('目标丙', '丙任务')
    expect((await agg.aggregateDayDetail(D)).progress.map((x) => x.goalTitle)).toEqual([
      '目标甲',
      '目标乙',
      '目标丙',
    ])
  })

  it('setProgressOrder(null) 清掉字段，回落 createdAt 顺序', async () => {
    const g1 = await seedGoalWithSub('目标甲', '甲任务')
    tick()
    const g2 = await seedGoalWithSub('目标乙', '乙任务')
    await repos.goals.setProgressOrder(g2.g.id, 0)
    expect((await agg.aggregateDayDetail(D)).progress.map((x) => x.goalTitle)).toEqual(['目标乙', '目标甲'])

    await repos.goals.setProgressOrder(g2.g.id, null)
    const rec = (await repos.goals.all()).find((x) => x.id === g2.g.id)!
    expect(rec.progressOrder).toBeUndefined()
    expect((await agg.aggregateDayDetail(D)).progress.map((x) => x.goalTitle)).toEqual(['目标甲', '目标乙'])
    expect(g1.g.id).toBeTruthy()
  })
})
