/**
 * RAG 的向量部分：网关 /embeddings 算向量 + 本机 IndexedDB 缓存 + 混合检索。
 *
 * 设计取舍（见 README「查找与 RAG」）：
 *  - 只给当前库里的物品建向量，文本 = 名称 + 标签 + 备注 + 所属箱子名
 *  - 向量缓存单独存一个 doc `embeddings.v1`，**不进 data.json、不上云**；换机 / 拉取后后台重建
 *  - 模型名（state.ai.embed_model）变了整库重算
 *  - 查询时向量余弦 top-k 与关键词/模糊命中合并；网关不可达或没配模型时静默退化为本地模糊检索
 *  - 数据量小（几百条），暴力余弦就够，不需要向量库 / ANN
 */
import { Capacitor, CapacitorHttp } from '@capacitor/core'
import { docGet, docPut } from './storage'
import {
  state, itemView, containerView,
  type ItemRow,
} from './state'
import {
  cosine, mergeRanking, searchDocs, type SearchDoc, type Scored,
} from './retrieve'

const CACHE_KEY = 'embeddings.v1'
const BATCH_SIZE = 16
const QUERY_TIMEOUT_MS = 5000

interface VectorRow { h: string; v: Float32Array }
interface VectorCache { model: string; dim: number; rows: Record<string, VectorRow> }

let cache: VectorCache | null = null
let loading: Promise<VectorCache> | null = null
let syncing: Promise<void> | null = null

export function embedModel(): string {
  return String(state.ai.embed_model ?? '').trim()
}

export function embedConfigured(): boolean {
  return !!state.ai.base_url.trim() && !!embedModel()
}

function hashText(text: string): string {
  // FNV-1a 32 位，够做「文本变没变」的判断
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

async function getCache(): Promise<VectorCache> {
  if (!cache) {
    if (!loading) {
      loading = (async (): Promise<VectorCache> => {
        let saved: VectorCache | undefined
        try { saved = await docGet<VectorCache>(CACHE_KEY) } catch { /* 无 IndexedDB 环境 */ }
        const model = embedModel()
        const value: VectorCache = saved && saved.model === model && saved.rows
          ? saved
          : { model, dim: 0, rows: {} }
        cache = value
        return value
      })().finally(() => { loading = null })
    }
    await loading
  }
  // 模型换了：旧向量维度和语义空间都不同，直接丢掉重建
  const model = embedModel()
  const current = cache
  if (current && current.model === model) return current
  const fresh: VectorCache = { model, dim: 0, rows: {} }
  cache = fresh
  return fresh
}

function saveCache(value: VectorCache): void {
  docPut(CACHE_KEY, value).catch(() => undefined)
}

interface EmbedResponse { data?: { embedding?: number[] }[] }

async function postEmbeddings(inputs: string[]): Promise<Float32Array[]> {
  const base = state.ai.base_url.trim().replace(/\/$/, '')
  const model = embedModel()
  if (!base || !model) throw new Error('未配置 Embedding 模型')
  const url = `${base}/embeddings`
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (state.ai.api_key) headers.Authorization = `Bearer ${state.ai.api_key}`
  const payload = { model, input: inputs }
  let status = 0
  let data: unknown
  if (Capacitor.isNativePlatform()) {
    const res = await CapacitorHttp.request({
      url, method: 'POST', headers, data: payload, responseType: 'json',
      readTimeout: QUERY_TIMEOUT_MS * 4, connectTimeout: QUERY_TIMEOUT_MS,
    })
    status = res.status
    data = res.data
  } else {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) })
    status = res.status
    const text = await res.text()
    try { data = JSON.parse(text) } catch { data = text }
  }
  if (status < 200 || status >= 300) throw new Error(`Embedding 接口返回 HTTP ${status}`)
  const rows = (data as EmbedResponse)?.data
  if (!Array.isArray(rows) || rows.length !== inputs.length) throw new Error('Embedding 接口返回格式不正确')
  return rows.map((row) => Float32Array.from(row?.embedding ?? []))
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('请求超时')), ms)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

interface ItemDoc extends SearchDoc { row: ItemRow }

