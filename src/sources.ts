/**
 * Source English Subtitle Discovery & Best-Match Selection (`src/sources.ts`)
 */

import {
  fetchExternalCandidates,
  fetchBackupCandidates,
  extractSrtFromZip,
} from "./providers.ts";
import type {
  DebugSources,
  Env,
  ReleaseMetadata,
  StremioRequestContext,
  SubtitleCandidate,
  SubtitleOption,
  SubtitleTokenPayload,
} from "./types.ts";

const DEFAULT_USER_AGENT = "trailerrs";
const DEFAULT_OS_REST_BASE = "https://rest.opensubtitles.org";
const DEFAULT_OS_STREMIO_BASE = "https://opensubtitles-v3.strem.io";
const DEFAULT_OS_UTF8_DL_BASE =
  "https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file";

const SERVICE_TOKENS: string[] = [
  "amzn",
  "nf",
  "atvp",
  "dsnp",
  "hmax",
  "max",
  "pcok",
  "pmtp",
  "hulu",
  "bbc",
  "itvx",
  "cr",
  "crunchyroll",
  "bglobal",
];

const RELEASE_GROUP_ALIASES: Record<string, string> = {
  yify: "yify",
  yts: "yify",
  "yts.mx": "yify",
  "yts.lt": "yify",
  "yts.am": "yify",
  "yts.ag": "yify",
};

interface ReleaseFamilyDescriptor {
  familyKey: string;
  formatBucket: string;
  formatClass: string;
  formatLabel: string;
  group: string | null;
  cleanReleaseName: string;
}

interface ScoredCandidate {
  cand: SubtitleCandidate;
  exactSyncScore: number;
  familyRankScore: number;
  desc: ReleaseFamilyDescriptor;
}

interface OsV3SubtitleItem {
  id?: string;
  lang?: string;
  url?: string;
  subtitleFileName?: string;
  movieReleaseName?: string;
  releaseGroup?: string;
  releaseFormat?: string;
  g?: string | number;
  m?: string;
}

function canonicalizeGroup(group: string | null | undefined): string | null {
  if (!group) return null;
  const lower = group.toLowerCase().trim();
  return RELEASE_GROUP_ALIASES[lower] || lower;
}

/**
 * Normalize a filename/release string into lowercase tokens and extract release group & format metadata.
 */
export function parseReleaseMetadata(filename: string | null | undefined): ReleaseMetadata | null {
  if (!filename) return null;

  const withoutExt = filename
    .replace(/\.(mkv|mp4|avi|mov|webm|srt|sub|ass|vtt)$/i, "")
    .replace(
      /\[(?:eztv[^\]]*|tgx|rartv|ettv|torrentgalaxy[^\]]*|yts\.[a-z]+|www\.[^\]]+)\]/gi,
      (match) => (/yts/i.test(match) ? "-YTS" : "")
    )
    .trim();

  const lower = withoutExt.toLowerCase();
  const tokens = lower.split(/[\s._\-[\]()]+/).filter(Boolean);
  const tokenSet = new Set(tokens);

  const NON_GROUP_TOKENS = new Set([
    "dl", "rip", "web", "webdl", "webrip", "bluray", "bdrip", "brrip", "remux", "hdtv", "dvdrip", "dvd",
    "264", "265", "x264", "x265", "h264", "h265", "hevc", "avc", "xvid", "divx", "av1",
    "aac", "ac3", "ddp5", "dd5", "dts", "atmos", "truehd", "flac", "mp3", "opus",
    "1080p", "720p", "2160p", "480p", "4k", "uhd", "hdr", "hdr10", "dv", "10bit", "8bit",
    "proper", "repack", "extended", "unrated", "directors", "cut", "remastered", "multi", "dual",
    "eng", "en", "heb", "he", "hi", "sdh", "sub", "subs", "srt", "1", "5", "7", "2", "0",
  ]);

  let releaseGroup: string | null = null;
  const cleanedForGroup = withoutExt.replace(/[)\]]+$/, "").trim();
  const groupMatch = cleanedForGroup.match(/-\s*([A-Za-z0-9]+)$/);
  if (groupMatch) {
    const candidate = groupMatch[1].toLowerCase();
    if (!NON_GROUP_TOKENS.has(candidate)) {
      releaseGroup = canonicalizeGroup(candidate);
    }
  } else if (tokens.length >= 4) {
    const hasTechToken = tokens.some((t) =>
      [
        "1080p", "720p", "2160p", "480p", "x264", "x265", "h264", "h265",
        "hevc", "xvid", "bluray", "brrip", "bdrip", "webrip", "webdl", "hdtv", "dvdrip",
      ].includes(t)
    );
    const lastToken = tokens[tokens.length - 1];
    if (
      hasTechToken &&
      lastToken.length >= 2 &&
      !/^\d+$/.test(lastToken) &&
      !NON_GROUP_TOKENS.has(lastToken)
    ) {
      releaseGroup = canonicalizeGroup(lastToken);
    }
  }

  if (!releaseGroup && (tokenSet.has("yify") || tokenSet.has("yts"))) {
    releaseGroup = "yify";
  }

  let formatClass: ReleaseMetadata["formatClass"] = null;
  if (tokenSet.has("bluray") || tokenSet.has("bdrip") || tokenSet.has("brrip") || tokenSet.has("remux")) {
    formatClass = "bluray";
  } else if (
    lower.includes("web-dl") ||
    tokenSet.has("webdl") ||
    tokenSet.has("webrip") ||
    tokenSet.has("web")
  ) {
    formatClass = "web";
  } else if (tokenSet.has("hdtv") || tokenSet.has("pdtv") || tokenSet.has("dsr")) {
    formatClass = "hdtv";
  } else if (tokenSet.has("dvdrip") || tokenSet.has("dvd")) {
    formatClass = "dvd";
  }

  const service = SERVICE_TOKENS.find((s) => tokenSet.has(s)) || null;

  return {
    raw: withoutExt,
    lower,
    tokens,
    tokenSet,
    releaseGroup,
    formatClass,
    service,
  };
}

