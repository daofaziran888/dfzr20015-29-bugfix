/**
 * 离线同步编排器
 * 离线时写入草稿队列，联网时执行批量同步
 */
import {
  enqueueSync,
  getPendingSyncs,
  getSyncEntries,
  markSynced,
  updateSyncEntry,
  saveDraft,
  getDrafts,
  markDraftUploaded,
} from '@/data/idb-store'
import type { DraftEntry, SyncQueueEntry } from '@/data/idb-store'
import {
  createEntryDetailed,
  deleteEntry,
  describePendingChange,
  findEntryByValues,
  getEntry,
  moduleMeta,
  moveToStatus,
  runActionDetailed,
  updateEntry,
} from '@/api/local-service'
import { domainFor } from '@/domain'
import type { ActionResult, EntryRow } from '@/data/types'

export type SyncStatus = {
  pendingDrafts: number
  pendingSyncItems: number
  lastSyncAt: string | null
  isOnline: boolean
}

let syncStore: SyncStatus = {
  pendingDrafts: 0,
  pendingSyncItems: 0,
  lastSyncAt: null,
  isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
}

export function getSyncStatus(): SyncStatus {
  return { ...syncStore }
}

export function setOnlineStatus(online: boolean): void {
  syncStore.isOnline = online
  if (online && (syncStore.pendingDrafts > 0 || syncStore.pendingSyncItems > 0)) {
    // 联网时自动触发同步（非阻塞）
    performSync().catch(() => {})
  }
}

/**
 * 将离线创建操作入队
 */
export async function queueOfflineCreate(
  moduleKey: string,
  values: Record<string, string>,
): Promise<ActionResult> {
  try {
    const draftId = await saveDraft(moduleKey, values)
    await enqueueSync({
      moduleKey,
      rowId: 0,
      action: 'create',
      payload: values,
      expected: { status: moduleMeta(moduleKey).statuses[0] },
      createdAt: new Date().toISOString(),
    })
    await refreshStatus()
    return { ok: true, message: `已保存为离线草稿（#${draftId}），联网后将自动提交` }
  } catch (error) {
    return { ok: false, message: `离线保存失败：${error instanceof Error ? error.message : '未知错误'}` }
  }
}

/** 登记入队，与工作台登记表单的离线分支共用同一套快照规则。 */
export async function queueOfflineCreateEntry(
  moduleKey: string,
  values: Record<string, string>,
): Promise<ActionResult> {
  return queueOfflineAction(moduleKey, 0, '登记', values)
}

/**
 * 将离线动作（登记 / 状态流转 / 字段更正 / 删除）排入队列。
 * expected 是离线那一刻的目标状态与字段快照，回执核对时用它判断档案是否真的走到了目标。
 */
export async function queueOfflineAction(
  moduleKey: string,
  rowId: number,
  action: string,
  payload: Record<string, string> = {},
  expected: SyncQueueEntry['expected'] = {},
): Promise<ActionResult> {
  try {
    const meta = moduleMeta(moduleKey)
    const actionKind: SyncQueueEntry['action'] =
      action === '删除' ? 'delete' : action === '登记' ? 'create' : 'update'
    if (actionKind === 'create') {
      const missing = domainFor(moduleKey).validate(payload)
      if (missing.length) {
        return { ok: false, message: `缺少必填字段：${missing.join('、')}` }
      }
    }
    const isAction = meta.actions.includes(action)
    const current = actionKind === 'create' ? null : getEntry(moduleKey, rowId)
    const targetStatus = isAction
      ? meta.actionTargets[action]
      : (expected.status ?? (current ? String(current.status) : meta.statuses[0]))
    const baseline = current
      ? {
          status: String(current.status),
          fields: Object.fromEntries(
            meta.fields.map((field) => [field, String(current[field] ?? '')]),
          ),
        }
      : undefined
    const expectedFields = { ...(expected.fields ?? {}) }
    for (const field of meta.fields) {
      if (payload[field] !== undefined) expectedFields[field] = String(payload[field])
    }
    await enqueueSync({
      moduleKey,
      rowId,
      action: actionKind,
      payload: { ...payload, action },
      expected: {
        ...expected,
        status: expected.status ?? targetStatus,
        ...(Object.keys(expectedFields).length ? { fields: expectedFields } : {}),
      },
      baseline,
      createdAt: new Date().toISOString(),
    })
    await refreshStatus()
    return { ok: true, message: `已将${meta.entity}「${action}」排入离线队列，联网后核对档案再确认` }
  } catch (error) {
    return { ok: false, message: `离线入队失败：${error instanceof Error ? error.message : '未知错误'}` }
  }
}

