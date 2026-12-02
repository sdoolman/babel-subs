# babel-subs 🐟🍿

**Your personal, free *Babel Fish* for Stremio.**  
Self-hosted AI-adapted subtitles on Cloudflare Workers — zero external AI keys, zero sleeping servers, and proper RTL/fansub formatting.

Built by **[@sdoolman](https://github.com/sdoolman)** in strict TypeScript.

---

## Why `babel-subs`?

- **100% Free & Self-Hosted:** Runs on your own Cloudflare Worker + native **Gemma 4** (`env.AI`) + **Cloudflare KV**. No shared API limits, no Render cold-start comas.
- **Adapted, Not Just Translated:** Ported from **SubtitleEdit (`libse`)** — strips `[HI]`/`(SDH)` clutter, speaker `NAME:` labels, and watermarks, breaks lines naturally (`<= 42` chars, never splitting after `את`/`של`/`על`), and applies full Unicode `RLM+RLE` RTL formatting for **Android TV / CCwGTV**.
- **Zero-Token Browsing:** Listing tracks in Stremio spends `0` tokens — AI only runs when you actually pick a track.
- **Multi-Language & Pluggable Sources:** Defaults to Israeli Hebrew (`heb`), switchable to any language via `TARGET_LANG`. Pulls from OpenSubtitles, WatchSoMuch, optional **SubDL** (with native `.zip`/season-pack extraction), or any external Stremio addon (like [Plexio](https://github.com/sdoolman/plexio)).

---

## Deploy Your Own in 60 Seconds

1. **Fork** this repo on GitHub.
2. Add two secrets under **Settings → Secrets and variables → Actions**:
   - `CLOUDFLARE_ACCOUNT_ID`
   - `CLOUDFLARE_API_TOKEN` *(Workers Scripts Edit + Workers AI Edit + Workers KV Edit)*
3. Run the **Actions** workflow (or push to `main`) and add your manifest to Stremio:
   ```text
   https://babel-subs.<your-subdomain>.workers.dev/manifest.json
   ```

> **How first-time playback works:** Selecting an uncached track immediately shows a `"Translating..."` status cue (no player freeze) while translating in the background. Wait ~30s, then step to the next `Reload` track (`2/3` or `2/6` for long movies). Once cached in KV, every future play loads instantly as a single `✓ Ready` track.

---

## Quick Config

| Setting | Where | Default | Notes |
| :--- | :--- | :--- | :--- |
| `TARGET_LANG` | `wrangler.toml` | `"heb"` | `heb`, `ara`, `spa`, `fra`, `rus`, `deu`, `por`, `ita`, `tur`, or any ISO-639-2 code |
| `AI_MODEL` | `wrangler.toml` | `@cf/google/gemma-4-26b-a4b-it` | Any Cloudflare Workers AI text model |
| `SUBDL_API_KEY` | CF Secret *(optional)* | — | Free key from [SubDL](https://subdl.com) for `.zip` / season packs |
| `EXTERNAL_SUB_PROVIDER_URL` | CF Secret *(optional)* | — | Any Stremio subtitle addon URL (e.g., private Plexio) |

---

## Good to Know

- **First watch takes ~30s** (2–3 passes for 2,000+ cue movies); replays are instant from KV.
- **Personal quota:** Uses your own Cloudflare free tier (10k AI Neurons/day, 100k KV reads/day) — plenty for personal/household use.
- **Embedded MKV tracks:** Stremio doesn't expose embedded tracks to subtitle addons (hook up Plexio via `EXTERNAL_SUB_PROVIDER_URL` if you stream from Plex).

---

## Contributing

PRs welcome! Run checks locally (Node 22+):
```bash
npm install && npm run typecheck && npm test
```

## Credits & License

- **Author:** [@sdoolman](https://github.com/sdoolman)
- **Inspiration:** Big thanks to [`idk617866`](https://stremio-addons.net/users/idk617866) for the original `idk subs` concept.
- **Formatting Engine:** Ported from [Nikse's SubtitleEdit (`libse`)](https://github.com/SubtitleEdit/subtitleedit).

[MIT License](LICENSE)
