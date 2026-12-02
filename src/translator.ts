/**
 * Content-Adaptive, Token-Miser Cloudflare Workers AI Subtitle Adaptation Pool (`src/translator.ts`)
 */

import {
  parseSrt,
  serializeSrt,
  cleanCueForTranslation,
  postProcessHebrewCue,
} from "./subedit.ts";
import { getLanguageProfile } from "./languages.ts";
import type { AdaptOptions, AdaptResult, CleanedCue, Env } from "./types.ts";

const DEFAULT_MODEL = "@cf/google/gemma-4-26b-a4b-it";

function buildSystemPrompt(targetLang?: string): string {
  const profile = getLanguageProfile(targetLang);
  return `Translate numbered English subtitle lines into ${profile.promptName}.
Rules:
1. Output ONLY: [ID] translated text (keep exact IDs, 1 line per ID).
2. Infer speaker/listener gender and tone from scene context; use idiomatic spoken phrasing.
3. If input has " // " (2 speakers), output "- speaker1 // - speaker2".`;
}

function hasTranslatableWords(text: string): boolean {
  return /[A-Za-z]/.test(text);
}

/**
 * Partition cues into content-adaptive scene batches snapped to natural scene breaks (>= 2.5s silence).
 */
export function partitionIntoSceneBatches<T extends { startMs?: number; endMs?: number }>(
  cues: T[],
  preferredBatchSize = 45,
  maxBatches = 35
): T[][] {
  if (cues.length === 0) return [];

  const adaptiveSize = Math.max(
    preferredBatchSize,
    Math.min(100, Math.ceil(cues.length / maxBatches))
  );

  const batches: T[][] = [];
  let i = 0;

  while (i < cues.length) {
    const remaining = cues.length - i;
    if (remaining <= adaptiveSize * 1.15) {
      batches.push(cues.slice(i));
      break;
    }

    const endIdx = i + adaptiveSize;
    const searchStart = Math.max(i + Math.floor(adaptiveSize * 0.75), endIdx - 12);
    const searchEnd = Math.min(cues.length - 1, endIdx + 8);

    let bestSplitIdx = endIdx;
    let maxGapMs = 0;

    for (let j = searchStart; j < searchEnd; j++) {
      const gap = (cues[j + 1]?.startMs || 0) - (cues[j]?.endMs || 0);
      if (gap >= 2500 && gap > maxGapMs) {
        maxGapMs = gap;
        bestSplitIdx = j + 1;
      }
    }

    batches.push(cues.slice(i, bestSplitIdx));
    i = bestSplitIdx;
  }

  return batches;
}

/**
 * Full end-to-end English SRT -> Adapted Israeli Hebrew SRT pipeline with resumable checkpoint support.
 */
