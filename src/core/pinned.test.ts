/**
 * v8.108 常驻推进：planPinnedTodos 纯函数测试。
 *
 * 口径：pin 一次 → 每天在「当天」补一条该子任务的待办行；幂等键 subtaskId；
 * 完成/删除/目标不存在 一律不补；不回填历史（函数只关心传入的那一天）。
 */
import { describe, expect, it } from 'vitest'
import { createFakeClock, type FakeClock } from './clock'
import { createSeqIdGen } from './id'
import type { PinnedTodoDraft } from './pinned'
import { planPinnedTodos, planStaleSubtaskTodos, planSubtaskTodoDedupe } from './pinned'
import { createRepos, type Repos } from './repo'
import { createMemoryStore } from './store/memory'
import type { DateKey, SubtaskRecord, TodoRecord } from './types'

interface Harness {
  repos: Repos
  clock: FakeClock
}

async function setup(): Promise<Harness> {
  const clock = createFakeClock(1000)
  const store = createMemoryStore({ now: clock })
  await store.init()
  return { repos: createRepos({ store, now: clock, idGen: createSeqIdGen() }), clock }
}

async function seed(repos: Repos, pinned = true) {
  const goal = await repos.goals.create({ title: '考研', note: '' })
  const sub = await repos.subtasks.create({ goalId: goal.id, title: '背单词' })
  if (pinned) await repos.subtasks.setPinned(sub.id, true)
  return { goal, sub }
}

describe('v8.108 planPinnedTodos（常驻推进每日补建）', () => {
  it('pinned 且未完成 → 补一条；反复调用时已有的行会被跳过（幂等）', async () => {
    const { repos } = await setup()
    const { goal, sub } = await seed(repos)
    const subs = await repos.subtasks.all()
    const goals = await repos.goals.all()

    const first: PinnedTodoDraft[] = planPinnedTodos(subs, goals, [])
    expect(first).toEqual([{ subtaskId: sub.id, text: '背单词', goalTitle: goal.title }])

    // 已有行（哪怕是勾选过的）→ 不再重复
    const existing = [{ subtaskId: sub.id, deleted: false }] as unknown as TodoRecord[]
    expect(planPinnedTodos(subs, goals, existing)).toEqual([])
    // 墓碑行不算「已有」
    const tomb = [{ subtaskId: sub.id, deleted: true }] as unknown as TodoRecord[]
    expect(planPinnedTodos(subs, goals, tomb)).toHaveLength(1)
  })

  it('没 pin、已完成、已删除、目标不存在 → 都不补', async () => {
    const { repos } = await setup()
    const goals = await repos.goals.all()
    // 未 pin
    const unpinned = await seed(repos, false)
    expect(planPinnedTodos([unpinned.sub], goals, [])).toEqual([])

    // 已完成（pin 自己会留在记录上，但完成即不该再出现）
    const doneSub = {
      ...unpinned.sub,
      id: 'done-1',
      pinned: true,
      done: true,
    } as SubtaskRecord
    expect(planPinnedTodos([doneSub], goals, [])).toEqual([])

    // 已软删
    const delSub = { ...unpinned.sub, id: 'del-1', pinned: true, deleted: true } as SubtaskRecord
    expect(planPinnedTodos([delSub], goals, [])).toEqual([])

    // 目标没了
    const ghost = { ...unpinned.sub, id: 'ghost-1', pinned: true, goalId: 'nope' } as SubtaskRecord
    expect(planPinnedTodos([ghost], goals, [])).toEqual([])
  })

  it('多条时按子任务 createdAt 升序（与详情页顺序一致）', async () => {
    const { repos, clock } = await setup()
    const goal = await repos.goals.create({ title: '考公', note: '' })
    clock.advance(1000)
    const a = await repos.subtasks.setPinned(
      (await repos.subtasks.create({ goalId: goal.id, title: '行测' })).id,
      true,
    )
    clock.advance(1000)
    const b = await repos.subtasks.setPinned(
      (await repos.subtasks.create({ goalId: goal.id, title: '申论' })).id,
      true,
    )
    const goals = await repos.goals.all()
    // 故意乱序传入（store.all 的顺序不可依赖）
    const drafts = planPinnedTodos([b, a], goals, [])
    expect(drafts.map((d) => d.text)).toEqual(['行测', '申论'])
    expect(drafts.map((d) => d.subtaskId)).toEqual([a.id, b.id])
  })

  it('setPinned 幂等：值未变时不写入新版本', async () => {
    const { repos } = await setup()
    const { sub } = await seed(repos, false)
    const on1 = await repos.subtasks.setPinned(sub.id, true)
    expect(on1.pinned).toBe(true)
    const on2 = await repos.subtasks.setPinned(sub.id, true)
    expect(on2.updatedAt).toBe(on1.updatedAt)
    const off = await repos.subtasks.setPinned(sub.id, false)
    expect(off.pinned).toBeUndefined()
  })
})

