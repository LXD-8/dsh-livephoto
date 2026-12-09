/**
 * Xiaohongshu note reading and downloading (Host side, no dependencies).
 *
 * Two network steps mirror what the phone app does: follow a share link to the
 * note URL (it carries the `xsec_token` the page needs), then read the note
 * page with a mobile user agent and take the `window.__INITIAL_STATE__` payload.
 * Every image keeps two URLs: the untouched upload stored behind `H5_PRV` (the
 * original size, used for downloads) and the `H5_DTL` web rendition, which the
 * CDN shrinks to 1080px wide (used for previews and as a fallback). A Live Photo
 * image also carries a short mute H.264 clip under `stream.h264`.
 */
import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { finished } from 'node:stream/promises'
import { extname, join } from 'node:path'

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
const REFERER = 'https://www.xiaohongshu.com/'

// The same media-host allowlist the Web item route enforces. The `xiaohongshu`
// tool calls downloadItem without that route, so a note payload must not be able
// to point it at an internal URL.
const MEDIA_HOSTS = /(^|\.)(rednotecdn\.com|xhscdn\.com|xiaohongshu\.com)$/i

function isMediaUrl(value) {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && MEDIA_HOSTS.test(url.hostname)
  } catch {
    return false
  }
}

export class NoteError extends Error {}

async function get(url, { tries = 3, timeout = 30_000 } = {}) {
  let lastError
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    try {
      const response = await fetch(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(timeout),
        headers: {
          'user-agent': MOBILE_UA,
          'accept-language': 'zh-CN,zh;q=0.9',
          referer: REFERER,
        },
      })
      if (!response.ok) {
        try { await response.body?.cancel() } catch {}
        throw new NoteError(`HTTP ${response.status} for ${url}`)
      }
      return response
    } catch (error) {
      lastError = error
      if (attempt < tries) await new Promise((r) => setTimeout(r, 400 * attempt))
    }
  }
  throw lastError
}

// Chinese share blurbs often put a full-width comma right after the URL.
const SHARE_LINK = /https?:\/\/[^\s"'<>，。！？、；：）】》〉」』]+/i

function trimUrlPunctuation(value) {
  return String(value || '').replace(/[),.;!?，。！？、；：）】》〉」』]+$/g, '')
}

