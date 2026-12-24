#!/usr/bin/env node
// render.mjs — 本地 headless Chromium 渲染 CLI（t32：webfetch 可选回退 / 独立调用）
// 用法：
//   node render/render.mjs --url <URL> [--json] [--timeout 15000] [--max-chars 6000]
//   node render/render.mjs --selftest          # 离线自检（verify 命令，不访问外网）
// 依赖：playwright（official/node_modules）+ Chromium（ms-playwright 缓存，国内镜像安装）
// 安全（与 webfetch 同口径）：
//   ① 目标 URL 先过 checkUrl 黑名单（http/https 才判；data/about/blob 无网络面放行给自检）；
//   ② 页面发起的全部子请求（图片/fetch/XHR…）经 route 拦截再过同一黑名单，内网即 abort；
//   ③ 导航超时 15s、输出体积上限、chromium 用后必关（finally close，browserClosed 自证）。

import { chromium } from 'playwright'
import { checkUrl } from '../webfetch.mjs'

export const RENDER_NAV_TIMEOUT_MS = 15000
export const RENDER_MAX_CHARS = 6000
export const RENDER_SETTLE_MS = 400
const LOCAL_SCHEME_RE = /^(data|about|blob):/iu
const HTTP_RE = /^https?:/iu

/**
 * 渲染一个 URL → markdown 正文。
 * @param {object} opts
 * @param {Function} [opts.launchImpl] 测试注入的启动器（spy 断言 SSRF 前置时不启浏览器）
 * @param {Function} [opts.lookupImpl] DNS 注入（与 webfetch.checkUrl 同参）
 * @returns {{ok:boolean, reason?:string, markdown?:string, textLen?:number, blockedRequests?:number, elapsedMs?:number, browserClosed?:boolean}}
 */
export async function renderUrl(url, {
  timeoutMs = RENDER_NAV_TIMEOUT_MS,
  maxChars = RENDER_MAX_CHARS,
  lookupImpl,
  launchImpl,
} = {}) {
  const target = String(url ?? '').trim()
  if (!target) return { ok: false, reason: 'bad_url', markdown: '', textLen: 0, blockedRequests: 0 }
  // ① SSRF 前置：发任何请求/启浏览器之前先过黑名单
  if (HTTP_RE.test(target)) {
    let verdict
    try {
      verdict = await checkUrl(target, lookupImpl ? { lookupImpl } : {})
    } catch {
      verdict = { blocked: true, reason: 'check_error' }
    }
    if (verdict.blocked) {
      return { ok: false, reason: `blocked_${verdict.reason || 'internal'}`, markdown: '', textLen: 0, blockedRequests: 0 }
    }
  }

  const started = Date.now()
  let browser
  let blocked = 0
  let result
  try {
    // 注意：不能写成 (launchImpl ?? chromium.launch)(...)——方法抽取会丢 this（playwright 内部读 this._playwright 会炸）
    const launcher = launchImpl || ((opts) => chromium.launch(opts))
    browser = await launcher({ headless: true })
    const context = await browser.newContext()
    // ② 内联请求同黑名单：页面发起的每个子请求都判一次
    await context.route('**/*', async (route) => {
      const reqUrl = route.request().url()
      if (LOCAL_SCHEME_RE.test(reqUrl)) return route.continue()
      let verdict
      try {
        verdict = await checkUrl(reqUrl, lookupImpl ? { lookupImpl } : {})
      } catch {
        verdict = { blocked: true, reason: 'check_error' }
      }
      if (verdict.blocked) {
        blocked += 1
        return route.abort('blockedbyclient')
      }
      return route.continue()
    })
    const page = await context.newPage()
    await page.goto(target, { timeout: timeoutMs, waitUntil: 'load' })
    await page.waitForTimeout(RENDER_SETTLE_MS)
    const info = await page.evaluate(() => ({
      title: document.title || '',
      text: (document.body && document.body.innerText) || '',
    }))
    const markdown = `${info.title ? `# ${info.title}\n\n` : ''}${info.text}`.slice(0, maxChars)
    result = {
      ok: true,
      url: target,
      title: String(info.title).slice(0, 120),
      markdown,
      textLen: markdown.length,
      blockedRequests: blocked,
      elapsedMs: Date.now() - started,
    }
  } catch (error) {
    const message = String(error?.message ?? error)
    const timedOut = /Timeout .*exceeded|timeout/iu.test(message)
    result = {
      ok: false,
      reason: timedOut ? 'nav_timeout' : 'render_error',
      detail: message.slice(0, 200),
      stack: String(error?.stack ?? '').split('\n').slice(0, 6).join(' | '),
      markdown: '',
      textLen: 0,
      blockedRequests: blocked,
      elapsedMs: Date.now() - started,
    }
  } finally {
    if (browser) await browser.close().catch(() => {})
  }
  // ③ chromium 用后关闭自证（close 在 finally；此处 isConnected 应为 false）
  return { ...result, browserClosed: browser ? browser.isConnected() === false : undefined }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { selftest: false, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--selftest') args.selftest = true
    else if (a === '--json') args.json = true
    else if (a === '--url') args.url = argv[++i]
    else if (a === '--timeout') args.timeout = Number(argv[++i])
    else if (a === '--max-chars') args.maxChars = Number(argv[++i])
    else if (a === '--help' || a === '-h') args.help = true
    else if (!a.startsWith('-') && !args.url) args.url = a
  }
  return args
}

