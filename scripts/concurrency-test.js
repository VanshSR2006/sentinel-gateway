#!/usr/bin/env node

const autocannon = require('autocannon');

const targetUrl = process.env.TARGET_URL || 'http://localhost:3000';
const apiKey = process.env.TEST_API_KEY || 'concurrency-demo-key';
const requestedMode = process.env.RATE_LIMITER_MODE || 'atomic';
const requestCount = 500;
const connections = 50;
const limit = 100;
// windowMs must match the real server-side window for the /demo/limited route.
// Pass it explicitly via DEMO_WINDOW_MS so this script never has to guess.
const windowMs = Number(process.env.DEMO_WINDOW_MS || 60000);
const runId = `${requestedMode}-${Date.now()}`;
const endpoint = `/demo/limited/${runId}`;
const url = new URL(endpoint, targetUrl).toString();
const counts = new Map();
let requestErrors = 0;

console.log(`Mode: ${requestedMode}`);
console.log(`Target: ${url}`);
console.log(`Window used for slack calculation: ${windowMs}ms`);
console.log(`Sending ${requestCount} requests with ${connections} concurrent connections...`);

const test = autocannon({
  url,
  connections,
  amount: requestCount,
  pipelining: 1,
  headers: {
    'x-api-key': apiKey,
  },
});

test.on('response', (_client, statusCode) => {
  counts.set(statusCode, (counts.get(statusCode) || 0) + 1);
});

test.on('reqError', () => {
  requestErrors += 1;
});

test.on('done', (result) => {
  const allowed = counts.get(200) || 0;
  const throttled = counts.get(429) || 0;
  const unexpected = [...counts.entries()]
    .filter(([statusCode]) => statusCode !== 200 && statusCode !== 429)
    .reduce((total, [, count]) => total + count, 0);

  const durationMs = result.duration * 1000;
  const expectedRefill = Math.ceil((durationMs / windowMs) * limit);
  const maxAllowed = limit + expectedRefill;

  const passed = allowed >= limit && allowed <= maxAllowed
    && throttled + allowed === requestCount
    && requestErrors === 0
    && unexpected === 0;

  console.log('\nConcurrency test result');
  console.log(`  Test duration: ${durationMs.toFixed(0)}ms`);
  console.log(`  Allowed (200): ${allowed}`);
  console.log(`  Throttled (429): ${throttled}`);
  console.log(`  Request errors: ${requestErrors}`);
  console.log(`  Unexpected responses: ${unexpected}`);
  console.log(`  Completed requests: ${result.requests.total}`);
  console.log(`  Limit / expected refill during test: ${limit} / ${expectedRefill} (window: ${windowMs}ms)`);
  console.log(`  ${passed ? 'PASS' : 'FAIL'}: allowed count must be ${limit}-${maxAllowed}.`);

  process.exitCode = passed ? 0 : 1;
});