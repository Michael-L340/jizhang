// 全项目唯一的数据形状定义。改字段先改这里，再跑 npm run check 看哪里受影响。

export type TxType = 'expense' | 'income' | 'transfer' | 'adjust'
export type CatKind = 'expense' | 'income'

export interface Account {
  id: string
  name: string
  /** credit = 白条：余额为负表示欠款，下单记支出、还款记转账 */
  kind: 'bank' | 'wallet' | 'credit'
  sort: number
  is_archived: boolean
  /**
   * 白条每月几号还款。到期日 = 下单日之后最近的那个还款日（京东 17、花呗和美团 1）。
   * null = 没有固定还款日（拼多多先用后付逐笔扣款），未结清的一律算进本月应还。
   * 1–31，遇到短月由 date.ts 落到当月最后一天。
   */
  repay_day: number | null
  /**
   * 京东白条那种规矩：**这个还款周期里已经还过款之后再下的单，算进下一期**。
   * 平台账单已经出了，新单只能进下一期账单，到期日顺延一个还款日。
   *
   * 只有京东这样（用户 2026-09-09 实测），所以做成账户上的开关而不是全局规则；
   * 也不按账户名判「包含京东」——改个名字行为就会静默变掉。
   * null / false = 不启用。`repay_day` 为空的账户没有周期，这个开关对它没意义。
   *
   * App 判「有没有还过款」只看你自己记的那笔转账（银行 → 白条），读不到平台账单。
   */
  defer_after_repay: boolean | null
  /**
   * 0007，**已退役**（2026-09-27 里外校准分家）：老模型「外页面显示的余额 = 真实余额 + 这个偏移量」。
   * 新模型改用 facade_adjusts 表（见 FacadeAdjust），代码不再读这一列，但**值留在库里不动**：
   * 回退到旧版本时旧代码照常用它；导入 0010 之前的老备份时 parseImport 也靠它换算出外页面校准记录。
   * 整数「分」，null = 没修饰过。
   */
  facade_offset: number | null
}

export interface Category {
  id: string
  kind: CatKind
  parent_id: string | null // null = 一级分类
  name: string
  icon: string | null
  sort: number
  is_archived: boolean
  /** 含义说明，如「通勤、水电、房租」 */
  note: string | null
}

/** 金额单位：分（整数）。只有 adjust 类型允许为负或为 0。 */
export interface Transaction {
  id: string
  date: string // YYYY-MM-DD，北京时间自然日
  type: TxType
  amount: number
  /** 可为空：expense/income 允许不指定账户（不影响任何账户余额）；transfer/adjust 必填 */
  account_id: string | null
  to_account_id: string | null // 仅 transfer
  category_id: string | null // 仅 expense / income
  note: string | null
  /** 白条分期期数，只对白条账户上的支出有意义；null 按 1 期算。第 1 期在下单后最近的还款日，之后每期 +1 个月 */
  installments: number | null
  /**
   * 这笔还款结清了哪几单，存被结清的支出 id。只对「转进白条账户」的转账有意义。
   * 挂在还款这一侧：一次还款只写一条记录，删掉它结清关系跟着消失。
   * 只对「一次还清」的订单用；分期订单按账单走，不参与勾选。指向已删记录的 id 显示时忽略。
   */
  settles: string[] | null
  /**
   * 0009：「外面隐藏」。里页面打的记号，外页面**当这一笔不存在**：列表、余额、余额曲线、
   * 收入支出统计全都不算它（facade.outerTxs 是唯一入口）。里页面一切照常。
   * 做过一版「只藏列表那一行、钱照算」，两套账本对不上，2026-09-16 当天改成一本账。
   * 涉及白条账户的记录不打这个记号（白条不参与里外）。null / false = 正常显示。
   */
  hidden: boolean | null
  /**
   * 0012：「抵消」。收入勾上 = 不算收入、从所选的**支出**分类里扣（退款）；支出勾上 = 不算支出、
   * 从所选的**收入**分类里扣（垫付）。所以这种记录的 category_id 是另一边的分类。
   * 余额照常（钱确实进出了）。统计一律走 compute.netFlow 换算，别自己判。null / false = 普通收支。
   */
  is_offset: boolean | null
  /**
   * 0015：白条订单「算本期 / 算下期」。本期还过款之后才下的单，App 标「可能算下期」，用户逐笔定：
   * 0 = 算本期（提醒不再出现），1 = 算下期（整单顺延一个还款日）。null / 没有 = 没定过，照旧（compute.deferOf）。
   * 可选字段：新建记录不用写；**编辑页改一笔支出时要原样带回去**，不然 api 写 null 就把用户定的抹了。
   */
  due_shift?: number | null
  /**
   * 0016：这笔还款勾了哪几单分期的第几期，每项 `订单id#期数`（2026-12-09 用户：「勾哪期就记哪期」）。
   * 只对「转进白条账户」的转账有意义。creditBill 先把这笔钱给这几期（按到期先后），给满了剩下的才进「往前顶」的池子。
   * 一次还清的单照旧走 settles。null / 没有 = 没指名（这一版之前的还款都是），照旧往前顶。
   */
  settle_parts?: string[] | null
  /**
   * 0018：储值的到账金额（分，含赠送；充 300 送 35 = 33500）。非空 = 这一笔是储值，之后同一边的收支可以扣它（lib/prepaid.ts）。
   * 可选字段：**编辑页改这一笔要原样带回去**，漏带 api 就写 null，储值就没了。
   */
  prepaid_face?: number | null
  /** 0018：储值「不再抵扣」：扣储值的列表里不再列它，已经扣过的照算 */
  prepaid_closed?: boolean | null
  created_at: string // ISO
  /**
   * 内部用，**不存库**：compute.netBook 把「指定了抵哪一笔」的抵消挪到那一笔的日子和分类上时，
   * 在这里留下它自己真正的日子和分类。余额曲线、记账延迟这些看「钱哪天到账」的地方读它（bookedDate），
   * rawFlow 换回原始流水时用它还原。api / 备份 / 缓存都按列名取字段，不会把它写出去。
   */
  booked?: { date: string; category_id: string | null }
  /**
   * 内部用，**不存库**：甲「白条支出按还款日算」（lib/byRepay.ts）把一笔白条支出拆成按还款日的几片、
   * 把还款差额那条校准换成支出时，每一片在这里指回原来那条记录。creditBill 认它换回原始流水；
   * 「不看大额单笔」按原来那笔的金额比。
   */
  split?: Transaction
}

