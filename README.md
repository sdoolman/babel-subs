# idk-subs v3 🍿🇮🇱

**An open-source, zero-maintenance Stremio addon for AI-adapted Hebrew subtitles—running 100% free on your own Cloudflare Worker.**

---

## Why This Exists

If you watch Stremio in Israel, you probably already have **Wizdom** and **Ktuvit** installed. They're great when a human translator has already subbed your movie or episode—but for niche releases, reality TV, older seasons, anime, or fresh drops, you're often out of luck.

When **`idk subs` (`best-free-hebrew-ai-subs-v2`)** showed up on `stremio-addons.net`, the concept was awesome: automatic AI-translated Hebrew subtitles right inside Stremio.

The problem? **It broke under its own weight:**
1. **Render Free-Tier Cold Starts:** Hosted on a single free Render container that spins down after 15 minutes of inactivity, timing out Stremio's subtitle loader.
2. **Shared API Key Bottleneck:** One person's AI quota shared with thousands of Stremio users inevitably hits rate limits.
3. **The 30-Minute Cache Trap:** Returning a `"מתרגם כתוביות..."` placeholder with `Cache-Control: public, max-age=1800` locked Stremio into caching that placeholder for half an hour.

So instead of relying on one shared server, **this repo lets you spin up your own personal, 100% free instance on Cloudflare Workers in 60 seconds**—powered by Cloudflare's built-in **Gemma 4** AI (`env.AI`), **Cloudflare KV**, and **SubtitleEdit (`libse`)** algorithms.

---

## What Makes This Different (Adaptation, Not Just 1:1 Translation)

Throwing raw English `.srt` files at a translation API produces awkward Hebrew subtitles: `[SIGHING]` gets translated literally, `JOHN:` prefixes eat up screen space, lines break mid-phrase (`את\nהבית`), and Android TV / Stremio flips punctuation and brackets to the wrong side of the sentence.

`idk-subs v3` runs a **3-stage hybrid pipeline** inspired by Israeli fansub standards:

### 1. Deterministic Pre-Processing (Ported from Nikse's SubtitleEdit `libse`)
Before the AI sees a single word, [`src/subedit.js`](src/subedit.js) cleans the English track:
- **Strips HI / SDH Clutter & Watermarks:** Removes `[sighs]`, `(music playing)`, nested `(WOMAN (V.O.)):`, `♪` lyrics, ASSA `{\an8}` tags, and uploader credits (`Synced by...`, `OpenSubtitles.org`, `YTS.MX`).
- **Smart Speaker Colon Removal:** Strips `JOHN:` and mid-line `Wait here. SARAH: No way!` while automatically inserting dialogue dashes (`- `) when two speakers share a cue.
- **Unwraps Artificial English Line Breaks:** Merges 2-line single-speaker English wraps back into a single sentence so the AI translates the complete thought instead of two awkward half-clauses.

### 2. Token-Miser Scene Adaptation (`@cf/google/gemma-4-26b-a4b-it`)
- **Zero External AI Keys:** Uses **Cloudflare Workers AI** natively (`env.AI`) with `reasoning_effort: "none"` (`enable_thinking: false`).
- **Zero-Token Browsing:** Listing subtitles in Stremio (`/subtitles/...json`) **never** triggers background AI translation. Tokens are only spent when you explicitly click an `idk subs AI` track.
- **Deduplication & Passthrough:** Pure numbers/symbols bypass the LLM completely, and repeated short lines (`"What?"`, `"No!"`, `"Thank you."`) are translated only once per title and mapped back to all duplicate timestamps.
- **Scene-Aware Batching + Resumable KV Checkpoints:** Splits at natural silence gaps (`>= 2.5s`) in 25–35 cue batches with a hard 23s deadline per pass. Normal TV episodes finish in **1 pass (~20–30s)**; long 2,000+ cue movies automatically save resumable KV checkpoints (`partial:v3:<fileId>`) with live `%` progress so work is never lost to Cloudflare's 30s `waitUntil` limit.

