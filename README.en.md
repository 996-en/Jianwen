# Jianwen · 见闻

[简体中文](README.md) | English

**Give an AI something to see and hear before asking it to explain a video.** Jianwen is a local, stdio-based MCP server. It resolves Bilibili and Douyin posts, Weixin public-account articles, and public Xiaohongshu notes, collects metadata, subtitles or speech transcripts, representative frames, or article text, then returns an asset manifest to an MCP client such as Pi, Cursor, or Claude Desktop.

The name is platform-neutral; **Bilibili, Douyin, Weixin public-account articles, and experimental Xiaohongshu public notes are implemented**. Douyin needs browser-issued guest cookies, because its detail endpoint rejects requests without a browser identity signature (see below). Weixin long links may need a `chksm` token; short links usually work directly. Weixin Channels (视频号) videos are not implemented yet.

## What it does

| MCP tool | Result |
| --- | --- |
| `resolve_video` | Resolve a Bilibili video URL (`?p=N` selects a part), `b23.tv` short link, BV ID, or av ID to title, duration, author/UID, publication time, engagement counts, and `aid`/`cid`. Also resolves Bilibili bangumi (`/bangumi/play/ep|ss|md`) and course (`/cheese/play/ep|ss`) episodes, dynamics/opus (`/opus/<id>`, `t.bilibili.com/<id>`) and columns (`/read/cv<id>`) to metadata plus body text and image URLs. Also resolves a Douyin video, image post (`/note/<id>`), long article (`/article/<id>`), `?modal_id=` link, `v.douyin.com` share link, or aweme id to title, duration, author, publication time, interaction counts and `extras.kind` (`video`/`images`/`article`). Also resolves a Weixin article URL (`mp.weixin.qq.com/s/<id>` or `mp.weixin.qq.com/s?__biz=...`) to title, account, author, publication time, body text and image URLs. Also resolves Xiaohongshu video and image notes with engagement counts when available. |
| `fetch_assets` | Fetch available subtitles, optionally transcribe speech and/or extract keyframes; save an `AssetManifest` and local files. Text only by default; frames must be asked for. For Weixin articles, writes `article.md` / `article.html` and optionally downloads article images. |
| `get_cached` | Read a previously saved manifest without re-downloading its media. |
| `summarize` | Optionally send cached text and up to six frames to a configured OpenAI-compatible chat/vision endpoint for a structured summary. |

The workflow is **resolve → fetch → analyze**: the client may analyze the returned text and frame paths itself; `summarize` is optional. `fetch_assets` performs a fresh fetch rather than automatically serving an old manifest; call `get_cached` to reuse one. Neither tool reads or returns comment *content*.

### How Bilibili assets are obtained