/**
 * 0010：外页面自己的校准记录（里外校准分家，2026-09-27）。
 *
 * 外页面的余额和曲线 = 真实流水 − 藏掉的 − 非白条账户的真实校准 + 这些记录；里页面看不见它。
 * 一条 = 「从 date 这天起，外页面这个账户的余额加 cents」，以前的点不动——和里页面的真实校准一个脾气，
 * 不再是老模型那种一改整条曲线上下移的固定差值（`Account.facade_offset`）。
 *
 * `cents` 是整数「分」，可正可负；数据库里也是整数（bigint），不走元↔分换算，备份脚本就少一处会算错 100 倍的地方。
 * 单独一张表而不是流水表加一列：回退旧版本时旧代码看不见这张表，不会把假校准当真校准算进里页面。
 */
export interface FacadeAdjust {
  id: string
  account_id: string
  date: string // YYYY-MM-DD
  cents: number
  created_at: string // ISO
}

/**
 * 0011：电表读数（设置 → 用电记录）。电表显示的是**累计读数**，越走越大。
 * `centi_kwh` 是整数「0.01 度」：电表上的 3393.4 存成 339340。库里也是整数（bigint），不走小数换算，
 * 相减不会出 0.0999999 的尾巴。`read_at` 是读数那一刻（补记可以填过去的时间），和 created_at 分开。
 * 和记账的几张表没有外键关系，也不参与里外页面（两边看到的一样）。
 */
export interface MeterReading {
  id: string
  read_at: string // ISO
  centi_kwh: number
  created_at: string // ISO
}

/**
 * 0013：用电「每天用了多少度」的每日备注（「没开空调」）。一天最多一条：
 * id 由日期推出（meter.noteIdFor），两台手机写同一天是同一个 id，按 id 覆盖。
 * `day` 是北京日期 YYYY-MM-DD。
 */
export interface MeterNote {
  id: string
  day: string
  note: string
  created_at: string // ISO
}

/**
 * 0019：用电记录按天记（2026-12-11）。一块表一天一行 = 那天用了多少（南网 App 上的日用电量，第二天才出），不是电表读数。
 * `meter` 是电表编号（参数 power.meters 里那块表的 no，永远不改、不复用）；id 由「表 + 日期」推出（powerDays.dayIdFor），
 * 两台手机记同一天是同一行，再记一次 = 改。`centi_kwh` 是整数 0.01 度；`note` 是那天的备注（选填，1–100 字）。
 * 不参与里外页面。
 */
export interface MeterDay {
  id: string
  meter: number
  day: string
  centi_kwh: number
  note: string | null
  created_at: string // ISO
}

export interface Snapshot {
  accounts: Account[]
  categories: Category[]
  transactions: Transaction[]
  /** 0010：外页面校准记录。老备份文件没有这一节，parseImport 会按老偏移量换算出来 */
  facade_adjusts: FacadeAdjust[]
  /** 0011：电表读数。老备份文件没有这一节，按空的收 */
  meter_readings: MeterReading[]
  /** 0013：用电每日备注。老备份文件没有这一节，按空的收（整库恢复时现在的备注原样保留） */
  meter_notes: MeterNote[]
  /** 0019：用电每天用量。老备份文件没有这一节，按空的收（整库恢复时现在的记录原样保留） */
  meter_days: MeterDay[]
  /** 0014：设置 → 参数。老备份文件没有这一节，按空的收（整库恢复时现在的参数原样保留） */
  prefs: Pref[]
  /** 0017：设置 → 修改和删除记录。老备份文件没有这一节，按空的收（整库恢复时现在的记录原样保留） */
  change_log: ChangeEntry[]
}

/** 0017：修改 / 删除记录里动到的一条：哪张表、哪个 id、改之前的样子（null = 这次操作里新加出来的） */
export type ChangeItem =
  | { table: 'transactions'; id: string; before: Transaction | null }
  | { table: 'meter_readings'; id: string; before: MeterReading | null }

/**
 * 0017：设置 → 修改和删除记录的一行 = 一次修改或删除（用户 2026-12-10：「修改+删除，二十个」）。
 * 白条还款连带的差额校准和那笔还款在同一行（lib/changeLog.ts）。
 */
export interface ChangeEntry {
  id: string
  at: string // ISO
  kind: 'edit' | 'delete'
  items: ChangeItem[]
}

/**
 * 0014：设置 → 参数里的一项。id 是 lib/prefs.ts 登记表里写死的（两台手机改同一项是同一行），
 * key 只给人看（备份文件里认得出是哪项）；value 是文字，每一项自己解析，解析不了按默认算。
 */
export interface Pref {
  id: string
  key: string
  value: string
  updated_at: string // ISO
}

export const TX_TYPE_LABEL: Record<TxType, string> = {
  expense: '支出',
  income: '收入',
  transfer: '转账',
  adjust: '校准',
}
