import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import {
  parseBlueprint,
  serializeBlueprintToVanillaNbt,
  rotateBlueprint,
  type Blueprint,
  type BlueprintFormat,
  type BlueprintMaterial,
  type BlueprintRotation,
} from './formats.js';

export type OnlineBlueprintHit = {
  id: string;
  shortId: string;
  name: string;
  format: string;
  description: string;
  tags: string[];
  webUrl: string;
  downloadUrl: string;
  source: 'schemat.io' | 'local';
};

export type BlueprintSummary = {
  blueprintId: string;
  filePath: string;
  name: string;
  format: BlueprintFormat;
  size: { x: number; y: number; z: number };
  blockCount: number;
  materialTypes: number;
  materials: BlueprintMaterial[];
};

const MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024;
const SUPPORTED_EXTS = new Set(['.litematic', '.schem', '.nbt']);
const PRIVATE_HOST_RE = /^(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?|::1|.*\.local)$/iu;

function stripHtml(raw: string): string {
  return raw.replace(/<[^>]*>/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 180);
}

function slugify(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48);
  return cleaned || `blueprint-${Date.now()}`;
}

export function validateDownloadUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('INVALID_URL: 蓝图下载链接格式无效');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('UNSAFE_URL: 仅允许 https 下载链接');
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || PRIVATE_HOST_RE.test(host)) {
    throw new Error('UNSAFE_URL: 禁止访问本机或内网地址');
  }
  return parsed;
}

export class BlueprintCatalog {
  readonly dir: string;
  private readonly fetchFn: typeof fetch;
  private readonly cache = new Map<string, { mtimeMs: number; blueprint: Blueprint }>();

  constructor(options: { dir?: string; fetchFn?: typeof fetch } | string = {}) {
    if (typeof options === 'string') {
      this.dir = resolve(options);
      this.fetchFn = fetch;
    } else {
      this.dir = resolve(options.dir ?? 'blueprints');
      this.fetchFn = options.fetchFn ?? fetch;
    }
  }

  private resolveSafeId(blueprintId: string): string {
    const clean = blueprintId.trim();
    if (!clean || clean.includes('/') || clean.includes('\\') || clean.includes('..')) {
      throw new Error('INVALID_BLUEPRINT_ID: 蓝图 ID 不得包含路径分隔符');
    }
    const ext = extname(clean).toLowerCase();
    if (!SUPPORTED_EXTS.has(ext)) {
      throw new Error('INVALID_BLUEPRINT_ID: 仅支持 .litematic / .schem / .nbt 文件名');
    }
    return join(this.dir, clean);
  }

  async load(blueprintId: string, rotation: BlueprintRotation = 0): Promise<Blueprint> {
    const filePath = this.resolveSafeId(blueprintId);
    if (!existsSync(filePath)) {
      throw new Error(`BLUEPRINT_NOT_FOUND: 本地找不到蓝图 ${blueprintId}`);
    }
    const st = statSync(filePath);
    const cached = this.cache.get(blueprintId);
    let parsed: Blueprint;
    if (cached && cached.mtimeMs === st.mtimeMs) {
      parsed = cached.blueprint;
    } else {
      const buf = readFileSync(filePath);
      parsed = await parseBlueprint(buf, { filename: blueprintId });
      this.cache.set(blueprintId, { mtimeMs: st.mtimeMs, blueprint: parsed });
    }
    return rotation === 0 ? parsed : rotateBlueprint(parsed, rotation);
  }

  async inspectSummary(blueprintId: string, rotation: BlueprintRotation = 0): Promise<BlueprintSummary> {
    const bp = await this.load(blueprintId, rotation);
    return {
      blueprintId,
      filePath: this.resolveSafeId(blueprintId),
      name: bp.name,
      format: bp.format,
      size: bp.size,
      blockCount: bp.blockCount,
      materialTypes: bp.materials.length,
      materials: bp.materials.slice(0, 25),
    };
  }

  async saveGenerated(blueprint: Blueprint, name = blueprint.name): Promise<BlueprintSummary> {
    const slug = slugify(name);
    const blueprintId = `${slug}.nbt`;
    const filePath = this.resolveSafeId(blueprintId);
    const data = serializeBlueprintToVanillaNbt({ ...blueprint, name });
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(filePath, data, { flag: 'wx' });
    this.cache.delete(blueprintId);
    return this.inspectSummary(blueprintId);
  }

