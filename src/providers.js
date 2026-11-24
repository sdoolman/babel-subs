/**
 * Portable, Fail-Safe Backup Subtitle Providers (`src/providers.js`)
 *
 * Only invoked as a fallback when primary OpenSubtitles returns 0 English candidates,
 * ensuring 0ms latency overhead on normal titles and full fault isolation (every provider
 * enforces a strict timeout and catches all errors, returning `[]` on failure).
 *
 * Supported providers:
 * 1. `EXTERNAL_SUB_PROVIDER_URL` (env var, comma-separated):
 *    Plug in ANY standard Stremio subtitle addon URL (e.g., your personalized SubDL
 *    `https://stremio.subdl.com/<config>/manifest.json`, SubSense, or a self-hosted
 *    Bazarr/Subliminal bridge). Automatically strips `/manifest.json` if included.
 * 2. `watchsomuch` (enabled via `BACKUP_PROVIDERS = "watchsomuch"`):
 *    Zero-API-key fallback querying `watchsomuch.tv` by IMDb ID + season/episode for
 *    raw UTF-8 `.srt` files (great for reality TV / shows missing from OpenSubtitles).
 */

/**
 * Query all configured backup providers in parallel.
 * Returns normalized candidate objects compatible with `src/sources.js`.
 */
export async function fetchBackupCandidates(reqContext, env = {}, debugSources = {}) {
  const tasks = [];
  const results = [];

  // 1. Generic external Stremio-protocol subtitle addon(s) via `EXTERNAL_SUB_PROVIDER_URL`
  const externalRaw = (env?.EXTERNAL_SUB_PROVIDER_URL || "").trim();
  if (externalRaw) {
    const urls = externalRaw
      .split(",")
      .map((u) => u.trim())
      .filter(Boolean);
    for (const rawUrl of urls) {
      tasks.push(
        fetchExternalStremioProvider(rawUrl, reqContext).then((cands) => {
          results.push(...cands);
          debugSources.externalCount = (debugSources.externalCount || 0) + cands.length;
        })
      );
    }
  }

  // 2. Built-in zero-key backup providers (toggled via `BACKUP_PROVIDERS`, default "watchsomuch")
  const enabledBackups = (env?.BACKUP_PROVIDERS ?? "watchsomuch")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (enabledBackups.includes("watchsomuch")) {
    tasks.push(
      fetchWatchSoMuchProvider(reqContext).then((cands) => {
        results.push(...cands);
        debugSources.watchsomuchCount = cands.length;
      })
    );
  }

  if (tasks.length === 0) return [];
  await Promise.allSettled(tasks);
  return results;
}

/**
 * Portable adapter for ANY standard Stremio subtitle addon (`/subtitles/:type/:id/:extra.json`).
 */
