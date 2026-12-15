/**
 * 应用层状态机（Zustand vanilla store；React 绑定见 context.ts）。
 *
 * 职责（SPEC §3 / ADR-0005 v6，**v7 修订**）：
 *  - **视图（今天/周/月）与选中日期的单一真相**：v7 起「日视图」并入「今天」——
 *    今天标签恒显示今天；其他日子的日详情只能从周/月点格子进入（selected 跟随格子）
 *  - **一层来源栈**：手机从周/月点格子进日详情时记住 {view, date, scrollTop}，
 *    返回时精确还原——不得把人扔回今天（原型 v5.1 sheet 事故的 v6 变形防线）
 *  - **history 协作**：进日详情 push 一条；周/月翻页**绝不 push**（否则按一次返回
 *    只退一页，永远退不出当前视图）；popstate → back()
 *  - 所有写操作走 repo，成功后 refresh() 重新加载当前视图的聚合数据
 *
 * ⚠️ 本文件在**纯 Node 测试环境**里也会被 import：所有 window/history/matchMedia
 *    访问都必须typeof 守卫或注入（isNarrow 可注入正是为此）。
 */
import { createStore, type StoreApi } from 'zustand'
import {
  addDays,
  addMonths,
  formatMoney,
  isDayCellError,
  formatMergeStats,
  mergeBackup,
  monthKeys,
  monthOf,
  parseBackup,
  rangeKeys,
  renderRangeMd,
  serializeBackup,
  startOfWeek,
  today as todayKey,
  weekKeys,
  shiftCursor,
  sortHabits,
  planPinnedTodos,
  planStaleSubtaskTodos,
  planSubtaskTodoDedupe,
  type AnniversaryInput,
  type AnniversaryRecord,
  type BackupFile,
  type CategoryRecord,
  type DateKey,
  type DayAggregate,
  type DayDetail,
  type GoalRecord,
  type GoalSummary,
  type FolderSummary,
  type HabitDay,
  type HabitFreq,
  type HabitRecord,
  type MonthSummary,
  type NoteRecord,
  type ProgressField,
  type ReportAiResult,
  type ReportData,
  type ReportKind,
  type ReviewRecord,
  type StageInput,
  type StageRecord,
  type SubtaskInput,
  type SubtaskRecord,
  type TodoRecord,
  type WeekDay,
  type WeekTotal,
  type SyncEngine,
  type SyncStatus,
  type GiteeConfig,
} from '@core'
import type { CoreBundle } from './bootstrap'
import { buildTransport, readSyncConfig, writeSyncConfig } from './sync'
import { buildCloudTransport } from './cloudSync'

export type View = 'day' | 'week' | 'month' | 'goals' | 'notes'

/** v9.2 AI 智能导入：后端 /ai/import 返回的结构化结果（前端预览/编辑后确认） */
export interface AiImportResult {
  todos: Array<{
    text: string
    date: string
    deadline?: string | null
    time?: string | null
    timeType?: 'due' | 'at' | null
  }>
  habits: Array<{ name: string; freq: { kind: 'daily' } | { kind: 'weekly'; weekdays: number[] } }>
  notes: Array<{ text: string }>
  goals: Array<{ title: string; note: string }>
}
/** v6.1：内联表单是唯一录入入口，同一时刻最多展开一个 */
export type FormKind = 'todo' | 'cost' | 'note'

export interface SourceState {
  /** v8.13：'notes' = 从想法 tab 列表点条目进入日视图的来源（返回回想法列表） */
  view: 'week' | 'month' | 'notes'
  selected: DateKey
  scrollTop: number
  /** v8.13：想法列表页码（source.view === 'notes' 时返回还原） */
  notesPage?: number
}

export interface ToastState {
  msg: string
  /** 每次 +1，让相同文案也能重新触发 Toast 的动画/计时 */
  seq: number
  /** v9.46 带操作按钮的 toast（删除撤销用）；无按钮 = 普通 1.9s toast */
  action?: { label: string; onClick: () => void }
}

/** v9.46 删除子任务的撤销快照（单条，后一次覆盖前一次） */
export interface SubtaskDeleteSnapshot {
  subtask: SubtaskRecord
  /** 删除前在同组（阶段/不分阶段）里的顺序位置 */
  index: number
  goalTitle: string
  /** 删除前今天对应的待办（如有） */
  todayTodo: TodoRecord | null
  /** 删除前今天是否已打卡 */
  workedToday: boolean
}

/** v9.46 删除阶段的撤销快照 */
export interface StageDeleteSnapshot {
  stage: StageRecord
  /** 删除前在阶段列表里的位置 */
  index: number
  /** 被迁入不分阶段的子任务（含删除前 stageId） */
  moved: SubtaskRecord[]
  /** 删除时接任当前阶段的阶段 id（无接任 = null） */
  nextCurrentId: string | null
}

/** v8.19：dayCache 条目 = 聚合结果 + 聚合时的数据版本（dataVer）。ver < 当前 dataVer 视为过期 */
export interface DayCacheEntry {
  detail: DayDetail
  ver: number
}

/** v8.34：weekCache 条目（同 dayCache 机制：dataVer 过期即骨架）。key = startOfWeek 归一的周锚点 */
export interface WeekCacheEntry {
  detail: { days: WeekDay[]; total: WeekTotal }
  ver: number
}

/** v8.34：monthCache 条目（同 dayCache 机制）。key = MonthKey（'YYYY-MM'） */
export interface MonthCacheEntry {
  detail: { days: DayAggregate[]; summary: MonthSummary }
  ver: number
}

export interface AppState {
  today: DateKey
  view: View
  selected: DateKey
  source: SourceState | null
  /** 有一条自己 push 且尚未弹掉的 history 条目 */
  historyPushed: boolean
  /** 返回来源视图后要还原的滚动位置；由 Week/MonthView 挂载时消费一次 */
  restoreScrollTo: number | null

  detail: DayDetail | null
  /** v8.36：detail 对应的日期（refresh 写入）。换日瞬间 detail 仍是旧日的 → DayFull 中间屏
   *  只在 detailDate === k 时才兜底 detail，杜绝「标题新日、内容旧日」的落地闪动 */
  detailDate: DateKey | null
  /** v8.12 日视图滑动翻页：相邻日 detail 内存缓存（key=DateKey；滑动轨道三页同屏渲染的数据源）。
   * 只存内存不持久化；selected 的条目由 refresh 权威写入，相邻条目由 prefetchDay 填充。
   * v8.19：条目携带聚合时的 dataVer——任何写操作/同步后 dataVer 递增，旧条目 ver < dataVer 视为
   * 过期，滑动途中不显示（显示骨架），等 prefetchDay 重新聚合后再显示，杜绝"途中旧数据、松手跳变"。 */
  dayCache: ReadonlyMap<DateKey, DayCacheEntry>
  /** v8.34 周视图滑动翻页：相邻周聚合内存缓存（key = startOfWeek 归一周锚点）。
   *  与 dayCache 同机制：只存内存、条目带 dataVer、过期不显示（骨架），由 prefetchWeek 重新聚合。 */
  weekCache: ReadonlyMap<string, WeekCacheEntry>
  /** v8.34 月视图滑动翻页：相邻月聚合内存缓存（key = MonthKey）。机制同上 */
  monthCache: ReadonlyMap<string, MonthCacheEntry>
  /** v8.19 数据版本：写操作/同步成功后 +1，用于判定 dayCache 条目是否过期 */
  dataVer: number
  week: { days: WeekDay[]; total: WeekTotal } | null
  month: { days: DayAggregate[]; summary: MonthSummary } | null
  cats: CategoryRecord[]
  /** v7.5：纪念日设置页列表（打开页面时加载，刷新随 CRUD） */
  annivList: AnniversaryRecord[]
  /** v7.9：目标列表（目标 tab 数据源） */
  goalList: GoalSummary[]
  /** v9.14：目标文件夹列表（chips/分组/移动目标用；收藏置顶） */
  folderList: FolderSummary[]
  /** v7.9：打开中的目标详情（null = 目标列表页）。v8.5 加 subtasks（阶段/子任务双视图） */
  goalDetail: { goal: GoalRecord; stages: StageRecord[]; subtasks: SubtaskRecord[] } | null
  /**
   * v9.66 从「今日/周视图的目标推进」跳进目标详情时记住来路：
   * 详情点返回回到原视图与日期，而不是落到目标列表。
   */
  goalReturn: { view: View; selected: DateKey } | null
  /** v8.0：今日习惯（selected 日该做的习惯 + 打卡状态） */
  habitDay: HabitDay | null
  /** v8.0：习惯设置页列表（全部活习惯，含暂停的） */
  habitList: HabitRecord[]
  /** v8.13：想法 tab 数据源（全量活想法，时间倒序；分组/分页在 NotesView 做） */
  notesList: NoteRecord[]
  /** v8.13：想法列表页码（1 起；切走 tab 重置为 1，从日视图返回还原） */
  notesPage: number
  /** v8.42：回顾页当前列表（想法 / 复盘 / 报告）；切走 tab 重置为 'notes' */
  reviewTab: 'notes' | 'reviews' | 'report'
  /** v8.42：复盘列表数据源（全量活复盘，日期倒序） */
  reviewsList: ReviewRecord[]
  /** v8.42：复盘列表页码（1 起，切走 tab 重置） */
  reviewPage: number
  /** v9.10 报告：周/月切换（默认周） */
  reportKind: ReportKind
  /** v9.10 报告：当前光标（周 = 周一锚点；月 = 自然月） */
  reportCursor: DateKey
  /** v9.10 报告数据（数字主体，纯本地免费） */
  report: ReportData | null
  reportLoading: boolean
  /** v9.10 AI 深度复盘（会员专属） */
  reportAi: ReportAiResult | null
  reportAiLoading: boolean
  reportAiError: string | null

  /** IndexedDB 不可用（PRD E1）：数据不持久，UI 顶部红色横幅 */
  degraded: boolean
  /** 农历加载失败（PRD E4）：v0 暂不单独提示，标签自动留空 */
  lunarFailed: boolean
  loading: boolean
  toast: ToastState | null

  /** v7.5：夜间模式。手动开关（不跟随系统），持久化在 localStorage */
  theme: 'light' | 'dark'
  /** v7.5：纪念日设置页是否打开（全屏覆盖层） */
  annivOpen: boolean
  /** v9.2：AI 智能导入全屏弹层是否打开 */
  aiOpen: boolean
  /** v9.2：AI 导入今日剩余次数（-1=未知/未登录，面板据此展示与禁用） */
  aiRemaining: number
  /** v8.0：习惯设置页是否打开（全屏覆盖层，菜单「习惯设置」进入） */
  habitsOpen: boolean
  /** v8.1：同步设置页是否打开（全屏覆盖层，菜单「同步设置」进入） */
  syncOpen: boolean
  /** v8.3：使用手册页是否打开（全屏覆盖层，菜单「使用手册」进入；v8.6 更名） */
  shareOpen: boolean
  /** v8.4：版本更新页是否打开（全屏覆盖层，菜单「版本更新」进入） */
  changelogOpen: boolean
  /** v8.62：设置页是否打开（全屏覆盖层，菜单「设置」进入；后续用户偏好开关都放这里） */
  settingsOpen: boolean
  /** v9.3：通知设置页是否打开（全屏覆盖层，偏好设置 → 通知设置进入） */
  notificationSettingsOpen: boolean
  /** v9.5：账号与同步页是否打开（全屏覆盖层，主菜单「账号与同步」进入） */
  accountOpen: boolean
  /** v9.20：会员购买说明页是否打开（全屏覆盖层，账号页会员卡「获取兑换码·前往购买」进入） */
  purchaseOpen: boolean
  /** v8.62：周视图显示习惯（默认关 = v8.41 现状；开则每日行列出习惯名+打卡态） */
  weekViewHabits: boolean

