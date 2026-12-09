/**
 * Minimal Chromium control for Xiaohongshu login and profile listing.
 *
 * Xiaohongshu signs its web API in page JavaScript, so the reliable way to read
 * a profile is to let a real browser run the site and observe the requests it
 * makes. This module launches a local Chrome/Chromium with a persistent profile
 * (cookies survive restarts) and speaks the DevTools protocol over the built-in
 * WebSocket. No npm dependency is added.
 */
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const PROFILE_DIR = join(homedir(), 'Library', 'Application Support', 'dsh-livephoto', 'xhs-browser')
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function candidateBrowsers() {
  const explicit = (process.env.XHS_BROWSER || '').trim()
  if (explicit !== '') return [explicit]
  const list = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  ]
  const cache = join(homedir(), 'Library', 'Caches', 'ms-playwright')
  if (existsSync(cache)) {
    for (const entry of readdirNames(cache).sort().reverse()) {
      list.push(join(cache, entry, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'))
      list.push(join(cache, entry, 'chrome-mac', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'))
      list.push(join(cache, entry, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'))
    }
  }
  return list
}

function readdirNames(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

export function findBrowser() {
  for (const path of candidateBrowsers()) {
    if (path && existsSync(path)) return path
  }
  throw new Error(
    '没有找到可用的 Chrome/Chromium。请安装 Google Chrome，或把 XHS_BROWSER 设为浏览器可执行文件的绝对路径。',
  )
}

class Cdp extends EventEmitter {
  constructor(ws) {
    super()
    this.ws = ws
    this.nextId = 1
    this.pending = new Map()
    ws.addEventListener('message', (event) => {
      let message
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (message.error) reject(new Error(message.error.message || JSON.stringify(message.error)))
        else resolve(message.result)
        return
      }
      if (message.method) this.emit(message.method, message.params)
    })
    ws.addEventListener('close', () => {
      for (const { reject } of this.pending.values()) reject(new Error('DevTools connection closed'))
      this.pending.clear()
      this.emit('closed')
    })
  }

  static async connect(url) {
    const ws = new WebSocket(url)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', () => reject(new Error('无法连接浏览器 DevTools')), { once: true })
    })
    return new Cdp(ws)
  }

  send(method, params = {}, timeoutMs = 60_000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`DevTools ${method} timed out`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  close() {
    try { this.ws.close() } catch {}
  }
}

export class BrowserSession {
  constructor(child, port, cdp, mode) {
    this.child = child
    this.port = port
    this.cdp = cdp
    this.mode = mode
    this.closed = false
  }

  static async launch({ headless = true } = {}) {
    await mkdir(PROFILE_DIR, { recursive: true })

    // Reuse a browser that is already running for this profile (for example
    // the login window left open between two tool calls).
    const existing = await BrowserSession.attach()
    if (existing) {
      if (headless) return existing
      // A visible QR window cannot be recovered from a headless instance.
      await existing.close()
    }

    const binary = findBrowser()
    const portFile = join(PROFILE_DIR, 'DevToolsActivePort')
    rmSync(portFile, { force: true })

    const args = [
      '--remote-debugging-port=0',
      `--user-data-dir=${PROFILE_DIR}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-blink-features=AutomationControlled',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--window-size=1280,960',
    ]
    if (headless) args.push('--headless=new')
    args.push('about:blank')

    const child = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: true })
    child.unref()
    let stderr = ''
    child.stderr?.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-4000) })

    let port = 0
    const deadline = Date.now() + 25_000
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`浏览器启动失败：${stderr.trim() || `exit ${child.exitCode}`}`)
      }
      try {
        const text = await readFile(portFile, 'utf8')
        port = Number(text.split('\n')[0])
        if (port > 0) break
      } catch {}
      await sleep(200)
    }
    if (!port) {
      try { child.kill('SIGKILL') } catch {}
      throw new Error('浏览器没有打开调试端口；可能存在旧的浏览器实例占用登录目录。')
    }

    let cdp
    try {
      const target = await waitForPage(port)
      cdp = await Cdp.connect(target.webSocketDebuggerUrl)
      const session = new BrowserSession(child, port, cdp, headless ? 'headless' : 'headed')
      await session.prepare()
      return session
    } catch (error) {
      // A browser that started but never became usable still holds the profile
      // lock, so every later launch would fail with "profile in use".
      try { cdp?.close() } catch {}
      try { child.kill('SIGKILL') } catch {}
      throw error
    }
  }

  static async attach() {
    let port
    try {
      port = Number(readFileSync(join(PROFILE_DIR, 'DevToolsActivePort'), 'utf8').split('\n')[0])
    } catch {
      return null
    }
    if (!port) return null
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(800) })
      if (!response.ok) return null
      const target = await waitForPage(port)
      const cdp = await Cdp.connect(target.webSocketDebuggerUrl)
      // A previously attached window cannot be classified reliably; treat it as
      // headed so login can reuse it and batch can close it if needed.
      const session = new BrowserSession(null, port, cdp, 'headed')
      await session.prepare()
      return session
    } catch {
      return null
    }
  }

  async prepare() {
    await this.cdp.send('Page.enable')
    await this.cdp.send('Runtime.enable')
    await this.cdp.send('Network.enable', {
      maxTotalBufferSize: 200_000_000,
      maxResourceBufferSize: 20_000_000,
    })
  }

  async navigate(url, waitMs = 2500) {
    await this.cdp.send('Page.navigate', { url })
    await sleep(waitMs)
    // Wait for the document to become interactive without hanging on ads.
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      try {
        const value = await this.evaluate('document.readyState')
        if (value === 'interactive' || value === 'complete') break
      } catch {}
      await sleep(250)
    }
  }

  async evaluate(expression, { awaitPromise = true } = {}) {
    const result = await this.cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    })
    if (result.exceptionDetails) {
      const text = result.exceptionDetails.exception?.description || result.exceptionDetails.text || '页面脚本执行失败'
      throw new Error(text)
    }
    return result.result?.value
  }

  async wheel(deltaY = 2200) {
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: 640,
      y: 520,
      deltaX: 0,
      deltaY,
    })
  }

  async getCookies() {
    const result = await this.cdp.send('Network.getCookies', {
      urls: ['https://www.xiaohongshu.com', 'https://www.rednote.com'],
    })
    return result.cookies || []
  }

  async loggedIn() {
    try {
      const cookies = await this.getCookies()
      // The guest session lives on .xiaohongshu.com; after a real scan an
      // authenticated session and id_token appear on .rednote.com.
      return cookies.some((cookie) => cookie.name === 'id_token' && cookie.value)
        || cookies.some((cookie) => cookie.name === 'web_session' && /rednote\.com$/i.test(cookie.domain) && cookie.value)
    } catch {
      return false
    }
  }

  async screenshot(file) {
    const result = await this.cdp.send('Page.captureScreenshot', { format: 'png' })
    await writeFile(file, Buffer.from(result.data, 'base64'))
    return file
  }

  async close() {
    if (this.closed) return
    this.closed = true
    try { await this.cdp.send('Browser.close', {}, 5000) } catch {}
    this.cdp.close()
    if (this.child) {
      const deadline = Date.now() + 5000
      while (this.child.exitCode === null && Date.now() < deadline) await sleep(100)
      if (this.child.exitCode === null) {
        try { this.child.kill('SIGKILL') } catch {}
      }
    }
  }
}

async function waitForPage(port) {
  const deadline = Date.now() + 20_000
  let last
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) })).json()
      last = list
      const page = list.find((item) => item.type === 'page')
      if (page?.webSocketDebuggerUrl) return page
    } catch {}
    await sleep(250)
  }
  throw new Error(`浏览器没有可用的页面目标${last ? `：${JSON.stringify(last).slice(0, 300)}` : ''}`)
}
