// 助手的语音输入（2026-12-11）：用手机浏览器自带的语音识别（SpeechRecognition / webkitSpeechRecognition），不花钱、不要新密钥。
// 识别出来的字边说边填进输入框，人看过再点发送；不自动发。浏览器没有这个功能就不显示麦克风。
// 拼字、错误文案是纯函数（voice.test.ts 守着）；useDictation 只管开关识别。
import { useEffect, useRef, useState } from 'react'

/** 浏览器语音识别对象里用到的那几样（各家浏览器的类型不全，自己写一份） */
interface Rec {
  lang: string
  interimResults: boolean
  continuous: boolean
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}
type RecCtor = new () => Rec

/** 这个浏览器的语音识别；没有 = null（node 里也是 null） */
export function speechCtor(w: unknown = typeof window === 'undefined' ? undefined : window): RecCtor | null {
  if (!w || typeof w !== 'object') return null
  const o = w as Record<string, unknown>
  const c = o.SpeechRecognition ?? o.webkitSpeechRecognition
  return typeof c === 'function' ? (c as RecCtor) : null
}

/** 这一次识别到现在说了什么：几段接起来（interimResults 时最后一段还会变） */
export function transcriptOf(results: ArrayLike<ArrayLike<{ transcript: string }>>): string {
  let said = ''
  for (let i = 0; i < results.length; i++) said += results[i][0]?.transcript ?? ''
  return said
}

/** 输入框里原来有字就用「，」接在后面（「中午吃饭25」说完、再按一下补「饮料3块」） */
export function joinSaid(base: string, said: string): string {
  const b = base.trim()
  const s = said.trim()
  if (!b) return s
  if (!s) return b
  return /[，,。.！!？?；;、]$/.test(b) ? `${b}${s}` : `${b}，${s}`
}

/** 识别出错时提示什么；用户自己停的（aborted）不提示 = null */
export function voiceErrorText(code: string): string | null {
  switch (code) {
    case 'aborted':
      return null
    case 'not-allowed':
    case 'service-not-allowed':
      return '无法使用麦克风，可改用键盘上的语音输入'
    case 'no-speech':
      return '没有听到声音'
    case 'audio-capture':
      return '找不到麦克风'
    case 'network':
      return '语音识别连接失败'
    default:
      return '语音识别不可用'
  }
}

/**
 * 按一下开始听，说完自己停（或再按一下停）。get 读输入框现在的字，set 写回去，onError 弹提示。
 * 卸载时 abort（不再往已经没了的输入框里写）。
 */
export function useDictation(get: () => string, set: (t: string) => void, onError: (msg: string) => void) {
  const [listening, setListening] = useState(false)
  const rec = useRef<Rec | null>(null)
  useEffect(
    () => () => {
      const r = rec.current
      rec.current = null
      r?.abort()
    },
    [],
  )
  const supported = speechCtor() !== null

  function start(): boolean {
    const C = speechCtor()
    if (!C || rec.current) return false
    const base = get()
    let r: Rec
    try {
      r = new C()
    } catch {
      onError(voiceErrorText('') ?? '')
      return false
    }
    r.lang = 'zh-CN'
    r.interimResults = true
    r.continuous = false
    r.onresult = (e) => {
      if (rec.current !== r) return
      set(joinSaid(base, transcriptOf(e.results)))
    }
    r.onerror = (e) => {
      const msg = voiceErrorText(e.error)
      if (msg && rec.current === r) onError(msg)
    }
    r.onend = () => {
      if (rec.current !== r) return
      rec.current = null
      setListening(false)
    }
    rec.current = r
    try {
      r.start()
    } catch {
      rec.current = null
      onError(voiceErrorText('') ?? '')
      return false
    }
    setListening(true)
    return true
  }
  /** 说完了：停下来，已经识别到的字留着 */
  function stop() {
    rec.current?.stop()
  }
  /** 作废（发送了、关弹层了）：后面再来的字不要了 */
  function cancel() {
    const r = rec.current
    if (!r) return
    rec.current = null
    setListening(false)
    r.abort()
  }
  return { supported, listening, start, stop, cancel }
}
