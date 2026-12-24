#!/usr/bin/env node
// stickerpick.mjs — t59：表情包反强化取样 + 洗牌袋轮换（纯逻辑，DB/文件由调用方注入）。
//
// 用法：bridge 取表情时用它替换 randomSticker：
//   const cfg = resolveStickerDiversity(source)
//   const pick = nextShuffledSticker({ ids, bag, loadBag, saveBag, recentIds, cfg, rand })
// 排序辅助：compareStickerRows(a, b, { matchOf }) 用于 searchStickers 的 SQL/JS 排序。

export const STICKER_DIVERSITY_DEFAULTS = Object.freeze({ recentExclude: 5, bag: true })

export function resolveStickerDiversity(source = null) {
  const raw = source?.sticker?.diversity && typeof source.sticker.diversity === 'object' ? source.sticker.diversity : {}
  const n = Number(raw.recentExclude)
  const recentExclude = Number.isFinite(n) ? Math.min(20, Math.max(0, Math.floor(n))) : STICKER_DIVERSITY_DEFAULTS.recentExclude
  return { recentExclude, bag: raw.bag !== false }
}

/** Fisher–Yates（注入 rand，便于测试）；不修改入参。 */
export function shuffleIds(ids = [], rand = Math.random) {
  const out = [...(Array.isArray(ids) ? ids : [])]
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1))
    const t = out[i]
    out[i] = out[j]
    out[j] = t
  }
  return out
}

/**
 * 从候选里排除最近使用的 id；若排除后为空 → 放开（返回全部）。
 * @returns {{candidates:number[], blocked:number}}
 */
export function excludeRecent(ids = [], recentIds = [], recentExclude = 5) {
  const all = Array.isArray(ids) ? ids : []
  const recent = new Set((Array.isArray(recentIds) ? recentIds : []).slice(0, Math.max(0, recentExclude)))
  if (!recent.size) return { candidates: all, blocked: 0 }
  const kept = all.filter((id) => !recent.has(id))
  if (!kept.length) return { candidates: all, blocked: 0 }
  return { candidates: kept, blocked: all.length - kept.length }
}

/** 推进最近使用环（最多 keep 个，最新在前）。 */
export function pushRecent(recentIds = [], id, keep = 5) {
  if (id === undefined || id === null) return Array.isArray(recentIds) ? recentIds : []
  const next = [id, ...(Array.isArray(recentIds) ? recentIds : []).filter((x) => x !== id)]
  return next.slice(0, Math.max(0, keep))
}

/**
 * 洗牌袋取一张：
 *  - bag 为空或已耗尽 → 用 ids 洗牌重建（优先剔除最近使用，候选不足整袋放开）
 *  - 依次从袋里取，跳过最近使用；袋内全被排除时重置再取
 * @returns {{id:any, bag:number[], via:'bag'|'random', blocked:number}}
 */
export function nextShuffledSticker({
  ids = [], bag = [], recentIds = [], cfg = STICKER_DIVERSITY_DEFAULTS, rand = Math.random,
} = {}) {
  const all = [...new Set((Array.isArray(ids) ? ids : []))].filter((x) => x !== undefined && x !== null)
  if (!all.length) return { id: null, bag: [], via: 'random', blocked: 0 }
  if (!cfg || cfg.bag === false) {
    const pick = all[Math.floor(rand() * all.length)]
    return { id: pick, bag: [], via: 'random', blocked: 0 }
  }
  const { candidates, blocked } = excludeRecent(all, recentIds, cfg.recentExclude)
  let working = Array.isArray(bag) ? bag.filter((id) => all.includes(id)) : []
  if (!working.length) working = shuffleIds(candidates, rand)
  // 从袋里取第一个不在最近使用里的
  for (let i = 0; i < working.length; i += 1) {
    const id = working[i]
    const rest = working.slice(i + 1)
    if (excludeRecent([id], recentIds, cfg.recentExclude).blocked === 0) {
      return { id, bag: rest, via: 'bag', blocked }
    }
  }
  // 全被排除 → 重洗一袋，取第一张
  const fresh = shuffleIds(candidates, rand)
  return { id: fresh[0], bag: fresh.slice(1), via: 'bag', blocked }
}
