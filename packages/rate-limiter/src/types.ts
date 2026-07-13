export interface Decision {
  allowed: boolean;
  tokensRemaining: number;
  tokensLimit: number;
  retryAfterMs?: number;
  reason?: string;
}

export interface RateLimiter {
  /**
   * Check if a request should be allowed according to rate limiting limits.
   * @param apiKeyId The unique identifier of the API key
   * @param endpoint The endpoint being requested (e.g. '/search')
   * @param limit The base request limit for the window
   * @param windowMs The window duration in milliseconds
   * @param cost The cost of the request (defaults to 1)
   */
  checkLimit(
    apiKeyId: string,
    endpoint: string,
    limit: number,
    windowMs: number,
    cost?: number,
    failOpen?: boolean
  ): Promise<Decision>;
}
