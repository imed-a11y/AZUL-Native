import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand, PutObjectAclCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { readFileSync } from 'node:fs';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';

const { Pool } = pg;
const app = express();
app.set('trust proxy', 'loopback');
const port = Number(process.env.PORT || 8080);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters.');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
const databaseUrl = new URL(process.env.DATABASE_URL);
const databaseHost = databaseUrl.hostname.replace(/^\[|\]$/g, '');
const databaseIsLocal = ['127.0.0.1', 'localhost', '::1'].includes(databaseHost);
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: databaseIsLocal ? false : (process.env.NODE_ENV === 'production' ? { rejectUnauthorized: true } : false)
});

// Firebase Admin is optional at boot: the API remains healthy if push credentials
// are not provisioned yet. Call invitations still persist and polling remains a fallback.
let azulFirebaseMessaging = null;
try {
  const firebaseCredentialPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../secrets/firebase-adminsdk.json');
  const firebaseCredential = JSON.parse(readFileSync(firebaseCredentialPath, 'utf8'));
  const firebaseApp = getApps().length ? getApps()[0] : initializeApp({ credential: cert(firebaseCredential) });
  azulFirebaseMessaging = getMessaging(firebaseApp);
} catch (error) {
  console.warn('AZUL_FCM_DISABLED: Firebase Admin credentials unavailable or invalid.');
}

async function azulSendCallCancellationPush(userId, callId) {
  if (!azulFirebaseMessaging) return;
  const devices = await pool.query("SELECT id,device_token FROM push_devices WHERE user_id=$1 AND provider='fcm'", [userId]);
  if (!devices.rows.length) return;
  const result = await azulFirebaseMessaging.sendEachForMulticast({
    tokens: devices.rows.map(row => row.device_token),
    data: { kind: 'call_cancel', callId },
    android: { priority: 'high', ttl: 15000 }
  });
  const invalid = [];
  result.responses.forEach((response, index) => {
    if (!response.success && ['messaging/registration-token-not-registered','messaging/invalid-registration-token'].includes(response.error?.code)) invalid.push(devices.rows[index].id);
  });
  if (invalid.length) await pool.query('DELETE FROM push_devices WHERE id = ANY($1::uuid[])', [invalid]);
}

async function azulSendIncomingCallPush(userId, call) {
  if (!azulFirebaseMessaging) return;
  const devices = await pool.query("SELECT id,device_token FROM push_devices WHERE user_id=$1 AND provider='fcm'", [userId]);
  if (!devices.rows.length) return;
  const profile = await pool.query('SELECT full_name FROM users WHERE id=$1', [call.caller_id]);
  const callerName = profile.rows[0]?.full_name || 'AZUL';
  const result = await azulFirebaseMessaging.sendEachForMulticast({
    tokens: devices.rows.map(row => row.device_token),
    data: { kind: 'call_invite', callId: call.id, chatId: call.chat_id, callType: call.call_type, callerName },
    android: { priority: 'high', ttl: 45000 }
  });
  const invalid = [];
  result.responses.forEach((response, index) => {
    if (!response.success && ['messaging/registration-token-not-registered','messaging/invalid-registration-token'].includes(response.error?.code)) invalid.push(devices.rows[index].id);
  });
  if (invalid.length) await pool.query('DELETE FROM push_devices WHERE id = ANY($1::uuid[])', [invalid]);
}
const spaces = process.env.SPACES_ENDPOINT && process.env.SPACES_BUCKET ? new S3Client({
  endpoint: process.env.SPACES_ENDPOINT, region: process.env.SPACES_REGION || 'us-east-1',
  credentials: { accessKeyId: process.env.SPACES_KEY || '', secretAccessKey: process.env.SPACES_SECRET || '' },
  forcePathStyle: false
}) : null;

const PHOTO_MAX_BYTES = 12 * 1024 * 1024;
const PHOTO_MAX_COUNT = 5;
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const cdnBase = () => (process.env.SPACES_CDN_BASE || '').replace(/\/$/, '');

const PHOTO_MAX_EDGE = 2048;
const PHOTO_UPSCALER_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/enhance_profile_photo_natural.py');
const PHOTO_UPSCALER_PYTHON = process.env.AZUL_PHOTO_AI_PYTHON || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.venv-face-ai/bin/python');

async function runNaturalPhotoEnhancer(input) {
  return await new Promise((resolve, reject) => {
    const child = spawn(PHOTO_UPSCALER_PYTHON, [PHOTO_UPSCALER_SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1' } });
    const chunks = []; let stderr = ''; let total = 0; let settled = false;
    const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(value); };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(new Error('PHOTO_ENHANCEMENT_TIMEOUT')); }, 90000);
    child.stdout.on('data', chunk => { total += chunk.length; if (total > 24 * 1024 * 1024) { child.kill('SIGKILL'); finish(new Error('PHOTO_AI_OUTPUT_TOO_LARGE')); } else chunks.push(chunk); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-2000); });
    child.on('error', error => finish(error));
    child.on('close', code => code === 0 ? finish(null, Buffer.concat(chunks)) : finish(new Error(`PHOTO_ENHANCEMENT_FAILED:${stderr.trim() || code}`)));
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') finish(error); });
    child.stdin.end(input);
  });
}

async function prepareProfilePhotoForDisplay(objectKey, contentType) {
  const object = await spaces.send(new GetObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: objectKey }));
  if (!object.Body || typeof object.Body.transformToByteArray !== 'function') throw new Error('PHOTO_SOURCE_UNREADABLE');
  const input = Buffer.from(await object.Body.transformToByteArray());
  if (!input.length || input.length > PHOTO_MAX_BYTES) throw new Error('PHOTO_SOURCE_SIZE_INVALID');
  const oriented = await sharp(input, { limitInputPixels: 40_000_000, failOn: 'error' }).rotate().jpeg({ quality: 98, chromaSubsampling: '4:4:4' }).toBuffer();
  const metadata = await sharp(oriented).metadata();
  const edge = Math.max(metadata.width || 0, metadata.height || 0);
  const enhanced = await runNaturalPhotoEnhancer(oriented);
  const output = await sharp(enhanced, { limitInputPixels: 40_000_000, failOn: 'error' }).jpeg({ quality: 94, mozjpeg: true, chromaSubsampling: '4:4:4' }).toBuffer({ resolveWithObject: true });
  const displayKey = `${objectKey}.natural2k.jpg`;
  await spaces.send(new PutObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: displayKey, Body: output.data, ContentLength: output.data.length, ContentType: 'image/jpeg', CacheControl: 'public, max-age=31536000, immutable' }));
  return { objectKey: displayKey, originalObjectKey: objectKey, contentType: 'image/jpeg', byteSize: output.data.length, width: output.info.width, height: output.info.height, format: output.info.format, enhanced: true };
}

// Server-side face framing (OpenCV YuNet). The original image is never modified.
// Detection is performed once at upload-completion and only normalized coordinates
// are stored in PostgreSQL; clients merely apply a display crop.
const FACE_AI_SCRIPT = process.env.AZUL_FACE_AI_SCRIPT ||
  fileURLToPath(new URL('./face_outline_detector.py', import.meta.url));
const FACE_AI_MODEL = process.env.AZUL_FACE_LANDMARKER_MODEL ||
  path.resolve(path.dirname(FACE_AI_SCRIPT), '../models/face_landmarker.task');
const FACE_AI_PYTHON = process.env.AZUL_FACE_AI_PYTHON ||
  path.resolve(path.dirname(FACE_AI_SCRIPT), '../.venv-face-seg/bin/python');

