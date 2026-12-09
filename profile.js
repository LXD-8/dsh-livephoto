/**
 * Xiaohongshu account login and profile batch downloads.
 *
 * Login is a real browser window with Xiaohongshu's own QR code. The browser
 * profile persists cookies, so the scan is needed only once. Listing a profile
 * observes the requests the logged-in page makes (`user_posted`), because those
 * requests carry Xiaohongshu's current page-generated signature. Note pages are
 * then read directly with their per-note `xsec_token`, and every image / video
 * is downloaded with a caller-set delay.
 */
import { createWriteStream, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { finished } from 'node:stream/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fetchNote } from './xhs.js'
import { BrowserSession, PROFILE_DIR } from './browser.js'

const APP_DIR = join(homedir(), 'Library', 'Application Support', 'dsh-livephoto')
const SESSION_FILE = join(APP_DIR, 'session.json')
const QR_FILE = join(APP_DIR, 'login-qr.png')
export const DEFAULT_OUTPUT_ROOT = join(homedir(), 'Downloads', '小红书')
export const MAX_INTERVAL_SECONDS = 120

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
// Chinese share blurbs often put a full-width comma right after the URL, with no
// space. Do not let that punctuation become part of the URL.
const SHARE_LINK = /https?:\/\/[^\s"'<>，。！？、；：）】》〉」』]+/i
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class CanceledError extends Error {}

let loginSession = null
let loginCheckInFlight = null
const jobs = new Map()
let latestJobId = ''

/** Clamp the UI/tool interval to the documented 1–120 second range. */
export function normalizeIntervalSeconds(value, fallback = 5) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(MAX_INTERVAL_SECONDS, Math.max(1, number))
}

/** `YYYY-MM-DD` in the machine's local time zone (the same clock filenames use). */
export function formatLocalDate(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value)) return 'unknown-date'
  try {
    return new Intl.DateTimeFormat('en-CA', {
      year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(value))
  } catch {
    return 'unknown-date'
  }
}

/** Parse the optional `since` date, rejecting impossible dates instead of ignoring them. */
function parseSince(value) {
  const text = String(value ?? '').trim()
  if (text === '') return 0
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) throw new Error('since 需要 YYYY-MM-DD 格式，例如 2026-10-13')
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const date = new Date(`${text}T00:00:00`)
  if (
    Number.isNaN(date.getTime())
    || date.getFullYear() !== year
    || date.getMonth() + 1 !== month
    || date.getDate() !== day
  ) {
    throw new Error(`since 不是有效日期：${text}`)
  }
  return date.getTime()
}

function isRunningJob() {
  for (const job of jobs.values()) {
    if (job.status === 'running') return job
  }
  return null
}

function ensureAppDir() {
  mkdirSync(APP_DIR, { recursive: true })
}

function readSession() {
  try {
    return JSON.parse(readFileSync(SESSION_FILE, 'utf8'))
  } catch {
    return null
  }
}

function writeSession(patch = {}) {
  ensureAppDir()
  const previous = readSession() || {}
  // Drop the legacy field that used to hold the target profile's nickname.
  delete previous.nickname
  const next = {
    loggedIn: true,
    loggedInAt: new Date().toISOString(),
    accountNickname: '',
    accountUserId: '',
    ...previous,
    ...patch,
  }
  writeFileSync(SESSION_FILE, JSON.stringify(next, null, 2))
  return next
}

export function sessionStatus() {
  const session = readSession()
  return {
    loggedIn: session?.loggedIn === true,
    // Older versions stored the *target* profile's nickname here. Only the
    // account nickname captured at login is trustworthy.
    nickname: session?.accountNickname || '',
    since: session?.loggedInAt || '',
  }
}

function trimUrlPunctuation(value) {
  return String(value || '').replace(/[),.;!?，。！？、；：）】》〉」』]+$/g, '')
}

