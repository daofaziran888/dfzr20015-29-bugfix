import { MODULE_BY_KEY } from '@/data/modules'
import { allRows, listRows, resetRows, saveRows } from '@/data/local-store'
import type { ActionResult, EntryRow, ModuleMeta, OverviewResult, PageResult } from '@/data/types'
import { domainFor } from '@/domain'

// 会写进数据的「往回走」动作：命中就把这条记录标成异常态，看板上能一眼看出来。
const NEGATIVE_ACTIONS = ['撤回', '撤销', '作废', '拒绝', '驳回', '停用', '忽略', '下线', '回滚']

export function moduleMeta(key: string): ModuleMeta {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) {
    throw new Error(`没有登记名为 ${key} 的业务模块`)
  }
  return meta
}

export function filterRows(rows: EntryRow[], filters: Record<string, string>): EntryRow[] {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  if (pairs.length === 0) {
    return rows
  }
  return rows.filter((row) =>
    pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())),
  )
}

/** 列出模块已登记的动作，供离线队列校验动作名。 */
export function listActions(key: string): string[] {
  return [...moduleMeta(key).actions]
}

/**
 * 动作是否已经在当前档案上生效。只用于读取，不写任何数据；
 * 用于回答「档案是否实际改变」这类回执核对问题。
 */
export function actionApplied(key: string, id: number, action: string): boolean {
  const target = domainFor(key).actionTarget(action)
  if (!target) return false
  const row = getEntry(key, id)
  return Boolean(row) && String(row?.status ?? '') === target
}

export function listEntries(key: string, filters: Record<string, string> = {}): PageResult {
  const matched = filterRows(listRows(key), filters)
  return { items: matched, total: matched.length, page: 1, size: matched.length }
}

export function createEntryDetailed(key: string, values: Record<string, string>): MutationResult {
  const meta = moduleMeta(key)
  const missing = domainFor(key).validate(values)
  if (missing.length) {
    return notFound(`缺少必填字段：${missing.join('、')}`)
  }
  const rows = listRows(key)
  const id = Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
  const entry: EntryRow = {
    id,
    ...Object.fromEntries(meta.fields.map((field) => [field, values[field]?.trim() ?? ''])),
    status: meta.statuses[0],
    pending: true,
    abnormal: false,
  }
  saveRows(key, [...rows, entry])
  return {
    ok: true,
    changed: true,
    message: `${meta.entity}已登记`,
    row: entry,
    before: null,
    targetStatus: meta.statuses[0],
  }
}

export function createEntry(key: string, values: Record<string, string>): ActionResult {
  const result = createEntryDetailed(key, values)
  return { ok: result.ok, message: result.message }
}

/** 按模块字段逐个比对，找出与给定内容完全一致的档案行（用于判断离线登记是否已经落地）。 */
export function findEntryByValues(key: string, values: Record<string, string>): EntryRow | null {
  const meta = moduleMeta(key)
  return (
    listRows(key).find((row) =>
      meta.fields.every((field) => String(row[field] ?? '') === String(values[field] ?? '').trim()),
    ) ?? null
  )
}

export type MutationResult = ActionResult & {
  /** 本次写入是否真的让档案发生了变化（用于生效回执，不能凭动作成功就当成已改动） */
  changed: boolean
  row: EntryRow | null
  before: EntryRow | null
  targetStatus: string | null
}

function notFound(message: string): MutationResult {
  return { ok: false, changed: false, message, row: null, before: null, targetStatus: null }
}

export function getEntry(key: string, id: number): EntryRow | null {
  const rows = listRows(key)
  const index = rows.findIndex((row) => Number(row.id) === id)
  return index < 0 ? null : rows[index]
}

export function findEntry(key: string, field: string, value: string): EntryRow | null {
  return listRows(key).find((row) => String(row[field] ?? '') === value) ?? null
}

/**
 * 把字段改动落到档案上，并如实报告档案有没有被改动。
 * 只允许写模块登记的字段（外加 status），不会碰到同模块的其他记录。
 */
