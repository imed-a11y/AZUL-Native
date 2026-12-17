import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { S3Client, PutObjectCommand, DeleteObjectCommand, HeadObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';

const { Pool } = pg;
const app = express();
app.set('trust proxy', 'loopback');
const port = Number(process.env.PORT || 8080);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters.');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false });
const spaces = process.env.SPACES_ENDPOINT && process.env.SPACES_BUCKET ? new S3Client({
  endpoint: process.env.SPACES_ENDPOINT, region: process.env.SPACES_REGION || 'us-east-1',
  credentials: { accessKeyId: process.env.SPACES_KEY || '', secretAccessKey: process.env.SPACES_SECRET || '' },
  forcePathStyle: false
}) : null;

app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin: (origin, cb) => {
  const allowed = (process.env.CORS_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
  if (!origin || allowed.length === 0 || allowed.includes(origin)) return cb(null, true);
  return cb(new Error('Origin not allowed'));
} }));
app.use(express.json({ limit: '1mb' }));
app.use('/api/', rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: 'draft-7', legacyHeaders: false }));
// TEMPORARILY DISABLED: auth rate limiter

const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const tokenFor = user => jwt.sign({ sub: user.id, email: user.email }, jwtSecret, { expiresIn: '7d', issuer: 'azul-api', audience: 'azul-android' });
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'datingbayra@gmail.com').trim().toLowerCase();
let adminSchemaPromise;
async function ensureAdminSchema() {
  if (!adminSchemaPromise) adminSchemaPromise = pool.query(`
    CREATE TABLE IF NOT EXISTS admin_accounts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email varchar(254) NOT NULL UNIQUE,
      password_hash varchar(100) NOT NULL,
      full_name varchar(80) NOT NULL DEFAULT 'AZUL Administrator',
      status varchar(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
      created_at timestamptz NOT NULL DEFAULT now(),
      last_login_at timestamptz
    );
  `);
  return adminSchemaPromise;
}
const adminTokenFor = admin => jwt.sign(
  { sub: admin.id, email: admin.email, role: 'admin' }, jwtSecret,
  { expiresIn: '8h', issuer: 'azul-admin-api', audience: 'azul-admin' }
);
const adminAuth = asyncRoute(async (req, res, next) => {
  const value = req.headers.authorization || '';
  if (!value.startsWith('Bearer ')) return res.status(401).json({error:'ADMIN_AUTH_REQUIRED'});
  try {
    const payload = jwt.verify(value.slice(7), jwtSecret, {issuer:'azul-admin-api', audience:'azul-admin'});
    await ensureAdminSchema();
    const found = await pool.query('SELECT id,email,full_name FROM admin_accounts WHERE id=$1 AND email=$2 AND status=$3', [payload.sub, ADMIN_EMAIL, 'active']);
    if (!found.rowCount) return res.status(403).json({error:'ADMIN_ACCESS_DENIED'});
    req.admin = found.rows[0];
    next();
  } catch { return res.status(401).json({error:'INVALID_ADMIN_SESSION'}); }
});

const auth = asyncRoute(async (req, res, next) => {
  const value = req.headers.authorization || '';
  if (!value.startsWith('Bearer ')) return res.status(401).json({ error: 'AUTH_REQUIRED' });
  try {
    const payload = jwt.verify(value.slice(7), jwtSecret, { issuer: 'azul-api', audience: 'azul-android' });
    const result = await pool.query('SELECT id, full_name, email, created_at FROM users WHERE id=$1 AND status=$2', [payload.sub, 'active']);
    if (!result.rowCount) return res.status(401).json({ error: 'INVALID_SESSION' });
    req.user = result.rows[0]; next();
  } catch { return res.status(401).json({ error: 'INVALID_SESSION' }); }
});

app.get('/health', asyncRoute(async (_req, res) => {
  await pool.query('SELECT 1');
  res.json({ status: 'ok', service: 'azul-api', database: 'connected' });
}));

const registerSchema = z.object({
  fullName: z.string().trim().min(2).max(80),
  email: z.string().trim().email().max(254).transform(v => v.toLowerCase()),
  password: z.string().min(10).max(72),
  age: z.number().int().min(18).max(100).optional().nullable(),
  gender: z.enum(['male', 'female']).optional().nullable(),
  country: z.string().trim().min(2).max(80).optional(),
  city: z.string().trim().min(2).max(100).optional()
});
app.post('/api/auth/register', asyncRoute(async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT', details: parsed.error.flatten() });
  const { fullName, email, password, age, gender, country, city } = parsed.data;
  const hash = await bcrypt.hash(password, 12);
  try {
    const result = await pool.query(
      `INSERT INTO users(full_name,email,password_hash,age,gender,country) VALUES($1,$2,$3,$4,$5,$6)
       RETURNING id,full_name,email,age,gender,country,created_at`,
      [fullName, email, hash, age, gender, country || null]
    );
    const user = result.rows[0];
    await pool.query('INSERT INTO profiles(user_id,city) VALUES($1,$2)', [user.id, city || null]);
    res.status(201).json({ token: tokenFor(user), user });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'EMAIL_ALREADY_REGISTERED' });
    throw e;
  }
}));

const loginSchema = z.object({ email: z.string().trim().email().transform(v => v.toLowerCase()), password: z.string().min(1).max(72) });
app.post('/api/auth/login', asyncRoute(async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT' });
  const result = await pool.query('SELECT id,full_name,email,password_hash,age,gender,country,created_at FROM users WHERE email=$1 AND status=$2', [parsed.data.email, 'active']);
  const user = result.rows[0];
  if (!user || !(await bcrypt.compare(parsed.data.password, user.password_hash))) return res.status(401).json({ error: 'INVALID_CREDENTIALS' });
  delete user.password_hash;
  res.json({ token: tokenFor(user), user });
}));

app.post('/api/admin/login', asyncRoute(async (req, res) => {
  await ensureAdminSchema();
  const parsed = z.object({email:z.string().trim().email().transform(v=>v.toLowerCase()), password:z.string().min(1).max(72)}).strict().safeParse(req.body);
  if (!parsed.success || parsed.data.email !== ADMIN_EMAIL) return res.status(401).json({error:'INVALID_ADMIN_CREDENTIALS'});
  const found = await pool.query('SELECT id,email,full_name,password_hash FROM admin_accounts WHERE email=$1 AND status=$2', [ADMIN_EMAIL,'active']);
  const admin = found.rows[0];
  if (!admin || !(await bcrypt.compare(parsed.data.password, admin.password_hash))) return res.status(401).json({error:'INVALID_ADMIN_CREDENTIALS'});
  await pool.query('UPDATE admin_accounts SET last_login_at=now() WHERE id=$1',[admin.id]);
  res.json({token:adminTokenFor(admin),admin:{id:admin.id,email:admin.email,full_name:admin.full_name}});
}));

