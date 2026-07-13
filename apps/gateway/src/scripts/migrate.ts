import { pool } from '../config/db';
import * as fs from 'fs';
import * as path from 'path';

async function runMigrations() {
  console.log('Running migrations...');
  
  const pathsToTry = [
    path.join(__dirname, '../migrations/001_initial_schema.sql'),
    path.join(process.cwd(), 'src/migrations/001_initial_schema.sql'),
    path.join(process.cwd(), 'apps/gateway/src/migrations/001_initial_schema.sql')
  ];

  let sql = '';
  let foundPath = '';

  for (const p of pathsToTry) {
    if (fs.existsSync(p)) {
      sql = fs.readFileSync(p, 'utf8');
      foundPath = p;
      break;
    }
  }

  if (!sql) {
    console.error(`Could not locate 001_initial_schema.sql. Tried:\n${pathsToTry.join('\n')}`);
    process.exit(1);
  }

  console.log(`Found migration file at: ${foundPath}`);

  try {
    await pool.query(sql);
    console.log('Migrations applied successfully!');
  } catch (error) {
    console.error('Error applying migrations:', error);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

runMigrations();