1. Video metadata comes from Bilibili's web endpoint `GET https://api.bilibili.com/x/web-interface/view?bvid=BV...` (or `aid=...`). `publishedAt` is UTC ISO 8601; `stats.comments` maps to `stat.reply` (a count). Stats are snapshots taken at request time, not live counters. `?p=N` selects a part; without it the first page's `cid` and duration are used. Multi-part refs get an id like `BV..._p2` so different parts never share one cache directory.
2. Bangumi episodes/seasons use `pgc/view/web/season` + `pgc/player/web/playurl`; courses use `pugv/view/web/season` + `pugv/player/web/playurl`. Paid, purchase-only or region-locked episodes fail with `VIP_OR_LOGIN` before any download starts.
3. Dynamics (`/opus/<id>`, `t.bilibili.com/<id>`) and columns (`/read/cv<id>`) are text, not video: `opus/detail` and `article/view`. Image and forwarded posts have an empty `item` in `opus/detail`, so the adapter falls back to `web-dynamic/v1/detail`: a video post resolves to the video it points at (`extras.fromDynamic` records the source post), a column card becomes `cv<id>`, and a forwarded post gets the original post's body text appended. The column endpoint needs an anonymous `buvid3`/`buvid4` cookie, fetched from `x/frontend/finger/spi` on demand. `fetch_assets` writes `article.md` (plus `images/`) for text content and skips ASR and frame extraction.
4. When requested, subtitles come from the player API. If subtitles are available, requesting ASR skips transcription. Many videos have no exposed subtitles.
5. Keyframes first come from the videoshot storyboard: the server crops **up to six** tiles across the first 90% of the video without downloading the whole video. If unavailable, it downloads media and uses ffmpeg to sample frames; this fallback can produce more than six frames depending on the interval.
6. When ASR is explicitly requested and no subtitle was found, it prefers an audio-only stream via `yt-dlp` (or Bilibili's playurl fallback), converts audio to mono 16 kHz WAV with ffmpeg, then runs local whisper.cpp or sends audio to an explicitly configured compatible ASR API. For ordinary videos, the playurl fallback can try backup URLs and alternate streams. If no audio stream is available, it may download video instead.
7. Local whisper.cpp output is post-processed before it is written: Traditional Chinese is converted to Simplified with OpenCC, consecutive segments repeated by background music are collapsed, and segments are merged into paragraphs at pauses or at a character limit instead of one line per segment. The timestamped raw segments stay next to `asr.txt` as `asr.json`.

Default `fetch_assets` options are `wantSubtitles: true`, `wantKeyframes: false`, and `keyframeIntervalSec: 10`, so an optionless call returns **text only** — platform subtitles, or a transcript — and never downloads a video just to sample it. On **Douyin videos**, the default is now Douyin's own AI summary (a fast paraphrase; by default it starts an isolated headless guest Chrome — no visible window, no login, and no remote-debugging permission prompt — and only `guest-first` falls back to your logged-in Chrome; it downloads no media), and `wantAsr` is **off unless you pass `wantAsr: true`**; passing `wantAsr: true` requests a transcript instead and skips the AI call (set `wantDouyinAiSummary: true` explicitly if you want both). On other platforms `wantAsr` is **on by default whenever `VIDEO_MCP_ASR_PROVIDER` is configured** (it is skipped automatically when the platform already provides subtitles) and only an explicit `false` turns it off. Pass `wantDouyinAiSummary: false` to skip the Douyin AI call without requesting ASR, and `wantKeyframes: true` when the model needs to see the picture; storyboard tiles are then cropped without downloading the video (Douyin has no storyboard, so it downloads the mp4), and after extraction or transcription that mp4 is deleted unless `VIDEO_MCP_KEEP_MEDIA=1`. Storyboard frames are thumbnails, not full-resolution frames; AI-generated interpretations and ASR text should be checked against the source.

### Xiaohongshu (experimental)

Public video and image notes are supported via full `xiaohongshu.com/explore/<id>` or `/discovery/item/<id>` URLs and `xhslink.com` or `xhslink.cn` share links (including pasted share text). Keep the complete `xsec_token` and other parameters. Only individual notes are supported, not profiles or collections.

`resolve_video` reads likes, comments, favorites and shares from the note data without extra requests. Unknown counts are omitted; an explicit zero is preserved. Abbreviations such as `1.2万` become approximate numbers (12,000); a trailing `+` gives a lower bound.

The note page is fetched using the system `curl` executable (Windows includes `curl.exe`; on other systems install curl and put it on PATH). Public links are tried without login first. If needed, the adapter can use cookies from `VIDEO_MCP_XHS_COOKIES`, `VIDEO_MCP_XHS_COOKIE_FILE`, or `.xhs-cookies.txt` in the repo root. This does not guarantee access to expired links or inaccessible notes; try a fresh share link. Video transcripts and frames require ASR/ffmpeg as configured elsewhere; video descriptions are returned in manifest notes. Image-note text is saved as `article.md`, and images are downloaded only when `wantKeyframes` is true. A caption alone may not describe the images. Respect the platform's rules and the rights of content owners.

### How Douyin assets are obtained

1. Input can be a `https://www.douyin.com/video/<aweme_id>` URL, a `/note/<id>` (image post), a `/article/<id>` (long article), a `?modal_id=<aweme_id>` link (opened from a profile), a `v.douyin.com/...` share link (the share text from the app works too — the short link is followed to get the aweme id), or a bare 19-digit aweme id. Home pages (`/user/...`), collections/mixes and live rooms are lists or live streams; they fail with `UNSUPPORTED_URL` and a message telling the user to open a single work.
2. Metadata comes from the web detail endpoint `GET https://www.douyin.com/aweme/v1/web/aweme/detail/`. That endpoint rejects bare requests: it needs a browser-issued guest identity (`UIFID`, `ttwid`, …) **and** a query signature. The server therefore reads cookies in this order — `VIDEO_MCP_DOUYIN_COOKIES` (raw `Cookie` header) → `VIDEO_MCP_DOUYIN_COOKIE_FILE` (Netscape `cookies.txt`) → the repo-root `.douyin-cookies.txt`, which is the default and usually makes `env` unnecessary — and signs the query itself with `x-secsdk-web-signature`, whose formula is documented at the top of `src/adapters/douyin-sign.ts` and matches the browser byte for byte.
3. Missing or invalid cookies produce `COOKIE_REQUIRED`. Cookies must come from **one browser session** — the guest `UIFID` and `ttwid` are issued as a set, so a hand-built or fabricated `UIFID` gets `403 Blocked by ArgusSecurityPlugin`. `a_bogus` and `msToken` are not needed.
4. **Videos use Douyin's official AI summary by default.** `fetch_assets` calls `POST https://www.douyin.com/aweme/v1/flower/stream/` from inside a real Douyin page and reads the SSE stream; the summary is written to `douyin-ai.txt` and `douyin-ai.json` (`aiSummarySource: "douyin_ai"`, plus `aiSummaryMode: "guest" | "account"`). By default it starts an **isolated headless guest Chrome** (temporary profile, random debugging port, no login, no visible window), so it never connects to your everyday Chrome and does not trigger Chrome's remote-debugging permission prompt; the process and temporary profile are cleaned up afterwards. Only `VIDEO_MCP_DOUYIN_AI_MODE=guest-first` falls back to the logged-in Chrome if the guest attempt fails (which may prompt for debugging permission); `account` uses only the logged-in Chrome. It does **not** download the video or extract audio. The result is a paraphrase, not a verbatim transcript. Set `VIDEO_MCP_CHROME_PATH` if Chrome/Chromium is not in a standard location; `VIDEO_MCP_CHROME_CDP_URL` is only for explicitly attaching to an existing debugging browser.
5. **ASR is opt-in for Douyin.** Pass `wantAsr: true` to download only the audio and transcribe it; this skips the AI summary call (unless `wantDouyinAiSummary: true` is also set). Douyin exposes **no subtitle tracks and no storyboard**; with ASR or frames requested, the server downloads the complete `play_addr` mp4 (h264 + aac) — the `bit_rate[*].play_addr` entries are usually video-only DASH streams without an audio track — and then reuses the normal pipeline: ffmpeg → mono 16 kHz WAV for ASR, ffmpeg frame sampling for keyframes.
   **Transcript only (no frames):** when `wantAsr: true` is passed, ffmpeg reads the CDN URL directly instead of downloading the whole file — the CDN answers `206 Partial Content` and keeps `moov` at the start, so ffmpeg pulls only the audio bytes (~10 MB instead of ~35 MB for an 11-minute video) and writes the 16 kHz WAV in one pass. Any failure (no ffmpeg, CDN refusing ranges, expired signature) silently falls back to the full download, so results never change — only the transfer size does. Set `VIDEO_MCP_DOUYIN_FAST_AUDIO=0` to force the old behaviour. Wall time is unchanged because Whisper dominates.
6. Douyin's web API usually reports `play_count` as 0, so `stats.views` is omitted rather than reported as zero. Author ids are `sec_uid` strings, which do not fit the numeric `authorId` field; they are returned in `extras.authorSecUid`.
7. **Image posts and long articles are text, not video.** `extras.kind` is decided from the detail payload rather than the URL (short links redirect, and a `/video/` link can also be an image post): `images` for image posts (`pageUrl` uses `/note/`), `article` for long articles (`pageUrl` uses `/article/`). `fetch_assets` then writes `article.md` (title + metadata + body + image list) and, for long articles, `article.original.md` (raw Markdown) plus `article.json` (raw `article_info`); ASR, ffmpeg and mp4 downloads are skipped. Images are **not** downloaded by default — pass `wantKeyframes: true` when the model needs to look at them. For an image post the caption is only a title, so a text-only summary cannot describe the pictures.

### How Weixin articles are obtained

1. Input can be a short link `https://mp.weixin.qq.com/s/<id>` or a full long link `https://mp.weixin.qq.com/s?__biz=...&mid=...&idx=...&sn=...`; a share message containing the link also works. `resolve_video` extracts the title, account name, author, publication time (`ct`), body text under `#js_content`, and up to 50 article image URLs. `fetch_assets` writes `article.md` and `article.html`; `wantKeyframes: true` downloads up to 20 article images into `images/`. `article.md` keeps headings, lists, links, and inline image positions. Downloaded images use relative paths; other images keep their original URLs. Articles skip ffmpeg and ASR entirely.
2. Short links are usually served directly. Long links are much more likely to hit `mp/wappoc_appmsgcaptcha` ("环境异常"). When the long link already carries a valid `chksm`, Jianwen uses it first. Otherwise it tries the configured token, a learned/persisted token, `mp/getappmsgext`'s `pre_article_link`/`next_article_link`, a Baidu index lookup, and finally 20 built-in People's Daily article links kept in `src/adapters/weixin-seeds.ts` (each link carries a public `chksm`). The first successful token is written to the cache and reused by later runs.
3. `chksm` is a server-side signature, not a hash that can be computed from `biz`/`mid`/`idx`/`sn`. It may expire or rotate. The built-in articles are only a bootstrap: if one token has expired, Jianwen tries the next one, then returns `WEIXIN_CAPTCHA` with a hint to use a short link or configure a token.
4. Only public-account **articles** are supported. Weixin Channels (视频号) video posts, paywalled articles, and deleted articles are not. Cancelled accounts, publisher-deleted posts, author-privacy-hidden posts, and violation/infringement takedowns return `NOT_FOUND` with the specific reason; `WEIXIN_CAPTCHA` is reserved for actual captcha pages. Respect Weixin's rate limits and terms; the server does not attempt to solve slider captchas.

How to get cookies: open the target video in your browser, then export `cookies.txt` for `douyin.com` with any cookie-export extension, or copy the `Cookie` request header from DevTools (Network → the `aweme/detail` request). Keep `VIDEO_MCP_DOUYIN_UA` equal to the browser's own User-Agent; a mismatch can trigger an empty response.

If [browser-harness](https://github.com/browser-use/browser-harness) is installed locally and Chrome can open Douyin, export straight from the running browser instead — no extension needed:

```powershell
npm run douyin:cookies                  # writes <repo>/.douyin-cookies.txt
npm run douyin:cookies -- --guest-only  # drop login cookies, keep guest identity only
npm run douyin:cookies -- --out D:/path/cookies.txt
```

Cookies expire in weeks-to-months; the failure modes are `COOKIE_REQUIRED` or a `200` with an empty body. Re-run the command to refresh. `scripts/douyin-cookies.mjs` is a local convenience script only — it is not part of the MCP runtime and is never bundled into `dist`.

## Requirements and installation

- Node.js **20+** and npm.
- `ffmpeg` on `PATH` for ASR audio conversion or downloaded-video frame extraction (not needed for metadata or storyboard-only frames).
- `yt-dlp` on `PATH` is recommended for reliable public-media downloads; the project also has a public playurl fallback.
- For local ASR only: whisper.cpp `whisper-cli` and a compatible multilingual `ggml-*.bin` model. For cloud ASR or `summarize`, configure the corresponding provider/API key.

```sh
# From the project directory (after downloading the source):
npm ci
npm run build
npm test
```

The stdio entry point is `node dist/index.js`. `npm ci` installs and builds via the package's `prepare` script; the explicit build above also verifies TypeScript. Do not run the entry point as a web server: it speaks MCP over standard input/output.

### Layout

```text
src/                         production code; `npm run build` compiles only this (→ dist/)
  index.ts                   MCP entry: defines and registers the four tools
                             (resolve_video / fetch_assets / get_cached / summarize) and
                             starts the stdio transport
  resolve.ts                 input normalisation: url, id, "platform:id" or a full VideoRef → VideoRef
  types.ts                   shared types: VideoRef, VideoStats, AssetManifest, VideoMcpError codes
  config.ts                  reads VIDEO_MCP_* variables; project root, Douyin default cookie file,
                             per-platform user agents, ASR and summary settings
  summarize.ts               calls an OpenAI-compatible chat completions endpoint and turns
                             metadata + subtitle/ASR text + keyframe list into a chaptered summary
  adapters/                  one group of files per platform
    types.ts                 PlatformAdapter contract (platform / canHandle / resolve / fetchMedia)
                             and MediaFetchResult
    registry.ts              registry: findAdapter(input) picks an adapter in order,
                             adapterByPlatform(name) serves cache reuse
    bilibili.ts              Bilibili: URL/BV/av parsing, view + player metadata, subtitles, download
    bilibili-parse.ts        Bilibili link classifier: video / bangumi / cheese / opus / column /
                             audio / b23 short link (pure, offline)
    bilibili-api.ts          Bilibili JSON fetch with anonymous buvid cookie and risk-control retry
    bilibili-opus.ts         Bilibili dynamics and columns: body text, images, video cards
    bilibili-pgc.ts          Bilibili bangumi and course seasons, episodes, playurl
    bilibili-storyboard.ts   Bilibili storyboard: videoshot sprite API + sharp cropping;
                             bilibili.ts falls back to downloading the whole video if it fails
    article-html.ts          shared HTML → text/markdown/image helpers for text platforms
    douyin-parse.ts          Douyin link classifier: video / note / article / user / collection /
                             live / short link / modal_id (pure functions)
    douyin.ts                Douyin: short-link resolution, cookie session, signed detail request,
                             media candidate download, text-post dispatch
    douyin-text.ts           Douyin image posts and long articles: article_info parsing, image URL
                             extraction, article.md/article.original.md/article.json writer
    douyin-sign.ts           Douyin query signature x-secsdk-web-signature and the fixed web
                             parameters (pure functions)
    douyin-ai.ts             Douyin official AI summary: managed headless guest Chrome,
                             signed flower/stream request, SSE parsing (no audio download)
    weixin.ts                Weixin public-account articles: URL parsing, HTML metadata/body/image
                             extraction, chksm fallback, article.md/article.html writer
    weixin-seeds.ts          Built-in People's Daily article links, each carrying a chksm
    weixin-chksm.ts          chksm persistence and seed-URL cache
  cache/
    store.ts                 cache root, <platform>/<id>/ layout, manifest.json read/write
  pipeline/
    assets.ts                post-download work: ffmpeg → 16 kHz mono WAV, ASR (local whisper or
                             cloud API), keyframe extraction, manifest write-back
    asr-text.ts              whisper.cpp JSON → Simplified Chinese, dedup, paragraph merge
tests/                       tests mirroring src/; `npm test` runs these, never built into dist
  config.test.ts             default paths and env precedence (including the default Douyin cookie file)
  douyin-ai.test.ts          flower/stream SSE parser: cumulative /content, session ids, bad JSON
  adapters/bilibili.test.ts  Bilibili parsing, metadata, subtitles, download (mocked fetch)
  adapters/bilibili-parse.test.ts  link classifier: which URL becomes which kind of ref
  adapters/bilibili-opus.test.ts   dynamics/opus and column parsing (text, images, cards)
  adapters/bilibili-pgc.test.ts    bangumi/course metadata and playurl error mapping
  adapters/bilibili-storyboard.test.ts  storyboard cropping and the fallback path
  adapters/douyin.test.ts    Douyin input detection, cookie file parsing, resolve field mapping,
                             error codes, media candidates, text-post dispatch (mocked fetch)
  adapters/douyin-parse.test.ts  link classifier: video/note/article/user/collection/live/modal_id
  adapters/douyin-text.test.ts   article_info parsing, image URL priority, wantKeyframes gating
  adapters/douyin-sign.test.ts  offline regression for the signature algorithm (no network)
  adapters/weixin.test.ts   Weixin URL detection, HTML parsing, captcha/chksm path, image download
                             (mocked fetch)
  cache/store.test.ts        cache directories and manifest round-trip
  pipeline/assets.test.ts    transcode/ASR/keyframe orchestration (mocked external commands)
scripts/
  douyin-cookies.mjs         exports Douyin cookies from the real browser managed by
                             browser-harness (npm run douyin:cookies); not in dist
dist/                        build output; entry point is node dist/index.js (not committed)
cache/                       runtime cache, one subdirectory per video (not committed)
Release/                     whisper.cpp binaries and GGML models (not committed; README.md only)
```

`npm run build` compiles `src/` into `dist/`; `npm test` first type-checks `src/` and `tests/` together through `tsconfig.test.json`, then runs the tests. That keeps test files out of `dist/` while still failing on a type error.

Repository-root files:

| File | Purpose |
| --- | --- |
| `package.json` | Dependencies, `main`/`bin` entry, scripts (`build`, `test`, `douyin:cookies`), `prepare: npm run build`, `engines.node >= 20` |
| `tsconfig.json` | Build config: `src/` → `dist/`. |
| `tsconfig.test.json` | Same options with `noEmit` and `rootDir: "."` so `npm test` can type-check `src/` and `tests/` together. |
| `.gitignore` | Ignores `node_modules/`, `dist/`, `cache/`, binaries under `Release/`, `*.log`, `.env`, `*cookies*.txt`, `.playwright-mcp/` |
| `README.en.md` / `README.md` | English / Chinese documentation (this file) |
| `INSTALL_CN.md` | Chinese Windows + Cursor install walkthrough |
| `.douyin-cookies.txt` | Douyin cookies written by `npm run douyin:cookies`; the server reads this by default (not committed) |
| `Release/README.md` | Where to put local whisper.cpp binaries and models (the binaries themselves are not committed) |

### Get whisper.cpp working (only for local ASR)

The upstream repository is **[ggml-org/whisper.cpp](https://github.com/ggml-org/whisper.cpp)**. Download executables from its [Releases](https://github.com/ggml-org/whisper.cpp/releases) and a GGML model from [ggerganov/whisper.cpp on Hugging Face](https://huggingface.co/ggerganov/whisper.cpp). **The executable and model are separate downloads**; `npm ci` does not install either. Neither is needed if you do not request local ASR.

1. **Choose a binary:** On Windows x64, download a suitable CPU archive from Releases and keep `whisper-cli.exe` **together with its DLLs** (for example under `Release/whisper-cpu-windows-x64/`). For NVIDIA GPUs use a CUDA build targeting your GPU architecture; a build merely labeled CUDA is not necessarily compatible. On macOS/Linux use a build for your system. Alternatively, follow the [upstream build instructions](https://github.com/ggml-org/whisper.cpp#readme).
2. **Get a model:** Download the multilingual `ggml-large-v3-turbo.bin` (~1.6 GB) to `Release/models/ggml-large-v3-turbo.bin`, or choose another multilingual GGML model and use its actual path. English-only `.en` models are not suitable for Chinese audio. If you have the whisper.cpp source, its [Windows model download script](https://github.com/ggml-org/whisper.cpp/blob/master/models/download-ggml-model.cmd) can be run in PowerShell from that source directory with `& .\models\download-ggml-model.cmd large-v3-turbo`; then move the model to your chosen location.
3. **Drop it into `Release/` (recommended) or set paths:** if the binaries and model from the package below already live in `Release/`, **no environment variables are needed** — the server discovers `Release/whisper-*/whisper-cli.exe` and `Release/models/ggml-*.bin` itself (preferring the CUDA build when an NVIDIA GPU is present, otherwise CPU). To use a different binary or model, set `VIDEO_MCP_WHISPER_BIN` / `VIDEO_MCP_WHISPER_MODEL`; they always win over auto-detection. Restart the client, put ffmpeg on `PATH`, then call `fetch_assets` on a video without available subtitles — it transcribes automatically and returns text only; add `wantKeyframes: true` if you also want frames.

**Windows x64 package download:** [Quark share](https://pan.quark.cn/s/3f1f83689bec?pwd=CSxJ), extraction code `CSxJ`. The share contains `models/`, `whisper-cpu-windows-x64/`, and `whisper-cuda13.2-rtx20-50-windows-x64/`. Download the model and the CPU or CUDA executable folder, and place them under this project's `Release/` directory without renaming them. It contains Whisper binaries and a model, **not this project's source code or npm dependencies**.

[`Release/README.md`](Release/README.md) explains the locally prepared Windows x64 CPU and CUDA 13.2 GPU builds. The binaries and model are **git-ignored**: a source checkout does not contain them, so substitute your own actual installation paths. The prepared GPU build targets SM 75/86/89/120 (RTX 20/30/40/50 architectures); only RTX 5060 Ti was tested here. It still needs a compatible GPU driver, sufficient VRAM, and the Microsoft Visual C++ runtime. CUDA Toolkit is not required on the destination PC when the packaged redistributable CUDA DLLs are included. GTX 10, macOS, Linux, and Windows ARM64 require a suitable other build. The server auto-detects `Release/`: **the CUDA build is preferred when a usable NVIDIA GPU is present, otherwise the CPU build**; environment variables always override detection. Observe third-party licenses when distributing binaries and models.

## Configure an MCP client

Replace `PATH_TO_JIANWEN` with the **absolute path** of your checkout. On Windows you can use forward slashes in JSON paths (for example `D:/Code/Jianwen/dist/index.js`). Ensure `node` is on the client's `PATH`, or use its absolute executable path.

For Cursor/Claude Desktop, put this server entry into the client's `mcp.json` (Claude Desktop on Windows: `%APPDATA%\Claude\claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "jianwen": {
      "command": "node",
      "args": ["PATH_TO_JIANWEN/dist/index.js"]
    }
  }
}
```

Leave `env` out unless you need an override: local ASR is discovered from `Release/` on its own, and Douyin cookies are read from `<repo>/.douyin-cookies.txt` by default. The environment-variable table below lists every knob.

For **Pi**, add the same entry to the user-level `~/.pi/agent/mcp.json` (Windows: `%USERPROFILE%\.pi\agent\mcp.json`), optionally setting `"timeout": 300` and `"exposure": "codemode"`. Preserve other entries in an existing file. Run `pi mcp list` to check the connection and `/reload` in an already open Pi session after changing the config. Progress-aware Pi requests can stay alive during longer `fetch_assets` calls; configure client timeouts for your own environment rather than assuming a fixed limit always suffices.

### Smoke test without a client

Before wiring a client, validate the server from a terminal:

```bash
npm run build
npx @modelcontextprotocol/inspector node dist/index.js
```

In the Inspector's **Tools** tab:

1. `resolve_video` with `{ "id": "BV1GJ411x7h7" }` (use a BV id you know is public) — expect metadata plus a `pageUrl`.
2. `fetch_assets` with the same video and no other options — expect transcript text only. Frames are off by default; pass `"wantKeyframes": true` to get JPEG paths, which needs `ffmpeg`.
3. `get_cached` with the same id — expect the manifest that step 2 wrote.
4. `summarize` — returns `SUMMARY_UNSET` until `VIDEO_MCP_SUMMARY_*` is configured; the other three tools keep working.

The same steps work for Douyin (a 19-digit id, a `douyin.com/video/<id>` link, a `v.douyin.com` short link, or a whole share message) once `<repo>/.douyin-cookies.txt` exists.

**Point at a different Whisper binary or model (optional):** nothing is needed while they sit in `Release/`; to override auto-detection, add an `env` object to the client config, for example on Windows:

```json
{
  "VIDEO_MCP_ASR_PROVIDER": "whisper_local",
  "VIDEO_MCP_WHISPER_BIN": "PATH_TO_JIANWEN/Release/whisper-cpu-windows-x64/whisper-cli.exe",
  "VIDEO_MCP_WHISPER_MODEL": "PATH_TO_JIANWEN/Release/models/ggml-large-v3-turbo.bin",
  "VIDEO_MCP_WHISPER_LANGUAGE": "auto"
}
```

Measured on an RTX 5060 Ti: a **667-second** Douyin video took **33 seconds** for download + keyframes + `large-v3-turbo` transcription, producing **4520 characters** of Chinese transcript.

### Environment variables

The historical `VIDEO_MCP_` prefix is retained for compatibility with older configurations.

| Variable | Use |
| --- | --- |
| `VIDEO_MCP_CACHE_DIR` | Cache root; default `<project>/cache`. |
| `VIDEO_MCP_ASR_PROVIDER` | Unset means **auto**: `whisper_local` when a whisper binary and model are found under `Release/`, otherwise `none`. May also be set explicitly to `whisper_local`, `openai_compatible`, or `none`. On non-Douyin platforms any non-`none` value makes `fetch_assets` transcribe automatically unless `wantAsr: false` is passed; **Douyin videos skip ASR unless `wantAsr: true`** because the official AI summary is the default. |
| `VIDEO_MCP_WHISPER_BIN` / `VIDEO_MCP_WHISPER_MODEL` | Local binary and model paths. Defaults are discovered: `Release/whisper-*/whisper-cli.exe` (CUDA build preferred when an NVIDIA GPU is available) and `Release/models/ggml-*.bin` (turbo preferred); `whisper-cli` on `PATH` is only used when neither exists. |
| `VIDEO_MCP_WHISPER_LANGUAGE` | Whisper language; default `auto`, or e.g. `zh`. |
| `VIDEO_MCP_WHISPER_VAD_MODEL` | Silero VAD model path; default is `Release/models/ggml-silero-*.bin` whenever one exists. VAD drops music-only/silent stretches before transcribing, which is where whisper tends to loop or hallucinate. Set to `0`/`off` to disable. |
| `VIDEO_MCP_KEEP_MEDIA` | Set to `1` to keep the downloaded video after extraction (default: delete it, keeping only `keyframes/`, `audio_16k.wav`, etc.). |
| `VIDEO_MCP_ASR_BASE_URL` / `VIDEO_MCP_ASR_API_KEY` / `VIDEO_MCP_ASR_MODEL` | Compatible speech-transcription API (`MODEL` defaults to `whisper-1`). **Audio is sent to this service.** |
| `VIDEO_MCP_SUMMARY_BASE_URL` / `VIDEO_MCP_SUMMARY_API_KEY` / `VIDEO_MCP_SUMMARY_MODEL` | Compatible chat-completions API for `summarize`. **Text and available frame images may be sent to this service.** |
| `VIDEO_MCP_BILIBILI_UA` | Override the Bilibili request User-Agent. |
| `VIDEO_MCP_DOUYIN_COOKIE_FILE` | Path to a Netscape `cookies.txt` exported for `douyin.com`. **Optional**: when unset, the repo-root `.douyin-cookies.txt` is used if it exists. Only rows whose domain looks like Douyin/ByteDance are sent. |
| `VIDEO_MCP_DOUYIN_COOKIES` | Raw `Cookie` header value for Douyin, used instead of the file. Must contain `UIFID`. |
| `VIDEO_MCP_DOUYIN_UA` | Override the Douyin request User-Agent (default Chrome 156 on Windows). Keep it consistent with the browser that issued the cookies. |
| `VIDEO_MCP_DOUYIN_FAST_AUDIO` | Also controls how transcript-only Douyin requests get their audio. **On by default**: ffmpeg streams the audio track out of the CDN URL instead of downloading the whole mp4 (≈10 MB instead of ≈35 MB for an 11-minute video), falling back automatically on any failure. Set `0` to always download the full file. |
| `VIDEO_MCP_CHROME_PATH` | Path to the Chrome/Chromium executable. Defaults to auto-detection. Used only when guest mode starts its headless Chrome. |
| `VIDEO_MCP_CHROME_CDP_URL` | Explicitly attach to an existing Chrome debugging endpoint. When set, both guest and account modes use it instead of launching headless Chrome. Usually unnecessary. |
| `VIDEO_MCP_DOUYIN_AI_MODE` | Browser identity for the Douyin AI summary. Default `guest`: start an isolated headless guest Chrome and never touch your everyday Chrome. `guest-first` falls back to the logged-in Chrome if the guest attempt fails (may prompt for debugging permission); `account` uses only the logged-in Chrome. |
| `VIDEO_MCP_WEIXIN_UA` | Override the Weixin request User-Agent (default Chrome 156 on Windows). |
| `VIDEO_MCP_WEIXIN_CHKSM` | Optional `chksm` signature for Weixin long links. Short links (`/s/<id>`) usually need none. An explicit value wins over the cache; otherwise the server reuses the last successful token, then tries adjacent articles, search, and built-in article seeds. |
| `VIDEO_MCP_WEIXIN_CHKSM_FILE` | Override where the learned `chksm` and its seed URL are persisted (default `<cache>/weixin/chksm.json`). |
| `VIDEO_MCP_WEIXIN_SEARCH` | Set `0` to skip the Baidu `sn` lookup when a long link has no token. On by default. |

If the summary provider is unset, `summarize` returns `SUMMARY_UNSET`; the other three tools work independently. Avoid committing credentials. Cached audio, WAV, frames, subtitles and the manifest remain on disk until you delete them; normal MCP results include text and **local paths**, not embedded frame images.

## Example calls and timeouts

```json
resolve_video  { "url": "https://www.bilibili.com/video/BV1VqsQ6KEoy" }
fetch_assets   { "id": "BV1VqsQ6KEoy" }
fetch_assets   { "id": "BV1VqsQ6KEoy", "wantAsr": true }
fetch_assets   { "id": "BV1VqsQ6KEoy", "wantKeyframes": true, "keyframeIntervalSec": 20 }
get_cached     { "id": "BV1VqsQ6KEoy" }
resolve_video  { "url": "https://v.douyin.com/j9yY-DusDuk/" }
fetch_assets   { "id": "7703476743591513353", "wantAsr": true }
resolve_video  { "url": "https://mp.weixin.qq.com/s/__eualYM-v92zEARWVszhQ" }
fetch_assets   { "id": "22eec806d6a5608c3c65dfc32200d676", "wantKeyframes": true }
```

The first call takes whatever comes cheap: platform subtitles when they exist, otherwise a transcript once ASR is configured. It never downloads media for sampling unless you pass `wantKeyframes: true`. Do not infer what the video says from its title alone. `fetch_assets` stores files under `<cache>/bilibili/<BV-ID>/` (`manifest.json`, optional `subtitle.txt`, `asr.txt`, `audio_16k.wav`, `keyframes/`, etc.); the full `media.mp4` is removed automatically once frames or a transcript exist (`VIDEO_MCP_KEEP_MEDIA=1` keeps it). If content has changed, call `fetch_assets` again for a fresh metadata snapshot.

Local Whisper process timeout is estimated from the first-page duration in seconds: `min(86400, max(300, ceil(durationSec * 3 + 120)))`; unknown/invalid duration defaults to **1800 seconds**. Override via `fetch_assets` argument `asrTimeoutSec` (integer **30–86400**). This only bounds the **local Whisper subprocess**, not resolution, downloading, ffmpeg, cloud ASR, or the MCP client's own timeout. If the client provides a progress token, `fetch_assets` reports progress at stage changes and about every **20 seconds**; clients that reset their timeout on progress (including Pi) can keep waiting. Cancellation stops active ffmpeg/Whisper subprocesses, but may not immediately interrupt downloading.

On the maintainer's test machine, the example BV above yielded a local transcript when ASR was requested, and `wantKeyframes: true` produced six storyboard frames without downloading video. A separate **2397-second** video (`BV1fKeg6mEY4`) completed GPU transcription in about **94 seconds**, with eight progress notifications. That is one environment-specific observation, **not** proof that every client will survive a 300-second request or that every long video finishes in this time.

## Troubleshooting and limits

- **Verify the upstream API:** in Postman, send `GET https://api.bilibili.com/x/web-interface/view` with Params `bvid=BV1VqsQ6KEoy`. Inspect both HTTP status and JSON `code` (`0` means success). `data.pubdate` is Unix seconds, `data.owner.mid` is the UID, `data.stat.reply` is a count, not comment text. This is a Bilibili web endpoint used by this code, **not** an MCP HTTP endpoint or a guaranteed official Open Platform contract. Access and rate limits can change; avoid aggressive retries.
- **No transcript?** Some videos expose no subtitles. On Douyin, pass `wantAsr: true` (the default is the official AI summary); on other platforms install ffmpeg plus Whisper (or configure a compatible provider) and set `VIDEO_MCP_ASR_PROVIDER`, since transcription then runs by default and `wantAsr` only stays off when you pass `false`.
- **No frames?** Storyboard may be unavailable; the fallback needs media access, ffmpeg, and sometimes yt-dlp. Paywalled, VIP, or login-only material is unsupported; the server does not use cookies.
- **No cache?** `get_cached` returns `CACHE_MISS` until `fetch_assets` has written a manifest. A cached manifest does not update its engagement counts automatically.
- **Long operations?** Raise the client's request timeout as needed; the Whisper timeout override alone does not extend it. A freshly edited Pi MCP config may require `/reload`.
- **Platform scope:** `src/adapters/registry.ts` registers Bilibili, Douyin and Weixin. Douyin needs browser guest cookies plus a signed detail query; without `VIDEO_MCP_DOUYIN_COOKIE_FILE` it fails with `COOKIE_REQUIRED`. A `200` response with an **empty body** is Douyin's soft rate-limit / not-visible signal — refresh the cookies instead of retrying in a loop. Douyin link types: videos (`/video/<id>`, `?modal_id=`), image posts (`/note/<id>`, `/share/slides/<id>`), long articles (`/article/<id>`), `v.douyin.com` share links and bare 19-digit ids; home pages, collections/mixes and live rooms return `UNSUPPORTED_URL` with an explanation. Weixin short links usually work; long links may return `WEIXIN_CAPTCHA` when no valid `chksm` is available. Cancelled/deleted/author-privacy-hidden/takedown articles return `NOT_FOUND` with the reason. Weixin Channels (视频号) videos are not supported. Bilibili's authorized APIs, Douyin's signed web endpoints, and Weixin's article pages differ, so each platform keeps its own adapter. Bilibili supported link types: videos (with `?p=N`), bangumi episodes/seasons (`/bangumi/play/...`), courses (`/cheese/play/...`), dynamics/opus, columns, and `b23.tv` short links. Audio (`/audio/au<id>`), live rooms, favourites, collections and UP space pages are **not** supported yet; they fail with `UNSUPPORTED_URL` listing the supported types.

To add another platform, implement `PlatformAdapter` in `src/adapters/` and register it in `src/adapters/registry.ts`. Run `npm test` and `npm run build` after changes. For a more detailed Chinese walkthrough, see [README.md](README.md) and [Windows Cursor setup](INSTALL_CN.md).

## License

MIT (see `package.json`). Third-party model/binary licenses apply separately.
