/**
 * Shared TypeScript interfaces for idk-subs Cloudflare Worker.
 */

export interface WorkersAIBinding {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

export interface Env {
  AI: WorkersAIBinding;
  SUBS_KV?: KVNamespace;
  AI_MODEL?: string;
  TARGET_LANG?: string;
  BATCH_SIZE?: string;
  MAX_CONCURRENT_BATCHES?: string;
  SINGLE_LINE_MAX_LENGTH?: string;
  MERGE_LINES_SHORTER_THAN?: string;
  STRICT_SYNC_ONLY?: string;
  OS_REST_BASE?: string;
  OS_STREMIO_BASE?: string;
  OS_UTF8_DL_BASE?: string;
  OS_USER_AGENT?: string;
  BACKUP_PROVIDERS?: string;
  EXTERNAL_SUB_PROVIDER_URL?: string;
  SUBDL_API_KEY?: string;
}

export interface DebugSources {
  restCount: number;
  v3Count: number;
  restStatus: number | string | null;
  v3Status: number | string | null;
  externalCount?: number;
  subdlCount?: number;
  watchsomuchCount?: number;
}

export interface StremioRequestContext {
  type: string;
  imdbId: string | null;
  kitsuId: string | null;
  season: number | null;
  episode: number | null;
  videoHash: string | null;
  videoSize: number | null;
  filename: string | null;
  debugSources?: DebugSources;
}

export interface ReleaseMetadata {
  raw: string;
  lower: string;
  tokens: string[];
  tokenSet: Set<string>;
  releaseGroup: string | null;
  formatClass: "bluray" | "web" | "hdtv" | "dvd" | null;
  service: string | null;
}

export interface SubtitleCandidate {
  IDSubtitleFile?: string | number;
  SubFileName?: string;
  subtitleFileName?: string;
  MovieReleaseName?: string;
  movieReleaseName?: string;
  InfoReleaseGroup?: string;
  releaseGroup?: string;
  releaseFormat?: string;
  SubAuthorComment?: string;
  SubTSGroup?: string | number | null;
  SubFormat?: string;
  SubLanguageID?: string;
  SubHearingImpaired?: string | number;
  SubAutoTranslation?: string;
  SubForeignPartsOnly?: string;
  SubFromTrusted?: string;
  UserRank?: string;
  SubDownloadsCnt?: string | number;
  MatchedBy?: string;
  MovieHash?: string;
  m?: string;
  DirectUtf8Url?: string | null;
  SubDownloadLink?: string | null;
  SeriesSeason?: string | number;
  SeriesEpisode?: string | number;
  ProviderLabel?: string;
}

export interface SubtitleOption {
  fileId: string;
  downloadUrl: string;
  fallbackGzUrl: string | null;
  releaseName: string;
  formatLabel: string;
  syncScore: number;
  isHashMatch: boolean;
  isExactMatch: boolean;
  syncType: string;
}

export interface SubtitleTokenPayload {
  fileId: string;
  downloadUrl: string;
  fallbackGzUrl: string | null;
  releaseName: string;
  season: number | null;
  episode: number | null;
}

export interface SrtCue {
  index: number;
  startTime: string;
  endTime: string;
  startMs: number;
  endMs: number;
  text: string;
}

export interface CleanedCue {
  id: number;
  startTime: string;
  endTime: string;
  startMs: number;
  endMs: number;
  englishText: string;
}

export interface AdaptOptions {
  model?: string;
  targetLang?: string;
  batchSize?: number | string;
  maxConcurrency?: number | string;
  singleLineMaxLength?: number | string;
  timeBudgetMs?: number;
  existingTranslations?: Record<string, string> | null;
}

export interface AdaptResult {
  srt: string;
  isComplete: boolean;
  progressPercent: number;
  translatedMapObject: Record<number, string>;
  translatedCuesCount: number;
  totalCuesCount: number;
  uniqueTranslatedCount: number;
  batchesCount: number;
}
