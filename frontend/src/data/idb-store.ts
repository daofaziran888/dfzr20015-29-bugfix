/**
 * IndexedDB 本地数据存储层
 * 支持离线读写、草稿队列、同步状态管理
 */
import type { EntryRow } from './types'

const DB_NAME = 'field-patrol-db'
const DB_VERSION = 1
const STORE_NAME = 'entries'

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function idbPutAll(records: Array<{ id: string; data: EntryRow[] }>): Promise<void> {
  const db = await openDB()
  const tx = db.transaction(STORE_NAME, 'readwrite')
  const store = tx.objectStore(STORE_NAME)
  for (const rec of records) {
    store.put(rec)
  }
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    db.close()
  })
}

export async function idbGetAll(): Promise<Record<string, EntryRow[]>> {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly')
    const store = tx.objectStore(STORE_NAME)
    const request = store.getAll()
    request.onsuccess = () => {
      const result: Record<string, EntryRow[]> = {}
      for (const item of request.result) {
        result[item.id] = item.data
      }
      db.close()
      resolve(result)
    }
    request.onerror = () => {
      db.close()
      reject(request.error)
    }
  })
}

export async function idbGet(key: string): Promise<EntryRow[]> {
  const all = await idbGetAll()
  return all[key] ?? []
}

export async function idbPut(key: string, data: EntryRow[]): Promise<void> {
  return idbPutAll([{ id: key, data }])
}

export type SyncQueueEntry = {
  id: number
  moduleKey: string
  rowId: number
  action: 'create' | 'update' | 'delete'
  payload: Record<string, string>
  /** 离线排入时的字段快照与状态，用于判断档案是否已经真实走到目标状态 */
  expected?: { status?: string; fields?: Record<string, string> }
  /** 排入时档案的原状；与现状比对可确认这笔操作是否真的改动过档案 */
  baseline?: { status?: string; fields?: Record<string, string> }
  /** 人工回执：已核实档案确有对应改动 */
  receipt?: {
    checkedAt: string
    changed: boolean
    status: string
    note: string
  }
  createdAt: string
  retries: number
  synced: boolean
  /** 同步失败或回执对不上时的原因，续办页需要展示 */
  lastError?: string
}

const SYNC_STORE = 'sync_queue'

async function openSyncDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(`${DB_NAME}-sync`, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(SYNC_STORE)) {
        const store = db.createObjectStore(SYNC_STORE, { keyPath: 'id', autoIncrement: true })
        store.createIndex('synced', 'synced', { unique: false })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function enqueueSync(item: Omit<SyncQueueEntry, 'id' | 'retries' | 'synced'>): Promise<number> {
  const db = await openSyncDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SYNC_STORE, 'readwrite')
    const store = tx.objectStore(SYNC_STORE)
    const entry = { ...item, retries: 0, synced: false } as SyncQueueEntry
    const request = store.add(entry)
    request.onsuccess = () => {
      db.close()
      resolve(request.result as number)
    }
    request.onerror = () => {
      db.close()
      reject(request.error)
    }
  })
}

export async function getPendingSyncs(): Promise<SyncQueueEntry[]> {
  const db = await openSyncDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SYNC_STORE, 'readonly')
    const store = tx.objectStore(SYNC_STORE)
    const request = store.getAll()
    request.onsuccess = () => {
      db.close()
      resolve(request.result.filter((e: SyncQueueEntry) => !e.synced))
    }
    request.onerror = () => {
      db.close()
      reject(request.error)
    }
  })
}

export async function getSyncEntries(): Promise<SyncQueueEntry[]> {
  const db = await openSyncDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SYNC_STORE, 'readonly')
    const store = tx.objectStore(SYNC_STORE)
    const request = store.getAll()
    request.onsuccess = () => {
      db.close()
      const entries = (request.result as SyncQueueEntry[]).sort((a, b) => a.id - b.id)
      resolve(entries)
    }
    request.onerror = () => {
      db.close()
      reject(request.error)
    }
  })
}