/**
 * Strict sync verification between the playing video (`videoHash`, `filename`)
 * and a candidate English subtitle.
 */
export function scoreSubtitleSync(
  candidate: SubtitleCandidate,
  videoContext: { videoHash: string | null; videoSize?: number | null; filename: string | null }
): number {
  if (candidate.SubAutoTranslation === "1" || candidate.SubForeignPartsOnly === "1") {
    return 0;
  }

  const { videoHash, filename } = videoContext;
  const reqMeta = parseReleaseMetadata(filename);

  const matchedByHex =
    candidate.MatchedBy === "moviehash" ||
    Boolean(
      videoHash &&
        candidate.MovieHash &&
        candidate.MovieHash !== "0" &&
        candidate.MovieHash.toLowerCase() === videoHash.toLowerCase()
    ) ||
    candidate.m === "h";

  let syncScore = 0;

  if (matchedByHex) {
    syncScore = 1000;
  } else if (reqMeta) {
    const subFile = candidate.SubFileName || candidate.subtitleFileName || "";
    const movieRel = candidate.MovieReleaseName || candidate.movieReleaseName || "";
    const authorComment = (candidate.SubAuthorComment || "").toLowerCase();
    const subMeta = parseReleaseMetadata(movieRel || subFile);
    const subFileMeta = parseReleaseMetadata(subFile);

    const rawCandGroup = (
      candidate.InfoReleaseGroup ||
      candidate.releaseGroup ||
      subMeta?.releaseGroup ||
      subFileMeta?.releaseGroup ||
      ""
    )
      .replace(/\[[^\]]*\]/g, "")
      .replace(/-(?:sdh|hi)$/i, "")
      .toLowerCase();
    const candGroup = canonicalizeGroup(rawCandGroup);

    const candFormat = subMeta?.formatClass || subFileMeta?.formatClass || null;
    const candService = subMeta?.service || subFileMeta?.service || null;

    const commentHasExactFilename =
      reqMeta.lower.length >= 8 && authorComment.includes(reqMeta.lower);
    const commentHasReleaseGroup = Boolean(
      reqMeta.releaseGroup &&
        reqMeta.releaseGroup.length >= 3 &&
        new RegExp(`[-.\\s]${reqMeta.releaseGroup}\\b`, "i").test(authorComment)
    );

    if (
      (subMeta && subMeta.lower === reqMeta.lower) ||
      (subFileMeta && subFileMeta.lower.startsWith(reqMeta.lower)) ||
      commentHasExactFilename
    ) {
      syncScore = 500;
    } else if (
      reqMeta.releaseGroup &&
      (commentHasReleaseGroup ||
        (((candGroup && reqMeta.releaseGroup === candGroup) ||
          subMeta?.tokenSet.has(reqMeta.releaseGroup) ||
          subFileMeta?.tokenSet.has(reqMeta.releaseGroup)) &&
          (!reqMeta.formatClass || !candFormat || reqMeta.formatClass === candFormat)))
    ) {
      syncScore = 350;
    } else if (
      reqMeta.service &&
      candService &&
      reqMeta.service === candService &&
      reqMeta.formatClass === "web" &&
      candFormat === "web"
    ) {
      syncScore = 220;
    }
  }

  if (syncScore === 0) {
    return 0;
  }

  return syncScore + computeQualityBonus(candidate);
}