function itemDocs(): ItemDoc[] {
  const names = new Map(state.containers.map((c) => [c.id, c.name]))
  return state.items.map((row) => ({
    id: row.id,
    name: row.name,
    notes: row.notes,
    tags: row.tags,
    containerName: names.get(row.container_id) ?? '',
    row,
  }))
}

function itemDocText(doc: SearchDoc): string {
  return [doc.name, doc.tags ?? '', doc.notes ?? '', doc.containerName ?? '']
    .map((s) => String(s).trim())
    .filter(Boolean)
    .join(' ')
}

/** 后台补齐 / 重算变过的物品向量（不阻塞界面；网络失败静默停止）。 */
export async function syncVectors(): Promise<void> {
  if (!embedConfigured()) return
  if (syncing) return syncing
  syncing = (async () => {
    const c = await getCache()
    const docs = itemDocs()
    const alive = new Set(docs.map((d) => String(d.id)))
    let dirty = false
    for (const key of Object.keys(c.rows)) {
      if (!alive.has(key)) { delete c.rows[key]; dirty = true }
    }
    const pending: { id: string; text: string; h: string }[] = []
    for (const doc of docs) {
      const text = itemDocText(doc)
      if (!text) continue
      const h = hashText(text)
      if (c.rows[String(doc.id)]?.h === h) continue
      pending.push({ id: String(doc.id), text, h })
    }
    if (dirty) saveCache(c)
    for (let i = 0; i < pending.length; i += BATCH_SIZE) {
      const batch = pending.slice(i, i + BATCH_SIZE)
      const vecs = await postEmbeddings(batch.map((b) => b.text))
      batch.forEach((b, k) => {
        const vec = vecs[k]
        if (vec && vec.length) {
          c.rows[b.id] = { h: b.h, v: vec }
          c.dim = vec.length
        }
      })
      saveCache(c)
    }
  })()
  try { await syncing } catch { /* 静默：RAG 自动退回本地模糊检索 */ } finally { syncing = null }
}

export interface RagResult {
  items: ReturnType<typeof itemView>[]
  containers: ReturnType<typeof containerView>[]
  /** hybrid = 向量 + 关键词都参与了；local = 仅本地模糊/关键词 */
  mode: 'hybrid' | 'local'
  /** 是否配置了 Embedding 模型（UI 用来提示为什么是本地模糊） */
  configured: boolean
}

/**
 * RAG 检索：关键词模糊 + （网关可用时）向量余弦合并。
 * 网关不可达 / 超时 / 没配模型时退回本地模糊，不会把「没结果」误报成「没有这东西」。
 */
export async function ragRetrieve(query: string, limit = 50): Promise<RagResult> {
  const q = String(query ?? '').trim()
  if (!q) return { items: [], containers: [], mode: 'local', configured: embedConfigured() }

  const docs = itemDocs()
  const docsById = new Map(docs.map((d) => [d.id, d]))
  const kwItems: Scored<ItemDoc>[] = searchDocs(docs, q, 120)
  const kwContainers = searchDocs(
    state.containers.map((c) => ({
      id: c.id,
      name: c.name,
      notes: c.notes,
      tags: state.groups.find((g) => g.id === c.group_id)?.name ?? '',
    })),
    q,
    20,
  )

  let vector = new Map<number, number>()
  if (embedConfigured()) {
    void syncVectors()
    try {
      const c = await getCache()
      const keys = Object.keys(c.rows)
      if (keys.length) {
        const [queryVec] = await withTimeout(postEmbeddings([q]), QUERY_TIMEOUT_MS)
        if (queryVec && queryVec.length) {
          const scores = new Map<number, number>()
          for (const key of keys) {
            const cos = cosine(queryVec, c.rows[key].v)
            if (cos > 0) scores.set(Number(key), cos)
          }
          if (scores.size) vector = scores
        }
      }
    } catch { /* 网关不通 / 超时：退回本地模糊 */ }
  }

  const ranked = mergeRanking(kwItems, vector, docsById, limit)
  const items = ranked.map((row) => itemView(row.item.row))
  const containers = kwContainers.map((row) => containerView(state.containers.find((c) => c.id === row.item.id)!))
  return { items, containers, mode: vector.size ? 'hybrid' : 'local', configured: embedConfigured() }
}
