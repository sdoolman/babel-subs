/**
 * Portable, Fail-Safe External & Backup Subtitle Providers (`src/providers.ts`)
 */

import type { DebugSources, Env, StremioRequestContext, SubtitleCandidate } from "./types.ts";

interface ExternalStremioSubtitleItem {
  id?: string;
  lang?: string;
  url?: string;
  movieReleaseName?: string;
  subtitleFileName?: string;
  title?: string;
  releaseGroup?: string;
  releaseFormat?: string;
  g?: string | number;
  m?: string;
}

interface SubDlSubtitleItem {
  url?: string;
  release_name?: string;
  name?: string;
  hi?: boolean;
}

interface ZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  localHeaderOffset: number;
}

/**
 * Query configured external Stremio subtitle provider(s) (`EXTERNAL_SUB_PROVIDER_URL`) in parallel
 * with OpenSubtitles so local/Plexio sidecar & embedded tracks win with Exact Sync priority.
 */
export async function fetchExternalCandidates(
  reqContext: StremioRequestContext,
  env: Partial<Env> = {},
  debugSources: Partial<DebugSources> = {}
): Promise<SubtitleCandidate[]> {
  const externalRaw = (env?.EXTERNAL_SUB_PROVIDER_URL || "").trim();
  if (!externalRaw) return [];

  const urls = externalRaw
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
  if (urls.length === 0) return [];

  const results: SubtitleCandidate[] = [];
  await Promise.allSettled(
    urls.map((rawUrl) =>
      fetchExternalStremioProvider(rawUrl, reqContext).then((cands) => {
        results.push(...cands);
        debugSources.externalCount = (debugSources.externalCount || 0) + cands.length;
      })
    )
  );
  return results;
}

/**
 * Query fallback-only backup providers (SubDL + WatchSoMuch) when primary providers return 0 results.
 */
export async function fetchBackupCandidates(
  reqContext: StremioRequestContext,
  env: Partial<Env> = {},
  debugSources: Partial<DebugSources> = {}
): Promise<SubtitleCandidate[]> {
  const tasks: Array<Promise<void>> = [];
  const results: SubtitleCandidate[] = [];

  if (env?.SUBDL_API_KEY) {
    tasks.push(
      fetchSubDlProvider(reqContext, env).then((cands) => {
        results.push(...cands);
        debugSources.subdlCount = cands.length;
      })
    );
  }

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
export async function fetchExternalStremioProvider(
  rawBaseUrl: string,
  reqContext: StremioRequestContext
): Promise<SubtitleCandidate[]> {
  const { type, imdbId, kitsuId, season, episode, videoHash, videoSize, filename } = reqContext;
  if (!imdbId && !kitsuId) return [];

  try {
    const baseUrl = rawBaseUrl.replace(/\/manifest\.json$/i, "").replace(/\/+$/, "");

    const stremioId = imdbId
      ? season != null && episode != null
        ? `${imdbId}:${season}:${episode}`
        : imdbId
      : `kitsu:${kitsuId}${episode != null ? `:${episode}` : ""}`;

    const extraParts: string[] = [];
    if (videoHash) extraParts.push(`videoHash=${encodeURIComponent(videoHash)}`);
    if (videoSize) extraParts.push(`videoSize=${videoSize}`);
    if (filename) extraParts.push(`filename=${encodeURIComponent(filename)}`);
    const extraPath = extraParts.length ? `/${extraParts.join("&")}` : "";

    const url = `${baseUrl}/subtitles/${type}/${stremioId}${extraPath}.json`;
    const resp = await fetchWithTimeout(url, { Accept: "application/json" }, 4500);
    if (!resp.ok) return [];

    const data = (await resp.json()) as { subtitles?: ExternalStremioSubtitleItem[] };
    if (!data || !Array.isArray(data.subtitles)) return [];

    const parsedBase = new URL(baseUrl);
    const candidates: SubtitleCandidate[] = [];
    for (const s of data.subtitles) {
      const lang = String(s.lang || "").toLowerCase();
      if (!s.url || !(lang === "eng" || lang === "en" || lang.startsWith("eng"))) {
        continue;
      }

      let subUrl = String(s.url);
      if (parsedBase.protocol === "https:" && subUrl.startsWith(`http://${parsedBase.host}/`)) {
        subUrl = "https://" + subUrl.slice("http://".length);
      }

      const safeId = `ext-${shortHash(subUrl)}`;
      const releaseName =
        s.movieReleaseName || s.subtitleFileName || s.title || `${stremioId} (External)`;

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
        DirectUtf8Url: subUrl,
        ProviderLabel: "External",
      });
    }
    return candidates;
  } catch {
    return [];
  }
}

/**
 * Zero-key fallback adapter for WatchSoMuch (`watchsomuch.tv`).
 */