export async function adaptSrtToHebrew(
  rawEnglishSrt: string,
  env: Partial<Env>,
  options: AdaptOptions = {}
): Promise<AdaptResult> {
  const model = options.model || env?.AI_MODEL || DEFAULT_MODEL;
  const targetLang = options.targetLang || env?.TARGET_LANG || "heb";
  const systemPrompt = buildSystemPrompt(targetLang);
  const preferredBatchSize = parseInt(String(options.batchSize || env?.BATCH_SIZE || "35"), 10);
  const maxConcurrency = parseInt(
    String(options.maxConcurrency || env?.MAX_CONCURRENT_BATCHES || "35"),
    10
  );
  const singleLineMaxLength = parseInt(
    String(options.singleLineMaxLength || env?.SINGLE_LINE_MAX_LENGTH || "42"),
    10
  );

  const rawCues = parseSrt(rawEnglishSrt);
  if (rawCues.length === 0) {
    throw new Error("Source English SRT contained no valid subtitle cues.");
  }

  const cleanedCues: CleanedCue[] = [];
  const uniqueCuesToTranslate: CleanedCue[] = [];
  const seenShortLines = new Map<string, number>();
  const duplicateToCanonicalId = new Map<number, number>();
  const passthroughMap = new Map<number, string>();

  for (const cue of rawCues) {
    const cleanedText = cleanCueForTranslation(cue.text);
    if (!cleanedText) continue;

    const id = cleanedCues.length + 1;
    const item: CleanedCue = {
      id,
      startTime: cue.startTime,
      endTime: cue.endTime,
      startMs: cue.startMs,
      endMs: cue.endMs,
      englishText: cleanedText,
    };
    cleanedCues.push(item);

    if (!hasTranslatableWords(cleanedText)) {
      passthroughMap.set(id, cleanedText);
      continue;
    }

    const normKey = cleanedText.toLowerCase().replace(/\s+/g, " ").trim();
    if (normKey.length <= 45 && seenShortLines.has(normKey)) {
      duplicateToCanonicalId.set(id, seenShortLines.get(normKey)!);
    } else {
      if (normKey.length <= 45) {
        seenShortLines.set(normKey, id);
      }
      uniqueCuesToTranslate.push(item);
    }
  }

  if (cleanedCues.length === 0) {
    throw new Error("All cues were empty after SubtitleEdit HI/SDH cleanup.");
  }

  const translatedMap = new Map<number, string>(passthroughMap);
  if (options.existingTranslations && typeof options.existingTranslations === "object") {
    for (const [k, v] of Object.entries(options.existingTranslations)) {
      if (v) translatedMap.set(Number(k), v);
    }
  }

  const pendingCues = uniqueCuesToTranslate.filter((c) => !translatedMap.has(c.id));

  const batchCap = Math.min(38, Math.max(25, preferredBatchSize));
  const allPendingBatches = partitionIntoSceneBatches(pendingCues, batchCap, 999);
  const batchesThisPass = allPendingBatches.slice(0, 35);

  const timeBudgetMs = options.timeBudgetMs || 24000;
  const startTimeMs = Date.now();
  let nextBatchIdx = 0;
  let completedBatches = 0;
  let deadlineReached = false;

  async function worker(): Promise<void> {
    while (nextBatchIdx < batchesThisPass.length && !deadlineReached) {
      if (Date.now() - startTimeMs > timeBudgetMs) {
        break;
      }
      const currentIdx = nextBatchIdx++;
      const batch = batchesThisPass[currentIdx];
      try {
        const batchTranslations = await translateBatchWithGemma(batch, env, model, systemPrompt);
        for (const [id, heb] of batchTranslations.entries()) {
          translatedMap.set(id, heb);
        }
        completedBatches++;
      } catch (err) {
        if (completedBatches === 0 && currentIdx === 0 && translatedMap.size === passthroughMap.size) {
          throw err;
        }
      }
    }
  }

  const workerCount = Math.min(Math.min(maxConcurrency, 30), Math.max(1, batchesThisPass.length));
  if (batchesThisPass.length > 0) {
    await Promise.race([
      Promise.all(Array.from({ length: workerCount }, () => worker())),
      new Promise<void>((resolve) =>
        setTimeout(() => {
          deadlineReached = true;
          resolve();
        }, timeBudgetMs)
      ),
    ]);
  }

  const translatedUniqueCount = uniqueCuesToTranslate.filter((c) => translatedMap.has(c.id)).length;
  const progressPercent =
    uniqueCuesToTranslate.length > 0
      ? Math.round((translatedUniqueCount / uniqueCuesToTranslate.length) * 100)
      : 100;

  const allBatchesAttempted =
    !deadlineReached && allPendingBatches.length <= batchesThisPass.length;
  const isComplete =
    (allBatchesAttempted && translatedUniqueCount > 0) ||
    (allPendingBatches.length <= batchesThisPass.length &&
      (completedBatches >= batchesThisPass.length || progressPercent >= 92));

  const finalCues: Array<{ startTime: string; endTime: string; text: string }> = [];
  for (const cue of cleanedCues) {
    const canonicalId = duplicateToCanonicalId.get(cue.id) || cue.id;
    const rawHeb = translatedMap.get(canonicalId);
    if (!rawHeb) continue;

    const restoredNewlines = rawHeb.includes(" // ")
      ? rawHeb
          .split(" // ")
          .map((part) => {
            const p = part.trim();
            return p.startsWith("-") ? `- ${p.replace(/^-\s*/, "")}` : `- ${p}`;
          })
          .join("\n")
      : rawHeb;

    const formattedHebrew = postProcessHebrewCue(restoredNewlines, singleLineMaxLength);
    if (!formattedHebrew) continue;

    finalCues.push({
      startTime: cue.startTime,
      endTime: cue.endTime,
      text: formattedHebrew,
    });
  }

  const translatedMapObject: Record<number, string> = {};
  for (const [id, heb] of translatedMap.entries()) {
    translatedMapObject[id] = heb;
  }

  return {
    srt: finalCues.length > 0 ? serializeSrt(finalCues) : "",
    isComplete,
    progressPercent,
    translatedMapObject,
    translatedCuesCount: finalCues.length,
    totalCuesCount: cleanedCues.length,
    uniqueTranslatedCount: translatedUniqueCount,
    batchesCount: batchesThisPass.length,
  };
}

