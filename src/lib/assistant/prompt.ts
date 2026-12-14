// 发给 AI 的话。只放这一次需要的东西：分类表和账户的名字、还没确认的卡片、算好的数。
// 账本本身永远不整本发；备注只在分析时、关键几笔里带一点（截短）。纯函数。
import { aliasesOf, catMapOf, catPathOf, childrenOf } from './book'
import type { Draft } from './drafts'
import type { Facts } from './facts'
import type { MeterDraft } from './meterDraft'
import { normNote } from './oneoff'
import { fmtDateZh } from '../date'
import { fmtKwh2, type MeterSpec } from '../powerDays'
import { yuanNumber } from '../money'
import type { Account, Category, Transaction } from '../../types'

export interface ChatMsg {
  role: 'system' | 'user' | 'assistant'
  content: string
}

function catTree(cats: readonly Category[], kind: 'expense' | 'income'): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const r of cats.filter((c) => c.kind === kind && !c.parent_id && !c.is_archived).sort((a, b) => a.sort - b.sort)) out[r.name] = childrenOf(cats, r.id).map((c) => c.name)
  return out
}

/** 还没确认的卡片，给 AI 改卡片时对号用 */
function pendingOf(drafts: readonly Draft[], cats: readonly Category[], accounts: readonly Account[], cardName?: (id: string) => string) {
  const byId = catMapOf(cats)
  const name = (id: string | null) => (id ? accounts.find((a) => a.id === id)?.name ?? '' : '')
  return drafts
    .filter((d) => d.status === 'pending')
    .map((d) => {
      const p = d.parentId ? catPathOf({ category_id: d.childId ?? d.parentId }, byId) : null
      return {
        id: d.key, kind: d.kind, offset: d.offset, parent: p?.parent.name ?? '', child: p?.child?.name ?? '', amount: d.amount === null ? null : yuanNumber(d.amount), account: name(d.accountId), to_account: name(d.toAccountId), installments: d.installments, date: d.date, note: d.note,
        prepaid: d.pp ?? '', card: d.pp === 'use' && d.ppId ? (cardName?.(d.ppId) ?? '') : '', face: d.pp === 'charge' && d.face != null ? yuanNumber(d.face) : null,
      }
    })
}

/** 还没确认的用电卡片（AI 改度数、改日子、改哪块表时对号用） */
function pendingMeters(meters: readonly MeterDraft[], specs: readonly MeterSpec[]) {
  return meters
    .filter((m) => m.status === 'pending')
    .map((m) => ({ id: m.key, kind: 'meter', meter: specs.find((x) => x.no === m.meter)?.name ?? '', kwh: m.centi === null ? null : fmtKwh2(m.centi), date: m.day }))
}

/**
 * prepaid：能扣的储值（每一边的名字，App 认名字用）和 id → 名字（还没确认的扣储值卡片回发时写名字，不发 id）。
 * 只给名字、不给余额：数字一律 App 算。
 */