app.get('/api/admin/me', adminAuth, (req,res) => res.json({admin:req.admin}));
app.get('/api/admin/overview', adminAuth, asyncRoute(async (_req,res) => {
  const [total,active,disabled,recent] = await Promise.all([
    pool.query('SELECT count(*)::int AS count FROM users'),
    pool.query("SELECT count(*)::int AS count FROM users WHERE status='active'"),
    pool.query("SELECT count(*)::int AS count FROM users WHERE status<>'active'"),
    pool.query('SELECT id,full_name,email,status,created_at FROM users ORDER BY created_at DESC LIMIT 10')
  ]);
  res.json({stats:{totalUsers:total.rows[0].count,activeUsers:active.rows[0].count,otherUsers:disabled.rows[0].count},recentUsers:recent.rows});
}));
app.get('/api/admin/users', adminAuth, asyncRoute(async (req,res) => {
  const limit=Math.min(Math.max(Number(req.query.limit)||50,1),100);
  const q=String(req.query.q||'').trim().slice(0,100);
  const result=await pool.query(`SELECT id,full_name,email,status,created_at FROM users
    WHERE ($1='' OR email ILIKE '%'||$1||'%' OR full_name ILIKE '%'||$1||'%')
    ORDER BY created_at DESC LIMIT $2`,[q,limit]);
  res.json({users:result.rows});
}));

app.get('/api/me', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(`SELECT u.id,u.full_name,u.email,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified,
    COALESCE((SELECT json_agg(json_build_object('id',ph.id,'url',ph.public_url,'position',ph.position,'isPrimary',ph.is_primary) ORDER BY ph.is_primary DESC,ph.position,ph.created_at)
      FROM profile_photos ph WHERE ph.user_id=u.id), '[]'::json) AS photos
    FROM users u LEFT JOIN profiles p ON p.user_id=u.id WHERE u.id=$1`, [req.user.id]);
  res.json({ user: result.rows[0] });
}));

app.get('/api/profiles', auth, asyncRoute(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);
  const radiusKm = Math.min(Math.max(Number(req.query.radiusKm) || 0, 0), 20000);
  const me = await pool.query('SELECT latitude,longitude FROM profiles WHERE user_id=$1', [req.user.id]);
  const own = me.rows[0] || {};
  const hasLocation = Number.isFinite(Number(own.latitude)) && Number.isFinite(Number(own.longitude)) &&
    own.latitude !== null && own.longitude !== null;
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified,
       COALESCE((SELECT json_agg(ph.public_url ORDER BY ph.is_primary DESC,ph.position,ph.created_at) FROM profile_photos ph WHERE ph.user_id=u.id), CASE WHEN p.avatar_url IS NULL THEN '[]'::json ELSE json_build_array(p.avatar_url) END) AS photos,
       p.latitude,p.longitude,
       CASE WHEN $2::boolean AND p.latitude IS NOT NULL AND p.longitude IS NOT NULL
         THEN 6371 * 2 * ASIN(SQRT(
           POWER(SIN(RADIANS(p.latitude - $3::float8)/2),2) +
           COS(RADIANS($3::float8))*COS(RADIANS(p.latitude))*
           POWER(SIN(RADIANS(p.longitude - $4::float8)/2),2)
         )) ELSE NULL END AS distance_km
     FROM users u JOIN profiles p ON p.user_id=u.id
     WHERE u.status='active' AND u.id<>$1 AND p.visibility='public' AND p.account_state='active'
       AND ($2::boolean = false OR ($3::float8 IS NOT NULL AND $4::float8 IS NOT NULL))
       AND ($5::float8 = 0 OR (p.latitude IS NOT NULL AND p.longitude IS NOT NULL AND
         6371 * 2 * ASIN(SQRT(
           POWER(SIN(RADIANS(p.latitude - $3::float8)/2),2) +
           COS(RADIANS($3::float8))*COS(RADIANS(p.latitude))*
           POWER(SIN(RADIANS(p.longitude - $4::float8)/2),2)
         )) <= $5::float8))
     ORDER BY distance_km ASC NULLS LAST, p.updated_at DESC LIMIT $6`,
    [req.user.id, hasLocation, hasLocation ? own.latitude : 0, hasLocation ? own.longitude : 0, radiusKm, limit]);
  res.json({ profiles: result.rows, locationEnabled: hasLocation, radiusKm });
}));

app.patch('/api/me/location', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_LOCATION' });
  const { latitude, longitude } = parsed.data;
  const result = await pool.query(
    `UPDATE profiles SET latitude=$2,longitude=$3,location_updated_at=now(),updated_at=now()
     WHERE user_id=$1 RETURNING latitude,longitude,location_updated_at`,
    [req.user.id, latitude, longitude]);
  res.json({ location: result.rows[0] });
}));

app.delete('/api/me/location', auth, asyncRoute(async (req, res) => {
  await pool.query(
    'UPDATE profiles SET latitude=NULL,longitude=NULL,location_updated_at=NULL,updated_at=now() WHERE user_id=$1',
    [req.user.id]);
  res.json({ locationRemoved: true });
}));

app.patch('/api/me/profile', auth, asyncRoute(async (req, res) => {
  const schema = z.object({
    fullName: z.string().trim().min(1).max(80).optional(),
    age: z.number().int().min(18).max(100).optional(),
    bio: z.string().max(500).optional(),
    city: z.string().max(100).optional(),
    avatarUrl: z.string().url().max(1000).optional(),
    onboardingProfile: z.record(z.string(), z.unknown()).optional()
  }).strict();

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT', details: parsed.error.flatten() });

  const { fullName, age, bio, city, avatarUrl, onboardingProfile } = parsed.data;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const userResult = await client.query(
      `UPDATE users
       SET full_name=COALESCE($2,full_name),
           age=COALESCE($3,age)
       WHERE id=$1
       RETURNING id,full_name,age`,
      [req.user.id, fullName ?? null, age ?? null]
    );

    if (!userResult.rowCount) {
      const error = new Error('USER_NOT_FOUND');
      error.status = 404;
      throw error;
    }

    const profileResult = await client.query(
      `INSERT INTO profiles (user_id,bio,city,avatar_url)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id) DO UPDATE SET
         bio=CASE WHEN $2::text IS NULL THEN profiles.bio ELSE EXCLUDED.bio END,
         city=CASE WHEN $3::text IS NULL THEN profiles.city ELSE EXCLUDED.city END,
         avatar_url=CASE WHEN $4::text IS NULL THEN profiles.avatar_url ELSE EXCLUDED.avatar_url END,
         updated_at=now()
       RETURNING user_id,bio,city,avatar_url,verified`,
      [req.user.id, bio ?? null, city ?? null, avatarUrl ?? null]
    );

    let savedSettings = null;
    if (onboardingProfile !== undefined) {
      const settingsResult = await client.query(
        'SELECT settings FROM user_settings WHERE user_id=$1 FOR UPDATE',
        [req.user.id]
      );
      const currentSettings = settingsResult.rows[0]?.settings || {};
      const currentOnboarding = currentSettings.onboardingProfile || {};
      const nextSettings = {
        ...currentSettings,
        onboardingProfile: { ...currentOnboarding, ...onboardingProfile }
      };
      delete nextSettings.passcode;

      const saved = await client.query(
        `INSERT INTO user_settings(user_id,settings,updated_at)
         VALUES($1,$2::jsonb,now())
         ON CONFLICT(user_id) DO UPDATE
         SET settings=EXCLUDED.settings,updated_at=now()
         RETURNING settings`,
        [req.user.id, JSON.stringify(nextSettings)]
      );
      savedSettings = saved.rows[0].settings;
    }

    await client.query('COMMIT');
    res.json({
      user: userResult.rows[0],
      profile: profileResult.rows[0],
      ...(savedSettings ? { settings: savedSettings } : {})
    });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/likes/:userId', auth, asyncRoute(async (req, res) => {
  if (req.params.userId === req.user.id) return res.status(400).json({ error: 'CANNOT_LIKE_SELF' });
  await pool.query('INSERT INTO likes(from_user_id,to_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.user.id, req.params.userId]);
  const reciprocal = await pool.query('SELECT 1 FROM likes WHERE from_user_id=$1 AND to_user_id=$2', [req.params.userId, req.user.id]);
  let match = null;
  if (reciprocal.rowCount) {
    const ids = [req.user.id, req.params.userId].sort();
    const created = await pool.query('INSERT INTO matches(user_a, user_b) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id', ids);
    const found = created.rowCount ? created : await pool.query('SELECT id FROM matches WHERE user_a=$1 AND user_b=$2', ids);
    match = { id: found.rows[0].id };
  }
  res.status(201).json({ liked: true, match });
}));

app.post('/api/chats', auth, asyncRoute(async (req, res) => {
  await ensureSafetySchema();
  const parsed = z.object({ partnerId: z.string().uuid() }).strict().safeParse(req.body);
  if (!parsed.success || parsed.data.partnerId === req.user.id) return res.status(400).json({ error: 'INVALID_INPUT' });
  const ids = [req.user.id, parsed.data.partnerId].sort();
  const blocked = await pool.query('SELECT 1 FROM user_blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1)', ids);
  if (blocked.rowCount) return res.status(403).json({error:'USER_BLOCKED'});
  const eligible = await pool.query(
    `SELECT EXISTS(SELECT 1 FROM matches WHERE user_a=$1 AND user_b=$2)
       OR EXISTS(SELECT 1 FROM compliments WHERE status='replied'
         AND ((sender_id=$1 AND receiver_id=$2) OR (sender_id=$2 AND receiver_id=$1))) AS allowed`,
    ids
  );
  if (!eligible.rows[0]?.allowed) return res.status(403).json({ error: 'REAL_REPLY_OR_MATCH_REQUIRED' });
  const created = await pool.query(
    `INSERT INTO chats(user_a,user_b) VALUES($1,$2)
     ON CONFLICT(user_a,user_b) DO UPDATE SET user_a=EXCLUDED.user_a
     RETURNING id,user_a,user_b,created_at`, ids
  );
  res.status(200).json({ chat: created.rows[0] });
}));

app.get('/api/community/posts', auth, asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT p.id,p.author_id,u.full_name,p.body,p.created_at,
      (SELECT count(*)::int FROM post_likes l WHERE l.post_id=p.id) AS likes_count,
      (SELECT count(*)::int FROM post_comments c WHERE c.post_id=p.id) AS comments_count
     FROM community_posts p JOIN users u ON u.id=p.author_id
     ORDER BY p.created_at DESC LIMIT 50`);
  res.json({ posts: result.rows });
}));

