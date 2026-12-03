<template>
  <section class="page" :data-module="meta.key">
    <header class="page-head">
      <div>
        <h2>{{ meta.name }}</h2>
        <p class="page-desc">{{ meta.desc }}</p>
      </div>
      <div class="page-actions">
        <button class="btn primary" data-testid="open-create" type="button" @click="openCreate">
          登记{{ meta.entity }}
        </button>
        <button class="btn" data-testid="export" type="button" @click="exportRows">
          导出{{ meta.name }}清单
        </button>
      </div>
    </header>

    <div class="stat-row">
      <article v-for="item in stats" :key="item.label" class="stat-card">
        <span class="stat-label">{{ item.label }}</span>
        <strong class="stat-value">{{ item.value }}</strong>
      </article>
    </div>

    <p v-if="syncMessage" class="sync-banner" data-testid="sync-banner">{{ syncMessage }}</p>

    <p class="status-legend">
      <span v-for="item in statusSummary" :key="item.status" class="legend-item">
        {{ item.status }}：{{ item.count }}
      </span>
    </p>

    <form class="filter-bar" @submit.prevent="reload">
      <label v-for="field in filterFields" :key="field" class="filter-item">
        <span>{{ field }}</span>
        <input v-model="filters[field]" :data-testid="`filter-${field}`" :placeholder="`按${field}检索`" />
      </label>
      <button class="btn" data-testid="query" type="submit">查询</button>
      <button class="btn ghost" data-testid="reset" type="button" @click="resetFilters">重置条件</button>
    </form>

    <div class="table-scroll"><table class="data-table">
      <thead>
        <tr>
          <th v-for="column in meta.fields" :key="column">{{ column }}</th>
          <th>当前状态</th>
          <th>可执行动作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="String(row.id)" :data-testid="`row-${row.id}`" :data-status="String(row.status)">
          <td v-for="column in meta.fields" :key="column">{{ row[column] ?? '—' }}</td>
          <td>{{ row.status }}</td>
          <td class="row-actions">
            <button
              v-for="action in meta.actions"
              :key="action"
              class="link"
              type="button"
              :data-testid="`action-${row.id}-${action}`"
              @click="runAction(action, row)"
            >
              {{ action }}
            </button>
          </td>
        </tr>
        <tr v-if="!rows.length">
          <td :colspan="meta.fields.length + 2" class="empty-state">
            暂无{{ meta.name }}数据，可先登记{{ meta.entity }}
          </td>
        </tr>
      </tbody>
    </table></div>

    <div v-if="showCreate" class="modal-backdrop" data-testid="create-modal">
      <form class="modal" @submit.prevent="submitCreate">
        <h3>登记{{ meta.entity }}</h3>
        <label v-for="field in meta.fields" :key="field" class="create-field">
          <span>{{ field }}</span>
          <input v-model="createValues[field]" :data-testid="`create-${field}`" :required="meta.fields.slice(0, 3).includes(field)" />
        </label>
        <div class="page-actions">
          <button class="btn" type="button" @click="showCreate = false">取消</button>
          <button class="btn primary" data-testid="submit-create" type="submit" :disabled="creating">
            {{ creating ? '提交中…' : '确认登记' }}
          </button>
        </div>
      </form>
    </div>

    <section v-if="syncWork.length || isSyncPage" class="sync-work" data-testid="sync-work">
      <h3>同步页待续办{{ isSyncPage ? '' : `（${meta.name}）` }}</h3>
      <p class="sync-hint">
        离线排入的操作按档案实际状态续办：核对回执只说明档案有没有真的改动，不会把没落地的操作当成已同步。
      </p>
      <ul>
        <li v-for="item in syncWork" :key="String(item.id)" :data-testid="`sync-item-${item.id}`">
          <span>{{ pendingLabel(item) }}</span>
          <small v-if="item.receipt" :class="item.receipt.changed ? '' : 'error-text'">
            回执：{{ item.receipt.note }}
          </small>
          <small v-else-if="item.lastError" class="error-text">{{ item.lastError }}</small>
          <small v-else>尚未核对：还没确认这张档案是否实际改变。</small>
          <button
            class="link"
            type="button"
            :data-testid="`retry-sync-${item.id}`"
            :disabled="retryingId === item.id"
            @click="retryItem(item)"
          >
            {{ retryingId === item.id ? '续办中…' : item.receipt ? '办理这笔' : '续办这笔' }}
          </button>
        </li>
      </ul>
      <button class="btn" data-testid="check-receipts" type="button" @click="checkReceipts">
        核对档案实际回执
      </button>
      <p class="sync-hint">
        同步页共 {{ syncTotal }} 笔待续办{{ isSyncPage ? '' : `，其中本模块 ${syncWork.length} 笔` }}。
      </p>
    </section>

    <footer class="page-foot">
      <span>共 {{ total }} 条{{ meta.name }}记录</span>
      <span v-if="errorMessage" class="error-text">{{ errorMessage }}</span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'

import {
  createEntry,
  downloadEntries,
  listEntries,
  moduleMeta,
  runActionDetailed as applyAction,
} from '@/api/local-service'
import {
  checkSyncReceipts,
  loadPendingSyncWork,
  queueOfflineAction,
  queueOfflineCreateEntry,
  resumePendingSyncWork,
  retrySyncItem,
} from '@/services/sync-service'
import type { SyncQueueEntry } from '@/data/idb-store'
import type { EntryRow } from '@/data/types'

