// 导出 / 导入。导出优先走系统分享（iOS 主屏 App 里 <a download> 不可靠）。
import type { Account, Category, ChangeEntry, FacadeAdjust, MeterDay, MeterNote, MeterReading, Pref, Snapshot, Transaction } from '../types'
import { migrateFacade } from './facade'
import { fmtYuan } from './money'
import { TX_TYPE_LABEL } from '../types'
import { validateImport } from './validate'

function esc(v: string | null | undefined): string {
  let s = v ?? ''
  // 以 = + - @ 开头的备注在 Excel 里会被当公式执行（「=HYPERLINK(...)」能把人骗去点链接）：前面垫一个单引号，Excel 就当文字
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function buildCsv(snap: Snapshot): string {
  const acc = new Map(snap.accounts.map((a) => [a.id, a.name]))
  const cat = new Map(snap.categories.map((c) => [c.id, c]))
  const header = ['日期', '类型', '金额', '一级分类', '二级分类', '账户', '转入账户', '备注', '分期', '结清', 'ID']
  const lines = [header.join(',')]
  const sorted = [...snap.transactions].sort((a, b) => (a.date === b.date ? (a.created_at < b.created_at ? -1 : 1) : a.date < b.date ? -1 : 1))
  for (const t of sorted) {
    const c = t.category_id ? cat.get(t.category_id) : undefined
    const parent = c?.parent_id ? cat.get(c.parent_id) : c
    const child = c?.parent_id ? c : undefined
    lines.push(
      [
        t.date,
        TX_TYPE_LABEL[t.type],
        fmtYuan(t.amount).replace(/,/g, ''),
        esc(parent?.name),
        esc(child?.name),
        esc(t.account_id ? acc.get(t.account_id) : ''),
        esc(t.to_account_id ? acc.get(t.to_account_id) : ''),
        esc(t.note),
        // 「分期」只写支出的；白条「已经付过了」那种校准借这一列记第几期，不是分期
        t.type === 'expense' && t.installments ? `${t.installments}期` : '',
        // 结清的是哪几单对人没意义（一串 uuid），写单数就够；机器恢复走 JSON 不走 CSV
        // 「外面不显示」的记号不进 CSV：CSV 是给人看的，表头印着这个功能名等于自曝；机器恢复走 JSON，那边带着
        // 收支上的 settles 是「抵消抵的是哪一笔」（2026-12-01），不是结清，这一列只写转账的
        // 勾的分期（0016）写期数：「2单·3期」
        t.type === 'transfer' && (t.settles?.length || t.settle_parts?.length) ? [t.settles?.length ? `${t.settles.length}单` : '', t.settle_parts?.length ? `${t.settle_parts.length}期` : ''].filter(Boolean).join('·') : '',
        t.id,
      ].join(','),
    )
  }
  return '\uFEFF' + lines.join('\n')
}

export interface ExportFile {
  version: 1
  exported_at: string
  /**
   * 导出时本次会话有没有成功同步过云端。false = 这份文件是本机缓存的样子，可能比云端少几笔，
   * 不该拿它做「整库恢复」。字段缺失表示这个文件是加这条标记之前导的，不知道。
   */
  synced?: boolean
  /** 导出时最后一次成功同步的时间；null = 本次会话一次都没成功过 */
  last_sync?: string | null
  accounts: Account[]
  categories: Category[]
  transactions: Transaction[]
  /**
   * 0010：外页面校准记录。新文件一定有；0010 之前导出的没有，读的时候按老偏移量换算（见 parseImport）。
   * CSV 不带它：CSV 是给人看的，多一张「外页面校准」表等于自曝；机器恢复走 JSON。
   */
  facade_adjusts?: FacadeAdjust[]
  /**
   * 0011：电表读数。新文件一定有；0011 之前导出的没有，读的时候按空的收。
   * CSV 不带它：CSV 是流水账，电表读数不是钱。
   */
  meter_readings?: MeterReading[]
  /** 0013：用电每日备注。0013 之前导出的没有，按空的收。CSV 不带它 */
  meter_notes?: MeterNote[]
  /** 0019：用电每天用量。0019 之前导出的没有，按空的收。CSV 不带它 */
  meter_days?: MeterDay[]
  /** 0014：设置 → 参数。0014 之前导出的没有，按空的收。CSV 不带它 */
  prefs?: Pref[]
  /** 0017：修改和删除记录。0017 之前导出的没有，按空的收。CSV 不带它 */
  change_log?: ChangeEntry[]
}

/** meta 不传就不写同步标记（给测试和老调用方留的口子） */
export function buildJson(snap: Snapshot, meta?: { synced: boolean; lastSync: string | null }): string {
  const file: ExportFile = {
    version: 1,
    exported_at: new Date().toISOString(),
    ...(meta ? { synced: meta.synced, last_sync: meta.lastSync } : {}),
    accounts: snap.accounts,
    categories: snap.categories,
    transactions: snap.transactions,
    facade_adjusts: snap.facade_adjusts,
    // 键的顺序要紧：备份脚本（私有仓库）的 buildJson 也是紧跟在 facade_adjusts 后面，两边导出的文件才能逐字节对得上
    meter_readings: snap.meter_readings,
    meter_notes: snap.meter_notes,
    meter_days: snap.meter_days,
    prefs: snap.prefs,
    change_log: snap.change_log,
  }
  return JSON.stringify(file, null, 2)
}

/**
 * 解析并**逐条校验**导入文件；不合法抛错，抛错时一个字节都还没往云端发。
 *
 * 这里必须严，因为「整库恢复」会先删光云端再按这个文件重建：文件是坏的，数据就真没了。
 * 具体每一条规则、以及它对应数据库里的哪句 SQL，见 validate.ts。
 *
 * version 只要求 ≥ 1：以后格式升到 2，老代码读新文件、新代码读老文件都不该被一句
 * 「不是本应用导出的 JSON」拦死——真出事那天手上只有一份老备份是很常见的。
 */
export function parseImport(text: string): Snapshot {
  const obj = JSON.parse(text) as Partial<ExportFile>
  if (!obj || typeof obj.version !== 'number' || obj.version < 1 || !Array.isArray(obj.accounts) || !Array.isArray(obj.categories) || !Array.isArray(obj.transactions)) {
    throw new Error('不是本应用导出的 JSON 文件')
  }
  // 这一节缺失 = 0010 之前导出的老文件；有但不是数组 = 文件坏了
  const hasFacade = obj.facade_adjusts !== undefined
  if (hasFacade && !Array.isArray(obj.facade_adjusts)) throw new Error('不是本应用导出的 JSON 文件')
  // 电表读数同理：缺失 = 0011 之前的老文件，按空的收；有但不是数组 = 文件坏了
  if (obj.meter_readings !== undefined && !Array.isArray(obj.meter_readings)) throw new Error('不是本应用导出的 JSON 文件')
  if (obj.meter_notes !== undefined && !Array.isArray(obj.meter_notes)) throw new Error('不是本应用导出的 JSON 文件')
  if (obj.meter_days !== undefined && !Array.isArray(obj.meter_days)) throw new Error('不是本应用导出的 JSON 文件')
  if (obj.prefs !== undefined && !Array.isArray(obj.prefs)) throw new Error('不是本应用导出的 JSON 文件')
  if (obj.change_log !== undefined && !Array.isArray(obj.change_log)) throw new Error('不是本应用导出的 JSON 文件')
  const snap = validateImport({
    accounts: obj.accounts,
    categories: obj.categories,
    transactions: obj.transactions,
    facade_adjusts: hasFacade ? obj.facade_adjusts : [],
    meter_readings: obj.meter_readings ?? [],
    meter_notes: obj.meter_notes ?? [],
    meter_days: obj.meter_days ?? [],
    prefs: obj.prefs ?? [],
    change_log: obj.change_log ?? [],
  })
  // 老文件按老偏移量换算出外页面校准记录，否则整库恢复完外页面就不修饰了（露馅）。
  // 换算出来的 id 由来源 id 推出，和一次性 SQL 迁移写进云端的是同一批，合并导入不会翻倍。
  if (!hasFacade) snap.facade_adjusts = migrateFacade(snap.accounts, snap.transactions)
  return snap
}

/** 读文件头上的自述：这份备份导出时同步过没有。读不出来就是「不知道」（null） */
export function readExportMeta(text: string): { synced: boolean | null; lastSync: string | null } {
  try {
    const obj = JSON.parse(text) as Partial<ExportFile>
    return { synced: typeof obj?.synced === 'boolean' ? obj.synced : null, lastSync: typeof obj?.last_sync === 'string' ? obj.last_sync : null }
  } catch {
    return { synced: null, lastSync: null }
  }
}

// ── 导出前的自查：这份「完整备份」凭什么叫完整 ──────────────────────
// 导出用的是 store 里的快照。本次打开 App 后一次都没同步成功过的话（没信号、
// Supabase 免费项目休眠、登录过期，或者另一台设备记了账而本机没拉到），
// 那份快照就是本机缓存，可能比云端少几百条，而文件里看不出任何痕迹。
// 用它做「整库恢复」= 先删光云端，再写回一份残缺的——那些账就真没了。
//
// 判据只看 loaded 和 syncFailed：
//   loaded=false     本次会话没成功拉过云端，界面上是缓存，肯定不可信
//   syncFailed=true  最近一次同步失败了，之后云端可能又变过，也不敢保证
// cacheDegraded 故意不算：它说的是「写不进本机缓存」，而导出取的是内存里的快照，
// 只要这次同步成功过，内存里就是新的，和缓存写没写进去无关。

export function exportTrustworthy(s: { loaded: boolean; syncFailed: boolean }): boolean {
  return s.loaded && !s.syncFailed
}

export const STALE_EXPORT_WARNING =
  '本次启动后尚未与云端同步，导出数据可能不是最新的：其他设备的记录、云端尚未下载到本机的记录均不包含在内。\n\n' +
  '建议联网后先点「同步」再导出。此文件会标记为「未同步」，请勿用于整库恢复。\n\n仍要导出吗？'

/** 不可信的导出在文件名上留个记号，免得三个月后分不清哪份是全的 */
export function backupFilename(kind: 'json' | 'csv', day: string, trustworthy: boolean): string {
  const base = kind === 'json' ? '记账备份' : '记账'
  return `${base}-${day}${trustworthy ? '' : '-未同步'}.${kind}`
}

export async function shareOrDownload(filename: string, content: string, mime: string): Promise<'shared' | 'downloaded'> {
  const file = new File([content], filename, { type: mime })
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean }
  if (nav.share && nav.canShare?.({ files: [file] })) {
    try {
      await nav.share({ files: [file], title: filename })
      return 'shared'
    } catch (e) {
      if ((e as { name?: string }).name === 'AbortError') return 'shared'
    }
  }
  const url = URL.createObjectURL(file)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
  return 'downloaded'
}