app.post('/api/community/posts', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ body: z.string().trim().min(1).max(3000) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT' });
  const result = await pool.query('INSERT INTO community_posts(author_id,body) VALUES($1,$2) RETURNING id,author_id,body,created_at', [req.user.id, parsed.data.body]);
  res.status(201).json({ post: result.rows[0] });
}));


let safetySchemaPromise;
async function ensureSafetySchema() {
  if (!safetySchemaPromise) safetySchemaPromise = pool.query(`
    CREATE TABLE IF NOT EXISTS user_blocks (
      blocker_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      blocked_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (blocker_id, blocked_id),
      CHECK (blocker_id <> blocked_id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_blocks_blocked ON user_blocks(blocked_id);
  `);
  return safetySchemaPromise;
}

app.post('/api/users/:partnerId/block', auth, asyncRoute(async (req,res) => {
  const partnerId=req.params.partnerId;
  if (!z.string().uuid().safeParse(partnerId).success || partnerId===req.user.id)
    return res.status(400).json({error:'INVALID_PARTNER'});
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`CREATE TABLE IF NOT EXISTS user_blocks (
      blocker_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      blocked_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (blocker_id, blocked_id), CHECK (blocker_id <> blocked_id)
    )`);
    await client.query('INSERT INTO user_blocks(blocker_id,blocked_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[req.user.id,partnerId]);
    const chats=await client.query('SELECT id FROM chats WHERE (user_a=$1 AND user_b=$2) OR (user_a=$2 AND user_b=$1)',[req.user.id,partnerId]);
    for (const row of chats.rows) await client.query('DELETE FROM messages WHERE chat_id=$1',[row.id]);
    await client.query('DELETE FROM chats WHERE (user_a=$1 AND user_b=$2) OR (user_a=$2 AND user_b=$1)',[req.user.id,partnerId]);
    await client.query('DELETE FROM matches WHERE (user_a=$1 AND user_b=$2) OR (user_a=$2 AND user_b=$1)',[req.user.id,partnerId]);
    await client.query('DELETE FROM compliments WHERE (sender_id=$1 AND receiver_id=$2) OR (sender_id=$2 AND receiver_id=$1)',[req.user.id,partnerId]);
    await client.query('DELETE FROM likes WHERE (from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)',[req.user.id,partnerId]);
    await client.query('COMMIT');
    res.json({success:true,blocked:true,partnerId});
  } catch(e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }
}));