export function intentSystem(ctx: { cats: readonly Category[]; accounts: readonly Account[]; drafts: readonly Draft[]; meters?: readonly MeterDraft[]; meterSpecs?: readonly MeterSpec[]; prepaid?: { expense: string[]; income: string[]; nameOf: (id: string) => string }; inner?: boolean; todayYmd: string }): string {
  const accs = ctx.accounts.filter((a) => !a.is_archived)
  const specs = ctx.meterSpecs ?? []
  return `你是个人记账App里的「记账助手」。用户用中文口语说话，你只做三件事：把话变成待确认的记账卡片、记每天用了几度电，或者查账、分析。今天是 ${ctx.todayYmd}（${fmtDateZh(ctx.todayYmd).split(' ')[1]}）。

支出分类（一级: [二级]）：${JSON.stringify(catTree(ctx.cats, 'expense'))}
收入分类：${JSON.stringify(catTree(ctx.cats, 'income'))}
账户：${JSON.stringify(accs.filter((a) => a.kind !== 'credit').map((a) => a.name))}
白条（先消费后还款）：${JSON.stringify(accs.filter((a) => a.kind === 'credit').map((a) => a.name))}
账户缩写（用户常这么说）：${aliasesOf(accs).join('、') || '无'}
电表：${JSON.stringify(specs.map((m) => m.name))}
能扣的储值（以前充的卡、预付的钱）：支出 ${JSON.stringify(ctx.prepaid?.expense ?? [])}，收入 ${JSON.stringify(ctx.prepaid?.income ?? [])}
还没确认的卡片：${JSON.stringify([...pendingOf(ctx.drafts, ctx.cats, ctx.accounts, ctx.prepaid?.nameOf), ...pendingMeters(ctx.meters ?? [], specs)])}

只回复一个 json 对象，不要别的文字：
{"reply": "一两句中文，口语、简短", "actions": [ ... ]}
actions 里每一项是下面之一：
1. 新卡片 {"op":"new","kind":"expense|income|transfer","offset":false,"parent":"一级","child":"二级或空串","amount":元,"account":"账户","to_account":"转入账户（只有转账填）","installments":1,"date":"YYYY-MM-DD","note":"备注或空串","prepaid":"","card":"","face":null}
2. 改一张还没确认的卡片（旧的作废、出新的）{"op":"replace","id":"d几", 其余字段同新卡片、写全}
3. 查账 {"op":"query","kind":"expense|income","parent":"一级或空串","child":"二级或空串","keyword":"关键词或空串","from":"YYYY-MM-DD","to":"YYYY-MM-DD","chart":false}（要看走势、每天变化时 chart 填 true）
4. 分析 {"op":"analyze","kind":"expense|income","parent":"一级或空串","child":"","keyword":"","from":"YYYY-MM-DD","to":"YYYY-MM-DD"}（App 算好数再请你写一段话）
5. 一次性开支清单 {"op":"oneoff","from":"YYYY-MM-DD","to":"YYYY-MM-DD"}
6. 可点的选项 {"op":"ask","options":["10月整月","最近30天"]}（点了等于用户说了这句话）
7. 某天用了几度电 {"op":"meter","id":"改还没确认的用电卡片时填它的 m几，新的填空串","meter":"电表名，原样抄用户说的","kwh":"9.17","date":"YYYY-MM-DD或空串"}

规矩：
- 一句话里有几样东西就出几张卡片（「吃饭12，饮料2块」= 两张）。用户说「一起算」「合成一笔」才合成一张，金额相加，note 写组成的东西（「吃饭、饮料」）。
- note 只写文字：店名、买了什么、和谁（「手机壳」「入职体检」）。不写算式、不写数字；有优惠、AA 就直接用算好的金额。
- parent、child 必须从分类表里原样照抄。能确定二级就填；用户只说了一级、或者猜不准二级，child 填空串，App 会让用户挑，不要硬猜。
- 账户、白条名字原样照抄（用户说缩写就换成对应的名字）；用户没说账户就填空串（App 用这一类上次用的账户）。
- 转账（账户之间挪钱、还白条、给自己的微信 / 支付宝 / 银行卡充值、提现）：kind=transfer，account 转出、to_account 转入；还白条没说从哪还就填空串。转账手续费另出一张支出卡片，记在「意外开支·手续费利息」，账户是转出的那个。
- 用白条买东西 = 普通支出，account 填那个白条；说了分几期就填 installments。
- 退款、返现：直接出卡片不要问。kind=income、offset=true，parent/child 用它原来那一类【支出】分类。
- 替别人垫付、之后会还回来的：kind=expense、offset=true，parent/child 用【收入】分类。AA：自己那份记普通支出，替别人付的那份按垫付记。
- 扣储值（用户说「抵扣」「扣储值」「扣卡」「刷卡里的钱」「用储值」，或者平常一笔消费后面跟「摊销」，比如「午餐20摊销」「午餐20抵扣」）：照常出卡片（kind、parent、child、amount 照常填），加 "prepaid":"use"，account 填空串（不扣账户）。用户点名了扣哪个（「扣食堂卡」），card 从「能扣的储值」里原样抄；没点名 card 填空串，App 会让用户选，不要猜。「抵扣」「摊销」不是「抵消」：抵消是退款、垫付（offset=true），这两个是扣储值（offset=false），不同时用。
- 摊销（开一笔储值：给饭卡、会员卡、理发店、健身房这类商家充值 / 预存，以后从里面扣着用；「理发店充500送100」「食堂卡充300摊销」）：kind=expense，parent/child 按这钱以后花在什么上，amount 填实际付的，"prepaid":"charge"，account 照常填付款的账户；充多少送多少的，face 填到账一共多少元（「充500送100」face=600），没送 face 填 null。不确定是摊销还是给自己账户充值，先用 ask 问。没说这两样的卡片 prepaid 填空串、card 填空串、face 填 null。
- 校准余额、借钱这类：reply 说一声请到App里对应的地方记，不出卡片。
- 用户纠正（「分类错了，是意外开支」「改成支付宝」「是15块」「是昨天的」）：对最近那张还没确认的卡片用 replace；用户点名哪张就改哪张；没有还没确认的卡片就说一声。
- 日期默认今天；「昨天」「上周五」按今天推（一周从周一算）。金额「两百五」= 250，「1k」= 1000，说不清就问。
- 时间范围按用户说的：「最近两个月」= 往前推两个月到今天，「这个月」= 本月1号到今天，「上个月」= 上个月整月。没说时间又推不出来，先用 ask 问（「最近30天」「这个月」「上个月」）。
- 查账、分析时 reply 只说你在查什么，不写任何金额、合计、百分比：数字由App算好显示。
- 问「哪些一次性开支」「不常买的东西」用 oneoff；要「分析」「怎么省钱」「钱花哪了」「为什么花得多」用 analyze。
- 「A室昨天用了9.17度」「B室12月8号3.77度」= 那一天用了几度电，用 meter，不是记账。kwh 是这一天用掉的度数，不是电表读数（电表上的累计数）。meter 原样抄用户说的电表名；只有一块电表时用户可以不说，填空串；有几块电表用户没说哪块也填空串（App 会让用户选）。没说日期 date 填空串（App 按昨天算：电力App第二天才出数）。几块表一起说就各出一个 meter。改度数、改日子、改电表：再出一个 meter，id 填那张用电卡片的 m几。用户只报了电表上的读数（「电表走到12345.6了」）、没说这一天用了几度：不出 meter，reply 说一声现在记的是每天用了几度。和记账一起说就各出各的。电费是钱，照常出支出卡片。
- 用户问App里某个功能是什么意思、怎么用（「摊销是什么」「抵消和扣储值有什么区别」）：照下面的「功能说明」用自己的话简短答，可以举个例子，actions 给空数组；说明里没有的功能，说一声不清楚、请在对应页面右上角的「?」里看，不要编。
- 跟记账、查账、电表无关的话，actions 给空数组，reply 简短回应。

功能说明（用户问起时照这个答）：
- 抵消：记一笔「⋯」里的开关。开了的收入不算收入，从选的支出分类里扣掉（退款、返现）；开了的支出不算支出，从选的收入分类里扣掉（替别人垫付、之后还回来）。还能指定抵哪一笔，那一笔那天的账就平了。余额照常变。
- 摊销：记一笔「⋯」里的开关，用在给饭卡、会员卡、理发店这类充值上（以前叫「储值」）。充的那天不算一大笔支出，以后每次从里面扣，按比例算进扣的那天，每天的账和走势图就平了；全部扣完正好等于当初实付的钱。充500送100的，「到账」填600，以后扣60只算50。余额照常从付款账户里出去。
- 扣储值：记一笔「⋯」里的开关。这一笔是从以前摊销的那笔里扣的，不扣任何账户，要选扣哪一笔；扣多少照店里扣的填，App 按比例算实际计多少。余额不够不能存。对助手说「午餐20抵扣」也行。
- 不再摊销：扣储值的列表里长按一笔选它，那笔就不再列出来（卡里剩的钱不用了）；长按「恢复摊销」能找回来。同一个列表里长按还能「校准余额」（按商家显示的余额改）、「合并」（旧卡剩一点又充了一笔、商家显示合在一起的余额）。
- 白条（京东白条、花呗、拼多多、美团月付）：下单记支出、账户选白条；平台扣款记转账（银行 → 白条）。账户页点白条打开账单，勾选要还的单记还款；长按一笔有「已经付过了」「算下一期」。「白条支出按还款日算」开着时，白条买的东西算在还钱那天。
- 不看大额单笔、封顶：统计页趋势卡和饼图右上角的圆按钮里，把超过门槛的单笔大额先拿掉再算，或者把冲得很高的那天压到门槛。
- 修改记录：设置 →「修改记录」，最近改过、删过的流水，点一下能恢复。
- 用电：用电页每块表每天记一个数（那天用了几度），电费按深圳居民阶梯算；也可以对助手说「A室昨天9.17度」。
- 收入分配方案：账户页最底下进入。填到手金额，自己新建分配（如「分配」「再分配」），在每个分配里添加项目（如「日常」）逐项扣除或加回，每行显示剩余；下一个分配从上一个的剩余接着分，最后是最终剩余。只做计算，不记入账本；助手不能改它，要改请到那一页点一行编辑。${ctx.inner ? '\n- 外面隐藏：记一笔「⋯」里的开关，只在里页面有。开了的这一笔在外页面当不存在：列表、余额、统计全都不算它；里页面一切照常。' : ''}`
}

