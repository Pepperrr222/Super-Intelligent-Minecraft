import { z } from 'zod';
import { normalizeDimension } from './goal-verification.js';

export const MAX_LANDMARKS = 32;
export const MAX_PREFERENCES = 32;
export const MAX_LESSONS = 48;
export const MAX_EPISODES = 64;
/** Repeated automatic episodes with the same summary inside this window are collapsed. */
export const AUTO_EPISODE_DEDUPE_WINDOW_MS = 60_000;

const labelText = z.string().trim().min(1).max(60);
const noteText = z.string().trim().min(1).max(200);
const prefValueText = z.string().trim().min(1).max(300);
const ownerText = z.string().trim().min(1).max(64);
const dimensionText = z.string().trim().min(1).max(100);
const lessonSituationText = z.string().trim().min(1).max(160);
const lessonBodyText = z.string().trim().min(1).max(280);
const episodeSummaryText = z.string().trim().min(1).max(240);
const memoryIdText = z.string().trim().min(1).max(64);
const memoryTagSchema = z.string().trim().min(1).max(40);
const memoryTagsSchema = z.array(memoryTagSchema).max(8);
const lessonSourceSchema = z.enum(['player', 'model', 'auto']);
const episodeOutcomeSchema = z.enum(['completed', 'failed', 'cancelled', 'paused', 'discovery', 'death', 'note']);
const blockCoordinate = z.number().int().min(-30_000_000).max(30_000_000);
const blockY = z.number().int().min(-2048).max(2048);

export const landmarkPositionSchema = z.object({
  x: blockCoordinate,
  y: blockY,
  z: blockCoordinate,
}).strict();

export const landmarkSchema = z.object({
  name: labelText,
  position: landmarkPositionSchema,
  dimension: dimensionText,
  note: noteText.optional(),
  owner: ownerText,
  updatedAt: z.number(),
}).strict();
export type CompanionLandmark = z.infer<typeof landmarkSchema>;

export const preferenceSchema = z.object({
  key: labelText,
  value: prefValueText,
  owner: ownerText,
  updatedAt: z.number(),
}).strict();
export type CompanionPreference = z.infer<typeof preferenceSchema>;

export const lessonSchema = z.object({
  id: memoryIdText,
  situation: lessonSituationText,
  lesson: lessonBodyText,
  tags: memoryTagsSchema.default([]),
  source: lessonSourceSchema.default('model'),
  hitCount: z.number().int().nonnegative().default(1),
  owner: ownerText,
  updatedAt: z.number(),
}).strict();
export type CompanionLesson = z.infer<typeof lessonSchema>;

export const episodeLocationSchema = z.object({
  x: blockCoordinate,
  y: blockY,
  z: blockCoordinate,
  dimension: dimensionText,
}).strict();
export type CompanionEpisodeLocation = z.infer<typeof episodeLocationSchema>;

export const episodeSchema = z.object({
  id: memoryIdText,
  summary: episodeSummaryText,
  outcome: episodeOutcomeSchema,
  location: episodeLocationSchema.optional(),
  tags: memoryTagsSchema.default([]),
  owner: ownerText,
  at: z.number(),
}).strict();
export type CompanionEpisode = z.infer<typeof episodeSchema>;

export const companionMemorySchema = z.object({
  landmarks: z.array(landmarkSchema).max(MAX_LANDMARKS),
  preferences: z.array(preferenceSchema).max(MAX_PREFERENCES),
  // Defaults keep every legacy save ({ landmarks, preferences }) parseable.
  lessons: z.array(lessonSchema).max(MAX_LESSONS).default([]),
  episodes: z.array(episodeSchema).max(MAX_EPISODES).default([]),
}).strict();
export type CompanionMemory = z.infer<typeof companionMemorySchema>;