function computeQualityBonus(candidate: SubtitleCandidate): number {
  let bonus = 0;
  const isHi = candidate.SubHearingImpaired === "1" || candidate.SubHearingImpaired === 1;
  if (!isHi) bonus += 40;
  if (candidate.SubFromTrusted === "1" || candidate.UserRank === "trusted") bonus += 15;
  const downloads = parseInt(String(candidate.SubDownloadsCnt || "0"), 10);
  if (downloads > 0) {
    bonus += Math.min(20, Math.log10(downloads + 1) * 4);
  }
  return bonus;
}

function getReleaseFamilyDescriptor(cand: SubtitleCandidate): ReleaseFamilyDescriptor {
  const subFile = cand.SubFileName || cand.subtitleFileName || "";
  const movieRel = cand.MovieReleaseName || cand.movieReleaseName || "";
  const meta = parseReleaseMetadata(movieRel || subFile) || parseReleaseMetadata(subFile);

  const formatClass =
    meta?.formatClass ||
    (cand.releaseFormat ? cand.releaseFormat.toLowerCase().replace("web-dl", "web") : null) ||
    "standard";
  const service = meta?.service ? meta.service.toUpperCase() : null;
  const group =
    (cand.InfoReleaseGroup || cand.releaseGroup || meta?.releaseGroup || "")
      .replace(/-(?:sdh|hi)$/i, "")
      .trim() || null;

  const formatLabel =
    formatClass === "bluray"
      ? "BluRay"
      : formatClass === "web"
        ? service
          ? `${service} WEB-DL`
          : "WEB-DL"
        : formatClass === "dvd"
          ? "DVDRip"
          : formatClass === "hdtv"
            ? "HDTV"
            : "Standard";

  const tsGroup = cand.SubTSGroup ? `ts${cand.SubTSGroup}` : null;
  const familyKey = `${formatClass}:${service || ""}:${tsGroup || (group ? group.toLowerCase() : "generic")}`;
  const formatBucket = `${formatClass}:${service || ""}`;

  const cleanReleaseName = (movieRel || subFile || String(cand.IDSubtitleFile || ""))
    .replace(/\.(srt|sub)$/i, "")
    .trim();

  return {
    familyKey,
    formatBucket,
    formatClass,
    formatLabel,
    group,
    cleanReleaseName,
  };
}

/**
 * Parse Stremio's `id` and `extra` parameters.
 */
export function parseStremioRequest(
  type: string,
  rawId: string,
  rawExtra = ""
): StremioRequestContext {
  const decodedId = decodeURIComponent(rawId || "").replace(/\.json$/i, "");
  const parts = decodedId.split(":");

  let imdbId: string | null = null;
  let kitsuId: string | null = null;
  let season: number | null = null;
  let episode: number | null = null;

  if (parts[0].startsWith("tt")) {
    imdbId = parts[0];
    if (parts.length >= 3) {
      season = parseInt(parts[1], 10);
      episode = parseInt(parts[2], 10);
    }
  } else if (parts[0] === "kitsu" && parts.length >= 2) {
    kitsuId = parts[1];
    episode = parts[2] ? parseInt(parts[2], 10) : 1;
  }

  const extraParams = new URLSearchParams(
    decodeURIComponent(rawExtra || "").replace(/\.json$/i, "")
  );
  const videoHash = extraParams.get("videoHash") || null;
  const videoSizeRaw = extraParams.get("videoSize");
  const videoSize = videoSizeRaw ? parseInt(videoSizeRaw, 10) : null;
  const filename = extraParams.get("filename") || null;

  return {
    type,
    imdbId,
    kitsuId,
    season,
    episode,
    videoHash,
    videoSize,
    filename,
  };
}

/**
 * Query OpenSubtitles + parallel external provider (e.g. Plexio) + fallback backup providers
 * (SubDL / WatchSoMuch) and return up to `maxOptions` best-matched English subtitle options.
 */
