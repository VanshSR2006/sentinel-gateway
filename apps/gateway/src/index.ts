import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { pool } from './config/db';
import { redis } from './config/redis';

dotenv.config();

const app = express();
const port = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

app.get('/health', async (req, res) => {
  const healthStatus: {
    status: string;
    database: string;
    redis: string;
    timestamp: string;
    error?: string;
  } = {
    status: 'ok',
    database: 'unknown',
    redis: 'unknown',
    timestamp: new Date().toISOString(),
  };

  try {
    await pool.query('SELECT 1');
    healthStatus.database = 'connected';
  } catch (err: any) {
    healthStatus.database = 'disconnected';
    healthStatus.status = 'error';
    healthStatus.error = `DB Error: ${err.message}`;
  }

  try {
    const pingResult = await redis.ping();
    if (pingResult === 'PONG') {
      healthStatus.redis = 'connected';
    } else {
      healthStatus.redis = `unexpected response: ${pingResult}`;
      healthStatus.status = 'error';
    }
  } catch (err: any) {
    healthStatus.redis = 'disconnected';
    healthStatus.status = 'error';
    healthStatus.error = healthStatus.error 
      ? `${healthStatus.error} | Redis Error: ${err.message}`
      : `Redis Error: ${err.message}`;
  }

  const statusCode = healthStatus.status === 'ok' ? 200 : 500;
  res.status(statusCode).json(healthStatus);
});

app.listen(port, () => {
  console.log(`Gateway service starting on port ${port}`);
  console.log(`Healthcheck endpoint available at http://localhost:${port}/health`);
});