/** Declarative, bounded memory operations that the decision model may propose. */
export const companionMemoryOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('set_landmark'),
    name: labelText,
    position: landmarkPositionSchema,
    dimension: dimensionText,
    note: noteText.optional(),
  }).strict(),
  z.object({
    op: z.literal('delete_landmark'),
    name: labelText,
  }).strict(),
  z.object({
    op: z.literal('set_preference'),
    key: labelText,
    value: prefValueText,
  }).strict(),
  z.object({
    op: z.literal('delete_preference'),
    key: labelText,
  }).strict(),
  z.object({
    op: z.literal('add_lesson'),
    situation: lessonSituationText,
    lesson: lessonBodyText,
    tags: memoryTagsSchema.optional(),
    source: lessonSourceSchema.optional(),
  }).strict(),
  z.object({
    op: z.literal('delete_lesson'),
    idOrSituation: z.string().trim().min(1).max(160),
  }).strict(),
  z.object({
    op: z.literal('add_episode'),
    summary: episodeSummaryText,
    outcome: episodeOutcomeSchema.optional(),
    location: episodeLocationSchema.optional(),
    tags: memoryTagsSchema.optional(),
  }).strict(),
  z.object({
    op: z.literal('delete_episode'),
    id: memoryIdText,
  }).strict(),
]);
export type CompanionMemoryOp = z.infer<typeof companionMemoryOpSchema>;

export type MemoryOpResult = {
  op: CompanionMemoryOp['op'];
  changed: boolean;
  summary: string;
  landmark?: CompanionLandmark;
  preference?: CompanionPreference;
  lesson?: CompanionLesson;
  episode?: CompanionEpisode;
};

export const emptyCompanionMemory = (): CompanionMemory => ({ landmarks: [], preferences: [], lessons: [], episodes: [] });

const keyNorm = (value: string) => value.trim().toLowerCase();
const normalizeText = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');
const clipText = (value: string, max: number) => {
  const trimmed = value.trim();
  return trimmed.length > max ? trimmed.slice(0, max).trimEnd() : trimmed;
};

/** Bilingual tokenizer: English/underscore words plus Chinese unigrams and bigrams. */
function tokenizeMemoryText(text: string): string[] {
  const normalized = text.trim().toLowerCase();
  if (!normalized) return [];
  const tokens = new Set<string>();
  for (const match of normalized.matchAll(/[a-z0-9_]+/g)) {
    const token = match[0];
    tokens.add(token);
    if (token.includes('_')) {
      for (const part of token.split('_')) if (part) tokens.add(part);
    }
  }
  for (const match of normalized.matchAll(/\p{Script=Han}+/gu)) {
    const chars = [...match[0]];
    for (let i = 0; i < chars.length; i++) {
      tokens.add(chars[i]!);
      if (i + 1 < chars.length) tokens.add(chars[i]! + chars[i + 1]!);
    }
  }
  return [...tokens];
}

function textSimilarity(left: string, right: string): number {
  const a = normalizeText(left);
  const b = normalizeText(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const leftTokens = new Set(tokenizeMemoryText(a));
  const rightTokens = new Set(tokenizeMemoryText(b));
  if (!leftTokens.size || !rightTokens.size) return 0;
  let shared = 0;
  for (const token of leftTokens) if (rightTokens.has(token)) shared++;
  const jaccard = shared / (leftTokens.size + rightTokens.size - shared);
  const smaller = Math.min(leftTokens.size, rightTokens.size);
  // One wording often adds detail to an otherwise identical situation. Treat
  // that as overlap only when the shorter description is substantial, so a
  // short generic phrase never swallows unrelated detailed memories.
  if (smaller >= 6) {
    const containment = shared / smaller;
    if (containment >= 0.8 && containment > jaccard) return containment;
  }
  return jaccard;
}

function normalizeMemoryTags(tags: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags ?? []) {
    if (typeof raw !== 'string') continue;
    const tag = clipText(raw, 40);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
    if (result.length >= 8) break;
  }
  return result;
}

function mergeMemoryTags(left: readonly string[] | undefined, right: readonly string[] | undefined): string[] {
  return normalizeMemoryTags([...(left ?? []), ...(right ?? [])]);
}

function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36).padStart(7, '0');
}

function makeMemoryId(prefix: 'lesson' | 'episode', seed: string, taken: Iterable<string>): string {
  const used = new Set<string>();
  for (const id of taken) used.add(id.toLowerCase());
  for (let attempt = 0; attempt < 256; attempt++) {
    const candidate = `${prefix}-${shortHash(attempt === 0 ? seed : `${seed}#${attempt}`)}`;
    if (!used.has(candidate) && candidate.length <= 64) return candidate;
  }
  return `${prefix}-${shortHash(`${seed}#${Date.now()}`)}`.slice(0, 64);
}

