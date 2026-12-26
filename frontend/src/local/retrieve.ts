/**
 * 本地检索打分（纯函数，无 DOM / 网络依赖，便于单测）。
 *
 * 默认搜索与 RAG 降级共用这一层：
 *   归一化 → 关键词命中 / 二元组 Dice / 编辑距离 / 同义词扩展 → 字段加权打分
 * 网关可用时，embeddings.ts 再叠加向量余弦，用 mergeRanking 合并。
 */

export interface SearchDoc {
  id: number
  name: string
  notes?: string
  tags?: string
  containerName?: string
}

export interface Scored<T> {
  item: T
  /** 关键词得分（未归一化，名称命中约 3 分） */
  score: number
  /** 归一化到 0..1 的关键词得分 */
  kw: number
  /** 向量余弦（无向量为 0） */
  cos: number
  /** 命中来源：语义 / 关键词 / 两者 */
  source: 'vector' | 'keyword' | 'both'
}

const WEIGHT_NAME = 3
const WEIGHT_TAGS = 2
const WEIGHT_NOTES = 1
const WEIGHT_CONTAINER = 1

/** 常见叫法/同义扩展（可继续往里加；只做正向扩展，命中任一即加分）。 */
const SYNONYM_GROUPS: string[][] = [
  ['充电线', '数据线', 'usb线', '电源线'],
  ['耳机', '耳塞', '蓝牙耳机', 'airpods'],
  ['充电器', '充电头', '适配器'],
  ['鼠标', '滑鼠'],
  ['硬盘', '移动硬盘', '固态硬盘'],
  ['螺丝刀', '改锥'],
  ['剪刀', '剪子'],
  ['纸巾', '抽纸', '卫生纸'],
  ['雨伞', '雨具'],
  ['说明书', '手册'],
  ['电池', '电芯'],
]

const SYNONYM_MAP = new Map<string, string[]>()
for (const group of SYNONYM_GROUPS) {
  for (const word of group) {
    SYNONYM_MAP.set(word, group.filter((w) => w !== word))
  }
}

/** 小写 + 全半角归一（保留空格/标点，用于展示与分词）。 */
export function normalizeText(value: string): string {
  return String(value ?? '').normalize('NFKC').toLocaleLowerCase()
}

/** 去空白与标点后的紧凑文本，用于包含/相似度比较。 */
export function compactText(value: string): string {
  return normalizeText(value).replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** 字符串二元组集合（单字直接返回该字）。 */
export function bigrams(value: string): Set<string> {
  const out = new Set<string>()
  if (!value) return out
  if (value.length === 1) { out.add(value); return out }
  for (let i = 0; i + 1 < value.length; i++) out.add(value.slice(i, i + 2))
  return out
}

/** 二元组 Dice 系数（0..1）：对少字、多字、局部命中比较宽容。 */
export function dice(a: string, b: string): number {
  if (!a || !b) return 0
  if (a === b) return 1
  const A = bigrams(a)
  const B = bigrams(b)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const g of A) if (B.has(g)) inter++
  return (2 * inter) / (A.size + B.size)
}

/** 编辑距离（Levenshtein）。 */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = new Array<number>(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1)
    cur[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
    }
    prev = cur
  }
  return prev[b.length]
}

/** 归一化相似度（1 - 编辑距离 / 较长长度），0..1。 */
export function similarity(a: string, b: string): number {
  if (!a || !b) return 0
  const max = Math.max(a.length, b.length)
  return max ? 1 - editDistance(a, b) / max : 0
}

/** 单词在字段里的得分（0..1）：精确 > 包含 > 二元组 Dice > 与字段分词编辑距离。 */
function fieldScore(q: string, field: string): number {
  const f = compactText(field)
  if (!q || !f) return 0
  if (f === q) return 1
  if (f.includes(q)) return 0.92
  const d = dice(q, f)
  if (d >= 0.5) return 0.75 * d
  let best = 0
  for (const part of normalizeText(field).split(/[\s,，、;；/|]+/)) {
    const s = similarity(q, compactText(part))
    if (s > best) best = s
  }
  if (best >= 0.6) return 0.6 * best
  return 0
}

interface QueryTerm { text: string; weight: number }

