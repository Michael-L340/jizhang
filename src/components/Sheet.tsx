import { useEffect, type ReactNode } from 'react'
import { useKeyboardViewport } from '../lib/hooks'
import { createPortal } from 'react-dom'

interface Props {
  open: boolean
  onClose: () => void
  title?: string
  children: ReactNode
  /** 钉在底下、不跟着滚的一栏（白条面板的「已选 ¥X + 记还款」）。不传就没有 */
  footer?: ReactNode
}

/**
 * 底部弹层。必须挂到 document.body：
 * iOS 上带 -webkit-overflow-scrolling 的滚动容器会把内部 position:fixed 限制在自己范围内，
 * 弹层会被底部导航条截断。
 */
export function Sheet({ open, onClose, title, children, footer }: Props) {
  // 弹层里有输入框（白条底栏的还款金额等）：键盘弹起时摆进看得见的那块，别被键盘盖住
  const kb = useKeyboardViewport(open)
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end justify-center" style={kb ? { top: kb.top, height: kb.height, bottom: 'auto' } : undefined} onClick={onClose}>
      <div className="absolute inset-0 bg-black/35" />
      <div
        className="relative w-full max-w-[430px] bg-card rounded-t-2xl max-h-[86dvh] flex flex-col"
        style={kb ? { maxHeight: Math.max(kb.height - 24, 200) } : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shrink-0 pt-2 pb-1">
          <div className="mx-auto h-1 w-10 rounded-full bg-line" />
          {title ? <div className="px-4 pt-2 text-base font-semibold">{title}</div> : null}
        </div>
        {/* 键盘弹起时整块已经摆在键盘上面，不用再让出底部安全区（不然键盘上方空一条） */}
        <div className={`overflow-y-auto overscroll-contain px-4 ${footer ? 'pb-3' : `pb-4 ${kb ? '' : 'safe-bottom'}`}`}>{children}</div>
        {footer ? <div className={`shrink-0 border-t border-line px-4 pt-2.5 pb-4 ${kb ? '' : 'safe-bottom'} shadow-[0_-6px_16px_rgba(0,0,0,0.04)]`}>{footer}</div> : null}
      </div>
    </div>,
    document.body,
  )
}