function ensureCollections(memory: CompanionMemory): { lessons: CompanionLesson[]; episodes: CompanionEpisode[] } {
  if (!Array.isArray(memory.landmarks)) memory.landmarks = [];
  if (!Array.isArray(memory.preferences)) memory.preferences = [];
  if (!Array.isArray(memory.lessons)) memory.lessons = [];
  if (!Array.isArray(memory.episodes)) memory.episodes = [];
  return { lessons: memory.lessons, episodes: memory.episodes };
}

function evictOldest<T extends { updatedAt: number }>(items: T[], limit: number): void {
  while (items.length >= limit) {
    let oldestIndex = 0;
    for (let i = 1; i < items.length; i++) {
      if (items[i].updatedAt < items[oldestIndex].updatedAt) oldestIndex = i;
    }
    items.splice(oldestIndex, 1);
  }
}

function evictLesson(items: CompanionLesson[]): void {
  const hitCount = (item: CompanionLesson) => item.hitCount ?? 1;
  while (items.length >= MAX_LESSONS) {
    // Lowest hitCount first; ties go to the least recently updated entry.
    let victim = 0;
    for (let i = 1; i < items.length; i++) {
      if (hitCount(items[i]) < hitCount(items[victim])
        || (hitCount(items[i]) === hitCount(items[victim]) && items[i].updatedAt < items[victim].updatedAt)) {
        victim = i;
      }
    }
    items.splice(victim, 1);
  }
}

function evictOldestEpisode(items: CompanionEpisode[]): void {
  while (items.length >= MAX_EPISODES) {
    let oldestIndex = 0;
    for (let i = 1; i < items.length; i++) {
      if ((items[i].at ?? 0) < (items[oldestIndex].at ?? 0)) oldestIndex = i;
    }
    items.splice(oldestIndex, 1);
  }
}

