# 小红书下载 / Xiaohongshu download

Paste a Xiaohongshu note link in the sidebar panel: every image in the note is downloaded, Live Photo images are
turned into **real Apple Live Photo pairs**, and the pairs can be added to Photos so iCloud syncs them to an iPhone
as one animating asset. The same work is available to the agent as the `xiaohongshu` tool, and single pairs can be
built with the `livephoto` tool.

## Why the two files must be paired by an importer

A Live Photo is not a single file: it is a still carrying the Apple maker-note asset identifier (`tag 17`) plus a
`.MOV` whose `mebx` metadata track declares `com.apple.quicktime.still-image-time` and whose
`com.apple.quicktime.content.identifier` matches the still.

- Hand-writing that metadata track does not work: `exiftool` may show the track, while AVFoundation — and therefore
  Photos — ignores it, and `PHAssetCreationRequest` fails with `PHPhotosErrorDomain 3302`.
- Dragging or AirDropping the two files onto an iPhone **never** pairs them; iOS stores a photo and a video.
- Adding both as `.photo` + `.pairedVideo` in **one** `PHAssetCreationRequest` is what makes Photos treat them as a
  Live Photo. iCloud Photos then delivers it to the iPhone already paired.

## When the agent should use it

Whenever the user shares a Xiaohongshu link and wants its images or videos: call the `xiaohongshu` tool with
`action: "download"` (the default destination is `~/Downloads/小红书/<noteId>/`) instead of fetching the note by hand.
Live Photo images are imported into Photos automatically, so the iPhone receives them through iCloud.

## Panel

One sidebar entry, one page:

- Paste a link (Enter reads it) and the note appears with cover tiles, author, item counts and a collapsible body.
- **Download all** fetches one item per request, so each tile reports queued → downloading → done/failed while a progress bar
  tracks the batch; a failed item keeps its own error and the rest continue.
- Click a tile for a full-size preview (Esc closes), then **Show in Finder** to reveal the folder.
- Every downloaded Live Photo is imported into Photos automatically, so iCloud delivers it to the iPhone already paired.

## What downloading does

1. **Read the note** — a share link is followed to the note URL (it carries the `xsec_token` the page needs), then
   the page is read with a mobile user agent and `window.__INITIAL_STATE__` is parsed.
2. **Download every item** — each image at its original size, a note-level video as MP4, and for Live Photo images
   the short mute H.264 clip. Files land in `~/Downloads/小红书/<noteId>/` with a `manifest.json`.

### Original size, not the 1080px preview

The note payload lists two URLs per image. `H5_DTL` carries a `!rnh5jpg` style and is always re-encoded to 1080px
wide, while `H5_PRV` points at the stored upload: dropping its `?imageView2…` query returns the untouched file, which
on the same note is 2146–2592px wide. Downloads use that original first and fall back to the 1080px rendition only
when the CDN refuses it (non-image response, blocked style, or a note without `H5_PRV`). Previews in the panel keep
using the light rendition so the tiles stay fast, and a batch download follows the same order per file.
3. **Build the Live Photo pair** — see below. Pairs are written as `IMG_000n.JPG` + `IMG_000n.MOV`.

## What the pair builder does

`livephoto` with `action: make` runs three steps:

1. **Still** — decoded, scaled to the video frame size, re-saved as JPEG with the Apple maker-note identifier.
2. **Movie** — remuxed without re-encoding; `AVAssetWriter` writes the content identifier and the boxed
   `mebx` track with a single `still-image-time` sample at `cover_time`. The pair is then loaded through
   `PHLivePhoto.request`, which is the same validation Photos performs.
3. **Import** — both resources go into one `PHAssetCreationRequest`; the created asset is read back and must report
   the `.photoLive` subtype.

`action: create` stops after step 2 and touches no photo library.

## Requirements