/**
 * 把查询拆成若干候选词：
 *  - 整句 / 标点分隔出的词（权重 1）
 *  - 长词（≥4 字）的 2 字滑窗（权重 0.55），照顾「军刀在哪」这类整句
 *  - 同义词扩展（权重 0.85）
 */
export function queryTerms(query: string): QueryTerm[] {
  const normalized = normalizeText(query).trim()
  if (!normalized) return []
  const out: QueryTerm[] = []
  const seen = new Set<string>()
  const push = (text: string, weight: number) => {
    const key = compactText(text)
    if (!key || seen.has(key)) return
    seen.add(key)
    out.push({ text: key, weight })
  }
  push(normalized, 1)
  for (const part of normalized.split(/[\s,，、;；/|?？!！。.]+/)) {
    const base = compactText(part)
    if (!base) continue
    push(part, 1)
    if (base.length >= 4) {
      for (let i = 0; i + 2 <= base.length; i++) push(base.slice(i, i + 2), 0.55)
    }
    for (const syn of SYNONYM_MAP.get(base) ?? []) push(syn, 0.85)
  }
  return out
}

/** 单条文档的关键词得分（同一词在各字段加权求和，取所有候选词里的最高值）。 */
export function scoreDoc(doc: SearchDoc, query: string): number {
  const terms = queryTerms(query)
  if (!terms.length) return 0
  const fields: [number, string][] = [
    [WEIGHT_NAME, doc.name],
    [WEIGHT_TAGS, doc.tags ?? ''],
    [WEIGHT_NOTES, doc.notes ?? ''],
    [WEIGHT_CONTAINER, doc.containerName ?? ''],
  ]
  let best = 0
  for (const term of terms) {
    let raw = 0
    for (const [weight, text] of fields) raw += weight * fieldScore(term.text, text)
    best = Math.max(best, raw * term.weight)
  }
  // 名称 + 备注同时命中等场景封顶 4 分
  return Math.min(best, 4)
}

/** 关键词检索：按得分降序返回命中的文档（limit 默认不限）。 */
export function searchDocs<T extends SearchDoc>(docs: T[], query: string, limit = Infinity): Scored<T>[] {
  const out: Scored<T>[] = []
  for (const doc of docs) {
    const score = scoreDoc(doc, query)
    if (score <= 0) continue
    out.push({ item: doc, score, kw: Math.min(1, score / WEIGHT_NAME), cos: 0, source: 'keyword' })
  }
  out.sort((a, b) => b.score - a.score || a.item.id - b.item.id)
  return Number.isFinite(limit) ? out.slice(0, limit) : out
}

/** 余弦相似度（长度不一致或零向量返回 0）。 */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (!a || !b || !a.length || a.length !== b.length) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i])
    const y = Number(b[i])
    dot += x * y
    na += x * x
    nb += y * y
  }
  if (!na || !nb) return 0
  return dot / Math.sqrt(na * nb)
}

/**
 * 混合合并：关键词命中 + 向量命中（id → 余弦）。
 * 打分 = 0.6 * 余弦 + 0.4 * 归一化关键词分；只有向量、余弦过低的不收。
 * 向量表为空时退化为纯关键词排序。
 */
export function mergeRanking<T extends { id: number }>(
  keyword: Scored<T>[],
  vector: Map<number, number>,
  docsById: Map<number, T>,
  limit = 50,
): Scored<T>[] {
  if (!vector.size) {
    return [...keyword].slice(0, limit).map((row) => ({ ...row, source: 'keyword' as const }))
  }
  const kwById = new Map<number, Scored<T>>()
  for (const row of keyword) kwById.set(row.item.id, row)
  const ids = new Set<number>([...kwById.keys(), ...vector.keys()])
  const out: Scored<T>[] = []
  for (const id of ids) {
    const kw = kwById.get(id)
    const cos = Math.max(0, vector.get(id) ?? 0)
    if (!kw && cos < 0.4) continue
    const item = kw?.item ?? docsById.get(id)
    if (!item) continue
    const kwNorm = kw?.kw ?? 0
    const score = 0.6 * cos + 0.4 * kwNorm
    if (score <= 0.1) continue
    const source: Scored<T>['source'] = kw && cos > 0 ? 'both' : cos > 0 ? 'vector' : 'keyword'
    out.push({ item, score, kw: kwNorm, cos, source })
  }
  out.sort((a, b) => b.score - a.score || a.item.id - b.item.id)
  return out.slice(0, limit)
}
