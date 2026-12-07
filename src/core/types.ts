/**
 * core 层的公共类型定义。
 *
 * 数据模型的完整定义与理由见 docs/PRD.md §6；
 * 三条不可违背的存储规则（记录级 / 软删除 / updatedAt）见 ADR-0001。
 */

/**
 * 'YYYY-MM-DD'，浏览器本地时区。
 *
 * 用 branded type 防止把任意 string 当日期传进来。
 * 构造它只有两条路：core/date.ts 的 `toKey()`，或通过 `isValidKey()` 的类型收窄。
 * 详见 ADR-0008。
 */
export type DateKey = string & { readonly __brand: 'DateKey' }

/** 'YYYY-MM' */
export type MonthKey = string & { readonly __brand: 'MonthKey' }

/** 每条记录都必须有的字段（PRD §6.1 规则 2 与 3） */
export interface CoreRecord {
  /** crypto.randomUUID()，全局唯一、无需服务端（CORE-API §5.1） */
  id: string
  createdAt: number
  /** 任何修改都必须刷新；记录级 last-write-wins 依赖它 */
  updatedAt: number
  /** 墓碑标记。**永不物理删除**（ADR-0001） */
  deleted: boolean
}

/** 带归属日的内容记录 */
export interface DatedRecord extends CoreRecord {
  date: DateKey
}

export interface TodoRecord extends DatedRecord {
  type: 'todo'
  text: string
  done: boolean
  doneAt?: number
  /** v8.87 完成归属日（可选）：勾选时**正在查看的那一天**。
   *  日视图显示、报告统计、逾期判定都只按它算；翻回过去某天补勾，就只算那天。
   *  doneAt 仅保留真实点击时刻做审计，不参与显示/统计/逾期。
   *  旧数据没有此字段时回退 doneAt 的日期。 */
  doneOn?: DateKey
  /** 顺延来源日期（PRD US-04） */
  rolledFrom?: DateKey
  /** 被顺延到的日期；存在即表示"已顺延出去"，进度统计要排除它 */
  rolledTo?: DateKey
  /** v8.53 截止日（可选）：带截止日的待办=DDL 待办，未完成时**每天出现**在日视图
   *  置顶组（按截止日紧迫度排序），完成或删除后消失；不参与顺延（rolledTo 机制） */
  deadline?: DateKey
  /** v9.2.2 具体时间（可选）：'HH:mm'（如 '14:30'）。设了 → 今日视图置顶按时刻排 + 行内时间标签 + 通知文案带时刻 */
  time?: string
  /** v9.2.3 时间语义（可选，仅随 time 存在时有意义）：
   *  'due'=截止时刻（配合 deadline，展示「截止 X 14:00」，逾期标红）；
   *  'at'=提醒/开始时刻（只在提醒日期当天显示，展示「X 14:00 提醒」，过点置灰、不标逾期）。
   *  老数据无此字段时：有 deadline 按 due 展示，无 deadline 按 at 展示。 */
  timeType?: 'due' | 'at'
  /**
   * v8.63 子任务来源（可选）：由目标子任务「加入今日待办」生成，text 快照子任务标题。
   * 语义：当天有效（date=加入当天）；可勾选（=当天打卡，联动 subtask.workDates）、
   * 可删除（=撤销加入 + 取消当天打卡）；不可编辑文字。同一子任务同一天最多一条。
   */
  subtaskId?: string
  /** v8.64 来源目标标题快照（可选）：加入今日待办时写入，待办行标注「· 目标名」；
   *  快照特性：目标之后改名/删除不影响已加入待办的标注 */
  subtaskGoalTitle?: string
}

export interface NoteRecord extends DatedRecord {
  type: 'note'
  /** 纯文本，保留换行，不解析 Markdown（PRD D6） */
  text: string
  /** v1 预留 */
  pinned?: boolean
}

/** v8.42 每日复盘：**每天一条**，date 唯一（upsert 覆盖写）。语义是当天的收尾总结 */
export interface ReviewRecord extends DatedRecord {
  type: 'review'
  /** 纯文本，保留换行，不解析 Markdown（同想法） */
  text: string
}

export interface ExpenseRecord extends DatedRecord {
  type: 'expense'
  /** **整数「分」**，> 0。见 ADR-0003 */
  amountCents: number
  catId: string
  note: string
}

/** 三类内容记录的联合 */
export type ContentRecord = TodoRecord | NoteRecord | ExpenseRecord

