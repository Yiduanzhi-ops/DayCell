/**
 * v8.120 自带确认浮层。
 *
 * 为什么不用 window.confirm：桌面壳是 WKWebView + wry 0.57，wry 没有实现
 * WKUIDelegate 的 runJavaScriptAlert/Confirm/TextInputPanel，macOS 上
 * `window.confirm()` 直接返回 false（连框都不弹）。桌面端 7 处删除因此全部点了没反应。
 * 这里改成应用内浮层：三端表现一致，也不再依赖宿主对原生弹窗的实现。
 *
 * 用法：`if (await askConfirm('删除待办「x」？')) ...`
 * 没有挂 <ConfirmHost/>（比如纯单测直接渲染子组件）时退回 window.confirm，保持兼容。
 */
import { useEffect, useState } from 'react'
import type { JSX } from 'react'
import styles from './confirm.module.css'

type Req = { text: string; ok: string; danger: boolean }

let open: ((r: Req | null) => void) | null = null
let settle: ((v: boolean) => void) | null = null

export function askConfirm(text: string, ok = '删除', danger = true): Promise<boolean> {
  if (!open) return Promise.resolve(window.confirm(text))
  return new Promise<boolean>((res) => {
    settle = res
    open?.({ text, ok, danger })
  })
}

export function ConfirmHost(): JSX.Element | null {
  const [req, setReq] = useState<Req | null>(null)

  useEffect(() => {
    open = setReq
    return () => {
      open = null
    }
  }, [])

  useEffect(() => {
    if (!req) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') done(false)
      if (e.key === 'Enter') done(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  function done(v: boolean): void {
    const fn = settle
    settle = null
    setReq(null)
    fn?.(v)
  }

  if (!req) return null
  return (
    <div className={styles.mask} onClick={() => done(false)}>
      <div
        className={styles.card}
        role="alertdialog"
        aria-modal="true"
        aria-label={req.text}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.text}>{req.text}</div>
        <div className={styles.btns}>
          <button type="button" className={styles.cancel} onClick={() => done(false)}>
            取消
          </button>
          <button
            type="button"
            className={req.danger ? `${styles.ok} ${styles.danger}` : styles.ok}
            onClick={() => done(true)}
          >
            {req.ok}
          </button>
        </div>
      </div>
    </div>
  )
}
