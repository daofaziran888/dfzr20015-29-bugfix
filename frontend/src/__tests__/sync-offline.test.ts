/**
 * 离线队列 → 档案生效回执 → 同步页续办
 * 这些用例覆盖「假成功」：动作显示成功但档案没改；以及重放同一操作的幂等要求。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import 'fake-indexeddb/auto'
import { listEntries, resetModule, getEntry, updateEntry } from '@/api/local-service'
import {
  checkSyncReceipts,
  loadPendingSyncWork,
  performSync,
  queueOfflineAction,
  resumePendingSyncWork,
  retrySyncItem,
} from '@/services/sync-service'
import { deleteSyncEntry, getSyncEntries, updateSyncEntry } from '@/data/idb-store'

async function clearSyncQueue() {
  for (const entry of await getSyncEntries()) {
    await deleteSyncEntry(entry.id)
  }
}

function plotRow(values: Record<string, string>) {
  return {
    ...values,
    '地块编号': 'PLOT-A01',
    '种植作物': '水稻-南粳46',
    '播种日期': '2026-06-01',
  }
}

beforeEach(async () => {
  window.localStorage.clear()
  await clearSyncQueue()
  resetModule('plot')
  resetModule('task_assign')
})

describe('离线动作真正落到地块档案', () => {
  it('取消登记离线入队后，同步会真的把 A01 改成已撤回', async () => {
    const result = await queueOfflineAction('plot', 1, '撤回记录', {})
    expect(result.ok).toBe(true)

    const { outcomes } = await performSync()
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0].changed).toBe(true)
    expect(getEntry('plot', 1)?.status).toBe('已撤回')

    const plan = await loadPendingSyncWork('plot')
    expect(plan.items).toHaveLength(0)
  })

  it('字段校正离线入队后，同步写入对应字段而不是只标记已同步', async () => {
    await queueOfflineAction('plot', 1, '提交确认', { '种植作物': '水稻-南粳47' })
    await performSync()
    expect(getEntry('plot', 1)?.['种植作物']).toBe('水稻-南粳47')
    expect(getEntry('plot', 1)?.status).toBe('待确认')
  })

  it('目标档案不存在时不得标记为已同步，而是留下失败原因', async () => {
    await queueOfflineAction('plot', 999, '撤回记录', {})
    const { failed } = await performSync()
    expect(failed).toBe(1)
    expect(getEntry('plot', 999)).toBeNull()

    const plan = await loadPendingSyncWork('plot')
    expect(plan.items).toHaveLength(1)
    expect(plan.items[0].lastError).toContain('没有找到编号为 999')
  })
})

describe('重放同一离线操作', () => {
  it('重复排入的同一取消操作不会再次改动或额外搁置其他地块', async () => {
    await queueOfflineAction('plot', 1, '撤回记录', {})
    await queueOfflineAction('plot', 1, '撤回记录', {})

    const beforeOthers = listEntries('plot').items.filter((row) => row.id !== 1).map((row) => ({ ...row }))
    const { outcomes } = await performSync()
    expect(outcomes).toHaveLength(2)
    expect(outcomes.filter((item) => item.changed)).toHaveLength(1)
    expect(getEntry('plot', 1)?.status).toBe('已撤回')

    const afterOthers = listEntries('plot').items.filter((row) => row.id !== 1)
    expect(afterOthers).toEqual(beforeOthers)
    expect(getEntry('plot', 1)?.['种植作物']).toBe('水稻-南粳46')
  })

  it('同步时档案已是目标状态，回执记为已生效但不算重复写入', async () => {
    resetModule('plot')
    // 先让档案真的走到目标，再让同一笔离线操作到达同步入口
    await queueOfflineAction('plot', 1, '撤回记录', {})
    await performSync()
    const replay = await queueOfflineAction('plot', 1, '撤回记录', {})
    expect(replay.ok).toBe(true)
    const outcome = await retrySyncItem((await loadPendingSyncWork('plot')).items[0].id)
    expect(outcome?.ok).toBe(true)
    expect(outcome?.changed).toBe(false)
  })
})

describe('同步入口续办', () => {
  it('重开同步入口会先核对：落地的那笔消失，没写成的那笔还留着并可办理', async () => {
    await queueOfflineAction('plot', 1, '撤回记录', {})
    await queueOfflineAction('task_assign', 1, '领取任务', { '执行人员': '王五' })
    // 只有取消登记真的写成，班组校正那笔在关机前没落地
    updateEntry('plot', 1, { status: '已撤回' })

    const resumed = await resumePendingSyncWork()
    expect(resumed.checked).toHaveLength(2)
    expect(resumed.items.map((item) => item.moduleKey)).toEqual(['task_assign'])
    expect(resumed.items[0].receipt?.changed).toBe(false)

    const retried = await retrySyncItem(resumed.items[0].id)
    expect(retried?.changed).toBe(true)
    expect(getEntry('task_assign', 1)?.['执行人员']).toBe('王五')
    expect((await resumePendingSyncWork()).items).toHaveLength(0)
    // 重放同一笔不会把其他档案带进去
    expect(getEntry('plot', 1)?.status).toBe('已撤回')
  })

  it('从地块档案核对回执后，回到同步页还能看到没办完的项目', async () => {
    await queueOfflineAction('plot', 1, '撤回记录', {})
    await checkSyncReceipts('plot')
    const plan = await loadPendingSyncWork()
    expect(plan.items.map((item) => item.moduleKey)).toContain('plot')
    expect(plan.totalPending).toBe(1)
  })
})

describe('回执核对与续办', () => {
  it('档案没改动时回执不得标记已同步', async () => {
    // 取消登记离线排入，但在真正写成前页面被关掉：档案保持原样
    await queueOfflineAction('plot', 1, '撤回记录', {})
    resetModule('plot')

    const outcomes = await checkSyncReceipts('plot')
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0].changed).toBe(false)
    expect(outcomes[0].ok).toBe(false)

    const pending = await loadPendingSyncWork('plot')
    expect(pending.items).toHaveLength(1)
    expect(pending.items[0].receipt?.note).toContain('操作「撤回记录」')
    expect(pending.items[0].receipt?.note).toContain('#1')
  })

  it('旧取消与新写入冲突时，待查材料写明是哪张档案、做的什么操作', async () => {
    await queueOfflineAction('plot', 1, '撤回记录', {})
    // 另一位巡田员返站后写入承办班组校正，把 A01 带到了别的状态
    updateEntry('plot', 1, { status: '待确认' })

    const outcomes = await checkSyncReceipts('plot')
    expect(outcomes[0].ok).toBe(false)
    const pending = await loadPendingSyncWork('plot')
    expect(pending.items).toHaveLength(1)
    const note = pending.items[0].receipt?.note ?? ''
    expect(note).toContain('地块 #1')
    expect(note).toContain('操作「撤回记录」')
    expect(note).toContain('需人工核对')
    expect(getEntry('plot', 1)?.status).toBe('待确认')
  })

  it('取消登记真的落地后，回执核对把队列项标为已同步', async () => {
    await queueOfflineAction('plot', 1, '撤回记录', {})
    updateEntry('plot', 1, { status: '已撤回' })
    const outcomes = await checkSyncReceipts('plot')
    expect(outcomes[0].changed).toBe(true)
    expect((await loadPendingSyncWork('plot')).items).toHaveLength(0)
    expect((await getSyncEntries()).find((entry) => entry.synced)).toBeTruthy()
  })

  it('两笔离线写入只有一笔落地时，重开页面能查清并只续办没写成的那笔', async () => {
    // 承办班组校正 + A01 取消登记，两笔都离线排入
    await queueOfflineAction('task_assign', 1, '领取任务', { '执行人员': '王五' })
    await queueOfflineAction('plot', 1, '撤回记录', {})
    const [, cancelEntry] = await getSyncEntries()

    // 关页面时只有班组校正那笔真的写成
    const assignOutcome = await performSync()
    expect(assignOutcome.outcomes.some((item) => item.moduleKey === 'task_assign' && item.changed)).toBe(true)

    // 模拟取消登记那笔在写入前中断：把队列项恢复成未同步且档案仍是已确认
    resetModule('plot')
    for (const entry of await getSyncEntries()) {
      if (entry.id === cancelEntry.id) {
        await updateSyncEntry(entry.id, { synced: false })
      }
    }
    expect(getEntry('plot', 1)?.status).toBe('已确认')

    // 重开后先核对：不能把没写的取消登记标成已完成
    const outcomes = await checkSyncReceipts('plot')
    expect(outcomes[0].changed).toBe(false)
    const plan = await loadPendingSyncWork('plot')
    expect(plan.items.map((item) => item.moduleKey)).toEqual(['plot'])

    // 续办没写成的取消登记
    const retried = await retrySyncItem(plan.items[0].id)
    expect(retried?.changed).toBe(true)
    expect(getEntry('plot', 1)?.status).toBe('已撤回')
    expect((await loadPendingSyncWork('plot')).items).toHaveLength(0)
  })
})
