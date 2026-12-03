/**
 * 今日「目标推进」区块（v8.107）。
 *
 * 用户在目标详情里点「＋ 目标推进」把某个子任务挑进今天，它就会以
 * 「目标名 + 阶段」分组出现在这里；**待办列表里不再重复出现**（DayDetail.todos 已过滤）。
 *
 * 口径（用户已拍板，不要擅自改）：
 *  - 行首是「打卡 / 已打卡」文字胶囊：打卡 ≠ 子任务完成，只是「今天在它上面动过」
 *    （写进 subtasks.workDates，由 store 的 toggleTodo 完成，这里只发一个动作）。
 *  - 行尾 6 格 = **最近 6 天，最右一格是今天**（v8.109 起）：打卡后这一格立刻变蓝，
 *    不再出现「点了打卡但右侧没有一格亮」的错觉；左边 5 格是历史。
 *  - 今天的打卡键必须露在行内，不藏在别处（用户明确否掉过藏起来的版本）。
 *  - 点组头 / 组内空白 / 行间 → 跳到「目标」tab 并打开这个目标的详情页；
 *    点文字、天数、点阵不响应。
 *  - 空态整块可点 → 目标列表页（不是某个目标详情），因为今天还没挑东西。
 *  - 组头右侧**没有** 2/3 计数（用户明确要求去掉）。
 *
 * v8.117（用户拍板 B 方案）：
 *  - **组可拖**：组头左侧多了拖拽柄，拖动整组调整先后，写 goal.progressOrder（跨天沿用）。
 *    只做组这一层，组内不拖。
 *  - **组内按打卡状态自动排**：未打卡在上、已打卡沉底；同状态内仍按子任务创建顺序。
 *  - 只有 1 个组、或侧页静态渲染（传了 date）时不显示柄，免得给出无效的可操作暗示。
 */
import { useRef, useState } from 'react'
import type { JSX } from 'react'
import type { DateKey, ProgressGroup } from '@core'
import { useApp } from '@/app/context'
import styles from './detail.module.css'

