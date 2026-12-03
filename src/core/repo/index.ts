/**
 * 领域操作层（CORE-API §5.5）。
 *
 * repo 是 UI 与 store 之间唯一的一层：
 *  - UI 不得直接调 store（ESLint 已禁止深入 core 子模块）
 *  - repo 负责校验、构造记录、维护不变量（rolledTo 配对、墓碑、order 连续性）
 *  - 跨 store 的复合操作用 store.tx() 保证原子性
 *
 * 时间一律来自注入的 Clock（ADR-0006 铁律 3），id 一律来自注入的 IdGen。
 */

import type {
  AnniversaryRecord,
  AnnivCheckRecord,
  CategoryRecord,
  CheckinRecord,
  CoreRecord,
  DateKey,
  ExpenseRecord,
  FolderRecord,
  GoalRecord,
  HabitFreq,
  HabitRecord,
  NoteRecord,
  ProgressField,
  ReviewRecord,
  SettingKey,
  StageRecord,
  SubtaskRecord,
  TodoRecord,
} from '../types'
import { NotFoundError, ValidationError } from '../errors'
import { systemClock, type Clock } from '../clock'
import { keyOf } from '../date'
import { createIdGen, type IdGen } from '../id'
import type { RecordStore } from '../store/types'
import {
  parseAmount,
  parseAnniversaryTitle,
  parseCategoryName,
  parseDateKey,
  parseExpenseNote,
  parseFolderName,
  parseGoalNote,
  parseGoalTitle,
  parseHabitFreq,
  parseHabitName,
  parseNoteText,
  parseReviewText,
  parseStageNote,
  parseStageTitle,
  parseSubtaskTitle,
  parseSubtaskDesc,
  parseProgressNote,
  parseTodoText,
  parseDeadline,
  parseTodoTime,
  parseTodoTimeType,
  type ParseResult,
} from '../validate'

/** 校验失败 → 抛 ValidationError（repo 是最后一道防线，见 errors.ts 的说明） */
function unwrap<T>(r: ParseResult<T>): T {
  if (!r.ok) throw new ValidationError(r.code, r.message)
  return r.value
}

export interface RepoDeps {
  store: RecordStore
  now?: Clock
  idGen?: IdGen
}

// ---------------------------------------------------------------------------
// 待办
// ---------------------------------------------------------------------------

export interface RollOverResult {
  /** 目标日新增的待办 */
  moved: TodoRecord[]
  /** 之前已顺延过、这次跳过的条数（PRD E11：同一条不顺延两次） */
  skipped: number
}

export interface TodoRepo {
  byDate(date: DateKey): Promise<TodoRecord[]>
  /** v9.2.2 第 4 参 time：具体时间（可选）；v9.2.3 第 7 参 timeType：'due'|'at'（可选）；v8.63 第 5 参 subtaskId：子任务来源标记（可选）；v8.64 第 6 参来源目标标题快照 */
  create(date: DateKey, text: string, deadline?: string | null, time?: string | null, subtaskId?: string, subtaskGoalTitle?: string, timeType?: 'due' | 'at' | null): Promise<TodoRecord>
  /** v8.63 按 id 取待办（含已删除；toggle/delete 联动读取用） */
  byId(id: string): Promise<TodoRecord>
  setText(id: string, text: string): Promise<TodoRecord>
  /** v8.53 设/清截止日（null = 清除）；非法日期抛 BAD_DATE */
  setDeadline(id: string, deadline: string | null): Promise<TodoRecord>
  /** v9.2.2 设/清具体时间（null = 清除）；v9.2.3 可同时设 timeType（null = 清除）；非法格式抛 BAD_VALUE */
  setTime(id: string, time: string | null, timeType?: 'due' | 'at' | null): Promise<TodoRecord>
  /**
   * v8.97：把历史错位的提醒型记录归位。
   * 提醒型（timeType='at'）有 deadline 时，date 必须等于 deadline；返回修正条数。
   * 只修 date≠deadline 的活跃记录，幂等。
   */
  normalizeReminderDates(): Promise<number>
  /** v8.87 翻转完成态；viewDate = 勾选时正在查看的日期，写入 doneOn（过去日期补勾时保留显示） */
  toggle(id: string, viewDate?: DateKey): Promise<TodoRecord>
  softDelete(id: string): Promise<void>
  /** v9.46 撤销删除：显式恢复墓碑记录并保留原时间戳（仅供删除撤销快照使用） */
  restore(id: string): Promise<TodoRecord>
  rollOver(from: DateKey, to: DateKey): Promise<RollOverResult>
  /** 是否有可顺延项；0 时 UI 不显示横幅（PRD E10） */
  rollableCount(date: DateKey): Promise<number>
  /** v8.53 活跃 DDL 待办（未完成、未删除、带截止日）——聚合注入用 */
  activeDdl(): Promise<TodoRecord[]>
  /** v8.60 未删除带截止日的全部待办（含已完成）——聚合"完成当天保留显示、次日消失"用 */
  ddlAll(): Promise<TodoRecord[]>
}

/**
 * 待办进度。**排除已顺延出去的记录**（PRD US-04）：
 * 09-28 原有 3 条、完成 1 条 → 顺延 2 条后进度从 1/3 变成 1/1。
 * 纯函数，不查库。
 */
export function todoProgress(recs: TodoRecord[]): { done: number; total: number } {
  const active = recs.filter((r) => !r.rolledTo)
  return { done: active.filter((r) => r.done).length, total: active.length }
}

/**
 * 完成归属日：只认 doneOn（勾选时正在查看的那一天），旧数据回退 doneAt 的日期。
 *
 * 这是显示、统计、逾期判定的唯一日期口径。doneAt 仅保留真实点击时刻做审计，
 * 不允许再把「今天点了一下」泄漏成「今天完成」。
 */
export function todoDoneDay(rec: Pick<TodoRecord, 'doneOn' | 'doneAt'>): DateKey | null {
  if (rec.doneOn) return rec.doneOn
  return rec.doneAt !== undefined ? keyOf(rec.doneAt) : null
}

/**
 * v8.97 提醒型归属日：`at` 且有 deadline 时只属于 deadline；其余仍按 date。
 * 提醒型是单日事件，不能同时挂在创建日和提醒日两天。
 */
export function todoOccurrenceDay(rec: Pick<TodoRecord, 'date' | 'deadline' | 'timeType'>): DateKey {
  return rec.timeType === 'at' && rec.deadline ? rec.deadline : rec.date
}

/**
 * v8.61 逾期完成判定：已完成 && 有截止日 && 完成归属日 > 截止日期。
 * 截止日当天完成（doneOn == deadline）不算逾期；未完成由 UI 按 v8.53 红色「已逾期」处理。
 */
export function isOverdueDone(rec: Pick<TodoRecord, 'done' | 'doneOn' | 'doneAt' | 'deadline'>): boolean {
  const doneOn = todoDoneDay(rec)
  return !!rec.done && !!rec.deadline && doneOn !== null && doneOn > rec.deadline
}

/**
 * v8.105 时刻归属日：这条待办的 `time` 属于哪一天。
 *
 * 提醒型 → 提醒日（`todoOccurrenceDay`）；截止型 → 截止日（无截止日时回退创建日）。
 * 只有「当前查看日 === 归属日」时，行首才把时刻显示出来——截止型待办在截止日之前
 * 会被注入到每一天，那些天行首写 09:00 会被读成「今天 9 点要做」，而它实际是
 * 「9/30 9 点截止」。判据收敛在这里，日视图与周视图共用同一口径。
 */