/**
 * 获取所有离线草稿
 */
export async function fetchDrafts(moduleKey?: string): Promise<DraftEntry[]> {
  return getDrafts(moduleKey)
}

/**
 * 提交某个草稿到本地数据
 */
export async function submitDraft(draftId: number): Promise<ActionResult> {
  const drafts = await getDrafts()
  const draft = drafts.find((d) => d.id === draftId)
  if (!draft) {
    return { ok: false, message: '草稿不存在或已提交' }
  }
  const existing = findEntryByValues(draft.moduleKey, draft.values)
  if (existing) {
    // 同一草稿已经落过档，提交时只结清草稿，不再新增一条重复记录。
    await markDraftUploaded(draftId)
    await refreshStatus()
    return { ok: true, message: `${moduleMeta(draft.moduleKey).entity}档案已存在（#${existing.id}），未重复登记` }
  }
  const result = createEntryDetailed(draft.moduleKey, draft.values)
  // 档案没有真正新增记录时，草稿留在草稿箱，不能标记为已提交。
  if (result.ok && result.changed) {
    await markDraftUploaded(draftId)
    await refreshStatus()
  }
  return result.ok
    ? { ok: true, message: result.message }
    : { ok: false, message: result.message }
}

function entryMatchesExpected(row: EntryRow | null, expected: SyncQueueEntry['expected']): boolean {
  if (!row || !expected) return false
  const hasStatus = Boolean(expected.status)
  const hasFields = Boolean(expected.fields && Object.keys(expected.fields).length)
  if (!hasStatus && !hasFields) return false
  if (hasStatus && String(row.status) !== expected.status) return false
  if (hasFields) {
    for (const [field, value] of Object.entries(expected.fields!)) {
      if (String(row[field] ?? '') !== String(value).trim()) return false
    }
  }
  return true
}

export type SyncOutcome = {
  id: number
  moduleKey: string
  rowId: number
  action: SyncQueueEntry['action']
  ok: boolean
  changed: boolean
  message: string
}

/**
 * 处理一笔离线操作：真正写档案，并且只有档案确实发生对应改动才标记为已同步。
 * 已经落地过的操作直接按「已生效」结束，不会重放写入，也不会顺带改动其他记录。
 */
