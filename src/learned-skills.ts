import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

export const MAX_LEARNED_SKILLS = 64;

export const learnedSkillNameSchema = z.string().trim().regex(/^[a-z][a-z0-9_-]{1,47}$/);

export const learnedSkillSaveMetaSchema = z.object({
  name: learnedSkillNameSchema,
  description: z.string().trim().min(1).max(240),
  tags: z.array(z.string().trim().min(1).max(32)).max(8).optional(),
  argsHint: z.string().trim().max(240).optional(),
}).strict();

export const learnedSkillSchema = z.object({
  name: learnedSkillNameSchema,
  description: z.string().trim().min(1).max(240),
  tags: z.array(z.string().trim().min(1).max(32)).max(8).default([]),
  argsHint: z.string().trim().max(240).optional(),
  code: z.string().trim().min(1).max(8000),
  defaultMaxOps: z.number().int().min(1).max(48).default(24),
  version: z.number().int().min(1).default(1),
  previousCode: z.string().max(8000).optional(),
  previousVersion: z.number().int().min(1).optional(),
  dependencies: z.array(learnedSkillNameSchema).max(12).default([]),
  lastError: z.string().max(240).optional(),
  successCount: z.number().int().nonnegative().default(0),
  failCount: z.number().int().nonnegative().default(0),
  lastUsedAt: z.number().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
}).strict();

export type LearnedSkill = z.infer<typeof learnedSkillSchema>;
export type LearnedSkillSaveMeta = z.infer<typeof learnedSkillSaveMetaSchema>;

export type LearnedSkillSummary = {
  name: string;
  description: string;
  tags: string[];
  argsHint?: string;
  defaultMaxOps: number;
  version: number;
  dependencies?: string[];
  lastError?: string;
  successCount: number;
  failCount: number;
  reliability: number;
};

export type SaveLearnedSkillInput = {
  name: string;
  description: string;
  tags?: string[];
  argsHint?: string;
  code: string;
  defaultMaxOps?: number;
  dependencies?: string[];
};

export interface LearnedSkillStore {
  list(): LearnedSkill[];
  get(name: string): LearnedSkill | undefined;
  upsert(input: SaveLearnedSkillInput, options?: { initialSuccess?: boolean }): LearnedSkill;
  remove(name: string): boolean;
  recordOutcome(name: string, succeeded: boolean, lastError?: string): LearnedSkill | undefined;
  rollback(name: string): LearnedSkill | undefined;
  retrieve(queryText: string, limit?: number): LearnedSkillSummary[];
}

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function sleepSync(ms: number) {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function retryFs<T>(fn: () => T): T {
  const waits = [15, 30, 60];
  let lastError: unknown;
  for (let i = 0; i <= waits.length; i++) {
    try {
      return fn();
    } catch (err) {
      lastError = err;
      const code = (err as { code?: unknown })?.code;
      if (i === waits.length || typeof code !== 'string' || !TRANSIENT_FS_CODES.has(code)) {
        throw err;
      }
      sleepSync(waits[i]!);
    }
  }
  throw lastError;
}

function tokenizeBilingual(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const m of lower.matchAll(/[a-z0-9_]+/g)) {
    tokens.add(m[0]);
    if (m[0].includes('_')) {
      for (const part of m[0].split('_')) {
        if (part.length >= 2) tokens.add(part);
      }
    }
  }
  const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length; i++) {
      tokens.add(run[i]!);
      if (i + 1 < run.length) tokens.add(run.slice(i, i + 2));
    }
  }
  return tokens;
}

export function skillReliability(skill: Pick<LearnedSkill, 'successCount' | 'failCount'>): number {
  return (skill.successCount + 1) / (skill.successCount + skill.failCount + 2);
}