  async listLocal(): Promise<BlueprintSummary[]> {
    if (!existsSync(this.dir)) return [];
    const entries = readdirSync(this.dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && SUPPORTED_EXTS.has(extname(entry.name).toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name));
    const summaries: BlueprintSummary[] = [];
    for (const entry of entries) {
      try {
        summaries.push(await this.inspectSummary(entry.name));
      } catch {
        // Ignore broken/unrecognized files inside blueprints directory during listing.
      }
    }
    return summaries;
  }

  async searchOnline(query: string, limit = 8): Promise<{ query: string; online: OnlineBlueprintHit[]; local: BlueprintSummary[]; error?: string }> {
    const q = query.trim();
    if (!q) throw new Error('INVALID_SEARCH_QUERY: 搜蓝图关键词不能为空');
    const clamped = Math.max(1, Math.min(12, Math.floor(limit)));

    const allLocal = await this.listLocal();
    const lowerQ = q.toLowerCase();
    const local = allLocal.filter(
      b => b.name.toLowerCase().includes(lowerQ) || b.blueprintId.toLowerCase().includes(lowerQ),
    );

    const url = `https://schemat.io/api/v1/schematics?search=${encodeURIComponent(q)}&per_page=${clamped}`;
    try {
      const res = await this.fetchFn(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'SIM-Minecraft-Companion/1.0',
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        return { query: q, online: [], local, error: `HTTP_${res.status}` };
      }
      const payload = (await res.json()) as { data?: Array<Record<string, any>> };
      const online: OnlineBlueprintHit[] = [];
      for (const item of payload.data ?? []) {
        const downloadUrl = typeof item?.download_link === 'string' ? item.download_link.trim() : '';
        if (!downloadUrl) continue;
        const fmt = typeof item?.format === 'string' ? item.format.toLowerCase() : 'litematic';
        if (!['litematic', 'schem', 'nbt'].includes(fmt)) continue;
        online.push({
          id: String(item.id ?? ''),
          shortId: String(item.short_id ?? ''),
          name: String(item.name ?? 'unnamed').trim(),
          format: fmt,
          description: stripHtml(String(item.description ?? '')),
          tags: Array.isArray(item.tags) ? item.tags.slice(0, 6).map(t => String(t?.name ?? t)).filter(Boolean) : [],
          webUrl: String(item.web_url ?? ''),
          downloadUrl,
          source: 'schemat.io',
        });
      }
      return { query: q, online: online.slice(0, clamped), local };
    } catch (err) {
      return {
        query: q,
        online: [],
        local,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async download(input: { url: string; name?: string; format?: BlueprintFormat }): Promise<BlueprintSummary> {
    const parsedUrl = validateDownloadUrl(input.url);
    const res = await this.fetchFn(parsedUrl.toString(), {
      headers: { 'User-Agent': 'SIM-Minecraft-Companion/1.0' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`DOWNLOAD_FAILED: HTTP ${res.status}`);
    }
    const contentLength = Number(res.headers.get('content-length') ?? 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
      throw new Error(`BLUEPRINT_TOO_LARGE: 文件超过 ${MAX_DOWNLOAD_BYTES} 字节限制`);
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > MAX_DOWNLOAD_BYTES) {
      throw new Error(`BLUEPRINT_TOO_LARGE: 文件超过 ${MAX_DOWNLOAD_BYTES} 字节限制`);
    }

    const urlTail = parsedUrl.pathname.split('/').pop() ?? '';
    const parsed = await parseBlueprint(buffer, {
      name: input.name,
      filename: urlTail || input.name,
    });
    const ext: BlueprintFormat = input.format ?? parsed.format;
    const baseSlug = slugify(input.name?.trim() || parsed.name);
    mkdirSync(this.dir, { recursive: true });
    let blueprintId = `${baseSlug}.${ext}`;
    if (existsSync(join(this.dir, blueprintId))) {
      blueprintId = `${baseSlug}-${Date.now().toString(36)}.${ext}`;
    }
    const targetPath = join(this.dir, blueprintId);
    writeFileSync(targetPath, buffer);
    const st = statSync(targetPath);
    this.cache.set(blueprintId, { mtimeMs: st.mtimeMs, blueprint: parsed });

    return {
      blueprintId,
      filePath: targetPath,
      name: parsed.name,
      format: parsed.format,
      size: parsed.size,
      blockCount: parsed.blockCount,
      materialTypes: parsed.materials.length,
      materials: parsed.materials.slice(0, 25),
    };
  }
}