async function detectFaceForPhotoObject(objectKey) {
  if (!spaces || !process.env.SPACES_BUCKET) return { status: 'unavailable', face: null };
  let child;
  try {
    const object = await spaces.send(new GetObjectCommand({
      Bucket: process.env.SPACES_BUCKET, Key: objectKey
    }));
    if (!object.Body || typeof object.Body.transformToByteArray !== 'function')
      return { status: 'unavailable', face: null };
    const bytes = Buffer.from(await object.Body.transformToByteArray());
    if (!bytes.length || bytes.length > PHOTO_MAX_BYTES)
      return { status: 'unavailable', face: null };

    const result = await new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      child = spawn(FACE_AI_PYTHON, [FACE_AI_SCRIPT], { env: { ...process.env, AZUL_FACE_LANDMARKER_MODEL: FACE_AI_MODEL, OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1' },
        stdio: ['pipe', 'pipe', 'pipe']
      });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 12000) finish(null); });
      child.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 4000) stderr = stderr.slice(-4000); });
      child.on('error', error => {
        console.warn('AZUL face AI could not start:', error.message);
        finish(null);
      });
      child.on('close', code => {
        if (code !== 0) {
          if (stderr) console.warn('AZUL face AI unavailable:', stderr.slice(-1200));
          return finish(null);
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          if (parsed.detected && parsed.face &&
              [parsed.face.x, parsed.face.y, parsed.face.width, parsed.face.height].every(Number.isFinite) &&
              Array.isArray(parsed.face.outline) && parsed.face.outline.length >= 30) {
            return finish({ status: 'detected', face: parsed.face });
          }
          finish({ status: 'not_found', face: null });
        } catch {
          finish(null);
        }
      });
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        finish(null);
      }, 15000);
      child.stdin.on('error', () => {});
      child.stdin.end(bytes);
    });
    return result || { status: 'unavailable', face: null };
  } catch (error) {
    console.warn('AZUL face detection skipped:', error.message);
    try { child?.kill('SIGKILL'); } catch {}
    return { status: 'unavailable', face: null };
  }
}


// Create only the storage tables used by the onboarding API. This is safe to run
// on every deployment and does not modify existing user/profile records.
async function ensureOnboardingTables() {
  await pool.query(`
    -- The explore swipe endpoint writes to this table. Keep it in startup
    -- migrations so a fresh/older production database can persist passes.
    CREATE TABLE IF NOT EXISTS profile_actions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      actor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      target_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      action VARCHAR(20) NOT NULL CHECK (action IN ('pass','compliment')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(actor_id,target_id,action),
      CHECK(actor_id <> target_id)
    );
    CREATE TABLE IF NOT EXISTS user_settings (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      settings JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS user_blocks (
      blocker_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      blocked_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY(blocker_id,blocked_id),
      CHECK(blocker_id <> blocked_id)
    );
    ALTER TABLE chats ADD COLUMN IF NOT EXISTS chat_kind VARCHAR(20) NOT NULL DEFAULT 'marriage';
    ALTER TABLE chats DROP CONSTRAINT IF EXISTS chats_user_a_user_b_key;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chats_pair_kind_unique ON chats(user_a,user_b,chat_kind);
    ALTER TABLE chats DROP CONSTRAINT IF EXISTS chats_chat_kind_check;
    ALTER TABLE chats ADD CONSTRAINT chats_chat_kind_check CHECK (chat_kind IN ('marriage','friends'));


    CREATE TABLE IF NOT EXISTS push_devices (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider VARCHAR(30) NOT NULL,
      device_token TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS profile_photos (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      object_key TEXT NOT NULL UNIQUE,
      public_url TEXT NOT NULL,
      content_type VARCHAR(30) NOT NULL CHECK (content_type IN ('image/jpeg','image/png','image/webp')),
      byte_size BIGINT NOT NULL CHECK (byte_size > 0 AND byte_size <= 12582912),
      position SMALLINT NOT NULL DEFAULT 0,
      is_primary BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_profile_photos_user_position
      ON profile_photos(user_id, position, created_at);
    ALTER TABLE profile_photos ADD COLUMN IF NOT EXISTS face_x REAL;
    ALTER TABLE profile_photos ADD COLUMN IF NOT EXISTS face_y REAL;
    ALTER TABLE profile_photos ADD COLUMN IF NOT EXISTS face_width REAL;
    ALTER TABLE profile_photos ADD COLUMN IF NOT EXISTS face_height REAL;
    ALTER TABLE profile_photos ADD COLUMN IF NOT EXISTS face_outline JSONB;
    ALTER TABLE profile_photos ADD COLUMN IF NOT EXISTS face_detection_status VARCHAR(20) NOT NULL DEFAULT 'pending';
    ALTER TABLE profile_photos ADD COLUMN IF NOT EXISTS face_model VARCHAR(50);
    ALTER TABLE profile_photos ADD COLUMN IF NOT EXISTS face_detected_at TIMESTAMPTZ;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_profile_photos_one_primary
      ON profile_photos(user_id) WHERE is_primary = TRUE;


    CREATE TABLE IF NOT EXISTS compliments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      receiver_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000),
      status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','replied','rejected')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      opened_at TIMESTAMPTZ,
      reply_body TEXT,
      replied_at TIMESTAMPTZ,
      CHECK (sender_id <> receiver_id)
    );
    ALTER TABLE compliments ADD COLUMN IF NOT EXISTS opened_at TIMESTAMPTZ;
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid='compliments'::regclass
          AND conname='compliments_status_check'
          AND pg_get_constraintdef(oid) LIKE '%rejected%'
          AND pg_get_constraintdef(oid) LIKE '%declined%'
      ) THEN
        ALTER TABLE compliments DROP CONSTRAINT IF EXISTS compliments_status_check;
        ALTER TABLE compliments ADD CONSTRAINT compliments_status_check
          CHECK (status IN ('pending','replied','rejected','declined')) NOT VALID;
        ALTER TABLE compliments VALIDATE CONSTRAINT compliments_status_check;
      END IF;
    END $$;
    CREATE INDEX IF NOT EXISTS idx_compliments_sender_created
      ON compliments(sender_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_compliments_receiver_created
      ON compliments(receiver_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS verification_submissions (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      selfie_object_key TEXT NOT NULL UNIQUE,
      content_type VARCHAR(30) NOT NULL CHECK (content_type IN ('image/jpeg','image/png','image/webp')),
      byte_size BIGINT NOT NULL CHECK (byte_size > 0 AND byte_size <= 12582912),
      status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','approved','rejected')),
      submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      reviewed_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);


  await pool.query(`
    CREATE TABLE IF NOT EXISTS community_post_meta (
      post_id UUID PRIMARY KEY REFERENCES community_posts(id) ON DELETE CASCADE,
      category VARCHAR(60) NOT NULL DEFAULT 'نقاش الزواج'
        CHECK (category IN ('نقاش الزواج','نصائح وتجارب','استطلاع رأي'))
    );
    CREATE TABLE IF NOT EXISTS community_polls (
      post_id UUID PRIMARY KEY REFERENCES community_posts(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS community_poll_options (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      post_id UUID NOT NULL REFERENCES community_polls(post_id) ON DELETE CASCADE,
      label VARCHAR(180) NOT NULL,
      position SMALLINT NOT NULL DEFAULT 0,
      UNIQUE(post_id,position),
      UNIQUE(post_id,id)
    );
    CREATE TABLE IF NOT EXISTS community_poll_votes (
      post_id UUID NOT NULL REFERENCES community_polls(post_id) ON DELETE CASCADE,
      option_id UUID NOT NULL,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY(post_id,user_id),
      FOREIGN KEY(post_id,option_id) REFERENCES community_poll_options(post_id,id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_community_poll_votes_option ON community_poll_votes(post_id,option_id);
  `);

  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS deletion_requested_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS registration_completed BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS registration_started_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
    ALTER TABLE users ALTER COLUMN age DROP NOT NULL;
    ALTER TABLE users ALTER COLUMN gender DROP NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_users_pending_deletion
      ON users(deletion_requested_at) WHERE status='deleted' AND deletion_requested_at IS NOT NULL;
  `);
}

async function purgeExpiredAzulAccounts(){
  const due=await pool.query(
    "SELECT id FROM users WHERE status='deleted' AND deletion_requested_at <= now()-interval '14 days' ORDER BY deletion_requested_at LIMIT 25"
  );
  let removed=0;
  for(const candidate of due.rows){
    const client=await pool.connect();
    try{
      await client.query('BEGIN');
      const locked=await client.query(
        "SELECT id FROM users WHERE id=$1 AND status='deleted' AND deletion_requested_at <= now()-interval '14 days' FOR UPDATE SKIP LOCKED",
        [candidate.id]
      );
      if(!locked.rowCount){await client.query('ROLLBACK');continue;}
      const photoKeys=await client.query('SELECT object_key FROM profile_photos WHERE user_id=$1',[candidate.id]);
      const selfieKeys=await client.query('SELECT selfie_object_key AS object_key FROM verification_submissions WHERE user_id=$1',[candidate.id]);
      if((photoKeys.rowCount||selfieKeys.rowCount)&&(!spaces||!process.env.SPACES_BUCKET)){
        throw new Error('OBJECT_STORAGE_UNAVAILABLE');
      }
      if(spaces&&process.env.SPACES_BUCKET){
        for(const row of photoKeys.rows){
          await spaces.send(new DeleteObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:row.object_key}));
          await spaces.send(new DeleteObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:row.object_key+'.natural2k.jpg'})).catch(error=>{
            if(error?.name!=='NoSuchKey'&&error?.$metadata?.httpStatusCode!==404)throw error;
          });
        }
        for(const row of selfieKeys.rows){
          await spaces.send(new DeleteObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:row.object_key}));
        }
      }
      await client.query('DELETE FROM users WHERE id=$1 AND status=$2',[candidate.id,'deleted']);
      await client.query('COMMIT');
      removed++;
    }catch(error){
      await client.query('ROLLBACK').catch(()=>{});
      console.error('AZUL scheduled account deletion failed:',candidate.id,error.message);
    }finally{client.release();}
  }
  if(removed)console.log('AZUL expired accounts permanently deleted:',removed);
  return removed;
}

