/**
 * 桌面提醒桥（v8.118）——只在 Tauri 壳里生效。
 *
 * 为什么不用 `@tauri-apps/api`：网页/PWA 构建不需要多带一份 SDK，
 * withGlobalTauri 已经把 `window.__TAURI__` 注进来了，这里只做薄封装。
 * 非桌面环境所有调用都是 no-op，设置页也据此隐藏这一组。
 */
import type { DigestSlot } from '@/core/notify'

interface TauriGlobal {
  core?: {
    invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>
  }
  event?: {
    listen: <T = unknown>(
      name: string,
      cb: (e: { payload: T }) => void
    ) => Promise<() => void>
  }
}

function g(): TauriGlobal | undefined {
  return (window as unknown as { __TAURI__?: TauriGlobal }).__TAURI__
}

/** 是否运行在桌面壳里 */
export function desktopShell(): boolean {
  return !!g()?.core?.invoke
}

export async function dnInvoke<T>(
  cmd: string,
  args?: Record<string, unknown>
): Promise<T | null> {
  const core = g()?.core
  if (!core) return null
  try {
    return await core.invoke<T>(cmd, args)
  } catch (e) {
    console.error(`[notify] invoke ${cmd} failed`, e)
    return null
  }
}

export async function dnListen<T>(name: string, cb: (p: T) => void): Promise<void> {
  const ev = g()?.event
  if (!ev) return
  try {
    await ev.listen<T>(name, (e) => cb(e.payload))
  } catch (e) {
    console.error(`[notify] listen ${name} failed`, e)
  }
}

/** Rust 发来的摘要请求 */
export interface DigestRequest {
  requestId: number
  slot: DigestSlot
}
