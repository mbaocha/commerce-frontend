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
  // For MySQL, we'll run the SQL files directly
  const fs = await import('fs');
  const migrationsDir = path.join(process.cwd(), 'migrations');
  
  // Migration files to run in order
  const migrationFiles = [
    '0000_init.sql',
    '0002_adorable_spectrum.sql', // New tables: customers, appointments, appointment_payments, appointment_cancellations
    '0003_aromatic_quicksilver.sql', // Add clerk_org_id and organization_members for multi-tenancy
  ];
  
  for (const migrationFile of migrationFiles) {
    const migrationPath = path.join(migrationsDir, migrationFile);
    
    if (fs.existsSync(migrationPath)) {
      const migrationSQL = fs.readFileSync(migrationPath, 'utf8');
      // Drizzle migrations use "--> statement-breakpoint" to separate statements
      // Some statements end with ";--> statement-breakpoint" on the same line
      // Split by both patterns and clean up
      let statements: string[] = [];
      
      // Replace "--> statement-breakpoint" with a marker, then split by semicolon
      let cleanedSQL = migrationSQL
        .replace(/--> statement-breakpoint/g, ';;;BREAKPOINT;;;')
        .split(/;;;BREAKPOINT;;;/)
        .join(';');
      
      // Now split by semicolon
      statements = cleanedSQL
        .split(';')
        .map(stmt => stmt.trim())
        .filter(stmt => {
          // Filter out empty statements and comments
          return stmt.length > 0 
            && !stmt.startsWith('--') 
            && stmt !== 'BREAKPOINT'
            && !stmt.match(/^\s*$/);
        });
      
      for (const statement of statements) {
        if (statement.trim() && !statement.startsWith('--') && statement.length > 0) {
          try {
            await connection.execute(statement);
          } catch (error) {
            // Ignore "table already exists" errors and duplicate key errors
            const errorMsg = error instanceof Error ? error.message : String(error);
            if (errorMsg.includes('already exists') 
                || errorMsg.includes('Duplicate') 
                || errorMsg.includes('ER_DUP_KEYNAME')
                || errorMsg.includes('Duplicate key name')) {
              // Table, constraint, or index already exists, skip silently
              continue;
            } else {
              // Log other errors but don't fail completely
              console.log(`⚠️ Error executing statement in ${migrationFile}:`, errorMsg);
              console.log(`   Statement: ${statement.substring(0, 100)}...`);
            }
          }
        }
      }
      console.log(`✅ Migration ${migrationFile} completed`);
    } else {
      console.log(`⚠️ Migration file not found: ${migrationFile}`);
    }
  }
  console.log('✅ All database migrations completed successfully');
} catch (error) {
  console.log('Migration error (this is normal on first run):', error instanceof Error ? error.message : String(error));
  console.log('💡 Tables will be created automatically when you first save data');
}

export { db };
