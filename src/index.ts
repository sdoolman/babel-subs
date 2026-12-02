/**
 * idk-subs v3.4 — Zero-Maintenance Cloudflare Worker Stremio Addon (`src/index.ts`)
 */

import {
  parseStremioRequest,
  findEnglishSubtitleOptions,
  downloadEnglishSrt,
} from "./sources.ts";
import { adaptSrtToHebrew } from "./translator.ts";
import { fixHebrewRtlPunctuation } from "./subedit.ts";
import { getLanguageProfile } from "./languages.ts";
import type {
  AdaptResult,
  Env,
  StremioRequestContext,
  SubtitleTokenPayload,
} from "./types.ts";

const ADDON_MANIFEST = {
  id: "community.hebrew-ai-subs.v3",
  version: "3.4.1",
  name: "idk subs AI",
  description:
    "AI-adapted Israeli Hebrew subtitles powered by Cloudflare Workers AI (Gemma 4 26B-A4B) & Nikse SubtitleEdit (libse).",
  types: ["movie", "series", "anime"],
  catalogs: [],
  resources: ["subtitles"],
  idPrefixes: ["tt", "kitsu"],
  behaviorHints: {
    configurable: false,
    configurationRequired: false,
  },
};

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

interface RecentRequestLog {
  ts: string;
  path: string;
  reqContext: StremioRequestContext;
  optionsCount: number;
  matched: Array<{
    fileId: string;
    syncType: string;
    releaseName: string;
    isExactMatch: boolean;
  }>;
}

const inFlightTranslations = new Map<string, Promise<AdaptResult>>();
const memorySrtCache = new Map<string, string>();
const recentRequests: RecentRequestLog[] = [];

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === "/" || path === "") {
        return jsonResponse({
          addon: ADDON_MANIFEST.name,
          version: ADDON_MANIFEST.version,
          manifest: `${url.origin}/manifest.json`,
          aiManifest: `${url.origin}/ai/manifest.json`,
          health: `${url.origin}/health`,
        });
      }

      if (path === "/health") {
        let kvRecent: RecentRequestLog[] = [];
        let kvKeys: string[] = [];
        if (env?.SUBS_KV) {
          try {
            const rawLog = await env.SUBS_KV.get("debug:recent_requests");
            if (rawLog) kvRecent = JSON.parse(rawLog) as RecentRequestLog[];
            const listRes = await env.SUBS_KV.list({ prefix: "srt:v3:" });
            kvKeys = (listRes?.keys || []).map((k) => k.name);
          } catch {
            // ignore KV debug read errors
          }
        }
        return jsonResponse({
          ok: true,
          version: ADDON_MANIFEST.version,
          model: env?.AI_MODEL || "@cf/google/gemma-4-26b-a4b-it",
          inFlightJobs: inFlightTranslations.size,
          memoryCachedFiles: memorySrtCache.size,
          kvCachedFiles: kvKeys,
          recentRequests: kvRecent.length ? kvRecent : recentRequests.slice(-15),
        });
      }

      if (path === "/manifest.json" || path === "/ai/manifest.json") {
        return jsonResponse(ADDON_MANIFEST, 200, {
          "Cache-Control": "public, max-age=86400",
        });
      }

      const subMatch = path.match(
        /^(?:\/ai)?\/subtitles\/([^/]+)\/([^/]+?)(?:\/([^/]+?))?\.json$/i
      );
      if (subMatch) {
        const [, type, rawId, rawExtra = ""] = subMatch;
        return await handleSubtitlesQuery(url, type, rawId, rawExtra, env, ctx);
      }

      const srtMatch = path.match(/^\/ai-sub\/([^/]+?)\.srt$/i);
      if (srtMatch) {
        const token = srtMatch[1];
        return await handleSrtDownload(url, token, env, ctx);
      }

      return jsonResponse({ error: "Not found" }, 404);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Internal Server Error";
      return jsonResponse({ error: msg }, 500, { "Cache-Control": "no-store" });
    }
  },
};