export function updateEntry(
  key: string,
  id: number,
  values: Record<string, string>,
): MutationResult {
  const meta = moduleMeta(key)
  const rows = listRows(key)
  const index = rows.findIndex((row) => Number(row.id) === id)
  if (index < 0) {
    return notFound(`没有找到编号为 ${id} 的${meta.entity}`)
  }
  const before = { ...rows[index] }
  const writable = meta.fields.filter((field) => values[field] !== undefined)
  const status = values.status?.trim()
  if (!writable.length && !status) {
    return { ok: false, changed: false, message: '没有可写入的字段', row: before, before, targetStatus: null }
  }
  if (status && !meta.statuses.includes(status)) {
    return { ok: false, changed: false, message: `没有登记「${status}」这个状态`, row: before, before, targetStatus: null }
  }
  const updated: EntryRow = { ...before }
  for (const field of writable) {
    updated[field] = String(values[field]).trim()
  }
  if (status) {
    const lastStatus = meta.statuses[meta.statuses.length - 1]
    updated.status = status
    updated.pending = status !== lastStatus && status !== '已确认'
  }
  const fieldChanged = writable.some(
    (field) => String(updated[field] ?? '') !== String(before[field] ?? ''),
  )
  const statusChanged = Boolean(status) && String(before.status) !== status
  if (!fieldChanged && !statusChanged) {
    return {
      ok: true,
      changed: false,
      message: `${meta.entity}档案已是目标内容，无需重复写入`,
      row: before,
      before,
      targetStatus: status ?? String(before.status),
    }
  }
  const next = [...rows]
  next[index] = updated
  saveRows(key, next)
  return {
    ok: true,
    changed: true,
    message: `${meta.entity}档案已更新`,
    row: updated,
    before,
    targetStatus: updated.status,
  }
}

export function runActionDetailed(key: string, id: number, action: string): MutationResult {
  const meta = moduleMeta(key)
  const target = domainFor(key).actionTarget(action)
  if (!target) {
    return notFound(`${meta.entity}没有登记「${action}」这个动作`)
  }
  const rows = listRows(key)
  const index = rows.findIndex((row) => Number(row.id) === id)
  if (index < 0) {
    return notFound(`没有找到编号为 ${id} 的${meta.entity}`)
  }
  const hold = meta.hold
  if (hold && action === hold.action) {
    const link = rows[index][hold.match_field]
    if (!link || listRows(hold.source).some(row => row[hold.match_field] === link && row.status === hold.source_status)) {
      return { ...notFound(hold.message), targetStatus: target }
    }
  }
  const before = { ...rows[index] }
  if (String(before.status) === target) {
    return {
      ok: true,
      changed: false,
      message: `${meta.entity}已是「${target}」，未重复写入`,
      row: before,
      before,
      targetStatus: target,
    }
  }
  const lastStatus = meta.statuses[meta.statuses.length - 1]
  const updated: EntryRow = {
    ...before,
    status: target,
    pending: target !== lastStatus && target !== '已确认',
    abnormal: NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb)),
  }
  const next = [...rows]
  next[index] = updated
  saveRows(key, next)
  return {
    ok: true,
    changed: true,
    message: `${meta.entity}已${action}，当前状态「${target}」`,
    row: updated,
    before,
    targetStatus: target,
  }
}

/**
 * 直接把档案移到目标状态（离线续办用）。只写目标状态，不额外改动其他记录；
 * 档案已在目标状态时报告「未改动」，不会重复写入。
 */
export function moveToStatus(
  key: string,
  id: number,
  status: string,
  action = '状态流转',
): MutationResult {
  const meta = moduleMeta(key)
  if (!meta.statuses.includes(status)) {
    return notFound(`${meta.entity}没有登记「${status}」这个状态`)
  }
  const rows = listRows(key)
  const index = rows.findIndex((row) => Number(row.id) === id)
  if (index < 0) {
    return notFound(`没有找到编号为 ${id} 的${meta.entity}`)
  }
  const before = { ...rows[index] }
  if (String(before.status) === status) {
    return {
      ok: true,
      changed: false,
      message: `${meta.entity}已是「${status}」，未重复写入`,
      row: before,
      before,
      targetStatus: status,
    }
  }
  const lastStatus = meta.statuses[meta.statuses.length - 1]
  const updated: EntryRow = {
    ...before,
    status,
    pending: status !== lastStatus && status !== '已确认',
    abnormal: NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb)),
  }
  const next = [...rows]
  next[index] = updated
  saveRows(key, next)
  return {
    ok: true,
    changed: true,
    message: `${meta.entity}已${action}，当前状态「${status}」`,
    row: updated,
    before,
    targetStatus: status,
  }
}