/** Resolve a share link, profile URL, or bare user id. */
export async function resolveProfile(input) {
  const text = String(input || '').trim()
  if (text === '') throw new Error('需要小红书主页链接、分享口令或用户 ID')

  let url = ''
  const link = text.match(SHARE_LINK)
  if (link) url = trimUrlPunctuation(link[0])
  else if (/^[0-9a-f]{24}$/i.test(text)) return { userId: text, profileUrl: `https://www.xiaohongshu.com/user/profile/${text}`, token: '' }
  else if (/user\/profile\//i.test(text)) url = trimUrlPunctuation(text.startsWith('http') ? text : `https://${text}`)
  else throw new Error('没有在输入里找到小红书主页链接或用户 ID')

  if (/xhslink\.(cn|com)/i.test(url)) {
    const response = await fetch(url, {
      redirect: 'follow',
      headers: { 'user-agent': MOBILE_UA, 'accept-language': 'zh-CN,zh;q=0.9' },
      signal: AbortSignal.timeout(20_000),
    })
    url = response.url || url
    try { await response.body?.cancel() } catch {}
  }

  const match = url.match(/user\/profile\/([0-9a-f]{24})/i)
  if (!match) throw new Error('链接没有指向小红书用户主页')
  let token = ''
  try {
    token = new URL(url).searchParams.get('xsec_token') || ''
  } catch {}
  return {
    userId: match[1],
    profileUrl: `https://www.xiaohongshu.com/user/profile/${match[1]}${token ? `?xsec_token=${encodeURIComponent(token)}&xsec_source=app_share` : ''}`,
    token,
  }
}

/** Read the QR from the login page's own data-url image (a screenshot of a
 * headed window can stall on macOS when the window is occluded). */
async function captureQr(session) {
  const dataUrl = await session.evaluate('document.querySelector("img.qrcode-img")?.src || document.querySelector("canvas")?.toDataURL?.() || ""').catch(() => '')
  if (!dataUrl || !dataUrl.startsWith('data:image/')) return ''
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return ''
  ensureAppDir()
  await writeFile(QR_FILE, Buffer.from(dataUrl.slice(comma + 1), 'base64'))
  return QR_FILE
}

/**
 * Read the signed-in account's own profile from the "我" link. Reading the
 * *target* account's nickname into the session would mislabel the login card.
 */
async function readOwnAccount(session) {
  const ownHref = `(() => {
    const anchor = Array.from(document.querySelectorAll('a[href*="/user/profile/"]'))
      .find((item) => (item.textContent || '').trim() === '我');
    return anchor ? anchor.getAttribute('href') : '';
  })()`
  try {
    let href = await session.evaluate(ownHref)
    if (!href) {
      await session.navigate('https://www.xiaohongshu.com/explore', 3000)
      href = await session.evaluate(ownHref)
    }
    const match = String(href || '').match(/user\/profile\/([0-9a-f]{24})/i)
    if (!match) return { userId: '', nickname: '' }
    await session.navigate(`https://www.xiaohongshu.com/user/profile/${match[1]}`, 3500)
    const nickname = await session.evaluate(`(
      document.querySelector('.user-nickname')?.textContent
      || document.querySelector('.user-name')?.textContent
      || (document.title || '').replace(/\\s+-\\s+.*$/, '')
      || ''
    ).trim()`)
    return { userId: match[1], nickname: String(nickname || '').trim().slice(0, 60) }
  } catch {
    return { userId: '', nickname: '' }
  }
}

/** Persist the login and close the QR window. */
async function completeLogin(session, prefix = '登录成功') {
  if (session.closed) {
    return { loggedIn: true, nickname: sessionStatus().nickname, message: '登录状态已保存。' }
  }
  const account = await readOwnAccount(session)
  writeSession({ accountNickname: account.nickname, accountUserId: account.userId })
  try { await session.close() } catch {}
  if (loginSession === session) loginSession = null
  return {
    loggedIn: true,
    nickname: account.nickname,
    message: account.nickname ? `${prefix}：${account.nickname}。` : `${prefix}，已保存登录状态。`,
  }
}

/** Open a visible login window and return immediately with a QR image. */
export async function startLogin() {
  const running = isRunningJob()
  if (running) throw new Error(`批量下载任务 ${running.id} 正在运行，请先停止再重新登录。`)
  if (loginCheckInFlight) {
    try { await loginCheckInFlight } catch {}
  }
  ensureAppDir()
  if (loginSession) {
    try { await loginSession.close() } catch {}
    loginSession = null
  }

  const session = await BrowserSession.launch({ headless: false })
  loginSession = session
  if (await session.loggedIn()) return completeLogin(session, '当前已登录小红书账号')
  await session.navigate('https://www.xiaohongshu.com/login', 4500)

  let qrImage = ''
  for (let i = 0; i < 8 && qrImage === ''; i += 1) {
    qrImage = await captureQr(session)
    if (qrImage === '') await sleep(700)
  }
  return {
    loggedIn: false,
    pending: true,
    qrImage,
    message: qrImage
      ? '登录窗口已打开。请用小红书 App 扫码；扫完后调用 action=login_status。'
      : '登录窗口已打开，但没有读到二维码；请直接在窗口里扫码，然后调用 action=login_status。',
  }
}

async function doCheckLogin() {
  const running = isRunningJob()
  if (running) {
    return { loggedIn: false, pending: false, message: `批量下载任务 ${running.id} 正在运行，登录检查已跳过。` }
  }
  if (!loginSession) {
    loginSession = await BrowserSession.attach().catch(() => null)
    if (!loginSession) return { loggedIn: false, pending: false, message: '没有打开的登录窗口。' }
  }
  try {
    if (await loginSession.loggedIn()) return await completeLogin(loginSession)
    const qrImage = await captureQr(loginSession)
    return { loggedIn: false, pending: true, qrImage, message: '等待扫码…' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/closed|disconnected|target/i.test(message)) {
      loginSession = null
      return { loggedIn: false, pending: false, message: '登录窗口已关闭，请重新点「扫码登录」。' }
    }
    return { loggedIn: false, pending: true, message }
  }
}

/** One quick check for the panel's polling loop (single-flight per Host). */
export async function checkLogin() {
  if (loginCheckInFlight) return loginCheckInFlight
  loginCheckInFlight = doCheckLogin().finally(() => { loginCheckInFlight = null })
  return loginCheckInFlight
}

/** Wait for the QR scan to complete. Keeps the window open when it times out. */
export async function waitForLogin(waitSeconds = 180) {
  const running = isRunningJob()
  if (running) throw new Error(`批量下载任务 ${running.id} 正在运行，请先停止再检查登录。`)
  if (loginCheckInFlight) {
    try { await loginCheckInFlight } catch {}
  }
  if (!loginSession) {
    const known = sessionStatus()
    if (known.loggedIn) {
      return { loggedIn: true, nickname: known.nickname, message: '当前已登录小红书账号。' }
    }
    loginSession = await BrowserSession.attach().catch(() => null)
    if (!loginSession) {
      return { loggedIn: false, pending: false, message: '没有打开的登录窗口，请先调用 action=login。' }
    }
  }
  const deadline = Date.now() + Math.max(5, Math.min(600, waitSeconds)) * 1000
  let qrImage = ''
  while (Date.now() < deadline) {
    try {
      if (await loginSession.loggedIn()) return await completeLogin(loginSession)
      if (!qrImage) qrImage = await captureQr(loginSession)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/closed|disconnected|target/i.test(message)) {
        loginSession = null
        return { loggedIn: false, pending: false, message: '登录窗口已关闭，请重新调用 action=login。' }
      }
    }
    await sleep(2000)
  }
  return {
    loggedIn: false,
    pending: true,
    qrImage,
    message: '还没有完成扫码；二维码过期会自动刷新，可以继续等待。',
  }
}

