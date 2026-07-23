import { Pool } from 'pg';
import dotenv from 'dotenv';

dotenv.config();

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn('Warning: DATABASE_URL is not set in environment variables.');
}

export const pool = new Pool({
  connectionString: databaseUrl,
  ssl: databaseUrl && (databaseUrl.includes('localhost') || databaseUrl.includes('127.0.0.1') || databaseUrl.includes('postgres_db'))
    ? false
    : { rejectUnauthorized: false },
});

export const query = (text: string, params?: unknown[]) => pool.query(text, params);