export async function updateSyncEntry(
  id: number,
  patch: Partial<Omit<SyncQueueEntry, 'id'>>,
): Promise<SyncQueueEntry | null> {
  const db = await openSyncDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SYNC_STORE, 'readwrite')
    const store = tx.objectStore(SYNC_STORE)
    const getReq = store.get(id)
    let updated: SyncQueueEntry | null = null
    getReq.onsuccess = () => {
      const entry = getReq.result as SyncQueueEntry | undefined
      if (!entry) return
      updated = { ...entry, ...patch, id: entry.id }
      store.put(updated)
    }
    tx.oncomplete = () => {
      db.close()
      resolve(updated)
    }
    tx.onerror = () => {
      db.close()
      reject(tx.error)
    }
  })
}

export async function markSynced(id: number): Promise<void> {
  const db = await openSyncDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SYNC_STORE, 'readwrite')
    const store = tx.objectStore(SYNC_STORE)
    const getReq = store.get(id)
    getReq.onsuccess = () => {
      const entry = getReq.result as SyncQueueEntry
      if (entry) {
        entry.synced = true
        store.put(entry)
      }
    }
    tx.oncomplete = () => {
      db.close()
      resolve()
    }
    tx.onerror = () => {
      db.close()
      reject(tx.error)
    }
  })
}

export async function deleteSyncEntry(id: number): Promise<void> {
  const db = await openSyncDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SYNC_STORE, 'readwrite')
    tx.objectStore(SYNC_STORE).delete(id)
    tx.oncomplete = () => {
      db.close()
      resolve()
    }
    tx.onerror = () => {
      db.close()
      reject(tx.error)
    }
  })
}

export async function incrementRetry(id: number): Promise<void> {
  const db = await openSyncDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SYNC_STORE, 'readwrite')
    const store = tx.objectStore(SYNC_STORE)
    const getReq = store.get(id)
    getReq.onsuccess = () => {
      const entry = getReq.result as SyncQueueEntry
      if (entry) {
        entry.retries += 1
        store.put(entry)
      }
    }
    tx.oncomplete = () => {
      db.close()
      resolve()
    }
    tx.onerror = () => {
      db.close()
      reject(tx.error)
    }
  })
}

/** 离线草稿管理 */
export type DraftEntry = {
  id: number
  moduleKey: string
  values: Record<string, string>
  createdAt: string
  lastEdited: string
  uploaded: boolean
}

const DRAFT_STORE = 'drafts'

async function openDraftDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(`${DB_NAME}-drafts`, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(DRAFT_STORE)) {
        db.createObjectStore(DRAFT_STORE, { keyPath: 'id', autoIncrement: true })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function saveDraft(moduleKey: string, values: Record<string, string>): Promise<number> {
  const db = await openDraftDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRAFT_STORE, 'readwrite')
    const store = tx.objectStore(DRAFT_STORE)
    const entry: Omit<DraftEntry, 'id'> = {
      moduleKey,
      values,
      createdAt: new Date().toISOString(),
      lastEdited: new Date().toISOString(),
      uploaded: false,
    }
    const request = store.add(entry)
    request.onsuccess = () => {
      db.close()
      resolve(request.result as number)
    }
    request.onerror = () => {
      db.close()
      reject(request.error)
    }
  })
}

export async function getDrafts(moduleKey?: string): Promise<DraftEntry[]> {
  const db = await openDraftDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRAFT_STORE, 'readonly')
    const store = tx.objectStore(DRAFT_STORE)
    const request = store.getAll()
    request.onsuccess = () => {
      db.close()
      let entries = request.result as DraftEntry[]
      if (moduleKey) {
        entries = entries.filter((e) => e.moduleKey === moduleKey)
      }
      resolve(entries.filter((e) => !e.uploaded))
    }
    request.onerror = () => {
      db.close()
      reject(request.error)
    }
  })
}

export async function markDraftUploaded(id: number): Promise<void> {
  const db = await openDraftDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRAFT_STORE, 'readwrite')
    const store = tx.objectStore(DRAFT_STORE)
    const getReq = store.get(id)
    getReq.onsuccess = () => {
      const entry = getReq.result as DraftEntry
      if (entry) {
        entry.uploaded = true
        store.put(entry)
      }
    }
    tx.oncomplete = () => {
      db.close()
      resolve()
    }
    tx.onerror = () => {
      db.close()
      reject(tx.error)
    }
  })
}