export function todoTimeAnchorDay(
  rec: Pick<TodoRecord, 'date' | 'deadline' | 'timeType'>,
): DateKey {
  return isReminderTodo(rec) ? todoOccurrenceDay(rec) : (rec.deadline ?? rec.date)
}

/**
 * v8.99 提醒型判定：显式 `timeType='at'`；旧数据没有 timeType 时按「有 deadline = 截止型，
 * 无 deadline = 提醒型」推导，与创建表单、TimePill 的口径一致。
 */
export function isReminderTodo(rec: Pick<TodoRecord, 'timeType' | 'deadline'>): boolean {
  return (rec.timeType ?? (rec.deadline ? 'due' : 'at')) === 'at'
}

/**
 * 可顺延的判定：未完成、且没有被顺延出去过。
 * v8.53：**带截止日的 DDL 待办不参与顺延**（到期未完成即逾期，留在原地由每天注入提醒，
 * 不该被顺延机制拖走）
 * v8.63：**子任务「加入今日待办」的待办不参与顺延**（当天有效，明天要重新加入）
 */
export const isRollable = (t: TodoRecord): boolean => !t.done && !t.rolledTo && !t.deadline && !t.subtaskId

// ---------------------------------------------------------------------------
// 想法
// ---------------------------------------------------------------------------

export interface NoteRepo {
  byDate(date: DateKey): Promise<NoteRecord[]>
  create(date: DateKey, text: string): Promise<NoteRecord>
  setText(id: string, text: string): Promise<NoteRecord>
  /** v8.24 想法收藏：pinned=true 收藏；false 取消收藏 */
  setPinned(id: string, pinned: boolean): Promise<NoteRecord>
  softDelete(id: string): Promise<void>
}

// ---------------------------------------------------------------------------
// 复盘（v8.42）
// ---------------------------------------------------------------------------

/**
 * 每日复盘 repo：**每天一条**（date 唯一）。
 * upsert 语义——当天已有时覆盖同一条记录（刷新 updatedAt），没有时新建。
 * `softDeleteByDate` 清空当天复盘（墓碑，不物理删除）。
 */
export interface ReviewRepo {
  /** 当日复盘；没有返回 null */
  byDate(date: DateKey): Promise<ReviewRecord | null>
  /** 当天已有则覆盖（同记录刷新 updatedAt），没有则新建。返回写入后的记录 */
  upsert(date: DateKey, text: string): Promise<ReviewRecord>
  /** 清空当天复盘（墓碑） */
  softDeleteByDate(date: DateKey): Promise<void>
  /** 全量活复盘（复盘列表数据源；排序在 aggregate 层） */
  all(): Promise<ReviewRecord[]>
}

// ---------------------------------------------------------------------------
// 花费
// ---------------------------------------------------------------------------

export interface ExpenseInput {
  amountCents: number
  catId: string
  note?: string
}

export interface ExpenseRepo {
  byDate(date: DateKey): Promise<ExpenseRecord[]>
  create(date: DateKey, input: ExpenseInput): Promise<ExpenseRecord>
  update(id: string, patch: Partial<ExpenseInput>): Promise<ExpenseRecord>
  softDelete(id: string): Promise<void>
}

// ---------------------------------------------------------------------------
// 纪念日
// ---------------------------------------------------------------------------

export interface AnniversaryInput {
  title: string
  /**
   * date 的语义随 repeat（见 AnniversaryRecord 注释）：
   * - none / yearly：'YYYY-MM-DD'（农历时只看 MM-DD）
   * - monthly：'YYYY-MM-DD'，只取日号 DD
   * - weekly：'YYYY-MM-DD'，只取星期几（参考日期）
   */
  date: string
  isLunar: boolean
  /** v7.5 扩展：weekly（每周）/ monthly（每月）。weekly/monthly 仅公历 */
  repeat: 'none' | 'yearly' | 'monthly' | 'weekly'
  /** 农历闰月生日；该年无闰月时按同月号计（PRD E13） */
  isLeapMonth?: boolean
}

export interface AnniversaryRepo {
  all(): Promise<AnniversaryRecord[]>
  create(input: AnniversaryInput): Promise<AnniversaryRecord>
  update(id: string, patch: Partial<AnniversaryInput>): Promise<AnniversaryRecord>
  softDelete(id: string): Promise<void>
}

/** 纪念日勾选（v8.29）：date + annivId 唯一；toggle 幂等，与 CheckinRepo 同模式 */
export interface AnnivCheckRepo {
  /** date 上已勾选的纪念日 id 集合（含墓碑判断后的活记录） */
  doneOn(date: DateKey): Promise<Set<string>>
  /** 切换勾选：返回切换后是否已勾选。取消 = 置墓碑（永不物理删除） */
  toggle(date: DateKey, annivId: string): Promise<boolean>
}

// ---------------------------------------------------------------------------
// 分类
// ---------------------------------------------------------------------------

/** PRD E24：首次启动预置的 8 个分类（PRD D8） */
export const DEFAULT_CATEGORIES = ['餐饮', '交通', '购物', '居住', '娱乐', '医疗', '学习', '其他'] as const

export interface CategoryRepo {
  all(): Promise<CategoryRecord[]>
  /** catId → 显示名的映射，供聚合层一次取完（避免逐笔查询） */
  nameMap(): Promise<Map<string, string>>
  /** 已删除或不存在的分类显示为「已删除分类」（PRD E21，不级联删除支出） */
  resolveName(id: string): Promise<string>
  create(name: string): Promise<CategoryRecord>
  rename(id: string, name: string): Promise<CategoryRecord>
  reorder(ids: string[]): Promise<void>
  softDelete(id: string): Promise<void>
  /** 库为空时播种默认分类；返回是否实际播种了 */
  seedDefaults(): Promise<boolean>
}

// ---------------------------------------------------------------------------
// 目标与阶段（v7.9）
// ---------------------------------------------------------------------------

export interface GoalInput {
  title: string
  note?: string
  /** v8.10 目标层级当前进度（字段保留；详情页不再展示） */
  progress?: ProgressField
  /** v9.14 可选：所属文件夹（空/缺省 = 未分类，直接创建目标天然成立） */
  folderId?: string | null
  /** v9.46 目标时间范围；null = 清除该侧，undefined = 不改 */
  startOn?: DateKey | null
  endOn?: DateKey | null
}

export interface GoalRepo {
  all(): Promise<GoalRecord[]>
  create(input: GoalInput): Promise<GoalRecord>
  /** v9.14 folderId 传 null 表示移出到未分类（清除字段）；undefined 表示不改 */
  update(id: string, patch: Partial<Omit<GoalInput, 'title'>> & { title?: string }): Promise<GoalRecord>
  /** 目标整体完成/取消完成（v7.9 补：完成的目标沉底到「已完成」列表） */
  setDone(id: string, done: boolean): Promise<GoalRecord>
  /** v8.43 目标收藏/取消收藏：收藏时写 favoritedAt（列表置顶按它倒序）；取消时两字段一起清掉 */
  setFavorite(id: string, favorite: boolean): Promise<GoalRecord>
  /** v9.49 补漏回跳：记录/清除被补漏打断的当前阶段（null = 清除字段） */
  setResumeStage(id: string, stageId: string | null): Promise<GoalRecord>
  /** v8.117 今日「目标推进」组顺序：写入序号；null = 清除并回落 createdAt */
  setProgressOrder(id: string, order: number | null): Promise<GoalRecord>
  /** 软删目标，**连带软删其全部阶段**（单事务） */
  softDelete(id: string): Promise<void>
}