export async function fetchExternalStremioProvider(rawBaseUrl, reqContext) {
  const { type, imdbId, kitsuId, season, episode, videoHash, videoSize, filename } = reqContext;
  if (!imdbId && !kitsuId) return [];

  try {
    const baseUrl = rawBaseUrl
      .replace(/\/manifest\.json$/i, "")
      .replace(/\/+$/, "");

    const stremioId = imdbId
      ? season != null && episode != null
        ? `${imdbId}:${season}:${episode}`
        : imdbId
      : `kitsu:${kitsuId}${episode != null ? `:${episode}` : ""}`;

    const extraParts = [];
    if (videoHash) extraParts.push(`videoHash=${encodeURIComponent(videoHash)}`);
    if (videoSize) extraParts.push(`videoSize=${videoSize}`);
    if (filename) extraParts.push(`filename=${encodeURIComponent(filename)}`);
    const extraPath = extraParts.length ? `/${extraParts.join("&")}` : "";

    const url = `${baseUrl}/subtitles/${type}/${stremioId}${extraPath}.json`;
    const resp = await fetchWithTimeout(url, { Accept: "application/json" }, 4500);
    if (!resp.ok) return [];

    const data = await resp.json();
    if (!data || !Array.isArray(data.subtitles)) return [];

    const candidates = [];
    for (const s of data.subtitles) {
      const lang = String(s.lang || "").toLowerCase();
      if (!s.url || !(lang === "eng" || lang === "en" || lang.startsWith("eng"))) {
        continue;
      }

      const safeId = `ext-${shortHash(s.url)}`;
      const releaseName =
        s.movieReleaseName ||
        s.subtitleFileName ||
        s.title ||
        `${stremioId} (External)`;

      candidates.push({
        IDSubtitleFile: safeId,
        SubFileName: s.subtitleFileName || `${releaseName}.srt`,
        MovieReleaseName: releaseName,
        InfoReleaseGroup: s.releaseGroup || "",
        releaseFormat: s.releaseFormat || "",
        SubTSGroup: s.g || safeId,
        SubFormat: "srt",
        SubLanguageID: "eng",
        SubHearingImpaired: /[-.\s](?:HI|SDH)\b/i.test(releaseName) ? "1" : "0",
        MatchedBy: s.m === "h" ? "moviehash" : "external",
        DirectUtf8Url: s.url,
        ProviderLabel: "External",
      });
    }
    return candidates;
  } catch (_) {
    return [];
  }
}

/**
 * Zero-key fallback adapter for WatchSoMuch (`watchsomuch.tv`).
 * Queries by IMDb ID + season/episode and extracts direct UTF-8 `.srt` download links.
 */
export async function fetchWatchSoMuchProvider(reqContext) {
  const { imdbId, season, episode } = reqContext;
  if (!imdbId) return [];

  try {
    const numericImdb = imdbId.replace(/^tt0*/, "");
    let url = `https://watchsomuch.tv/Subs/?mid=${numericImdb}&l=en`;
    if (season != null && episode != null) {
      url += `&s=${season}&e=${episode}`;
    }

    const resp = await fetchWithTimeout(url, { Accept: "text/html,*/*" }, 3500);
    if (!resp.ok) return [];

    const html = await resp.text();
    if (!html) return [];

    // Extract unique English `.srt` URLs (e.g., https://a2.watchsomuch.tv/Subs/01694423-1945353-S16E07-en.srt?title=...)
    const rx = /href="(https?:\/\/[^"]+\.watchsomuch\.tv\/Subs\/([^"/?#]+-en\.srt)(?:\?[^"]*)?)"/gi;
    const seenSubIds = new Set();
    const candidates = [];
    let match;

    while ((match = rx.exec(html)) !== null) {
      const fullUrl = match[1].replace(/&amp;/g, "&");
      const filenamePart = match[2]; // e.g., 01694423-1945353-S16E07-en.srt

      // Deduplicate mirrors (a2.watchsomuch.tv vs b1.watchsomuch.tv point to the same subtitle ID)
      if (seenSubIds.has(filenamePart)) continue;
      seenSubIds.add(filenamePart);

      const titleMatch = fullUrl.match(/[?&]title=([^&]+)/i);
      const releaseName = titleMatch
        ? decodeURIComponent(titleMatch[1]).replace(/\.srt$/i, "")
        : filenamePart.replace(/\.srt$/i, "");

      const subId = `wsm-${filenamePart.replace(/[^a-zA-Z0-9_-]/g, "")}`;
      candidates.push({
        IDSubtitleFile: subId,
        SubFileName: `${releaseName}.srt`,
        MovieReleaseName: releaseName,
        InfoReleaseGroup: "WatchSoMuch",
        SubTSGroup: subId,
        SubFormat: "srt",
        SubLanguageID: "eng",
        SubHearingImpaired: "0",
        MatchedBy: "watchsomuch",
        DirectUtf8Url: fullUrl,
        ProviderLabel: "WatchSoMuch",
      });

      if (candidates.length >= 5) break;
    }

    return candidates;
  } catch (_) {
    return [];
  }
}

function shortHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

async function fetchWithTimeout(url, headers = {}, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0",
        ...headers,
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}