app.delete('/api/chats/partner/:partnerId', auth, asyncRoute(async (req,res) => {
  const partnerId=req.params.partnerId;
  if (!z.string().uuid().safeParse(partnerId).success || partnerId===req.user.id)
    return res.status(400).json({error:'INVALID_PARTNER'});
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    const chats=await client.query('SELECT id FROM chats WHERE (user_a=$1 AND user_b=$2) OR (user_a=$2 AND user_b=$1)',[req.user.id,partnerId]);
    for (const row of chats.rows) await client.query('DELETE FROM messages WHERE chat_id=$1',[row.id]);
    await client.query('DELETE FROM chats WHERE (user_a=$1 AND user_b=$2) OR (user_a=$2 AND user_b=$1)',[req.user.id,partnerId]);
    await client.query('DELETE FROM matches WHERE (user_a=$1 AND user_b=$2) OR (user_a=$2 AND user_b=$1)',[req.user.id,partnerId]);
    await client.query('DELETE FROM compliments WHERE (sender_id=$1 AND receiver_id=$2) OR (sender_id=$2 AND receiver_id=$1)',[req.user.id,partnerId]);
    await client.query('DELETE FROM likes WHERE (from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)',[req.user.id,partnerId]);
    await client.query('COMMIT');
    res.json({success:true,deleted:true,partnerId});
  } catch(e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }
}));

app.get('/api/chats', auth, asyncRoute(async (req, res) => {
  await ensureSafetySchema();
  const result = await pool.query(
    `SELECT c.id,c.created_at,
      CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END AS partner_id,
      COALESCE(NULLIF(BTRIM(u.full_name),''),'') AS partner_name,
      COALESCE((SELECT NULLIF(BTRIM(ph.public_url),'') FROM profile_photos ph WHERE ph.user_id=u.id ORDER BY ph.is_primary DESC,ph.position ASC,ph.created_at ASC LIMIT 1),NULLIF(BTRIM(p.avatar_url),'')) AS partner_avatar,p.city AS partner_city,
      (SELECT body FROM messages m WHERE m.chat_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS last_message
     FROM chats c
     JOIN users u ON u.id=CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END
     LEFT JOIN profiles p ON p.user_id=u.id
     WHERE (c.user_a=$1 OR c.user_b=$1)
       AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id=$1 AND b.blocked_id=CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END)
       AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id=CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END AND b.blocked_id=$1)
     ORDER BY c.created_at DESC`, [req.user.id]);
  res.json({ chats: result.rows });
}));

app.get('/api/chats/:chatId/messages', auth, asyncRoute(async (req, res) => {
  const member = await pool.query('SELECT 1 FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)', [req.params.chatId, req.user.id]);
  if (!member.rowCount) return res.status(404).json({ error: 'CHAT_NOT_FOUND' });
  await ensureRealtimeSchema();
  const result = await pool.query('SELECT m.id,m.sender_id,m.body,m.created_at,a.object_key,a.content_type,a.duration_seconds FROM messages m LEFT JOIN message_audio a ON a.message_id=m.id WHERE m.chat_id=$1 ORDER BY m.created_at ASC LIMIT 200', [req.params.chatId]);
  const messages = await Promise.all(result.rows.map(async m => ({...m,type:m.object_key?'voice':'text',audioUrl:m.object_key?await getSignedUrl(spaces,new GetObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:m.object_key}),{expiresIn:600}):null})));
  res.json({ messages });
}));

app.post('/api/chats/:chatId/messages', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ body: z.string().trim().min(1).max(4000) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT' });
  const member = await pool.query('SELECT 1 FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)', [req.params.chatId, req.user.id]);
  if (!member.rowCount) return res.status(404).json({ error: 'CHAT_NOT_FOUND' });
  const result = await pool.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3) RETURNING id,sender_id,body,created_at', [req.params.chatId, req.user.id, parsed.data.body]);
  res.status(201).json({ message: result.rows[0] });
}));


// Cloud-first account state and profile actions.
app.get('/api/me/account-state', auth, asyncRoute(async (req, res) => {
  const r = await pool.query('SELECT visibility, account_state FROM profiles WHERE user_id=$1', [req.user.id]);
  res.json({ accountState: r.rows[0] || { visibility: 'public', account_state: 'active' } });
}));

app.patch('/api/me/account-action', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ action: z.enum(['start_again','hide_profile','take_break','met_partner','resume']) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_ACTION' });
  const action = parsed.data.action;
  if (action === 'start_again') {
    await pool.query('BEGIN');
    try {
      await pool.query('DELETE FROM likes WHERE from_user_id=$1', [req.user.id]);
      await pool.query('DELETE FROM profile_actions WHERE actor_id=$1', [req.user.id]);
      await pool.query("UPDATE profiles SET visibility='public',account_state='active',updated_at=now() WHERE user_id=$1", [req.user.id]);
      await pool.query('COMMIT');
    } catch (e) { await pool.query('ROLLBACK'); throw e; }
  } else if (action === 'hide_profile') {
    await pool.query("UPDATE profiles SET visibility='private',account_state='hidden',updated_at=now() WHERE user_id=$1", [req.user.id]);
  } else if (action === 'take_break') {
    await pool.query("UPDATE profiles SET visibility='private',account_state='paused',updated_at=now() WHERE user_id=$1", [req.user.id]);
  } else if (action === 'met_partner') {
    await pool.query("UPDATE profiles SET visibility='private',account_state='partner_found',updated_at=now() WHERE user_id=$1", [req.user.id]);
  } else {
    await pool.query("UPDATE profiles SET visibility='public',account_state='active',updated_at=now() WHERE user_id=$1", [req.user.id]);
  }
  const state = await pool.query('SELECT visibility,account_state FROM profiles WHERE user_id=$1', [req.user.id]);
  res.json({ success: true, accountState: state.rows[0] });
}));

app.post('/api/me/profile-actions/:targetId', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ action: z.enum(['pass','compliment']) }).safeParse(req.body);
  if (!parsed.success || !z.string().uuid().safeParse(req.params.targetId).success || req.params.targetId === req.user.id)
    return res.status(400).json({ error: 'INVALID_ACTION' });
  await pool.query('INSERT INTO profile_actions(actor_id,target_id,action) VALUES($1,$2,$3) ON CONFLICT(actor_id,target_id,action) DO NOTHING', [req.user.id, req.params.targetId, parsed.data.action]);
  res.status(201).json({ success: true, action: parsed.data.action });
}));

// Real, database-backed compliments. Only the recipient can reply.
app.post('/api/compliments', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ receiverId: z.string().uuid(), body: z.string().trim().min(1).max(1000) }).strict().safeParse(req.body);
  if (!parsed.success || parsed.data.receiverId === req.user.id) return res.status(400).json({ error: 'INVALID_COMPLIMENT' });
  const target = await pool.query(
    `SELECT u.id FROM users u JOIN profiles p ON p.user_id=u.id
     WHERE u.id=$1 AND u.status='active' AND p.visibility='public' AND p.account_state='active'`,
    [parsed.data.receiverId]
  );
  if (!target.rowCount) return res.status(404).json({ error: 'PROFILE_NOT_AVAILABLE' });
  const saved = await pool.query(
    `INSERT INTO compliments(sender_id,receiver_id,body) VALUES($1,$2,$3)
     RETURNING id,sender_id,receiver_id,body,status,created_at`,
    [req.user.id, parsed.data.receiverId, parsed.data.body]
  );
  res.status(201).json({ compliment: saved.rows[0] });
}));