interface WorkersAiResponseShape {
  response?: string;
  result?: {
    response?: string;
    choices?: Array<{ message?: { content?: string } }>;
  };
  choices?: Array<{ message?: { content?: string } }>;
}

async function translateBatchWithGemma(
  batch: CleanedCue[],
  env: Partial<Env>,
  model: string,
  systemPrompt: string
): Promise<Map<number, string>> {
  if (!env || !env.AI) {
    throw new Error("Cloudflare Workers AI binding (env.AI) is not configured.");
  }

  const promptLines = batch.map((cue) => {
    const singleLineEng = cue.englishText.replace(/\n/g, " // ");
    return `[${cue.id}] ${singleLineEng}`;
  });

  const userPrompt = promptLines.join("\n");
  const dynamicMaxTokens = Math.min(4096, Math.max(1024, batch.length * 28));

  const aiPayload: Record<string, unknown> = {
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    temperature: 0.2,
    max_tokens: dynamicMaxTokens,
  };
  if (model.includes("gemma-4")) {
    aiPayload.reasoning_effort = "none";
    aiPayload.chat_template_kwargs = { enable_thinking: false };
  }

  const response = (await env.AI.run(model, aiPayload)) as string | WorkersAiResponseShape;

  const rawOutput =
    typeof response === "string"
      ? response
      : response?.response ||
        response?.result?.response ||
        response?.choices?.[0]?.message?.content ||
        response?.result?.choices?.[0]?.message?.content ||
        "";

  return parseBatchOutput(rawOutput, batch);
}

/**
 * Parse `[ID] Hebrew text` lines returned by Gemma.
 */
export function parseBatchOutput(
  rawOutput: string,
  batch: Array<{ id: number }>
): Map<number, string> {
  const resultMap = new Map<number, string>();
  if (!rawOutput) return resultMap;

  const lines = rawOutput.split(/\r?\n/);
  let currentId: number | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const cleanedLine = line.replace(/^\*+|\*+$/g, "").trim();
    const match = cleanedLine.match(/^(?:\[(\d+)\]|(\d+)[.):])\s*(.+)$/);
    if (match) {
      const id = parseInt(match[1] || match[2], 10);
      const text = match[3].replace(/^\*+|\*+$/g, "").trim();
      currentId = id;
      resultMap.set(id, text);
    } else if (currentId !== null && resultMap.has(currentId)) {
      resultMap.set(currentId, `${resultMap.get(currentId)} // ${line}`);
    }
  }

  if (resultMap.size === 0) {
    const nonEmpty = lines.map((l) => l.trim()).filter(Boolean);
    if (nonEmpty.length === batch.length) {
      for (let i = 0; i < batch.length; i++) {
        resultMap.set(batch[i].id, nonEmpty[i]);
      }
    }
  }

  return resultMap;
}