export interface AnniversaryRecord extends CoreRecord {
  type: 'anniversary'
  title: string
  /**
   * date 的语义随 repeat 变化（v7.5 扩展，公历/农历见 isLunar）：
   * - none / yearly：'YYYY-MM-DD'。一次性 = 它自己那一天；每年 = 只看 MM-DD
   * - monthly：'YYYY-MM-DD'，只看日号 DD（每月这一天；不存在的日期自动跳过，如 2 月 31 日）
   * - weekly：'YYYY-MM-DD'，只看星期几（date 是"参考日期"，匹配每周同星期）
   * - isLunar=true 时 date 是农历日期，**只有 MM-DD 有意义**，年份被忽略（仅 none/yearly 允许农历）
   */
  date: string
  isLunar: boolean
  /** v7.5 扩展：weekly（每周）/ monthly（每月）。weekly/monthly 仅公历（设置 UI 约束） */
  repeat: 'none' | 'yearly' | 'monthly' | 'weekly'
  /**
   * 农历闰月生日。该年没有对应闰月时，按同月号的普通月计（PRD E13）。
   * PRD §6.2 原表未列此字段，实现 E13 时补上——否则「闰六月初一」和「六月初一」无法区分。
   */
  isLeapMonth?: boolean
}

export interface CategoryRecord extends CoreRecord {
  type: 'category'
  name: string
  order: number
}

/**
 * v8.10 当前进度（用户拍板 C 形态：文本 + 百分比，可只填其一）。
 * pct：0–100 整数，可空；note：进度描述（≤200 字），可空。
 * 空对象 {} / 缺省 = 无进度（旧数据与旧备份天然兼容，无需升库版本）。
 */
export interface ProgressField {
  pct?: number
  note?: string
}

/**
 * v7.9 阶段性目标（用户拍板口径）：
 * 目标 = 一个阶段性的主题（如「复习考公」），自身有标题、阐述与当前进度；
 * 进度体现在其下的阶段（StageRecord）与子任务（SubtaskRecord）里。不做子阶段、不做每日打卡。
 */
export interface GoalRecord extends CoreRecord {
  type: 'goal'
  title: string
  /** 目标阐述 / 总结沉淀（v9.48 起详情页在标题与时间范围下方展示） */
  note: string
  /** v8.10 目标层级当前进度（字段保留；v9.46 详情页不再展示） */
  progress?: ProgressField
  /** v9.46 目标时间范围起始（'YYYY-MM-DD' 本地日期）。
   *  键不存在 = 从未设置；键存在且为 null = 已设置但该侧为空 */
  startOn?: DateKey | null
  /** v9.46 目标时间范围截止；可只填一侧 */
  endOn?: DateKey | null
  /** 目标整体是否完成（v7.9 补：完成的目标沉底到「已完成」列表，可回看/取消）。
   *  旧记录/旧备份无此字段 → 读路径一律按 false 归一化（见 aggregate.goalSummaries / store.openGoal） */
  done: boolean
  /** v8.43 目标收藏：置顶（收藏内部按收藏时间新的在前）。
   *  旧记录/旧备份无此字段 → 读路径一律按 false 归一化；favoritedAt 仅收藏时写入 */
  favorite?: boolean
  favoritedAt?: number
  /** v9.14 目标所属文件夹（可空 = 未分类，直接创建目标天然成立）。
   *  旧记录/旧备份无此字段 → 读路径一律按 null 归一化；删除文件夹后目标自动归入未分类（读路径归一化，不改记录） */
  folderId?: string
  /** v9.49 补漏回跳目标：已完成阶段「补一条」后被暂时打断的当前阶段 id。
   *  补漏阶段再次完成时优先回到它；无补漏/目标失效 = 不写字段（undefined） */
  resumeStageId?: string
  /** v8.117 今日「目标推进」里这个目标组的人工顺序（拖动组头写入，小的在前）。
   *  缺省 = 从未拖过 → 回落「组内最早子任务 createdAt」（旧行为，旧备份天然兼容）。
   *  只影响今日推进区，不影响目标页列表；新挑进来的目标组若无此值排在最后 */
  progressOrder?: number
}

/** v9.14 目标文件夹：一层扁平，不嵌套。文件夹可创建/删除/收藏/折叠；
 *  删除文件夹时其内目标**自动移出到未分类**（读路径归一化：folder 不存在或已墓碑即视为未分类）。
 *  旧记录/旧备份无此表 → 读路径按空列表处理 */