async function purgeExpiredIncompleteRegistrations() {
  const pending = await pool.query(
    `SELECT id FROM users WHERE registration_completed=FALSE
     AND registration_started_at < now()-interval '30 minutes' ORDER BY registration_started_at LIMIT 100`
  );
  for (const row of pending.rows) {
    try {
      const [photos, selfies] = await Promise.all([
        pool.query('SELECT object_key FROM profile_photos WHERE user_id=$1', [row.id]),
        pool.query('SELECT selfie_object_key AS object_key FROM verification_submissions WHERE user_id=$1', [row.id])
      ]);
      if (spaces && process.env.SPACES_BUCKET) {
        for (const item of [...photos.rows, ...selfies.rows]) {
          await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: item.object_key }))
            .catch(error => console.warn('AZUL expired draft object cleanup failed:', error.name));
          if (String(item.object_key).startsWith('users/')) {
            await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: item.object_key + '.natural2k.jpg' }))
              .catch(error => { if (error?.name !== 'NoSuchKey' && error?.$metadata?.httpStatusCode !== 404) console.warn('AZUL expired derived image cleanup failed:', error.name); });
          }
        }
      }
      await pool.query('DELETE FROM users WHERE id=$1 AND registration_completed=FALSE', [row.id]);
    } catch (error) {
      console.error('AZUL expired incomplete registration cleanup failed:', row.id, error.message);
    }
  }
  if (pending.rowCount) console.log('AZUL abandoned registrations cleaned:', pending.rowCount);
}

app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin: (origin, cb) => {
  const allowed = (process.env.CORS_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
  if (!origin || allowed.length === 0 || allowed.includes(origin)) return cb(null, true);
  return cb(new Error('Origin not allowed'));
} }));
app.use(express.json({ limit: '1mb' }));
// Rate-limit authenticated traffic per account, not per shared mobile-carrier/NAT IP.
// This prevents unrelated AZUL users on the same network from blocking one another.
app.use('/api/', rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 1200,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: req => {
    const authorization = req.headers.authorization || '';
    if (authorization.startsWith('Bearer ')) {
      try {
        const payload = jwt.verify(authorization.slice(7), jwtSecret, {
          issuer: 'azul-api', audience: 'azul-android'
        });
        if (payload && payload.sub) return 'user:' + String(payload.sub);
      } catch { /* Invalid/expired tokens fall back to the IP bucket. */ }
    }
    return req.ip;
  }
}));
// Protect shared networks without allowing one account to be attacked from many IPs.
const authIpFailureLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: 'draft-7', legacyHeaders: false,
  skipSuccessfulRequests: true,
  handler: (_req, res) => res.status(429).json({ error: 'AUTH_IP_RATE_LIMITED', retryAfterSeconds: 900 })
});
const authEmailFailures = new Map();
const AUTH_EMAIL_FAILURE_LIMIT = 10;
const AUTH_FAILURE_WINDOW_MS = 15 * 60 * 1000;
function authEmailFailureGuard(req, res, next) {
  const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!rawEmail || rawEmail.length > 254) return next();
  const key = crypto.createHash('sha256').update(rawEmail).digest('hex');
  const now = Date.now();
  let bucket = authEmailFailures.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { failures: 0, resetAt: now + AUTH_FAILURE_WINDOW_MS };
    authEmailFailures.set(key, bucket);
  }
  if (bucket.failures >= AUTH_EMAIL_FAILURE_LIMIT) {
    const retry = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.set('Retry-After', String(retry));
    return res.status(429).json({ error: 'AUTH_ACCOUNT_RATE_LIMITED', retryAfterSeconds: retry });
  }
  bucket.failures += 1;
  let settled = false;
  res.once('finish', () => {
    if (settled) return;
    settled = true;
    if ((res.statusCode >= 200 && res.statusCode < 300) || res.statusCode === 429) bucket.failures = Math.max(0, bucket.failures - 1);
    if (authEmailFailures.size > 50000) {
      for (const [k, v] of authEmailFailures) if (v.resetAt <= Date.now()) authEmailFailures.delete(k);
      while (authEmailFailures.size > 50000) authEmailFailures.delete(authEmailFailures.keys().next().value);
    }
  });
  next();
}
app.use('/api/auth/', authIpFailureLimiter, authEmailFailureGuard);

const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const tokenFor = user => jwt.sign({ sub: user.id, email: user.email }, jwtSecret, { expiresIn: '7d', issuer: 'azul-api', audience: 'azul-android' });
const auth = asyncRoute(async (req, res, next) => {
  const value = req.headers.authorization || '';
  if (!value.startsWith('Bearer ')) return res.status(401).json({ error: 'AUTH_REQUIRED' });
  try {
    const payload = jwt.verify(value.slice(7), jwtSecret, { issuer: 'azul-api', audience: 'azul-android' });
    const result = await pool.query('SELECT id, full_name, email, created_at, registration_completed FROM users WHERE id=$1 AND status=$2', [payload.sub, 'active']);
    if (!result.rowCount) return res.status(401).json({ error: 'INVALID_SESSION' });
    const user = result.rows[0];
    if (!user.registration_completed) {
      const allowed = new Set([
        'POST /api/auth/complete-registration', 'POST /api/auth/abandon-registration',
        'PATCH /api/me/profile', 'GET /api/me/settings', 'PUT /api/me/settings',
        'POST /api/me/photos/upload-url', 'POST /api/me/photos/complete',
        'POST /api/me/verification/selfie-upload-url', 'POST /api/me/verification/selfie-complete'
      ]);
      if (!allowed.has(`${req.method} ${req.path}`)) return res.status(403).json({ error: 'REGISTRATION_INCOMPLETE' });
    }
    req.user = user; next();
  } catch { return res.status(401).json({ error: 'INVALID_SESSION' }); }
});