// ---------------------------------------------------------------------------
// 目标文件夹（v9.14）：一层扁平，不嵌套
// ---------------------------------------------------------------------------

export interface FolderInput {
  name: string
}

export interface FolderRepo {
  /** 全部**活**文件夹（墓碑被过滤）；排序由聚合层做（收藏置顶 + createdAt） */
  all(): Promise<FolderRecord[]>
  create(input: FolderInput): Promise<FolderRecord>
  /** 改名（菜单暂不提供入口，接口预留） */
  update(id: string, patch: Partial<FolderInput>): Promise<FolderRecord>
  /** 收藏/取消收藏：与目标收藏同套路（favoritedAt 仅收藏时写入） */
  setFavorite(id: string, favorite: boolean): Promise<FolderRecord>
  /** 折叠/展开：折叠时列表只显示标题行，隐藏其内目标 */
  setCollapsed(id: string, collapsed: boolean): Promise<FolderRecord>
  /** 软删文件夹：其内目标**不连带删除**，读路径归一化为未分类 */
  softDelete(id: string): Promise<void>
}

export interface StageInput {
  goalId: string
  title: string
  /** 0–100 整数；undefined = 不填（无百分比语义） */
  pct?: number
  note?: string
}

export interface StageRepo {
  byGoal(goalId: string): Promise<StageRecord[]>
  /** 目标必须存在；**没有当前阶段时，新阶段自动成为当前** */
  create(input: StageInput): Promise<StageRecord>
  /** pct 传 null 表示显式清空；undefined 表示不改（字段保留，详情页不再展示） */
  update(id: string, patch: Partial<Omit<StageInput, 'goalId' | 'pct'>> & { pct?: number | null }): Promise<StageRecord>
  /** 设为当前：同目标其他阶段自动取消 current（互斥） */
  setCurrent(id: string): Promise<StageRecord>
  /** 完成/取消：完成时写 doneOn（今天）并清 isCurrent；取消时清 doneOn */
  setDone(id: string, done: boolean): Promise<StageRecord>
  softDelete(id: string): Promise<void>
  /** v9.46 撤销删除：显式恢复墓碑阶段并保留原时间戳 */
  restore(id: string): Promise<StageRecord>
}

// ---------------------------------------------------------------------------
// 子任务（v8.5）
// ---------------------------------------------------------------------------

export interface SubtaskInput {
  goalId: string
  title: string
  /** v8.9 可选：子任务具体内容（字段保留；详情页不再展示） */
  desc?: string
  /** v8.10 可选：子任务当前进度（字段保留；详情页不再展示） */
  progress?: ProgressField
  /** v9.46 可选：所属阶段；缺省 = 不分阶段 */
  stageId?: string | null
}

export interface SubtaskRepo {
  byGoal(goalId: string): Promise<SubtaskRecord[]>
  /** v8.108 全部子任务（含墓碑；调用方自行按 deleted 过滤），常驻推进补建用 */
  all(): Promise<SubtaskRecord[]>
  /** 目标必须存在 */
  create(input: SubtaskInput): Promise<SubtaskRecord>
  /** v8.9 起支持改标题与描述；v8.10 支持改当前进度；v9.46 支持改所属阶段（null = 移入不分阶段） */
  update(id: string, patch: { title?: string; desc?: string; progress?: ProgressField | undefined; stageId?: string | null }): Promise<SubtaskRecord>
  setDone(id: string, done: boolean): Promise<SubtaskRecord>
  /**
   * v8.45 子任务打卡：把 date 加入（on=true）或移出（on=false）workDates。
   * 幂等：加入时去重；移出时不存在则原样返回。返回写入后的记录。
   */
  setWork(id: string, date: DateKey, on: boolean): Promise<SubtaskRecord>
  /**
   * v8.108 常驻推进开关：on=true 标记为「每天推进」，on=false 清除标记。
   * 幂等：值未变时原样返回（不产生写入）。
   */
  setPinned(id: string, on: boolean): Promise<SubtaskRecord>
  softDelete(id: string): Promise<void>
  /** v9.46 撤销删除：显式恢复墓碑子任务并保留原时间戳 */
  restore(id: string): Promise<SubtaskRecord>
}

// ---------------------------------------------------------------------------
// 习惯（v8.0）
// ---------------------------------------------------------------------------

export interface HabitInput {
  name: string
  freq: HabitFreq
}

export interface HabitRepo {
  /** 全部**活**习惯（含暂停的——设置页要显示；今日过滤在 aggregate） */
  all(): Promise<HabitRecord[]>
  create(input: HabitInput): Promise<HabitRecord>
  /** 可改 name / freq / paused / order */
  update(id: string, patch: Partial<HabitInput> & { paused?: boolean; order?: number }): Promise<HabitRecord>
  softDelete(id: string): Promise<void>
}

/** 打卡（v8.0）：date + habitId 唯一；toggle 幂等 */
export interface CheckinRepo {
  /** date 上已打卡的 habitId 集合（含墓碑判断后的活记录） */
  doneOn(date: DateKey): Promise<Set<string>>
  /** 切换打卡：返回切换后是否已打卡。取消打卡 = 置墓碑（永不物理删除） */
  toggle(date: DateKey, habitId: string): Promise<boolean>
}

// ---------------------------------------------------------------------------
// 设置
// ---------------------------------------------------------------------------

export interface SettingRepo {
  get<T>(key: SettingKey, fallback: T): Promise<T>
  set<T>(key: SettingKey, value: T): Promise<void>
}

// ---------------------------------------------------------------------------
// 装配
// ---------------------------------------------------------------------------

export interface Repos {
  todos: TodoRepo
  notes: NoteRepo
  expenses: ExpenseRepo
  anniversaries: AnniversaryRepo
  annivChecks: AnnivCheckRepo
  categories: CategoryRepo
  goals: GoalRepo
  stages: StageRepo
  subtasks: SubtaskRepo
  folders: FolderRepo
  habits: HabitRepo
  checkins: CheckinRepo
  reviews: ReviewRepo
  settings: SettingRepo
}