async function handleSubtitlesQuery(
  url: URL,
  type: string,
  rawId: string,
  rawExtra: string,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const reqContext = parseStremioRequest(type, rawId, rawExtra);
  const options = await findEnglishSubtitleOptions(reqContext, env, 1);

  const logEntry: RecentRequestLog = {
    ts: new Date().toISOString(),
    path: url.pathname,
    reqContext,
    optionsCount: options.length,
    matched: options.map((o) => ({
      fileId: o.fileId,
      syncType: o.syncType,
      releaseName: o.releaseName,
      isExactMatch: o.isExactMatch,
    })),
  };
  recentRequests.push(logEntry);
  if (recentRequests.length > 30) recentRequests.shift();

  if (env?.SUBS_KV && ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(
      (async () => {
        try {
          const existingRaw = await env.SUBS_KV!.get("debug:recent_requests");
          const list: RecentRequestLog[] = existingRaw
            ? (JSON.parse(existingRaw) as RecentRequestLog[])
            : [];
          list.push(logEntry);
          while (list.length > 25) list.shift();
          await env.SUBS_KV!.put("debug:recent_requests", JSON.stringify(list), {
            expirationTtl: 86400,
          });
        } catch {
          // ignore logging failures
        }
      })()
    );
  }

  if (options.length === 0) {
    return jsonResponse({ subtitles: [] }, 200, { "Cache-Control": "public, max-age=120" });
  }

  const best = options[0];
  const token = encodeSubtitleToken({
    fileId: best.fileId,
    downloadUrl: best.downloadUrl,
    fallbackGzUrl: best.fallbackGzUrl,
    releaseName: best.releaseName,
    season: reqContext.season,
    episode: reqContext.episode,
  });

  const langProfile = getLanguageProfile(env?.TARGET_LANG);
  const isCached = Boolean(await getCachedHebrewSrt(url.origin, best.fileId, env));
  const baseSrtUrl = `${url.origin}/ai-sub/${token}.srt`;

  const totalSteps = reqContext.type === "movie" ? 6 : 3;
  const subtitles = isCached
    ? [
        {
          id: `${langProfile.code}-ai-${best.fileId}`,
          url: baseSrtUrl,
          lang: langProfile.code,
          title: "✓ Ready",
        },
      ]
    : Array.from({ length: totalSteps }, (_, idx) => ({
        id:
          idx === 0
            ? `${langProfile.code}-ai-${best.fileId}`
            : `${langProfile.code}-ai-${best.fileId}-r${idx}`,
        url:
          idx === 0
            ? `${baseSrtUrl}?s=1&t=${totalSteps}`
            : `${baseSrtUrl}?reload=${idx}&s=${idx + 1}&t=${totalSteps}`,
        lang: langProfile.code,
        title:
          idx === 0 ? `Translate (1/${totalSteps})` : `Reload (${idx + 1}/${totalSteps})`,
      }));

  return jsonResponse({ subtitles }, 200, { "Cache-Control": "public, max-age=60" });
}

function buildStatusSrt(
  targetLang: string | undefined,
  progressPercent = 0,
  stepNum = 1,
  totalSteps = 0
): string {
  const profile = getLanguageProfile(targetLang);
  const stepBadge = totalSteps > 1 ? ` • ${stepNum}/${totalSteps}` : "";
  const rawText = profile.buildStatusText(progressPercent, stepBadge);
  const formatted = (profile.isRtl ? fixHebrewRtlPunctuation(rawText) : rawText).replace(
    /\n/g,
    "\r\n"
  );
  return `1\r\n00:00:00,000 --> 04:00:00,000\r\n${formatted}\r\n`;
}

async function handleSrtDownload(
  url: URL,
  token: string,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const sourceInfo = decodeSubtitleToken(token);
  if (!sourceInfo || !sourceInfo.fileId) {
    return new Response("Invalid subtitle token", {
      status: 400,
      headers: { ...CORS_HEADERS, "Cache-Control": "no-store" },
    });
  }

  try {
    const cachedSrt = await getCachedHebrewSrt(url.origin, sourceInfo.fileId, env);
    if (cachedSrt) {
      return new Response(cachedSrt, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/x-subrip; charset=utf-8",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      });
    }

    const { partialKeyId } = getSrtCacheKeys(sourceInfo.fileId, env);
    let partialProgress = 0;
    let existingTranslations: Record<string, string> | null = null;
    if (env?.SUBS_KV) {
      try {
        const rawPartial = await env.SUBS_KV.get(partialKeyId);
        if (rawPartial) {
          const parsed = JSON.parse(rawPartial) as {
            progressPercent?: number;
            translations?: Record<string, string>;
          };
          partialProgress = parsed.progressPercent || 0;
          existingTranslations = parsed.translations || null;
        }
      } catch {
        // ignore corrupt partial
      }
    }

    const reloadStep = parseInt(url.searchParams.get("reload") || "0", 10);
    const stepNum = parseInt(url.searchParams.get("s") || String(reloadStep + 1), 10);
    const totalSteps = parseInt(url.searchParams.get("t") || "0", 10);
    const isFinalStep = totalSteps > 0 ? stepNum >= totalSteps : reloadStep >= 3;

    const jobPromise = startBackgroundTranslation(
      url.origin,
      sourceInfo,
      env,
      ctx,
      existingTranslations
    );

    if (isFinalStep && existingTranslations) {
      const finished = await Promise.race([
        jobPromise.then((res) => res),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 14000)),
      ]);
      if (finished && finished.srt) {
        return new Response(finished.srt, {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/x-subrip; charset=utf-8",
            "Cache-Control": finished.isComplete
              ? "public, max-age=31536000, immutable"
              : "no-store, no-cache, must-revalidate",
          },
        });
      }
    }

    return new Response(buildStatusSrt(env?.TARGET_LANG, partialProgress, stepNum, totalSteps), {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        "Content-Type": "application/x-subrip; charset=utf-8",
        "Cache-Control": "no-store, no-cache, must-revalidate",
        Pragma: "no-cache",
        Expires: "0",
      },
    });
  } catch (err) {
    const details = err instanceof Error ? err.message : "Unknown error";
    return new Response(
      JSON.stringify({
        error: "AI subtitle adaptation failed",
        details,
      }),
      {
        status: 503,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store, no-cache, must-revalidate",
        },
      }
    );
  }
}