const azulAdminEmails = new Set(
  String(process.env.AZUL_ADMIN_EMAILS || 'datingbayra@gmail.com')
    .split(',').map(value => value.trim().toLowerCase()).filter(Boolean)
);
app.get('/api/admin/me', auth, (req, res) => {
  const email = String(req.user?.email || '').trim().toLowerCase();
  if (!email || !azulAdminEmails.has(email)) {
    return res.status(403).json({ error: 'ADMIN_ACCESS_DENIED' });
  }
  res.set('Cache-Control', 'no-store');
  return res.json({
    ok: true,
    user: {
      id: req.user.id,
      full_name: req.user.full_name,
      email: req.user.email
    }
  });
});


  // AZUL_ADMIN_MANAGEMENT_API_V1
 const requireAzulAdmin=(req,res,next)=>{const email=String(req.user?.email||'').trim().toLowerCase();if(!email||!azulAdminEmails.has(email))return res.status(403).json({error:'ADMIN_ACCESS_DENIED'});res.set('Cache-Control','no-store');next()};
// AZUL_CHAT_MODERATION_API_V1
 app.get('/api/admin/moderation/chats',auth,requireAzulAdmin,asyncRoute(async(req,res)=>{
  await ensureAzulModerationSchema();
  const backfill=await pool.query("SELECT m.id,m.chat_id,m.sender_id,m.body FROM messages m WHERE m.body NOT LIKE 'AZUL_CALL:%' AND m.body NOT LIKE 'AZUL_VOICE:%' AND NOT EXISTS(SELECT 1 FROM chat_moderation_flags f WHERE f.message_id=m.id) ORDER BY m.created_at DESC LIMIT 20000");
  for(const m of backfill.rows)await flagAzulMessage(m);
  const sql="SELECT f.id AS flag_id,f.chat_id,f.message_id,f.sender_id,f.reason,f.matched_terms,f.created_at AS flagged_at,sender.full_name AS sender_name,sender.email AS sender_email,sender.age AS sender_age,sender.country AS sender_country,COALESCE(sp.avatar_url,sphoto.public_url,'') AS sender_avatar,partner.id AS partner_id,partner.full_name AS partner_name,partner.email AS partner_email,partner.age AS partner_age,partner.country AS partner_country,COALESCE(pp.avatar_url,pphoto.public_url,'') AS partner_avatar,msg.body AS flagged_body,msg.created_at AS message_at,COALESCE(ctx.messages,'[]'::jsonb) AS messages FROM chat_moderation_flags f JOIN chats c ON c.id=f.chat_id JOIN users sender ON sender.id=f.sender_id JOIN users partner ON partner.id=CASE WHEN c.user_a=f.sender_id THEN c.user_b ELSE c.user_a END LEFT JOIN profiles sp ON sp.user_id=sender.id LEFT JOIN profiles pp ON pp.user_id=partner.id LEFT JOIN LATERAL(SELECT public_url FROM profile_photos WHERE user_id=sender.id ORDER BY is_primary DESC,position,created_at LIMIT 1)sphoto ON TRUE LEFT JOIN LATERAL(SELECT public_url FROM profile_photos WHERE user_id=partner.id ORDER BY is_primary DESC,position,created_at LIMIT 1)pphoto ON TRUE JOIN messages msg ON msg.id=f.message_id LEFT JOIN LATERAL(SELECT jsonb_agg(jsonb_build_object('id',x.id,'senderId',x.sender_id,'senderName',xu.full_name,'body',x.body,'createdAt',x.created_at) ORDER BY x.created_at) AS messages FROM(SELECT m.id,m.sender_id,m.body,m.created_at FROM messages m WHERE m.chat_id=f.chat_id AND m.body NOT LIKE 'AZUL_CALL:%' AND m.body NOT LIKE 'AZUL_VOICE:%' ORDER BY m.created_at DESC LIMIT 40)x JOIN users xu ON xu.id=x.sender_id)ctx ON TRUE WHERE f.status='pending' ORDER BY f.created_at DESC LIMIT 300";
  const r=await pool.query(sql);const items=r.rows.map(x=>({...x,reasonLabel:x.reason==='phone_number'?'رقم هاتف':'محتوى جنسي'}));res.json({items,count:items.length});
 }));
 app.patch('/api/admin/moderation/flags/:flagId',auth,requireAzulAdmin,asyncRoute(async(req,res)=>{
  const id=Number(req.params.flagId);if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:'INVALID_FLAG_ID'});
  const p=z.object({action:z.enum(['dismiss','reviewed'])}).strict().safeParse(req.body);if(!p.success)return res.status(400).json({error:'INVALID_MODERATION_ACTION'});
  const r=await pool.query("UPDATE chat_moderation_flags SET status=$2,reviewed_at=now(),reviewed_by=$3 WHERE id=$1 AND status='pending' RETURNING id",[id,p.data.action,req.user.id]);if(!r.rowCount)return res.status(404).json({error:'FLAG_NOT_FOUND'});
  await pool.query('CREATE TABLE IF NOT EXISTS admin_audit_logs(id BIGSERIAL PRIMARY KEY,admin_user_id UUID NOT NULL,target_user_id UUID NOT NULL,action VARCHAR(60) NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  const target=await pool.query('SELECT sender_id FROM chat_moderation_flags WHERE id=$1',[id]);if(target.rowCount)await pool.query('INSERT INTO admin_audit_logs(admin_user_id,target_user_id,action) VALUES($1,$2,$3)',[req.user.id,target.rows[0].sender_id,'moderation_'+p.data.action]);res.json({success:true});
 }));
 // AZUL_ADMIN_USER_DETAILS_V1