/** Apply one bounded memory mutation directly on a CompanionMemory container. */
export function applyCompanionMemoryOp(
  memory: CompanionMemory,
  op: CompanionMemoryOp,
  owner: string,
  now = Date.now(),
): MemoryOpResult {
  const { lessons, episodes } = ensureCollections(memory);

  if (op.op === 'set_landmark') {
    const normalized = keyNorm(op.name);
    const dimension = normalizeDimension(op.dimension);
    const entry: CompanionLandmark = {
      name: op.name.trim(),
      position: { x: op.position.x, y: op.position.y, z: op.position.z },
      dimension,
      ...(op.note ? { note: op.note.trim() } : {}),
      owner,
      updatedAt: now,
    };
    const index = memory.landmarks.findIndex(item => keyNorm(item.name) === normalized);
    if (index >= 0) {
      const prev = memory.landmarks[index];
      const changed = prev.name !== entry.name
        || prev.position.x !== entry.position.x
        || prev.position.y !== entry.position.y
        || prev.position.z !== entry.position.z
        || prev.dimension !== entry.dimension
        || prev.note !== entry.note;
      memory.landmarks[index] = entry;
      return {
        op: op.op,
        changed,
        landmark: entry,
        summary: `已更新地标「${entry.name}」：(${entry.position.x}, ${entry.position.y}, ${entry.position.z}) [${entry.dimension}]`,
      };
    }
    evictOldest(memory.landmarks, MAX_LANDMARKS);
    memory.landmarks.push(entry);
    return {
      op: op.op,
      changed: true,
      landmark: entry,
      summary: `已记住地标「${entry.name}」：(${entry.position.x}, ${entry.position.y}, ${entry.position.z}) [${entry.dimension}]`,
    };
  }

  if (op.op === 'delete_landmark') {
    const normalized = keyNorm(op.name);
    const index = memory.landmarks.findIndex(item => keyNorm(item.name) === normalized);
    if (index < 0) {
      return { op: op.op, changed: false, summary: `未找到名为「${op.name.trim()}」的地标` };
    }
    const [removed] = memory.landmarks.splice(index, 1);
    return { op: op.op, changed: true, landmark: removed, summary: `已遗忘地标「${removed.name}」` };
  }

  if (op.op === 'set_preference') {
    const normalized = keyNorm(op.key);
    const entry: CompanionPreference = {
      key: op.key.trim(),
      value: op.value.trim(),
      owner,
      updatedAt: now,
    };
    const index = memory.preferences.findIndex(item => keyNorm(item.key) === normalized);
    if (index >= 0) {
      const prev = memory.preferences[index];
      const changed = prev.key !== entry.key || prev.value !== entry.value;
      memory.preferences[index] = entry;
      return {
        op: op.op,
        changed,
        preference: entry,
        summary: `已更新偏好「${entry.key}」：${entry.value}`,
      };
    }
    evictOldest(memory.preferences, MAX_PREFERENCES);
    memory.preferences.push(entry);
    return {
      op: op.op,
      changed: true,
      preference: entry,
      summary: `已记住偏好「${entry.key}」：${entry.value}`,
    };
  }

  if (op.op === 'add_lesson') {
    const situation = op.situation.trim();
    const body = op.lesson.trim();
    const tags = normalizeMemoryTags(op.tags);
    const normalizedSituation = normalizeText(situation);
    let index = lessons.findIndex(item => normalizeText(item.situation) === normalizedSituation);
    if (index < 0) {
      let bestIndex = -1;
      let bestScore = 0;
      for (let i = 0; i < lessons.length; i++) {
        const score = textSimilarity(lessons[i].situation, situation);
        if (score >= 0.7 && score > bestScore) {
          bestScore = score;
          bestIndex = i;
        }
      }
      index = bestIndex;
    }
    if (index >= 0) {
      const prev = lessons[index];
      const merged: CompanionLesson = {
        id: prev.id,
        situation,
        lesson: body,
        tags: mergeMemoryTags(prev.tags, tags),
        source: op.source ?? prev.source ?? 'model',
        hitCount: (prev.hitCount ?? 1) + 1,
        owner,
        updatedAt: now,
      };
      lessons[index] = merged;
      return {
        op: op.op,
        changed: true,
        lesson: merged,
        summary: `已更新教训「${situation}」：${body}（累计 ${merged.hitCount} 次）`,
      };
    }
    evictLesson(lessons);
    const entry: CompanionLesson = {
      id: makeMemoryId('lesson', normalizedSituation, lessons.map(item => item.id)),
      situation,
      lesson: body,
      tags,
      source: op.source ?? 'model',
      hitCount: 1,
      owner,
      updatedAt: now,
    };
    lessons.push(entry);
    return {
      op: op.op,
      changed: true,
      lesson: entry,
      summary: `已记住教训「${situation}」：${body}`,
    };
  }

  if (op.op === 'delete_lesson') {
    const normalized = normalizeText(op.idOrSituation);
    const index = lessons.findIndex(item => normalizeText(item.id) === normalized || normalizeText(item.situation) === normalized);
    if (index < 0) {
      return { op: op.op, changed: false, summary: `未找到教训「${op.idOrSituation.trim()}」` };
    }
    const [removed] = lessons.splice(index, 1);
    return {
      op: op.op,
      changed: true,
      lesson: removed,
      summary: `已遗忘教训「${removed.situation}」`,
    };
  }

  if (op.op === 'add_episode') {
    const summary = op.summary.trim();
    const outcome = op.outcome ?? 'note';
    const location = op.location
      ? {
        x: op.location.x,
        y: op.location.y,
        z: op.location.z,
        dimension: normalizeDimension(op.location.dimension),
      }
      : undefined;
    evictOldestEpisode(episodes);
    const entry: CompanionEpisode = {
      id: makeMemoryId('episode', `${normalizeText(summary)}|${now}`, episodes.map(item => item.id)),
      summary,
      outcome,
      ...(location ? { location } : {}),
      tags: normalizeMemoryTags(op.tags),
      owner,
      at: now,
    };
    episodes.push(entry);
    return {
      op: op.op,
      changed: true,
      episode: entry,
      summary: `已记录情景「${summary}」（${outcome}）`,
    };
  }

  if (op.op === 'delete_episode') {
    const normalized = normalizeText(op.id);
    const index = episodes.findIndex(item => normalizeText(item.id) === normalized);
    if (index < 0) {
      return { op: op.op, changed: false, summary: `未找到情景「${op.id.trim()}」` };
    }
    const [removed] = episodes.splice(index, 1);
    return {
      op: op.op,
      changed: true,
      episode: removed,
      summary: `已遗忘情景「${removed.summary}」`,
    };
  }

  const normalized = keyNorm(op.key);
  const index = memory.preferences.findIndex(item => keyNorm(item.key) === normalized);
  if (index < 0) {
    return { op: op.op, changed: false, summary: `未找到名为「${op.key.trim()}」的偏好记录` };
  }
  const [removed] = memory.preferences.splice(index, 1);
  return { op: op.op, changed: true, preference: removed, summary: `已遗忘偏好「${removed.key}」` };
}