export interface FolderRecord extends CoreRecord {
  type: 'folder'
  name: string
  /** v9.14 文件夹收藏：置顶排序（与目标收藏同套路：favoritedAt 仅收藏时写入） */
  favorite?: boolean
  favoritedAt?: number
  /** v9.14 折叠状态：折叠时列表只显示文件夹标题行，隐藏其内目标 */
  collapsed?: boolean
}

export interface StageRecord extends CoreRecord {
  type: 'stage'
  /** 所属目标。目标删除时连带软删（repo 维护） */
  goalId: string
  /** v9.46 阶段完成归属日（'YYYY-MM-DD'）；done=false 时不写入 */
  doneOn?: DateKey
  title: string
  /** 进度 0–100 整数；不填为 undefined（未开始/无百分比语义，如账单总结阶段） */
  pct?: number
  /** 阶段备注（可空） */
  note: string
  /** 进行中 / 已完成。与 isCurrent 独立：可 100% 未标完成，也可标完成不填百分比 */
  done: boolean
  /** 当前阶段标记：**同一目标内至多一个**（repo setCurrent 维护互斥） */
  isCurrent: boolean
}

/**
 * v8.5 子任务（用户拍板口径）：
 * 子任务 = 目标的**执行维度**清单（与阶段的时间维度**并存不替代**）；
 * 详情页「阶段 | 子任务」双视图切换，各自进度独立；
 * 子任务字段最轻：标题 + 完成勾选 + 删除 + 点文字就地编辑；
 * v8.9 新增 desc（可选）：子任务下的具体内容/说明，常驻显示在标题下方（用户拍板方案 A），无描述不显示。
 */
export interface SubtaskRecord extends CoreRecord {
  type: 'subtask'
  /** 所属目标。目标删除时连带软删（repo 维护） */
  goalId: string
  /** v9.46 所属阶段；缺省 = 不分阶段。必须指向同目标下未删除阶段 */
  stageId?: string
  title: string
  /** 完成勾选（用户拍板：子任务要有完成勾选） */
  done: boolean
  /** v8.9 子任务具体内容（可选；空/缺省 = 无描述，旧数据天然兼容） */
  desc?: string
  /** v8.10 子任务当前进度（与描述同级展示，描述在上、进度在下；独立手填） */
  progress?: ProgressField
  /**
   * v8.45 子任务打卡：该子任务实际进行过的日期集合（'YYYY-MM-DD'，去重）。
   * 打卡 = 当天"进行了这个子任务"，与 done（做完了）独立；累计天数 = 数组长度；
   * 目标已进行天数 = 目标下所有子任务 workDates 的并集大小（见 aggregate.goalSummaries.activeDays）。
   * 旧记录/旧备份无此字段 → 读路径按 [] 归一化。
   */
  workDates?: string[]
  /**
   * v8.108 常驻推进：勾进「目标推进」后置 true，**每天**自动出现在今日视图，
   * 直到子任务完成（自动解除）、目标/子任务删除，或用户手动移出。
   * 旧记录无此字段 → 视为 false，读路径按 `!!pinned` 归一化。
   */
  pinned?: boolean
}

/**
 * v8.0 习惯（用户拍板口径）：
 * 习惯 = 每天/每周固定几天**自动出现在「今日习惯」**的轻打卡项，**纯勾选**，不进待办；
 * 频率用户自定义（每天 / 每周选星期几）；暂停（paused）后不出现在今日；
 * 打卡记录单独存 CheckinRecord（date + habitId），不产生"昨天的欠账"。
 */
export type HabitFreq = { kind: 'daily' } | { kind: 'weekly'; weekdays: number[] }

export interface HabitRecord extends CoreRecord {
  type: 'habit'
  name: string
  freq: HabitFreq
  /** 暂停：不出现在「今日习惯」（列表仍可见，可恢复） */
  paused: boolean
  /** v8.67 手动排序序号：设置页拖拽换序；缺省（老数据）按 createdAt 兜底排末尾 */
  order?: number
}

/** 打卡记录：date 上某个习惯已勾选。取消打卡 = 置墓碑（永不物理删除） */
export interface CheckinRecord extends CoreRecord {
  type: 'checkin'
  habitId: string
  /** 打卡日期（定宽 'YYYY-MM-DD'） */
  date: DateKey
}

/**
 * v8.29 纪念日勾选：date 上某个纪念日已"勾掉"（当作待办完成后不再打扰）。
 * 与 CheckinRecord 同模式：date + annivId 唯一；取消勾选 = 置墓碑（永不物理删除）。
 * 记录挂在"某一天 × 某纪念日"，不写回全局 AnniversaryRecord（它跨日期共享，done 属于当天）。
 */
