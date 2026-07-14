import { pool } from '../config/db';
import * as fs from 'fs';
import * as path from 'path';

function resolveMigrationsDir(): string {
  const pathsToTry = [
    path.join(__dirname, '../migrations'),
    path.join(process.cwd(), 'src/migrations'),
    path.join(process.cwd(), 'apps/gateway/src/migrations'),
  ];

  for (const dir of pathsToTry) {
    if (fs.existsSync(dir)) {
      return dir;
    }
  }

  console.error(`Could not locate migrations directory. Tried:\n${pathsToTry.join('\n')}`);
  process.exit(1);
}

async function runMigrations() {
  console.log('Running migrations...');

  const migrationsDir = resolveMigrationsDir();
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort();

  if (migrationFiles.length === 0) {
    console.error(`No migration files found in: ${migrationsDir}`);
    process.exit(1);
  }

  try {
    for (const file of migrationFiles) {
      const filePath = path.join(migrationsDir, file);
      const sql = fs.readFileSync(filePath, 'utf8');
      console.log(`Applying migration: ${file}`);
      await pool.query(sql);
    }
    console.log('Migrations applied successfully!');
  } catch (error) {
    console.error('Error applying migrations:', error);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

runMigrations();
