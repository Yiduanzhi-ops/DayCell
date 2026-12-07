// @vitest-environment jsdom
/**
 * v8.120 确认浮层：桌面端 window.confirm 在 WKWebView 里恒 false，
 * 这里锁住 askConfirm 的语义（无宿主时兜底、有宿主时走浮层）。
 */
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { ConfirmHost, askConfirm } from './confirm'

afterEach(cleanup)

describe('confirm 浮层', () => {
  it('没有挂 ConfirmHost 时退回 window.confirm（Web/单测兼容）', async () => {
    const spy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    await expect(askConfirm('删掉？')).resolves.toBe(true)
    expect(spy).toHaveBeenCalledWith('删掉？')
    spy.mockRestore()
  })

  it('挂载后点「删除」返回 true，点「取消」返回 false', async () => {
    render(<ConfirmHost />)

    const yes = askConfirm('删除待办「取鞋」？')
    const dlg = await screen.findByRole('alertdialog')
    expect(dlg).toHaveAttribute('aria-label', '删除待办「取鞋」？')
    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    await expect(yes).resolves.toBe(true)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()

    const no = askConfirm('删除待办「取鞋」？')
    await screen.findByRole('alertdialog')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await expect(no).resolves.toBe(false)
  })

  it('按 Esc 等同取消', async () => {
    render(<ConfirmHost />)
    const p = askConfirm('清空当天复盘？')
    await screen.findByRole('alertdialog')
    fireEvent.keyDown(window, { key: 'Escape' })
    await expect(p).resolves.toBe(false)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })
})
