// 账户图标的形状与大小必须统一。
// 用户实测反馈：两个银行的图标和微信/支付宝「形状大小不一样」——
// 底板一个是圆、一个是圆角方，而招行的图形右边还挂着六条横杠会把重心带偏。
// 这里守住的是「以后加别的银行时不会又歪掉」。
import { describe, expect, it } from 'vitest'
import { accountColor, accountTint, BRANDS, brandOf } from './AccountIcon'

const box = (vb: string) => vb.trim().split(/\s+/).map(Number)

describe('账户图标', () => {
  it('每个 viewBox 都接近正方形，否则图形会偏在一边', () => {
    for (const [name, b] of Object.entries(BRANDS)) {
      const [, , w, h] = box(b.viewBox)
      expect(w / h, `${name} 的 viewBox 是 ${b.viewBox}`).toBeGreaterThan(0.93)
      expect(w / h, `${name} 的 viewBox 是 ${b.viewBox}`).toBeLessThan(1.07)
    }
  })

  it('每个图形都填满自己的 viewBox，所以同一个 scale 下渲染出来一样大', () => {
    // 路径的坐标不能明显超出 viewBox，也不能只占一小块
    for (const [name, b] of Object.entries(BRANDS)) {
      const [x0, y0, w, h] = box(b.viewBox)
      const nums = (b.path.match(/-?\d*\.?\d+/g) ?? []).map(Number)
      const max = Math.max(...nums.map(Math.abs))
      expect(max, `${name} 的路径坐标超出 viewBox 太多`).toBeLessThanOrEqual(Math.max(x0 + w, y0 + h) * 1.02)
    }
  })

  it('同一种底板下大小占比一致，不能一个大一个小', () => {
    // 深色底板上的白标要留出一圈底色，浅色底板上的标可以做大，两者视觉重量才接近。
    for (const [name, b] of Object.entries(BRANDS)) {
      const [lo, hi] = b.plate === 'brand' ? [0.55, 0.62] : [0.7, 0.85]
      expect(b.scale, `${name}（${b.plate} 底板）`).toBeGreaterThanOrEqual(lo)
      expect(b.scale, `${name}（${b.plate} 底板）`).toBeLessThanOrEqual(hi)
    }
  })

  it('四个账户的配色方向统一——并排时不能一深一浅', () => {
    // 2026-09-04 用户拍板：宁可银行标志是负片，也要四个并排看起来是一套
    const plates = new Set(['WECHAT', 'ALIPAY', 'BOC', 'CMB'].map((k) => BRANDS[k].plate))
    expect(plates.size).toBe(1)
    // 工行例外：用户 2026-12-02 指定官方的白底红标（拿工行 App 图标说「这个才是」）
    expect(BRANDS.ICBC.plate).toBe('light')
  })

  it('招行图标右侧那六条横线必须保留——它们是标志的一部分', () => {
    // 真实标志是「红圆 + 白色 M + 右侧横向渐变条」。2026-09-04 两次误判：
    // 先当成中文字样的残留裁掉，又因为一次被截断的网络抓取以为官方没有。
    // 横线的特征是路径末尾一串 `m…l2.3 5.1h…` 的横条，最右伸到 x=246。
    expect(BRANDS.CMB.path).toContain('H246')
    expect(box(BRANDS.CMB.viewBox)[2]).toBe(246)
    // 六条，缺一条都不行
    expect(BRANDS.CMB.path.match(/ m[\d.-]+ ?[\d.-]+l2[\d.]* 5\.1/g)?.length ?? 0).toBeGreaterThanOrEqual(5)
  })

  it('认得出五个资产账户，且颜色各不相同', () => {
    const names = ['中国银行', '招商银行', '工商银行', '支付宝', '微信']
    const colors = names.map(accountColor)
    expect(new Set(colors).size).toBe(5)
    expect(brandOf('中行')).toBe(brandOf('中国银行'))
    expect(brandOf('招行')).toBe(brandOf('招商银行'))
    // 工行用自己的标（2026-12-02），不再是通用银行图标换个颜色
    expect(brandOf('工行')).toBe(BRANDS.ICBC)
    expect(brandOf('工商银行')).toBe(BRANDS.ICBC)
  })

  it('格子底色看得见，又不至于压过卡片', () => {
    // 首页四个账户格子的底 = 品牌色兑白。两头都得守住：
    // 兑得太淡（比如退回 bg-bg 那种）在白卡片上就分不开；兑得太浓会盖过上面的总资产数字。
    const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
    for (const name of ['中国银行', '招商银行', '工商银行', '支付宝', '微信']) {
      const t = accountTint(name)
      expect(t, name).toMatch(/^#[0-9a-f]{6}$/)
      const c = rgb(t)
      // 离纯白至少 8/255，否则等于没上色
      expect(Math.max(...c.map((v) => 255 - v)), `${name} 的底色 ${t} 太淡`).toBeGreaterThanOrEqual(8)
      // 仍然是浅底，灰色的账户名压在上面要读得出
      expect(Math.min(...c), `${name} 的底色 ${t} 太深`).toBeGreaterThanOrEqual(215)
    }
  })

  it('白条圆标是「底板正中放一张透明底位图」，位图本身的居中在 png.test.ts 量像素守', () => {
    // 先后用过 emoji 💳（没居中）和自绘 SVG（居中但风格不配）。现在是用户生成的 3D 图：
    // 渲染层只负责把正方形位图摆在圆底板正中，所以这里守的是「确实走了 inset 那条路」——
    // 一旦被改成和四家平台一样的铺满裁圆，透明底卡片会被拉到圆边上，四角出圆。
    const b = brandOf('白条')
    expect(b.image).toMatch(/brand\/credit-v\d+\.png$/)
    expect(b.imageInset).toBe(true)
    expect(b.plate).toBe('light')
    // 缩放比：太小看不清卡面，太大贴到圆边
    expect(b.scale).toBeGreaterThanOrEqual(0.7)
    expect(b.scale).toBeLessThanOrEqual(0.85)
    expect(brandOf('先用后付')).toBe(b)
  })

  it('不认识的名字有兜底，不会崩', () => {
    expect(brandOf('随便什么').scale).toBeGreaterThan(0)
    expect(accountColor('')).toMatch(/^#[0-9a-f]{6}$/i)
  })

  it('白条平台四家都用官方位图，「白条」两个字用通用卡片', () => {
    expect(brandOf('京东白条').image).toMatch(/brand\/jd-v\d+\.png$/)
    expect(brandOf('拼多多').image).toMatch(/brand\/pdd-v\d+\.png$/)
    expect(brandOf('美团月付').image).toMatch(/brand\/meituan-v\d+\.png$/)
    expect(brandOf('花呗').image).toMatch(/brand\/huabei-v\d+\.png$/)
    expect(brandOf('花呗').imageLight).toBe(true) // 白底标要加边
    // 四家平台铺满裁圆；「白条」分组是透明底卡片放在底板里，两条渲染路径不能混
    for (const n of ['京东白条', '拼多多', '美团月付', '花呗']) expect(brandOf(n).imageInset, n).toBeUndefined()
    // 单色自绘图标不带位图，否则 path 白画了
    for (const [k, b] of Object.entries(BRANDS)) expect(b.image, k).toBeUndefined()
    // 四家颜色（图表里的线和圆点用）各不相同
    expect(new Set(['京东白条', '花呗', '拼多多', '美团月付'].map(accountColor)).size).toBe(4)
  })
})