- macOS with the Xcode command line tools (`swiftc`) — the PhotoKit helper is compiled on first use into
  `~/Library/Caches/dsh-livephoto/LivePhotoHelper.app`.
- A video that is H.264 or HEVC. An audio track is stripped with `ffmpeg` when present, because Live Photos are silent.
- One-time approval of the macOS Photos permission dialog for the helper app on the first `make`.

## Limitations

- The video is remuxed, not re-encoded: non-H.264/HEVC sources are rejected instead of transcoded.
- `cover_time` must fall inside the clip; the still is not extracted from the video automatically.
- Phones that are not synced through iCloud Photos need another paired-resource importer; AirDrop alone will not do it.

## 登录自己的账号，批量下载别人的主页

小红书现在要求登录才能读完整主页和笔记详情。插件新增了 `xiaohongshu_profile` 工具：

1. `action: "login"` — 打开一个专用 Chromium 窗口并生成二维码截图；用小红书 App 扫码。
2. `action: "login_status"` — 等待扫码完成，登录状态保存在本机专用浏览器目录，之后不用重复扫码。
3. `action: "list"` — 先看目标主页能读到多少篇笔记。
4. `action: "download"` — 后台批量下载；立刻返回 `jobId`，用 `action: "status"` 看进度，`action: "cancel"` 停止。

```text
xiaohongshu_profile({
  action: "download",
  input: "https://www.xiaohongshu.com/user/profile/…",
  limit: 50,
  since: "2026-10-13",
  interval_seconds: 5,
  media: "all",
  live: "both"
})
```

- 每个文件之间默认间隔 5 秒，可设 1–120 秒；超出范围会被夹到 1–120，限流时调大。
- `media`: `all` / `images` / `videos`；`live`: `both`（照片 + 实况短视频）/ `image` / `video`。批量下载把实况图保存为 JPEG + `_live.mp4` 两个文件，不导入「照片」；要生成 Apple 实况照片请用单篇下载。
- 同一时间只允许一个批量任务，避免两个任务抢同一个登录浏览器；要换账号先停止任务。
- 输出目录默认 `~/Downloads/小红书/<昵称>_<用户ID后6位>/`，图片和视频平铺，文件名带本地日期、标题、笔记 ID 后 6 位和序号。
- 支持断点续传：已存在的文件会跳过；**只有全部目标文件都成功的笔记**才会记入 `.batch-state.json`。中途停止或某个文件失败的笔记不会标记完成，下次运行会补齐。
- 日期筛选和文件名都按本机时区计算（例如东京时间），预览列表与下载文件名不会差一天。
- 只有公开主页可读；私密、仅粉丝可见的笔记通常不会出现在主页列表。已删除、受限或下载失败的笔记会计入失败，并且不会被标记完成。
- 目前只按每个文件的间隔等待，没有内置“每 30 分钟休息 5–7 分钟”的定时器；长跑时可以把间隔调大或分批运行。
- 需要本机有 Chrome / Chromium；也可用 `XHS_BROWSER` 指定浏览器可执行文件路径。
- `action: "logout"` 会退出并清除本机保存的登录状态；任务运行中会拒绝退出。

## 侧边栏「批量下载」面板

打开侧边栏的「小红书下载」，顶部切到 **批量下载**：

1. 点 **扫码登录**，用小红书 App 扫窗口里的二维码；登录成功后状态会变成「已登录：昵称」。
2. 粘贴目标主页链接或用户 ID。
3. 设置最近篇数、起始日期、间隔秒数、下载内容（全部/只图片/只视频）和实况图保存方式。
4. 点 **读取主页** 可先看篇数和标题预览；点 **开始批量下载** 后进度会实时刷新。篇数填 30/50 预览更快，填 0 会滚动整个主页。
5. 下载中可 **停止**；完成后可 **在 Finder 中显示**。

登录窗口和二维码都由 Host 端真实浏览器完成，二维码过期会自动刷新；登录状态保存在本机，换会话不用重新扫码。