export async function logout() {
  const running = isRunningJob()
  if (running) throw new Error(`批量下载任务 ${running.id} 正在运行，请先停止再退出登录。`)
  if (loginCheckInFlight) {
    try { await loginCheckInFlight } catch {}
  }
  try { if (loginSession) await loginSession.close() } catch {}
  loginSession = null
  await sleep(250)
  // A browser left over from an earlier Host process is not tracked by
  // loginSession; close it before deleting its profile directory.
  const leftover = await BrowserSession.attach().catch(() => null)
  if (leftover) { try { await leftover.close() } catch {} }
  rmSync(PROFILE_DIR, { recursive: true, force: true })
  rmSync(SESSION_FILE, { force: true })
  rmSync(QR_FILE, { force: true })
  return { loggedIn: false, message: '已退出并清除本机的小红书登录状态。' }
}

async function openLoggedInBrowser() {
  const session = await BrowserSession.launch({ headless: true })
  if (!(await session.loggedIn())) {
    // Do not silently close a visible QR window the user may still be scanning.
    if (session.mode !== 'headed') await session.close()
    throw new Error(session.mode === 'headed'
      ? '登录窗口还开着，请先在窗口里扫码完成登录，或关闭窗口后重试。'
      : '尚未登录小红书：请先调用 xiaohongshu_profile 的 action=login，用小红书 App 扫码。')
  }
  return session
}