  /** v9.65：今日视图模块显隐（默认全显；关掉后该模块不渲染，偏好设置里可再打开） */
  showTodo: boolean
  showProgress: boolean
  showHabits: boolean
  showNotes: boolean
  showReview: boolean
  /** v9.3：早间日报通知开关与档位（'HH:mm'，null=未设置） */
  pushMorningEnabled: boolean
  pushMorningTime: string | null
  /** v9.3：晚间日报通知开关与档位（'HH:mm'，null=未设置） */
  pushEveningEnabled: boolean
  pushEveningTime: string | null
  /** v9.12：周日周报（会员项）开关与档位（'HH:mm'，null=未设置 → 跟随晚间日报时间） */
  pushWeeklyEnabled: boolean
  pushWeeklyTime: string | null
  /** v8.63：今天已「加入今日待办」的子任务 id（子任务行按钮两态 + 防重复判定） */
  subtaskTodayIds: string[]
  /** v8.22：首次使用引导是否打开（仅首次启动自动弹出；可从使用手册重看） */
  onboardingOpen: boolean
  /** v8.1：同步引擎最近状态（设置页展示；null = 未创建引擎） */
  syncStatus: SyncStatus | null
  /** v8.1：当前已保存的同步配置（打开设置页时读入） */
  syncConfig: GiteeConfig | null

  edit: FormKind | null
  /** 请求聚焦当前表单并 scrollIntoView；DayView 渲染后消费一次 */
  wantFocus: boolean
  /** 已点「忽略」顺延横幅的日期（会话级） */
  rollDismissed: Record<string, true>
  /** 上次记支出选的分类（S5，会话级）——v7.6 录入不再选分类，字段保留待将来恢复 */
  lastCatId: string | null

  // ---- actions ----
  init(): Promise<void>
  refresh(): Promise<void>
  setView(v: View): void
  gotoToday(): void
  /** 翻页：周 ±7 天 / 月 ±1 月（US-09）。**日视图 no-op**——v7 起今天视图不翻日 */
  shift(dir: 1 | -1): void
  /** v8.11 日视图滑动翻页：±1 天（D19 修订——日视图现在可翻日，顶栏按钮仍隐藏，仅触摸手势） */
  shiftDay(dir: 1 | -1): void
  /** v8.12 日视图滑动翻页：预取某日 detail 入 dayCache（命中直接返回；未命中聚合写入）。手势/换日预取相邻日用 */
  prefetchDay(k: DateKey): Promise<void>
  /** v8.34 周视图滑动翻页：预取某周聚合入 weekCache（入参为该周内任意日期锚点，按 startOfWeek 归一 key） */
  prefetchWeek(k: DateKey): Promise<void>
  /** v8.34 月视图滑动翻页：预取某月聚合入 monthCache（入参为该月内任意日期，按 monthOf 归一 key） */
  prefetchMonth(k: DateKey): Promise<void>
  /** 点周/月的格子。窄屏跳进日视图并记来源；宽屏只切换右栏 */
  selectFromCalendar(k: DateKey, scrollTop?: number): void
  /** v8.13 想法 tab：点条目跳进该日日视图。窄屏记来源（返回回想法列表+页码+滚动位）；宽屏直接切日视图 */
  openDayFromNotes(k: DateKey, scrollTop?: number): void
  /** v8.13 想法列表翻页（NotesView 分页控件调用） */
  setNotesPage(p: number): void
  /** v8.24 想法收藏：切换星标（pinned），刷新列表并保持收藏置顶 */
  toggleNotePinned(id: string): Promise<void>
  /** v8.42 回顾页 [想法|复盘] 切换 */
  setReviewTab(tab: 'notes' | 'reviews' | 'report'): void
  /** v9.2 AI 智能导入：弹层开关 */
  setAiOpen(open: boolean): void
  /** v9.10 报告：切换周/月（自动重算报告） */
  setReportKind(kind: ReportKind): void
  /** v9.10 报告：前后翻（周 ±7 天、月 ±1 月） */
  shiftReport(delta: number): Promise<void>
  /** v9.10 报告：重算（数据源 aggregates.buildReport；纯本地免费） */
  loadReport(): Promise<void>
  /** v9.10 报告：写入 AI 复盘结果（由 ReportView 调 cloudbase.aiReview 后落 store） */
  setReportAi(ai: ReportAiResult | null, error?: string | null): void
  /** v9.2 AI 智能导入：记录今日剩余次数（-1=未知） */
  setAiRemaining(n: number): void
  /** v9.2 AI 导入确认写入：按结构化结果落库（支持任意日期），返回成功条数 */
  aiImportItems(items: AiImportResult): Promise<{ ok: boolean; count: number; error?: string }>
  /** v8.42 复盘列表翻页 */
  setReviewPage(p: number): void
  /** v8.42 写当日复盘（每日一条，upsert 覆盖） */
  createReview(text: string): Promise<boolean>
  /** v8.42 就地编辑当日复盘（覆盖写） */
  updateReviewText(text: string): Promise<boolean>
  /** v8.42 清空当日复盘 */
  deleteReview(): Promise<void>
  /** 返回来源视图。没有来源时返回 false（Esc 等路径靠它判断有没有事发生） */
  back(): boolean
  onPopstate(): void
  openForm(f: FormKind): void
  closeForm(): void
  consumeFocus(): void
  consumeRestoreScroll(): void
  /** v9.2.2 第 3 参 time：具体时间（可选，'HH:mm'）；v9.2.3 第 4 参 timeType：'due'|'at'（可选） */
  createTodo(text: string, deadline?: string, time?: string, timeType?: 'due' | 'at'): Promise<boolean>
  toggleTodo(id: string): Promise<void>
  /** 就地编辑待办文字（v7 / US-13 / 原 C3）。失败返回 false 并 toast core 文案 */
  updateTodoText(id: string, text: string): Promise<boolean>
  /** v8.53 设/清待办截止日（null = 清除，变回普通待办）；非法日期由 repo 校验 */
  updateTodoDeadline(id: string, deadline: string | null): Promise<boolean>
  /** v9.2.2 设/清待办具体时间（null = 清除）；v9.2.3 可同时设 timeType（null = 清除）；非法格式由 repo 校验 */
  updateTodoTime(id: string, time: string | null, timeType?: 'due' | 'at' | null): Promise<boolean>
  deleteTodo(id: string): Promise<void>
  createNote(text: string): Promise<boolean>
  /** 就地编辑想法正文（v7 / US-13 / 原 C3） */
  updateNoteText(id: string, text: string): Promise<boolean>
  deleteNote(id: string): Promise<void>
  createExpense(cents: number, catId: string, note: string): Promise<boolean>
  deleteExpense(id: string): Promise<void>
  rollOver(): Promise<void>
  dismissRoll(): void
  showToast(msg: string, action?: { label: string; onClick: () => void }): void
  clearToast(): void

  // ---- v7.5：菜单 / 主题 / 备份 / 纪念日 ----
  setTheme(t: 'light' | 'dark'): void
  /** 加载纪念日列表（设置页打开/CRUD 后调用） */
  refreshAnniv(): Promise<void>
  openAnniv(): void
  closeAnniv(): void
  /** 导出整库 JSON 备份（PRD M14）。浏览器里触发下载 */
  exportBackup(): Promise<boolean>
  /** 从 JSON 备份**合并**导入（PRD M15，v7.5 用户口径：按 id 去重，不覆盖本地） */
  importBackup(file: { name?: string; text(): Promise<string> }): Promise<boolean>
  /** v9 云同步：导出整库快照对象（不触发下载，供上传到云端） */
  exportSnapshotObject(): Promise<BackupFile | null>
  /** v9 云同步：用云端快照对象**合并**恢复到本地（同 importBackup 语义，不覆盖本地新数据） */
  restoreSnapshot(file: BackupFile): Promise<boolean>
  /** 一键导出 Markdown：kind='week' 本周 / 'month' 本月 */
  exportMd(kind: 'week' | 'month'): Promise<boolean>
  createAnniversary(input: AnniversaryInput): Promise<boolean>
  updateAnniversary(id: string, patch: Partial<AnniversaryInput>): Promise<boolean>
  deleteAnniversary(id: string): Promise<boolean>

  // ---- v7.9：阶段目标（底部 tab「目标」） ----
  /** 目标列表（目标 tab 打开/切换/写操作后刷新） */
  refreshGoals(): Promise<void>
  /** 进入目标详情：加载目标 + 其全部阶段 */
  openGoal(id: string): Promise<void>
  /** v9.66 从今日/周视图的推进模块进入：返回时回到原视图；不传 id 则进目标列表挑子任务 */
  openGoalFromProgress(id?: string): Promise<void>
  closeGoal(): void
  createGoal(title: string, note: string, folderId?: string | null): Promise<boolean>
  updateGoal(id: string, patch: { title?: string; note?: string; progress?: ProgressField | undefined; folderId?: string | null }): Promise<boolean>
  /** v9.46 设/改目标时间范围（任一侧可空；两侧都空也会落库并提示留空） */
  updateGoalRange(id: string, startOn: DateKey | null, endOn: DateKey | null): Promise<boolean>
  /** v9.46 清除目标时间范围（两键写 null） */
  clearGoalRange(id: string): Promise<boolean>
  /** v9.40/v8.88 重命名已存在的目标（只改显示标题，阶段/子任务/进度都不动；上限与新建同口径 50 字） */
  renameGoal(id: string, title: string): Promise<boolean>
  /** 目标整体完成/取消完成（完成的目标沉底到「已完成」列表） */
  setGoalDone(id: string, done: boolean): Promise<boolean>
  /** v8.43 目标收藏/取消收藏（列表置顶；仅目标列表页操作） */
  toggleGoalFavorite(id: string): Promise<void>
  /** 删目标（连带其全部阶段，repo 维护） */
  deleteGoal(id: string): Promise<boolean>
  // ---- v9.14：目标文件夹（创建/删除/收藏/折叠；不嵌套；删夹不删目标） ----
  refreshFolders(): Promise<void>
  createFolder(name: string): Promise<boolean>
  /** v8.87 重命名已存在的文件夹（名称校验与新建同口径：必填、≤12 字） */
  renameFolder(id: string, name: string): Promise<boolean>
  deleteFolder(id: string): Promise<boolean>
  toggleFolderFavorite(id: string): Promise<boolean>
  setFolderCollapsed(id: string, collapsed: boolean): Promise<boolean>
  /** 移动目标到文件夹：folderId null = 移出到未分类 */
  moveGoalToFolder(goalId: string, folderId: string | null): Promise<boolean>
  createStage(input: StageInput): Promise<boolean>
  updateStage(id: string, patch: Partial<Omit<StageInput, 'goalId' | 'pct'>> & { pct?: number | null }): Promise<boolean>
  /** v9.46 阶段改名（成功提示「阶段名已更新」） */
  renameStage(id: string, title: string): Promise<boolean>
  /** 设为当前（同目标互斥） */
  setCurrentStage(id: string): Promise<boolean>
  setStageDone(id: string, done: boolean): Promise<boolean>
  /** v9.49 已完成阶段补一条：子任务留在原阶段，阶段重开为当前，并记录被打断阶段的回跳目标 */
  addSupplementToStage(stageId: string, title: string): Promise<boolean>
  deleteStage(id: string): Promise<boolean>
  /** v9.46 删除阶段：子任务迁入不分阶段、当前阶段交接；返回撤销快照 */
  deleteStageCascade(id: string): Promise<StageDeleteSnapshot | null>
  /** v9.46 撤销删除阶段：恢复阶段、迁出子任务挂回、当前标记还原 */
  restoreStageCascade(snapshot: StageDeleteSnapshot): Promise<boolean>
  // ---- v8.5：子任务（阶段/子任务双视图） ----
  createSubtask(input: SubtaskInput): Promise<boolean>
  updateSubtask(id: string, patch: { title?: string; desc?: string; progress?: ProgressField | undefined }): Promise<boolean>
  setSubtaskDone(id: string, done: boolean): Promise<boolean>
  /** v9.46 勾选子任务 = 完成 + 今天打卡（单一事务语义，禁止拆两次调用；v9.57 起不再写复盘） */
  setSubtaskDoneWithToday(id: string, done: boolean): Promise<boolean>
  deleteSubtask(id: string): Promise<boolean>
  /** v9.46 删除子任务：同事务移除今日待办、撤销当天打卡；返回撤销快照 */
  deleteSubtaskCascade(id: string): Promise<SubtaskDeleteSnapshot | null>
  /** v9.46 撤销删除子任务：恢复记录、今日待办与当天打卡 */
  restoreSubtaskCascade(snapshot: SubtaskDeleteSnapshot): Promise<boolean>
  /** v8.45 子任务打卡切换（只记录今天；v9.57 起不再写复盘，取消时清理旧自动句） */
  toggleSubtaskWork(id: string): Promise<boolean>
  /**
   * v8.108 目标的子任务「每天推进」：pin 一次，此后每天自动出现在今日视图
   * （每天首次打开当天视图时按 subtaskId 幂等补建当天待办行；不回填历史）。
   */
  pinSubtaskToDaily(subtaskId: string): Promise<boolean>
  /** v8.108 移出每日推进：取消 pin + 撤掉今天的待办行（历史打卡记录保留） */
  unpinSubtaskFromDaily(subtaskId: string): Promise<void>

