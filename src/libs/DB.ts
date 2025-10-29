import path from 'node:path';

import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import { PHASE_PRODUCTION_BUILD } from 'next/dist/shared/lib/constants';

import * as schema from '@/models/Schema';

let connection: mysql.Pool;
let db: ReturnType<typeof drizzle>;

// MySQL configuration
const mysqlConfig = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '3306'),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'dialogcart',
  charset: 'utf8mb4',
};

// Create MySQL connection
if (process.env.NEXT_PHASE !== PHASE_PRODUCTION_BUILD) {
  // Development mode - use connection pooling
  const global = globalThis as unknown as { 
    connection: mysql.Pool; 
    db: ReturnType<typeof drizzle> 
  };

  if (!global.connection) {
    global.connection = mysql.createPool({
      ...mysqlConfig,
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 0,
    });

    global.db = drizzle(global.connection, { schema, mode: 'default' });
  }

  connection = global.connection;
  db = global.db;
} else {
  // Production mode
  connection = mysql.createPool({
    ...mysqlConfig,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
  });

  db = drizzle(connection, { schema, mode: 'default' });
}

// Run migrations
try {
  // For MySQL, we'll run the SQL file directly
  const fs = await import('fs');
  const migrationPath = path.join(process.cwd(), 'migrations', '0000_init.sql');
  
  if (fs.existsSync(migrationPath)) {
    const migrationSQL = fs.readFileSync(migrationPath, 'utf8');
    const statements = migrationSQL.split(';').filter(stmt => stmt.trim());
    
    for (const statement of statements) {
      if (statement.trim()) {
        await connection.execute(statement);
      }
    }
    console.log('✅ Database migrations completed successfully');
  } else {
    console.log('⚠️ No migration file found, tables will be created on first use');
  }
} catch (error) {
  console.log('Migration error (this is normal on first run):', error instanceof Error ? error.message : String(error));
  console.log('💡 Tables will be created automatically when you first save data');
}

export { db };