/** Apply a batch of memory operations on AgentState (initializing companionMemory lazily). */
export function applyCompanionMemoryOps(
  state: { companionMemory?: CompanionMemory },
  operations: readonly CompanionMemoryOp[],
  owner: string,
  now = Date.now(),
): MemoryOpResult[] {
  const memory = state.companionMemory ??= emptyCompanionMemory();
  ensureCollections(memory);
  return operations.map((op, index) => applyCompanionMemoryOp(memory, op, owner, now + index));
}

export type AutoEpisodeInput = {
  summary: string;
  outcome?: CompanionEpisode['outcome'];
  location?: { x: number; y: number; z: number; dimension: string };
  tags?: string[];
  owner?: string;
  /** Override the dedupe window; 0 records every episode. */
  dedupeWindowMs?: number;
};

export type AutoLessonInput = {
  situation: string;
  lesson: string;
  tags?: string[];
  source?: CompanionLesson['source'];
  owner?: string;
};

const autoOwner = (owner: string | undefined) => clipText(owner ?? 'auto', 64) || 'auto';

/**
 * Zero-LLM episode capture for goal completion/failure/death. Identical or
 * near-identical summaries inside the dedupe window are not duplicated.
 */
export function recordAutoEpisode(
  state: { companionMemory?: CompanionMemory },
  input: AutoEpisodeInput,
  now = Date.now(),
): MemoryOpResult {
  const memory = state.companionMemory ??= emptyCompanionMemory();
  const { episodes } = ensureCollections(memory);
  const summary = clipText(input.summary, 240);
  if (!summary) return { op: 'add_episode', changed: false, summary: '未能记录空的情景记忆' };
  const dedupeWindow = input.dedupeWindowMs ?? AUTO_EPISODE_DEDUPE_WINDOW_MS;
  if (dedupeWindow > 0) {
    const duplicate = episodes.find(episode => {
      if (Math.abs(now - episode.at) > dedupeWindow) return false;
      return normalizeText(episode.summary) === normalizeText(summary)
        || textSimilarity(episode.summary, summary) >= 0.85;
    });
    if (duplicate) {
      return {
        op: 'add_episode',
        changed: false,
        episode: duplicate,
        summary: `情景已在近期记录：${duplicate.summary}`,
      };
    }
  }
  const op: CompanionMemoryOp = {
    op: 'add_episode',
    summary,
    ...(input.outcome ? { outcome: input.outcome } : {}),
    ...(input.location ? { location: input.location } : {}),
    ...(input.tags ? { tags: normalizeMemoryTags(input.tags) } : {}),
  };
  return applyCompanionMemoryOp(memory, op, autoOwner(input.owner), now);
}

/**
 * Zero-LLM lesson capture for a recurring failure and its workaround. Repeating
 * the same situation merges into one record and increments hitCount.
 */
export function recordAutoLesson(
  state: { companionMemory?: CompanionMemory },
  input: AutoLessonInput,
  now = Date.now(),
): MemoryOpResult {
  const memory = state.companionMemory ??= emptyCompanionMemory();
  const situation = clipText(input.situation, 160);
  const lesson = clipText(input.lesson, 280);
  if (!situation || !lesson) return { op: 'add_lesson', changed: false, summary: '未能记录空的教训记忆' };
  const op: CompanionMemoryOp = {
    op: 'add_lesson',
    situation,
    lesson,
    ...(input.tags ? { tags: normalizeMemoryTags(input.tags) } : {}),
    source: input.source ?? 'auto',
  };
  return applyCompanionMemoryOp(memory, op, autoOwner(input.owner), now);
}

type CompactLandmark = { name: string; position: { x: number; y: number; z: number }; dimension: string; note?: string; owner: string };
type CompactPreference = { key: string; value: string; owner: string };
type CompactLesson = { id: string; situation: string; lesson: string; tags?: string[]; source: CompanionLesson['source']; hitCount: number; owner: string };
type CompactEpisode = { id: string; summary: string; outcome: CompanionEpisode['outcome']; location?: CompanionEpisode['location']; tags?: string[]; owner: string; at: number };

