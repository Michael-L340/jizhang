import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { AccountIcon } from '../components/AccountIcon'
import { AssistantRow } from '../components/AssistantButton'
import { Sheet } from '../components/Sheet'
import { changePassword, friendlyError } from '../lib/api'
import { backupHealth, backupLine, CACHE_WARN_RATIO } from '../lib/backup'
import { backupFilename, buildCsv, buildJson, exportTrustworthy, parseImport, readExportMeta, shareOrDownload, STALE_EXPORT_WARNING } from '../lib/csv'
import { fmtDateZh, fmtIsoZh, nowIso, today } from '../lib/date'
import { changedCount } from '../lib/prefs'
import { checkForUpdate, hardReload } from '../lib/sw'
import { RestoreFailed, useStore } from '../lib/store'
import type { Snapshot } from '../types'
import { effectiveSwipe, readSwipe, SWIPE_LABEL, swipeOptions, writeSwipe, type SwipeConfig } from '../lib/gesture'
import { outerList } from '../lib/facade'

/**
 * 可点的状态格右上角的小转圈箭头。
 * 三个格子长得一模一样，其中两个能点一个不能，不给记号根本看不出来
 * ——用户原话：「同步看不出是个按钮」。
 */
function TapMark() {
  return (
    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" className="inline-block ml-1 align-[-1px]">
      <path d="M20 12a8 8 0 1 1-2.4-5.7M20 3.5V8h-4.5" />
    </svg>
  )
}

