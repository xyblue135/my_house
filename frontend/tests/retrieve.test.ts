import { describe, expect, it } from 'vitest'
import {
  bigrams, compactText, cosine, dice, editDistance, mergeRanking, normalizeText,
  queryTerms, searchDocs, similarity, type SearchDoc,
} from '../src/local/retrieve'

function doc(id: number, name: string, extra: Partial<SearchDoc> = {}): SearchDoc {
  return { id, name, ...extra }
}

describe('retrieve: 文本归一化与相似度', () => {
  it('NFKC 归一 + 小写 + 去空白标点', () => {
    expect(normalizeText('ＵＳＢ　充电线')).toBe('usb 充电线')
    expect(compactText('USB，充电线 / 2m')).toBe('usb充电线2m')
  })

  it('二元组 Dice：局部/少字命中高于无关词', () => {
    expect(dice('充电线', '充电器线')).toBeCloseTo(0.4, 5)
    expect(dice('充电线', '充电线')).toBe(1)
    expect(dice('充电线', '鼠标垫')).toBe(0)
    expect(bigrams('刀')).toEqual(new Set(['刀']))
  })

  it('编辑距离与归一化相似度', () => {
    expect(editDistance('充电线', '充电先')).toBe(1)
    expect(similarity('充电线', '充电先')).toBeCloseTo(2 / 3, 5)
    expect(editDistance('', 'abc')).toBe(3)
  })
})

describe('retrieve: 关键词打分与排序', () => {
  const docs = [
    doc(1, '瑞士军刀', { tags: '工具', containerName: '工具箱' }),
    doc(2, '充电线', { notes: '白色 Type-C，放在书桌抽屉', tags: '数码', containerName: '常用盒子' }),
    doc(3, '鼠标垫', { notes: '黑色大号', containerName: '书桌' }),
    doc(4, '螺丝刀', { tags: '工具', containerName: '工具箱' }),
  ]

  it('名称直接命中排在最前', () => {
    const hits = searchDocs(docs, '充电线')
    expect(hits[0].item.id).toBe(2)
    expect(hits[0].score).toBeGreaterThan(2)
  })

  it('整句也能找到：军刀在哪 → 瑞士军刀', () => {
    const hits = searchDocs(docs, '军刀在哪')
    expect(hits.map((h) => h.item.id)).toContain(1)
  })

  it('打错字仍能模糊命中（充电先 → 充电线）', () => {
    const hits = searchDocs(docs, '充电先')
    expect(hits.map((h) => h.item.id)).toContain(2)
  })

  it('同义词扩展：数据线 → 充电线', () => {
    const hits = searchDocs(docs, '数据线')
    expect(hits.map((h) => h.item.id)).toContain(2)
  })

  it('容器名/备注也能命中，但权重低于名称', () => {
    const hits = searchDocs(docs, '工具箱')
    expect(hits.map((h) => h.item.id)).toEqual(expect.arrayContaining([1, 4]))
    const byName = searchDocs(docs, '工具')
    expect(byName[0].source).toBe('keyword')
  })

  it('候选词包含同义词与 2 字滑窗', () => {
    const words = queryTerms('数据线').map((t) => t.text)
    expect(words).toContain('充电线')
    const long = queryTerms('鼠标垫丢了').map((t) => t.text)
    expect(long).toContain('鼠标')
  })

  it('空查询没有任何命中', () => {
    expect(searchDocs(docs, '   ')).toEqual([])
  })
})

describe('retrieve: 向量余弦与混合合并', () => {
  it('余弦：同向为 1，正交为 0，长度不等为 0', () => {
    expect(cosine([1, 0], [1, 0])).toBe(1)
    expect(cosine([1, 0], [0, 1])).toBe(0)
    expect(cosine([1, 0], [1, 0, 0])).toBe(0)
    expect(cosine([0, 0], [1, 0])).toBe(0)
  })

  it('没有向量时退化为纯关键词排序', () => {
    const items = [doc(1, '充电线'), doc(2, '充电头')]
    const kw = searchDocs(items, '充电线')
    const merged = mergeRanking(kw, new Map(), new Map(items.map((d) => [d.id, d])))
    expect(merged[0].item.id).toBe(1)
    expect(merged[0].source).toBe('keyword')
  })

  it('向量命中即使没有关键词也会进入结果（余弦过阈值）', () => {
    const items = [doc(1, 'GAN 充电器'), doc(2, '鼠标垫')]
    const kw = searchDocs(items, '那个方形小物件')
    const vector = new Map([[1, 0.82], [2, 0.15]])
    const merged = mergeRanking(kw, vector, new Map(items.map((d) => [d.id, d])))
    expect(merged.map((m) => m.item.id)).toEqual([1])
    expect(merged[0].source).toBe('vector')
  })

  it('关键词与向量同时命中标 both，关键词精确命中分数不低于弱向量', () => {
    const items = [doc(1, '充电线'), doc(2, 'GAN 充电器')]
    const kw = searchDocs(items, '充电线')
    const vector = new Map([[1, 0.9], [2, 0.42]])
    const merged = mergeRanking(kw, vector, new Map(items.map((d) => [d.id, d])))
    expect(merged[0].item.id).toBe(1)
    expect(merged[0].source).toBe('both')
    // 只有关键词的 id（假设没算向量）仍能保留一定分数
    const kwOnly = mergeRanking(kw, new Map([[2, 0.42]]), new Map(items.map((d) => [d.id, d])))
    expect(kwOnly.some((m) => m.item.id === 1)).toBe(true)
  })
})