app.get('/api/admin/users/:userId/photos/:photoId/download',auth,requireAzulAdmin,asyncRoute(async(req,res)=>{const userId=String(req.params.userId||''),photoId=String(req.params.photoId||'');const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;if(!uuid.test(userId)||!uuid.test(photoId))return res.status(400).json({error:'INVALID_PHOTO_REFERENCE'});if(!spaces||!process.env.SPACES_BUCKET)return res.status(503).json({error:'OBJECT_STORAGE_UNAVAILABLE'});const photo=await pool.query('SELECT object_key FROM profile_photos WHERE id=$1 AND user_id=$2',[photoId,userId]);if(!photo.rowCount)return res.status(404).json({error:'PHOTO_NOT_FOUND'});const object=await spaces.send(new GetObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:photo.rows[0].object_key}));res.setHeader('Content-Type',object.ContentType||'application/octet-stream');res.setHeader('Content-Disposition','attachment; filename="AZUL-member-photo.jpg"');res.setHeader('Cache-Control','private, no-store');if(object.ContentLength!=null)res.setHeader('Content-Length',String(object.ContentLength));object.Body.on('error',e=>{console.error('AZUL admin photo download stream',e.name);if(!res.headersSent)res.status(502);res.end()});object.Body.pipe(res)}));
app.get('/api/admin/users/:userId/details',auth,requireAzulAdmin,asyncRoute(async(req,res)=>{
 const userId=String(req.params.userId||'');if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId))return res.status(400).json({error:'INVALID_USER_ID'});
 const [user,photos,matches,chats,compliments]=await Promise.all([
 pool.query(`SELECT u.id,u.full_name,u.email,u.age,u.gender,u.country,u.created_at,u.last_login_at,u.status,p.city,p.bio,p.verified FROM users u LEFT JOIN profiles p ON p.user_id=u.id WHERE u.id=$1 AND u.registration_completed=TRUE`,[userId]),
 pool.query('SELECT id,public_url,position,is_primary,created_at FROM profile_photos WHERE user_id=$1 ORDER BY is_primary DESC,position,created_at',[userId]),
 pool.query(`SELECT m.id,m.created_at,other.id AS user_id,other.full_name,other.age,other.country,p.city,COALESCE(p.verified,FALSE) AS verified FROM matches m JOIN users other ON other.id=CASE WHEN m.user_a=$1 THEN m.user_b ELSE m.user_a END LEFT JOIN profiles p ON p.user_id=other.id WHERE m.user_a=$1 OR m.user_b=$1 ORDER BY m.created_at DESC LIMIT 500`,[userId]),
 pool.query(`SELECT c.id,c.chat_kind,c.created_at,other.id AS partner_id,other.full_name AS partner_name,other.age AS partner_age,other.country AS partner_country,p.city AS partner_city,(SELECT MAX(mm.created_at) FROM messages mm WHERE mm.chat_id=c.id) AS last_message_at,COALESCE((SELECT json_agg(json_build_object('id',recent.id,'senderId',recent.sender_id,'senderName',CASE WHEN recent.sender_id=$1 THEN 'الحساب' ELSE other.full_name END,'body',recent.body,'createdAt',recent.created_at) ORDER BY recent.created_at ASC,recent.id ASC) FROM (SELECT id,sender_id,body,created_at FROM messages WHERE chat_id=c.id ORDER BY created_at DESC,id DESC LIMIT 500) recent),'[]'::json) AS messages FROM chats c JOIN users other ON other.id=CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END LEFT JOIN profiles p ON p.user_id=other.id WHERE c.user_a=$1 OR c.user_b=$1 ORDER BY COALESCE((SELECT MAX(mm.created_at) FROM messages mm WHERE mm.chat_id=c.id),c.created_at) DESC LIMIT 200`,[userId]),
 pool.query(`SELECT cp.id,cp.body,cp.status,cp.created_at,cp.opened_at,cp.replied_at,sender.id AS sender_id,sender.full_name AS sender_name,sender.age AS sender_age,sender.country AS sender_country,sp.city AS sender_city FROM compliments cp JOIN users sender ON sender.id=cp.sender_id LEFT JOIN profiles sp ON sp.user_id=sender.id WHERE cp.receiver_id=$1 ORDER BY cp.created_at DESC LIMIT 500`,[userId])]);
 if(!user.rowCount)return res.status(404).json({error:'USER_NOT_FOUND'});
 await pool.query('CREATE TABLE IF NOT EXISTS admin_audit_logs(id BIGSERIAL PRIMARY KEY,admin_user_id UUID NOT NULL,target_user_id UUID NOT NULL,action VARCHAR(60) NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now())');
 await pool.query('INSERT INTO admin_audit_logs(admin_user_id,target_user_id,action) VALUES($1,$2,$3)',[req.user.id,userId,'view_user_details']);
 res.json({user:user.rows[0],photos:photos.rows,matches:matches.rows,chats:chats.rows,receivedCompliments:compliments.rows});
}));
app.get('/api/admin/dashboard/stats',auth,requireAzulAdmin,asyncRoute(async(req,res)=>{const r=await pool.query(`SELECT COUNT(*)::int AS total_users FROM users WHERE registration_completed=TRUE AND NOT (LOWER(COALESCE(email,'')) = ANY($1::text[]))`,[Array.from(azulAdminEmails)]);res.set('Cache-Control','no-store');res.json({totalUsers:Number(r.rows[0]?.total_users||0)})}));
app.get('/api/admin/users',auth,requireAzulAdmin,asyncRoute(async(req,res)=>{const q=String(req.query.q||'').trim().slice(0,120);const r=await pool.query(`SELECT u.id,u.full_name,u.email,u.age,u.gender,u.country,u.created_at,u.status,COALESCE(p.city,'') AS city,COALESCE(p.verified,FALSE) AS verified,ph.object_key AS avatar_object_key FROM users u LEFT JOIN profiles p ON p.user_id=u.id LEFT JOIN LATERAL(SELECT object_key FROM profile_photos WHERE user_id=u.id ORDER BY is_primary DESC,position ASC,created_at ASC LIMIT 1)ph ON TRUE WHERE u.registration_completed=TRUE AND NOT (LOWER(COALESCE(u.email,'')) = ANY($2::text[])) AND ($1='' OR u.full_name ILIKE '%'||$1||'%' OR u.email ILIKE '%'||$1||'%') ORDER BY u.created_at DESC LIMIT 500`,[q,Array.from(azulAdminEmails)]);const users=await Promise.all(r.rows.map(async u=>({...u,avatar_url:u.avatar_object_key&&spaces&&process.env.SPACES_BUCKET?await getSignedUrl(spaces,new GetObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:u.avatar_object_key}),{expiresIn:900}):''})));res.set('Cache-Control','no-store');res.json({users})}));
 app.patch('/api/admin/users/:userId/access',auth,requireAzulAdmin,asyncRoute(async(req,res)=>{const id=String(req.params.userId||'');if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))return res.status(400).json({error:'INVALID_USER_ID'});const parsed=z.object({action:z.enum(['block','unblock'])}).strict().safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'INVALID_ACCESS_ACTION'});const target=await pool.query('SELECT id,email,status FROM users WHERE id=$1 AND registration_completed=TRUE',[id]);if(!target.rowCount)return res.status(404).json({error:'USER_NOT_FOUND'});const targetEmail=String(target.rows[0].email||'').trim().toLowerCase();if(target.rows[0].id===req.user.id||azulAdminEmails.has(targetEmail))return res.status(403).json({error:'CANNOT_CHANGE_ADMIN_ACCESS'});const status=parsed.data.action==='block'?'blocked':'active';const updated=await pool.query('UPDATE users SET status=$2 WHERE id=$1 RETURNING id,status',[id,status]);await pool.query('CREATE TABLE IF NOT EXISTS admin_audit_logs(id BIGSERIAL PRIMARY KEY,admin_user_id UUID NOT NULL,target_user_id UUID NOT NULL,action VARCHAR(60) NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now())');await pool.query('INSERT INTO admin_audit_logs(admin_user_id,target_user_id,action) VALUES($1,$2,$3)',[req.user.id,id,parsed.data.action==='block'?'block_user':'unblock_user']);res.json({success:true,userId:updated.rows[0].id,status:updated.rows[0].status})}));
 app.delete('/api/admin/users/:userId',auth,requireAzulAdmin,asyncRoute(async(req,res)=>{const id=String(req.params.userId||'');if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))return res.status(400).json({error:'INVALID_USER_ID'});const u=await pool.query('SELECT id,email FROM users WHERE id=$1 AND registration_completed=TRUE',[id]);if(!u.rowCount)return res.status(404).json({error:'USER_NOT_FOUND'});if(String(u.rows[0].email||'').toLowerCase()===String(req.user.email||'').toLowerCase()||azulAdminEmails.has(String(u.rows[0].email||'').toLowerCase()))return res.status(403).json({error:'CANNOT_DELETE_ADMIN_ACCOUNT'});const [p,v]=await Promise.all([pool.query('SELECT object_key FROM profile_photos WHERE user_id=$1',[id]),pool.query('SELECT selfie_object_key AS object_key FROM verification_submissions WHERE user_id=$1',[id])]);if((p.rowCount||v.rowCount)&&(!spaces||!process.env.SPACES_BUCKET))return res.status(503).json({error:'OBJECT_STORAGE_UNAVAILABLE'});await pool.query('DELETE FROM users WHERE id=$1',[id]);if(spaces&&process.env.SPACES_BUCKET)for(const x of [...p.rows,...v.rows]){await spaces.send(new DeleteObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:x.object_key})).catch(e=>console.error('AZUL admin object cleanup',e.name));if(String(x.object_key).startsWith('users/'))await spaces.send(new DeleteObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:x.object_key+'.natural2k.jpg'})).catch(e=>{if(e?.name!=='NoSuchKey'&&e?.$metadata?.httpStatusCode!==404)console.error('AZUL admin derived cleanup',e.name)})}res.json({success:true,deletedUserId:id})}));
 app.get('/api/admin/verification',auth,requireAzulAdmin,asyncRoute(async(_req,res)=>{
 if(!spaces||!process.env.SPACES_BUCKET)return res.status(503).json({error:'VERIFICATION_STORAGE_NOT_CONFIGURED'});
 const r=await pool.query(`SELECT v.user_id,v.selfie_object_key,v.status,v.submitted_at,u.full_name,u.email,u.age,u.gender,u.country,p.city,p.bio,
 COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile,
 COALESCE(us.settings,'{}'::jsonb) AS all_settings
 FROM verification_submissions v JOIN users u ON u.id=v.user_id
 LEFT JOIN profiles p ON p.user_id=u.id LEFT JOIN user_settings us ON us.user_id=u.id
 WHERE v.status='pending' AND u.registration_completed=TRUE
 ORDER BY v.submitted_at ASC LIMIT 200`);
 const items=await Promise.all(r.rows.map(async x=>{
  const photos=await pool.query('SELECT id,object_key,position,is_primary,content_type,byte_size,created_at FROM profile_photos WHERE user_id=$1 ORDER BY is_primary DESC,position,created_at',[x.user_id]);
  const profilePhotos=await Promise.all(photos.rows.map(async p=>({id:p.id,url:await getSignedUrl(spaces,new GetObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:p.object_key}),{expiresIn:900}),position:p.position,isPrimary:p.is_primary,contentType:p.content_type,byteSize:p.byte_size,createdAt:p.created_at})));
  return {userId:x.user_id,name:x.full_name,email:x.email,age:x.age,gender:x.gender,country:x.country,city:x.city,bio:x.bio||'',status:x.status,submittedAt:x.submitted_at,
   imageUrl:await getSignedUrl(spaces,new GetObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:x.selfie_object_key}),{expiresIn:900}),
   photos:profilePhotos,onboardingProfile:x.onboarding_profile||{},settings:x.all_settings||{}};
 }));
 res.set('Cache-Control','no-store');res.json({items});
}));
app.patch('/api/admin/verification/:userId',auth,requireAzulAdmin,asyncRoute(async(req,res)=>{
 const p=z.object({action:z.enum(['approve','reject']),fullName:z.string().trim().min(2).max(100),age:z.number().int().min(18).max(100),gender:z.enum(['male','female']).optional(),country:z.string().trim().min(2).max(80),city:z.string().trim().min(1).max(80),bio:z.string().max(2000).optional()}).strict().safeParse(req.body);
 if(!p.success)return res.status(400).json({error:'INVALID_ADMIN_REVIEW'});
 const d=p.data,c=await pool.connect();
 if(d.action==='approve'){const photoCount=await pool.query('SELECT COUNT(*)::int AS count FROM profile_photos WHERE user_id=$1',[req.params.userId]);if(!photoCount.rows[0]?.count)return res.status(409).json({error:'AT_LEAST_ONE_PROFILE_PHOTO_REQUIRED'});}
 try{
  await c.query('BEGIN');
  const v=await c.query("UPDATE verification_submissions SET status=$2,reviewed_at=now(),updated_at=now() WHERE user_id=$1 AND status='pending' RETURNING user_id",[req.params.userId,d.action==='approve'?'approved':'rejected']);
  if(!v.rowCount){await c.query('ROLLBACK');return res.status(404).json({error:'PENDING_VERIFICATION_NOT_FOUND'})}
  await c.query('UPDATE users SET full_name=$2,age=$3,gender=COALESCE($4,gender),country=$5 WHERE id=$1',[req.params.userId,d.fullName,d.age,d.gender??null,d.country]);
  await c.query("INSERT INTO profiles(user_id,city,bio,verified,visibility,account_state) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id) DO UPDATE SET city=$2,bio=$3,verified=$4,visibility=$5,account_state=$6,updated_at=now()",
   [req.params.userId,d.city,d.bio??'',d.action==='approve',d.action==='approve'?'public':'private',d.action==='approve'?'active':'paused']);
  await c.query('COMMIT');res.json({success:true,status:d.action==='approve'?'approved':'rejected',published:d.action==='approve'});
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e}finally{c.release()}
}));
app.delete('/api/admin/verification/:userId/photos/:photoId',auth,requireAzulAdmin,asyncRoute(async(req,res)=>{
 const {userId,photoId}=req.params;
 if(!z.string().uuid().safeParse(userId).success||!z.string().uuid().safeParse(photoId).success)return res.status(400).json({error:'INVALID_PHOTO_REFERENCE'});
 if(!spaces||!process.env.SPACES_BUCKET)return res.status(503).json({error:'OBJECT_STORAGE_UNAVAILABLE'});
 const found=await pool.query('SELECT object_key FROM profile_photos WHERE id=$1 AND user_id=$2',[photoId,userId]);
 if(!found.rowCount)return res.status(404).json({error:'PHOTO_NOT_FOUND'});
 await spaces.send(new DeleteObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:found.rows[0].object_key}));
 await pool.query('DELETE FROM profile_photos WHERE id=$1 AND user_id=$2',[photoId,userId]);
 await pool.query("UPDATE profiles SET avatar_url=(SELECT public_url FROM profile_photos WHERE user_id=$1 ORDER BY is_primary DESC,position,created_at LIMIT 1),updated_at=now() WHERE user_id=$1",[userId]);
 res.json({success:true,deleted:true});
}));
app.delete('/api/admin/verification/:userId/photo',auth,requireAzulAdmin,asyncRoute(async(req,res)=>{
 const r=await pool.query('SELECT selfie_object_key FROM verification_submissions WHERE user_id=$1 AND status=$2',[req.params.userId,'pending']);
 if(!r.rowCount)return res.status(404).json({error:'VERIFICATION_NOT_FOUND'});
 if(!spaces||!process.env.SPACES_BUCKET)return res.status(503).json({error:'VERIFICATION_STORAGE_NOT_CONFIGURED'});
 await spaces.send(new DeleteObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:r.rows[0].selfie_object_key}));
 await pool.query('DELETE FROM verification_submissions WHERE user_id=$1',[req.params.userId]);
 await pool.query("UPDATE profiles SET verified=FALSE,visibility='private',account_state='paused',updated_at=now() WHERE user_id=$1",[req.params.userId]);
 res.json({success:true,deleted:true});
}));
app.get('/health', asyncRoute(async (_req, res) => {
  await pool.query('SELECT 1');
  res.json({ status: 'ok', service: 'azul-api', database: 'connected' });
}));