export async function fetchWatchSoMuchProvider(
  reqContext: StremioRequestContext
): Promise<SubtitleCandidate[]> {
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

    const rx =
      /href="(https?:\/\/[^"]+\.watchsomuch\.tv\/Subs\/([^"/?#]+-en\.srt)(?:\?[^"]*)?)"/gi;
    const seenSubIds = new Set<string>();
    const candidates: SubtitleCandidate[] = [];
    let match: RegExpExecArray | null;

    while ((match = rx.exec(html)) !== null) {
      const fullUrl = match[1].replace(/&amp;/g, "&");
      const filenamePart = match[2];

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
  } catch {
    return [];
  }
}

/**
 * Official SubDL API v1 adapter (uses server-side `env.SUBDL_API_KEY` secret; never leaks key in URLs).
 */
export async function fetchSubDlProvider(
  reqContext: StremioRequestContext,
  env: Partial<Env>
): Promise<SubtitleCandidate[]> {
  const { imdbId, season, episode } = reqContext;
  const apiKey = env?.SUBDL_API_KEY;
  if (!imdbId || !apiKey) return [];

  try {
    const params = new URLSearchParams({
      api_key: apiKey,
      imdb_id: imdbId,
      languages: "EN",
    });
    if (season != null) params.set("season_number", String(season));
    if (episode != null) params.set("episode_number", String(episode));

    const url = `https://api.subdl.com/api/v1/subtitles?${params.toString()}`;
    const resp = await fetchWithTimeout(url, { Accept: "application/json" }, 4500);
    if (!resp.ok) return [];

    const data = (await resp.json()) as { status?: boolean; subtitles?: SubDlSubtitleItem[] };
    if (!data?.status || !Array.isArray(data.subtitles)) return [];

    const candidates: SubtitleCandidate[] = [];
    for (const s of data.subtitles) {
      if (!s.url) continue;
      const cleanPath = String(s.url).split("?")[0];
      const downloadUrl = cleanPath.startsWith("http")
        ? cleanPath
        : `https://dl.subdl.com${cleanPath.startsWith("/") ? "" : "/"}${cleanPath}`;

      const releaseName = (s.release_name || s.name || imdbId)
        .replace(/\.(zip|srt)$/i, "")
        .trim();
      const epTag = season != null && episode != null ? `-s${season}e${episode}` : "";
      const subId = `subdl-${shortHash(cleanPath)}${epTag}`;

      candidates.push({
        IDSubtitleFile: subId,
        SubFileName: `${releaseName}.srt`,
        MovieReleaseName: releaseName,
        InfoReleaseGroup: "SubDL",
        SubTSGroup: subId,
        SubFormat: "srt",
        SubLanguageID: "eng",
        SubHearingImpaired: s.hi ? "1" : "0",
        MatchedBy: "subdl",
        DirectUtf8Url: downloadUrl,
        ProviderLabel: "SubDL",
      });

      if (candidates.length >= 6) break;
    }

    return candidates;
  } catch {
    return [];
  }
}

/**
 * Zero-dependency ZIP `.srt` extractor using Web `DecompressionStream("deflate-raw")`.
 */
export async function extractSrtFromZip(
  arrayBuffer: ArrayBuffer,
  season: number | null = null,
  episode: number | null = null
): Promise<string> {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);

  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive (missing EOCD).");
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  const entries: ZipEntry[] = [];
  let pos = cdOffset;
  const decoder = new TextDecoder("utf-8");

  for (let i = 0; i < totalEntries && pos + 46 <= bytes.length; i++) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const compressionMethod = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));

    if (/\.srt$/i.test(name) && !name.startsWith("__MACOSX/") && !name.includes("/._")) {
      entries.push({ name, compressionMethod, compressedSize, localHeaderOffset });
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }

  if (entries.length === 0) {
    throw new Error("ZIP archive contained no .srt subtitle files.");
  }

  let chosen = entries[0];
  if (entries.length > 1 && season != null && episode != null) {
    const sPad = String(season).padStart(2, "0");
    const ePad = String(episode).padStart(2, "0");
    const epRegex = new RegExp(
      `(?:s0?${season}e0?${episode}\\b|${season}x0?${episode}\\b|\\b${sPad}${ePad}\\b|episode\\s*0?${episode}\\b)`,
      "i"
    );
    const matched = entries.find((e) => epRegex.test(e.name));
    if (matched) chosen = matched;
  }

  const lh = chosen.localHeaderOffset;
  if (view.getUint32(lh, true) !== 0x04034b50) {
    throw new Error("Corrupt ZIP local file header.");
  }
  const lhNameLen = view.getUint16(lh + 26, true);
  const lhExtraLen = view.getUint16(lh + 28, true);
  const dataStart = lh + 30 + lhNameLen + lhExtraLen;
  const compressedData = bytes.subarray(dataStart, dataStart + chosen.compressedSize);

  if (chosen.compressionMethod === 0) {
    return new TextDecoder("utf-8").decode(compressedData);
  }
  if (chosen.compressionMethod === 8) {
    const ds = new DecompressionStream("deflate-raw");
    const stream = new Response(compressedData).body!.pipeThrough(ds);
    return await new Response(stream).text();
  }

  throw new Error(`Unsupported ZIP compression method: ${chosen.compressionMethod}`);
}

function shortHash(str: string): string {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

async function fetchWithTimeout(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 4000
): Promise<Response> {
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