const compactLandmark = ({ name, position, dimension, note, owner }: CompanionLandmark): CompactLandmark => ({
  name,
  position: { x: position.x, y: position.y, z: position.z },
  dimension,
  ...(note ? { note } : {}),
  owner,
});
const compactPreference = ({ key, value, owner }: CompanionPreference): CompactPreference => ({ key, value, owner });
const compactLesson = ({ id, situation, lesson, tags, source, hitCount, owner }: CompanionLesson): CompactLesson => ({
  id,
  situation,
  lesson,
  ...(tags?.length ? { tags: [...tags] } : {}),
  source,
  hitCount,
  owner,
});
const compactEpisode = ({ id, summary, outcome, location, tags, owner, at }: CompanionEpisode): CompactEpisode => ({
  id,
  summary,
  outcome,
  ...(location ? { location: { ...location } } : {}),
  ...(tags?.length ? { tags: [...tags] } : {}),
  owner,
  at,
});

/** Compact view exposed to the decision model (clues only, never live refs). */
export function summarizeCompanionMemory(memory: CompanionMemory | undefined): {
  landmarks: CompactLandmark[];
  preferences: CompactPreference[];
  lessons?: CompactLesson[];
  episodes?: CompactEpisode[];
} | undefined {
  if (!memory) return undefined;
  const landmarks = memory.landmarks ?? [];
  const preferences = memory.preferences ?? [];
  const lessons = memory.lessons ?? [];
  const episodes = memory.episodes ?? [];
  if (!landmarks.length && !preferences.length && !lessons.length && !episodes.length) return undefined;
  const summary: {
    landmarks: CompactLandmark[];
    preferences: CompactPreference[];
    lessons?: CompactLesson[];
    episodes?: CompactEpisode[];
  } = {
    landmarks: [...landmarks].sort((a, b) => b.updatedAt - a.updatedAt).map(compactLandmark),
    preferences: [...preferences].sort((a, b) => b.updatedAt - a.updatedAt).map(compactPreference),
  };
  if (lessons.length) {
    summary.lessons = [...lessons].sort((a, b) => b.updatedAt - a.updatedAt).map(compactLesson);
  }
  if (episodes.length) {
    summary.episodes = [...episodes].sort((a, b) => b.at - a.at).map(compactEpisode);
  }
  return summary;
}

export type CompanionMemoryRetrievalOptions = {
  loadedMods?: readonly string[];
  query?: string;
  position?: { x: number; y: number; z: number };
  dimension?: string;
  landmarkLimit?: number;
  preferenceLimit?: number;
  lessonLimit?: number;
  episodeLimit?: number;
};

export type CompanionMemorySlice = {
  landmarks: CompactLandmark[];
  preferences: CompactPreference[];
  lessons: CompactLesson[];
  episodes: CompactEpisode[];
};

type ScoredMemory<T> = { entry: T; score: number; timestamp: number; index: number; matched: boolean };

function matchScore(queryTokens: readonly string[], text: string): number {
  if (!queryTokens.length) return 0;
  const haystack = new Set(tokenizeMemoryText(text));
  let matched = 0;
  for (const token of queryTokens) if (haystack.has(token)) matched++;
  return matched / queryTokens.length;
}

function recencyValues(timestamps: readonly number[]): number[] {
  if (!timestamps.length) return [];
  const min = Math.min(...timestamps);
  const max = Math.max(...timestamps);
  if (max === min) return timestamps.map(() => 1);
  return timestamps.map(timestamp => (timestamp - min) / (max - min));
}

function scoreLandmarks(
  entries: readonly CompanionLandmark[],
  queryTokens: readonly string[],
  options: { position?: { x: number; y: number; z: number }; dimension?: string },
): ScoredMemory<CompanionLandmark>[] {
  const timestamps = entries.map(entry => entry.updatedAt ?? 0);
  const recency = recencyValues(timestamps);
  const dimension = options.dimension ? normalizeDimension(options.dimension) : undefined;
  return entries.map((entry, index) => {
    const text = matchScore(queryTokens, [entry.name, entry.note ?? '', entry.dimension].join(' '));
    let proximity = 0;
    if (options.position) {
      const sameDimension = !dimension || normalizeDimension(entry.dimension) === dimension;
      if (sameDimension) {
        const dx = entry.position.x - options.position.x;
        const dy = entry.position.y - options.position.y;
        const dz = entry.position.z - options.position.z;
        proximity = 1 / (1 + Math.sqrt(dx * dx + dy * dy + dz * dz) / 64);
      }
    }
    return {
      entry,
      score: text * 4 + proximity * 3 + recency[index]! * 0.5,
      timestamp: entry.updatedAt ?? 0,
      index,
      matched: !queryTokens.length || text > 0,
    };
  });
}

