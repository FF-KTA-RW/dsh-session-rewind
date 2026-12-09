import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { TRUNCATE_SUMMARY_PREFIX, isTruncateSummary } from '../marker.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

// ── 常量本体 ─────────────────────────────────────────────────────────
{
  assert.equal(TRUNCATE_SUMMARY_PREFIX, '[session-rewind] ', '前缀应跟随插件名')
  assert.equal(isTruncateSummary(`${TRUNCATE_SUMMARY_PREFIX}任意内容`), true)
  assert.equal(isTruncateSummary('普通压缩摘要'), false)
  assert.equal(isTruncateSummary('[session-truncate] 更名前的旧记录'), false, '不保留历史前缀兼容')
  assert.equal(isTruncateSummary(''), false)
  assert.equal(isTruncateSummary(undefined), false)
  assert.equal(isTruncateSummary(123), false)
}

// ── 跨层一致性：客户端内嵌字面量必须与 Host 完全一致 ─────────────────
{
  const clientSource = readFileSync(join(root, 'client.js'), 'utf8')
  const declared = /const TRUNCATE_SUMMARY_PREFIX = '([^']*)'/u.exec(clientSource)
  assert.notEqual(declared, null, 'client.js 必须内嵌 TRUNCATE_SUMMARY_PREFIX 常量')
  assert.equal(
    declared[1],
    TRUNCATE_SUMMARY_PREFIX,
    'client.js 与 marker.js 的前缀必须逐字一致，否则徽标会静默不显示',
  )

  // 客户端只能从节点数据里读 summary，不应另造别名常量。
  assert.equal(
    (clientSource.match(/const TRUNCATE_SUMMARY_PREFIX = /gu) ?? []).length,
    1,
    'client.js 中该常量只应声明一次',
  )
}

// ── 写入端确实使用了该前缀 ───────────────────────────────────────────
{
  const hostSource = readFileSync(join(root, 'truncate.js'), 'utf8')
  assert.ok(
    hostSource.includes('TRUNCATE_SUMMARY_PREFIX'),
    'truncate.js 必须引用共享前缀，而不是自己拼字符串',
  )
  assert.equal(
    hostSource.includes("'[session-rewind] '"),
    false,
    'truncate.js 不应重复硬编码前缀字面量',
  )
}

console.log('marker.test.mjs: OK')