  // ---- v8.0：习惯（今日视图区块 + 菜单「习惯设置」） ----
  /** 刷新习惯设置页列表（打开/CRUD 后调用） */
  refreshHabits(): Promise<void>
  openHabits(): void
  closeHabits(): void
  createHabit(input: { name: string; freq: HabitFreq }): Promise<boolean>
  updateHabit(id: string, patch: Partial<{ name: string; freq: HabitFreq; paused: boolean }>): Promise<boolean>
  /** v9.23 拖拽换序：按新顺序写入 order（0 起），全量刷一次 */
  reorderHabits(ids: string[]): Promise<boolean>
  deleteHabit(id: string): Promise<boolean>
  /** 打卡/取消（纯勾选）；成功后刷新今日习惯 */
  toggleHabit(date: DateKey, habitId: string): Promise<void>
  /** v8.29 纪念日勾选（当作待办勾掉/取消）；成功后刷新当日 detail */
  toggleAnnivDone(date: DateKey, annivId: string): Promise<void>

  // ---- v8.1：坚果云同步 ----
  openSync(): void
  closeSync(): void
  openAccount(): void
  closeAccount(): void
  /** v9.20：打开/关闭会员购买说明页（爱发电购买闭环） */
  openPurchase(): void
  closePurchase(): void
  /** 保存同步配置（localStorage + 引擎重建 + 立即同步一次） */
  saveSyncConfig(cfg: GiteeConfig): Promise<boolean>
  /** v9：启用/停用 CloudBase 云同步（登录=启用 CloudBase 传输层，优先于 Gitee；登出=回落到 Gitee 配置或停用） */
  setCloudSyncEnabled(enabled: boolean): void
  /** 手动「立即同步」（pull + push） */
  syncNow(): Promise<boolean>

  // ---- v8.3：分享与手册（v8.6 更名「使用手册」） ----
  openShare(): void
  closeShare(): void

  // ---- v8.4：版本更新 ----
  openChangelog(): void
  closeChangelog(): void

  // ---- v8.62：设置（用户偏好开关容器） ----
  openSettings(): void
  closeSettings(): void
  /** v9.3：通知设置页（独立全屏覆盖层） */
  openNotificationSettings(): void
  closeNotificationSettings(): void
  /** 周视图显示习惯（默认关）：写入 setting + 更新状态，周视图按此渲染 */
  setWeekViewHabits(on: boolean): Promise<void>
  /** v9.65：今日视图模块显隐（写 settings + 即时生效；日视图与空态判断共用） */
  setSectionVisible(key: 'todo' | 'progress' | 'habits' | 'notes' | 'review', on: boolean): Promise<void>
  /** v9.3：保存早/晚通知偏好到本地（写 settings + 更新状态；云端上报由设置页完成） */
  setPushPrefs(prefs: {
    morning?: { enabled?: boolean; time?: string | null }
    evening?: { enabled?: boolean; time?: string | null }
  }): Promise<void>

  // ---- v8.22：首次使用引导 ----
  openOnboarding(): void
  /** 关闭引导并写入本地标记（跳过 / 开始使用都会走到这里，之后不再自动弹出） */
  closeOnboarding(): void
}

export interface AppStoreOptions {
  /** 注入的"今天"（测试用固定值）；缺省用真实时钟 */
  today?: DateKey
  /** 窄屏判定（< 900px）。缺省用 matchMedia；测试注入固定值 */
  isNarrow?: () => boolean
  /** v8.1：同步引擎（main.tsx 创建后传入；测试可不传） */
  sync?: SyncEngine | null
  /** v8.1：engine.onStatus 的注入点（engine 先于 store 创建，经闭包 sink 接上） */
  onSyncStatus?: (fn: (s: SyncStatus) => void) => void
}

/** 断点与 CSS 一致（ADR-0005：布局归 CSS 媒体查询，这里只用于**导航行为**分叉） */
export const defaultIsNarrow = (): boolean => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(max-width: 899.98px)').matches
}

const errMsg = (e: unknown): string =>
  isDayCellError(e) ? e.message : '操作失败，请重试'

// ---------------------------------------------------------------------------
// v7.5：夜间模式（手动开关，localStorage 持久化，不跟随系统）
// ---------------------------------------------------------------------------

const THEME_KEY = 'daycell-theme'

/** v8.22：首次引导标记（仅首次自动弹出；关闭/跳过即写入，之后可从使用手册重看） */
const ONBOARDING_KEY = 'daycell-onboarding-v1'

/** 是否已看过首次引导（本地标记，多端各自独立——引导属于设备级 UI，不参与数据同步） */
export const readOnboardingSeen = (): boolean =>
  typeof localStorage !== 'undefined' && localStorage.getItem(ONBOARDING_KEY) === '1'

export const readTheme = (): 'light' | 'dark' => {
  if (typeof localStorage !== 'undefined' && localStorage.getItem(THEME_KEY) === 'dark') return 'dark'
  return 'light'
}

/** 应用主题到 <html data-theme> 与 theme-color meta（splash 与 PWA 状态栏同步） */
export function applyTheme(t: 'light' | 'dark'): void {
  if (typeof document === 'undefined') return
  document.documentElement.dataset.theme = t
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', t === 'dark' ? '#141518' : '#FFFFFF')
}