function getSrtCacheKeys(fileId: string, env: Env): { cacheKeyId: string; partialKeyId: string } {
  const lang = getLanguageProfile(env?.TARGET_LANG).code;
  // Preserve existing `srt:v3:<fileId>` keys for default Hebrew (`heb`) so cached KV entries stay warm
  const suffix = lang === "heb" ? fileId : `${lang}:${fileId}`;
  return {
    cacheKeyId: `srt:v3:${suffix}`,
    partialKeyId: `partial:v3:${suffix}`,
  };
}

async function getCachedHebrewSrt(
  origin: string,
  fileId: string,
  env: Env
): Promise<string | null> {
  const { cacheKeyId } = getSrtCacheKeys(fileId, env);

  if (memorySrtCache.has(cacheKeyId)) {
    return memorySrtCache.get(cacheKeyId) || null;
  }

  if (env?.SUBS_KV) {
    try {
      const kvHit = await env.SUBS_KV.get(cacheKeyId);
      if (kvHit) {
        memorySrtCache.set(cacheKeyId, kvHit);
        return kvHit;
      }
    } catch {
      // ignore KV error
    }
  }

  const edgeCacheUrl = `${origin}/__cache/${encodeURIComponent(cacheKeyId)}.srt`;
  const edgeCache = typeof caches !== "undefined" ? caches.default : null;
  if (edgeCache) {
    try {
      const cachedResp = await edgeCache.match(edgeCacheUrl);
      if (cachedResp && cachedResp.ok) {
        const text = await cachedResp.text();
        if (text) {
          memorySrtCache.set(cacheKeyId, text);
          return text;
        }
      }
    } catch {
      // ignore edge cache error
    }
  }

  return null;
}

function startBackgroundTranslation(
  origin: string,
  sourceInfo: SubtitleTokenPayload,
  env: Env,
  ctx: ExecutionContext,
  existingTranslations: Record<string, string> | null = null
): Promise<AdaptResult> {
  const { cacheKeyId, partialKeyId } = getSrtCacheKeys(sourceInfo.fileId, env);
  if (inFlightTranslations.has(cacheKeyId)) {
    return inFlightTranslations.get(cacheKeyId)!;
  }

  const edgeCacheUrl = `${origin}/__cache/${encodeURIComponent(cacheKeyId)}.srt`;
  const edgeCache = typeof caches !== "undefined" ? caches.default : null;

  const jobPromise = (async (): Promise<AdaptResult> => {
    try {
      const rawEnglishSrt = await downloadEnglishSrt(sourceInfo, env);
      const result = await adaptSrtToHebrew(rawEnglishSrt, env, {
        timeBudgetMs: 23000,
        existingTranslations,
      });

      if (result.isComplete && result.srt) {
        if (memorySrtCache.size > 50) {
          const oldestKey = memorySrtCache.keys().next().value;
          if (oldestKey) memorySrtCache.delete(oldestKey);
        }
        memorySrtCache.set(cacheKeyId, result.srt);

        await Promise.allSettled([
          env?.SUBS_KV
            ? env.SUBS_KV.put(cacheKeyId, result.srt, {
                expirationTtl: 60 * 60 * 24 * 90,
              })
            : Promise.resolve(),
          env?.SUBS_KV ? env.SUBS_KV.delete(partialKeyId) : Promise.resolve(),
          edgeCache
            ? edgeCache.put(
                edgeCacheUrl,
                new Response(result.srt, {
                  headers: {
                    "Content-Type": "application/x-subrip; charset=utf-8",
                    "Cache-Control": "public, max-age=31536000, immutable",
                  },
                })
              )
            : Promise.resolve(),
        ]);
      } else if (env?.SUBS_KV && result.uniqueTranslatedCount > 0) {
        await env.SUBS_KV.put(
          partialKeyId,
          JSON.stringify({
            progressPercent: result.progressPercent,
            translations: result.translatedMapObject,
          }),
          { expirationTtl: 3600 }
        );
      }

      return result;
    } finally {
      inFlightTranslations.delete(cacheKeyId);
    }
  })();

  inFlightTranslations.set(cacheKeyId, jobPromise);
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(jobPromise.catch(() => {}));
  }
  return jobPromise;
}

export function encodeSubtitleToken(payload: SubtitleTokenPayload): string {
  const json = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeSubtitleToken(token: string): SubtitleTokenPayload | null {
  try {
    const base64 = token.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "===".slice((base64.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return JSON.parse(new TextDecoder().decode(bytes)) as SubtitleTokenPayload;
  } catch {
    return null;
  }
}

function jsonResponse(
  obj: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}