export function Settings() {
  const nav = useNavigate()
  // 按需订阅：原来 useStore() 全订阅，每次 toast/同步/记账都会重渲染整个设置页
  const accounts = useStore((st) => st.accounts)
  const categories = useStore((st) => st.categories)
  const transactions = useStore((st) => st.transactions)
  const lastSync = useStore((st) => st.lastSync)
  const syncing = useStore((st) => st.syncing)
  const refresh = useStore((st) => st.refresh)
  const signOut = useStore((st) => st.signOut)
  const updateAccount = useStore((st) => st.updateAccount)
  const importSnapshot = useStore((st) => st.importSnapshot)
  const mode = useStore((st) => st.mode)
  const [swipe, setSwipe] = useState<SwipeConfig>(() => readSwipe())
  const [swipePick, setSwipePick] = useState<'left' | 'right' | null>(null)
  const restoreSnapshot = useStore((st) => st.restoreSnapshot)
  const showToast = useStore((st) => st.showToast)
  const syncFailed = useStore((st) => st.syncFailed)
  const syncError = useStore((st) => st.syncError)
  const syncRetrying = useStore((st) => st.syncRetrying)
  const loaded = useStore((st) => st.loaded)
  const cacheBytes = useStore((st) => st.cacheBytes)
  const cacheDegraded = useStore((st) => st.cacheDegraded)
  const cacheQuota = useStore((st) => st.cacheQuota)
  const outboxUnsaved = useStore((st) => st.outboxUnsaved)
  const backup = useStore((st) => st.backup)
  const backupFailed = useStore((st) => st.backupFailed)
  const outboxCount = useStore((st) => st.outboxCount)
  const loadBackupStatus = useStore((st) => st.loadBackupStatus)
  // 备份状态一天才变一次，进这一页时读一次就够。它走 auth.getUser()，是一次真正的网络请求，
  // 不要塞进 refresh() 那套时序机制里跟着每次同步跑。
  // checked 是为了别在那半秒里先显示「还没有过自动备份」——备份好好的，闪一句这个会吓人。
  // 初值看 store 里有没有现成结果：来回切页面时不该再闪一次「读取中」。
  const [backupChecked, setBackupChecked] = useState(() => backup !== null || backupFailed)
  useEffect(() => {
    void loadBackupStatus().finally(() => setBackupChecked(true))
  }, [loadBackupStatus])
  const health = backupHealth(backup?.at ?? null, nowIso())
  /** 这次导出的东西信不信得过：本次会话成功同步过、且最近一次没失败 */
  const trustworthy = exportTrustworthy({ loaded, syncFailed })
  const facade_adjusts = useStore((st) => st.facade_adjusts)
  const meter_readings = useStore((st) => st.meter_readings)
  const meter_notes = useStore((st) => st.meter_notes)
  const meter_days = useStore((st) => st.meter_days)
  const prefs = useStore((st) => st.prefs)
  const change_log = useStore((st) => st.change_log)
  // 「参数」那一行的副标题：最常看的那一项 + 改过几项
  const prefsChanged = changedCount(prefs)
  // 「生活」那组里用电记录的副标题：记到哪天（2026-12-11 起按天记）
  const lastPowerDay = useMemo(() => meter_days.reduce<string | null>((a, d) => (a === null || d.day > a ? d.day : a), null), [meter_days])
  const snapshot = useMemo(
    () => ({ accounts, categories, transactions, facade_adjusts, meter_readings, meter_notes, meter_days, prefs, change_log }),
    [accounts, categories, transactions, facade_adjusts, meter_readings, meter_notes, meter_days, prefs, change_log],
  )
  // 外页面导出的 CSV 只有外页面那本账（藏掉的、校准行都不在）：导出不能成为绕过外页面的口子
  const csvSnapshot = useMemo(() => ({ ...snapshot, transactions: outerList(transactions, accounts, mode) }), [snapshot, transactions, accounts, mode])
  const [busy, setBusy] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  // 用 ref 不用 state：setMode 之后要立刻 click()，ref 是同步的，不用等重渲染
  const modeRef = useRef<'merge' | 'restore'>('merge')
  // 导入失败的信息要留在屏幕上。toast 只有 5 秒，而这段话用户需要读完并照着做
  const [importErr, setImportErr] = useState('')
  const [pwOpen, setPwOpen] = useState(false)
  const [pw0, setPw0] = useState('')
  const [pw1, setPw1] = useState('')
  const [pw2, setPw2] = useState('')
  const [pwErr, setPwErr] = useState('')
  const [pwDone, setPwDone] = useState(false)

  const stat = useMemo(() => {
    const roots = categories.filter((c) => !c.parent_id && !c.is_archived)
    return {
      expenseRoots: roots.filter((c) => c.kind === 'expense').length,
      incomeRoots: roots.filter((c) => c.kind === 'income').length,
    }
  }, [categories])

  async function submitPassword() {
    setPwErr('')
    if (!pw0) return setPwErr('请输入当前密码')
    if (pw1.length < 6) return setPwErr('密码至少6位')
    if (pw1 !== pw2) return setPwErr('两次输入不一致')
    setBusy('pw')
    try {
      await changePassword(pw1, pw0)
      setPwOpen(false)
      setPw0('')
      setPw1('')
      setPw2('')
      // 不用一闪而过的 toast：自动备份拿的是这个密码去登录，不同步过去当晚就开始失败。
      // 用户 2026-09-15 要求「改密码的时候蹦出来提示」，所以改成一张必须点掉的弹层。
      setPwDone(true)
    } catch (e) {
      setPwErr(friendlyError(e))
    } finally {
      setBusy('')
    }
  }

  /**
   * 同步状态不可靠时不要静默导出：导出的是本机缓存，可能比云端少几百条，
   * 而用户拿它做「整库恢复」就会真的丢账。但也不能直接禁止——他可能正是在没网时想留个副本。
   */
  function exportAllowed(): boolean {
    return trustworthy || window.confirm(STALE_EXPORT_WARNING)
  }

  async function exportCsv() {
    if (!exportAllowed()) return
    setBusy('csv')
    try {
      const r = await shareOrDownload(backupFilename('csv', today(), trustworthy), buildCsv(csvSnapshot), 'text/csv')
      showToast(r === 'shared' ? '已打开分享' : '已下载CSV')
    } finally {
      setBusy('')
    }
  }

  async function exportJson() {
    if (!exportAllowed()) return
    setBusy('json')
    try {
      const content = buildJson(snapshot, { synced: trustworthy, lastSync })
      const r = await shareOrDownload(backupFilename('json', today(), trustworthy), content, 'application/json')
      showToast(r === 'shared' ? '已打开分享' : '已下载JSON备份')
    } finally {
      setBusy('')
    }
  }

  function pickFile(mode: 'merge' | 'restore') {
    modeRef.current = mode
    setImportErr('')
    fileRef.current?.click()
  }

  async function importJson(file: File) {
    const restore = modeRef.current === 'restore'
    setBusy('import')
    setImportErr('')
    try {
      const text = await file.text()
      // 第一步：解析并逐条校验，这一步没过就一个字节都不往云端发。
      // 整库恢复是先删光再重建，文件里只要有一行数据库不收，账本就真没了（校验规则见 lib/validate.ts）
      let snap: Snapshot
      try {
        snap = parseImport(text)
        if (restore && (!snap.accounts.length || !snap.categories.length)) {
          throw new Error('文件缺少账户或分类，不是完整备份')
        }
      } catch (e) {
        setImportErr(`${friendlyError(e)}。已中止，云端数据未改动。`)
        return
      }
      if (restore) {
        // 两种「这次恢复不太踏实」都要当面说清楚，用户仍可以坚持
        const meta = readExportMeta(text)
        const warn: string[] = []
        // 0011 之前的老备份里根本没有电表读数这一节：整库恢复会先删光云端的读数、再一条都写不回来。
        // 文件比功能早不是用户的错，现在的读数原样保留（写进要恢复的快照里）
        if (!/"meter_readings"\s*:/.test(text) && meter_readings.length) {
          snap = { ...snap, meter_readings }
          warn.push(`此备份早于「用电记录」功能，不含电表读数；现有${meter_readings.length}条读数保留不变。`)
        }
        // 0013 之前的备份没有用电备注这一节，同理原样保留
        if (!/"meter_notes"\s*:/.test(text) && meter_notes.length) {
          snap = { ...snap, meter_notes }
          warn.push(`此备份不含用电备注；现有${meter_notes.length}条备注保留不变。`)
        }
        // 0019 之前的备份没有每天用量这一节，同理原样保留
        if (!/"meter_days"\s*:/.test(text) && meter_days.length) {
          snap = { ...snap, meter_days }
          warn.push(`此备份不含每日用电；现有${meter_days.length}条记录保留不变。`)
        }
        // 0014 之前的备份没有参数这一节，同理原样保留
        if (!/"prefs"\s*:/.test(text) && prefs.length) {
          snap = { ...snap, prefs }
          warn.push(`此备份不含参数设置；现有${prefs.length}项参数保留不变。`)
        }
        // 0017 之前的备份没有修改和删除记录：现有的原样保留（只是记录，不用特意提）
        if (!/"change_log"\s*:/.test(text)) snap = { ...snap, change_log }
        if (meta.synced === false) warn.push('注意：此备份导出时未与云端同步（已标记「未同步」），数据可能不完整。')
        if (!trustworthy) warn.push('注意：本次启动后尚未同步成功。若恢复中途失败，会回退到本机当前数据，可能少于云端。')
        // 待传队列不会被恢复清掉——那几笔是用户真记过的账，丢了没处找。
        // 但恢复完它们会补传上去，结果是「备份 + 这几笔」，得先说清楚，不能让人以为恢复完就是备份原样。
        if (outboxCount > 0) warn.push(`注意：有${outboxCount}笔未上传，恢复后会自动上传，最终结果为「备份文件+这${outboxCount}笔」，而非备份原样。`)
        const ok = window.confirm(
          `整库恢复会先删除云端现有的${accounts.length}个账户、${categories.length}个分类、${csvSnapshot.transactions.length}条流水、${meter_readings.length}条电表读数、${meter_days.length}条每日用电，` +
            `再按此文件重建为${snap.accounts.length}个账户、${snap.categories.length}个分类、${snap.transactions.length}条流水、${snap.meter_readings.length}条电表读数、${snap.meter_days.length}条每日用电。\n\n` +
            (warn.length ? `${warn.join('\n\n')}\n\n` : '') +
            '文件已逐条校验通过。中途断网会自动回退到操作前状态。\n\n请确认备份文件已妥善保存。是否继续？',
        )
        if (!ok) return
        await restoreSnapshot(snap)
        showToast('整库恢复完成')
      } else {
        const ok = window.confirm(
          `合并导入${snap.accounts.length}个账户、${snap.categories.length}个分类、${snap.transactions.length}条流水。` +
            '仅导入云端没有的记录，已有记录（同ID）不会被覆盖。是否继续？',
        )
        if (!ok) return
        await importSnapshot(snap)
        showToast('导入完成')
      }
    } catch (e) {
      // RestoreFailed 的 message 已经把云端现在什么状态、下一步该干什么说全了，原样显示
      setImportErr(
        e instanceof RestoreFailed
          ? e.message
          : `${restore ? '整库恢复' : '导入'}失败：${friendlyError(e)}。已写入的部分不会自动撤销，可用同一文件重新导入（同ID覆盖）。`,
      )
    } finally {
      setBusy('')
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  // 上限不一定知道（IndexedDB 的配额要问浏览器，老浏览器问不到）：知道才算百分比、画进度条，不知道就只报占了多少
  const cachePct = cacheQuota ? Math.min(100, Math.round((cacheBytes / cacheQuota) * 100)) : null
  const cacheWarn = cacheDegraded || (cacheQuota !== null && cacheBytes > cacheQuota * CACHE_WARN_RATIO)
  // 还没写过（0）就画一道杠：光秃秃一个「0」看着像坏了
  const cacheCell = cacheBytes <= 0 ? '—' : cachePct === null ? fmtBytes(cacheBytes) : cachePct < 1 ? '<1%' : `${cachePct}%`
  const backupTone = !backupChecked || backupFailed || health === 'none' ? 'muted' : health === 'stale' ? 'warn' : 'ok'
  const backupText = !backupChecked ? '读取中…' : backupFailed ? '读取失败' : health === 'ok' ? '正常' : health === 'stale' ? '可能已停止' : '未启用'
  // 状态卡下面那一行：有问题说问题，没问题就报一句上次备份
  const statusNote = outboxUnsaved && outboxCount > 0
    ? `有${outboxCount}笔未上传且本机保存失败，请勿关闭App，联网后会自动上传。`
    : syncFailed
    ? syncRetrying
      ? '正在自动重试…'
      : `同步失败${syncError ? `：${syncError}` : ''}`
    : backupChecked && backupFailed
      ? '备份状态读取失败，请点「自动备份」重试'
      : cacheDegraded
        ? '本机缓存写入失败，云端不受影响'
        : cacheWarn
          ? '本机缓存即将用满，云端不受影响'
          : backupChecked
            ? backupLine(backup, nowIso())
            : ''
  const [accOpen, setAccOpen] = useState(false)
  const assetsCount = accounts.filter((a) => a.kind !== 'credit').length

  return (
    <div className="px-4 pb-8">
      <div className="flex items-center justify-between pt-4 pb-1">
        <span className="text-2xl font-bold">设置</span>
        <button type="button" className="text-sm text-brand-ink px-2 py-1" onClick={() => nav(-1)}>
          返回
        </button>
      </div>
      {/* 「返回」留在第一行，助手第二行（用户 2026-11-28 定的） */}
      <AssistantRow className="mb-3" />

      {/* 状态卡：同步 / 备份 / 缓存 三格并排，一眼看健康度。细节只在出问题时才展开成一句话。 */}
      <div className="card p-3 mb-3">
        <div className="grid grid-cols-3 gap-1.5">
          <button type="button" className="rounded-xl bg-bg px-2.5 py-2 text-left active:opacity-60" onClick={() => void refresh()}>
            <span className="block text-[10.5px] text-muted">
              同步
              <TapMark />
            </span>
            <span className={`block text-[13px] font-semibold ${syncFailed ? 'text-expense' : ''}`}>
              <Dot tone={syncing ? 'muted' : syncFailed ? 'bad' : lastSync ? 'ok' : 'muted'} />
              {syncing ? '同步中…' : syncFailed ? '失败' : lastSync ? fmtIsoZh(lastSync) : '未同步'}
            </span>
          </button>
          <button
            type="button"
            className="rounded-xl bg-bg px-2.5 py-2 text-left active:opacity-60"
            onClick={() => {
              setBackupChecked(false)
              void loadBackupStatus().finally(() => setBackupChecked(true))
            }}
          >
            <span className="block text-[10.5px] text-muted">
              自动备份
              <TapMark />
            </span>
            <span className={`block text-[13px] font-semibold ${backupTone === 'warn' ? 'text-adjust' : ''}`}>
              <Dot tone={backupTone === 'ok' ? 'ok' : backupTone === 'warn' ? 'warn' : 'muted'} />
              {backupText}
            </span>
          </button>
          <div className="rounded-xl bg-bg px-2.5 py-2">
            <span className="block text-[10.5px] text-muted">本机缓存</span>
            <span className={`block num text-[13px] font-semibold ${cacheWarn ? 'text-expense' : ''}`}>{cacheCell}</span>
            {cachePct === null ? null : (
              <span className="block h-1 rounded-full bg-line overflow-hidden mt-1">
                {/* 占了就至少画 1%，否则刚换到 IndexedDB 那几十 GB 的上限下这根条永远是空的，看着像坏了 */}
                <span className="block h-full rounded-full" style={{ width: `${cacheBytes > 0 ? Math.max(1, cachePct) : 0}%`, background: cacheDegraded ? 'var(--color-expense)' : cacheWarn ? 'var(--color-adjust)' : 'var(--color-brand-ink)' }} />
              </span>
            )}
          </div>
        </div>
        {statusNote ? <div className={`text-[11px] mt-2 ${syncFailed && syncRetrying && !(outboxUnsaved && outboxCount > 0) ? 'text-adjust' : (outboxUnsaved && outboxCount > 0) || syncFailed || cacheWarn || (backupChecked && backupFailed) ? 'text-expense' : backupTone === 'warn' ? 'text-adjust' : 'text-muted'}`}>{statusNote}</div> : null}
        {/* 核对备份和恢复结果时要拿这两个数去对，别只留百分比 */}
        <div className="text-[11px] text-muted mt-1 num">
          共{csvSnapshot.transactions.length}条记录 · 缓存{fmtBytes(cacheBytes)}
          {cacheQuota !== null ? ` / ${fmtBytes(cacheQuota)}` : null}
        </div>
      </div>

      <Group title="分类与账户">
        <Item icon="🏷️" label="分类管理" hint={`支出${stat.expenseRoots}类 · 收入${stat.incomeRoots}类`} onClick={() => nav('/categories')} />
        <Item icon="💳" label="账户" hint={`${assetsCount}个资产 · ${accounts.length - assetsCount}个白条`} onClick={() => setAccOpen(true)} />
      </Group>

      <Group title="生活">
        <Item icon="⚡" label="用电记录" hint={lastPowerDay ? `记到${fmtDateZh(lastPowerDay, false)}` : '暂无记录'} onClick={() => nav('/power')} />
        {/* 设置 → 参数（2026-11-09，用户看效果图选「甲 · 单独一页」：以后参数会越来越多，设置页只多这一行）。和里外页面无关，两边一样 */}
        <Item icon="🎚️" label="参数" hint={prefsChanged ? `已修改${prefsChanged}项` : '全部默认'} onClick={() => nav('/params')} />
        {/* 修改和删除记录（0017，用户 2026-12-10）：最近二十次，能恢复 / 改回 */}
        <Item icon="🕘" label="修改记录" hint="最近20次，可恢复" onClick={() => nav('/changes')} />
      </Group>

      <Group title="备份与恢复">
        {trustworthy ? null : <div className="text-xs text-expense leading-relaxed py-2 border-b border-line">还没同步过，导出的可能不是最新的。</div>}
        <Item icon="📤" label="导出 CSV" hint="Excel 可打开" action={busy === 'csv' ? '…' : '导出'} onClick={exportCsv} />
        {/* JSON 备份是完整账本，只在里页面给；外页面不给这一项（不是改成外页面那本账：半份备份拿去「整库恢复」会丢账） */}
        {mode === 'inner' ? <Item icon="🗂️" label="导出 JSON 备份" hint={trustworthy ? '完整备份，可用于恢复' : '会标记为「未同步」'} action={busy === 'json' ? '…' : '导出'} onClick={exportJson} /> : null}
        {/* 导入和恢复也只在里页面：和 JSON 备份一样，外页面不碰整本账 */}
        {mode === 'inner' ? <Item icon="📥" label="合并导入" hint="只补回云端没有的记录，现有的一条不动" action={busy === 'import' ? '…' : '选文件'} onClick={() => pickFile('merge')} /> : null}
        {mode === 'inner' ? <Item icon="♻️" label="整库恢复" hint="先清空，再按备份文件重建" action={busy === 'import' ? '…' : '选文件'} danger onClick={() => pickFile('restore')} /> : null}
        {importErr ? <div className="text-xs text-expense leading-relaxed py-2">{importErr}</div> : null}
      </Group>
      {/* 放在 Group 外面：隐藏元素也算 :last-child，留在卡片里会让最后一行多一条分隔线 */}
      <input ref={fileRef} type="file" accept="application/json,.json" className="hidden" onChange={(e) => e.target.files?.[0] && importJson(e.target.files[0])} />

      <Group title="滑动手势">
        {/* 动作清单和显示的文案都要过 gesture.ts：外页面下清单里没有 hide 那一项、配置了它也显示成「不用」（死规则，gesture.test.ts 守着这页不许出现那四个字，注释也算） */}
        <Item icon="👈" label="左滑" action={SWIPE_LABEL[effectiveSwipe(swipe, mode).left]} onClick={() => setSwipePick('left')} />
        <Item icon="👉" label="右滑" action={SWIPE_LABEL[effectiveSwipe(swipe, mode).right]} onClick={() => setSwipePick('right')} />
      </Group>

      <Group title="账号">
        {mode === 'inner' ? <Item icon="🔑" label="修改密码" onClick={() => setPwOpen(true)} /> : null}
        <Item
          icon="🔄"
          label="检查更新"
          hint={`当前版本${__APP_VERSION__}`}
          action={busy === 'upd' ? '检查中…' : '检查'}
          onClick={async () => {
            setBusy('upd')
            const r = await checkForUpdate()
            setBusy('')
            showToast(r === 'unsupported' ? '此浏览器不支持自动更新' : '检查完成，有新版本会在顶部提示')
          }}
        />
        <Item
          icon="🧹"
          label="强制刷新"
          action="刷新"
          onClick={async () => {
            if (!window.confirm('清空程序缓存并重新加载？需要联网，账本数据和登录状态不受影响。')) return
            try {
              await hardReload()
            } catch (e) {
              // 没信号时不能往下走：清掉缓存又加载不回来，App 会变成打不开的白屏
              showToast(friendlyError(e))
            }
          }}
        />
        <Item
          icon="🚪"
          label="退出登录"
          hint={outboxCount > 0 ? `有${outboxCount}笔未上传，退出后会丢失` : undefined}
          action="退出"
          danger
          onClick={async () => {
            // 退出会清掉待传队列（换账号后把上一个账号的记录传过去是灾难），
            // 所以还有没传上去的时候必须说清楚，不能只说「云端不受影响」
            const warn =
              outboxCount > 0
                ? `有${outboxCount}笔未上传，退出登录后会丢失且无法恢复。确定退出？`
                : '确定退出登录？本机缓存会被清除，云端数据不受影响。'
            if (window.confirm(warn)) {
              await signOut()
              nav('/')
            }
          }}
        />
      </Group>

      <Sheet open={accOpen} onClose={() => setAccOpen(false)} title="账户">
        <div className="flex flex-col">
          {accounts
            .slice()
            .sort((a, b) => a.sort - b.sort)
            .map((a) => (
              <button
                key={a.id}
                type="button"
                className="flex items-center gap-3 py-2.5 text-left border-t border-line first:border-t-0"
                onClick={async () => {
                  const name = window.prompt('账户名称', a.name)?.trim()
                  if (name && name !== a.name) await updateAccount(a.id, { name })
                }}
              >
                <AccountIcon name={a.name} size={30} />
                <span className="flex-1 text-[15px]">{a.name}</span>
                <span className="text-xs text-muted">{a.kind === 'credit' ? '白条 · ' : ''}重命名</span>
              </button>
            ))}
        </div>
      </Sheet>

      <Sheet open={pwDone} onClose={() => setPwDone(false)} title="密码已修改，需同步备份">
        <div className="rounded-xl bg-expense-soft text-expense text-[13px] leading-relaxed px-3.5 py-2.5 mb-3">
          自动备份仍在使用旧密码，<b>今晚起会失败</b>，直至同步新密码。
        </div>
        <ol className="text-sm leading-relaxed list-decimal pl-5 mb-3 space-y-1">
          <li>在电脑上打开「记账」项目文件夹的终端</li>
          <li>
            运行 <code className="bg-bg rounded px-1.5 py-0.5 text-[13px]">npm run backup:password</code>
          </li>
          <li>粘贴新密码并按回车</li>
        </ol>
        <div className="text-xs text-muted mb-3">如未及时同步，次日会收到GitHub的备份失败邮件，届时补做即可。</div>
        <button type="button" className="w-full rounded-2xl bg-brand text-on-brand py-3 font-semibold" onClick={() => setPwDone(false)}>
          我知道了
        </button>
      </Sheet>

      <Sheet open={swipePick !== null} onClose={() => setSwipePick(null)} title={swipePick === 'left' ? '左滑操作' : '右滑操作'}>
        <div className="flex flex-col">
          {swipeOptions(mode).map((a) => {
            const on = swipePick !== null && effectiveSwipe(swipe, mode)[swipePick] === a
            return (
              <button
                key={a}
                type="button"
                className="flex items-center justify-between py-3 border-b border-line last:border-0 text-left"
                onClick={() => {
                  if (swipePick) {
                    const next = { ...swipe, [swipePick]: a }
                    setSwipe(next)
                    writeSwipe(next)
                  }
                  setSwipePick(null)
                }}
              >
                <span className="text-[15px]">{SWIPE_LABEL[a]}</span>
                {on ? <span className="text-brand-ink font-bold">✓</span> : null}
              </button>
            )
          })}
        </div>
      </Sheet>

      <Sheet open={pwOpen} onClose={() => setPwOpen(false)} title="修改密码">
        <input className="w-full rounded-xl bg-bg px-4 py-3 mb-2" type="password" autoComplete="current-password" placeholder="当前密码" value={pw0} onChange={(e) => setPw0(e.target.value)} />
        <input
          className="w-full rounded-xl bg-bg px-4 py-3 mb-2"
          type="password"
          autoComplete="new-password"
          placeholder="新密码（至少6位）"
          value={pw1}
          onChange={(e) => setPw1(e.target.value)}
        />
        <input
          className="w-full rounded-xl bg-bg px-4 py-3 mb-2"
          type="password"
          autoComplete="new-password"
          placeholder="确认新密码"
          value={pw2}
          onChange={(e) => setPw2(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && submitPassword()}
        />
        {pwErr ? <div className="text-sm text-expense mb-2">{pwErr}</div> : null}
        <div className="rounded-xl bg-brand-soft text-brand-ink text-[13px] leading-relaxed px-3.5 py-2.5 mb-3">
          <b>修改后需同步至自动备份</b>，完成后会提示步骤。其他设备1小时内需重新登录。
        </div>
        <button type="button" disabled={busy === 'pw'} className="w-full rounded-2xl bg-brand text-on-brand py-3 font-semibold disabled:opacity-40" onClick={submitPassword}>
          {busy === 'pw' ? '提交中…' : '确认修改'}
        </button>
      </Sheet>
    </div>
  )
}

function fmtBytes(n: number): string {
  if (n <= 0) return '0'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`
  // IndexedDB 的配额动辄几十 GB
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`
}

function Dot({ tone }: { tone: 'ok' | 'warn' | 'bad' | 'muted' }) {
  const bg = tone === 'ok' ? 'var(--color-income)' : tone === 'warn' ? 'var(--color-adjust)' : tone === 'bad' ? 'var(--color-expense)' : 'var(--color-muted)'
  return <span className="inline-block w-1.5 h-1.5 rounded-full mr-1 align-[1px]" style={{ background: bg }} />
}

function Group(props: { title: string; children: React.ReactNode }) {
  return (
    <div className="mb-3">
      <div className="text-[11px] text-muted px-1 mb-1.5 tracking-wide">{props.title}</div>
      <div className="card px-4">{props.children}</div>
    </div>
  )
}

/** 一行：小图标 + 标题/说明 + 右侧动作文字（没有 action 就是 › ）。整行可点。 */
function Item(props: { icon: string; label: string; hint?: string; action?: string; danger?: boolean; onClick: () => void }) {
  return (
    <button type="button" className="w-full flex items-center gap-3 py-3 border-b border-line last:border-0 text-left" onClick={props.onClick}>
      <span className="w-7 h-7 rounded-lg bg-brand-soft flex items-center justify-center text-[15px] shrink-0">{props.icon}</span>
      <span className="flex-1 min-w-0">
        <span className={`block text-[15px] ${props.danger ? 'text-expense' : ''}`}>{props.label}</span>
        {props.hint ? <span className="block text-xs text-muted truncate">{props.hint}</span> : null}
      </span>
      <span className={`text-sm shrink-0 ${props.action ? (props.danger ? 'text-expense' : 'text-brand-ink') : 'text-muted'}`}>{props.action ?? '›'}</span>
    </button>
  )
}
