export interface Outcome {
  statusCode: number;
  timestamp?: number;
}

export interface ReputationScore {
  overall: number;
  errorRate: number;
  timingVariance: number;
  sequenceScore: number;
  updatedAt: number;
  updateCount: number;
  reason?: string;
}

export interface ReputationTracker {
  recordOutcome(apiKeyId: string, endpoint: string, outcome: Outcome): Promise<ReputationScore>;
  getReputationScore(apiKeyId: string): Promise<ReputationScore>;
}
