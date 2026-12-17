
import 'dotenv/config';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import readline from 'node:readline/promises';

const { Pool } = pg;

const ADMIN_EMAIL = 'datingbayra@gmail.com';
const ADMIN_NAME = 'AZUL Administrator';

async function main() {
  const password = process.env.ADMIN_PASSWORD;

  if (!password || password.length < 12 || password.length > 72) {
    throw new Error('Set ADMIN_PASSWORD to a password between 12 and 72 characters.');
  }

  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is missing.');
  }

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: false
  });

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    await client.query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT FALSE
    `);

    const existing = await client.query(
      'SELECT id FROM users WHERE email = $1',
      [ADMIN_EMAIL]
    );

    if (existing.rowCount) {
      throw new Error(
        'This email already exists. No existing account was promoted.'
      );
    }

    const passwordHash = await bcrypt.hash(password, 12);

    const result = await client.query(
      `INSERT INTO users
        (full_name, email, password_hash, status, is_admin)
       VALUES ($1, $2, $3, 'active', TRUE)
       RETURNING id, email`,
      [ADMIN_NAME, ADMIN_EMAIL, passwordHash]
    );

    await client.query(
      'INSERT INTO profiles (user_id) VALUES ($1)',
      [result.rows[0].id]
    );

    await client.query('COMMIT');

    console.log('Independent AZUL admin account created.');
    console.log('Email:', result.rows[0].email);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch(error => {
  console.error('Admin setup failed:', error.message);
  process.exitCode = 1;
});