describe('v8.121 planStaleSubtaskTodos（当天残留推进项回收）', () => {
  const D = '2026-12-15' as DateKey

  const todo = (id: string, over: Partial<TodoRecord> = {}): TodoRecord => ({
    id,
    type: 'todo',
    date: D,
    text: '背单词',
    done: false,
    subtaskId: 'sub-1',
    createdAt: 1000,
    updatedAt: 1000,
    deleted: false,
    ...over,
  })

  const sub = (over: Partial<SubtaskRecord> = {}): SubtaskRecord => ({
    id: 'sub-1',
    type: 'subtask',
    goalId: 'g-1',
    title: '背单词',
    done: false,
    createdAt: 1000,
    updatedAt: 1000,
    deleted: false,
    ...over,
  })

  it('子任务已移出（pinned 不是 true）→ 当天未勾选的行回收', () => {
    const rows = planStaleSubtaskTodos([todo('a')], [sub()])
    expect(rows.map((r) => r.id)).toEqual(['a'])
    // pinned=false 与字段缺失（旧数据/移出后删字段）都要回收
    expect(planStaleSubtaskTodos([todo('a')], [sub({ pinned: false })])).toHaveLength(1)
  })

  it('仍在每天推进 → 保留；已勾选的当天行 → 保留（完成当天记录）', () => {
    expect(planStaleSubtaskTodos([todo('a')], [sub({ pinned: true })])).toEqual([])
    expect(planStaleSubtaskTodos([todo('b', { done: true })], [sub()])).toEqual([])
    // 勾完成只写 workDates、不回写待办 done，这类行同样要保留
    expect(planStaleSubtaskTodos([todo('c')], [sub({ workDates: [D] })])).toEqual([])
  })

  it('子任务已删除/不存在 → 回收幽灵行；普通待办、墓碑一律不动', () => {
    expect(planStaleSubtaskTodos([todo('a')], [sub({ deleted: true })])).toHaveLength(1)
    expect(planStaleSubtaskTodos([todo('a')], [])).toHaveLength(1)
    expect(planStaleSubtaskTodos([todo('plain', { subtaskId: undefined })], [])).toEqual([])
    expect(planStaleSubtaskTodos([todo('gone', { deleted: true })], [])).toEqual([])
  })
})

describe('v9.69 planSubtaskTodoDedupe（同日同子任务重复行收敛）', () => {
  const D = '2026-09-29' as DateKey

  const todo = (
    id: string,
    done: boolean,
    updatedAt: number,
    subtaskId = 'sub-1',
    deleted = false,
  ): TodoRecord => ({
    id,
    type: 'todo',
    date: D,
    text: '背单词',
    done,
    subtaskId,
    createdAt: updatedAt,
    updatedAt,
    deleted,
  })

  it('优先保留与 workDates 当天打卡态一致的记录，其余全部标记删除', () => {
    const plans = planSubtaskTodoDedupe(
      [todo('a', false, 3000), todo('b', true, 1000), todo('c', false, 2000)],
      new Map([['sub-1', true]]),
    )
    expect(plans).toHaveLength(1)
    expect(plans[0]!.keep.id).toBe('b')
    expect(plans[0]!.remove.map((r) => r.id)).toEqual(['a', 'c'])
    expect(plans[0]!.toggleKeep).toBe(false)
  })

  it('真值为未打卡时保留最新的未打卡记录；墓碑与单条记录不产生计划', () => {
    const plans = planSubtaskTodoDedupe(
      [todo('a', false, 3000), todo('b', true, 1000), todo('gone', false, 9000, 'sub-1', true)],
      new Map([['sub-1', false]]),
    )
    expect(plans).toHaveLength(1)
    expect(plans[0]!.keep.id).toBe('a')
    expect(plans[0]!.remove.map((r) => r.id)).toEqual(['b'])

    expect(planSubtaskTodoDedupe([todo('only', false, 1000)])).toEqual([])
    // 不同 subtaskId 各自一组，互不影响
    expect(
      planSubtaskTodoDedupe([todo('x', false, 1000, 'sub-1'), todo('y', false, 2000, 'sub-2')]),
    ).toEqual([])
  })
})
