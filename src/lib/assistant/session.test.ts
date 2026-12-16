// 外页面开着对话时，别的设备把聊到过的一笔设成「外面隐藏」：旧气泡里有它的名字和数，同步一到整段清掉。
import { beforeEach, describe, expect, it } from 'vitest'
import { addBubble, remember, resetSession, useAssistant } from './session'
import { useStore } from '../store'
import type { Transaction } from '../../types'

const tx = (id: string, hidden: boolean | null = null) => ({ id, date: '2026-12-01', type: 'expense', amount: 100, hidden }) as Transaction
const chat = () => addBubble({ who: 'bot', text: '午餐100元', blocks: [] })
const left = () => useAssistant.getState().bubbles.length

describe('对话什么时候清空', () => {
  beforeEach(() => {
    useStore.setState({ mode: 'outer', transactions: [tx('a'), tx('b', true)] })
    resetSession('outer')
    chat()
  })
  it('外页面：看得见的一笔变成藏起来 → 清空', () => {
    useStore.setState({ transactions: [tx('a', true), tx('b', true)] })
    expect(left()).toBe(0)
  })
  it('外页面：先整个消失、再以藏起来的样子同步回来 → 也清空', () => {
    remember([tx('a')]) // 问话时看得见：哪怕只问了余额、上期
    useStore.setState({ transactions: [tx('b', true)] })
    expect(left()).toBe(1)
    useStore.setState({ transactions: [tx('a', true), tx('b', true)] })
    expect(left()).toBe(0)
  })
  it('一般的改动、新加、删掉、本来就藏着的 → 不清', () => {
    useStore.setState({ transactions: [tx('a'), tx('b', true), tx('c')] })
    useStore.setState({ transactions: [tx('b', true), tx('c')] })
    expect(left()).toBe(1)
  })
  it('切换里外 → 清空', () => {
    useStore.setState({ mode: 'inner' })
    expect(left()).toBe(0)
  })
})