// Public country-scoped city directory used during onboarding (no account exists yet).
const AZUL_GEO_DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data');
const azulCountryCodes = new Map();
try {
  const countryInfo = readFileSync(path.join(AZUL_GEO_DATA_DIR, 'countryInfo.txt'), 'utf8');
  for (const line of countryInfo.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const cols = line.split('\t');
    const code = (cols[0] || '').trim();
    if (!code) continue;
    for (const alias of [cols[4], cols[5], ...(cols[6] || '').split(',')]) {
      const key = String(alias || '').trim().toLocaleLowerCase();
      if (key) azulCountryCodes.set(key, code);
    }
  }
} catch (error) { console.error('AZUL city directory country metadata unavailable:', error.message); }
// Common current/short country labels used by the AZUL country picker.
for (const [alias, code] of [['palestine', 'PS'], ['türkiye', 'TR'], ['turkiye', 'TR'], ['congo', 'CG'], ['dr congo', 'CD'], ['democratic republic of congo', 'CD']]) azulCountryCodes.set(alias, code);
const azulCitiesByCountry = new Map();
try {
  const cityRows = readFileSync(path.join(AZUL_GEO_DATA_DIR, 'cities500.txt'), 'utf8');
  for (const line of cityRows.split(/\r?\n/)) {
    if (!line) continue;
    const cols = line.split('\t');
    const code = (cols[8] || '').trim();
    const name = (cols[1] || '').trim();
    const ascii = (cols[2] || '').trim();
    if (!code || !name || cols[6] !== 'P') continue;
    if (!azulCitiesByCountry.has(code)) azulCitiesByCountry.set(code, new Map());
    const names = azulCitiesByCountry.get(code);
    names.set(name.toLocaleLowerCase(), name);
    if (ascii) names.set(ascii.toLocaleLowerCase(), ascii);
  }
} catch (error) { console.error('AZUL city directory data unavailable:', error.message); }
app.get('/api/public/cities', (req, res) => {
  const country = String(req.query.country || '').trim().toLocaleLowerCase();
  const query = String(req.query.q || '').trim().toLocaleLowerCase();
  if (!country || country.length > 100 || query.length > 100) return res.status(400).json({ error: 'COUNTRY_REQUIRED' });
  const code = azulCountryCodes.get(country);
  const names = code ? azulCitiesByCountry.get(code) : null;
  if (!names) return res.json({ cities: [], total: 0 });
  const cities = [...names.values()].filter(name => !query || name.toLocaleLowerCase().includes(query)).sort((a, b) => a.localeCompare(b));
  res.set('Cache-Control', 'public, max-age=86400');
  res.json({ cities: cities.slice(0, 500), total: cities.length });
});

