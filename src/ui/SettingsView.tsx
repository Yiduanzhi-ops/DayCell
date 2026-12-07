/**
 * 设置页（v8.62）——全屏覆盖层，手机/桌面同构。
 *
 * 用户偏好开关的长期容器：后续所有「由用户自选的显示/行为开关」都放这里。
 * 当前第一项：周视图显示习惯打卡（默认关 = v8.41 现状；开则每周日行列出
 * 该日应打卡的习惯 + 打卡态，仿待办预览，整周统一不特殊化今天）。
 *
 * 存储：repos.settings（localStorage 持久化），切换即时生效（无需重启）。
 */
import type { JSX } from 'react'
import { useApp } from '@/app/context'
import { LEAD_OPTIONS } from '@/core/notify'
import styles from './SettingsView.module.css'

export function SettingsView(): JSX.Element {
  const closeSettings = useApp((s) => s.closeSettings)
  const weekViewHabits = useApp((s) => s.weekViewHabits)
  const setWeekViewHabits = useApp((s) => s.setWeekViewHabits)

  // ---- v9.65：今日视图模块显隐（默认全显）----
  const showTodo = useApp((s) => s.showTodo)
  const showProgress = useApp((s) => s.showProgress)
  const showHabits = useApp((s) => s.showHabits)
  const showNotes = useApp((s) => s.showNotes)
  const showReview = useApp((s) => s.showReview)
  const setSectionVisible = useApp((s) => s.setSectionVisible)

  // ---- v8.118：桌面提醒（只有桌面壳有系统通知，网页/PWA 不显示这一组）----
  const isDesktop = !!import.meta.env.VITE_TAURI
  const desktopNotify = useApp((s) => s.desktopNotify)
  const setDesktopNotify = useApp((s) => s.setDesktopNotify)

  const sections: { key: 'todo' | 'progress' | 'habits' | 'notes' | 'review'; title: string; desc: string; on: boolean }[] = [
    { key: 'todo', title: '待办', desc: '今天要做的事、截止与提醒', on: showTodo },
    { key: 'progress', title: '目标推进', desc: '从目标里挑进来的子任务，每天打一次卡', on: showProgress },
    { key: 'habits', title: '习惯', desc: '每日打卡的习惯清单', on: showHabits },
    { key: 'notes', title: '想法', desc: '随手记的碎片与灵感', on: showNotes },
    { key: 'review', title: '复盘', desc: '今天做了什么、哪里可以更好', on: showReview },
  ]

  return (
    <div className={styles.overlay}>
      <div className={styles.page}>
        <div className={styles.head}>
          <button className={styles.back} onClick={closeSettings}>
            ← 返回
          </button>
          <h1 className={styles.h1}>偏好设置</h1>
          <span className={styles.headSpacer} />
        </div>

        <div className={styles.body}>
          <div className={styles.groupTitle}>周视图</div>
          <div className={styles.group}>
            <div className={styles.row}>
              <div className={styles.rowText}>
                <div className={styles.rowTitle}>周视图显示习惯</div>
                <div className={styles.rowDesc}>周视图每日列出该日应打卡的习惯与完成状态（默认关）</div>
              </div>
              <button
                role="switch"
                aria-checked={weekViewHabits}
                aria-label="周视图显示习惯"
                className={weekViewHabits ? `${styles.switch} ${styles.switchOn}` : styles.switch}
                onClick={() => void setWeekViewHabits(!weekViewHabits)}
              >
                <span className={styles.knob} />
              </button>
            </div>
          </div>

          <div className={styles.groupTitle}>今日视图模块</div>
          <div className={styles.group}>
            {sections.map((it) => (
              <div className={styles.row} key={it.key}>
                <div className={styles.rowText}>
                  <div className={styles.rowTitle}>{it.title}</div>
                  <div className={styles.rowDesc}>{it.desc}</div>
                </div>
                <button
                  role="switch"
                  aria-checked={it.on}
                  aria-label={`显示${it.title}`}
                  className={it.on ? `${styles.switch} ${styles.switchOn}` : styles.switch}
                  onClick={() => void setSectionVisible(it.key, !it.on)}
                >
                  <span className={styles.knob} />
                </button>
              </div>
            ))}
          </div>

          <div className={styles.hint}>关掉的模块只是不在今日视图显示，内容不会删除；想看时随时打开</div>

          {isDesktop && (
            <>
              <div className={styles.groupTitle}>桌面提醒</div>
              <div className={styles.group}>
                <div className={styles.row}>
                  <div className={styles.rowText}>
                    <div className={styles.rowTitle}>每日提醒</div>
                    <div className={styles.rowDesc}>
                      到点用系统通知告诉你今天还剩什么（仅桌面版，数据不出本机）
                    </div>
                  </div>
                  <button
                    role="switch"
                    aria-checked={desktopNotify.enabled}
                    aria-label="每日提醒"
                    className={
                      desktopNotify.enabled
                        ? `${styles.switch} ${styles.switchOn}`
                        : styles.switch
                    }
                    onClick={() => void setDesktopNotify({ enabled: !desktopNotify.enabled })}
                  >
                    <span className={styles.knob} />
                  </button>
                </div>
                <div className={styles.row}>
                  <div className={styles.rowText}>
                    <div className={styles.rowTitle}>早上</div>
                    <div className={styles.rowDesc}>今天本来没安排就静默跳过</div>
                  </div>
                  <input
                    type="time"
                    className={styles.timeInput}
                    value={desktopNotify.morning}
                    disabled={!desktopNotify.enabled}
                    aria-label="早上提醒时间"
                    onChange={(e) => {
                      if (e.target.value) void setDesktopNotify({ morning: e.target.value })
                    }}
                  />
                </div>
                <div className={styles.row}>
                  <div className={styles.rowText}>
                    <div className={styles.rowTitle}>晚上</div>
                    <div className={styles.rowDesc}>全部完成也会发一条收工通知</div>
                  </div>
                  <input
                    type="time"
                    className={styles.timeInput}
                    value={desktopNotify.evening}
                    disabled={!desktopNotify.enabled}
                    aria-label="晚上提醒时间"
                    onChange={(e) => {
                      if (e.target.value) void setDesktopNotify({ evening: e.target.value })
                    }}
                  />
                </div>
              </div>
              <div className={styles.hint}>按本机时区；改完立即生效，错过触发点一小时内仍会补发</div>

              <div className={styles.groupTitle}>待办提醒</div>
              <div className={styles.group}>
                <div className={styles.row}>
                  <div className={styles.rowText}>
                    <div className={styles.rowTitle}>提前提醒</div>
                    <div className={styles.rowDesc}>
                      待办上设了时刻，就在到点前单独提醒一次（只提醒今天）
                    </div>
                  </div>
                  <button
                    role="switch"
                    aria-checked={desktopNotify.todoEnabled}
                    aria-label="待办提前提醒"
                    className={
                      desktopNotify.todoEnabled
                        ? `${styles.switch} ${styles.switchOn}`
                        : styles.switch
                    }
                    onClick={() =>
                      void setDesktopNotify({ todoEnabled: !desktopNotify.todoEnabled })
                    }
                  >
                    <span className={styles.knob} />
                  </button>
                </div>
                <div className={styles.row}>
                  <div className={styles.rowText}>
                    <div className={styles.rowTitle}>提前</div>
                    <div className={styles.rowDesc}>同一分钟的多件会合并成一条</div>
                  </div>
                  <div className={styles.chips} role="group" aria-label="提前多少分钟">
                    {LEAD_OPTIONS.map((m) => (
                      <button
                        key={m}
                        type="button"
                        disabled={!desktopNotify.enabled || !desktopNotify.todoEnabled}
                        aria-pressed={desktopNotify.leadMin === m}
                        className={
                          desktopNotify.leadMin === m
                            ? `${styles.chip} ${styles.chipOn}`
                            : styles.chip
                        }
                        onClick={() => void setDesktopNotify({ leadMin: m })}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <div className={styles.hint}>
                开始型到点就不再发；截止型过了点还会催 30 分钟，免得错过交房租这种事
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