/** Read the JSON body of a DevTools response, retrying until it exists. */
async function responseBody(cdp, requestId) {
  for (let i = 0; i < 50; i += 1) {
    try {
      const result = await cdp.send('Network.getResponseBody', { requestId })
      if (result?.body) return result.body
    } catch {}
    await sleep(200)
  }
  return ''
}


/**
 * The profile page is server-rendered: its newest notes live in
 * `__INITIAL_STATE__.user.notes` as Vue refs, not in a `user_posted` response.
 * Without them a scroll would start at the cursor of the last SSR note and
 * silently skip the newest posts.
 */
async function readInitialNotes(session) {
  const expression = `(() => {
    const unwrap = (value) => value?._rawValue ?? value?._value ?? value;
    const raw = unwrap(window.__INITIAL_STATE__?.user?.notes);
    const out = [];
    const seen = new Set();
    const visit = (value) => {
      if (!value) return;
      if (Array.isArray(value)) { for (const item of value) visit(item); return; }
      if (typeof value !== 'object') return;
      const card = value.noteCard;
      if (card && (card.noteId || value.id)) {
        const id = String(card.noteId || value.id);
        if (!seen.has(id)) {
          seen.add(id);
          out.push({
            note_id: id,
            xsec_token: card.xsecToken || value.xsecToken || '',
            time: Number(card.time) || 0,
            display_title: card.displayTitle || '',
            title: card.displayTitle || '',
            type: card.type || 'normal',
            user: card.user || {},
          });
        }
      }
      for (const child of Object.values(value)) {
        if (Array.isArray(child)) visit(child);
      }
    };
    visit(raw);
    return out;
  })()`;
  return await session.evaluate(expression).catch(() => []);
}

/**
 * Scroll a logged-in profile page and collect the notes that its own
 * `user_posted` requests return. This reuses the page's signature instead of
 * reimplementing it.
 */
