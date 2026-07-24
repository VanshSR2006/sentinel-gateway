import { resolveStrategy } from '../src/services/resolveStrategy';
import { query } from '../src/config/db';
import { redis } from '../src/config/redis';

jest.mock('../src/config/db', () => ({
  query: jest.fn(),
}));

jest.mock('../src/config/redis', () => ({
  redis: {
    get: jest.fn(),
    set: jest.fn(),
  },
}));

const mockedQuery = query as jest.MockedFunction<typeof query>;
const mockedRedisGet = redis.get as jest.MockedFunction<typeof redis.get>;
const mockedRedisSet = redis.set as jest.MockedFunction<typeof redis.set>;

describe('resolveStrategy', () => {
  const apiKeyId = '11111111-1111-1111-1111-111111111111';
  const endpoint = '/search';

  beforeEach(() => {
    jest.clearAllMocks();
    mockedQuery.mockResolvedValue({
      rows: [{ strategy: 'sliding_window_counter', base_limit: 100, active: true }],
      rowCount: 1,
      command: 'SELECT',
      oid: 0,
      fields: [],
    });
    mockedRedisGet.mockResolvedValue(null);
    mockedRedisSet.mockResolvedValue('OK');
  });

  test('returns override strategy and limit when a matching override exists', async () => {
    mockedQuery.mockResolvedValueOnce({
      rows: [{ strategy: 'token_bucket', base_limit: 50, active: true }],
      rowCount: 1,
      command: 'SELECT',
      oid: 0,
      fields: [],
    });

    const result = await resolveStrategy(apiKeyId, endpoint);

    expect(result).toEqual({
      strategy: 'token_bucket',
      baseLimit: 50,
    });
    expect(mockedQuery).toHaveBeenCalledTimes(1);
    expect(mockedQuery).toHaveBeenCalledWith(
      expect.stringContaining('endpoint_strategy_overrides'),
      [apiKeyId, endpoint]
    );
    expect(mockedRedisSet).toHaveBeenCalledWith(
      `strategyresolve:${apiKeyId}:${endpoint}`,
      { strategy: 'token_bucket', baseLimit: 50, active: true },
      { ex: 30 }
    );
  });

  test('falls back to api_keys defaults when no override exists', async () => {
    mockedQuery.mockResolvedValueOnce({
      rows: [{ strategy: 'sliding_window_counter', base_limit: 100, active: true }],
      rowCount: 1,
      command: 'SELECT',
      oid: 0,
      fields: [],
    });

    const result = await resolveStrategy(apiKeyId, '/other');

    expect(result).toEqual({
      strategy: 'sliding_window_counter',
      baseLimit: 100,
    });
    expect(mockedQuery).toHaveBeenCalledWith(
      expect.stringContaining('LEFT JOIN endpoint_strategy_overrides'),
      [apiKeyId, '/other']
    );
  });

  test('falls back to key default for sub-paths when override is an exact path match only', async () => {
    mockedQuery.mockResolvedValueOnce({
      rows: [{ strategy: 'sliding_window_counter', base_limit: 100, active: true }],
      rowCount: 1,
      command: 'SELECT',
      oid: 0,
      fields: [],
    });

    const result = await resolveStrategy(apiKeyId, '/search/users');

    expect(result).toEqual({
      strategy: 'sliding_window_counter',
      baseLimit: 100,
    });
    expect(mockedQuery).toHaveBeenCalledWith(
      expect.stringContaining('o.path_pattern = $2'),
      [apiKeyId, '/search/users']
    );
  });

  test('uses an active cache entry without querying the database', async () => {
    const cached = {
      strategy: 'sliding_window_log' as const,
      baseLimit: 25,
      active: true,
    };
    mockedRedisGet.mockResolvedValueOnce(cached);

    const result = await resolveStrategy(apiKeyId, endpoint);

    expect(result).toEqual({ strategy: 'sliding_window_log', baseLimit: 25 });
    expect(mockedQuery).not.toHaveBeenCalled();
    expect(mockedRedisSet).not.toHaveBeenCalled();
  });

  test('queries database on cache miss and writes result to cache', async () => {
    mockedRedisGet.mockResolvedValueOnce(null);
    mockedQuery.mockResolvedValueOnce({
      rows: [{ strategy: 'sliding_window_log', base_limit: 75, active: true }],
      rowCount: 1,
      command: 'SELECT',
      oid: 0,
      fields: [],
    });

    const result = await resolveStrategy(apiKeyId, endpoint);

    expect(result).toEqual({
      strategy: 'sliding_window_log',
      baseLimit: 75,
    });
    expect(mockedRedisGet).toHaveBeenCalledWith(`strategyresolve:${apiKeyId}:${endpoint}`);
    expect(mockedQuery).toHaveBeenCalledTimes(1);
    expect(mockedRedisSet).toHaveBeenCalledWith(
      `strategyresolve:${apiKeyId}:${endpoint}`,
      { strategy: 'sliding_window_log', baseLimit: 75, active: true },
      { ex: 30 }
    );
  });

  test('rejects an inactive key returned after a cache miss', async () => {
    mockedQuery.mockResolvedValueOnce({
      rows: [{ strategy: 'token_bucket', base_limit: 50, active: false }],
    } as never);

    await expect(resolveStrategy(apiKeyId, endpoint))
      .rejects.toThrow(`API key is inactive: ${apiKeyId}`);

    expect(mockedRedisGet).toHaveBeenCalledWith(`strategyresolve:${apiKeyId}:${endpoint}`);
    expect(mockedRedisSet).not.toHaveBeenCalled();
  });
});