function selftest() {
  let passed = 0
  let failed = 0
  const check = async (name, fn) => {
    try {
      await fn()
      passed += 1
      console.log(`PASS ${name}`)
    } catch (error) {
      failed += 1
      console.log(`FAIL ${name}`)
      console.log(`     ${error?.message || error}`)
    }
  }
  const ok = (cond, msg) => { if (!cond) throw new Error(msg || 'assertion failed') }

  ;(async () => {
    await check('常量：导航超时 15s、输出上限 6000 字', () => {
      ok(RENDER_NAV_TIMEOUT_MS === 15000, `实际 ${RENDER_NAV_TIMEOUT_MS}`)
      ok(RENDER_MAX_CHARS === 6000, `实际 ${RENDER_MAX_CHARS}`)
    })

    await check('SSRF 前置：内网 URL 不启浏览器直接拒（launch spy=0）', async () => {
      let launches = 0
      const spy = async () => { launches += 1; throw new Error('不应启动') }
      const r1 = await renderUrl('http://127.0.0.1:8080/x', { launchImpl: spy })
      ok(r1.ok === false && String(r1.reason).startsWith('blocked_'), JSON.stringify(r1))
      const r2 = await renderUrl('http://169.254.169.254/latest/meta-data/', { launchImpl: spy })
      ok(r2.ok === false && String(r2.reason).startsWith('blocked_'), JSON.stringify(r2))
      ok(launches === 0, `launch 被调用 ${launches} 次（黑名单必须在启浏览器之前）`)
    })

    await check('真实渲染 JS 动态页：脚本执行后的正文被抓出 + 浏览器已关', async () => {
      const page = 'data:text/html,<html><head><title>RenderSelftest</title></head><body><script>document.body.innerHTML="<h1>RENDER_OK_"+(2+3)+"</h1><p>js rendered body</p>"</script></body></html>'
      const r = await renderUrl(page)
      ok(r.ok === true, JSON.stringify(r))
      ok(r.markdown.includes('RENDER_OK_5'), `markdown=${JSON.stringify(r.markdown)}`)
      ok(r.markdown.includes('js rendered body'), `markdown=${JSON.stringify(r.markdown)}`)
      ok(r.markdown.startsWith('# RenderSelftest'), 'title 转 markdown 一级标题')
      ok(r.browserClosed === true, 'chromium 用后必须关闭')
    })

    await check('内联请求同黑名单：页面请求内网被拦（blockedRequests≥1）', async () => {
      const page = 'data:text/html,<html><body><img src="http://169.254.169.254/steal.png"><script>fetch("http://10.1.2.3/leak").catch(()=>{})</script><p>inline-block-selftest</p></body></html>'
      const r = await renderUrl(page)
      ok(r.ok === true, JSON.stringify(r))
      ok(r.blockedRequests >= 1, `blockedRequests=${r.blockedRequests}（内网子请求必须被 abort）`)
      ok(r.markdown.includes('inline-block-selftest'), '正文仍渲染')
      ok(r.browserClosed === true, 'chromium 用后必须关闭')
    })

    await check('输出体积上限：maxChars 截断生效', async () => {
      const long = 'data:text/html,<html><body><script>document.body.textContent="A".repeat(5000)</script></body></html>'
      const r = await renderUrl(long, { maxChars: 100 })
      ok(r.ok === true, JSON.stringify(r))
      ok(r.textLen <= 100, `textLen=${r.textLen}`)
    })

    await check('导航超时分支：timeoutMs=1 → nav_timeout（不挂死）', async () => {
      const page = 'data:text/html,<html><body><script>void 0</script></body></html>'
      const r = await renderUrl(page, { timeoutMs: 1, maxChars: 50 })
      // data: 极快可能成功也可能超时；两种结局都合法，但绝不允许挂住或抛错
      ok(r.ok === true || r.reason === 'nav_timeout', JSON.stringify(r))
    })

    console.log('')
    console.log(`selftest：通过 ${passed}，失败 ${failed}`)
    if (failed > 0) {
      console.log('结果：FAIL')
      process.exitCode = 1
    } else {
      console.log('结果：PASS')
    }
  })().catch((error) => {
    console.error('selftest crash:', error)
    process.exitCode = 1
  })
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || !args.url) {
    console.log('用法: node render/render.mjs --url <URL> [--json] [--timeout 15000] [--max-chars 6000] ｜ --selftest')
    if (args.help) return
    process.exitCode = 2
    return
  }
  const result = await renderUrl(args.url, {
    ...(args.timeout ? { timeoutMs: args.timeout } : {}),
    ...(args.maxChars ? { maxChars: args.maxChars } : {}),
  })
  if (args.json) console.log(JSON.stringify(result))
  else if (result.ok) console.log(result.markdown)
  else {
    console.error(`RENDER_FAIL reason=${result.reason} detail=${result.detail || ''}`)
    process.exitCode = 1
  }
}

const isMain = process.argv[1] && process.argv[1].endsWith('render.mjs')
if (isMain) {
  const args = parseArgs(process.argv.slice(2))
  if (args.selftest) selftest()
  else main().catch((error) => {
    console.error(`ERROR: ${error?.message || error}`)
    process.exitCode = 1
  })
}