export function stripJsComments(code: string): string {
  let out = '';
  let i = 0;
  const len = code.length;
  while (i < len) {
    const ch = code[i]!;
    const next = code[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) {
        if (code[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = code[i]!;
        out += c;
        i++;
        if (c === '\\' && i < len) {
          out += code[i]!;
          i++;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function extractSkillDependencies(code: string): string[] {
  const cleaned = stripJsComments(code);
  const deps: string[] = [];
  const seen = new Set<string>();
  const re = /\bsim\s*(?:\.\s*callSkill|\[\s*['"]callSkill['"]\s*\])\s*\(\s*(['"`])([a-z][a-z0-9_-]{1,47})\1/g;
  for (const match of cleaned.matchAll(re)) {
    const dep = match[2];
    if (!dep || seen.has(dep)) continue;
    if (!learnedSkillNameSchema.safeParse(dep).success) continue;
    seen.add(dep);
    deps.push(dep);
    if (deps.length >= 12) break;
  }
  return deps;
}

function normalizeDependencies(deps: readonly string[] | undefined, selfName?: string): string[] {
  if (!deps?.length) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of deps) {
    const parsed = learnedSkillNameSchema.safeParse(raw);
    if (!parsed.success) continue;
    if (selfName && parsed.data === selfName) continue;
    if (seen.has(parsed.data)) continue;
    seen.add(parsed.data);
    out.push(parsed.data);
    if (out.length >= 12) break;
  }
  return out;
}

export function toLearnedSkillSummary(skill: LearnedSkill): LearnedSkillSummary {
  return {
    name: skill.name,
    description: skill.description,
    tags: skill.tags,
    ...(skill.argsHint ? { argsHint: skill.argsHint } : {}),
    defaultMaxOps: skill.defaultMaxOps,
    version: skill.version,
    ...(skill.dependencies.length > 0 ? { dependencies: [...skill.dependencies] } : {}),
    ...(skill.lastError ? { lastError: skill.lastError } : {}),
    successCount: skill.successCount,
    failCount: skill.failCount,
    reliability: Number(skillReliability(skill).toFixed(2)),
  };
}

export function retrieveLearnedSkills(
  skills: readonly LearnedSkill[],
  queryText: string,
  limit = 5,
): LearnedSkillSummary[] {
  if (skills.length === 0 || limit <= 0) return [];
  const trimmed = queryText.trim();
  if (!trimmed) {
    return [...skills]
      .sort((a, b) => {
        const relDiff = skillReliability(b) - skillReliability(a);
        if (Math.abs(relDiff) > 1e-6) return relDiff;
        return b.updatedAt - a.updatedAt;
      })
      .slice(0, limit)
      .map(toLearnedSkillSummary);
  }

  const queryLower = trimmed.toLowerCase();
  const queryTokens = tokenizeBilingual(trimmed);

  const scored = skills.map((skill) => {
    const rel = skillReliability(skill);
    const metaText = `${skill.name} ${skill.description} ${skill.tags.join(' ')} ${skill.argsHint ?? ''}`;
    const docTokens = tokenizeBilingual(metaText);

    let overlap = 0;
    for (const tok of queryTokens) {
      if (docTokens.has(tok)) overlap += 1;
    }

    let exactBonus = 0;
    if (queryLower.includes(skill.name.toLowerCase())) exactBonus += 2;
    for (const tag of skill.tags) {
      if (queryLower.includes(tag.toLowerCase())) exactBonus += 2;
    }

    const totalScore = (overlap + exactBonus) * (0.5 + rel) + Math.min(skill.successCount, 20) * 0.01;
    return { skill, totalScore, rel };
  });

  scored.sort((a, b) => {
    if (Math.abs(b.totalScore - a.totalScore) > 1e-6) return b.totalScore - a.totalScore;
    if (Math.abs(b.rel - a.rel) > 1e-6) return b.rel - a.rel;
    return b.skill.updatedAt - a.skill.updatedAt;
  });

  return scored.slice(0, limit).map((entry) => toLearnedSkillSummary(entry.skill));
}

function selectEvictionCandidate(skills: Iterable<LearnedSkill>): string | undefined {
  let victim: LearnedSkill | undefined;
  let victimRel = Infinity;
  let victimTime = Infinity;
  for (const s of skills) {
    const rel = skillReliability(s);
    const t = s.lastUsedAt ?? s.updatedAt;
    if (rel < victimRel || (Math.abs(rel - victimRel) < 1e-9 && t < victimTime)) {
      victim = s;
      victimRel = rel;
      victimTime = t;
    }
  }
  return victim?.name;
}

export class MemoryLearnedSkillStore implements LearnedSkillStore {
  protected readonly skills = new Map<string, LearnedSkill>();

  list(): LearnedSkill[] {
    return [...this.skills.values()].map(s => structuredClone(s));
  }

  get(name: string): LearnedSkill | undefined {
    const parsed = learnedSkillNameSchema.safeParse(name);
    if (!parsed.success) return undefined;
    const found = this.skills.get(parsed.data);
    return found ? structuredClone(found) : undefined;
  }

  upsert(input: SaveLearnedSkillInput, options?: { initialSuccess?: boolean }): LearnedSkill {
    const now = Date.now();
    const name = learnedSkillNameSchema.parse(input.name);
    const prev = this.skills.get(name);
    if (!prev && this.skills.size >= MAX_LEARNED_SKILLS) {
      const victim = selectEvictionCandidate(this.skills.values());
      if (victim) this.remove(victim);
    }

    const initialSuccess = options?.initialSuccess === true;
    const trimmedCode = input.code.trim();
    const codeChanged = Boolean(prev && prev.code.trim() !== trimmedCode);
    const version = prev ? (codeChanged ? prev.version + 1 : prev.version) : 1;
    const previousCode = codeChanged ? prev!.code : prev?.previousCode;
    const previousVersion = codeChanged ? prev!.version : prev?.previousVersion;
    const dependencies = normalizeDependencies(
      input.dependencies !== undefined ? input.dependencies : extractSkillDependencies(trimmedCode),
      name,
    );
    const lastError = (initialSuccess || codeChanged) ? undefined : prev?.lastError;

    const next = learnedSkillSchema.parse({
      name,
      description: input.description,
      tags: input.tags ?? [],
      ...(input.argsHint ? { argsHint: input.argsHint } : {}),
      code: trimmedCode,
      defaultMaxOps: input.defaultMaxOps ?? prev?.defaultMaxOps ?? 24,
      version,
      ...(previousCode !== undefined ? { previousCode } : {}),
      ...(previousVersion !== undefined ? { previousVersion } : {}),
      dependencies,
      ...(lastError !== undefined ? { lastError } : {}),
      successCount: (prev?.successCount ?? 0) + (initialSuccess ? 1 : 0),
      // Upgraded/re-verified code resets failure streak cleanly when initialSuccess is true.
      failCount: initialSuccess ? 0 : (prev?.failCount ?? 0),
      lastUsedAt: initialSuccess ? now : prev?.lastUsedAt,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    });
    this.skills.set(name, next);
    return structuredClone(next);
  }

  remove(name: string): boolean {
    const parsed = learnedSkillNameSchema.safeParse(name);
    if (!parsed.success) return false;
    return this.skills.delete(parsed.data);
  }

  recordOutcome(name: string, succeeded: boolean, lastError?: string): LearnedSkill | undefined {
    const parsed = learnedSkillNameSchema.safeParse(name);
    if (!parsed.success) return undefined;
    const current = this.skills.get(parsed.data);
    if (!current) return undefined;
    const now = Date.now();
    const cleanedError = !succeeded && typeof lastError === 'string' && lastError.trim().length > 0
      ? lastError.trim().slice(0, 240)
      : (!succeeded ? current.lastError : undefined);
    const updatedBase: LearnedSkill = {
      ...current,
      successCount: current.successCount + (succeeded ? 1 : 0),
      failCount: current.failCount + (succeeded ? 0 : 1),
      lastUsedAt: now,
      updatedAt: now,
    };
    if (cleanedError !== undefined) {
      updatedBase.lastError = cleanedError;
    } else {
      delete updatedBase.lastError;
    }
    this.skills.set(current.name, updatedBase);
    return structuredClone(updatedBase);
  }

  rollback(name: string): LearnedSkill | undefined {
    const parsed = learnedSkillNameSchema.safeParse(name);
    if (!parsed.success) return undefined;
    const current = this.skills.get(parsed.data);
    if (!current || !current.previousCode) return undefined;
    const now = Date.now();
    const restoredCode = current.previousCode;
    const restoredVersion = current.previousVersion ?? Math.max(1, current.version - 1);
    const restored = learnedSkillSchema.parse({
      name: current.name,
      description: current.description,
      tags: current.tags,
      ...(current.argsHint ? { argsHint: current.argsHint } : {}),
      code: restoredCode,
      defaultMaxOps: current.defaultMaxOps,
      version: restoredVersion,
      dependencies: normalizeDependencies(extractSkillDependencies(restoredCode), current.name),
      successCount: current.successCount,
      failCount: 0,
      ...(current.lastUsedAt !== undefined ? { lastUsedAt: current.lastUsedAt } : {}),
      createdAt: current.createdAt,
      updatedAt: now,
    });
    this.skills.set(current.name, restored);
    return structuredClone(restored);
  }

  retrieve(queryText: string, limit = 5): LearnedSkillSummary[] {
    return retrieveLearnedSkills([...this.skills.values()], queryText, limit);
  }
}

export class FileLearnedSkillStore extends MemoryLearnedSkillStore {
  constructor(readonly dir: string) {
    super();
    if (existsSync(dir)) {
      for (const file of readdirSync(dir)) {
        if (!file.endsWith('.json') || file.startsWith('.')) continue;
        try {
          const parsed = learnedSkillSchema.safeParse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
          if (parsed.success) this.skills.set(parsed.data.name, parsed.data);
        } catch {
          // Skip corrupt or partial skill files gracefully.
        }
      }
    }
  }

  private writeSkillFile(skill: LearnedSkill) {
    mkdirSync(this.dir, { recursive: true });
    const target = join(this.dir, `${skill.name}.json`);
    const tmp = join(this.dir, `.${skill.name}.tmp`);
    writeFileSync(tmp, JSON.stringify(skill, null, 2) + '\n', 'utf8');
    retryFs(() => renameSync(tmp, target));
  }

  override upsert(input: SaveLearnedSkillInput, options?: { initialSuccess?: boolean }): LearnedSkill {
    const saved = super.upsert(input, options);
    this.writeSkillFile(saved);
    return saved;
  }

  override recordOutcome(name: string, succeeded: boolean, lastError?: string): LearnedSkill | undefined {
    const updated = super.recordOutcome(name, succeeded, lastError);
    if (updated) this.writeSkillFile(updated);
    return updated;
  }

  override rollback(name: string): LearnedSkill | undefined {
    const restored = super.rollback(name);
    if (restored) this.writeSkillFile(restored);
    return restored;
  }

  override remove(name: string): boolean {
    const parsed = learnedSkillNameSchema.safeParse(name);
    const removed = super.remove(name);
    if (removed && parsed.success) {
      const target = join(this.dir, `${parsed.data}.json`);
      if (existsSync(target)) retryFs(() => unlinkSync(target));
    }
    return removed;
  }
}