const registerSchema = z.object({
  fullName: z.string().trim().min(2).max(80),
  email: z.string().trim().email().max(254).transform(v => v.toLowerCase()),
  password: z.string().min(10).max(72),
  age: z.number().int().min(18).max(100).nullable().optional(),
  gender: z.enum(['male', 'female']).nullable().optional(),
  country: z.string().trim().min(2).max(80).optional(),
  city: z.string().trim().min(2).max(100).optional()
});
app.post('/api/auth/register', asyncRoute(async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT', details: parsed.error.flatten() });
  const { fullName, email, password, age, gender, country, city } = parsed.data;
  const hash = await bcrypt.hash(password, 12);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      'SELECT id,registration_completed FROM users WHERE email=$1 FOR UPDATE',
      [email]
    );
    if (existing.rowCount) {
      if (existing.rows[0].registration_completed) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'EMAIL_ALREADY_REGISTERED' });
      }
      // A pending registration is not an account. Discard it and start clean
      // so an abandoned email is never treated as already registered.
      await client.query(
        'DELETE FROM users WHERE id=$1 AND registration_completed=FALSE',
        [existing.rows[0].id]
      );
    }
    const result = await client.query(
      `INSERT INTO users(full_name,email,password_hash,age,gender,country,registration_completed,registration_started_at)
       VALUES($1,$2,$3,$4,$5,$6,FALSE,now())
       RETURNING id,full_name,email,age,gender,country,created_at,registration_completed`,
      [fullName, email, hash, age, gender, country || null]
    );
    const user = result.rows[0];
    await client.query('INSERT INTO profiles(user_id,city) VALUES($1,$2)', [user.id, city || null]);
    await client.query('COMMIT');
    res.status(201).json({ token: tokenFor(user), user, isNewUser: true, registrationCompleted: false });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (rollbackError) { console.error('AZUL registration rollback failed:', rollbackError.message); }
    if (e.code === '23505') return res.status(409).json({ error: 'EMAIL_ALREADY_REGISTERED' });
    throw e;
  } finally {
    client.release();
  }
}));

const loginSchema = z.object({ email: z.string().trim().email().transform(v => v.toLowerCase()), password: z.string().min(1).max(72) });
app.post('/api/auth/login', asyncRoute(async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT' });
  const result = await pool.query("SELECT id,full_name,email,password_hash,age,gender,country,created_at,status,deletion_requested_at,registration_completed,(status='deleted' AND deletion_requested_at > now()-interval '14 days') AS deletion_reversible FROM users WHERE email=$1", [parsed.data.email]);
  const user = result.rows[0];
  if (!user || !(await bcrypt.compare(parsed.data.password, user.password_hash))) return res.status(401).json({ error: 'INVALID_CREDENTIALS' });
  if (!user.registration_completed) return res.status(403).json({ error: 'REGISTRATION_INCOMPLETE' });
  if (user.status === 'deleted') {
    if (!user.deletion_reversible) {
      return res.status(410).json({ error: 'ACCOUNT_DELETION_FINALIZED' });
    }
    const restoreClient = await pool.connect();
    try {
      await restoreClient.query('BEGIN');
      const restored = await restoreClient.query(
        "UPDATE users SET status='active',deletion_requested_at=NULL WHERE id=$1 AND status='deleted' AND deletion_requested_at > now()-interval '14 days' RETURNING id",
        [user.id]
      );
      if (!restored.rowCount) {
        await restoreClient.query('ROLLBACK');
        return res.status(410).json({ error: 'ACCOUNT_DELETION_FINALIZED' });
      }
      await restoreClient.query("UPDATE profiles SET visibility='public',account_state='active',updated_at=now() WHERE user_id=$1", [user.id]);
      await restoreClient.query('COMMIT');
      user.status='active';
      user.deletion_requested_at=null;
    } catch (e) {
      await restoreClient.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      restoreClient.release();
    }
  }
  if (user.status !== 'active') return res.status(401).json({ error: 'INVALID_CREDENTIALS' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO profiles(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING', [user.id]);
    const profileCheck = await client.query('SELECT user_id FROM profiles WHERE user_id=$1', [user.id]);
    if (!profileCheck.rowCount) throw new Error('PROFILE_RESTORE_FAILED');
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (rollbackError) { console.error('AZUL login profile rollback failed:', rollbackError.message); }
    throw e;
  } finally {
    client.release();
  }
  await pool.query('UPDATE users SET last_login_at=now() WHERE id=$1',[user.id]);
  delete user.password_hash;
  delete user.status;
  delete user.deletion_requested_at;
  res.json({ token: tokenFor(user), user });
}));

// Verify the native Android Google ID token with Google's tokeninfo endpoint.
const googleWebClientId = process.env.GOOGLE_WEB_CLIENT_ID || '234125472754-t2dciqpudc7o2caj9ou1v79d6m6ka7a0.apps.googleusercontent.com';
app.post('/api/auth/google', asyncRoute(async (req, res) => {
  const parsed = z.object({ idToken: z.string().min(100).max(10000), mode: z.enum(['login', 'register']).default('login') }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_GOOGLE_CREDENTIAL' });

  let google;
  try {
    const verifyUrl = new URL('https://oauth2.googleapis.com/tokeninfo');
    verifyUrl.searchParams.set('id_token', parsed.data.idToken);
    const response = await fetch(verifyUrl, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (!response.ok) return res.status(401).json({ error: 'INVALID_GOOGLE_CREDENTIAL' });
    google = await response.json();
  } catch (error) {
    console.warn('AZUL Google token verification unavailable:', error.name || 'verification_error');
    return res.status(503).json({ error: 'GOOGLE_VERIFICATION_UNAVAILABLE' });
  }

  const expiresAt = Number(google?.exp || 0);
  const email = String(google?.email || '').trim().toLowerCase();
  if (google?.aud !== googleWebClientId || !google?.sub ||
      !['accounts.google.com', 'https://accounts.google.com'].includes(String(google?.iss || '')) ||
      !expiresAt || expiresAt <= Math.floor(Date.now() / 1000)) {
    return res.status(401).json({ error: 'INVALID_GOOGLE_CREDENTIAL' });
  }
  if (!email || !['true', true].includes(google?.email_verified)) {
    return res.status(401).json({ error: 'GOOGLE_EMAIL_NOT_VERIFIED' });
  }

  // Google quick registration: create a normal AZUL account on first verified Google sign-in.
  const client = await pool.connect();
  let user;
  let isNewUser = false;
  try {
    await client.query('BEGIN');
    let result = await client.query(
      "SELECT id,full_name,email,age,gender,country,created_at,status,registration_completed FROM users WHERE email=$1 FOR UPDATE",
      [email]
    );
    user = result.rows[0];

    if (user && user.registration_completed && parsed.data.mode === 'register') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'GOOGLE_ACCOUNT_ALREADY_EXISTS' });
    }
    if (user && !user.registration_completed) {
      if (parsed.data.mode === 'login') {
        // An abandoned/incomplete registration is not a login-able AZUL account.
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'GOOGLE_ACCOUNT_NOT_FOUND' });
      }
      // Re-registering with the same Google email starts a fresh pending flow.
      await client.query(
        'DELETE FROM users WHERE id=$1 AND registration_completed=FALSE',
        [user.id]
      );
      user = null;
    }
    if (!user && parsed.data.mode === 'login') {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'GOOGLE_ACCOUNT_NOT_FOUND' });
    }

    if (!user) {
      const googleName = String(google?.name || [google?.given_name, google?.family_name].filter(Boolean).join(' ') || email.split('@')[0]).trim().slice(0, 80);
      const generatedPassword = await bcrypt.hash(crypto.randomBytes(48).toString('hex'), 12);
      result = await client.query(
        `INSERT INTO users(full_name,email,password_hash,age,gender,country,registration_completed,registration_started_at)
         VALUES($1,$2,$3,NULL,NULL,NULL,FALSE,now())
         ON CONFLICT(email) DO NOTHING
         RETURNING id,full_name,email,age,gender,country,created_at,status,registration_completed`,
        [googleName.length >= 2 ? googleName : 'AZUL User', email, generatedPassword]
      );
      user = result.rows[0];
      isNewUser = !!user;
      // A concurrent Google sign-in may have created this email first.
      if (!user) {
        result = await client.query(
          "SELECT id,full_name,email,age,gender,country,created_at,status FROM users WHERE email=$1 FOR UPDATE",
          [email]
        );
        user = result.rows[0];
      }
    }

    if (!user || user.status !== 'active') {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'INVALID_CREDENTIALS' });
    }
    await client.query('INSERT INTO profiles(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING', [user.id]);
    const profileCheck = await client.query('SELECT user_id FROM profiles WHERE user_id=$1', [user.id]);
    if (!profileCheck.rowCount) throw new Error('PROFILE_RESTORE_FAILED');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  if(user.registration_completed) await pool.query('UPDATE users SET last_login_at=now() WHERE id=$1',[user.id]);
  delete user.status;
  res.json({ token: tokenFor(user), user, isNewUser, registrationCompleted: !!user.registration_completed });
}));