### 3. Deterministic Hebrew Post-Processing
- **Hebrew-Aware `AutoBreakLine`:** Keeps cues <= 42 chars on one line. Splits longer cues into two balanced lines at natural punctuation or before conjunctions (`אבל`, `כי`, `אם`, `כדי`, `ש...`), while **never** splitting after Hebrew prepositions or construct-state markers (`את`, `של`, `על`, `עם`, `אל`, `לא`, `אין`).
- **Full Unicode RTL Embedding (`\u200F\u202B...\u200F\u202C`):** Ported from SubtitleEdit's `FixRtlViaUnicodeChars`—wraps every Hebrew line in `RLM + RLE ... RLM + PDF` so leading `- ` dashes, trailing `.?!...`, parentheses `(...)`, quotes, numbers, and mixed English words render in true RTL order across **CCwGTV / Android TV ExoPlayer**, Desktop, and Web.

---

## Multi-Source Discovery & Portable Providers

[`src/sources.js`](src/sources.js) and [`src/providers.js`](src/providers.js) automatically select the **single best-matched** English subtitle (`Exact Hash` > `Exact Release` / `SubAuthorComment` / `YIFY`↔`YTS` > `Matching Format` > highest quality):
1. **Primary:** OpenSubtitles (`rest.opensubtitles.org` + `opensubtitles-v3.strem.io`).
2. **Optional External Stremio Addon (`EXTERNAL_SUB_PROVIDER_URL` secret):** Runs **in parallel** with OpenSubtitles—plug in any Stremio-compatible subtitle addon (such as a [Plexio](https://github.com/sdoolman/plexio) instance exposing embedded/sidecar Plex `.srt` tracks) so exact local matches (`m: "h"`) win immediately.
3. **Fallback-Only Backup Providers (0ms overhead when primary matches):**
   - **SubDL (`SUBDL_API_KEY` secret):** Official SubDL API v1 with built-in zero-dependency `.zip` & full-season pack extraction via native Web `DecompressionStream("deflate-raw")`.
   - **WatchSoMuch (`BACKUP_PROVIDERS = "watchsomuch"`):** Zero-key fallback for reality TV and shows missing from OpenSubtitles.

---

## How Playback Works (Including CCwGTV / Android TV)

1. **Zero-Freeze First Click:** Selecting an uncached track immediately starts translation in the background and returns a non-cacheable (`no-store`) Hebrew status banner in `< 0.5s` so Stremio's player never freezes or restarts:
   ```text
   ⏳ מתרגם כתוביות לעברית (idk subs • 1/6)...
   המתן 30 שניות לפני מעבר לשורה הבאה של idk subs.
   ```
2. **ExoPlayer Cache-Busting Reload Tracks:** Because Android TV's ExoPlayer caches every subtitle URL in memory for the current playback session (ignoring `Cache-Control: no-store`), uncached episodes expose **3 numbered tracks** (`1/3`..`3/3`) and uncached movies expose **6 tracks** (`1/6`..`6/6`) with distinct `?reload=N` URLs. Stepping to the next track after ~25–30s loads either the finished `.srt` or the live `%` checkpoint on extra-long movies—and is completely order-independent.
3. **Instant Cached Playback:** Once finished, the `.srt` is cached in **Cloudflare KV (90 days) + Edge Cache**, and reopening the title collapses the menu down to **1 single `✓ Ready` track** that loads in `< 0.3s`.

---

## Known Limitations

1. **Cannot Read Embedded MKV Tracks Directly:** Stremio's subtitle addon protocol does not send video stream URLs or embedded tracks to subtitle addons. *(Workaround: connect a Plex/Plexio server via `EXTERNAL_SUB_PROVIDER_URL` to expose embedded/sidecar `.srt` tracks.)*
2. **First-Watch Wait (30s for Episodes, 2–3 Passes for 2,000+ Cue Movies):** Cloudflare Workers AI free-tier inference takes ~20–25s per ~700 cues, so uncached titles require waiting ~30s and stepping to the next reload track. Replays are instant.
3. **Cloudflare Free Tier Daily Quota (10,000 Neurons/day + 100,000 KV reads/day):** Plenty for personal/household daily watching, which is why **self-hosting your own fork** is the way to go.

---

## Deploy Your Own Free Fork in 60 Seconds

This project has **zero runtime `npm` dependencies**—it runs entirely on native Cloudflare Workers Web APIs.

### Option 1: Fork & GitHub Actions (Recommended)
1. **Fork** this repository on GitHub.
2. In your fork, go to **Settings -> Secrets and variables -> Actions** and add:
   - `CLOUDFLARE_ACCOUNT_ID`: From your [Cloudflare Dashboard](https://dash.cloudflare.com/) sidebar.
   - `CLOUDFLARE_API_TOKEN`: Create a token at [Cloudflare API Tokens](https://dash.cloudflare.com/profile/api-tokens) using **Edit Cloudflare Workers** + **Workers AI (Edit)** + **Workers KV Storage (Edit)**.
3. Trigger the **Test & Deploy Cloudflare Worker** workflow under **Actions** (or push to `main`).
4. Paste your live manifest URL into Stremio:
   ```text
   https://idk-subs.<your-subdomain>.workers.dev/manifest.json
   ```

### Option 2: Direct Local Deploy (Node.js or Python)
```bash
# Using Wrangler (Node.js):
npm install
npx wrangler deploy

# Or using the zero-dependency Python 3 script (reads ~/.cloudflare/config or env vars):
python scripts/deploy_cloudflare.py
```

### Configuration & Optional Secrets
Public tuning knobs live in [`wrangler.toml`](wrangler.toml) `[vars]`:
- `AI_MODEL`: Defaults to `@cf/google/gemma-4-26b-a4b-it`
- `BATCH_SIZE`: `"35"` / `MAX_CONCURRENT_BATCHES`: `"35"`
- `SINGLE_LINE_MAX_LENGTH`: `"42"` (Israeli broadcast standard)
- `BACKUP_PROVIDERS`: `"watchsomuch"` (set `""` to disable)

Optional **Cloudflare Worker Secrets** (set in Cloudflare Dashboard -> Worker -> Settings -> Variables and Secrets, never committed to Git):
- `SUBDL_API_KEY`: Free API key from [SubDL](https://subdl.com) for fallback `.zip`/season-pack support.
- `EXTERNAL_SUB_PROVIDER_URL`: Comma-separated external Stremio subtitle addon base URL(s) (e.g., your private [Plexio](https://github.com/sdoolman/plexio) URL).

---

## Contributing

Contributions, Hebrew linguistic tweaks, and PRs are very welcome!

- **Hebrew Line-Break & Adaptation Rules ([`src/subedit.js`](src/subedit.js)):** Expanding `HEBREW_NO_BREAK_AFTER`, `HEBREW_BREAK_BEFORE_WORDS`, or `HI_DESCRIPTION_WORDS`.
- **Portable Subtitle Providers ([`src/providers.js`](src/providers.js)):** Adding isolated, timeout-safe English subtitle adapters.
- **Prompt Tuning ([`src/translator.js`](src/translator.js)):** Improving Israeli slang, gender inference, or batch throughput.

Before opening a PR, run the zero-dependency unit test suite (requires Node 18+):
```bash
node --test test/subedit.test.js
```

---

## Kudos & Credits 👏

- **Huge kudos to [`idk617866`](https://stremio-addons.net/users/idk617866)**, the creator of the original **idk subs (`best-free-hebrew-ai-subs-v2`)** addon, whose idea inspired this project.
- **[Nikolaj Lynge Olsson (`niksedk`)](https://github.com/SubtitleEdit/subtitleedit)** and the **SubtitleEdit** contributors for the battle-tested `libse` HI-stripping, `AutoBreakLine`, and `FixRtlViaUnicodeChars` algorithms ported into [`src/subedit.js`](src/subedit.js).
- **OpenSubtitles**, **SubDL**, and the **Stremio** team for the open subtitle ecosystem and addon protocol.

---

## License

Licensed under the [MIT License](LICENSE).