export function createRepos(deps: RepoDeps): Repos {
  const store = deps.store
  const now = deps.now ?? systemClock
  const idGen = deps.idGen ?? createIdGen()

  type MutableStore = 'todos' | 'notes' | 'expenses' | 'anniversaries' | 'categories' | 'goals' | 'stages' | 'subtasks' | 'folders' | 'habits' | 'checkins' | 'annivchecks' | 'reviews'

  /** 取一条活记录；不存在或已是墓碑都算 NotFound（PRD E19：可能已被其他标签页删除） */
  const mustGet = async <T extends CoreRecord>(storeName: MutableStore, id: string): Promise<T> => {
    const rec = await store.get<T>(storeName, id)
    if (!rec || rec.deleted) throw new NotFoundError()
    return rec
  }

  const softDelete = (storeName: MutableStore) =>
    async function del(id: string): Promise<void> {
      const rec = await mustGet<CoreRecord>(storeName, id)
      // 墓碑：置 deleted 并刷新 updatedAt（put 自动刷）。**永不物理删除**（ADR-0001）
      await store.put(storeName, { ...rec, deleted: true } as never)
    }

  const todos: TodoRepo = {
    byDate: (date) => store.byDate<TodoRecord>('todos', date, date),

    async create(date, text, deadline, time, subtaskId, subtaskGoalTitle, timeType) {
      const day = unwrap(parseDateKey(date))
      const t = unwrap(parseTodoText(text))
      // v8.53 可选截止日：空串/null/undefined = 普通待办；非空必须合法日期
      const ddl = deadline === undefined || deadline === null ? undefined : unwrap(parseDeadline(deadline))
      // v9.2.2 可选具体时间：空串/null/undefined = 无时间；非空必须 HH:mm
      const tm = time === undefined || time === null ? undefined : unwrap(parseTodoTime(time))
      // v9.2.3 可选时间语义：仅当设了 time 时才有意义；非法值抛 BAD_VALUE
      const ttp = timeType === undefined || timeType === null ? undefined : unwrap(parseTodoTimeType(timeType))
      // v8.63 可选子任务来源（加入今日待办）：子任务删除后该标记随待办保留（文字快照）
      const stid = subtaskId === undefined || subtaskId === null ? undefined : String(subtaskId).slice(0, 64)
      // v8.64 可选来源目标标题快照：待办行标注「· 目标名」用；同样截 64 字符
      const stGoal = subtaskGoalTitle === undefined || subtaskGoalTitle === null ? undefined : String(subtaskGoalTitle).slice(0, 64)
      const ts = now()
      // v8.97：提醒型有 deadline 时，date 必须跟 deadline 一致（单日事件只有一个归属日）
      const bucket = ttp === 'at' && ddl ? ddl : day
      return store.put<TodoRecord>('todos', {
        id: idGen.next(),
        type: 'todo',
        date: bucket,
        text: t,
        done: false,
        ...(ddl ? { deadline: ddl } : {}),
        ...(tm ? { time: tm } : {}),
        // v8.75：类型语义独立于「是否填了时刻」落库——旧实现只在 tm 非空时写 timeType，
        // 用户选了「提醒型」但没填时刻 → 语义丢失，被展示/注入逻辑按 due 推导 → 未来日的提醒每天出现。
        ...(ttp ? { timeType: ttp } : {}),
        ...(stid ? { subtaskId: stid } : {}),
        ...(stGoal ? { subtaskGoalTitle: stGoal } : {}),
        createdAt: ts,
        updatedAt: ts,
        deleted: false,
      })
    },

    async byId(id) {
      return mustGet<TodoRecord>('todos', id)
    },

    async setText(id, text) {
      const rec = await mustGet<TodoRecord>('todos', id)
      return store.put<TodoRecord>('todos', { ...rec, text: unwrap(parseTodoText(text)) })
    },

    /** v8.53 设/清待办截止日：null = 清除（变回普通待办） */
    async setDeadline(id, deadline) {
      const rec = await mustGet<TodoRecord>('todos', id)
      if (deadline === null || deadline === undefined) {
        const { deadline: _drop, ...rest } = rec
        return store.put<TodoRecord>('todos', rest)
      }
      const ddl = unwrap(parseDeadline(deadline))
      // v8.97：提醒型改期是「移动」而不是「复制」——date 跟随 deadline，旧日期不再保留
      return store.put<TodoRecord>('todos', {
        ...rec,
        deadline: ddl,
        ...(rec.timeType === 'at' ? { date: ddl } : {}),
      })
    },

    /** v9.2.2 设/清待办具体时间：null/undefined = 清除 */
    async setTime(id, time, timeType) {
      const rec = await mustGet<TodoRecord>('todos', id)
      if (time === null || time === undefined) {
        // v9.15：time=null 但显式传了 timeType 时，只删 time、保留类型语义——
        // 旧实现无条件删 timeType，导致「只切类型不设时间」保存后类型被还原
        if (timeType === null || timeType === undefined) {
          const { time: _drop, timeType: _drop2, ...rest } = rec
          return store.put<TodoRecord>('todos', rest)
        }
        const ttp = unwrap(parseTodoTimeType(timeType))
        const { time: _drop, ...rest } = rec
        // v8.97：切成提醒型且已有 deadline 时，归属日同步到 deadline
        return store.put<TodoRecord>('todos', {
          ...rest,
          timeType: ttp,
          ...(ttp === 'at' && rest.deadline ? { date: rest.deadline } : {}),
        })
      }
      const tm = unwrap(parseTodoTime(time))
      // timeType：null/undefined = 清除该语义（沿用展示推导）；显式传 'due'/'at' 则写入；非法抛 BAD_VALUE
      let ttp: 'due' | 'at' | undefined
      if (timeType !== null && timeType !== undefined) ttp = unwrap(parseTodoTimeType(timeType))
      return store.put<TodoRecord>('todos', {
        ...rec,
        time: tm,
        ...(ttp ? { timeType: ttp } : { timeType: undefined }),
        ...(ttp === 'at' && rec.deadline ? { date: rec.deadline } : {}),
      })
    },

    async normalizeReminderDates() {
      const all = await store.all<TodoRecord>('todos')
      let changed = 0
      for (const t of all) {
        if (t.timeType !== 'at' || !t.deadline || t.date === t.deadline) continue
        await store.put<TodoRecord>('todos', { ...t, date: t.deadline })
        changed += 1
      }
      return changed
    },

    /** v8.53 活跃 DDL 待办（未完成、未删除、带截止日）——聚合层注入"每天出现"用 */
    async activeDdl() {
      const all = await store.all<TodoRecord>('todos', { includeDeleted: false })
      return all.filter((t) => !t.deleted && !t.done && !!t.deadline)
    },

    /** v8.60 未删除带截止日的全部待办（含已完成）——聚合层"完成当天保留显示、次日消失"用 */
    async ddlAll() {
      const all = await store.all<TodoRecord>('todos', { includeDeleted: false })
      return all.filter((t) => !t.deleted && !!t.deadline)
    },

    async toggle(id, viewDate) {
      const rec = await mustGet<TodoRecord>('todos', id)
      const done = !rec.done
      // v8.87：doneOn 是完成归属日（勾选时正在查看的那一天），doneAt 仅审计真实时刻。
      // 翻回过去勾完成 → 只属于过去那天；不再让 doneAt 把记录拖回今天。
      return store.put<TodoRecord>('todos', {
        ...rec,
        done,
        doneAt: done ? now() : undefined,
        doneOn: done && viewDate ? viewDate : undefined,
      })
    },

    softDelete: softDelete('todos'),

    async restore(id) {
      const rec = await store.get<TodoRecord>('todos', id)
      if (!rec) throw new NotFoundError()
      return store.put<TodoRecord>('todos', { ...rec, deleted: false }, { keepTimestamps: true })
    },

    async rollOver(from, to) {
      unwrap(parseDateKey(from))
      unwrap(parseDateKey(to))
      const src = await store.byDate<TodoRecord>('todos', from, from)
      const candidates = src.filter(isRollable)
      const skipped = src.filter((t) => !t.done && t.rolledTo).length
      if (candidates.length === 0) return { moved: [], skipped }

      // 单事务：目标日的新记录 + 源记录的 rolledTo 标记必须同时生效，
      // 否则会出现"复制了但没标记" → 下次又顺延一遍
      const moved = await store.tx(async (scope) => {
        const created: TodoRecord[] = []
        const base = now()
        for (const [i, t] of candidates.entries()) {
          // ⚠️ **createdAt 必须逐条递增**，不能整批共用一个时间戳。
          // 顺延是一批同时写入，共用 ts 会让目标日的排序整个落到 sortDated 的 id 兜底上；
          // 生产环境 id 是 UUID，等于「顺延过来的待办顺序随机」，和昨天的顺序对不上
          // （PRD US-04 要的就是可追溯，顺序乱了就追溯不了）。
          // +i 毫秒既保序又不改变语义——一批写入本来就发生在同一瞬间。
          //
          // 用 keepTimestamps 是因为 put 默认把 updatedAt 刷成 now()，
          // 那样会得到 createdAt > updatedAt（记录在被创建之前就被修改了）。
          const ts = base + i
          created.push(
            await scope.put<TodoRecord>(
              'todos',
              {
                id: idGen.next(),
                type: 'todo',
                date: to,
                text: t.text,
                done: false,
                rolledFrom: from,
                createdAt: ts,
                updatedAt: ts,
                deleted: false,
              },
              { keepTimestamps: true },
            ),
          )
          await scope.put<TodoRecord>('todos', { ...t, rolledTo: to })
        }
        return created
      })
      return { moved, skipped }
    },

    async rollableCount(date) {
      const recs = await store.byDate<TodoRecord>('todos', date, date)
      return recs.filter(isRollable).length
    },
  }

  const notes: NoteRepo = {
    byDate: (date) => store.byDate<NoteRecord>('notes', date, date),

    async create(date, text) {
      unwrap(parseDateKey(date))
      const t = unwrap(parseNoteText(text))
      const ts = now()
      return store.put<NoteRecord>('notes', {
        id: idGen.next(),
        type: 'note',
        date,
        text: t,
        createdAt: ts,
        updatedAt: ts,
        deleted: false,
      })
    },

    async setText(id, text) {
      const rec = await mustGet<NoteRecord>('notes', id)
      return store.put<NoteRecord>('notes', { ...rec, text: unwrap(parseNoteText(text)) })
    },

    async setPinned(id, pinned) {
      const rec = await mustGet<NoteRecord>('notes', id)
      // pinned 存 true；取消收藏时清掉字段（undefined 不出库）
      return store.put<NoteRecord>('notes', { ...rec, pinned: pinned ? true : undefined })
    },

    softDelete: softDelete('notes'),
  }

  const expenses: ExpenseRepo = {
    byDate: (date) => store.byDate<ExpenseRecord>('expenses', date, date),

    async create(date, input) {
      unwrap(parseDateKey(date))
      // amountCents 必须已经是整数分（ADR-0003）；这里再校一次范围，防调用方绕过 parseAmount
      if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) {
        throw new ValidationError('NOT_POSITIVE', '金额必须大于 0')
      }
      const ts = now()
      return store.put<ExpenseRecord>('expenses', {
        id: idGen.next(),
        type: 'expense',
        date,
        amountCents: input.amountCents,
        catId: input.catId,
        note: unwrap(parseExpenseNote(input.note ?? '')),
        createdAt: ts,
        updatedAt: ts,
        deleted: false,
      })
    },

    async update(id, patch) {
      const rec = await mustGet<ExpenseRecord>('expenses', id)
      const next: ExpenseRecord = { ...rec }
      if (patch.amountCents !== undefined) {
        if (!Number.isSafeInteger(patch.amountCents) || patch.amountCents <= 0) {
          throw new ValidationError('NOT_POSITIVE', '金额必须大于 0')
        }
        next.amountCents = patch.amountCents
      }
      if (patch.catId !== undefined) next.catId = patch.catId
      if (patch.note !== undefined) next.note = unwrap(parseExpenseNote(patch.note))
      return store.put<ExpenseRecord>('expenses', next)
    },

    softDelete: softDelete('expenses'),
  }

  const annivRepeats = ['none', 'yearly', 'monthly', 'weekly'] as const
  const assertRepeat = (repeat: string): void => {
    // 运行时防御：weekly/monthly 只允许公历，农历只允许 none/yearly
    if (!(annivRepeats as readonly string[]).includes(repeat)) {
      throw new ValidationError('BAD_VALUE', '重复频率不正确')
    }
  }

  const anniversaries: AnniversaryRepo = {
    all: () => store.all<AnniversaryRecord>('anniversaries'),

    async create(input) {
      const title = unwrap(parseAnniversaryTitle(input.title))
      if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
        throw new ValidationError('BAD_DATE', '日期格式不正确')
      }
      assertRepeat(input.repeat)
      if ((input.repeat === 'weekly' || input.repeat === 'monthly') && input.isLunar) {
        throw new ValidationError('BAD_VALUE', '每周/每月重复仅支持公历')
      }
      const ts = now()
      return store.put<AnniversaryRecord>('anniversaries', {
        id: idGen.next(),
        type: 'anniversary',
        title,
        date: input.date,
        isLunar: input.isLunar,
        repeat: input.repeat,
        isLeapMonth: input.isLeapMonth ?? false,
        createdAt: ts,
        updatedAt: ts,
        deleted: false,
      })
    },

    async update(id, patch) {
      const rec = await mustGet<AnniversaryRecord>('anniversaries', id)
      const next: AnniversaryRecord = { ...rec }
      if (patch.title !== undefined) next.title = unwrap(parseAnniversaryTitle(patch.title))
      if (patch.date !== undefined) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(patch.date)) {
          throw new ValidationError('BAD_DATE', '日期格式不正确')
        }
        next.date = patch.date
      }
      if (patch.isLunar !== undefined) next.isLunar = patch.isLunar
      if (patch.repeat !== undefined) {
        assertRepeat(patch.repeat)
        next.repeat = patch.repeat
      }
      if (patch.isLeapMonth !== undefined) next.isLeapMonth = patch.isLeapMonth
      // 组合校验放在合并之后：isLunar / repeat 任一被改都要按**最终值**检查
      if ((next.repeat === 'weekly' || next.repeat === 'monthly') && next.isLunar) {
        throw new ValidationError('BAD_VALUE', '每周/每月重复仅支持公历')
      }
      return store.put<AnniversaryRecord>('anniversaries', next)
    },

    softDelete: softDelete('anniversaries'),
  }

  const categories: CategoryRepo = {
    all: () => store.all<CategoryRecord>('categories'),

    async nameMap() {
      const all = await store.all<CategoryRecord>('categories')
      const m = new Map<string, string>()
      for (const c of all) m.set(c.id, c.name)
      return m
    },

    async resolveName(id) {
      const c = await store.get<CategoryRecord>('categories', id)
      // 已删除或不存在 → 固定文案（PRD E21）
      return c && !c.deleted ? c.name : '已删除分类'
    },

    async create(name) {
      const n = unwrap(parseCategoryName(name))
      const all = await store.all<CategoryRecord>('categories')
      const order = all.length === 0 ? 0 : Math.max(...all.map((c) => c.order)) + 1
      const ts = now()
      return store.put<CategoryRecord>('categories', {
        id: idGen.next(),
        type: 'category',
        name: n,
        order,
        createdAt: ts,
        updatedAt: ts,
        deleted: false,
      })
    },

    async rename(id, name) {
      const rec = await mustGet<CategoryRecord>('categories', id)
      return store.put<CategoryRecord>('categories', { ...rec, name: unwrap(parseCategoryName(name)) })
    },

    async reorder(ids) {
      await store.tx(async (scope) => {
        for (let i = 0; i < ids.length; i++) {
          const rec = await scope.get<CategoryRecord>('categories', ids[i]!)
          if (rec && !rec.deleted) await scope.put('categories', { ...rec, order: i })
        }
      })
    },

    softDelete: softDelete('categories'),

    async seedDefaults() {
      const existing = await store.all<CategoryRecord>('categories', { includeDeleted: true })
      if (existing.length > 0) return false
      const ts = now()
      await store.putMany<CategoryRecord>(
        'categories',
        DEFAULT_CATEGORIES.map((name, order) => ({
          id: idGen.next(),
          type: 'category' as const,
          name,
          order,
          createdAt: ts,
          updatedAt: ts,
          deleted: false,
        })),
      )
      return true
    },
  }

  /** v9.46 目标时间范围单侧解析：undefined=键不存在（不改）；null=显式清空；字符串=严格日期 */
  const parseRangeSide = (v: DateKey | null | undefined): DateKey | null | undefined => {
    if (v === undefined) return undefined
    if (v === null) return null
    return unwrap(parseDateKey(v))
  }

  /** 同时写了起止时归一化：都非空且起点晚于终点 → 对调（与 UI 保存口径一致） */
  const normalizeRange = (next: GoalRecord): void => {
    if (next.startOn && next.endOn && next.startOn > next.endOn) {
      const start = next.startOn
      next.startOn = next.endOn
      next.endOn = start
    }
  }

  const goals: GoalRepo = {
    all: () => store.all<GoalRecord>('goals'),

    async create(input) {      const title = unwrap(parseGoalTitle(input.title))
      const note = unwrap(parseGoalNote(input.note ?? ''))
      // v8.10 progress 可选：空对象/缺省不写入字段（旧数据兼容）
      const progress = parseProgress(input.progress)
      // v9.14 可选文件夹：空/缺省 = 未分类；显式给则写 folderId（id 合法性由 UI/聚合层兜底，这里只做截断）
      const folderId = input.folderId === undefined || input.folderId === null ? undefined : String(input.folderId).slice(0, 64)
      const startOn = parseRangeSide(input.startOn)
      const endOn = parseRangeSide(input.endOn)
      const ts = now()
      const rec: GoalRecord = {
        id: idGen.next(),
        type: 'goal',
        title,
        note,
        ...(progress !== undefined ? { progress } : {}),
        ...(folderId ? { folderId } : {}),
        ...(startOn !== undefined ? { startOn } : {}),
        ...(endOn !== undefined ? { endOn } : {}),
        done: false,
        createdAt: ts,
        updatedAt: ts,
        deleted: false,
      }
      normalizeRange(rec)
      return store.put<GoalRecord>('goals', rec)
    },

    async update(id, patch) {
      const rec = await mustGet<GoalRecord>('goals', id)
      const next: GoalRecord = { ...rec }
      if (patch.title !== undefined) next.title = unwrap(parseGoalTitle(patch.title))
      if (patch.note !== undefined) next.note = unwrap(parseGoalNote(patch.note))
      // v8.10 同 desc 模式：显式传 {progress: {}} / {progress: undefined} 表示清空；不传键保留
      if ('progress' in patch) {
        const p = parseProgress(patch.progress)
        if (p === undefined) delete next.progress
        else next.progress = p
      }
      // v9.14 移动文件夹：null/undefined = 移出到未分类（清除字段）；非空 = 写入
      if ('folderId' in patch) {
        const fid = patch.folderId === undefined || patch.folderId === null ? undefined : String(patch.folderId).slice(0, 64)
        if (fid === undefined) delete next.folderId
        else next.folderId = fid
      }
      // v9.46 时间范围：null = 写 null（显式清空该侧）；undefined 键 = 不改
      if ('startOn' in patch) {
        const v = parseRangeSide(patch.startOn)
        if (v === undefined) delete next.startOn
        else next.startOn = v
      }
      if ('endOn' in patch) {
        const v = parseRangeSide(patch.endOn)
        if (v === undefined) delete next.endOn
        else next.endOn = v
      }
      normalizeRange(next)
      return store.put<GoalRecord>('goals', next)
    },

    async setDone(id, done) {
      const rec = await mustGet<GoalRecord>('goals', id)
      return store.put<GoalRecord>('goals', { ...rec, done })
    },

    async setFavorite(id, favorite) {
      const rec = await mustGet<GoalRecord>('goals', id)
      // 收藏：写 favoritedAt（置顶按它倒序，新的在前）；取消：两字段一起清掉（undefined 不出库）
      return store.put<GoalRecord>('goals', {
        ...rec,
        favorite: favorite ? true : undefined,
        favoritedAt: favorite ? now() : undefined,
      })
    },

    async setResumeStage(id, stageId) {
      const rec = await mustGet<GoalRecord>('goals', id)
      const next: GoalRecord = { ...rec }
      if (stageId) next.resumeStageId = String(stageId).slice(0, 64)
      else delete next.resumeStageId
      return store.put<GoalRecord>('goals', next)
    },

    async setProgressOrder(id, order) {
      const rec = await mustGet<GoalRecord>('goals', id)
      const next: GoalRecord = { ...rec }
      if (order === null || !Number.isFinite(order)) delete next.progressOrder
      else next.progressOrder = order
      return store.put<GoalRecord>('goals', next)
    },

    async softDelete(id) {
      const rec = await mustGet<GoalRecord>('goals', id)
      // 单事务：目标 + 其全部阶段 + 其全部子任务一起软删（墓碑永不物理删除）
      await store.tx(async (scope) => {
        await scope.put<GoalRecord>('goals', { ...rec, deleted: true } as never)
        const stages = await scope.all<StageRecord>('stages')
        for (const s of stages) {
          if (s.goalId === id && !s.deleted) {
            await scope.put<StageRecord>('stages', { ...s, deleted: true })
          }
        }
        const subtasks = await scope.all<SubtaskRecord>('subtasks')
        for (const st of subtasks) {
          if (st.goalId === id && !st.deleted) {
            await scope.put<SubtaskRecord>('subtasks', { ...st, deleted: true })
          }
        }
      })
    },
  }

  /** 0–100 整数校验（repo 最后防线；UI 已用 parsePct 预检） */
  const assertPct = (pct: number): void => {
    if (!Number.isInteger(pct) || pct < 0 || pct > 100) {
      throw new ValidationError('BAD_VALUE', '进度必须是 0–100 的整数')
    }
  }

  // v9.14 目标文件夹：一层扁平。删除文件夹**不连带删目标**——
  // 目标保留原 folderId，聚合层读路径把「文件夹不存在/已墓碑」归一化为未分类（与 favorite/done 同套路）
  const folders: FolderRepo = {
    all: async () => {
      const all = await store.all<FolderRecord>('folders')
      return all.filter((f) => !f.deleted)
    },

    async create(input) {
      const name = unwrap(parseFolderName(input.name))
      const ts = now()
      return store.put<FolderRecord>('folders', {
        id: idGen.next(),
        type: 'folder',
        name,
        createdAt: ts,
        updatedAt: ts,
        deleted: false,
      })
    },

    async update(id, patch) {
      const rec = await mustGet<FolderRecord>('folders', id)
      const next: FolderRecord = { ...rec }
      if (patch.name !== undefined) next.name = unwrap(parseFolderName(patch.name))
      return store.put<FolderRecord>('folders', next)
    },

    async setFavorite(id, favorite) {
      const rec = await mustGet<FolderRecord>('folders', id)
      return store.put<FolderRecord>('folders', {
        ...rec,
        favorite: favorite ? true : undefined,
        favoritedAt: favorite ? now() : undefined,
      })
    },

    async setCollapsed(id, collapsed) {
      const rec = await mustGet<FolderRecord>('folders', id)
      return store.put<FolderRecord>('folders', { ...rec, collapsed: collapsed ? true : undefined })
    },

    softDelete: softDelete('folders'),
  }

  /**
   * v8.10 解析当前进度字段（goal / subtask 共用）。
   * pct 非 undefined 时兜底校验（UI 已用 parsePct 预检）；note 可空（parseProgressNote）；
   * 两者都空 → 返回 undefined（= 无进度，调用方删字段/不写入）。
   */
  const parseProgress = (p: ProgressField | undefined): { pct?: number; note?: string } | undefined => {
    if (p === undefined) return undefined
    let pct: number | undefined
    if (p.pct !== undefined) {
      assertPct(p.pct)
      pct = p.pct
    }
    const note = unwrap(parseProgressNote(p.note ?? '')) || undefined
    if (pct === undefined && note === undefined) return undefined
    return { ...(pct !== undefined ? { pct } : {}), ...(note !== undefined ? { note } : {}) }
  }

  const stages: StageRepo = {
    byGoal: (goalId) => {
      return (async () => {
        const all = await store.all<StageRecord>('stages')
        return all.filter((s) => s.goalId === goalId)
      })()
    },

    async create(input) {
      // 目标必须存在且未删——否则会出现"挂在幽灵目标下的阶段"
      await mustGet<GoalRecord>('goals', input.goalId)
      const title = unwrap(parseStageTitle(input.title))
      const note = unwrap(parseStageNote(input.note ?? ''))
      if (input.pct !== undefined) assertPct(input.pct)
      const ts = now()
      // 没有当前阶段时自动成为当前（首个阶段、或前一个当前阶段已完成/删除后新建）
      const siblings = await stages.byGoal(input.goalId)
      const hasCurrent = siblings.some((s) => s.isCurrent && !s.done)
      const isFirst = !hasCurrent
      return store.put<StageRecord>('stages', {
        id: idGen.next(),
        type: 'stage',
        goalId: input.goalId,
        title,
        pct: input.pct,
        note,
        done: false,
        isCurrent: isFirst,
        createdAt: ts,
        updatedAt: ts,
        deleted: false,
      })
    },

    async update(id, patch) {
      const rec = await mustGet<StageRecord>('stages', id)
      const next: StageRecord = { ...rec }
      if (patch.title !== undefined) next.title = unwrap(parseStageTitle(patch.title))
      if (patch.note !== undefined) next.note = unwrap(parseStageNote(patch.note))
      // null = 显式清空；undefined = 不改
      if (patch.pct !== undefined) {
        if (patch.pct === null) next.pct = undefined
        else {
          assertPct(patch.pct)
          next.pct = patch.pct
        }
      }
      return store.put<StageRecord>('stages', next)
    },

    async setCurrent(id) {
      const rec = await mustGet<StageRecord>('stages', id)
      // 互斥：同目标所有阶段 current 清掉，再给目标阶段置位（单事务）
      await store.tx(async (scope) => {
        const all = await scope.all<StageRecord>('stages')
        for (const s of all) {
          if (s.goalId === rec.goalId && s.isCurrent) {
            await scope.put<StageRecord>('stages', { ...s, isCurrent: false })
          }
        }
        await scope.put<StageRecord>('stages', { ...rec, isCurrent: true, done: false })
      })
      return { ...rec, isCurrent: true, done: false }
    },

    async setDone(id, done) {
      const rec = await mustGet<StageRecord>('stages', id)
      // v9.46 完成写归属日；取消完成清 doneOn。完成时同时退出「当前」，
      // 由 store 事务把当前交接给下一阶段（repo 保证单条记录一致）
      const next: StageRecord = { ...rec, done, ...(done ? { doneOn: keyOf(now()) } : {}) }
      if (done) {
        next.isCurrent = false
      } else if ('doneOn' in next) {
        delete next.doneOn
      }
      return store.put<StageRecord>('stages', next)
    },

    softDelete: softDelete('stages'),

    async restore(id) {
      const rec = await store.get<StageRecord>('stages', id)
      if (!rec) throw new NotFoundError()
      return store.put<StageRecord>('stages', { ...rec, deleted: false }, { keepTimestamps: true })
    },
  }

  /** v9.46 子任务归属阶段校验：必须存在、未删、且与子任务同目标 */
  const assertSubtaskStage = async (goalId: string, stageId: string): Promise<string> => {
    const stage = await mustGet<StageRecord>('stages', stageId)
    if (stage.goalId !== goalId) throw new ValidationError('BAD_VALUE', '子任务的阶段不属于该目标')
    return stageId
  }

  const subtasks: SubtaskRepo = {
    byGoal: (goalId) => {
      return (async () => {
        const all = await store.all<SubtaskRecord>('subtasks')
        return all.filter((s) => s.goalId === goalId)
      })()
    },

    all: () => store.all<SubtaskRecord>('subtasks'),

    async create(input) {
      // 目标必须存在且未删——否则会出现"挂在幽灵目标下的子任务"
      await mustGet<GoalRecord>('goals', input.goalId)
      const title = unwrap(parseSubtaskTitle(input.title))
      // v8.9 desc 可选：空/缺省不写入字段（旧数据兼容）
      const desc = input.desc === undefined ? undefined : unwrap(parseSubtaskDesc(input.desc)) || undefined
      // v8.10 progress 可选：空对象/缺省不写入字段
      const progress = parseProgress(input.progress)
      const stageId = input.stageId === undefined || input.stageId === null
        ? undefined
        : await assertSubtaskStage(input.goalId, String(input.stageId).slice(0, 64))
      const ts = now()
      return store.put<SubtaskRecord>('subtasks', {
        id: idGen.next(),
        type: 'subtask',
        goalId: input.goalId,
        title,
        done: false,
        ...(stageId !== undefined ? { stageId } : {}),
        ...(desc !== undefined ? { desc } : {}),
        ...(progress !== undefined ? { progress } : {}),
        createdAt: ts,
        updatedAt: ts,
        deleted: false,
      })
    },

    async update(id, patch) {
      const rec = await mustGet<SubtaskRecord>('subtasks', id)
      const next: SubtaskRecord = { ...rec }
      if (patch.title !== undefined) next.title = unwrap(parseSubtaskTitle(patch.title))
      // 用 'desc' in patch 判断：调用方显式传 {desc: ''} 表示清空（值可能是空串），
      // 传 undefined 也会清理；不传键则保留原值
      if ('desc' in patch) {
        const desc = unwrap(parseSubtaskDesc(patch.desc ?? '')) || undefined
        if (desc === undefined) delete next.desc
        else next.desc = desc
      }
      // v8.10 同模式：显式传 {progress: {}} / {progress: undefined} 表示清空；不传键保留
      if ('progress' in patch) {
        const p = parseProgress(patch.progress)
        if (p === undefined) delete next.progress
        else next.progress = p
      }
      // v9.46 阶段归属：null = 移入不分阶段；undefined = 不改
      if ('stageId' in patch) {
        if (patch.stageId === null || patch.stageId === undefined) delete next.stageId
        else next.stageId = await assertSubtaskStage(next.goalId, String(patch.stageId).slice(0, 64))
      }
      return store.put<SubtaskRecord>('subtasks', next)
    },

    async setDone(id, done) {
      const rec = await mustGet<SubtaskRecord>('subtasks', id)
      return store.put<SubtaskRecord>('subtasks', { ...rec, done })
    },

    async setWork(id, date, on) {
      unwrap(parseDateKey(date))
      const rec = await mustGet<SubtaskRecord>('subtasks', id)
      const cur = Array.isArray(rec.workDates) ? rec.workDates : []
      const has = cur.includes(date)
      let nextDates = cur
      if (on && !has) nextDates = [...cur, date]
      if (!on && has) nextDates = cur.filter((d) => d !== date)
      if (nextDates.length === cur.length && has === on) return rec // 状态未变，原样返回
      return store.put<SubtaskRecord>('subtasks', { ...rec, workDates: nextDates })
    },

    async setPinned(id, on) {
      const rec = await mustGet<SubtaskRecord>('subtasks', id)
      const cur = rec.pinned === true
      if (cur === on) return rec // 状态未变，原样返回
      if (on) return store.put<SubtaskRecord>('subtasks', { ...rec, pinned: true })
      const next: SubtaskRecord = { ...rec }
      delete next.pinned
      return store.put<SubtaskRecord>('subtasks', next)
    },

    softDelete: softDelete('subtasks'),

    async restore(id) {
      const rec = await store.get<SubtaskRecord>('subtasks', id)
      if (!rec) throw new NotFoundError()
      return store.put<SubtaskRecord>('subtasks', { ...rec, deleted: false }, { keepTimestamps: true })
    },
  }

  const habits: HabitRepo = {
    all: () => store.all<HabitRecord>('habits'),

    async create(input) {
      const name = unwrap(parseHabitName(input.name))
      const freq = unwrap(parseHabitFreq(input.freq))
      const ts = now()
      return store.put<HabitRecord>('habits', {
        id: idGen.next(),
        type: 'habit',
        name,
        freq,
        paused: false,
        createdAt: ts,
        updatedAt: ts,
        deleted: false,
      })
    },

    async update(id, patch) {
      const rec = await mustGet<HabitRecord>('habits', id)
      const next: HabitRecord = { ...rec }
      if (patch.name !== undefined) next.name = unwrap(parseHabitName(patch.name))
      if (patch.freq !== undefined) next.freq = unwrap(parseHabitFreq(patch.freq))
      if (patch.paused !== undefined) next.paused = patch.paused
      if (patch.order !== undefined) next.order = patch.order
      return store.put<HabitRecord>('habits', next)
    },

    softDelete: softDelete('habits'),
  }

  const checkins: CheckinRepo = {
    async doneOn(date) {
      unwrap(parseDateKey(date))
      // 打卡表很小（每天每习惯一条），全表扫 + 内存过滤即可；
      // 不走 byDateAll 热路径（那是 todos/notes/expenses 的月/周聚合纪律，见 aggregate 注释）
      const all = await store.all<CheckinRecord>('checkins', { includeDeleted: true })
      const out = new Set<string>()
      for (const c of all) {
        if (!c.deleted && c.date === date) out.add(c.habitId)
      }
      return out
    },

    async toggle(date, habitId) {
      unwrap(parseDateKey(date))
      const all = await store.all<CheckinRecord>('checkins', { includeDeleted: true })
      const rec = all.find((c) => c.habitId === habitId && c.date === date)
      if (rec) {
        // 墓碑复活 = 再打卡；活记录 = 取消打卡（置墓碑，永不物理删除）
        // 返回"切换后是否已打卡"：rec.deleted=true（墓碑）→ 复活后已打卡 → true
        const next = { ...rec, deleted: !rec.deleted }
        await store.put<CheckinRecord>('checkins', next)
        return rec.deleted
      }
      const ts = now()
      await store.put<CheckinRecord>('checkins', {
        id: idGen.next(),
        type: 'checkin',
        habitId,
        date,
        createdAt: ts,
        updatedAt: ts,
        deleted: false,
      })
      return true
    },
  }

  // v8.29 纪念日勾选（与 checkins 同模式：date + annivId 唯一，墓碑制）
  const annivChecks: AnnivCheckRepo = {
    async doneOn(date) {
      unwrap(parseDateKey(date))
      const all = await store.all<AnnivCheckRecord>('annivchecks', { includeDeleted: true })
      const out = new Set<string>()
      for (const c of all) {
        if (!c.deleted && c.date === date) out.add(c.annivId)
      }
      return out
    },

    async toggle(date, annivId) {
      unwrap(parseDateKey(date))
      const all = await store.all<AnnivCheckRecord>('annivchecks', { includeDeleted: true })
      const rec = all.find((c) => c.annivId === annivId && c.date === date)
      if (rec) {
        const next = { ...rec, deleted: !rec.deleted }
        await store.put<AnnivCheckRecord>('annivchecks', next)
        return rec.deleted
      }
      const ts = now()
      await store.put<AnnivCheckRecord>('annivchecks', {
        id: idGen.next(),
        type: 'anniv-check',
        annivId,
        date,
        createdAt: ts,
        updatedAt: ts,
        deleted: false,
      })
      return true
    },
  }

  const settings: SettingRepo = {
    get: (key, fallback) => store.getSetting(key, fallback),
    set: (key, value) => store.putSetting(key, value),
  }

  // v8.42 复盘：每日一条，upsert 覆盖写
  const reviews: ReviewRepo = {
    async byDate(date) {
      unwrap(parseDateKey(date))
      const all = await store.all<ReviewRecord>('reviews', { includeDeleted: true })
      return all.find((r) => !r.deleted && r.date === date) ?? null
    },

    async upsert(date, text) {
      unwrap(parseDateKey(date))
      const t = unwrap(parseReviewText(text))
      const all = await store.all<ReviewRecord>('reviews', { includeDeleted: true })
      const existing = all.find((r) => r.date === date)
      if (existing) {
        // 墓碑复活 = 重写；活记录 = 覆盖同一条（每日一条，不产生新 id）
        return store.put<ReviewRecord>('reviews', { ...existing, text: t, deleted: false })
      }
      const ts = now()
      return store.put<ReviewRecord>('reviews', {
        id: idGen.next(),
        type: 'review',
        date,
        text: t,
        createdAt: ts,
        updatedAt: ts,
        deleted: false,
      })
    },

    async softDeleteByDate(date) {
      unwrap(parseDateKey(date))
      const all = await store.all<ReviewRecord>('reviews', { includeDeleted: true })
      const rec = all.find((r) => r.date === date)
      if (rec) await store.put<ReviewRecord>('reviews', { ...rec, deleted: true })
    },

    all: () => store.all<ReviewRecord>('reviews'),
  }

  return { todos, notes, expenses, anniversaries, annivChecks, categories, goals, stages, subtasks, folders, habits, checkins, reviews, settings }
}

/** 便捷入口：从 store 里读金额时用，避免 UI 层出现 /100（ADR-0003） */
export function toYuan(cents: number): number {
  return cents / 100
}

/** 便捷入口：元字符串 → 分。UI 的输入框直接调这个，不要自己乘 100 */
export const toCents = (raw: string): ParseResult<number> => parseAmount(raw)