export function ProgressSection({ date }: { date?: DateKey }): JSX.Element {
  // 与 TodoSection 同一套缓存/兜底规则：侧页用 date 渲染静态完整版，中间页读 store.detail
  const selected = useApp((s) => s.selected)
  const k = date ?? selected
  const cached = useApp((s) => {
    const e = s.dayCache.get(k)
    return e && e.ver >= s.dataVer ? e.detail : undefined
  })
  const detail = useApp((s) => (date || s.detailDate !== k ? undefined : s.detail))
  const toggleTodo = useApp((s) => s.toggleTodo)
  const openGoalFromProgress = useApp((s) => s.openGoalFromProgress)
  const reorderProgressGoals = useApp((s) => s.reorderProgressGoals)

  const groups = (cached ?? detail)?.progress ?? []

  // ---- v8.117 组拖拽（结构照搬习惯页 v9.38 的拖拽柄：按下即拖，避开滚动/点击抢手势） ----
  const [dragId, setDragId] = useState<string | null>(null)
  const [preview, setPreview] = useState<ProgressGroup[] | null>(null)
  /** dragId / preview 的同步镜像：判定与松手提交一律走 ref，
   *  避免 React 批处理导致快速拖动时 state 还是旧值（v9.26「拖太快=没排序」） */
  const dragIdRef = useRef<string | null>(null)
  const previewRef = useRef<ProgressGroup[] | null>(null)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  /** groups 的最新镜像：rAF/事件回调里读不到渲染闭包里的旧值 */
  const groupsRef = useRef(groups)
  groupsRef.current = groups
  /** 上一次的插入位：没变就不重渲染，避免指针微动整块重排造成闪烁 */
  const lastIdxRef = useRef(-1)
  /** 指针移动过 → 松手后那次 click 不该跳目标详情 */
  const movedRef = useRef(false)

  const shown = preview ?? groups
  // 侧页（date 有值）是只读静态视图；只有一组时拖动没有意义
  const canDrag = !date && groups.length > 1

  function resetDrag(): void {
    dragIdRef.current = null
    previewRef.current = null
    lastIdxRef.current = -1
    setDragId(null)
    setPreview(null)
  }

  /** 被拖的卡不算，其余卡按「中线」判断插到第几个位置 */
  function targetIndex(clientY: number, movingId: string): number {
    const el = wrapRef.current
    if (!el) return 0
    const cards = [...el.querySelectorAll<HTMLElement>('[data-gid]')].filter(
      (x) => x.getAttribute('data-gid') !== movingId,
    )
    for (let i = 0; i < cards.length; i += 1) {
      const r = cards[i]!.getBoundingClientRect()
      if (clientY < r.top + r.height / 2) return i
    }
    return cards.length
  }

  function applyPreview(clientY: number): void {
    const id = dragIdRef.current
    const base = previewRef.current
    if (id === null || !base) return
    const moving = base.find((g) => g.goalId === id)
    if (!moving) return
    const rest = base.filter((g) => g.goalId !== id)
    const idx = Math.max(0, Math.min(targetIndex(clientY, id), rest.length))
    if (idx === lastIdxRef.current) return
    lastIdxRef.current = idx
    movedRef.current = true
    const next = [...rest.slice(0, idx), moving, ...rest.slice(idx)]
    previewRef.current = next
    setPreview(next)
  }

  function onHandleDown(g: ProgressGroup, e: React.PointerEvent<HTMLButtonElement>): void {
    e.preventDefault() // 防文本选择 / iOS 手势抢占
    e.stopPropagation() // 不触发「点组卡跳目标详情」
    const card = e.currentTarget.closest<HTMLElement>('[data-gid]')
    dragIdRef.current = g.goalId
    previewRef.current = groupsRef.current
    lastIdxRef.current = groupsRef.current.findIndex((x) => x.goalId === g.goalId)
    movedRef.current = false
    setDragId(g.goalId)
    setPreview(groupsRef.current)
    // 指针捕获：移出柄/卡之后仍能收到 move/up；部分环境会抛错，忽略
    try {
      card?.setPointerCapture(e.pointerId)
    } catch {
      /* noop */
    }
  }

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>): void {
    if (dragIdRef.current === null) return
    applyPreview(e.clientY)
  }

  function onPointerUp(): void {
    const ids = dragIdRef.current !== null && previewRef.current ? previewRef.current.map((g) => g.goalId) : null
    const before = groupsRef.current.map((g) => g.goalId)
    // 先提交（store 内部同步乐观改 detail 顺序）再清预览，否则会先弹回旧序再跳成新序
    if (ids && ids.join('\u0000') !== before.join('\u0000')) void reorderProgressGoals(ids)
    resetDrag()
  }

  /** v9.66 进目标详情但记住来路：返回时回到今日/周视图，而不是目标列表 */
  const goGoal = (id: string): void => {
    // 刚拖完松手产生的那次 click 要吞掉，否则一拖完就跳进详情
    if (movedRef.current) {
      movedRef.current = false
      return
    }
    void openGoalFromProgress(id)
  }

  return (
    <div className={styles.sect} data-testid="progress-section">
      <div className={styles.sectH}>
        <h3>目标推进</h3>
        <span className={styles.line} />
      </div>
      {groups.length === 0 ? (
        <button type="button" className={styles.reviewEmpty} onClick={() => void openGoalFromProgress()}>
          {date ? '这天' : '今天'}还没挑要推进的子任务
          <br />
          <span className={styles.pcEmptyGo}>点这里去目标里挑 ›</span>
        </button>
      ) : (
        <div
          ref={wrapRef}
          className={dragId ? `${styles.plist} ${styles.plistDragging}` : styles.plist}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        >
          {shown.map((g) => (
            <div
              key={g.goalId}
              data-gid={g.goalId}
              className={dragId === g.goalId ? `${styles.pgroup} ${styles.pgroupDragging}` : styles.pgroup}
              onClick={() => goGoal(g.goalId)}
              title={`打开目标：${g.goalTitle}`}
            >
              <div className={styles.pgroupH}>
                {canDrag && (
                  <button
                    type="button"
                    className={styles.pdrag}
                    aria-label={`拖动排序：${g.goalTitle}`}
                    onClick={(e) => e.stopPropagation()}
                    onPointerDown={(e) => onHandleDown(g, e)}
                  >
                    <svg width="9" height="13" viewBox="0 0 9 13" aria-hidden="true">
                      <circle cx="2.5" cy="2.5" r="1.1" />
                      <circle cx="6.5" cy="2.5" r="1.1" />
                      <circle cx="2.5" cy="6.5" r="1.1" />
                      <circle cx="6.5" cy="6.5" r="1.1" />
                      <circle cx="2.5" cy="10.5" r="1.1" />
                      <circle cx="6.5" cy="10.5" r="1.1" />
                    </svg>
                  </button>
                )}
                <span className={styles.pgoal}>{g.goalTitle}</span>
                {g.stageTitle && <span className={styles.pstage}>{g.stageTitle}</span>}
              </div>
              {g.items.map((it) => (
                <div key={it.virtual ? `v-${it.subtaskId}` : it.todoId} className={styles.prow}>
                  {it.virtual ? (
                    // v9.66 未来日期的投影行：还没到那天，打卡按钮不可点（无实体待办）
                    <span className={styles.pchkVirtual} title="到那天打开后才会生成待办，才能打卡">
                      未开始
                    </span>
                  ) : (
                    <button
                      type="button"
                      className={it.done ? `${styles.pchk} ${styles.pchkOn}` : styles.pchk}
                      aria-pressed={it.done}
                      aria-label={it.done ? `撤销今天的打卡：${it.text}` : `今天打卡：${it.text}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        void toggleTodo(it.todoId)
                      }}
                    >
                      {it.done ? '已打卡' : '打卡'}
                    </button>
                  )}
                  <span className={styles.ptext} onClick={(e) => e.stopPropagation()}>
                    {it.text}
                  </span>
                  {it.days > 0 && (
                    <span className={styles.pdays} onClick={(e) => e.stopPropagation()}>
                      {it.days} 天
                    </span>
                  )}
                  <span
                    className={styles.pdots}
                    aria-hidden="true"
                    title="最近 6 天（最右一格为今天）"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {it.recent.map((on, i) => (
                      <span key={i} className={on ? `${styles.pdot} ${styles.pdotOn}` : styles.pdot} />
                    ))}
                  </span>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