export async function findEnglishSubtitleOptions(
  reqContext: StremioRequestContext,
  env: Partial<Env> = {},
  maxOptions = 3
): Promise<SubtitleOption[]> {
  const { imdbId, season, episode, videoHash, videoSize, filename } = reqContext;

  const osRestBase = (env?.OS_REST_BASE || DEFAULT_OS_REST_BASE).replace(/\/+$/, "");
  const osStremioBase = (env?.OS_STREMIO_BASE || DEFAULT_OS_STREMIO_BASE).replace(/\/+$/, "");
  const osUtf8DlBase = (env?.OS_UTF8_DL_BASE || DEFAULT_OS_UTF8_DL_BASE).replace(/\/+$/, "");
  const userAgent = env?.OS_USER_AGENT || DEFAULT_USER_AGENT;

  const candidates: SubtitleCandidate[] = [];
  const debugSources: DebugSources = {
    restCount: 0,
    v3Count: 0,
    restStatus: null,
    v3Status: null,
  };
  const searchTasks: Array<Promise<void>> = [];

  // 1. OpenSubtitles REST API by exact `moviehash` + `moviebytesize`
  if (videoHash) {
    const hashUrl =
      `${osRestBase}/search/` +
      (videoSize ? `moviebytesize-${videoSize}/` : "") +
      `moviehash-${videoHash.toLowerCase()}/sublanguageid-eng`;

    searchTasks.push(
      fetchJsonWithTimeout<SubtitleCandidate[]>(hashUrl, { "X-User-Agent": userAgent }, 4500).then(
        (res) => {
          if (Array.isArray(res?.data)) {
            candidates.push(...res.data);
            debugSources.restCount += res.data.length;
          }
          debugSources.restStatus = res?.status ?? null;
        }
      )
    );
  }

  // 2. OpenSubtitles REST API by IMDb ID (+ season/episode)
  if (imdbId) {
    const numericImdb = imdbId.replace(/^tt0*/, "");
    let imdbUrl = `${osRestBase}/search/`;
    if (episode != null) imdbUrl += `episode-${episode}/`;
    imdbUrl += `imdbid-${numericImdb}/`;
    if (season != null) imdbUrl += `season-${season}/`;
    imdbUrl += `sublanguageid-eng`;

    searchTasks.push(
      fetchJsonWithTimeout<SubtitleCandidate[]>(imdbUrl, { "X-User-Agent": userAgent }, 4500).then(
        (res) => {
          if (Array.isArray(res?.data)) {
            candidates.push(...res.data);
            debugSources.restCount += res.data.length;
          }
          debugSources.restStatus = res?.status ?? null;
        }
      )
    );
  }

  // 3. Stremio's native OpenSubtitles v3 mirror in parallel
  if (imdbId) {
    const stremioId = season != null && episode != null ? `${imdbId}:${season}:${episode}` : imdbId;
    const extraPath = videoHash
      ? `/videoHash=${encodeURIComponent(videoHash)}${videoSize ? `&videoSize=${videoSize}` : ""}`
      : "";
    const osV3Url = `${osStremioBase}/subtitles/${reqContext.type}/${stremioId}${extraPath}.json`;

    searchTasks.push(
      fetchJsonWithTimeout<{ subtitles?: OsV3SubtitleItem[] }>(osV3Url, {}, 4000).then((res) => {
        debugSources.v3Status = res?.status ?? null;
        const data = res?.data;
        if (data && Array.isArray(data.subtitles)) {
          for (const s of data.subtitles) {
            if (s.lang === "eng" && s.url) {
              const fileIdMatch = s.url.match(/\/file\/(\d+)/);
              candidates.push({
                IDSubtitleFile: fileIdMatch ? fileIdMatch[1] : s.id,
                SubFileName: s.subtitleFileName || "",
                MovieReleaseName: s.movieReleaseName || "",
                InfoReleaseGroup: s.releaseGroup || "",
                releaseFormat: s.releaseFormat || "",
                SubTSGroup: s.g || null,
                SubFormat: "srt",
                SubLanguageID: "eng",
                SubHearingImpaired:
                  s.subtitleFileName && /[-.](?:HI|SDH)\b/i.test(s.subtitleFileName) ? "1" : "0",
                MatchedBy: s.m === "h" ? "moviehash" : "imdbid",
                DirectUtf8Url: s.url,
              });
              debugSources.v3Count++;
            }
          }
        }
      })
    );
  }

  // 3b. Configured EXTERNAL_SUB_PROVIDER_URL (e.g., Plexio) in parallel with OpenSubtitles
  if (env?.EXTERNAL_SUB_PROVIDER_URL) {
    searchTasks.push(
      fetchExternalCandidates(reqContext, env, debugSources).then((cands) => {
        if (cands.length > 0) {
          candidates.push(...cands);
        }
      })
    );
  }

  await Promise.allSettled(searchTasks);

  // 4. Fallback-only backup providers (SubDL + WatchSoMuch) when primary returned 0 results
  if (candidates.length === 0) {
    const backupCands = await fetchBackupCandidates(reqContext, env, debugSources);
    if (backupCands.length > 0) {
      candidates.push(...backupCands);
    }
  }

  reqContext.debugSources = debugSources;

  if (candidates.length === 0) return [];

  const byFileId = new Map<string, SubtitleCandidate>();
  for (const cand of candidates) {
    const fileId = String(cand.IDSubtitleFile || "");
    if (!fileId) continue;
    const existing = byFileId.get(fileId);
    if (!existing) {
      byFileId.set(fileId, { ...cand });
    } else {
      byFileId.set(fileId, {
        ...cand,
        ...existing,
        SubAuthorComment: existing.SubAuthorComment || cand.SubAuthorComment || "",
        DirectUtf8Url: existing.DirectUtf8Url || cand.DirectUtf8Url || null,
        SubTSGroup: existing.SubTSGroup || cand.SubTSGroup || null,
        releaseFormat: existing.releaseFormat || cand.releaseFormat || "",
      });
    }
  }

  const reqMeta = parseReleaseMetadata(filename);
  const scoredCandidates: ScoredCandidate[] = [];

  for (const [, cand] of byFileId.entries()) {
    if (cand.SubFormat && cand.SubFormat.toLowerCase() !== "srt") continue;
    if (cand.SubAutoTranslation === "1" || cand.SubForeignPartsOnly === "1") continue;

    if (season != null && cand.SeriesSeason && String(cand.SeriesSeason) !== "0") {
      if (parseInt(String(cand.SeriesSeason), 10) !== season) continue;
    }
    if (episode != null && cand.SeriesEpisode && String(cand.SeriesEpisode) !== "0") {
      if (parseInt(String(cand.SeriesEpisode), 10) !== episode) continue;
    }

    const exactSyncScore = scoreSubtitleSync(cand, { videoHash, videoSize, filename });
    const desc = getReleaseFamilyDescriptor(cand);

    let familyRankScore = computeQualityBonus(cand);
    if (desc.formatClass !== "standard") familyRankScore += 25;
    if (desc.group) familyRankScore += 15;
    if (reqMeta?.formatClass && desc.formatClass === reqMeta.formatClass) {
      familyRankScore += 30;
    }

    scoredCandidates.push({
      cand,
      exactSyncScore,
      familyRankScore,
      desc,
    });
  }

  if (scoredCandidates.length === 0) return [];

  scoredCandidates.sort((a, b) => {
    if (b.exactSyncScore !== a.exactSyncScore) return b.exactSyncScore - a.exactSyncScore;
    return b.familyRankScore - a.familyRankScore;
  });

  const selected: SubtitleOption[] = [];
  const usedFamilyKeys = new Set<string>();
  const usedFormatBuckets = new Set<string>();
  const usedReleaseNames = new Set<string>();

  if (scoredCandidates[0].exactSyncScore >= 200) {
    const top = scoredCandidates[0];
    selected.push(buildOptionOutput(top, osUtf8DlBase, true));
    usedFamilyKeys.add(top.desc.familyKey);
    usedFormatBuckets.add(top.desc.formatBucket);
    usedReleaseNames.add(top.desc.cleanReleaseName.toLowerCase());
  }

  for (const item of scoredCandidates) {
    if (selected.length >= maxOptions) break;
    const relKey = item.desc.cleanReleaseName.toLowerCase();
    if (usedFormatBuckets.has(item.desc.formatBucket) || usedReleaseNames.has(relKey)) continue;

    selected.push(buildOptionOutput(item, osUtf8DlBase, item.exactSyncScore >= 200));
    usedFamilyKeys.add(item.desc.familyKey);
    usedFormatBuckets.add(item.desc.formatBucket);
    usedReleaseNames.add(relKey);
  }

  for (const item of scoredCandidates) {
    if (selected.length >= maxOptions) break;
    const relKey = item.desc.cleanReleaseName.toLowerCase();
    if (usedFamilyKeys.has(item.desc.familyKey) || usedReleaseNames.has(relKey)) continue;

    selected.push(buildOptionOutput(item, osUtf8DlBase, item.exactSyncScore >= 200));
    usedFamilyKeys.add(item.desc.familyKey);
    usedReleaseNames.add(relKey);
  }

  return selected;
}