export async function listProfileNotes(input, options = {}) {
  if (!options.internal) {
    const running = isRunningJob()
    if (running) throw new Error(`批量下载任务 ${running.id} 正在运行，请先停止再读取主页。`)
  }
  const profile = await resolveProfile(input)
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.floor(options.limit) : 0
  const sinceMs = parseSince(options.since)
  const session = await openLoggedInBrowser()

  const notes = new Map()
  const pending = new Set()
  let lastSize = 0
  let idle = 0

  const handler = (params) => {
    const url = params?.response?.url || ''
    if (!url.includes('/api/sns/web/v1/user_posted')) return
    const task = (async () => {
      const body = await responseBody(session.cdp, params.requestId)
      if (!body) return
      let json
      try { json = JSON.parse(body) } catch { return }
      const list = json?.data?.notes || []
      for (const note of list) {
        if (note?.note_id && !notes.has(note.note_id)) notes.set(note.note_id, note)
      }
    })()
    pending.add(task)
    task.finally(() => pending.delete(task)).catch(() => {})
  }

  session.cdp.on('Network.responseReceived', handler)
  try {
    await session.navigate(profile.profileUrl, 4500)

    const initial = await readInitialNotes(session)
    for (const note of initial) {
      if (note.note_id && !notes.has(note.note_id)) notes.set(note.note_id, note)
    }

    // If the SSR page already covers the requested limit or has crossed the
    // `since` boundary, scrolling would only fetch older notes we discard.
    let enough = limit > 0 && notes.size >= limit
    if (!enough && sinceMs > 0 && notes.size > 0) {
      const times = [...notes.values()].map((note) => Number(note.time) || 0).filter((time) => time > 0)
      enough = times.length > 0 && Math.min(...times) < sinceMs
    }
    if (options.onProgress && notes.size > 0) options.onProgress(notes.size)

    for (let step = 0; step < 140 && !enough; step += 1) {
      if (options.shouldStop?.()) break
      await session.evaluate('window.scrollTo(0, document.body.scrollHeight); document.body.scrollHeight').catch(() => 0)
      await session.wheel(2400)
      await sleep(1500 + Math.random() * 500)

      if (limit > 0 && notes.size >= limit) break

      if (notes.size === lastSize) idle += 1
      else { idle = 0; lastSize = notes.size }
      if (idle >= 7) break
      if (options.onProgress && notes.size > 0) options.onProgress(notes.size)
    }

    await Promise.allSettled([...pending])
  } finally {
    session.cdp.off('Network.responseReceived', handler)
    try { await session.close() } catch {}
  }

  if (notes.size === 0) {
    // Xiaohongshu occasionally serves a page whose signed API responses are not
    // readable through DevTools; a fresh navigation usually recovers.
    if (!options.retried && !options.shouldStop?.()) {
      await sleep(1500)
      return listProfileNotes(input, { ...options, retried: true })
    }
    throw new Error('没有读取到主页笔记。请确认已登录、该账号公开，或稍后重试；登录失效时先重新 action=login。')
  }

  let list = [...notes.values()].sort((a, b) => (Number(b.time) || 0) - (Number(a.time) || 0))
  if (sinceMs > 0) list = list.filter((note) => (Number(note.time) || 0) >= sinceMs)
  if (limit > 0) list = list.slice(0, limit)

  // The nickname belongs to the target profile, not necessarily to the signed-in
  // account; keep it in the result/job and never write it into the login session.
  const owner = list.find((note) => note?.user?.nickname || note?.user?.nick_name)
  const nickname = owner?.user?.nickname || owner?.user?.nick_name || ''
  return {
    userId: profile.userId,
    nickname,
    profileUrl: profile.profileUrl,
    total: list.length,
    notes: list,
  }
}