async function applySyncItem(item: SyncQueueEntry): Promise<SyncOutcome> {
  const outcome = (ok: boolean, changed: boolean, message: string): SyncOutcome => ({
    id: item.id,
    moduleKey: item.moduleKey,
    rowId: item.rowId,
    action: item.action,
    ok,
    changed,
    message,
  })

  const meta = moduleMeta(item.moduleKey)
  const action = String(item.payload.action ?? meta.actions[0] ?? '')
  const fields = Object.fromEntries(
    meta.fields
      .filter((field) => item.payload[field] !== undefined)
      .map((field) => [field, String(item.payload[field])]),
  )
  const expected = { ...(item.expected ?? {}) }
  if (item.action !== 'delete') {
    expected.fields = { ...(expected.fields ?? {}), ...fields }
    if (expected.status === undefined) {
      expected.status =
        item.action === 'create'
          ? meta.statuses[0]
          : (meta.actionTargets[action] ?? meta.statuses[0])
    }
  }

  if (item.action === 'create') {
    const existing = findEntryByValues(item.moduleKey, item.payload)
    if (existing) {
      await markSynced(item.id)
      return outcome(true, false, `${meta.entity}档案已存在（#${existing.id}），未重复登记`)
    }
    const result = createEntryDetailed(item.moduleKey, item.payload)
    if (!result.ok) {
      await recordFailure(item, result.message)
      return outcome(false, false, result.message)
    }
    await markSynced(item.id)
    return outcome(true, result.changed, result.message)
  }

  if (item.action === 'delete') {
    const existing = getEntry(item.moduleKey, item.rowId)
    if (!existing) {
      await markSynced(item.id)
      return outcome(true, false, `${meta.entity}档案已不存在，删除无需重复执行`)
    }
    const result = deleteEntry(item.moduleKey, item.rowId)
    if (!result.ok) {
      await recordFailure(item, result.message)
      return outcome(false, false, result.message)
    }
    await markSynced(item.id)
    return outcome(true, result.changed, result.message)
  }

  // update：先看档案是否已经走到离线时记下的目标，避免重放再写一遍。
  const current = getEntry(item.moduleKey, item.rowId)
  if (!current) {
    const message = `没有找到编号为 ${item.rowId} 的${meta.entity}，无法确认改动`
    await recordFailure(item, message)
    return outcome(false, false, message)
  }

  const fieldResult = Object.keys(fields).length
    ? updateEntry(item.moduleKey, item.rowId, fields)
    : null
  if (fieldResult && !fieldResult.ok) {
    await recordFailure(item, fieldResult.message)
    return outcome(false, false, fieldResult.message)
  }

  const afterFields = getEntry(item.moduleKey, item.rowId)
  let statusChanged = false
  if (afterFields && String(afterFields.status) !== String(expected.status ?? afterFields.status)) {
    const transition = action.startsWith('撤回')
      ? runActionDetailed(item.moduleKey, item.rowId, action)
      : moveToStatus(item.moduleKey, item.rowId, String(expected.status ?? ''), action)
    if (!transition.ok) {
      await recordFailure(item, transition.message)
      return outcome(false, false, transition.message)
    }
    statusChanged = transition.changed
  }

  const landed = getEntry(item.moduleKey, item.rowId)
  if (!entryMatchesExpected(landed, expected)) {
    const message = `档案未落到离线时的目标状态（当前「${landed ? String(landed.status) : '已不存在'}」），需要人工续办`
    await recordFailure(item, message)
    return outcome(false, false, message)
  }

  const changed = Boolean(fieldResult?.changed) || statusChanged
  await markSynced(item.id)
  return outcome(
    true,
    changed,
    changed
      ? `${meta.entity}档案已按离线操作更新（当前状态「${String(landed?.status ?? '')}」）`
      : `${meta.entity}档案此前已是目标状态，未重复写入`,
  )
}

async function recordFailure(item: SyncQueueEntry, message: string): Promise<void> {
  await updateSyncEntry(item.id, {
    retries: item.retries + 1,
    lastError: message,
  })
}

/** 同步页续办单笔待办：只处理这一笔，其他队列项保持原样。 */
export async function retrySyncItem(id: number): Promise<SyncOutcome | null> {
  const items = await getPendingSyncs()
  const item = items.find((entry) => entry.id === id)
  if (!item) return null
  try {
    const outcome = await applySyncItem(item)
    await refreshStatus()
    return outcome
  } catch (error) {
    const message = error instanceof Error ? error.message : '未知错误'
    await recordFailure(item, message).catch(() => {})
    await refreshStatus()
    return {
      id: item.id,
      moduleKey: item.moduleKey,
      rowId: item.rowId,
      action: item.action,
      ok: false,
      changed: false,
      message,
    }
  }
}

/**
 * 批量同步所有待处理项
 */
export async function performSync(): Promise<{ synced: number; failed: number; outcomes: SyncOutcome[] }> {
  const items = await getPendingSyncs()
  let synced = 0
  let failed = 0
  const outcomes: SyncOutcome[] = []

  for (const item of items) {
    try {
      const outcome = await applySyncItem(item)
      outcomes.push(outcome)
      if (outcome.ok) {
        if (item.action === 'create' && outcome.changed) {
          const drafts = await getDrafts(item.moduleKey)
          const matchDraft = drafts.find(
            (d) =>
              JSON.stringify(d.values) === JSON.stringify(item.payload) &&
              !d.uploaded,
          )
          if (matchDraft) {
            await markDraftUploaded(matchDraft.id)
          }
        }
        synced++
      } else {
        failed++
      }
    } catch (error) {
      failed++
      outcomes.push({
        id: item.id,
        moduleKey: item.moduleKey,
        rowId: item.rowId,
        action: item.action,
        ok: false,
        changed: false,
        message: error instanceof Error ? error.message : '未知错误',
      })
      await recordFailure(item, error instanceof Error ? error.message : '未知错误').catch(() => {})
    }
  }

  syncStore.lastSyncAt = new Date().toISOString()
  await refreshStatus()
  return { synced, failed, outcomes }
}

/**
 * 从地块档案入口核对离线操作是否实际生效。
 * 把档案现状与离线时记下的目标逐项比对，写成回执，续办页据此决定哪些还要重办。
 */