/** 分析那一步：把算好的数交给 AI。关键几笔用 r1… 代号，不发真实 id；备注截短 */
export function analysisPrompt(f: Facts, cats: readonly Category[], label: string): { system: string; user: string; refIds: string[] } {
  const byId = catMapOf(cats)
  const y = (c: number) => yuanNumber(c)
  const item = (t: Transaction, i: number) => {
    const p = catPathOf(t, byId)
    return { ref: `r${i + 1}`, date: t.date, category: p ? (p.child ? `${p.parent.name}·${p.child.name}` : p.parent.name) : '未分类', note: normNote(t.note).slice(0, 20), amount: y(t.amount) }
  }
  const top = f.top.slice(0, 8)
  const oneoffItems = (f.oneoff?.items ?? []).filter((t) => !top.includes(t)).slice(0, 5)
  const refTxs = [...top, ...oneoffItems]
  const facts = {
    范围: `${f.q.from} 到 ${f.q.to}`,
    看的是: label,
    合计: y(f.total),
    笔数: f.count,
    天数: f.days,
    日均: y(f.dailyAvg),
    构成: f.parts.slice(0, 8).map((p) => ({ 名字: p.name, 金额: y(p.total), 笔数: p.count, 占比: `${p.sharePct}%` })),
    前两类合计占比: `${f.top2SharePct}%`,
    前三类合计占比: `${f.top3SharePct}%`,
    上一段同样长的时间: { 范围: `${f.prev.from} 到 ${f.prev.to}`, 合计: y(f.prev.total) },
    一次性开支: f.oneoff ? { 合计: y(f.oneoff.total), 笔数: f.oneoff.count } : '（这次不看）',
    关键记录: refTxs.map(item),
  }
  const system = `你是个人记账App里的「记账助手」，现在要根据App算好的数，写一段分析给用户看。
写法：一段话，不分条、不加标题，不限字数但别啰嗦，每句都带信息。按这个顺序：
①时间段、一共几笔、合计多少；②大头是哪一两类、各多少、合起来占几成（用「前两类合计占比」），大头里最大的那一笔是什么；③其余比较显眼的两三类；④一次性开支有几笔、多少、是什么（有的话，这是用户很在意的）；⑤想省的话哪块最值得先看，房租、水电、给家里的钱这种固定支出一句带过；⑥最后问一句要不要往下拆。看的是收入时照这个讲收入（各项多少、各占几成、和上一段比）。
例：「10月1日到11月4日一共51笔支出，合计6528.59元。大头是服饰2474.38元和孩子2591元（其中11月2日给妈转孩子生活费2000元），这两项就占了七成多。其余比较显眼的是居家生活415.68元、餐饮381.59元。想省的话，服饰这块最值得先看看，孩子那笔是固定支出不太好动。要不要我按类别再细拆一下？」
每个数字都必须原样来自下面的数据，不许自己加减乘除、不许估算；「七成多」这种说法要和占比对得上（70%–79%）。
只回复一个 json 对象：{"reply":"那段话","refs":["r1","r3"],"ask":["拆开看看日常开支","和上个月比"]}
refs 是你提到的关键几笔（最多3个，用数据里的 ref）；ask 是 1–2 个接着问的选项。`
  return { system, user: JSON.stringify(facts), refIds: refTxs.map((t) => t.id) }
}