/**
 * 冲突待查材料：旧操作排入时的原状、目标与现在档案的差别。
 * 只读不写，供交接人确认「此前要处理的是哪张档案、做的是什么操作」。
 */
export function describePendingChange(
  key: string,
  id: number,
  action: string,
  expected: { status?: string; fields?: Record<string, string> } = {},
  baseline: { status?: string; fields?: Record<string, string> } = {},
): {
  rowId: number
  entity: string
  action: string
  target: string
  current: string
  differences: { field: string; from: string; to: string; now: string }[]
} {
  const meta = moduleMeta(key)
  const current = getEntry(key, id)
  const differences: { field: string; from: string; to: string; now: string }[] = []
  for (const field of meta.fields) {
    const from = baseline.fields?.[field]
    const to = expected.fields?.[field]
    if (from === undefined || to === undefined || from === to) continue
    differences.push({ field, from, to, now: String(current?.[field] ?? '') })
  }
  return {
    rowId: id,
    entity: meta.entity,
    action,
    target: expected.status ?? '',
    current: current ? String(current.status) : '已不存在',
    differences,
  }
}

export function runAction(key: string, id: number, action: string): ActionResult {
  const result = runActionDetailed(key, id, action)
  return { ok: result.ok, message: result.message }
}

/** 删除档案记录；编号不存在时报告失败，避免把没落地的删除当成已同步。 */
export function deleteEntry(key: string, id: number): MutationResult {
  const meta = moduleMeta(key)
  const rows = listRows(key)
  const index = rows.findIndex((row) => Number(row.id) === id)
  if (index < 0) {
    return notFound(`没有找到编号为 ${id} 的${meta.entity}`)
  }
  const before = { ...rows[index] }
  const next = rows.filter((_, rowIndex) => rowIndex !== index)
  saveRows(key, next)
  return {
    ok: true,
    changed: true,
    message: `${meta.entity}档案已删除`,
    row: null,
    before,
    targetStatus: null,
  }
}

export function resetModule(key: string): PageResult {
  resetRows(key)
  return listEntries(key)
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function exportEntries(
  key: string,
  filters: Record<string, string> = {},
): { filename: string; content: string } {
  const meta = moduleMeta(key)
  const header = ['id', ...meta.fields, 'status']
  const lines = [header.map(csvCell).join(',')]
  for (const row of filterRows(listRows(key), filters)) {
    lines.push([row.id, ...meta.fields.map((field) => row[field] ?? ''), row.status].map(csvCell).join(','))
  }
  return { filename: `${meta.key}.csv`, content: `\uFEFF${lines.join('\n')}` }
}

export function downloadEntries(key: string, filters: Record<string, string> = {}): void {
  const { filename, content } = exportEntries(key, filters)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export function loadOverview(): OverviewResult {
  const rows = allRows()
  const modules = [...MODULE_BY_KEY.values()].map((meta) => {
    const entries = rows[meta.key] ?? []
    return {
      name: meta.name,
      created: entries.length,
      pending: entries.filter((row) => row.pending).length,
      abnormal: entries.filter((row) => row.abnormal).length,
    }
  })
  const cards = [
    { label: '业务模块', value: modules.length },
    { label: '登记总量', value: modules.reduce((sum, item) => sum + item.created, 0) },
    { label: '待处理', value: modules.reduce((sum, item) => sum + item.pending, 0) },
    { label: '异常量', value: modules.reduce((sum, item) => sum + item.abnormal, 0) },
  ]
  return { cards, modules }
}