app.get('/api/compliments/inbox', auth, asyncRoute(async (req, res) => {
  await ensureSafetySchema();
  const result = await pool.query(
    `SELECT c.id,c.sender_id,c.body,c.status,c.created_at,c.replied_at,c.reply_body,
       COALESCE(NULLIF(BTRIM(u.full_name),''),'عضو AZUL') AS sender_name,
       COALESCE((SELECT NULLIF(BTRIM(ph.public_url),'') FROM profile_photos ph WHERE ph.user_id=u.id ORDER BY ph.is_primary DESC,ph.position ASC,ph.created_at ASC LIMIT 1),NULLIF(BTRIM(p.avatar_url),'')) AS sender_avatar
     FROM compliments c JOIN users u ON u.id=c.sender_id
     LEFT JOIN profiles p ON p.user_id=u.id
     WHERE c.receiver_id=$1 AND c.status='pending'
       AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id=$1 AND b.blocked_id=c.sender_id)
       AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id=c.sender_id AND b.blocked_id=$1)
     ORDER BY c.created_at DESC LIMIT 100`,
    [req.user.id]
  );
  res.json({ compliments: result.rows });
}));

app.get('/api/compliments/sent', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT c.id,c.receiver_id,c.body,c.status,c.created_at,c.replied_at,c.reply_body,
       COALESCE(NULLIF(BTRIM(u.full_name),''),'عضو AZUL') AS receiver_name,
       COALESCE((SELECT NULLIF(BTRIM(ph.public_url),'') FROM profile_photos ph WHERE ph.user_id=u.id ORDER BY ph.is_primary DESC,ph.position ASC,ph.created_at ASC LIMIT 1),NULLIF(BTRIM(p.avatar_url),'')) AS receiver_avatar
     FROM compliments c JOIN users u ON u.id=c.receiver_id
     LEFT JOIN profiles p ON p.user_id=u.id
     WHERE c.sender_id=$1 ORDER BY c.created_at DESC LIMIT 100`,
    [req.user.id]
  );
  res.json({ compliments: result.rows });
}));

app.post('/api/compliments/:complimentId/reply', auth, asyncRoute(async (req, res) => {
  await ensureSafetySchema();
  if (!z.string().uuid().safeParse(req.params.complimentId).success) return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const parsed = z.object({ body: z.string().trim().min(1).max(1000) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_REPLY' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query('SELECT sender_id FROM compliments WHERE id=$1 AND receiver_id=$2 AND status=\'pending\' FOR UPDATE',[req.params.complimentId,req.user.id]);
    if (!existing.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'PENDING_COMPLIMENT_NOT_FOUND'}); }
    const blocked = await client.query('SELECT 1 FROM user_blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1)',[req.user.id,existing.rows[0].sender_id]);
    if (blocked.rowCount) { await client.query('ROLLBACK'); return res.status(403).json({error:'USER_BLOCKED'}); }
    const updated = await client.query(
      `UPDATE compliments SET status='replied',reply_body=$3,replied_at=now()
       WHERE id=$1 AND receiver_id=$2 AND status='pending'
       RETURNING id,sender_id,receiver_id,body,reply_body,status,created_at,replied_at`,
      [req.params.complimentId, req.user.id, parsed.data.body]
    );
    if (!updated.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PENDING_COMPLIMENT_NOT_FOUND' });
    }
    const compliment = updated.rows[0];
    const ids = [compliment.sender_id, compliment.receiver_id].sort();
    const chat = await client.query(
      `INSERT INTO chats(user_a,user_b) VALUES($1,$2)
       ON CONFLICT(user_a,user_b) DO UPDATE SET user_a=EXCLUDED.user_a
       RETURNING id,user_a,user_b,created_at`, ids
    );

    // Persist both sides of the compliment exchange in the real chat history.
    // The transaction and pending-only UPDATE ensure this happens exactly once.
    await client.query(
      `INSERT INTO messages(chat_id,sender_id,body,created_at)
       VALUES($1,$2,$3,$4),($1,$5,$6,$7)`,
      [chat.rows[0].id, compliment.sender_id, '💌 مجاملة فورية: ' + compliment.body,
       compliment.created_at, compliment.receiver_id, parsed.data.body, compliment.replied_at]
    );

    const partner = await client.query(
      `SELECT u.id,u.full_name,
         COALESCE(p.avatar_url,(SELECT ph.public_url FROM profile_photos ph
           WHERE ph.user_id=u.id ORDER BY ph.is_primary DESC,ph.position ASC,ph.created_at ASC LIMIT 1)) AS avatar_url
       FROM users u LEFT JOIN profiles p ON p.user_id=u.id
       WHERE u.id=$1`,
      [compliment.sender_id]
    );
    await client.query('COMMIT');
    res.status(201).json({ compliment, chat: chat.rows[0], partner: partner.rows[0] || null });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

// Cloud photo album. Upload bytes go directly to Spaces; the API stores verified metadata only after upload.
const PHOTO_MAX_BYTES = 12 * 1024 * 1024;
const PHOTO_MAX_COUNT = 5;
const photoTypes = ['image/jpeg','image/png','image/webp'];
const cdnBase = () => (process.env.SPACES_CDN_BASE || '').replace(/\/$/, '');

app.get('/api/me/photos', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(`SELECT id,public_url AS url,position,is_primary AS "isPrimary",content_type AS "contentType",byte_size AS "byteSize",created_at
    FROM profile_photos WHERE user_id=$1 ORDER BY is_primary DESC,position,created_at`, [req.user.id]);
  res.json({ photos: result.rows });
}));

app.post('/api/me/photos/upload-url', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET || !process.env.SPACES_CDN_BASE)
    return res.status(503).json({ error: 'PHOTO_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({ contentType: z.enum(photoTypes), size: z.number().int().positive().max(PHOTO_MAX_BYTES) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_IMAGE' });
  const count = await pool.query('SELECT count(*)::int AS n FROM profile_photos WHERE user_id=$1', [req.user.id]);
  if (count.rows[0].n >= PHOTO_MAX_COUNT) return res.status(409).json({ error: 'PHOTO_LIMIT_REACHED', maxPhotos: PHOTO_MAX_COUNT });
  const ext = ({'image/jpeg':'jpg','image/png':'png','image/webp':'webp'})[parsed.data.contentType];
  const key = `users/${req.user.id}/${crypto.randomUUID()}.${ext}`;
  const command = new PutObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: key, ContentType: parsed.data.contentType, ACL: 'public-read' });
  const uploadUrl = await getSignedUrl(spaces, command, { expiresIn: 300 });
  res.json({ uploadUrl, publicUrl: `${cdnBase()}/${key}`, key, contentType: parsed.data.contentType, size: parsed.data.size, expiresIn: 300 });
}));

app.post('/api/me/photos/complete', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET || !process.env.SPACES_CDN_BASE) return res.status(503).json({ error: 'PHOTO_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({ key: z.string().min(1).max(500), contentType: z.enum(photoTypes), size: z.number().int().positive().max(PHOTO_MAX_BYTES) }).strict().safeParse(req.body);
  if (!parsed.success || !parsed.data.key.startsWith(`users/${req.user.id}/`)) return res.status(400).json({ error: 'INVALID_PHOTO_UPLOAD' });
  const head = await spaces.send(new HeadObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: parsed.data.key }));
  if (!head.ContentLength || head.ContentLength > PHOTO_MAX_BYTES || head.ContentLength !== parsed.data.size || head.ContentType !== parsed.data.contentType)
    return res.status(400).json({ error: 'PHOTO_METADATA_MISMATCH' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [req.user.id]);
    const count = await client.query('SELECT count(*)::int AS n FROM profile_photos WHERE user_id=$1', [req.user.id]);
    if (count.rows[0].n >= PHOTO_MAX_COUNT) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'PHOTO_LIMIT_REACHED', maxPhotos: PHOTO_MAX_COUNT }); }
    const primary = true;
    await client.query('UPDATE profile_photos SET is_primary=false WHERE user_id=$1', [req.user.id]);
    const inserted = await client.query(`INSERT INTO profile_photos(user_id,object_key,public_url,content_type,byte_size,position,is_primary)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,public_url AS url,position,is_primary AS "isPrimary"`,
      [req.user.id, parsed.data.key, `${cdnBase()}/${parsed.data.key}`, head.ContentType, head.ContentLength, count.rows[0].n, primary]);
    if (primary) await client.query('UPDATE profiles SET avatar_url=$2,updated_at=now() WHERE user_id=$1', [req.user.id, `${cdnBase()}/${parsed.data.key}`]);
    await client.query('COMMIT');
    res.status(201).json({ photo: inserted.rows[0] });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));


// Private selfie verification uploads. Selfies are never public.
app.post('/api/me/verification/selfie-upload-url', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET)
    return res.status(503).json({ error: 'PHOTO_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    contentType: z.enum(photoTypes),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_IMAGE' });
  const ext = ({'image/jpeg':'jpg','image/png':'png','image/webp':'webp'})[parsed.data.contentType];
  const key = `verification/${req.user.id}/${crypto.randomUUID()}.${ext}`;
  const command = new PutObjectCommand({
    Bucket: process.env.SPACES_BUCKET,
    Key: key,
    ContentType: parsed.data.contentType
  });
  const uploadUrl = await getSignedUrl(spaces, command, { expiresIn: 300 });
  res.json({ uploadUrl, key, contentType: parsed.data.contentType, size: parsed.data.size, expiresIn: 300 });
}));

app.post('/api/me/verification/selfie-complete', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET)
    return res.status(503).json({ error: 'PHOTO_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    key: z.string().min(1).max(500),
    contentType: z.enum(photoTypes),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success || !parsed.data.key.startsWith(`verification/${req.user.id}/`))
    return res.status(400).json({ error: 'INVALID_SELFIE_UPLOAD' });
  const head = await spaces.send(new HeadObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: parsed.data.key
  }));
  if (head.ContentLength !== parsed.data.size || head.ContentType !== parsed.data.contentType)
    return res.status(400).json({ error: 'PHOTO_METADATA_MISMATCH' });
  await pool.query(`
    INSERT INTO profile_verifications(user_id,selfie_object_key,status,submitted_at)
    VALUES($1,$2,'pending',now())
    ON CONFLICT(user_id) DO UPDATE SET
      selfie_object_key=EXCLUDED.selfie_object_key,
      status='pending', submitted_at=now(),
      reviewed_at=NULL, reviewed_by=NULL, review_note=NULL
  `, [req.user.id, parsed.data.key]);
  res.status(201).json({ success: true, status: 'pending' });
}));

app.patch('/api/me/photos/:photoId/primary', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.photoId).success) return res.status(400).json({ error: 'INVALID_PHOTO_ID' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const chosen = await client.query('SELECT id,public_url FROM profile_photos WHERE id=$1 AND user_id=$2 FOR UPDATE', [req.params.photoId, req.user.id]);
    if (!chosen.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'PHOTO_NOT_FOUND' }); }
    await client.query('UPDATE profile_photos SET is_primary=false WHERE user_id=$1', [req.user.id]);
    await client.query('UPDATE profile_photos SET is_primary=true WHERE id=$1 AND user_id=$2', [req.params.photoId, req.user.id]);
    await client.query('UPDATE profiles SET avatar_url=$2,updated_at=now() WHERE user_id=$1', [req.user.id, chosen.rows[0].public_url]);
    await client.query('COMMIT'); res.json({ success: true, avatarUrl: chosen.rows[0].public_url });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

app.patch('/api/me/photos/reorder', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ photoIds: z.array(z.string().uuid()).min(1).max(PHOTO_MAX_COUNT) }).strict().safeParse(req.body);
  if (!parsed.success || new Set(parsed.data?.photoIds || []).size !== parsed.data?.photoIds?.length)
    return res.status(400).json({ error: 'INVALID_PHOTO_ORDER' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      'SELECT id FROM profile_photos WHERE user_id=$1 AND id=ANY($2::uuid[]) FOR UPDATE',
      [req.user.id, parsed.data.photoIds]
    );
    if (existing.rowCount !== parsed.data.photoIds.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'INVALID_PHOTO_ORDER' });
    }

    for (let i=0;i<parsed.data.photoIds.length;i++) {
      await client.query(
        'UPDATE profile_photos SET position=$3 WHERE user_id=$1 AND id=$2',
        [req.user.id, parsed.data.photoIds[i], i]
      );
    }

    // Keep the first item in the requested order as the one canonical primary photo.
    await client.query(
      'UPDATE profile_photos SET is_primary=(id=$2) WHERE user_id=$1',
      [req.user.id, parsed.data.photoIds[0]]
    );
    const primary = await client.query(
      'SELECT public_url FROM profile_photos WHERE user_id=$1 AND id=$2',
      [req.user.id, parsed.data.photoIds[0]]
    );
    if (primary.rowCount) {
      await client.query(
        'UPDATE profiles SET avatar_url=$2,updated_at=now() WHERE user_id=$1',
        [req.user.id, primary.rows[0].public_url]
      );
    }
    await client.query('COMMIT');
  } catch(e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  res.json({ success: true });
}));

app.delete('/api/me/photos/:photoId', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.photoId).success) return res.status(400).json({ error: 'INVALID_PHOTO_ID' });
  const client = await pool.connect();
  let removed;
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT id,object_key,is_primary FROM profile_photos WHERE id=$1 AND user_id=$2 FOR UPDATE', [req.params.photoId, req.user.id]);
    if (!found.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'PHOTO_NOT_FOUND' }); }
    removed = found.rows[0];
    await client.query('DELETE FROM profile_photos WHERE id=$1 AND user_id=$2', [req.params.photoId, req.user.id]);
    const remaining = await client.query('SELECT id,public_url FROM profile_photos WHERE user_id=$1 ORDER BY position,created_at', [req.user.id]);
    if (remaining.rowCount) {
      await client.query('UPDATE profile_photos SET is_primary=false WHERE user_id=$1', [req.user.id]);
      await client.query('UPDATE profile_photos SET is_primary=true,position=0 WHERE id=$1', [remaining.rows[0].id]);
      await client.query('UPDATE profiles SET avatar_url=$2,updated_at=now() WHERE user_id=$1', [req.user.id, remaining.rows[0].public_url]);
      for (let i=1;i<remaining.rows.length;i++) await client.query('UPDATE profile_photos SET position=$2 WHERE id=$1',[remaining.rows[i].id,i]);
    } else {
      await client.query('UPDATE profiles SET avatar_url=NULL,updated_at=now() WHERE user_id=$1', [req.user.id]);
    }
    await client.query('COMMIT');
  } catch(e){ await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  // Legacy avatar placeholders are database references, not Spaces object keys.
  if (spaces && removed.object_key && !removed.object_key.startsWith('legacy:')) {
    try { await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: removed.object_key })); }
    catch (e) { console.error('Spaces photo delete failed:', e.message); }
  }
  res.json({ success: true });
}));


// Cloud-persisted account settings
app.get('/api/me/settings', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    'SELECT settings FROM user_settings WHERE user_id=$1',
    [req.user.id]
  );
  res.json({ settings: result.rows[0]?.settings || {} });
}));

app.put('/api/me/settings', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    settings: z.record(z.string(), z.unknown())
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_SETTINGS' });

  const settings = { ...parsed.data.settings };
  delete settings.passcode;

  const result = await pool.query(
    `INSERT INTO user_settings(user_id, settings, updated_at)
     VALUES($1, $2::jsonb, now())
     ON CONFLICT(user_id) DO UPDATE
     SET settings=EXCLUDED.settings, updated_at=now()
     RETURNING settings, updated_at`,
    [req.user.id, JSON.stringify(settings)]
  );
  res.json({ success: true, ...result.rows[0] });
}));


// Realtime calling and private voice-message storage.
let realtimeSchemaPromise;
async function ensureRealtimeSchema() {
  if (!realtimeSchemaPromise) realtimeSchemaPromise = pool.query(`
    CREATE TABLE IF NOT EXISTS call_sessions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      chat_id uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      caller_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      callee_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      call_type varchar(8) NOT NULL CHECK (call_type IN ('voice','video')),
      status varchar(16) NOT NULL DEFAULT 'ringing' CHECK (status IN ('ringing','accepted','ended','rejected','missed')),
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_call_sessions_callee ON call_sessions(callee_id,status,created_at DESC);
    CREATE TABLE IF NOT EXISTS call_events (
      id bigserial PRIMARY KEY,
      call_id uuid NOT NULL REFERENCES call_sessions(id) ON DELETE CASCADE,
      from_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      to_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      event_type varchar(16) NOT NULL CHECK (event_type IN ('offer','answer','ice','hangup','reject')),
      payload jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_call_events_recipient ON call_events(call_id,to_user_id,id);
    CREATE TABLE IF NOT EXISTS message_audio (
      message_id uuid PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      chat_id uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      object_key varchar(700) NOT NULL UNIQUE,
      content_type varchar(80) NOT NULL,
      byte_size integer NOT NULL,
      duration_seconds integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);
  return realtimeSchemaPromise;
}
const callMember = async (callId, userId) => pool.query(
  'SELECT * FROM call_sessions WHERE id=$1 AND (caller_id=$2 OR callee_id=$2)', [callId,userId]
);

app.get('/api/realtime/turn-credentials', auth, asyncRoute(async (_req,res) => {
  const secret = (await readFile('/root/turn_shared_secret','utf8')).trim();
  const expiry = Math.floor(Date.now()/1000)+3600;
  const username = `${expiry}:azul`;
  const credential = crypto.createHmac('sha1',secret).update(username).digest('base64');
  res.json({ iceServers:[
    {urls:['stun:turn.veltrix-go.com:3478']},
    {urls:['turn:turn.veltrix-go.com:3478?transport=udp','turn:turn.veltrix-go.com:3478?transport=tcp'],username,credential}
  ], expiresAt:expiry });
}));

app.post('/api/chats/:chatId/calls', auth, asyncRoute(async (req,res) => {
  await ensureRealtimeSchema();
  if (!z.string().uuid().safeParse(req.params.chatId).success) return res.status(400).json({error:'INVALID_CHAT_ID'});
  const parsed=z.object({type:z.enum(['voice','video'])}).strict().safeParse(req.body);
  if(!parsed.success) return res.status(400).json({error:'INVALID_CALL_TYPE'});
  const chat=await pool.query('SELECT user_a,user_b FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)',[req.params.chatId,req.user.id]);
  if(!chat.rowCount) return res.status(404).json({error:'CHAT_NOT_FOUND'});
  const partner=chat.rows[0].user_a===req.user.id?chat.rows[0].user_b:chat.rows[0].user_a;
  const active=await pool.query("SELECT 1 FROM call_sessions WHERE chat_id=$1 AND status IN ('ringing','accepted') AND created_at>now()-interval '2 hours'",[req.params.chatId]);
  if(active.rowCount) return res.status(409).json({error:'CALL_ALREADY_ACTIVE'});
  const created=await pool.query("INSERT INTO call_sessions(chat_id,caller_id,callee_id,call_type) VALUES($1,$2,$3,$4) RETURNING id,chat_id,caller_id,callee_id,call_type,status,created_at",[req.params.chatId,req.user.id,partner,parsed.data.type]);
  res.status(201).json({call:created.rows[0]});
}));

app.get('/api/calls/incoming', auth, asyncRoute(async (req,res) => {
  await ensureRealtimeSchema();
  const r=await pool.query("SELECT c.id,c.chat_id,c.caller_id,c.call_type,c.created_at,u.full_name AS caller_name,p.avatar_url AS caller_avatar FROM call_sessions c JOIN users u ON u.id=c.caller_id LEFT JOIN profiles p ON p.user_id=u.id WHERE c.callee_id=$1 AND c.status='ringing' AND c.created_at>now()-interval '60 seconds' ORDER BY c.created_at DESC LIMIT 5",[req.user.id]);
  res.json({calls:r.rows});
}));

app.post('/api/calls/:callId/accept', auth, asyncRoute(async (req,res) => {
  await ensureRealtimeSchema();
  const r=await pool.query("UPDATE call_sessions SET status='accepted',updated_at=now() WHERE id=$1 AND callee_id=$2 AND status='ringing' AND created_at>now()-interval '60 seconds' RETURNING *",[req.params.callId,req.user.id]);
  if(!r.rowCount) return res.status(404).json({error:'CALL_NOT_FOUND'});
  res.json({call:r.rows[0]});
}));

app.post('/api/calls/:callId/events', auth, asyncRoute(async (req,res) => {
  await ensureRealtimeSchema();
  const parsed=z.object({type:z.enum(['offer','answer','ice','hangup','reject']),payload:z.record(z.string(),z.unknown()).optional()}).strict().safeParse(req.body);
  if(!parsed.success) return res.status(400).json({error:'INVALID_CALL_EVENT'});
  const found=await callMember(req.params.callId,req.user.id);
  if(!found.rowCount) return res.status(404).json({error:'CALL_NOT_FOUND'});
  const c=found.rows[0];
  if(['answer'].includes(parsed.data.type) && c.status!=='accepted') return res.status(409).json({error:'CALL_NOT_ACCEPTED'});
  const to=c.caller_id===req.user.id?c.callee_id:c.caller_id;
  await pool.query('INSERT INTO call_events(call_id,from_user_id,to_user_id,event_type,payload) VALUES($1,$2,$3,$4,$5::jsonb)',[c.id,req.user.id,to,parsed.data.type,JSON.stringify(parsed.data.payload||{})]);
  if(['hangup','reject'].includes(parsed.data.type)) await pool.query("UPDATE call_sessions SET status=$2,updated_at=now() WHERE id=$1",[c.id,parsed.data.type==='reject'?'rejected':'ended']);
  res.status(201).json({sent:true});
}));

app.get('/api/calls/:callId/events', auth, asyncRoute(async (req,res) => {
  await ensureRealtimeSchema();
  const found=await callMember(req.params.callId,req.user.id);
  if(!found.rowCount) return res.status(404).json({error:'CALL_NOT_FOUND'});
  const after=Math.max(0,Number(req.query.after)||0);
  const events=await pool.query('SELECT id,from_user_id,event_type,payload,created_at FROM call_events WHERE call_id=$1 AND to_user_id=$2 AND id>$3 ORDER BY id ASC LIMIT 100',[req.params.callId,req.user.id,after]);
  res.json({events:events.rows,callStatus:found.rows[0].status});
}));

app.post('/api/calls/:callId/end', auth, asyncRoute(async (req,res) => {
  await ensureRealtimeSchema();
  const found=await callMember(req.params.callId,req.user.id);
  if(!found.rowCount) return res.status(404).json({error:'CALL_NOT_FOUND'});
  await pool.query("UPDATE call_sessions SET status='ended',updated_at=now() WHERE id=$1 AND status IN ('ringing','accepted')",[req.params.callId]);
  const c=found.rows[0],to=c.caller_id===req.user.id?c.callee_id:c.caller_id;
  await pool.query("INSERT INTO call_events(call_id,from_user_id,to_user_id,event_type,payload) VALUES($1,$2,$3,'hangup','{}'::jsonb)",[req.params.callId,req.user.id,to]);
  res.json({ended:true});
}));

const AUDIO_MAX_BYTES=10*1024*1024;
const audioTypes=['audio/webm','audio/ogg','audio/mp4','audio/mpeg','audio/wav'];
app.post('/api/chats/:chatId/audio/upload-url', auth, asyncRoute(async (req,res) => {
  await ensureRealtimeSchema();
  if(!spaces||!process.env.SPACES_BUCKET) return res.status(503).json({error:'AUDIO_STORAGE_NOT_CONFIGURED'});
  const parsed=z.object({contentType:z.enum(audioTypes),size:z.number().int().positive().max(AUDIO_MAX_BYTES)}).strict().safeParse(req.body);
  if(!parsed.success) return res.status(400).json({error:'INVALID_AUDIO'});
  const member=await pool.query('SELECT 1 FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)',[req.params.chatId,req.user.id]);
  if(!member.rowCount) return res.status(404).json({error:'CHAT_NOT_FOUND'});
  const ext=({'audio/webm':'webm','audio/ogg':'ogg','audio/mp4':'m4a','audio/mpeg':'mp3','audio/wav':'wav'})[parsed.data.contentType];
  const key=`private-audio/${req.params.chatId}/${req.user.id}/${crypto.randomUUID()}.${ext}`;
  const uploadUrl=await getSignedUrl(spaces,new PutObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:key,ContentType:parsed.data.contentType}),{expiresIn:300});
  res.json({uploadUrl,key,contentType:parsed.data.contentType,size:parsed.data.size,expiresIn:300});
}));