/** Pull the note URL out of a share blurb, short link, or plain URL. */
export async function resolveNoteUrl(input) {
  const text = String(input || '').trim()
  const match = text.match(SHARE_LINK)
  if (!match) throw new NoteError('没有在输入里找到链接')
  let url = trimUrlPunctuation(match[0])
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`
  if (/xhslink\.(cn|com)/i.test(url)) {
    const response = await get(url, { timeout: 20_000 })
    const landed = response.url || ''
    try { await response.body?.cancel() } catch {}
    if (/xiaohongshu\.com|rednote\.com/i.test(landed)) return landed
    throw new NoteError('短链没有跳转到笔记页')
  }
  return url
}

/** Drop the `!style` / `?imageView2…` rendering suffix so the CDN serves the stored file. */
function stripRendition(url) {
  return String(url || '').split('?')[0].replace(/![^/]+$/, '')
}

/**
 * Split one image into the untouched upload and its web renditions.
 *
 * `H5_PRV` points at the stored file (its `?imageView2…` query is what the
 * preview uses, so dropping the query yields the original bytes), while
 * `H5_DTL` is a re-encode capped at 1080px wide. Not every note carries
 * `H5_PRV`, so a rendition always stays available as a fallback.
 */
function pickImageUrls(image) {
  const list = Array.isArray(image.infoList) ? image.infoList : []
  const preview = list.find((entry) => entry.imageScene === 'H5_PRV')?.url || ''
  const detail = list.find((entry) => entry.imageScene === 'H5_DTL')?.url || ''
  const original = stripRendition(preview)
  const renditions = []
  for (const candidate of [detail, image.url]) {
    if (candidate && candidate !== original && !renditions.includes(candidate)) renditions.push(candidate)
  }
  return { original, renditions }
}

/** The light rendition used for tiles and posters, so a preview stays fast. */
function pickImageUrl(image) {
  const { original, renditions } = pickImageUrls(image)
  return renditions[0] || original
}

function pickLiveVideo(image) {
  const streams = image.stream || {}
  for (const codec of ['h264', 'h265', 'h266', 'av1']) {
    const list = streams[codec] || []
    if (list.length > 0 && list[0].masterUrl) return list[0]
  }
  return null
}

function pickVideoStream(video) {
  if (!video) return null
  const streams = video.media?.stream || video.stream || {}
  for (const codec of ['h264', 'h265', 'h266', 'av1']) {
    const list = streams[codec] || []
    if (list.length > 0 && list[0].masterUrl) return list[0]
  }
  return null
}

function parseInitialState(html) {
  const marker = html.indexOf('window.__INITIAL_STATE__')
  if (marker < 0) throw new NoteError('笔记页里没有状态数据（可能需要登录或链接已失效）')
  const start = html.indexOf('=', marker) + 1
  const end = html.indexOf('</script>', start)
  const raw = html.slice(start, end < 0 ? undefined : end).trim().replace(/undefined/g, 'null')
  try {
    return JSON.parse(raw)
  } catch {
    throw new NoteError('无法解析笔记数据')
  }
}

/** Read one note: title, body, and every image, Live Photo clip, or video. */
export async function fetchNote(input) {
  const noteUrl = await resolveNoteUrl(input)
  const response = await get(noteUrl)
  const html = await response.text()
  const state = parseInitialState(html)
  const note = state?.noteData?.data?.noteData
  if (!note) throw new NoteError('链接指向的笔记不存在、已删除，或缺少分享链接里的 xsec_token')

  // The note id becomes a directory name and the client's item-route key;
  // keep remote data from escaping the download root (`../`) or the host's
  // alphanumeric noteId check.
  const noteId = String(note.noteId || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 64) || 'note'
  const items = []
  const video = note.video
  const videoStream = pickVideoStream(video)

  // A video note also carries a cover in imageList. Keep it as the tile poster;
  // the downloader still saves only the video stream.
  if (videoStream) {
    const cover = Array.isArray(note.imageList) && note.imageList.length > 0
      ? pickImageUrl(note.imageList[0])
      : ''
    items.push({
      index: 1,
      kind: 'video',
      imageUrl: cover,
      videoUrl: videoStream.masterUrl,
      width: videoStream.width || 0,
      height: videoStream.height || 0,
      duration: videoStream.duration ? videoStream.duration / 1000 : 0,
    })
  } else {
    const images = Array.isArray(note.imageList) ? note.imageList : []
    images.forEach((image, index) => {
      const { original, renditions } = pickImageUrls(image)
      const imageUrl = renditions[0] || original
      if (imageUrl === '') return
      const live = image.livePhoto === true ? pickLiveVideo(image) : null
      items.push({
        index: index + 1,
        kind: live ? 'live' : 'image',
        imageUrl,
        originalUrl: original === imageUrl ? '' : original,
        imageFallbacks: renditions.slice(1),
        videoUrl: live?.masterUrl || '',
        width: image.width || live?.width || 0,
        height: image.height || live?.height || 0,
        duration: live?.duration ? Math.round(live.duration) / 1000 : 0,
      })
    })
  }

  if (items.length === 0) throw new NoteError('这条笔记里没有可下载的图片或视频')

  return {
    noteId,
    title: (note.title || '').trim(),
    desc: (note.desc || '').trim(),
    author: note.user?.nickname || note.user?.nickName || '',
    type: note.type || 'normal',
    noteUrl,
    liveCount: items.filter((item) => item.kind === 'live').length,
    items,
  }
}

function extensionOf(url, fallback) {
  const pathname = (() => {
    try {
      return new URL(url).pathname
    } catch {
      return url
    }
  })()
  const ext = extname(pathname).toLowerCase().replace('.', '')
  return ext && ext.length <= 5 ? ext : fallback
}

async function downloadTo(url, target) {
  const response = await get(url, { timeout: 15 * 60_000 })
  if (!response.body) throw new NoteError('响应没有内容')
  const type = (response.headers.get('content-type') || '').toLowerCase()
  if (!/^(image|video|application\/octet-stream)/.test(type)) {
    try { await response.body.cancel() } catch {}
    throw new NoteError(`不是图片或视频（${type || 'unknown'}）`)
  }
  const temp = `${target}.part`
  const stream = createWriteStream(temp)
  let bytes = 0
  try {
    for await (const chunk of response.body) {
      bytes += chunk.length
      if (!stream.write(Buffer.from(chunk))) await once(stream, 'drain')
    }
    stream.end()
    await finished(stream)
  } catch (error) {
    stream.destroy()
    await rm(temp, { force: true })
    throw error
  }
  if (bytes < 1024) {
    await rm(temp, { force: true })
    throw new NoteError(`文件过小（${bytes} bytes）`)
  }
  await rename(temp, target)
  return target
}

/**
 * Save the first URL that really returns an image, so a blocked original falls
 * back to the 1080px rendition instead of writing an HTML error page to disk.
 */
async function downloadImage(urls, target) {
  let lastError
  for (const url of urls) {
    try {
      const response = await get(url, { timeout: 60_000 })
      const type = (response.headers.get('content-type') || '').toLowerCase()
      if (!type.startsWith('image/')) {
        try { await response.body?.cancel() } catch {}
        throw new NoteError(`unexpected content type: ${type || 'none'}`)
      }
      const buffer = Buffer.from(await response.arrayBuffer())
      if (buffer.length < 1024) throw new NoteError('image response too small')
      await writeFile(target, buffer)
      return { url, bytes: buffer.length }
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new NoteError('图片没有可用的下载地址')
}

/**
 * Download every item of a note.
 *
 * `buildPair` receives (stillFile, videoFile, targetDirectory, name) and returns
 * the written Live Photo pair when the note marks the image as a Live Photo, so
 * the caller decides whether Photos import happens.
 */
function safeBaseName(value, fallback) {
  const cleaned = String(value || '')
    .replace(/[\\/:*?"<>|\n\r\t]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 100)
  return cleaned || fallback
}

/** Download one item into `outDir`; Live Photo items are paired through `options.buildPair`. */
export async function downloadItem(item, outDir, options = {}) {
  await mkdir(outDir, { recursive: true })
  const name = safeBaseName(
    options.name || `${String(item.index).padStart(2, '0')}-${options.safeTitle || 'note'}`,
    `item-${String(item.index).padStart(2, '0')}`,
  )
  if (item.kind === 'video') {
    if (!isMediaUrl(item.videoUrl)) throw new NoteError('视频地址不在允许的域名内')
    const file = join(outDir, `${name}.mp4`)
    await downloadTo(item.videoUrl, file)
    return { index: item.index, kind: 'video', files: [file], imported: false, error: '' }
  }

  const urls = [item.originalUrl, item.imageUrl, ...(Array.isArray(item.imageFallbacks) ? item.imageFallbacks : [])]
    .filter((url) => typeof url === 'string' && url !== '' && isMediaUrl(url))
  if (urls.length === 0) throw new NoteError('图片没有可用的下载地址')
  const imageExt = extensionOf(urls[0], 'jpg').replace('jpeg', 'jpg')
  const imageFile = join(outDir, `${name}.${imageExt}`)
  const image = await downloadImage(urls, imageFile)
  const liveVideoUrl = item.kind === 'live' && isMediaUrl(item.videoUrl) ? item.videoUrl : ''
  if (item.kind !== 'live' || !liveVideoUrl) {
    return { index: item.index, kind: 'image', files: [imageFile], bytes: image.bytes, source: image.url, imported: false, error: '' }
  }

  const videoFile = join(outDir, `${name}.source.mp4`)
  await downloadTo(liveVideoUrl, videoFile)
  let pair = null
  let pairError = ''
  try {
    pair = await options.buildPair?.(imageFile, videoFile, outDir, `IMG_${String(item.index).padStart(4, '0')}`)
  } catch (error) {
    pairError = error instanceof Error ? error.message : String(error)
  }
  if (pair && pair.photo && pair.video) {
    await rm(videoFile, { force: true })
    await rm(imageFile, { force: true })
    return {
      index: item.index,
      kind: 'live',
      files: [pair.photo, pair.video],
      bytes: image.bytes,
      source: image.url,
      identifier: pair.identifier || '',
      imported: pair.imported === true,
      error: pair.error || '',
    }
  }
  return {
    index: item.index,
    kind: 'live',
    files: [imageFile, videoFile],
    bytes: image.bytes,
    source: image.url,
    imported: false,
    error: pairError || pair?.error || 'Live Photo pair was not built',
  }
}

function safeNameOf(note) {
  return safeBaseName(note.title || note.noteId, note.noteId).slice(0, 40)
}

export async function downloadNote(note, options = {}) {
  const outDir = options.outputDir
  await mkdir(outDir, { recursive: true })
  const safeTitle = safeNameOf(note)
  const results = []
  for (const item of note.items) {
    const result = await downloadItem(item, outDir, {
      ...options,
      safeTitle,
      name: `${String(item.index).padStart(2, '0')}-${safeTitle}`,
    })
    results.push(result)
  }
  const manifest = {
    noteId: note.noteId,
    title: note.title,
    desc: note.desc,
    noteUrl: note.noteUrl,
    downloadedAt: new Date().toISOString(),
    items: results,
  }
  await writeFile(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  return { outputDir: outDir, results, manifest: join(outDir, 'manifest.json') }
}