function scorePreferences(entries: readonly CompanionPreference[], queryTokens: readonly string[]): ScoredMemory<CompanionPreference>[] {
  const timestamps = entries.map(entry => entry.updatedAt ?? 0);
  const recency = recencyValues(timestamps);
  return entries.map((entry, index) => {
    const text = matchScore(queryTokens, [entry.key, entry.value].join(' '));
    return {
      entry,
      score: text * 4 + recency[index]!,
      timestamp: entry.updatedAt ?? 0,
      index,
      matched: !queryTokens.length || text > 0,
    };
  });
}

function scoreLessons(entries: readonly CompanionLesson[], queryTokens: readonly string[]): ScoredMemory<CompanionLesson>[] {
  const timestamps = entries.map(entry => entry.updatedAt ?? 0);
  const recency = recencyValues(timestamps);
  const maxHits = Math.max(0, ...entries.map(entry => entry.hitCount ?? 0));
  return entries.map((entry, index) => {
    const text = matchScore(queryTokens, [entry.id, entry.situation, entry.lesson, ...(entry.tags ?? []), entry.source].join(' '));
    const popularity = maxHits > 0 ? Math.log1p(entry.hitCount ?? 0) / Math.log1p(maxHits) : 0;
    return {
      entry,
      score: text * 4 + popularity * 1.5 + recency[index]!,
      timestamp: entry.updatedAt ?? 0,
      index,
      matched: !queryTokens.length || text > 0,
    };
  });
}

function scoreEpisodes(entries: readonly CompanionEpisode[], queryTokens: readonly string[]): ScoredMemory<CompanionEpisode>[] {
  const timestamps = entries.map(entry => entry.at ?? 0);
  const recency = recencyValues(timestamps);
  return entries.map((entry, index) => {
    const text = matchScore(queryTokens, [
      entry.id, entry.summary, entry.outcome, ...(entry.tags ?? []), entry.location?.dimension ?? '',
    ].join(' '));
    return {
      entry,
      score: text * 4 + recency[index]!,
      timestamp: entry.at ?? 0,
      index,
      matched: !queryTokens.length || text > 0,
    };
  });
}

function sortScored<T>(items: ScoredMemory<T>[]): ScoredMemory<T>[] {
  return items.sort((a, b) => b.score - a.score || b.timestamp - a.timestamp || a.index - b.index);
}

function limitValue(value: number | undefined, fallback: number, cap: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(cap, Math.floor(value)));
}

/**
 * Retrieve a compact, ranked slice for prompt injection. Query terms are
 * matched bilingually, landmarks get same-dimension proximity weighting, and
 * lessons use hitCount/recency while preferences/episodes use recency.
 */
export function retrieveCompanionMemory(
  memory: CompanionMemory | undefined,
  options: CompanionMemoryRetrievalOptions = {},
): CompanionMemorySlice | undefined {
  if (!memory) return undefined;
  const landmarks = memory.landmarks ?? [];
  const preferences = memory.preferences ?? [];
  const lessons = memory.lessons ?? [];
  const episodes = memory.episodes ?? [];
  if (!landmarks.length && !preferences.length && !lessons.length && !episodes.length) return undefined;
  const queryTokens = tokenizeMemoryText(options.query ?? '');
  const landmarkLimit = limitValue(options.landmarkLimit, 8, MAX_LANDMARKS);
  const preferenceLimit = limitValue(options.preferenceLimit, 8, MAX_PREFERENCES);
  const lessonLimit = limitValue(options.lessonLimit, 6, MAX_LESSONS);
  const episodeLimit = limitValue(options.episodeLimit, 6, MAX_EPISODES);
  const loaded = new Set(options.loadedMods);
  function preferred<T extends CompanionLesson | CompanionEpisode>(items: ScoredMemory<T>[]) {
    if (loaded.size) {
      for (const result of items) {
        if (result.entry.tags.some(tag => loaded.has(tag))) result.score += 8;
      }
    }
    return sortScored(items);
  }
  const slice: CompanionMemorySlice = {
    landmarks: sortScored(scoreLandmarks(landmarks, queryTokens, options)).slice(0, landmarkLimit).map(item => compactLandmark(item.entry)),
    preferences: sortScored(scorePreferences(preferences, queryTokens)).slice(0, preferenceLimit).map(item => compactPreference(item.entry)),
    lessons: preferred(scoreLessons(lessons, queryTokens)).slice(0, lessonLimit).map(item => compactLesson(item.entry)),
    episodes: preferred(scoreEpisodes(episodes, queryTokens)).slice(0, episodeLimit).map(item => compactEpisode(item.entry)),
  };
  const total = slice.landmarks.length + slice.preferences.length + slice.lessons.length + slice.episodes.length;
  return total > 0 ? slice : undefined;
}

