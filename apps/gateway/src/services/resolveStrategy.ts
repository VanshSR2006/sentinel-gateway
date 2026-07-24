import { query } from '../config/db';
import { redis } from '../config/redis';

export type StrategyName = 'token_bucket' | 'sliding_window_log' | 'sliding_window_counter';

export interface ResolvedStrategy {
  strategy: StrategyName;
  baseLimit: number;
}

interface CachedStrategy extends ResolvedStrategy {
  active: boolean;
}

const CACHE_TTL_SECONDS = 30;

function buildCacheKey(apiKeyId: string, endpoint: string): string {
  return `strategyresolve:${apiKeyId}:${endpoint}`;
}

async function fetchStrategyFromDb(
  apiKeyId: string,
  endpoint: string
): Promise<ResolvedStrategy> {
  const result = await query(
    `SELECT
       COALESCE(o.strategy, ak.strategy) AS strategy,
       COALESCE(o.base_limit, ak.base_limit) AS base_limit,
       ak.active
     FROM api_keys ak
     LEFT JOIN endpoint_strategy_overrides o
       ON o.api_key_id = ak.id AND o.path_pattern = $2
     WHERE ak.id = $1`,
    [apiKeyId, endpoint]
  );

  if (result.rows.length === 0) {
    throw new Error(`API key not found: ${apiKeyId}`);
  }

  const row = result.rows[0] as { strategy: StrategyName; base_limit: number; active: boolean };

  if (!row.active) {
    throw new Error(`API key is inactive: ${apiKeyId}`);
  }

  return {
    strategy: row.strategy,
    baseLimit: row.base_limit,
  };
}

export async function resolveStrategy(
  apiKeyId: string,
  endpoint: string
): Promise<ResolvedStrategy> {
  const cacheKey = buildCacheKey(apiKeyId, endpoint);

  try {
    const cached = await redis.get<CachedStrategy>(cacheKey);
    if (cached && typeof cached.active === 'boolean') {
      if (!cached.active) {
        throw new Error(`API key is inactive: ${apiKeyId}`);
      }
      return { strategy: cached.strategy, baseLimit: cached.baseLimit };
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error reading strategy resolve cache:', message);
  }

  const resolved = await fetchStrategyFromDb(apiKeyId, endpoint);

  try {
    await redis.set(cacheKey, { ...resolved, active: true }, { ex: CACHE_TTL_SECONDS });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error writing strategy resolve cache:', message);
  }

  return resolved;
}