export interface AnnivCheckRecord extends CoreRecord {
  type: 'anniv-check'
  annivId: string
  /** 勾选日期（定宽 'YYYY-MM-DD'） */
  date: DateKey
}

export interface SettingRecord {
  key: SettingKey
  value: unknown
  updatedAt: number
}

/**
 * 设置键（**运行时数组**）——备份/同步 settings 校验白名单的**单一来源**。
 * 维护约定：新增设置键时**只改这里**；SettingKey 由本数组派生，
 * core/backup 的 parseSettings 校验直接复用本数组，自动跟随。
 *
 * 历史教训（v8.65）：v8.62 新增 weekViewHabits 时只改了类型联合、没同步
 * backup 里的一份手抄白名单，导致备份文件带 weekViewHabits 后被 parseSettings
 * 判为「settings 含未知设置项」，同步/导入全挂。故改为单一来源，杜绝复发。
 *
 * v8.80 再进一步：本数组现在只决定"认不认这个设置键"，**不再当损坏判据**。
 * 备份里混进白名单外的键（旧版本导出的、另一分支新增的、已废弃的）时，
 * parseSettings 跳过该项、其余数据照常导入，不再整份拒绝。
 */
export const SETTING_KEYS = [
  'accentColor',
  'lastBackupAt',
  'backupReminderOff',
  'onboarded',
  'weekStartsOn',
  'weekViewHabits',
  // v9.65：今日视图模块显隐（偏好设置里的 5 个开关，默认全开）
  'show:todo',
  'show:progress',
  'show:habits',
  'show:notes',
  'show:review',
  // v8.118：桌面提醒偏好（只有桌面壳读写；进白名单是为了备份/同步能带上）
  'notify:enabled',
  'notify:morning',
  'notify:evening',
  'notify:todo',
  'notify:lead',
] as const

export type SettingKey = (typeof SETTING_KEYS)[number]

/** 十三个 store（PRD §6.3，v7.9 加 goals/stages，v8.0 加 habits/checkins，v8.29 加 annivchecks，v8.42 加 reviews，v9.14 加 folders） */
export type StoreName =
  | 'todos'
  | 'notes'
  | 'expenses'
  | 'anniversaries'
  | 'categories'
  | 'goals'
  | 'stages'
  | 'subtasks'
  | 'habits'
  | 'checkins'
  | 'annivchecks'
  | 'reviews'
  | 'folders'
  | 'settings'

/** 存放带归属日内容记录的 store（v8.42 加 reviews） */
export type ContentStoreName = 'todos' | 'notes' | 'expenses' | 'reviews'

export const CONTENT_STORES: readonly ContentStoreName[] = ['todos', 'notes', 'expenses', 'reviews']

export const ALL_STORES: readonly StoreName[] = [
  'todos',
  'notes',
  'expenses',
  'anniversaries',
  'categories',
  'goals',
  'stages',
  'subtasks',
  'habits',
  'checkins',
  'annivchecks',
  'reviews',
  'folders',
  'settings',
]

/** 当前 schema 版本。改动数据结构时必须 +1 并写迁移（PRD §6.4） */
export const SCHEMA_VERSION = 1

/**
 * 一整套记录表。迁移（`core/migrate`）与备份（`core/backup`）共用。
 *
 * ⚠️ **不能写成 `Record<StoreName, CoreRecord[]>`**（CORE-API §5.7/§5.8 原来就是这么写的）：
 * `SettingRecord` 只有 `{key, value, updatedAt}`，**没有** id / createdAt / deleted，
 * 它不是 `CoreRecord`。写成那样要么编译不过，要么被迫 `as unknown as` 把类型系统关掉——
 * 而备份/迁移恰恰是最需要类型系统兜底的地方（一次写错就是用户全部数据）。
 *
 * 逐字段列出来的额外好处：新增 store 时这里会编译失败，逼你同时更新迁移与备份。
 */
export interface RecordTable {
  todos: TodoRecord[]
  notes: NoteRecord[]
  expenses: ExpenseRecord[]
  anniversaries: AnniversaryRecord[]
  categories: CategoryRecord[]
  goals: GoalRecord[]
  stages: StageRecord[]
  subtasks: SubtaskRecord[]
  habits: HabitRecord[]
  checkins: CheckinRecord[]
  annivchecks: AnnivCheckRecord[]
  reviews: ReviewRecord[]
  folders: FolderRecord[]
  settings: SettingRecord[]
}