app.post('/api/chats/:chatId/audio/complete', auth, asyncRoute(async (req,res) => {
  await ensureRealtimeSchema();
  const parsed=z.object({key:z.string().min(1).max(700),contentType:z.enum(audioTypes),size:z.number().int().positive().max(AUDIO_MAX_BYTES),durationSeconds:z.number().int().min(1).max(300)}).strict().safeParse(req.body);
  if(!parsed.success||!parsed.data.key.startsWith(`private-audio/${req.params.chatId}/${req.user.id}/`)) return res.status(400).json({error:'INVALID_AUDIO_UPLOAD'});
  const member=await pool.query('SELECT 1 FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)',[req.params.chatId,req.user.id]);
  if(!member.rowCount) return res.status(404).json({error:'CHAT_NOT_FOUND'});
  const head=await spaces.send(new HeadObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:parsed.data.key}));
  if(head.ContentLength!==parsed.data.size||head.ContentType!==parsed.data.contentType) return res.status(400).json({error:'AUDIO_METADATA_MISMATCH'});
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    const m=await client.query("INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,'[رسالة صوتية]') RETURNING id,sender_id,body,created_at",[req.params.chatId,req.user.id]);
    await client.query('INSERT INTO message_audio(message_id,chat_id,owner_id,object_key,content_type,byte_size,duration_seconds) VALUES($1,$2,$3,$4,$5,$6,$7)',[m.rows[0].id,req.params.chatId,req.user.id,parsed.data.key,head.ContentType,head.ContentLength,parsed.data.durationSeconds]);
    await client.query('COMMIT');
    res.status(201).json({message:{...m.rows[0],type:'voice',durationSeconds:parsed.data.durationSeconds}});
  } catch(e){await client.query('ROLLBACK');throw e;} finally{client.release();}
}));

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
});
app.listen(port, () => console.log(`AZUL API listening on ${port}`));