export type CompanionMemoryKind = 'landmarks' | 'preferences' | 'lessons' | 'episodes';

export type CompanionMemorySearchOptions = {
  kinds?: CompanionMemoryKind[];
  limit?: number;
};

export type CompanionMemorySearchHit =
  | { kind: 'landmarks'; text: string; score: number; entry: CompanionLandmark }
  | { kind: 'preferences'; text: string; score: number; entry: CompanionPreference }
  | { kind: 'lessons'; text: string; score: number; entry: CompanionLesson }
  | { kind: 'episodes'; text: string; score: number; entry: CompanionEpisode };

function describeLandmark(entry: CompanionLandmark): string {
  return `地标 ${entry.name} (${entry.position.x}, ${entry.position.y}, ${entry.position.z}) [${entry.dimension}]${entry.note ? `：${entry.note}` : ''}`;
}
function describePreference(entry: CompanionPreference): string {
  return `${entry.key}: ${entry.value}`;
}
function describeLesson(entry: CompanionLesson): string {
  return `${entry.situation} → ${entry.lesson}`;
}
function describeEpisode(entry: CompanionEpisode): string {
  return `${entry.summary} (${entry.outcome})`;
}

/** Read-only search across companion memory kinds, used by a future memory_search tool. */
export function searchCompanionMemory(
  memory: CompanionMemory | undefined,
  query: string,
  options: CompanionMemorySearchOptions = {},
): CompanionMemorySearchHit[] {
  if (!memory) return [];
  const queryTokens = tokenizeMemoryText(query ?? '');
  const kinds = new Set<CompanionMemoryKind>(options.kinds ?? ['landmarks', 'preferences', 'lessons', 'episodes']);
  const limit = limitValue(options.limit, 10, MAX_LANDMARKS + MAX_PREFERENCES + MAX_LESSONS + MAX_EPISODES);
  if (limit === 0 || kinds.size === 0) return [];
  const candidates: Array<{ hit: CompanionMemorySearchHit; timestamp: number; order: number }> = [];
  const keep = <T>(scored: ScoredMemory<T>) => !queryTokens.length || scored.matched;
  if (kinds.has('landmarks')) {
    for (const scored of scoreLandmarks(memory.landmarks ?? [], queryTokens, {}).filter(keep)) {
      candidates.push({
        hit: { kind: 'landmarks', text: describeLandmark(scored.entry), score: scored.score, entry: scored.entry },
        timestamp: scored.timestamp,
        order: scored.index,
      });
    }
  }
  if (kinds.has('preferences')) {
    for (const scored of scorePreferences(memory.preferences ?? [], queryTokens).filter(keep)) {
      candidates.push({
        hit: { kind: 'preferences', text: describePreference(scored.entry), score: scored.score, entry: scored.entry },
        timestamp: scored.timestamp,
        order: scored.index,
      });
    }
  }
  if (kinds.has('lessons')) {
    for (const scored of scoreLessons(memory.lessons ?? [], queryTokens).filter(keep)) {
      candidates.push({
        hit: { kind: 'lessons', text: describeLesson(scored.entry), score: scored.score, entry: scored.entry },
        timestamp: scored.timestamp,
        order: scored.index,
      });
    }
  }
  if (kinds.has('episodes')) {
    for (const scored of scoreEpisodes(memory.episodes ?? [], queryTokens).filter(keep)) {
      candidates.push({
        hit: { kind: 'episodes', text: describeEpisode(scored.entry), score: scored.score, entry: scored.entry },
        timestamp: scored.timestamp,
        order: scored.index,
      });
    }
  }
  candidates.sort((a, b) => b.hit.score - a.hit.score || b.timestamp - a.timestamp || a.order - b.order);
  return candidates.slice(0, limit).map(candidate => candidate.hit);
}
