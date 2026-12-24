#!/usr/bin/env node
// dbmig.mjs — SQLite 开库小工具（t69，按 t50 审计建议）：
//   ① applyBusyTimeout：PRAGMA busy_timeout=3000（并发写者排队等锁而非立即 SQLITE_BUSY）。
//   ② ensureColumns：CREATE IF NOT EXISTS 不会给旧表补列 → 先 PRAGMA table_info 检测缺列再 ALTER ADD。
//      注：SQLite 的 ALTER ADD COLUMN 不能带 CHECK/NOT NULL 约束 → 迁移定义用裸类型
//      （约束仅保留在新表的 CREATE 里；旧表迁移后少约束属预期，行为上列先能用）。
//      标识符全部来自模块内常量（无用户输入），无注入面。

export const DEFAULT_BUSY_TIMEOUT_MS = 3000

/** 开库即设 busy_timeout（默认 3000ms），返回实际生效值。 */
export function applyBusyTimeout(db, ms = DEFAULT_BUSY_TIMEOUT_MS) {
  const value = Number.isFinite(Number(ms)) && Number(ms) >= 0 ? Math.floor(Number(ms)) : DEFAULT_BUSY_TIMEOUT_MS
  db.exec(`PRAGMA busy_timeout = ${value}`)
  return value
}

/** 读回 busy_timeout（PRAGMA 实证用）。 */
export function readBusyTimeout(db) {
  try {
    const row = db.prepare('PRAGMA busy_timeout').get()
    return Number(row?.timeout ?? row?.busy_timeout ?? NaN)
  } catch {
    return NaN
  }
}

/**
 * 缺列迁移：spec = { 列名: '类型定义' }。
 * @returns {string[]} 实际执行了 ALTER 的列名（迁移用例断言用）
 */
export function ensureColumns(db, table, spec = {}) {
  const added = []
  if (!table || typeof table !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(table)) return added
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name))
  for (const [column, typeDef] of Object.entries(spec)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(column)) continue
    if (have.has(column)) continue
    const def = String(typeDef ?? '').trim()
    if (!/^(INTEGER|TEXT|REAL|BLOB|NUMERIC)(\s|$)/iu.test(def)) continue // 只接受裸类型（防把约束串进来）
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`)
    added.push(column)
  }
  return added
}