export async function findSyncedEnglishSubtitle(
  reqContext: StremioRequestContext,
  strictSyncOnly = true,
  env: Partial<Env> = {}
): Promise<SubtitleOption | null> {
  const options = await findEnglishSubtitleOptions(reqContext, env, 3);
  if (options.length === 0) return null;
  if (strictSyncOnly && !options[0].isExactMatch) return null;
  return options[0];
}

function buildOptionOutput(
  item: ScoredCandidate,
  osUtf8DlBase: string,
  isExactMatch: boolean
): SubtitleOption {
  const { cand, exactSyncScore, familyRankScore, desc } = item;
  const fileId = String(cand.IDSubtitleFile || "");
  const utf8DownloadUrl = cand.DirectUtf8Url || `${osUtf8DlBase}/${fileId}`;
  const isHashMatch = exactSyncScore >= 1000;

  let syncType: string;
  if (isHashMatch) {
    syncType = `★ Exact Hash • ${desc.formatLabel}`;
  } else if (isExactMatch) {
    syncType = `★ Synced • ${desc.formatLabel}${desc.group ? ` (${desc.group})` : ""}`;
  } else {
    syncType = `${desc.formatLabel}${desc.group ? ` • ${desc.group}` : ""}`;
  }

  return {
    fileId,
    downloadUrl: utf8DownloadUrl,
    fallbackGzUrl: cand.SubDownloadLink || null,
    releaseName: desc.cleanReleaseName,
    formatLabel: desc.formatLabel,
    syncScore: exactSyncScore || familyRankScore,
    isHashMatch,
    isExactMatch,
    syncType,
  };
}

