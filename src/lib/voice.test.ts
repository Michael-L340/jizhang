import { describe, expect, it } from 'vitest'
import { joinSaid, speechCtor, transcriptOf, voiceErrorText } from './voice'

describe('助手语音输入（2026-12-11）', () => {
  it('识别出的字接在输入框原来的字后面，中间一个「，」；原来没字就是说的那句', () => {
    expect(joinSaid('', '中午吃饭25')).toBe('中午吃饭25')
    expect(joinSaid('  ', '中午吃饭25')).toBe('中午吃饭25')
    expect(joinSaid('中午吃饭25', '饮料3块')).toBe('中午吃饭25，饮料3块')
    expect(joinSaid(' 中午吃饭25 ', ' 饮料3块')).toBe('中午吃饭25，饮料3块')
    // 原来就以标点结尾：不再多加一个
    expect(joinSaid('中午吃饭25，', '饮料3块')).toBe('中午吃饭25，饮料3块')
    // 还没识别出字：原来的不动、不挂一个逗号
    expect(joinSaid('中午吃饭25', '')).toBe('中午吃饭25')
  })
  it('一次识别的几段接起来（边说边出的那段也算）', () => {
    expect(transcriptOf([[{ transcript: '中午吃饭' }], [{ transcript: '25' }]])).toBe('中午吃饭25')
    expect(transcriptOf([])).toBe('')
  })
  it('出错提示：用户自己停的不提示，权限、没声音、没麦克风、连不上各说各的，其他一句兜底', () => {
    expect(voiceErrorText('aborted')).toBeNull()
    expect(voiceErrorText('not-allowed')).toBe('无法使用麦克风，可改用键盘上的语音输入')
    expect(voiceErrorText('service-not-allowed')).toBe('无法使用麦克风，可改用键盘上的语音输入')
    expect(voiceErrorText('no-speech')).toBe('没有听到声音')
    expect(voiceErrorText('audio-capture')).toBe('找不到麦克风')
    expect(voiceErrorText('network')).toBe('语音识别连接失败')
    expect(voiceErrorText('language-not-supported')).toBe('语音识别不可用')
  })
  it('浏览器有 SpeechRecognition 或 webkitSpeechRecognition 才显示麦克风；都没有 = null', () => {
    class R {}
    class W {}
    expect(speechCtor({ SpeechRecognition: R })).toBe(R)
    expect(speechCtor({ webkitSpeechRecognition: W })).toBe(W)
    expect(speechCtor({ SpeechRecognition: R, webkitSpeechRecognition: W })).toBe(R)
    expect(speechCtor({})).toBeNull()
    expect(speechCtor({ SpeechRecognition: 'x' })).toBeNull()
    expect(speechCtor(undefined)).toBeNull()
    // node 里没有 window
    expect(speechCtor()).toBeNull()
  })
})