const downloadText = (filename: string, text: string, mime: string): void => {
  if (typeof document === 'undefined') return // Node 测试环境不真下载
  const blob = new Blob([text], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

export function createAppStore(
  bundle: CoreBundle,
  opts: AppStoreOptions = {},
): StoreApi<AppState> {
  const { repos, aggregates } = bundle
  const narrow = opts.isNarrow ?? defaultIsNarrow
  const syncEngine = opts.sync ?? null
  /** 并发保护：快速翻页时旧响应不得覆盖新状态 */
  let loadSeq = 0
  /** v9.66 跨天监听只挂一次 */
  let rolloverBound = false
  let toastSeq = 0

  /** v9.46 复盘自动句：按行移除；复盘变空则软删当天（v9.57 已不再写入，只留清理） */
  const removeReviewSentence = async (date: DateKey, sentence: string): Promise<void> => {
    const existing = await repos.reviews.byDate(date)
    if (!existing) return
    const kept = existing.text.split('\n').filter((l) => l !== sentence)
    if (kept.join('\n').trim() === '') await repos.reviews.softDeleteByDate(date)
    else await repos.reviews.upsert(date, kept.join('\n'))
  }

  const canHistory = (): boolean => typeof globalThis.history?.pushState === 'function'

  /**
   * v8.108 常驻推进：把「每天推进中」的子任务在 `date` 上补齐成待办行（幂等）。
   * 只在当天调用（不回填历史）；同一子任务同一天最多一条。
   * 返回是否真的补建了（调用方据此决定要不要重读当天待办）。
   */
  let pinnedLock: Promise<boolean> | null = null
  const materializePinned = (date: DateKey): Promise<boolean> => {
    // 同日并发（refresh 与写操作叠加）串成一条，避免同一子任务被建两行
    if (pinnedLock) return pinnedLock
    const run = (async () => {
      const [subtasks, goals, existing] = await Promise.all([
        repos.subtasks.all(),
        repos.goals.all(),
        repos.todos.byDate(date),
      ])
      // v9.69 先收敛同一子任务当天的重复待办：以 workDates 的当天打卡态为准，
      // 保留一条、其余软删；重复条若 done 与真值相反则翻正保留条。
      const doneBySubtask = new Map(
        subtasks
          .filter((s) => !s.deleted)
          .map((s) => [s.id, Array.isArray(s.workDates) && s.workDates.includes(date)]),
      )
      let changed = false
      for (const plan of planSubtaskTodoDedupe(existing, doneBySubtask)) {
        if (plan.toggleKeep) {
          await repos.todos.toggle(plan.keep.id, date)
          changed = true
        }
        for (const dup of plan.remove) {
          await repos.todos.softDelete(dup.id)
          changed = true
        }
      }
      // v8.121 反向收敛：先清掉当天「子任务已移出/已删」的残留行，再按最新状态补建。
      // 补建只认 pinned，移出只改 pin；两端顺序错开时会留下无主行，且会随同步扩散。
      let current = await repos.todos.byDate(date)
      const stale = planStaleSubtaskTodos(current, subtasks)
      if (stale.length > 0) {
        for (const t of stale) await repos.todos.softDelete(t.id)
        current = await repos.todos.byDate(date)
        changed = true
      }
      const drafts = planPinnedTodos(subtasks, goals, current)
      if (drafts.length === 0) return changed
      for (const d of drafts) {
        await repos.todos.create(date, d.text, undefined, undefined, d.subtaskId, d.goalTitle)
      }
      return true
    })()
    pinnedLock = run
    void run.finally(() => {
      if (pinnedLock === run) pinnedLock = null
    })
    return run
  }

  const api = createStore<AppState>()((set, get) => ({
    today: opts.today ?? todayKey(),
    view: 'day',
    selected: opts.today ?? todayKey(),
    source: null,
    historyPushed: false,
    restoreScrollTo: null,

    detail: null,
    detailDate: null,
    goalReturn: null,
    dayCache: new Map(),
    weekCache: new Map(),
    monthCache: new Map(),
    dataVer: 0,
    week: null,
    month: null,
    cats: [],
    annivList: [],
    goalList: [],
    folderList: [],
    goalDetail: null,
    habitDay: null,
    habitList: [],
    notesList: [],
    notesPage: 1,
    reviewTab: 'notes',
    reviewsList: [],
    reviewPage: 1,
    reportKind: 'week',
    reportCursor: todayKey(),
    report: null,
    reportLoading: false,
    reportAi: null,
    reportAiLoading: false,
    reportAiError: null,

    degraded: bundle.degraded,
    lunarFailed: bundle.lunarFailed,
    loading: true,
    toast: null,

    theme: readTheme(),
    annivOpen: false,
    aiOpen: false,
    aiRemaining: -1,
    habitsOpen: false,
    syncOpen: false,
    shareOpen: false,
    changelogOpen: false,
    settingsOpen: false,
    notificationSettingsOpen: false,
    accountOpen: false,
    purchaseOpen: false,
    weekViewHabits: false,
    showTodo: true,
    showProgress: true,
    showHabits: true,
    showNotes: true,
    showReview: true,
    // v9.3 通知默认：早晚都关、时间默认 08:00 / 21:00（开时若未设时间用默认档）
    pushMorningEnabled: false,
    pushMorningTime: null,
    pushEveningEnabled: false,
    pushEveningTime: null,
    // v9.12 周日周报默认关（会员项）；时间 null → 跟随晚间日报时间
    pushWeeklyEnabled: false,
    pushWeeklyTime: null,
    subtaskTodayIds: [],
    onboardingOpen: false,
    syncStatus: syncEngine?.status() ?? null,
    syncConfig: null,

    edit: null,
    wantFocus: false,
    rollDismissed: {},
    lastCatId: null,

    async init() {
      set({ loading: true })
      try {
        const cats = await repos.categories.all()
        set({ cats, lastCatId: cats[0]?.id ?? null })
      } catch (e) {
        get().showToast(errMsg(e))
      }
      // v8.62 用户偏好设置：周视图显示习惯（默认关，保持 v8.41 现状）
      const weekViewHabits = (await repos.settings.get('weekViewHabits', false)) as boolean
      set({ weekViewHabits })
      const [showTodo, showProgress, showHabits, showNotes, showReview] = await Promise.all([
        repos.settings.get('show:todo', true),
        repos.settings.get('show:progress', true),
        repos.settings.get('show:habits', true),
        repos.settings.get('show:notes', true),
        repos.settings.get('show:review', true),
      ])
      set({
        showTodo: showTodo as boolean,
        showProgress: showProgress as boolean,
        showHabits: showHabits as boolean,
        showNotes: showNotes as boolean,
        showReview: showReview as boolean,
      })
      // v9.3 通知偏好（默认全关；时间 null → 用默认档 08:00 / 21:00）
      const pushMorningEnabled = (await repos.settings.get('pushMorningEnabled', false)) as boolean
      const pushMorningTime = (await repos.settings.get('pushMorningTime', null)) as string | null
      const pushEveningEnabled = (await repos.settings.get('pushEveningEnabled', false)) as boolean
      const pushEveningTime = (await repos.settings.get('pushEveningTime', null)) as string | null
      const pushWeeklyEnabled = (await repos.settings.get('pushWeeklyEnabled', false)) as boolean
      const pushWeeklyTime = (await repos.settings.get('pushWeeklyTime', null)) as string | null
      set({ pushMorningEnabled, pushMorningTime, pushEveningEnabled, pushEveningTime, pushWeeklyEnabled, pushWeeklyTime })
      // v8.97：修复历史上提醒型 date≠deadline 的错位记录，保证报告/月周统计也用唯一归属日
      try {
        await repos.todos.normalizeReminderDates()
      } catch (e) {
        get().showToast(errMsg(e))
      }
      await get().refresh()
      // v9.66 跨天：挂着的 App / 桌面端过了零点必须自己换天，否则 pinned 永远补建不到新的一天。
      // 每分钟 + 回到前台各查一次；变了就换天、清缓存并重刷（refresh 会补齐当天的推进行）。
      if (!rolloverBound) {
        rolloverBound = true
        const syncTodayIfChanged = async (): Promise<void> => {
          const real = todayKey()
          const prev = get().today
          if (real === prev) return
          const onToday = get().selected === prev
          set({
            today: real,
            selected: onToday ? real : get().selected,
            detail: onToday ? null : get().detail,
            detailDate: onToday ? null : get().detailDate,
            dayCache: new Map(),
            weekCache: new Map(),
            monthCache: new Map(),
            dataVer: get().dataVer + 1,
          })
          await get().refresh()
        }
        setInterval(() => void syncTodayIfChanged(), 60_000)
        if (typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', () => {
            if (!document.hidden) void syncTodayIfChanged()
          })
        }
      }
    },

    async refresh() {
      const seq = ++loadSeq
      const { selected, view } = get()
      try {
        // v8.108 常驻推进：打开「今天」时先把 pinned 子任务补齐成今天的待办行（幂等，
        // 不回填历史）。补完再读今天的待办，下面两组状态才是最新快照。
        if (selected === get().today) await materializePinned(get().today)
        // v8.63 今日已「加入今日待办」的子任务（子任务行按钮两态；任何写操作后都会随 refresh 更新）
        const todayTodos = await repos.todos.byDate(get().today)
        const subtaskTodayIds = todayTodos.filter((t) => t.subtaskId).map((t) => t.subtaskId!)
        set({ subtaskTodayIds })
        // v7.9 目标视图：不加载日历聚合，只刷目标列表（goalList 是它的唯一数据源）
        // v9.14：同页加载文件夹列表（chips/分组/移动目标用）
        if (view === 'goals') {
          const [goalList, folderList] = await Promise.all([
            aggregates.goalSummaries(),
            aggregates.foldersAll(),
          ])
          if (seq !== loadSeq) return
          set({ goalList, folderList, loading: false })
          return
        }
        // v8.13 想法视图：不加载日历聚合，只刷想法列表（notesList 是它的唯一数据源）
        // v8.42：同页加复盘列表（回顾页 [想法|复盘] 切换的数据源）
        if (view === 'notes') {
          const [notesList, reviewsList] = await Promise.all([
            aggregates.notesAll(),
            aggregates.reviewsAll(),
          ])
          if (seq !== loadSeq) return
          set({ notesList, reviewsList, loading: false })
          return
        }
        // detail 恒加载（桌面分栏右栏 / 手机日视图都要）；日历数据按当前视图加载
        const [dayDetail, week, monthDays, monthSum, habitDay] = await Promise.all([
          aggregates.aggregateDayDetail(selected, { today: get().today }),
          view === 'week' ? aggregates.aggregateWeek(selected, { today: get().today }) : Promise.resolve(null),
          view === 'month' ? aggregates.aggregateMonth(selected) : Promise.resolve(null),
          view === 'month' ? aggregates.monthSummary(selected) : Promise.resolve(null),
          // v8.0：习惯按选中日显示（今天视图 = 今天该做的习惯）
          aggregates.habitDay(selected),
        ])
        if (seq !== loadSeq) return // 已有更新的加载在飞，丢弃过期结果

        // v8.12：selected 的 detail 同步写入 dayCache（轨道三页缓存数据源）。
        // v8.18：保留旧条目（相邻日由 prefetchDay 每次滑动重新聚合，永远最新；
        // 曾尝试"刷新清空只留 selected"，会抹掉并发 prefetch 结果 → 侧页闪骨架，已回退）。
        const cache = new Map(get().dayCache)
        cache.set(selected, { detail: dayDetail, ver: get().dataVer })

        // v8.34：selected 的周/月聚合同步写入缓存（轨道三页数据源；与 dayCache 同策略：保留旧条目，
        // 相邻周/月由 prefetchWeek/prefetchMonth 每次滑动重新聚合，永远最新）
        const wcache = new Map(get().weekCache)
        if (week) wcache.set(startOfWeek(selected), { detail: week, ver: get().dataVer })
        const mcache = new Map(get().monthCache)
        if (monthDays && monthSum) {
          mcache.set(monthOf(selected), { detail: { days: monthDays, summary: monthSum }, ver: get().dataVer })
        }

        const patch: Partial<AppState> = {
          detail: dayDetail,
          detailDate: selected,
          dayCache: cache,
          weekCache: wcache,
          monthCache: mcache,
          week,
          month: monthDays ? { days: monthDays, summary: monthSum! } : null,
          habitDay,
          loading: false,
        }

        set(patch)
      } catch (e) {
        if (seq !== loadSeq) return
        console.error('[refresh]', e)
        set({ loading: false })
        get().showToast(errMsg(e))
      }
    },

    setView(v) {
      const s = get()
      if (s.view === v) return
      // 主动切视图不是"返回"：清来源栈，并弹掉之前压的 history 条目（否则它会变成幽灵，
      // 下一次系统返回会被它吃掉）。popstate 到来时 source 已是 null，back() 自然无操作。
      const needPop = s.historyPushed
      // v7：日视图 = 今天。「今天」标签从任何状态按下都回到今天（D16/D19）；
      // 周/月之间切换仍然保留选中日期（D17）
      const nextSelected = v === 'day' ? s.today : s.selected
      set({
        view: v,
        selected: nextSelected,
        source: null,
        historyPushed: false,
        edit: null,
        wantFocus: false,
        // 切回目标 tab 一律回列表（详情页不跨 tab 保持）
        goalDetail: v === 'goals' ? null : s.goalDetail,
        goalReturn: null,
        // v8.13：切走想法 tab 再回来，列表回到第 1 页
        notesPage: 1,
        // v8.42：回顾页内列表与页码也随 tab 重置
        reviewTab: 'notes',
        reviewPage: 1,
      })
      if (needPop && canHistory()) history.back()
      void get().refresh()
    },

    gotoToday() {
      const s = get()
      if (s.selected === s.today) return
      set({ selected: s.today, edit: null, wantFocus: false })
      void get().prefetchDay(s.today) // v8.36：同 selectFromCalendar
      void get().refresh()
    },

    shift(dir) {
      const s = get()
      // v7：今天视图不翻日（D19）——补记其他日子走周/月点格子。
      // 顶栏的翻页按钮在日视图下由 CSS 隐藏，这里是行为层的同一事实。
      // v7.9：目标视图无日期语义，翻页同样 no-op。v8.13：想法视图同（列表页无日期语义）。
      if (s.view === 'day' || s.view === 'goals' || s.view === 'notes') return
      const next = s.view === 'week' ? addDays(s.selected, dir * 7) : addMonths(s.selected, dir)
      if (next === s.selected) return
      set({ selected: next, edit: null, wantFocus: false })
      void get().refresh()
    },

    shiftDay(dir) {
      const s = get()
      if (s.view !== 'day') return
      const next = addDays(s.selected, dir)
      if (next === s.selected) return
      set({ selected: next, edit: null, wantFocus: false })
      void get().refresh()
    },

    async prefetchDay(k) {
      // v8.18：总是重新聚合（去掉 v8.12 的"命中缓存即返回"）——缓存可能陈旧（用户在其它
      // 视图/设备改过数据），滑动途中侧页显示旧数据、松手刷成最新 → 内容跳变。
      // 本地聚合 ~20ms，touchstart/翻页时后台执行，滑动途中即就绪；每次滑动聚合 1~2 次无感。
      // 无清空竞态：refresh 只写 selected，prefetch 写相邻日，各自 key 互不覆盖。
      const d = await aggregates.aggregateDayDetail(k, { today: get().today })
      set({ dayCache: new Map(get().dayCache).set(k, { detail: d, ver: get().dataVer }) })
    },

    async prefetchWeek(k) {
      // v8.34：周视图滑动预取。总是重新聚合（同 prefetchDay 的 v8.18 理由：缓存可能陈旧）。
      // key 归一 startOfWeek（周一起始，与 store 换周/聚合口径一致），入参为该周内任意日期。
      const d = await aggregates.aggregateWeek(k, { today: get().today })
      set({ weekCache: new Map(get().weekCache).set(startOfWeek(k), { detail: d, ver: get().dataVer }) })
    },

    async prefetchMonth(k) {
      // v8.34：月视图滑动预取。key 归一 monthOf（'YYYY-MM'）
      const [days, sum] = await Promise.all([aggregates.aggregateMonth(k), aggregates.monthSummary(k)])
      set({
        monthCache: new Map(get().monthCache).set(monthOf(k), {
          detail: { days, summary: sum },
          ver: get().dataVer,
        }),
      })
    },

    selectFromCalendar(k, scrollTop = 0) {
      const s = get()
      if (narrow() && s.view !== 'day') {
        // 手机：跳进全屏日视图并记住来源（ADR-0005 v6 硬约束）
        if (canHistory()) history.pushState({ daycell: 'day' }, '')
        set({
          source: { view: s.view as 'week' | 'month', selected: s.selected, scrollTop },
          selected: k,
          view: 'day',
          historyPushed: true,
          edit: null,
          wantFocus: false,
        })
      } else {
        // 桌面分栏：只切换右栏内容，不打断日历
        if (k === s.selected) return
        set({ selected: k, edit: null, wantFocus: false })
      }
      // v8.36：换日即预取目标日 detail 进 dayCache（fire-and-forget），中间屏尽早命中缓存，
      // 避免 refresh 完成前兜底旧 detail（detailDate 不匹配已改走骨架）的落地闪动
      void get().prefetchDay(k)
      void get().refresh()
    },

    /**
     * v8.13 想法 tab：点条目跳进该日日视图（编辑/删除在日视图做）。
     * 窄屏：记来源（view='notes' + 页码 + 滚动位），返回精确还原；宽屏：直接切到该日日视图。
     */
    openDayFromNotes(k, scrollTop = 0) {
      const s = get()
      if (narrow()) {
        if (canHistory()) history.pushState({ daycell: 'day' }, '')
        set({
          source: {
            view: 'notes',
            selected: s.selected,
            scrollTop,
            notesPage: s.notesPage,
          },
          selected: k,
          view: 'day',
          historyPushed: true,
          edit: null,
          wantFocus: false,
        })
      } else {
        if (s.view === 'day' && k === s.selected) return
        set({ selected: k, view: 'day', edit: null, wantFocus: false })
      }
      void get().prefetchDay(k) // v8.36：同 selectFromCalendar
      void get().refresh()
    },

    setNotesPage(p) {
      if (get().notesPage === p) return
      set({ notesPage: p })
    },

    async toggleNotePinned(id) {
      try {
        const n = get().notesList.find((x) => x.id === id)
        if (!n) return
        await repos.notes.setPinned(id, !n.pinned)
        set({ dataVer: get().dataVer + 1 })
        const notesList = await aggregates.notesAll()
        set({ notesList })
        get().showToast(n.pinned ? '已取消收藏' : '已收藏')
      } catch (e) {
        get().showToast(errMsg(e))
      }
    },

    back() {
      const s = get()
      if (!s.source) return false
      const src = s.source
      const needPop = s.historyPushed
      set({
        source: null,
        view: src.view,
        selected: src.selected,
        historyPushed: false,
        edit: null,
        wantFocus: false,
        restoreScrollTo: src.scrollTop,
        // v8.13：从想法列表进日视图返回时，还原当时页码
        notesPage: src.notesPage ?? 1,
      })
      void get().prefetchDay(src.selected) // v8.36：同 selectFromCalendar
      void get().refresh()
      // 手势返回（popstate）进来时条目已被浏览器弹掉，needPop 为 false，不会二次 back
      if (needPop && canHistory()) history.back()
      return true
    },

    onPopstate() {
      if (!get().historyPushed) return // 不是我们压的条目（或已弹掉），不处理
      set({ historyPushed: false })
      get().back()
    },

    openForm(f) {
      const s = get()
      if (s.edit === f) {
        // 再点一次同一个「+ 添加」= 收起
        set({ edit: null, wantFocus: false })
      } else {
        set({ edit: f, wantFocus: true })
      }
    },

    closeForm() {
      if (!get().edit) return
      set({ edit: null, wantFocus: false })
    },

    consumeFocus() {
      set({ wantFocus: false })
    },

    consumeRestoreScroll() {
      set({ restoreScrollTo: null })
    },

    // ---- 写操作：repo 校验（失败抛 DayCellError → toast 中文文案）→ refresh ----

    async createTodo(text, deadline, time, timeType) {
      try {
        // v8.53 DDL 待办：date 落在截止日那天（截止日本地格子可见 + 其他天由聚合注入）
        const date = (deadline?.trim() ? deadline.trim() : get().selected) as DateKey
        await repos.todos.create(date, text, deadline, time, undefined, undefined, timeType)
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        get().showToast('已添加待办')
        return true // 表单保留并清空，方便连续录入（US-06）
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async toggleTodo(id) {
      try {
        // v8.87：把「正在查看的日期」带进 repo → doneOn，翻回过去某天补勾时该待办留在那天
        const t = await repos.todos.toggle(id, get().selected)
        // v8.63 子任务来源待办：勾选 = 当天打卡 / 取消 = 撤销当天打卡（两边同步，含 goalDetail 内存态）
        if (t.subtaskId) {
          const next = await repos.subtasks.setWork(t.subtaskId, t.date, t.done)
          set((s) =>
            s.goalDetail
              ? { goalDetail: { ...s.goalDetail, subtasks: s.goalDetail.subtasks.map((x) => (x.id === t.subtaskId ? next : x)) } }
              : s,
          )
        }
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        // v8.107 目标推进：这里的勾选是「今天打卡」，不是「把这件子任务做完」，文案要分开
        if (t.subtaskId) get().showToast(t.done ? '今天打卡了' : '已撤销今天的打卡')
        else if (t.done) get().showToast('完成了一件')
      } catch (e) {
        get().showToast(errMsg(e))
      }
    },

    async updateTodoText(id, text) {
      try {
        await repos.todos.setText(id, text)
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        get().showToast('已更新待办')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async updateTodoDeadline(id, deadline) {
      try {
        await repos.todos.setDeadline(id, deadline)
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        get().showToast(deadline ? '已设截止日' : '已清除截止日')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    /** v9.2.2 设/清待办具体时间；v9.2.3 可同时设 timeType */
    async updateTodoTime(id, time, timeType) {
      try {
        await repos.todos.setTime(id, time, timeType)
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        get().showToast(time ? `已设时间 ${time}` : '已清除时间')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async deleteTodo(id) {
      try {
        const t = await repos.todos.byId(id)
        // v8.63 子任务来源待办删除 = 撤销「加入今日待办」；已勾选完成则同步撤销当天打卡（含 goalDetail）
        if (t.subtaskId) {
          if (t.done) {
            const next = await repos.subtasks.setWork(t.subtaskId, t.date, false)
            set((s) =>
              s.goalDetail
                ? { goalDetail: { ...s.goalDetail, subtasks: s.goalDetail.subtasks.map((x) => (x.id === t.subtaskId ? next : x)) } }
                : s,
            )
          }
        }
        await repos.todos.softDelete(id)
        // 立即摘除今日标记，避免详情页按钮在 refresh 完成前仍显示「- 每日待办」
        if (t.subtaskId) {
          set((s) => ({ subtaskTodayIds: s.subtaskTodayIds.filter((x) => x !== t.subtaskId) }))
        }
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        get().showToast('已删除')
      } catch (e) {
        get().showToast(errMsg(e))
      }
    },

    // ---- v8.108 子任务「每天推进」（常驻）：pin 一次，每天自动进今日视图 ----

    async pinSubtaskToDaily(subtaskId) {
      try {
        const d = get().goalDetail
        const subtask = d?.subtasks.find((x) => x.id === subtaskId)
        if (!subtask || !d) return false
        if (subtask.done) {
          get().showToast('已完成的子任务不用再推进')
          return false
        }
        if (subtask.pinned) {
          get().showToast('已经在每天推进里')
          return false
        }
        const date = get().today
        const next = await repos.subtasks.setPinned(subtaskId, true)
        // v9.69 不再在锁外自行 create：统一走 materializePinned 串行补建，
        // 避免与 refresh / 回到前台的补建同时各建一条。已有在途补建先等它结束。
        if (pinnedLock) await pinnedLock
        await materializePinned(date)
        set({ dataVer: get().dataVer + 1 })
        set((s) =>
          s.goalDetail
            ? { goalDetail: { ...s.goalDetail, subtasks: s.goalDetail.subtasks.map((x) => (x.id === subtaskId ? next : x)) } }
            : s,
        )
        await get().refresh()
        get().showToast('已加入每天推进')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async unpinSubtaskFromDaily(subtaskId) {
      try {
        const date = get().today
        const d = get().goalDetail
        const subtask = d?.subtasks.find((x) => x.id === subtaskId)
        const next = await repos.subtasks.setPinned(subtaskId, false)
        // v8.121 先等在途补建落地：它可能拿着「pinned 还是 true」的旧快照，
        // 不等待就会把刚移出的今天这条又建回来（表现为「移出了今天还在」）。
        if (pinnedLock) await pinnedLock
        // 撤掉今天这条（历史的日子不动）；如果这条已经勾了，同步撤销今天的打卡
        const existing = await repos.todos.byDate(date)
        const todos = existing.filter((t) => t.subtaskId === subtaskId)
        if (todos.length > 0) {
          // 与旧「撤出今日」一致：移出即撤销今天这次打卡（历史日子的记录不动）
          await repos.subtasks.setWork(subtaskId, date, false)
          if (d && subtask) {
            await removeReviewSentence(date, `[目标打卡] 今日进行了目标「${d.goal.title}」的子目标「${subtask.title}」工作`)
          }
          // v9.69 若历史上已留下重复行，移出时全部软删，不能只删第一条
          for (const todo of todos) await repos.todos.softDelete(todo.id)
        }
        set({ dataVer: get().dataVer + 1 })
        set((s) =>
          s.goalDetail
            ? { goalDetail: { ...s.goalDetail, subtasks: s.goalDetail.subtasks.map((x) => (x.id === subtaskId ? next : x)) } }
            : s,
        )
        await get().refresh()
        get().showToast('已移出每天推进')
      } catch (e) {
        get().showToast(errMsg(e))
      }
    },

    async createNote(text) {
      try {
        await repos.notes.create(get().selected, text)
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        get().showToast('已记下这个想法')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async updateNoteText(id, text) {
      try {
        await repos.notes.setText(id, text)
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        get().showToast('已更新想法')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async deleteNote(id) {
      try {
        await repos.notes.softDelete(id)
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        get().showToast('已删除')
      } catch (e) {
        get().showToast(errMsg(e))
      }
    },

    setReviewTab(tab) {
      if (get().reviewTab === tab) return
      set({ reviewTab: tab, reviewPage: 1 })
      // v9.10 进「报告」tab 时数据可能还没有（首进或换周月后），拉一次
      if (tab === 'report' && get().report === null) {
        void get().loadReport()
      }
    },

    setReportKind(kind) {
      if (get().reportKind === kind) return
      set({ reportKind: kind, report: null, reportAi: null, reportAiError: null })
      void get().loadReport()
    },

    async shiftReport(delta) {
      const { reportKind, reportCursor } = get()
      const cursor = shiftCursor(reportKind, reportCursor, delta)
      set({ reportCursor: cursor, report: null, reportAi: null, reportAiError: null })
      await get().loadReport()
    },

    async loadReport() {
      const { reportKind, reportCursor } = get()
      set({ reportLoading: true })
      try {
        const report = await aggregates.buildReport(reportKind, reportCursor)
        // 期间用户又翻了页/换了档 → 丢弃过期结果
        if (get().reportKind !== reportKind || get().reportCursor !== reportCursor) return
        set({ report, reportLoading: false })
      } catch (e) {
        if (get().reportKind !== reportKind || get().reportCursor !== reportCursor) return
        set({ reportLoading: false })
        get().showToast(errMsg(e))
      }
    },

    setReportAi(ai, error) {
      set({ reportAi: ai, reportAiLoading: false, reportAiError: error ?? null })
    },

    setAiOpen(open) {
      set({ aiOpen: open })
    },

    setAiRemaining(n) {
      set({ aiRemaining: n })
    },

    async aiImportItems(items) {
      try {
        const { todos, habits, notes, goals } = items
        let count = 0
        for (const t of todos || []) {
          const text = (t.text || '').trim()
          if (!text) continue
          const date = /^\d{4}-\d{2}-\d{2}$/.test(t.date || '') ? (t.date as DateKey) : get().selected
          const time = /^\d{2}:\d{2}$/.test(t.time || '') ? t.time : null
          const timeType = t.timeType === 'due' || t.timeType === 'at' ? t.timeType : null
          await repos.todos.create(date, text, t.deadline || null, time, undefined, undefined, timeType)
          count++
        }
        for (const h of habits || []) {
          const name = (h.name || '').trim()
          if (!name || !h.freq) continue
          await repos.habits.create({ name, freq: h.freq })
          count++
        }
        for (const n of notes || []) {
          const text = (n.text || '').trim()
          if (!text) continue
          await repos.notes.create(get().selected, text)
          count++
        }
        for (const g of goals || []) {
          const title = (g.title || '').trim()
          if (!title) continue
          await repos.goals.create({ title, note: (g.note || '').trim() })
          count++
        }
        if (count === 0) {
          return { ok: false, count: 0, error: 'empty' }
        }
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        await get().refreshGoals()
        await get().refreshHabits()
        get().showToast(`已导入 ${count} 条`)
        return { ok: true, count }
      } catch (e) {
        return { ok: false, count: 0, error: errMsg(e) }
      }
    },

    setReviewPage(p) {
      if (get().reviewPage === p) return
      set({ reviewPage: p })
    },

    /** v8.42 写当日复盘（每日一条；当天已有即覆盖） */
    async createReview(text) {
      try {
        await repos.reviews.upsert(get().selected, text)
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        get().showToast('已写下复盘')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    /** v8.42 就地编辑当日复盘（覆盖写） */
    async updateReviewText(text) {
      try {
        await repos.reviews.upsert(get().selected, text)
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        get().showToast('已更新复盘')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    /** v8.42 清空当日复盘 */
    async deleteReview() {
      try {
        await repos.reviews.softDeleteByDate(get().selected)
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        get().showToast('已清空复盘')
      } catch (e) {
        get().showToast(errMsg(e))
      }
    },

    async createExpense(cents, catId, note) {
      try {
        const rec = await repos.expenses.create(get().selected, { amountCents: cents, catId, note })
        set({ dataVer: get().dataVer + 1 })
        set({ lastCatId: catId }) // S5：下次默认选中同一分类
        await get().refresh()
        const name = get().cats.find((c) => c.id === catId)?.name ?? ''
        get().showToast(`${name} ¥${formatMoney(rec.amountCents)}${note ? ' · ' + note : ''}`)
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async deleteExpense(id) {
      try {
        await repos.expenses.softDelete(id)
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        get().showToast('已删除这笔支出')
      } catch (e) {
        get().showToast(errMsg(e))
      }
    },

    async rollOver() {
      const s = get()
      const from = addDays(s.selected, -1)
      try {
        const r = await repos.todos.rollOver(from, s.selected)
        set({ dataVer: get().dataVer + 1 })
        set({ rollDismissed: { ...s.rollDismissed, [s.selected]: true } })
        await get().refresh()
        get().showToast(r.moved.length > 0 ? `已顺延 ${r.moved.length} 件` : '没有可顺延的待办')
      } catch (e) {
        get().showToast(errMsg(e))
      }
    },

    dismissRoll() {
      const s = get()
      set({ rollDismissed: { ...s.rollDismissed, [s.selected]: true } })
    },

    // ---- v7.5：主题 / 菜单页 / 备份 / 纪念日 ----

    setTheme(t) {
      set({ theme: t })
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(THEME_KEY, t)
      } catch {
        // 隐私模式等写入失败：本次会话仍生效，只是不持久
      }
      applyTheme(t)
    },

    openAnniv() {
      set({ annivOpen: true })
      void get().refreshAnniv()
    },

    closeAnniv() {
      set({ annivOpen: false })
    },

    async refreshAnniv() {
      try {
        const all = await repos.anniversaries.all()
        set({ annivList: all.filter((r) => !r.deleted) })
      } catch (e) {
        get().showToast(errMsg(e))
      }
    },

    async exportBackup() {
      try {
        const file = await serializeBackup(bundle.store)
        const day = new Date(file.exportedAt).toISOString().slice(0, 10)
        const filename = `daycell-backup-${day}.json`
        downloadText(
          filename,
          JSON.stringify(file, null, 2),
          'application/json',
        )
        // v7.6：明确告知文件名与去向（用户反馈"只给了文本没告诉保存"）
        get().showToast(`已导出备份：${filename}（文件在浏览器下载列表）`)
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async importBackup(file) {
      try {
        const parsed = parseBackup(await file.text())
        const stats = await mergeBackup(bundle.store, parsed)
        // 分类可能新增 → 清分类名缓存，避免显示旧名
        aggregates.invalidate()
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        // v9.30：按类别显示（原实现只累加 6 类，目标/阶段/子任务/文件夹/习惯/打卡/复盘
        // 全漏算，只导入目标时会误报"没有新数据"）
        const detail = formatMergeStats(stats)
        if (detail) {
          get().showToast(`已合并导入：${detail}`)
        } else {
          get().showToast('备份里没有新数据，本地已是最新')
        }
        return true
      } catch (e) {
        // BackupCorruptError 自带"现有数据未改动"语义，直接透传给用户
        get().showToast(errMsg(e))
        return false
      }
    },

    // ---- v9 云同步：快照对象（按钮版，UI 层负责网络） ----
    async exportSnapshotObject() {
      try {
        return await serializeBackup(bundle.store)
      } catch (e) {
        get().showToast(errMsg(e))
        return null
      }
    },

    async restoreSnapshot(file) {
      try {
        const stats = await mergeBackup(bundle.store, file)
        // 分类可能新增 → 清分类名缓存，避免显示旧名
        aggregates.invalidate()
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        // v9.30：与导入同一处漏算，提示口径一并统一
        const detail = formatMergeStats(stats)
        if (detail) {
          get().showToast(`已恢复云端快照：${detail}`)
        } else {
          get().showToast('云端快照与本地一致，无需恢复')
        }
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async exportMd(kind) {
      const s = get()
      try {
        const weekStartsOn = (await repos.settings.get('weekStartsOn', 1)) as 0 | 1
        const keys =
          kind === 'week' ? weekKeys(s.selected, weekStartsOn) : monthKeys(s.selected)
        const from = keys[0]
        const to = keys[keys.length - 1]!
        const [data, catMap] = await Promise.all([
          bundle.store.byDateAll(from, to),
          repos.categories.nameMap(),
        ])
        const days = rangeKeys(from, to).map((date) => ({
          date,
          todos: data.todos.filter((t) => t.date === date),
          notes: data.notes.filter((n) => n.date === date),
          expenses: data.expenses.filter((e) => e.date === date),
          catName: (catId: string) => catMap.get(catId) ?? '已删除分类',
        }))
        const title = kind === 'week' ? 'DayCell · 本周记录' : 'DayCell · 本月记录'
        const md = renderRangeMd(title, days)
        const filename = `daycell-${kind === 'week' ? '周记录' : '月记录'}-${from}.md`
        downloadText(
          filename,
          md,
          'text/markdown;charset=utf-8',
        )
        get().showToast(`已导出：${filename}（文件在浏览器下载列表）`)
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async createAnniversary(input) {
      try {
        await repos.anniversaries.create(input)
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        await get().refreshAnniv()
        get().showToast('已添加纪念日')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async updateAnniversary(id, patch) {
      try {
        await repos.anniversaries.update(id, patch)
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        await get().refreshAnniv()
        get().showToast('已更新纪念日')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async deleteAnniversary(id) {
      try {
        await repos.anniversaries.softDelete(id)
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        await get().refreshAnniv()
        get().showToast('已删除纪念日')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    // ---- v7.9 目标 ----

    async refreshGoals() {
      try {
        const goalList = await aggregates.goalSummaries()
        set({ goalList })
      } catch (e) {
        get().showToast(errMsg(e))
      }
    },

    closeGoal() {
      const ret = get().goalReturn
      if (!ret) {
        set({ goalDetail: null })
        void get().refreshGoals()
        return
      }
      // v9.66 从今日/周视图进来的：退回原视图原日期（详情页不留痕）
      set({
        goalDetail: null,
        goalReturn: null,
        view: ret.view,
        selected: ret.selected,
        edit: null,
        wantFocus: false,
      })
      void get().refresh()
    },

    async openGoalFromProgress(id) {
      const s = get()
      set({
        goalReturn: { view: s.view, selected: s.selected },
        view: 'goals',
        goalDetail: null,
        edit: null,
        wantFocus: false,
      })
      if (id) await get().openGoal(id)
      else await get().refresh()
    },

    // ---- v9.14 目标文件夹 ----

    async refreshFolders() {
      try {
        const folderList = await aggregates.foldersAll()
        set({ folderList })
      } catch (e) {
        get().showToast(errMsg(e))
      }
    },

    async createFolder(name) {
      try {
        await repos.folders.create({ name })
        const folderList = await aggregates.foldersAll()
        set({ folderList })
        return true
      } catch (e) {
        console.error('[createFolder]', e)
        get().showToast(errMsg(e))
        return false
      }
    },

    async renameFolder(id, name) {
      try {
        await repos.folders.update(id, { name })
        const folderList = await aggregates.foldersAll()
        set({ folderList })
        get().showToast('已重命名文件夹')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async deleteFolder(id) {
      try {
        await repos.folders.softDelete(id)
        // 删夹不删目标：目标保留原 folderId，聚合读路径归一化为未分类
        const [folderList, goalList] = await Promise.all([
          aggregates.foldersAll(),
          aggregates.goalSummaries(),
        ])
        set({ folderList, goalList })
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async toggleFolderFavorite(id) {
      try {
        const f = get().folderList.find((x) => x.folder.id === id)
        await repos.folders.setFavorite(id, !(f?.folder.favorite ?? false))
        await get().refreshFolders()
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async setFolderCollapsed(id, collapsed) {
      try {
        await repos.folders.setCollapsed(id, collapsed)
        await get().refreshFolders()
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async moveGoalToFolder(goalId, folderId) {
      try {
        await repos.goals.update(goalId, { folderId })
        const folderName = folderId
          ? (get().folderList.find((f) => f.folder.id === folderId)?.folder.name ?? '未分类')
          : '未分类'
        const [goalList, folderList] = await Promise.all([
          aggregates.goalSummaries(),
          aggregates.foldersAll(),
        ])
        set((s) => {
          const base = { goalList, folderList }
          if (s.goalDetail?.goal.id !== goalId) return base
          return {
            ...base,
            goalDetail: { ...s.goalDetail, goal: { ...s.goalDetail.goal, folderId: folderId ?? undefined } },
          }
        })
        get().showToast(`已移动到「${folderName}」`)
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async openGoal(id) {
      try {
        const [goal, stages, subtasks] = await Promise.all([
          repos.goals.all().then((gs) => gs.find((g) => g.id === id) ?? null),
          aggregates.stagesOfGoal(id),
          aggregates.subtasksOfGoal(id),
        ])
        if (!goal) {
          get().showToast('目标不存在')
          return
        }
        // done 归一化（旧记录/旧备份无此字段）
        set({ goalDetail: { goal: { ...goal, done: goal.done ?? false }, stages, subtasks } })
        // v9.49 回跳目标失效（已完成/已删除/已变成当前）就清掉，避免补完误跳
        if (goal.resumeStageId && !stages.some((x) => x.id === goal.resumeStageId && !x.done && !x.isCurrent)) {
          const fixed = await repos.goals.setResumeStage(goal.id, null)
          set((s) => (s.goalDetail ? { goalDetail: { ...s.goalDetail, goal: fixed } } : s))
        }
        // v9.47 兼容历史数据：打开详情时，当前阶段若已全部完成但没标完成，补一次自动收尾
        if (!(goal.done ?? false)) {
          const current = stages.find((x) => x.isCurrent && !x.done)
          const items = current ? subtasks.filter((x) => x.stageId === current.id) : []
          if (current && items.length > 0 && items.every((x) => x.done)) {
            await get().setStageDone(current.id, true)
          }
        }
      } catch (e) {
        get().showToast(errMsg(e))
      }
    },

    async createGoal(title, note, folderId) {
      try {
        await repos.goals.create({ title, note, folderId })
        set({ dataVer: get().dataVer + 1 })
        await get().refreshGoals()
        await get().refreshFolders()
        get().showToast('已创建目标')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async updateGoal(id, patch) {
      try {
        const goal = await repos.goals.update(id, patch)
        set({ dataVer: get().dataVer + 1 })
        set((s) => (s.goalDetail && s.goalDetail.goal.id === id ? { goalDetail: { ...s.goalDetail, goal } } : s))
        await get().refreshGoals()
        if ('folderId' in patch) await get().refreshFolders()
        get().showToast('已更新目标')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    // v9.40/v8.88 目标重命名：只改标题，其余字段与归属全部保持
    async updateGoalRange(id, startOn, endOn) {
      try {
        const goal = await repos.goals.update(id, { startOn, endOn })
        set({ dataVer: get().dataVer + 1 })
        set((s) => (s.goalDetail && s.goalDetail.goal.id === id ? { goalDetail: { ...s.goalDetail, goal } } : s))
        await get().refreshGoals()
        get().showToast(!startOn && !endOn ? '目标时间范围留空' : '目标时间范围已更新')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async clearGoalRange(id) {
      try {
        const goal = await repos.goals.update(id, { startOn: null, endOn: null })
        set({ dataVer: get().dataVer + 1 })
        set((s) => (s.goalDetail && s.goalDetail.goal.id === id ? { goalDetail: { ...s.goalDetail, goal } } : s))
        await get().refreshGoals()
        get().showToast('已清除目标时间范围')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async renameGoal(id, title) {
      try {
        const goal = await repos.goals.update(id, { title })
        set({ dataVer: get().dataVer + 1 })
        set((s) => (s.goalDetail && s.goalDetail.goal.id === id ? { goalDetail: { ...s.goalDetail, goal } } : s))
        await get().refreshGoals()
        get().showToast('已重命名目标')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async setGoalDone(id, done) {
      try {
        const goal = await repos.goals.setDone(id, done)
        set({ dataVer: get().dataVer + 1 })
        set((s) => (s.goalDetail && s.goalDetail.goal.id === id ? { goalDetail: { ...s.goalDetail, goal } } : s))
        await get().refreshGoals()
        get().showToast(done ? '目标已完成' : '已恢复进行中')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async toggleGoalFavorite(id) {
      try {
        const g = get().goalList.find((x) => x.goal.id === id)
        if (!g) return
        const next = !(g.goal.favorite ?? false)
        await repos.goals.setFavorite(id, next)
        set({ dataVer: get().dataVer + 1 })
        await get().refreshGoals()
        get().showToast(next ? '已收藏' : '已取消收藏')
      } catch (e) {
        get().showToast(errMsg(e))
      }
    },

    async deleteGoal(id) {
      try {
        await repos.goals.softDelete(id)
        set({ dataVer: get().dataVer + 1 })
        if (get().goalDetail?.goal.id === id) set({ goalDetail: null })
        await get().refreshGoals()
        get().showToast('已删除目标')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async createStage(input) {
      try {
        const stage = await repos.stages.create(input)
        set({ dataVer: get().dataVer + 1 })
        set((s) =>
          s.goalDetail && s.goalDetail.goal.id === input.goalId
            ? { goalDetail: { ...s.goalDetail, stages: [...s.goalDetail.stages, stage] } }
            : s,
        )
        await get().refreshGoals()
        get().showToast('新阶段已建，接下来往里加子任务')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async updateStage(id, patch) {
      try {
        const stage = await repos.stages.update(id, patch)
        set({ dataVer: get().dataVer + 1 })
        set((s) =>
          s.goalDetail
            ? { goalDetail: { ...s.goalDetail, stages: s.goalDetail.stages.map((x) => (x.id === id ? stage : x)) } }
            : s,
        )
        await get().refreshGoals()
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async renameStage(id, title) {
      try {
        const stage = await repos.stages.update(id, { title })
        set({ dataVer: get().dataVer + 1 })
        set((s) =>
          s.goalDetail
            ? { goalDetail: { ...s.goalDetail, stages: s.goalDetail.stages.map((x) => (x.id === id ? stage : x)) } }
            : s,
        )
        await get().refreshGoals()
        get().showToast('阶段名已更新')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async setCurrentStage(id) {
      try {
        const beforeGoal = get().goalDetail?.goal
        const stage = await repos.stages.setCurrent(id)
        // v9.49 手动改当前阶段 = 放弃正在进行的补漏回跳，避免补完后又跳回旧阶段
        const goal =
          beforeGoal?.resumeStageId ? await repos.goals.setResumeStage(beforeGoal.id, null) : beforeGoal
        set({ dataVer: get().dataVer + 1 })
        set((s) =>
          s.goalDetail
            ? {
                goalDetail: {
                  ...s.goalDetail,
                  goal: goal ?? s.goalDetail.goal,
                  stages: s.goalDetail.stages.map((x) =>
                    x.goalId === stage.goalId ? { ...x, isCurrent: x.id === id, done: x.id === id ? false : x.done } : x,
                  ),
                },
              }
            : s,
        )
        await get().refreshGoals()
        get().showToast('已设为当前阶段')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async setStageDone(id, done) {
      try {
        const before = get().goalDetail?.stages.find((x) => x.id === id)
        const stage = await repos.stages.setDone(id, done)
        let nextCurrentId: string | null = null
        let returnedToResume = false
        let nextGoal: GoalRecord | undefined
        if (done && before?.isCurrent) {
          const d = get().goalDetail
          if (d) {
            // v9.49 优先回到补漏前被打断的阶段；它失效时才按 createdAt 顺延
            const resumeId = d.goal.resumeStageId
            const resume = resumeId
              ? d.stages.find((x) => x.id === resumeId && x.id !== id && !x.done) ?? null
              : null
            if (resume) {
              await repos.stages.setCurrent(resume.id)
              nextCurrentId = resume.id
              returnedToResume = true
              // 已经回到目标阶段，回跳字段用完即清
              nextGoal = await repos.goals.setResumeStage(d.goal.id, null)
            } else if (resumeId) {
              // 回跳目标已被完成/删除：清掉，避免下次再误跳
              nextGoal = await repos.goals.setResumeStage(d.goal.id, null)
            }
            if (!nextCurrentId) {
              // 原逻辑：按 createdAt 顺序，把「当前」交给之后的第一个未完成阶段
              const ordered = d.stages.filter((x) => x.id !== id && !x.done)
              const after = ordered.find((x) => x.createdAt > stage.createdAt) ?? null
              if (after) {
                await repos.stages.setCurrent(after.id)
                nextCurrentId = after.id
              }
            }
          }
        }
        set({ dataVer: get().dataVer + 1 })
        set((s) =>
          s.goalDetail
            ? {
                goalDetail: {
                  ...s.goalDetail,
                  goal: nextGoal ?? s.goalDetail.goal,
                  stages: s.goalDetail.stages.map((x) =>
                    x.id === id
                      ? stage
                      : nextCurrentId && x.id === nextCurrentId
                        ? { ...x, isCurrent: true }
                        : x,
                  ),
                },
              }
            : s,
        )
        await get().refreshGoals()
        if (done) {
          get().showToast(
            returnedToResume ? '已回到之前的阶段' : nextCurrentId ? '已进入下一段' : '全部完成',
          )
        }
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async addSupplementToStage(stageId, title) {
      try {
        const d = get().goalDetail
        const stage = d?.stages.find((x) => x.id === stageId)
        const t = title.trim()
        if (!d || !stage) return false
        if (!t) {
          get().showToast('先写清楚要做的事')
          return false
        }
        if (d.goal.done) {
          get().showToast('目标已完成，先恢复进行中再补')
          return false
        }
        if (!stage.done) {
          get().showToast('这个阶段还没完成')
          return false
        }
        // 补漏前的当前阶段（若存在）：补完之后优先回到它
        const interrupted = d.stages.find((x) => x.isCurrent && !x.done && x.id !== stage.id) ?? null
        const subtask = await repos.subtasks.create({ goalId: d.goal.id, title: t, stageId: stage.id })
        const reopened = await repos.stages.setCurrent(stage.id)
        const goal = await repos.goals.setResumeStage(d.goal.id, interrupted?.id ?? null)
        set({ dataVer: get().dataVer + 1 })
        set((s) => {
          if (!s.goalDetail) return s
          return {
            goalDetail: {
              ...s.goalDetail,
              goal,
              stages: s.goalDetail.stages.map((x) =>
                x.id === stage.id
                  ? { ...reopened, isCurrent: true, done: false }
                  : { ...x, isCurrent: false },
              ),
              subtasks: [...s.goalDetail.subtasks, subtask],
            },
          }
        })
        await get().refreshGoals()
        get().showToast('已补一条，阶段重新开始')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async deleteStage(id) {
      try {
        await repos.stages.softDelete(id)
        set({ dataVer: get().dataVer + 1 })
        set((s) =>
          s.goalDetail
            ? { goalDetail: { ...s.goalDetail, stages: s.goalDetail.stages.filter((x) => x.id !== id) } }
            : s,
        )
        await get().refreshGoals()
        get().showToast('已删除阶段')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    // ---- v8.5 子任务 ----

    async createSubtask(input) {
      try {
        const subtask = await repos.subtasks.create(input)
        set({ dataVer: get().dataVer + 1 })
        set((s) =>
          s.goalDetail && s.goalDetail.goal.id === input.goalId
            ? { goalDetail: { ...s.goalDetail, subtasks: [...s.goalDetail.subtasks, subtask] } }
            : s,
        )
        await get().refreshGoals()
        get().showToast('已加到这一阶段')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async updateSubtask(id, patch) {
      try {
        const subtask = await repos.subtasks.update(id, patch)
        set({ dataVer: get().dataVer + 1 })
        set((s) =>
          s.goalDetail
            ? { goalDetail: { ...s.goalDetail, subtasks: s.goalDetail.subtasks.map((x) => (x.id === id ? subtask : x)) } }
            : s,
        )
        await get().refreshGoals()
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async setSubtaskDone(id, done) {
      try {
        const subtask = await repos.subtasks.setDone(id, done)
        set({ dataVer: get().dataVer + 1 })
        set((s) =>
          s.goalDetail
            ? { goalDetail: { ...s.goalDetail, subtasks: s.goalDetail.subtasks.map((x) => (x.id === id ? subtask : x)) } }
            : s,
        )
        await get().refreshGoals()
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    /**
     * 子任务打卡（切换）：当天已打卡 → 取消；未打卡 → 记录今天。
     * v9.57 起打卡只记日期，不再往当天复盘里自动写「[目标打卡] 今日进行了…」的固定句子。
     * 取消打卡时仍按行移除旧版本留下的自动句（幂等清理），复盘因此变空则删除当天复盘。
     */
    async toggleSubtaskWork(id) {
      try {
        const d = get().goalDetail
        const subtask = d?.subtasks.find((x) => x.id === id)
        if (!subtask || !d) return false
        // 打卡固定"今天"（store.today 为权威日期：测试注入、生产 = 真实今天）
        const date = get().today
        const workedToday = Array.isArray(subtask.workDates) && subtask.workDates.includes(date)
        const next = await repos.subtasks.setWork(id, date, !workedToday)
        if (workedToday) {
          // 取消打卡：清掉旧版本可能留下的自动句；复盘因此为空则删除
          const sentence = `[目标打卡] 今日进行了目标「${d.goal.title}」的子目标「${subtask.title}」工作`
          const existing = await repos.reviews.byDate(date)
          if (existing) {
            const kept = existing.text.split('\n').filter((l) => l !== sentence)
            if (kept.join('\n').trim() === '') await repos.reviews.softDeleteByDate(date)
            else await repos.reviews.upsert(date, kept.join('\n'))
          }
        }
        set({ dataVer: get().dataVer + 1 })
        set((s) =>
          s.goalDetail
            ? { goalDetail: { ...s.goalDetail, subtasks: s.goalDetail.subtasks.map((x) => (x.id === id ? next : x)) } }
            : s,
        )
        await get().refreshGoals()
        get().showToast(workedToday ? '已取消今天的打卡' : '已记录今天进行了该子任务')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async setSubtaskDoneWithToday(id, done) {
      try {
        const d = get().goalDetail
        const subtask = d?.subtasks.find((x) => x.id === id)
        if (!subtask || !d) return false
        const date = get().today
        const sentence = `[目标打卡] 今日进行了目标「${d.goal.title}」的子目标「${subtask.title}」工作`
        let next = await repos.subtasks.setDone(id, done)
        if (done) {
          // v9.57 勾完成只记当天打卡，不再往复盘写固定句子
          next = await repos.subtasks.setWork(id, date, true)
          // v8.108 完成即自动解除「每天推进」：完成的子任务不再每天补建（今天的记录保留）
          next = await repos.subtasks.setPinned(id, false)
        } else {
          next = await repos.subtasks.setWork(id, date, false)
          await removeReviewSentence(date, sentence)
        }
        set({ dataVer: get().dataVer + 1 })
        set((s) =>
          s.goalDetail
            ? { goalDetail: { ...s.goalDetail, subtasks: s.goalDetail.subtasks.map((x) => (x.id === id ? next : x)) } }
            : s,
        )
        // v9.47 当前阶段最后一条子任务勾完即自动收尾：标完成、写完成日、交接下一段
        if (done && subtask.stageId) {
          const stage = d.stages.find((x) => x.id === subtask.stageId)
          const group = d.subtasks
            .map((x) => (x.id === id ? next : x))
            .filter((x) => x.stageId === stage?.id)
          if (stage?.isCurrent && !stage.done && group.length > 0 && group.every((x) => x.done)) {
            await get().setStageDone(stage.id, true)
          }
        }
        await get().refreshGoals()
        await get().refresh()
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async deleteSubtaskCascade(id) {
      try {
        const d = get().goalDetail
        const subtask = d?.subtasks.find((x) => x.id === id)
        if (!subtask || !d) return null
        const date = get().today
        const sameGroup = d.subtasks.filter((x) => (x.stageId ?? null) === (subtask.stageId ?? null))
        const index = sameGroup.findIndex((x) => x.id === id)
        const todayTodo = (await repos.todos.byDate(date)).find((t) => t.subtaskId === id) ?? null
        const workedToday = Array.isArray(subtask.workDates) && subtask.workDates.includes(date)
        const sentence = `[目标打卡] 今日进行了目标「${d.goal.title}」的子目标「${subtask.title}」工作`
        // 先撤销打卡/复盘，再删待办与子任务（软删后 mustGet 不再可取）
        if (workedToday) await repos.subtasks.setWork(id, date, false)
        if (workedToday) await removeReviewSentence(date, sentence)
        if (todayTodo) await repos.todos.softDelete(todayTodo.id)
        await repos.subtasks.softDelete(id)
        set({ dataVer: get().dataVer + 1 })
        set((s) =>
          s.goalDetail
            ? { goalDetail: { ...s.goalDetail, subtasks: s.goalDetail.subtasks.filter((x) => x.id !== id) } }
            : s,
        )
        await get().refresh()
        return { subtask, index, goalTitle: d.goal.title, todayTodo, workedToday }
      } catch (e) {
        get().showToast(errMsg(e))
        return null
      }
    },

    async restoreSubtaskCascade(snapshot) {
      try {
        const date = get().today
        await repos.subtasks.restore(snapshot.subtask.id)
        if (snapshot.todayTodo) await repos.todos.restore(snapshot.todayTodo.id)
        if (snapshot.workedToday) {
          // v9.57 恢复打卡只恢复打卡日期，不再补写复盘句子
          await repos.subtasks.setWork(snapshot.subtask.id, date, true)
        }
        set({ dataVer: get().dataVer + 1 })
        await get().openGoal(snapshot.subtask.goalId)
        await get().refresh()
        get().showToast('已撤销')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async deleteStageCascade(id) {
      try {
        const d = get().goalDetail
        const stage = d?.stages.find((x) => x.id === id)
        if (!stage || !d) return null
        const index = d.stages.findIndex((x) => x.id === id)
        const moved = d.subtasks.filter((x) => x.stageId === id)
        let nextCurrentId: string | null = null
        if (stage.isCurrent) {
          const after = d.stages.filter((x) => x.id !== id && !x.done && x.createdAt > stage.createdAt)[0]
            ?? d.stages.filter((x) => x.id !== id && !x.done)[0]
          if (after) {
            await repos.stages.setCurrent(after.id)
            nextCurrentId = after.id
          }
        }
        // v9.49 删掉正在进行的补漏阶段或回跳目标：清掉回跳字段，避免补完又跳向已删除阶段
        let goal = d.goal
        if (goal.resumeStageId && (stage.isCurrent || goal.resumeStageId === id)) {
          goal = await repos.goals.setResumeStage(goal.id, null)
        }
        for (const m of moved) {
          await repos.subtasks.update(m.id, { stageId: null })
        }
        await repos.stages.softDelete(id)
        set({ dataVer: get().dataVer + 1 })
        set((s) =>
          s.goalDetail
            ? {
                goalDetail: {
                  ...s.goalDetail,
                  goal,
                  stages: s.goalDetail.stages.filter((x) => x.id !== id).map((x) =>
                    nextCurrentId && x.id === nextCurrentId ? { ...x, isCurrent: true } : x,
                  ),
                  subtasks: s.goalDetail.subtasks.map((x) =>
                    x.stageId === id ? { ...x, stageId: undefined } : x,
                  ),
                },
              }
            : s,
        )
        await get().refreshGoals()
        return { stage, index, moved, nextCurrentId }
      } catch (e) {
        get().showToast(errMsg(e))
        return null
      }
    },

    async restoreStageCascade(snapshot) {
      try {
        await repos.stages.restore(snapshot.stage.id)
        for (const m of snapshot.moved) {
          await repos.subtasks.update(m.id, { stageId: snapshot.stage.id })
        }
        // 删除时若改过当前阶段，恢复原当前阶段（setCurrent 会互斥清掉接任者）
        if (snapshot.stage.isCurrent) await repos.stages.setCurrent(snapshot.stage.id)
        set({ dataVer: get().dataVer + 1 })
        await get().openGoal(snapshot.stage.goalId)
        await get().refresh()
        get().showToast('已撤销')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async deleteSubtask(id) {
      try {
        await repos.subtasks.softDelete(id)
        set({ dataVer: get().dataVer + 1 })
        set((s) =>
          s.goalDetail
            ? { goalDetail: { ...s.goalDetail, subtasks: s.goalDetail.subtasks.filter((x) => x.id !== id) } }
            : s,
        )
        await get().refreshGoals()
        get().showToast('已删除子任务')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    // ---- v8.0 习惯 ----

    async refreshHabits() {
      try {
        const all = await repos.habits.all()
        // v9.23 手动排序：order 有值排前（升序），老数据（无 order）按 createdAt 升序沉底
        // v9.37 口径抽到 core/sortHabits：设置页、今日区块、周视图、侧页共用同一排序
        set({ habitList: sortHabits([...all]) })
      } catch (e) {
        get().showToast(errMsg(e))
      }
    },

    openHabits() {
      set({ habitsOpen: true })
      void get().refreshHabits()
    },

    closeHabits() {
      set({ habitsOpen: false })
    },

    async createHabit(input) {
      try {
        await repos.habits.create(input)
        set({ dataVer: get().dataVer + 1 })
        await get().refreshHabits()
        await get().refresh()
        get().showToast('已新建习惯')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async updateHabit(id, patch) {
      try {
        await repos.habits.update(id, patch)
        set({ dataVer: get().dataVer + 1 })
        await get().refreshHabits()
        await get().refresh()
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async reorderHabits(ids) {
      // v9.37 乐观更新：先按新顺序改内存 habitList，再逐条落库。
      // 否则松手瞬间 preview 清空、写库还没完成，列表会先弹回旧顺序再跳成新顺序（用户看到的闪屏）。
      const cur = get().habitList
      const byId = new Map(cur.map((h) => [h.id, h] as const))
      const next = ids.map((id) => byId.get(id)).filter((h): h is HabitRecord => h !== undefined)
      if (next.length === cur.length) set({ habitList: next })
      try {
        for (let i = 0; i < ids.length; i++) {
          await repos.habits.update(ids[i], { order: i })
        }
        set({ dataVer: get().dataVer + 1 })
        await get().refreshHabits()
        await get().refresh()
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async deleteHabit(id) {
      try {
        await repos.habits.softDelete(id)
        set({ dataVer: get().dataVer + 1 })
        await get().refreshHabits()
        await get().refresh()
        get().showToast('已删除习惯')
        return true
      } catch (e) {
        get().showToast(errMsg(e))
        return false
      }
    },

    async toggleHabit(date, habitId) {
      try {
        const done = await repos.checkins.toggle(date, habitId)
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
        if (done) get().showToast('打卡成功')
      } catch (e) {
        get().showToast(errMsg(e))
      }
    },

    /** v8.29 纪念日勾选（当作待办勾掉）：toggle 后刷新，当日 detail 的 annivDones 更新 */
    async toggleAnnivDone(date, annivId) {
      try {
        await repos.annivChecks.toggle(date, annivId)
        set({ dataVer: get().dataVer + 1 })
        await get().refresh()
      } catch (e) {
        get().showToast(errMsg(e))
      }
    },

    // ---- v8.1：坚果云同步 ----

    openSync() {
      set({ syncOpen: true, syncConfig: readSyncConfig() })
    },

    closeSync() {
      set({ syncOpen: false })
    },

    // ---- v9.5：账号与同步（独立页，主菜单「账号与同步」进入）----
    openAccount() {
      set({ accountOpen: true })
    },

    closeAccount() {
      set({ accountOpen: false })
    },

    // ---- v9.20：会员购买说明页（爱发电自动发货卡密闭环）----
    openPurchase() {
      set({ purchaseOpen: true })
    },

    closePurchase() {
      set({ purchaseOpen: false })
    },

    async saveSyncConfig(cfg) {
      writeSyncConfig(cfg)
      syncEngine?.setTransport(buildTransport(cfg))
      set({ syncConfig: cfg })
      get().showToast('已保存同步设置')
      if (syncEngine?.configured) {
        // 保存后立即同步一次，让用户马上看到效果（失败时状态页已显示原因）
        await get().syncNow()
      } else {
        get().showToast('当前环境不支持网络同步')
      }
      return true
    },

    async syncNow() {
      if (!syncEngine?.configured) {
        get().showToast('请先填写同步设置')
        return false
      }
      try {
        await syncEngine.sync()
        set({ dataVer: get().dataVer + 1 })
        get().showToast('同步完成')
        return true
      } catch (e) {
        // 引擎已把错误记入 status；这里把中文原因 toast 出来
        get().showToast(syncEngine.status().lastError ?? errMsg(e))
        return false
      }
    },

    // ---- v9：CloudBase 云同步开关（自动同步 = 引擎 + CloudBase 传输层） ----
    setCloudSyncEnabled(enabled) {
      if (enabled) {
        syncEngine?.setTransport(buildCloudTransport())
        set({ syncStatus: syncEngine?.status() ?? null })
        // 激活即同步一次：登录后立刻把本地推到云端（静默，不 toast 打断）
        void syncEngine?.sync().catch(() => {})
      } else {
        // 登出：回落到 Gitee 配置（老通道不受影响）；没配 Gitee → 停用同步
        const cfg = readSyncConfig()
        syncEngine?.setTransport(cfg ? buildTransport(cfg) : null)
        set({ syncStatus: syncEngine?.status() ?? null })
      }
    },

    // ---- v8.3：分享与手册（v8.6 更名「使用手册」） ----
    openShare() {
      set({ shareOpen: true })
    },

    closeShare() {
      set({ shareOpen: false })
    },

    // ---- v8.4：版本更新 ----
    openChangelog() {
      set({ changelogOpen: true })
    },

    closeChangelog() {
      set({ changelogOpen: false })
    },

    // ---- v8.62：设置（用户偏好开关容器）----
    openSettings() {
      set({ settingsOpen: true })
    },

    closeSettings() {
      set({ settingsOpen: false })
    },

    // ---- v9.3：通知设置（独立页）----
    openNotificationSettings() {
      set({ notificationSettingsOpen: true })
    },

    closeNotificationSettings() {
      set({ notificationSettingsOpen: false })
    },

    async setWeekViewHabits(on: boolean) {
      await repos.settings.set('weekViewHabits', on)
      set({ weekViewHabits: on })
    },

    async setSectionVisible(key, on) {
      await repos.settings.set(`show:${key}`, on)
      if (key === 'todo') set({ showTodo: on })
      else if (key === 'progress') set({ showProgress: on })
      else if (key === 'habits') set({ showHabits: on })
      else if (key === 'notes') set({ showNotes: on })
      else set({ showReview: on })
    },

    /** v9.3：保存早/晚通知偏好（本地设置；云端订阅上报由设置页调 pushService 完成） */
    async setPushPrefs(prefs: {
      morning?: { enabled?: boolean; time?: string | null }
      evening?: { enabled?: boolean; time?: string | null }
      weekly?: { enabled?: boolean; time?: string | null }
    }) {
      const next = {
        pushMorningEnabled: prefs.morning?.enabled ?? get().pushMorningEnabled,
        pushMorningTime:
          prefs.morning?.time !== undefined ? prefs.morning.time : get().pushMorningTime,
        pushEveningEnabled: prefs.evening?.enabled ?? get().pushEveningEnabled,
        pushEveningTime:
          prefs.evening?.time !== undefined ? prefs.evening.time : get().pushEveningTime,
        pushWeeklyEnabled: prefs.weekly?.enabled ?? get().pushWeeklyEnabled,
        pushWeeklyTime:
          prefs.weekly?.time !== undefined ? prefs.weekly.time : get().pushWeeklyTime,
      }
      await Promise.all([
        repos.settings.set('pushMorningEnabled', next.pushMorningEnabled),
        repos.settings.set('pushMorningTime', next.pushMorningTime),
        repos.settings.set('pushEveningEnabled', next.pushEveningEnabled),
        repos.settings.set('pushEveningTime', next.pushEveningTime),
        repos.settings.set('pushWeeklyEnabled', next.pushWeeklyEnabled),
        repos.settings.set('pushWeeklyTime', next.pushWeeklyTime),
      ])
      set(next)
    },

    // ---- v8.22：首次使用引导 ----
    openOnboarding() {
      set({ onboardingOpen: true })
    },

    closeOnboarding() {
      if (typeof localStorage !== 'undefined') localStorage.setItem(ONBOARDING_KEY, '1')
      set({ onboardingOpen: false })
    },

    showToast(msg, action) {
      if (!msg) return
      set({ toast: { msg, seq: ++toastSeq, ...(action ? { action } : {}) } })
    },

    clearToast() {
      set({ toast: null })
    },
  }))

  // v8.1：engine 先于 store 创建，status 回调经闭包 sink 接进来
  opts.onSyncStatus?.((s) => api.setState({ syncStatus: s }))
  return api
}