function safeName(value) {
  return String(value || '')
    .replace(/[\\/:*?"<>|\n\r\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
}

/** Sleep in short slices so a stop request does not wait for a 60 s cooldown. */
async function sleepOrCancel(ms, job) {
  const deadline = Date.now() + Math.max(0, ms)
  while (Date.now() < deadline) {
    if (job?.cancel) return false
    await sleep(Math.min(200, deadline - Date.now()))
  }
  return !job?.cancel
}

function requestSignal(job, timeout) {
  const signals = [AbortSignal.timeout(timeout)]
  if (job?.controller) signals.push(job.controller.signal)
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals)
}

async function fetchWithRetry(url, { tries = 3, timeout = 15 * 60_000, job = null } = {}) {
  let last
  for (let i = 1; i <= tries; i += 1) {
    if (job?.cancel) throw new CanceledError('已停止')
    try {
      const response = await fetch(url, {
        redirect: 'follow',
        signal: requestSignal(job, timeout),
        headers: {
          'user-agent': MOBILE_UA,
          'accept-language': 'zh-CN,zh;q=0.9',
          referer: 'https://www.xiaohongshu.com/',
          accept: 'image/avif,image/webp,image/jpeg,video/mp4,video/*,*/*;q=0.8',
        },
      })
      if (response.status === 461 || response.status === 471 || response.status === 429) {
        // Throttling statuses are worth a long pause. A 403 here is usually the
        // CDN refusing a stripped original style, so fall through quickly to the
        // rendition instead of paying a minute of cooldown per candidate.
        last = new Error(`HTTP ${response.status}`)
        try { await response.body?.cancel() } catch {}
        if (i < tries && !(await sleepOrCancel(60_000, job))) throw new CanceledError('已停止')
        continue
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response
    } catch (error) {
      if (error instanceof CanceledError || job?.cancel) throw new CanceledError('已停止')
      last = error
      if (i < tries && !(await sleepOrCancel(1500 * i, job))) throw new CanceledError('已停止')
    }
  }
  throw last
}

async function downloadUrl(url, target, job = null) {
  const response = await fetchWithRetry(url, { timeout: 15 * 60_000, job })
  const type = (response.headers.get('content-type') || '').toLowerCase()
  if (!/^(image|video)\//.test(type)) {
    try { await response.body?.cancel() } catch {}
    throw new Error(`不是图片或视频（${type || 'unknown'}）`)
  }
  if (!response.body) throw new Error('响应没有内容')

  const temp = `${target}.part`
  const file = createWriteStream(temp)
  let bytes = 0
  try {
    for await (const chunk of response.body) {
      if (job?.cancel) throw new CanceledError('已停止')
      bytes += chunk.length
      if (!file.write(Buffer.from(chunk))) await once(file, 'drain')
    }
    file.end()
    await finished(file)
  } catch (error) {
    file.destroy()
    await rm(temp, { force: true })
    if (error instanceof CanceledError || job?.cancel) throw new CanceledError('已停止')
    throw error
  }

  if (bytes < 4096) {
    await rm(temp, { force: true })
    throw new Error(`文件过小（${bytes} bytes）`)
  }
  await rename(temp, target)
  return bytes
}

async function downloadFirst(urls, target, job = null) {
  let lastError
  for (const url of urls) {
    try {
      return await downloadUrl(url, target, job)
    } catch (error) {
      if (error instanceof CanceledError || job?.cancel) throw error
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error('没有可用的下载地址')
}

function itemWanted(item, media, liveMode) {
  if (item.kind === 'video') return media !== 'images'
  if (item.kind === 'image') return media !== 'videos'
  if (media === 'images') return liveMode !== 'video'
  if (media === 'videos') return liveMode !== 'image'
  return true
}

/** Every candidate URL for one image, original upload first and renditions after it. */
function imageCandidates(item) {
  return [item.originalUrl, item.imageUrl, ...(Array.isArray(item.imageFallbacks) ? item.imageFallbacks : [])]
    .filter((url) => typeof url === 'string' && url !== '')
}

function fileNames(item, prefix, media, liveMode) {
  const names = []
  const index = String(item.index).padStart(2, '0')
  if (item.kind === 'image') {
    if (media !== 'videos') {
      const urls = imageCandidates(item)
      names.push({ url: urls[0] || '', urls, file: `${prefix}_${index}.jpg`, kind: 'image' })
    }
  } else if (item.kind === 'live') {
    if (media !== 'videos' && liveMode !== 'video' && item.imageUrl) {
      const urls = imageCandidates(item)
      names.push({ url: urls[0] || '', urls, file: `${prefix}_${index}.jpg`, kind: 'image' })
    }
    if (media !== 'images' && liveMode !== 'image' && item.videoUrl) {
      names.push({ url: item.videoUrl, file: `${prefix}_${index}_live.mp4`, kind: 'live' })
    }
  } else if (item.kind === 'video') {
    if (media !== 'images') names.push({ url: item.videoUrl, file: `${prefix}.mp4`, kind: 'video' })
  }
  return names
}

function readState(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return {
      completed: new Set(Array.isArray(data.completed) ? data.completed : []),
      files: Number(data.files || 0),
    }
  } catch {
    return { completed: new Set(), files: 0 }
  }
}

function writeState(file, state) {
  const temp = `${file}.tmp`
  writeFileSync(temp, JSON.stringify({
    completed: [...state.completed],
    files: state.files,
    updatedAt: new Date().toISOString(),
  }, null, 2))
  renameSync(temp, file)
}

export function getJob(jobId) {
  const id = jobId || latestJobId
  return id ? jobs.get(id) || null : null
}

export function cancelJob(jobId) {
  const job = getJob(jobId)
  if (!job) return { canceled: false, message: '没有找到下载任务。' }
  if (job.status !== 'running') {
    return { canceled: false, jobId: job.id, message: '任务已经结束，无需停止。' }
  }
  job.cancel = true
  try { job.controller?.abort() } catch {}
  job.message = '正在停止…'
  return { canceled: true, jobId: job.id, message: '已请求停止；正在中断当前下载。' }
}

export function startBatchDownload(options = {}) {
  const { input } = options
  if (!input) throw new Error('需要小红书主页链接或用户 ID')
  const running = isRunningJob()
  if (running) throw new Error(`已有下载任务 ${running.id} 正在运行，请先停止或等待完成。`)

  // Validate synchronously, so the caller gets a clear 400 instead of a job
  // that fails a second later.
  parseSince(options.since)
  const intervalSeconds = normalizeIntervalSeconds(options.intervalSeconds, 5)

  const id = `xhs-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const job = {
    id,
    status: 'running',
    phase: 'listing',
    startedAt: Date.now(),
    finishedAt: 0,
    input,
    nickname: '',
    userId: '',
    intervalSeconds,
    notesTotal: 0,
    notesDone: 0,
    files: 0,
    images: 0,
    videos: 0,
    skipped: 0,
    failed: 0,
    outputDir: '',
    current: '',
    errors: [],
    cancel: false,
    controller: new AbortController(),
    message: '正在读取主页笔记…',
  }
  jobs.set(id, job)
  // Keep the map bounded; old job summaries are not needed indefinitely.
  if (jobs.size > 20) {
    for (const key of jobs.keys()) {
      if (jobs.size <= 20) break
      if (key !== id && jobs.get(key)?.status !== 'running') jobs.delete(key)
    }
  }
  latestJobId = id
  runDownloadJob(job, options).catch((error) => {
    const canceled = job.cancel || error instanceof CanceledError
    job.status = canceled ? 'canceled' : 'failed'
    job.phase = job.status
    job.finishedAt = Date.now()
    job.message = canceled
      ? `已停止：${job.notesDone}/${job.notesTotal} 篇，已保存 ${job.files} 个文件。`
      : `下载失败：${error instanceof Error ? error.message : String(error)}`
    if (!canceled) job.errors.push(job.message)
  })
  return job
}

async function runDownloadJob(job, options) {
  const intervalMs = normalizeIntervalSeconds(job.intervalSeconds, 5) * 1000
  const media = ['all', 'images', 'videos'].includes(options.media) ? options.media : 'all'
  const liveMode = ['both', 'image', 'video'].includes(options.live) ? options.live : 'both'

  const listed = await listProfileNotes(job.input, {
    limit: options.limit,
    since: options.since,
    internal: true,
    shouldStop: () => job.cancel,
    onProgress: (count) => { job.current = `已读取 ${count} 篇笔记…` },
  })
  job.userId = listed.userId
  job.nickname = listed.nickname
  job.notesTotal = listed.notes.length
  job.phase = 'downloading'
  job.message = `共 ${listed.notes.length} 篇笔记，开始下载…`

  const root = options.outputDir
    ? options.outputDir
    : join(DEFAULT_OUTPUT_ROOT, `${safeName(listed.nickname || listed.userId)}_${listed.userId.slice(-6)}`)
  job.outputDir = root
  await mkdir(root, { recursive: true })

  const stateFile = join(root, '.batch-state.json')
  const manifestFile = join(root, 'manifest.jsonl')
  const notesFile = join(root, 'notes.jsonl')
  const state = readState(stateFile)

  let canceled = Boolean(job.cancel)
  outer:
  for (let index = 0; index < listed.notes.length; index += 1) {
    if (job.cancel) { canceled = true; break }
    const note = listed.notes[index]
    const stateKey = `${note.note_id}|${media}|${liveMode}`
    if (state.completed.has(stateKey)) { job.notesDone += 1; continue }

    const title = safeName(note.display_title || note.title || note.note_id)
    const prefix = `${formatLocalDate(note.time)}_${title}_${note.note_id.slice(-6)}`
    const noteUrl = `https://www.xiaohongshu.com/explore/${note.note_id}?xsec_token=${encodeURIComponent(note.xsec_token || '')}&xsec_source=pc_user`
    job.current = `${index + 1}/${listed.notes.length} ${title}`
    let noteSucceeded = true

    try {
      const detail = await fetchNote(noteUrl)
      if (job.cancel) { canceled = true; break }
      const items = (detail.items || []).filter((item) => itemWanted(item, media, liveMode))
      if (items.length === 0) {
        job.skipped += 1
        state.completed.add(stateKey)
        state.files = job.files
        writeState(stateFile, state)
        job.notesDone += 1
        continue
      }

      writeFileSync(notesFile, `${JSON.stringify({
        noteId: note.note_id,
        title: detail.title,
        desc: detail.desc,
        date: formatLocalDate(note.time),
        url: noteUrl,
        items: items.length,
      })}\n`, { flag: 'a' })

      for (const item of items) {
        if (job.cancel) { canceled = true; break outer }
        for (const entry of fileNames(item, prefix, media, liveMode)) {
          if (job.cancel) { canceled = true; break outer }
          const target = join(root, entry.file)
          try {
            const existing = await stat(target).catch(() => null)
            if (existing && existing.size > 4096) { job.skipped += 1; continue }
            const bytes = await downloadFirst(entry.urls || [entry.url], target, job)
            job.files += 1
            if (entry.kind === 'video' || entry.kind === 'live') job.videos += 1
            else job.images += 1
            writeFileSync(manifestFile, `${JSON.stringify({ noteId: note.note_id, file: entry.file, kind: entry.kind, bytes, at: new Date().toISOString() })}\n`, { flag: 'a' })
          } catch (error) {
            if (job.cancel || error instanceof CanceledError) { canceled = true; break outer }
            job.failed += 1
            noteSucceeded = false
            if (job.errors.length < 100) job.errors.push(`${entry.file}: ${error instanceof Error ? error.message : String(error)}`)
          }
          if (!(await sleepOrCancel(intervalMs, job))) { canceled = true; break outer }
        }
      }

      state.files = job.files
      // A note is complete only when every wanted file is present. A failed file
      // or a stop request must stay resumable on the next run.
      if (noteSucceeded) state.completed.add(stateKey)
      writeState(stateFile, state)
      job.notesDone += 1
      job.message = `已处理 ${job.notesDone}/${job.notesTotal} 篇，${job.files} 个文件${noteSucceeded ? '' : '（有失败，下次会重试）'}`
    } catch (error) {
      if (job.cancel || error instanceof CanceledError) { canceled = true; break }
      job.failed += 1
      if (job.errors.length < 100) job.errors.push(`${title}: ${error instanceof Error ? error.message : String(error)}`)
      job.notesDone += 1
      job.message = `第 ${index + 1} 篇失败，继续下一篇…`
    }
  }

  job.finishedAt = Date.now()
  job.status = canceled ? 'canceled' : 'done'
  job.phase = job.status
  const minutes = ((job.finishedAt - job.startedAt) / 60_000).toFixed(1)
  job.message = job.status === 'done'
    ? `完成：${job.notesDone}/${job.notesTotal} 篇，${job.files} 个文件（图片 ${job.images}，视频/实况片段 ${job.videos}），失败 ${job.failed}，用时 ${minutes} 分钟。`
    : `已停止：${job.notesDone}/${job.notesTotal} 篇，已保存 ${job.files} 个文件，用时 ${minutes} 分钟。`
  writeFileSync(join(root, 'batch-report.txt'), [
    '小红书批量下载报告',
    `账号：${job.nickname || job.userId}`,
    `主页：${listed.profileUrl}`,
    `笔记：${job.notesDone}/${job.notesTotal}`,
    `文件：${job.files}（图片 ${job.images}，视频/实况片段 ${job.videos}）`,
    `跳过（已存在/无匹配内容）：${job.skipped}`,
    `失败：${job.failed}（有失败的笔记不会标记完成，下次运行会重试）`,
    `间隔：${intervalMs / 1000} 秒/文件`,
    `用时：${minutes} 分钟`,
    `目录：${root}`,
  ].join('\n') + '\n')
  return job
}

export function jobSummary(job) {
  if (!job) return { status: 'idle', message: '没有正在运行的下载任务。' }
  return {
    jobId: job.id,
    status: job.status,
    phase: job.phase,
    nickname: job.nickname,
    userId: job.userId,
    intervalSeconds: job.intervalSeconds || 5,
    notesTotal: job.notesTotal,
    notesDone: job.notesDone,
    files: job.files,
    images: job.images,
    videos: job.videos,
    skipped: job.skipped,
    failed: job.failed,
    outputDir: job.outputDir,
    current: job.current,
    message: job.message,
    errors: Array.isArray(job.errors) ? job.errors.slice(-5) : [],
  }
}