const props = defineProps<{ moduleKey: string }>()
const meta = moduleMeta(props.moduleKey)
const rows = ref<EntryRow[]>([])
const total = ref(0)
const errorMessage = ref('')
const filters = ref<Record<string, string>>({})
const filterFields = meta.fields.slice(0, 3)
const showCreate = ref(false)
const creating = ref(false)
const createValues = ref<Record<string, string>>({})
const syncWork = ref<SyncQueueEntry[]>([])
const syncMessage = ref('')
const syncTotal = ref(0)
const retryingId = ref<number | null>(null)
const stats = computed(() => [
  { label: meta.metrics[0], value: total.value },
  { label: meta.metrics[1], value: rows.value.filter((row) => row.status === meta.statuses[1]).length },
  {
    label: meta.metrics[2],
    value: rows.value.filter((row) => row.status === (meta.statuses.includes('已确认') ? '已确认' : meta.statuses[meta.statuses.length - 1])).length,
  },
])
const statusSummary = computed(() =>
  meta.statuses.map((status) => ({
    status,
    count: rows.value.filter((row) => String(row.status) === status).length,
  })),
)

const isSyncPage = meta.key === 'sync_queue'

async function loadSyncWork(verify = false) {
  // 同步页汇总所有模块的待续办项；地块档案只核对本地块的档案回执。
  // 回到同步入口时先核对档案实际结果，避免把没写成的操作当成已完成。
  if (verify) {
    const resumed = await resumePendingSyncWork(isSyncPage ? undefined : meta.key)
    syncWork.value = resumed.items
    syncTotal.value = resumed.totalPending
    syncMessage.value = resumed.checked.length
      ? `续办前已核对 ${resumed.checked.length} 笔：${resumed.checked.filter((item) => item.changed).length} 笔档案确有改动，${resumed.checked.filter((item) => !item.changed).length} 笔仍需办理`
      : ''
    return
  }
  const payload = await loadPendingSyncWork(isSyncPage ? undefined : meta.key)
  syncWork.value = payload.items
  syncTotal.value = payload.totalPending
}

async function checkReceipts() {
  errorMessage.value = ''
  syncMessage.value = ''
  try {
    const outcomes = await checkSyncReceipts(isSyncPage ? undefined : meta.key)
    const changed = outcomes.filter((item) => item.changed).length
    const missed = outcomes.length - changed
    syncMessage.value = outcomes.length
      ? `已核对 ${outcomes.length} 笔待续办操作：${changed} 笔档案确有改动，${missed} 笔尚未生效`
      : '没有待续办的离线操作'
    await reload()
    await loadSyncWork()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '回执核对失败'
  }
}

async function retryItem(item: SyncQueueEntry) {
  errorMessage.value = ''
  syncMessage.value = ''
  retryingId.value = item.id
  try {
    const outcome = await retrySyncItem(item.id)
    syncMessage.value = outcome ? outcome.message : '这笔操作已不在待办中'
    await reload()
    await loadSyncWork()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '续办失败'
  } finally {
    retryingId.value = null
  }
}

function pendingLabel(item: SyncQueueEntry): string {
  const actionName = String(item.payload.action ?? item.action)
  return `${item.moduleKey} #${item.rowId} · ${actionName}`
}

function resetFilters() {
  filters.value = {}
  void reload()
}

async function exportRows() {
  errorMessage.value = ''
  try {
    await downloadEntries(meta.key, filters.value)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '导出失败'
  }
}

function openCreate() {
  createValues.value = Object.fromEntries(meta.fields.map((field) => [field, '']))
  errorMessage.value = ''
  showCreate.value = true
}

async function submitCreate() {
  creating.value = true
  errorMessage.value = ''
  try {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      const queued = await queueOfflineCreateEntry(meta.key, createValues.value)
      if (!queued.ok) throw new Error(queued.message)
      showCreate.value = false
      syncMessage.value = queued.message
      await loadSyncWork()
      return
    }
    const result = await createEntry(meta.key, createValues.value)
    if (!result.ok) throw new Error(result.message)
    showCreate.value = false
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '登记失败'
  } finally {
    creating.value = false
  }
}

async function runAction(action: string, row: EntryRow) {
  errorMessage.value = ''
  syncMessage.value = ''
  try {
    // 田间离线时只把操作排进队列，等回到站点能核对档案时再真正写入。
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      const queued = await queueOfflineAction(meta.key, Number(row.id), action)
      if (!queued.ok) throw new Error(queued.message)
      syncMessage.value = queued.message
      await loadSyncWork()
      return
    }
    const result = await applyAction(meta.key, Number(row.id), action)
    if (!result.ok) throw new Error(result.message)
    syncMessage.value = `${result.message}${result.changed ? '（档案已实际改动）' : '（档案未改动）'}`
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '操作失败'
  }
}

let requestNumber = 0
async function reload() {
  const current = ++requestNumber
  errorMessage.value = ''
  try {
    const payload = await listEntries(meta.key, filters.value)
    if (current !== requestNumber) return
    rows.value = payload.items
    total.value = payload.total
  } catch (error) {
    if (current === requestNumber) errorMessage.value = error instanceof Error ? error.message : '业务列表读取失败'
  }
}

onMounted(async () => {
  await reload()
  await loadSyncWork(true).catch(() => {})
})
</script>
