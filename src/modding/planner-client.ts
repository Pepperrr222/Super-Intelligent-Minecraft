export type PlannerErrorCode =
  | 'PLANNER_UNAVAILABLE'
  | 'PLANNER_TIMEOUT'
  | 'PLANNER_HTTP_ERROR'
  | 'PLANNER_BAD_RESPONSE';

export type PlannerFailure = {
  ok: false;
  error: { code: PlannerErrorCode; message: string; status?: number };
};

export type PlannerResult<T> = { ok: true; data: T } | PlannerFailure;

export type PlannerHealth = {
  ok: boolean;
  service?: string;
  snapshots?: string[];
  [key: string]: unknown;
};

export type ResolveCandidate = {
  id?: string;
  resource?: string;
  item?: string;
  name?: string;
  [key: string]: unknown;
};

export type ResolveResponse = {
  status: 'resolved' | 'ambiguous' | 'unsupported';
  candidates?: Array<ResolveCandidate | string>;
  question?: string | null;
  request?: Record<string, unknown> | null;
  defaults_applied?: unknown;
  [key: string]: unknown;
};

export type FactoryPlan = {
  schema?: string;
  plan_id?: string;
  snapshot?: string;
  snapshot_digest?: string;
  solve?: string;
  verify?: string;
  verify_mode?: string;
  stale?: boolean;
  groups?: Array<Record<string, unknown>>;
  power?: Record<string, unknown>;
  edges?: unknown[];
  imports?: Record<string, unknown>;
  byproducts?: Record<string, unknown>;
  delivered?: Record<string, unknown>;
  excluded_routes?: unknown[];
  sccs?: unknown[];
  data_gaps?: unknown[];
  diagnostics?: unknown[];
  minimal_fixes?: unknown[];
  build_hint?: unknown;
  [key: string]: unknown;
};

export type CreatePlanResponse = {
  plan_id?: string;
  status?: string;
  plan: FactoryPlan;
  [key: string]: unknown;
};

export type VerifyPlanResponse = {
  verify: 'PASS' | 'FAIL';
  stale: boolean;
  report?: unknown;
  [key: string]: unknown;
};

export type ResolveParams = {
  text: string;
  snapshot?: string;
  snapshot_data?: unknown;
  [key: string]: unknown;
};

export type CreatePlanParams = {
  request: Record<string, unknown>;
  snapshot_data?: unknown;
  verify?: boolean;
  sim_bridge_export?: unknown;
  simBridgeExport?: unknown;
  [key: string]: unknown;
};

export type VerifyPlanParams = {
  plan_id?: string;
  plan?: FactoryPlan;
  snapshot?: string;
  snapshot_data?: unknown;
  check_periods?: number;
  storage_capacity?: number;
  [key: string]: unknown;
};

export type TradeoffMode = 'two_phase' | 'bootstrap';
export type TradeoffPreference = 'balanced' | 'min_time' | 'min_material';