app.post('/api/auth/complete-registration', auth, asyncRoute(async (req, res) => {
  const check = await pool.query(
    `SELECT u.age,u.gender,p.city,us.settings->'onboardingProfile' AS onboarding,
       EXISTS(SELECT 1 FROM verification_submissions v WHERE v.user_id=u.id AND v.status IN ('pending','approved')) AS selfie_uploaded
     FROM users u
     LEFT JOIN profiles p ON p.user_id=u.id
     LEFT JOIN user_settings us ON us.user_id=u.id
     WHERE u.id=$1`,
    [req.user.id]
  );
  const row = check.rows[0];
  const ob = row?.onboarding || {};
  const complete = !!row &&
    Number.isInteger(Number(row.age)) && Number(row.age) >= 18 && Number(row.age) <= 100 &&
    ['male','female'].includes(row.gender) &&
    typeof row.city === 'string' && row.city.trim().length >= 2 &&
    typeof ob.profession === 'string' && ob.profession.trim().length >= 1 &&
    Array.isArray(ob.interests) && ob.interests.length >= 3 &&
    Array.isArray(ob.partnerQualities) && ob.partnerQualities.length >= 3 &&
    ob.pledgeAccepted === true && ob.onboardingCompleted === true &&
    row.selfie_uploaded === true;
  if (!complete) return res.status(400).json({ error: 'ONBOARDING_REQUIREMENTS_NOT_MET' });
  const updated = await pool.query(
    `UPDATE users SET registration_completed=TRUE,registration_started_at=NULL
     WHERE id=$1 AND status='active'
     RETURNING id,full_name,email,age,gender,country,created_at`,
    [req.user.id]
  );
  if (!updated.rowCount) return res.status(409).json({ error: 'REGISTRATION_FINALIZATION_FAILED' });
  await pool.query("INSERT INTO profiles(user_id,visibility,account_state) VALUES($1,'private','paused') ON CONFLICT(user_id) DO UPDATE SET visibility='private',account_state='paused',verified=FALSE,updated_at=now()",[req.user.id]);
  await pool.query('UPDATE users SET last_login_at=now() WHERE id=$1',[req.user.id]);
  res.json({ success: true, registrationCompleted: true, token: tokenFor(updated.rows[0]), user: updated.rows[0] });
}));

app.post('/api/auth/abandon-registration', auth, asyncRoute(async (req, res) => {
  if (req.user.registration_completed) return res.json({ success: true, alreadyCompleted: true });
  const [photos, selfies] = await Promise.all([
    pool.query('SELECT object_key FROM profile_photos WHERE user_id=$1', [req.user.id]),
    pool.query('SELECT selfie_object_key AS object_key FROM verification_submissions WHERE user_id=$1', [req.user.id])
  ]);
  if (spaces && process.env.SPACES_BUCKET) {
    for (const item of [...photos.rows, ...selfies.rows]) {
      await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: item.object_key }))
        .catch(error => console.warn('AZUL abandoned registration object cleanup failed:', error.name));
      if (String(item.object_key).startsWith('users/')) {
        await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: item.object_key + '.natural2k.jpg' }))
          .catch(error => { if (error?.name !== 'NoSuchKey' && error?.$metadata?.httpStatusCode !== 404) console.warn('AZUL derived image cleanup failed:', error.name); });
      }
    }
  }
  await pool.query('DELETE FROM users WHERE id=$1 AND registration_completed=FALSE', [req.user.id]);
  res.json({ success: true, registrationDiscarded: true });
}));

app.get('/api/me/vip-access', auth, asyncRoute(async (req, res) => {
  const r = await pool.query("SELECT COALESCE((settings->>'azulVipActive')::boolean,false) AS active FROM user_settings WHERE user_id=$1", [req.user.id]);
  res.json({ vipActive: !!r.rows[0]?.active, source: 'server_access_flag' });
}));

app.get('/api/me', auth, asyncRoute(async (req, res) => {
  const result = await pool.query('SELECT u.id,u.full_name,u.email,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified FROM users u LEFT JOIN profiles p ON p.user_id=u.id WHERE u.id=$1', [req.user.id]);
  res.json({ user: result.rows[0] });
}));

// Boost activation is stored in PostgreSQL so it survives app restarts and devices.
app.get('/api/me/boost', auth, asyncRoute(async (req, res) => {
  const r = await pool.query(
    'SELECT boost_until FROM profiles WHERE user_id=$1',
    [req.user.id]
  );
  const until = r.rows[0]?.boost_until || null;
  res.json({ boostUntil: until, active: !!until && new Date(until).getTime() > Date.now() });
}));

app.post('/api/me/boost', auth, asyncRoute(async (req, res) => {
  const r = await pool.query(
    `UPDATE profiles SET boost_until=now() + interval '30 minutes', updated_at=now()
     WHERE user_id=$1 RETURNING boost_until`,
    [req.user.id]
  );
  if (!r.rowCount) return res.status(404).json({ error: 'PROFILE_NOT_FOUND' });
  res.status(201).json({ success: true, boostUntil: r.rows[0].boost_until, durationSeconds: 1800 });
}));

app.get('/api/profiles/:profileId', auth, asyncRoute(async (req, res) => {
  const r = await pool.query(
    `SELECT u.id,u.full_name,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified,
       COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile,
       COALESCE(photo_data.photos,'[]'::jsonb) AS photos
     FROM users u JOIN profiles p ON p.user_id=u.id
     LEFT JOIN user_settings us ON us.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos
       FROM profile_photos pp WHERE pp.user_id=u.id
     ) photo_data ON TRUE
     WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'
       AND NOT EXISTS(SELECT 1 FROM verification_submissions pending_v WHERE pending_v.user_id=u.id AND pending_v.status='pending')`,
    [req.params.profileId]
  );
  if (!r.rowCount) return res.status(404).json({error:'PROFILE_NOT_FOUND'});
  res.json({profile:r.rows[0]});
}));

app.get('/api/profiles', auth, asyncRoute(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1),