export async function checkSyncReceipts(moduleKey?: string): Promise<SyncOutcome[]> {
  const entries = await getSyncEntries()
  const outcomes: SyncOutcome[] = []
  for (const item of entries.filter(
    (entry) => !entry.synced && (moduleKey === undefined || entry.moduleKey === moduleKey),
  )) {
    const meta = moduleMeta(item.moduleKey)
    const action = String(item.payload.action ?? item.action)
    const current = item.action === 'delete' ? null : getEntry(item.moduleKey, item.rowId)
    const status = current ? String(current.status) : '已不存在'

    let changed = false
    let note: string
    if (item.action === 'create') {
      const existing = findEntryByValues(item.moduleKey, item.payload)
      changed = Boolean(existing)
      note = changed
        ? `${meta.entity}档案已实际登记（#${existing?.id}）`
        : `${meta.entity}档案里没有找到这笔登记，需要继续办理`
    } else if (item.action === 'delete') {
      changed = current === null
      note = changed
        ? `${meta.entity}档案 #${item.rowId} 已实际删除`
        : `${meta.entity}档案 #${item.rowId} 仍在档案中（当前「${status}」），删除未生效`
    } else {
      changed = entryMatchesExpected(current, item.expected ?? {})
      if (changed) {
        note = `${meta.entity} #${item.rowId} 已实际改为「${status}」，${action}已生效`
      } else if (item.baseline && current && entryMatchesExpected(current, item.baseline)) {
        note = `${meta.entity} #${item.rowId} 仍是操作前的原样（「${status}」），${action}未生效`
      } else {
        note = `${meta.entity} #${item.rowId} 当前为「${status}」，既未到目标也未保持原样，需人工核对`
      }
    }

    const detail = describePendingChange(
      item.moduleKey,
      item.rowId,
      action,
      item.expected ?? {},
      item.baseline ?? {},
    )
    const fieldNote = detail.differences.length
      ? `；待改字段：${detail.differences
          .map((diff) => `${diff.field}「${diff.from}」→「${diff.to}」（现为「${diff.now}」）`)
          .join('、')}`
      : ''
    const receipt = {
      checkedAt: new Date().toISOString(),
      changed,
      status,
      note: `${note}；待办档案：${detail.entity} #${detail.rowId}，操作「${action}」${fieldNote}`,
    }
    await updateSyncEntry(item.id, {
      receipt,
      lastError: changed ? undefined : note,
      ...(changed ? { synced: true } : {}),
    })
    outcomes.push({
      id: item.id,
      moduleKey: item.moduleKey,
      rowId: item.rowId,
      action: item.action,
      ok: changed,
      changed,
      message: receipt.note,
    })
  }
  await refreshStatus()
  return outcomes
}

/**
 * 回到同步入口时的续办入口：先把还没核对过的离线操作按档案实际结果核对一遍，
 * 再列出真正没办完的项目。已经落地的不会再出现，回执对不上的会带着原因留下。
 */
export async function resumePendingSyncWork(moduleKey?: string): Promise<{
  items: SyncQueueEntry[]
  totalPending: number
  checked: SyncOutcome[]
  lastSyncAt: string | null
}> {
  const checked = await checkSyncReceipts(moduleKey)
  const work = await loadPendingSyncWork(moduleKey)
  return { ...work, checked }
}

/** 同步页读取待续办清单：已同步的不再列入，回执对不上的会带着原因继续留下。 */
export async function loadPendingSyncWork(moduleKey?: string): Promise<{
  items: SyncQueueEntry[]
  totalPending: number
  lastSyncAt: string | null
}> {
  await refreshStatus()
  const all = await getPendingSyncs()
  const items = moduleKey === undefined
    ? all
    : all.filter((item) => item.moduleKey === moduleKey)
  return { items, totalPending: all.length, lastSyncAt: syncStore.lastSyncAt }
}

async function refreshStatus() {
  const [drafts, pending] = await Promise.all([getDrafts(), getPendingSyncs()])
  syncStore.pendingDrafts = drafts.length
  syncStore.pendingSyncItems = pending.length
  syncStore.isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true
}

/** 初始化同步状态 */
export async function initSync(): Promise<void> {
  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => setOnlineStatus(true))
    window.addEventListener('offline', () => setOnlineStatus(false))
  }
  await refreshStatus()
}