/**
 * Download the raw English `.srt` text from the resolved source (supports raw SRT, `.zip` season packs, and `.gz`).
 */
export async function downloadEnglishSrt(
  sourceInfo: SubtitleTokenPayload,
  env: Partial<Env> = {}
): Promise<string> {
  const userAgent = env?.OS_USER_AGENT || DEFAULT_USER_AGENT;

  try {
    let dlUrl = sourceInfo.downloadUrl;
    if (
      dlUrl &&
      dlUrl.includes("dl.subdl.com") &&
      env?.SUBDL_API_KEY &&
      !dlUrl.includes("api_key=")
    ) {
      dlUrl += (dlUrl.includes("?") ? "&" : "?") + `api_key=${encodeURIComponent(env.SUBDL_API_KEY)}`;
    }

    const resp = await fetchWithTimeout(dlUrl, {}, 7000);
    if (resp.ok) {
      const contentType = (resp.headers.get("content-type") || "").toLowerCase();
      if (contentType.includes("zip") || /\.zip(?:\?|$)/i.test(dlUrl)) {
        const buf = await resp.arrayBuffer();
        const text = await extractSrtFromZip(buf, sourceInfo.season, sourceInfo.episode);
        if (text && text.includes("-->")) {
          return text;
        }
      } else {
        const text = await resp.text();
        if (text && text.includes("-->")) {
          return text;
        }
      }
    }
  } catch {
    // Fallback below
  }

  if (sourceInfo.fallbackGzUrl) {
    const resp = await fetchWithTimeout(
      sourceInfo.fallbackGzUrl,
      { "X-User-Agent": userAgent },
      6000
    );
    if (resp.ok && resp.body) {
      const ds = new DecompressionStream("gzip");
      const decompressedStream = resp.body.pipeThrough(ds);
      const text = await new Response(decompressedStream).text();
      if (text && text.includes("-->")) {
        return text;
      }
    }
  }

  throw new Error(`Failed to download English subtitle file ${sourceInfo.fileId}`);
}

async function fetchWithTimeout(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 5000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      headers: {
        Accept: "application/json, text/plain, */*",
        "User-Agent": "Mozilla/5.0",
        ...headers,
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJsonWithTimeout<T>(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 5000
): Promise<{ status: number | string; data: T | null }> {
  try {
    const resp = await fetchWithTimeout(url, headers, timeoutMs);
    if (!resp.ok) return { status: resp.status, data: null };
    return { status: resp.status, data: (await resp.json()) as T };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "error";
    return { status: msg, data: null };
  }
}
