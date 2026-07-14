export type AnomalyFeatureName = 'request_rate' | 'error_rate';

export interface AnomalyFeatures {
  /** Unix timestamp in milliseconds. Defaults to the current time. */
  timestamp?: number;
  /** Requests per second. When omitted, it is derived from the prior request timestamp. */
  requestRate?: number;
  /** Current error observation, normally 0 for success or 1 for a 4xx/5xx response. */
  errorRate: number;
}

export interface AnomalyDetectorConfig {
  alpha?: number;
  zScoreThreshold?: number;
  minimumSamples?: number;
  requestRateStandardDeviationFloor?: number;
  errorRateStandardDeviationFloor?: number;
  eventLimit?: number;
  eventTtlMs?: number;
}

export interface AnomalyTrigger {
  feature: AnomalyFeatureName;
  value: number;
  baseline: number;
  zScore: number;
  description: string;
}

export interface AnomalyDetectionResult {
  flagged: boolean;
  requestRate: number;
  errorRate: number;
  sampleCount: number;
  triggers: AnomalyTrigger[];
  reason?: string;
}

export interface AnomalyDetector {
  detectAnomaly(apiKeyId: string, features: AnomalyFeatures): Promise<AnomalyDetectionResult>;
}