export type TradeoffOption = {
  option_id?: string;
  label?: string;
  plan_id?: string;
  total_time_seconds?: number;
  build_time_seconds?: number;
  warmup_time_seconds?: number;
  production_time_seconds?: number;
  total_material_cost?: number;
  capex_cost?: number;
  opex_cost?: number;
  rate_per_minute?: number;
  machines_total?: number;
  machines_new?: number;
  machines_reuse?: number;
  avg_power?: number;
  peak_power?: number;
  verify?: string;
  sccs?: unknown[];
  stages?: unknown[];
  plan?: FactoryPlan;
  visualization?: {
    mermaid?: string;
    dot?: string;
    markdown?: string;
    links?: Record<string, string>;
    graph?: unknown;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

export type TradeoffResponse = {
  schema?: string;
  tradeoff_id?: string;
  mode?: TradeoffMode | string;
  snapshot?: string;
  snapshot_digest?: string;
  solve?: string;
  preference?: TradeoffPreference | string;
  recommended_id?: string | null;
  recommended?: TradeoffOption | null;
  pareto_frontier?: TradeoffOption[];
  dominated_count?: number;
  coupling_analysis?: {
    has_cycles?: boolean;
    sccs?: unknown[];
    bootstrap_required?: boolean;
    notes?: string[];
    [key: string]: unknown;
  } | null;
  minimal_fixes?: unknown[];
  diagnostics?: unknown[];
  [key: string]: unknown;
};

export type CreateTradeoffParams = {
  request: Record<string, unknown>;
  snapshot_data?: unknown;
  sim_bridge_export?: unknown;
  include_visualization?: boolean;
  [key: string]: unknown;
};

export type ModDbSearchKind = 'all' | 'item' | 'recipe' | 'machine';

export type ModDbItem = {
  id?: string;
  modId?: string;
  stackSize?: number;
  zhCn?: string;
  enUs?: string;
  tooltip?: string[];
  jeiInfo?: string[];
  ponderText?: string[];
  tags?: string[];
  [key: string]: unknown;
};

export type ModDbRecipe = {
  id?: string;
  type?: string;
  modId?: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
};

export type ModDbMachine = {
  recipeType?: string;
  title?: string;
  catalysts?: string[];
  items?: ModDbItem[];
  [key: string]: unknown;
};

export type ModDbIngestParams = {
  catalog_export?: unknown;
  jei_dump?: unknown;
  jar_paths?: string[];
  pack_digest?: string;
  compile_snapshot_id?: string;
  profiles?: unknown[];
  energy_unit?: string;
  [key: string]: unknown;
};

export type ModDbIngestResponse = {
  pack_digest: string;
  counts: { items: number; tags: number; recipes: number; machines: number; [key: string]: unknown };
  compiled_snapshot_id?: string;
  compiled_modes?: number;
  warnings?: string[];
  [key: string]: unknown;
};

export type ModDbSearchParams = {
  q: string;
  pack_digest?: string;
  kind?: ModDbSearchKind;
  limit?: number;
  [key: string]: unknown;
};

export type ModDbSearchResponse = {
  pack_digest: string | null;
  query: string;
  items: ModDbItem[];
  recipes: ModDbRecipe[];
  machines: ModDbMachine[];
  [key: string]: unknown;
};

export type WorldTopologyIngestParams = {
  world_topology: unknown;
  snapshot?: string;
  [key: string]: unknown;
};

export type WorldTopologyIngestResponse = {
  nodes?: unknown[];
  edges?: unknown[];
  power_grids?: unknown[];
  [key: string]: unknown;
};

export type DeltaPlanParams = {
  request: Record<string, unknown>;
  target_grid_id?: string;
  world_factory?: unknown;
  credit_existing_output?: boolean;
  use_grid_headroom?: boolean;
  include_visualization?: boolean;
  snapshot_data?: unknown;
  sim_bridge_export?: unknown;
  simBridgeExport?: unknown;
  [key: string]: unknown;
};

export type DeltaPlanResponse = {
  status?: string;
  delta_plan?: FactoryPlan;
  existing_baseline?: Record<string, unknown>;
  net_target?: Record<string, unknown>;
  diagnostics?: unknown[];
  grid_headroom_used?: number;
  machines_new?: number;
  machines_reuse?: number;
  attachment_points?: Record<string, unknown>;
  overlay_visualization?: unknown;
  [key: string]: unknown;
};

export type IndustrialPlannerClientOptions = {
  baseUrl?: string;
  timeoutMs?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/u, '');
}

export class IndustrialPlannerClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;

  constructor(baseUrlOrOptions: string | IndustrialPlannerClientOptions = {}) {
    const options = typeof baseUrlOrOptions === 'string' ? { baseUrl: baseUrlOrOptions } : baseUrlOrOptions;
    this.baseUrl = trimTrailingSlash(
      options.baseUrl?.trim() || process.env.SIM_PLANNER_URL?.trim() || 'http://127.0.0.1:4325',
    );
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  private async requestJson<T>(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
    validate: (data: unknown) => T | undefined,
    timeoutMs = this.timeoutMs,
  ): Promise<PlannerResult<T>> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        ...(body === undefined ? {} : {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        signal: combined,
      });
    } catch (error) {
      if (timeout.aborted) {
        return {
          ok: false,
          error: { code: 'PLANNER_TIMEOUT', message: `规划器请求超时（${path}，${timeoutMs}ms）` },
        };
      }
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: { code: 'PLANNER_UNAVAILABLE', message: `无法连接规划器 ${this.baseUrl}：${detail}` },
      };
    }
    if (!response.ok) {
      return {
        ok: false,
        error: {
          code: 'PLANNER_HTTP_ERROR',
          message: `规划器返回 HTTP ${response.status}（${path}）`,
          status: response.status,
        },
      };
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (error) {
      if (timeout.aborted) {
        return {
          ok: false,
          error: { code: 'PLANNER_TIMEOUT', message: `规划器请求超时（${path}，${timeoutMs}ms）` },
        };
      }
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: { code: 'PLANNER_BAD_RESPONSE', message: `规划器返回非 JSON 响应：${detail}` },
      };
    }
    const data = validate(parsed);
    if (data === undefined) {
      return {
        ok: false,
        error: { code: 'PLANNER_BAD_RESPONSE', message: `规划器响应格式不符合预期（${path}）` },
      };
    }
    return { ok: true, data };
  }

  health(signal?: AbortSignal) {
    return this.requestJson<PlannerHealth>('GET', '/health', undefined, signal,
      data => isRecord(data) && typeof data.ok === 'boolean' ? data as PlannerHealth : undefined);
  }

  resolve(params: ResolveParams, signal?: AbortSignal) {
    return this.requestJson<ResolveResponse>('POST', '/v1/resolve', params, signal, data => {
      if (!isRecord(data)) return undefined;
      if (data.status !== 'resolved' && data.status !== 'ambiguous' && data.status !== 'unsupported') {
        return undefined;
      }
      return data as ResolveResponse;
    });
  }

  createPlan(params: CreatePlanParams, signal?: AbortSignal) {
    const legacyExport = params.simBridgeExport;
    const liveExport = params.sim_bridge_export ?? legacyExport;
    const { simBridgeExport: _legacy, ...rest } = params;
    const body: Record<string, unknown> = {
      ...rest,
      ...(liveExport === undefined ? {} : { sim_bridge_export: liveExport }),
    };
    delete body.simBridgeExport;
    return this.requestJson<CreatePlanResponse>('POST', '/v1/plans', body, signal, data => {
      if (!isRecord(data)) return undefined;
      if (isRecord(data.plan)) {
        return {
          ...data,
          ...(typeof data.plan_id === 'string' ? { plan_id: data.plan_id } : {}),
          ...(typeof data.status === 'string' ? { status: data.status } : {}),
          plan: data.plan as FactoryPlan,
        };
      }
      if ('solve' in data || 'groups' in data) {
        return { plan: data as FactoryPlan, ...(typeof data.plan_id === 'string' ? { plan_id: data.plan_id } : {}) };
      }
      return undefined;
    });
  }

  verifyPlan(params: VerifyPlanParams, signal?: AbortSignal) {
    return this.requestJson<VerifyPlanResponse>('POST', '/v1/verify', params, signal, data => {
      if (!isRecord(data) || (data.verify !== 'PASS' && data.verify !== 'FAIL')) return undefined;
      if (typeof data.stale !== 'boolean') return undefined;
      return data as VerifyPlanResponse;
    });
  }

  createTradeoff(params: CreateTradeoffParams, signal?: AbortSignal) {
    const legacyExport = params.simBridgeExport as unknown;
    const liveExport = params.sim_bridge_export ?? legacyExport;
    const { simBridgeExport: _legacy, ...rest } = params;
    const body: Record<string, unknown> = {
      ...rest,
      include_visualization: params.include_visualization ?? true,
      ...(liveExport === undefined ? {} : { sim_bridge_export: liveExport }),
    };
    delete body.simBridgeExport;
    return this.requestJson<TradeoffResponse>(
      'POST', '/v1/tradeoff', body, signal,
      data => {
        if (!isRecord(data)) return undefined;
        if (Array.isArray(data.pareto_frontier) || data.schema === 'tradeoff.v1'
          || typeof data.tradeoff_id === 'string') {
          return data as TradeoffResponse;
        }
        return undefined;
      },
      Math.max(this.timeoutMs, 15_000),
    );
  }

  ingestModDb(params: ModDbIngestParams, signal?: AbortSignal) {
    return this.requestJson<ModDbIngestResponse>('POST', '/v1/moddb/ingest', params, signal, data => {
      if (!isRecord(data) || typeof data.pack_digest !== 'string' || !data.pack_digest.trim()) return undefined;
      const counts = isRecord(data.counts) ? data.counts : undefined;
      if (!counts || !['items', 'tags', 'recipes', 'machines']
        .every(key => typeof counts[key] === 'number' && Number.isFinite(counts[key]))) return undefined;
      return data as ModDbIngestResponse;
    });
  }

  searchModDb(params: ModDbSearchParams, signal?: AbortSignal) {
    const query = new URLSearchParams();
    query.set('q', params.q);
    if (params.pack_digest !== undefined) query.set('pack_digest', params.pack_digest);
    if (params.kind !== undefined) query.set('kind', params.kind);
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    return this.requestJson<ModDbSearchResponse>(
      'GET', `/v1/moddb/search?${query.toString()}`, undefined, signal,
      data => {
        if (!isRecord(data) || !Array.isArray(data.items)
          || !Array.isArray(data.recipes) || !Array.isArray(data.machines)) return undefined;
        return {
          ...data,
          pack_digest: typeof data.pack_digest === 'string' ? data.pack_digest : null,
          query: typeof data.query === 'string' ? data.query : params.q,
          items: data.items as ModDbItem[],
          recipes: data.recipes as ModDbRecipe[],
          machines: data.machines as ModDbMachine[],
        };
      },
    );
  }

  ingestWorldTopology(params: WorldTopologyIngestParams, signal?: AbortSignal) {
    return this.requestJson<WorldTopologyIngestResponse>(
      'POST', '/v1/world-factory/ingest-topology', params, signal,
      data => isRecord(data) ? data as WorldTopologyIngestResponse : undefined,
    );
  }

  createDeltaPlan(params: DeltaPlanParams, signal?: AbortSignal) {
    const legacyExport = params.simBridgeExport as unknown;
    const liveExport = params.sim_bridge_export ?? legacyExport;
    const { simBridgeExport: _legacy, ...rest } = params;
    const body: Record<string, unknown> = {
      ...rest,
      credit_existing_output: params.credit_existing_output ?? true,
      use_grid_headroom: params.use_grid_headroom ?? true,
      include_visualization: params.include_visualization ?? true,
      ...(liveExport === undefined ? {} : { sim_bridge_export: liveExport }),
    };
    delete body.simBridgeExport;
    return this.requestJson<DeltaPlanResponse>(
      'POST', '/v1/delta-plan', body, signal,
      data => isRecord(data) ? data as DeltaPlanResponse : undefined,
      Math.max(this.timeoutMs, 15_000),
    );
  }
}
