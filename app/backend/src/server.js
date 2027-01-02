import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand, PutObjectAclCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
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


async function createMarriageSafePhoto(displayObjectKey, foreheadTopRatio) {
  if (!Number.isFinite(foreheadTopRatio) || foreheadTopRatio < 0 || foreheadTopRatio >= 0.18)
    return { objectKey: displayObjectKey, adjusted: false };
  const source = await spaces.send(new GetObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: displayObjectKey }));
  if (!source.Body || typeof source.Body.transformToByteArray !== 'function') throw new Error('MARRIAGE_PHOTO_SOURCE_UNREADABLE');
  const input = Buffer.from(await source.Body.transformToByteArray());
  const meta = await sharp(input, { limitInputPixels: 40000000, failOn: 'error' }).metadata();
  const width = meta.width, height = meta.height;
  if (!width || !height) throw new Error('MARRIAGE_PHOTO_DIMENSIONS_INVALID');
  const totalHeight = Math.ceil(height * (1 - foreheadTopRatio) / 0.82);
  const topPad = Math.max(1, totalHeight - height);
  // Blend the first 7% of the original photo, not 7% of the padded canvas.
  const fadeHeight = Math.max(1, Math.round(height * 0.07));
  const fadeSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + fadeHeight + '"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="1"/><stop offset="1" stop-color="#000" stop-opacity="0"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/></svg>');
  const output = await sharp({ create: { width, height: totalHeight, channels: 3, background: '#000000' } })
    // Start the 7% gradient exactly at the black/image boundary so the fade covers 7% of the original photo.
    .composite([{ input, top: topPad, left: 0 }, { input: fadeSvg, top: topPad, left: 0 }])
    .jpeg({ quality: 96, chromaSubsampling: '4:4:4' }).toBuffer();
  const objectKey = displayObjectKey + '.marriage-headsafe.jpg';
  await spaces.send(new PutObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: objectKey, Body: output, ContentLength: output.length, ContentType: 'image/jpeg', CacheControl: 'public, max-age=31536000, immutable' }));
  return { objectKey, adjusted: true };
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
            return finish({ status: 'detected', face: parsed.face, foreheadTopRatio: Number.isFinite(parsed.foreheadTopRatio) ? parsed.foreheadTopRatio : null });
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


// Backfill face metadata for legacy profile photos in small batches.
// This never rewrites image objects; it only stores normalized landmark data.
let legacyFaceBackfillRunning = false;
async function backfillLegacyProfilePhotoFaces() {
  if (legacyFaceBackfillRunning || !spaces || !process.env.SPACES_BUCKET) return;
  legacyFaceBackfillRunning = true;
  try {
    // Older AZUL accounts may still have a cloud avatar in profiles.avatar_url
    // but no profile_photos row. Register only URLs on our configured Spaces CDN
    // and only objects under the owning user's namespace; never rewrite the image.
    const base = cdnBase();
    if (base) {
      const legacy = await pool.query(
        `SELECT p.user_id, p.avatar_url,
                substring(p.avatar_url FROM char_length($1) + 2) AS object_key
           FROM profiles p
          WHERE p.avatar_url LIKE $1 || '/users/%'
            AND NOT EXISTS (
              SELECT 1 FROM profile_photos pp
               WHERE pp.user_id=p.user_id
                 AND (pp.public_url=p.avatar_url OR pp.object_key=substring(p.avatar_url FROM char_length($1) + 2))
            )
          ORDER BY p.updated_at DESC NULLS LAST
          LIMIT 3`,
        [base]
      );
      for (const photo of legacy.rows) {
        if (!photo.object_key || !photo.object_key.startsWith(`users/${photo.user_id}/`)) continue;
        try {
          const head = await spaces.send(new HeadObjectCommand({
            Bucket: process.env.SPACES_BUCKET, Key: photo.object_key
          }));
          if (!head.ContentLength || head.ContentLength > PHOTO_MAX_BYTES ||
              !PHOTO_TYPES.includes(head.ContentType)) continue;
          await pool.query(
            `INSERT INTO profile_photos
               (user_id, object_key, public_url, content_type, byte_size, position, is_primary, face_detection_status)
             SELECT $1,$2,$3,$4,$5,
                    COALESCE((SELECT max(position)+1 FROM profile_photos WHERE user_id=$1),0),
                    NOT EXISTS (SELECT 1 FROM profile_photos WHERE user_id=$1),
                    'pending'
             ON CONFLICT (object_key) DO NOTHING`,
            [photo.user_id, photo.object_key, photo.avatar_url, head.ContentType, head.ContentLength]
          );
        } catch (error) {
          console.warn('AZUL legacy avatar registration skipped:', error.message);
        }
      }
    }

    const pending = await pool.query(
      `SELECT id, object_key FROM profile_photos
        WHERE face_detection_status IN ('pending','unavailable')
           OR (face_detection_status='detected' AND face_outline IS NULL)
        ORDER BY
          CASE WHEN face_detection_status='pending' THEN 0
               WHEN face_detection_status='detected' THEN 1 ELSE 2 END,
          created_at ASC
        LIMIT 3`
    );
    for (const photo of pending.rows) {
      const result = await detectFaceForPhotoObject(photo.object_key);
      if (result.status === 'unavailable') continue;
      const face = result.face;
      await pool.query(
        `UPDATE profile_photos
            SET face_x=$2, face_y=$3, face_width=$4, face_height=$5,
                face_outline=$6::jsonb, face_detection_status=$7,
                face_model=$8, face_detected_at=now()
          WHERE id=$1 AND face_detection_status IN ('pending','unavailable')`,
        [photo.id, face?.x ?? null, face?.y ?? null, face?.width ?? null,
         face?.height ?? null, face?.outline ? JSON.stringify(face.outline) : null,
         result.status, result.status === 'detected' ? 'mediapipe_face_landmarker' : null]
      );
    }
    if (pending.rowCount) console.log(`Legacy profile photo face scan: processed ${pending.rowCount} queued photos`);
  } catch (error) {
    console.error('Legacy profile photo face backfill failed:', error.message);
  } finally {
    legacyFaceBackfillRunning = false;
  }
}


// Create only the storage tables used by the onboarding API. This is safe to run
// on every deployment and does not modify existing user/profile records.
async function ensureOnboardingTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_phone_numbers (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      phone_e164 VARCHAR(16) NOT NULL UNIQUE,
      country_iso CHAR(2),
      national_number VARCHAR(15) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS user_activity (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      last_active_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_user_activity_last_active ON user_activity(last_active_at DESC);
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
    -- One row per visitor/profile pair; repeat visits update the last-seen time.
    CREATE TABLE IF NOT EXISTS profile_visits (
      visitor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      profile_owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      last_visited_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      visit_count INTEGER NOT NULL DEFAULT 1 CHECK (visit_count > 0),
      PRIMARY KEY(visitor_id,profile_owner_id),
      CHECK(visitor_id <> profile_owner_id)
    );
    CREATE INDEX IF NOT EXISTS idx_profile_visits_owner_recent
      ON profile_visits(profile_owner_id,last_visited_at DESC);
    CREATE TABLE IF NOT EXISTS profile_boost_uses (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_profile_boost_uses_user_created
      ON profile_boost_uses(user_id,created_at DESC);
    CREATE TABLE IF NOT EXISTS user_settings (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      settings JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE profiles ADD COLUMN IF NOT EXISTS location_source VARCHAR(30);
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
    ALTER TABLE profile_photos ADD COLUMN IF NOT EXISTS forehead_top_ratio REAL;
    ALTER TABLE profile_photos ADD COLUMN IF NOT EXISTS marriage_object_key TEXT;
    ALTER TABLE profile_photos ADD COLUMN IF NOT EXISTS marriage_public_url TEXT;
    ALTER TABLE profile_photos ADD COLUMN IF NOT EXISTS marriage_processing_status VARCHAR(20) NOT NULL DEFAULT 'pending';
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

  // The application DB role is not the owner of the legacy users table.
  // Required registration columns already exist; age/gender are already nullable.
  // Avoid owner-only ALTER TABLE users statements during application startup.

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
const azulAuthActivityTouchAt = new Map();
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
    req.user = user;
    // Record authenticated foreground activity from normal API traffic as well
    // as the dedicated heartbeat. Throttle writes per account to avoid DB pressure.
    const activityNow = Date.now();
    const activityPrevious = azulAuthActivityTouchAt.get(String(user.id)) || 0;
    if (activityNow - activityPrevious >= 60000) {
      azulAuthActivityTouchAt.set(String(user.id), activityNow);
      if (azulAuthActivityTouchAt.size > 50000) {
        for (const [activityUserId, touchedAt] of azulAuthActivityTouchAt) {
          if (activityNow - touchedAt > 6 * 60 * 60 * 1000) azulAuthActivityTouchAt.delete(activityUserId);
        }
      }
      try {
        await pool.query(
          `INSERT INTO user_activity(user_id,last_active_at) VALUES($1,now())
           ON CONFLICT(user_id) DO UPDATE SET last_active_at=EXCLUDED.last_active_at`,
          [user.id]
        );
      } catch (activityError) {
        console.warn('AZUL authenticated activity update unavailable:', activityError?.message || activityError);
      }
    }
    next();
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
  await pool.query("CREATE TABLE IF NOT EXISTS chat_moderation_flags(id BIGSERIAL PRIMARY KEY,chat_id UUID NOT NULL REFERENCES chats(id) ON DELETE CASCADE,message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,reason VARCHAR(40) NOT NULL,matched_terms JSONB NOT NULL DEFAULT '[]'::jsonb,status VARCHAR(20) NOT NULL DEFAULT 'pending',created_at TIMESTAMPTZ NOT NULL DEFAULT now(),reviewed_at TIMESTAMPTZ,reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,UNIQUE(message_id,reason))");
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
app.get('/api/admin/dashboard/stats',auth,requireAzulAdmin,asyncRoute(async(req,res)=>{const r=await pool.query(`WITH bounds AS (SELECT (date_trunc('day',now() AT TIME ZONE 'Asia/Kuala_Lumpur') AT TIME ZONE 'Asia/Kuala_Lumpur') AS today_start), counts AS (SELECT COUNT(*)::int AS total_users,COUNT(*) FILTER (WHERE u.created_at>=b.today_start AND u.created_at<b.today_start+INTERVAL '1 day')::int AS today_registrations,COUNT(*) FILTER (WHERE u.created_at>=b.today_start-INTERVAL '1 day' AND u.created_at<b.today_start)::int AS yesterday_registrations FROM users u CROSS JOIN bounds b WHERE u.registration_completed=TRUE AND NOT (LOWER(COALESCE(u.email,'')) = ANY($1::text[]))) SELECT *,CASE WHEN yesterday_registrations>0 THEN ROUND(((today_registrations-yesterday_registrations)*100.0/yesterday_registrations)::numeric,1) ELSE NULL END AS daily_growth_percent FROM counts`,[Array.from(azulAdminEmails)]);const row=r.rows[0]||{};res.set('Cache-Control','no-store');res.json({totalUsers:Number(row.total_users||0),todayRegistrations:Number(row.today_registrations||0),yesterdayRegistrations:Number(row.yesterday_registrations||0),dailyGrowthPercent:row.daily_growth_percent===null?null:Number(row.daily_growth_percent)})}));
app.get('/api/admin/users',auth,requireAzulAdmin,asyncRoute(async(req,res)=>{const q=String(req.query.q||'').trim().slice(0,120);const r=await pool.query(`SELECT u.id,u.full_name,u.email,u.age,u.gender,u.country,u.created_at,u.status,COALESCE(p.city,'') AS city,COALESCE(p.verified,FALSE) AS verified,ph.object_key AS avatar_object_key FROM users u LEFT JOIN profiles p ON p.user_id=u.id LEFT JOIN LATERAL(SELECT object_key FROM profile_photos WHERE user_id=u.id ORDER BY is_primary DESC,position ASC,created_at ASC LIMIT 1)ph ON TRUE WHERE u.registration_completed=TRUE AND NOT (LOWER(COALESCE(u.email,'')) = ANY($2::text[])) AND ($1='' OR u.full_name ILIKE '%'||$1||'%' OR u.email ILIKE '%'||$1||'%') ORDER BY u.created_at DESC LIMIT 500`,[q,Array.from(azulAdminEmails)]);const users=await Promise.all(r.rows.map(async u=>({...u,avatar_url:u.avatar_object_key&&spaces&&process.env.SPACES_BUCKET?await getSignedUrl(spaces,new GetObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:u.avatar_object_key}),{expiresIn:900}):''})));res.set('Cache-Control','no-store');res.json({users})}));
 app.patch('/api/admin/users/:userId/access',auth,requireAzulAdmin,asyncRoute(async(req,res)=>{const id=String(req.params.userId||'');if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))return res.status(400).json({error:'INVALID_USER_ID'});const parsed=z.object({action:z.enum(['block','unblock'])}).strict().safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'INVALID_ACCESS_ACTION'});const target=await pool.query('SELECT id,email,status FROM users WHERE id=$1 AND registration_completed=TRUE',[id]);if(!target.rowCount)return res.status(404).json({error:'USER_NOT_FOUND'});const targetEmail=String(target.rows[0].email||'').trim().toLowerCase();if(target.rows[0].id===req.user.id||azulAdminEmails.has(targetEmail))return res.status(403).json({error:'CANNOT_CHANGE_ADMIN_ACCESS'});const status=parsed.data.action==='block'?'blocked':'active';const updated=await pool.query('UPDATE users SET status=$2 WHERE id=$1 RETURNING id,status',[id,status]);await pool.query('CREATE TABLE IF NOT EXISTS admin_audit_logs(id BIGSERIAL PRIMARY KEY,admin_user_id UUID NOT NULL,target_user_id UUID NOT NULL,action VARCHAR(60) NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now())');await pool.query('INSERT INTO admin_audit_logs(admin_user_id,target_user_id,action) VALUES($1,$2,$3)',[req.user.id,id,parsed.data.action==='block'?'block_user':'unblock_user']);res.json({success:true,userId:updated.rows[0].id,status:updated.rows[0].status})}));
 app.delete('/api/admin/users/:userId',auth,requireAzulAdmin,asyncRoute(async(req,res)=>{const id=String(req.params.userId||'');if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))return res.status(400).json({error:'INVALID_USER_ID'});const u=await pool.query('SELECT id,email FROM users WHERE id=$1 AND registration_completed=TRUE',[id]);if(!u.rowCount)return res.status(404).json({error:'USER_NOT_FOUND'});if(String(u.rows[0].email||'').toLowerCase()===String(req.user.email||'').toLowerCase()||azulAdminEmails.has(String(u.rows[0].email||'').toLowerCase()))return res.status(403).json({error:'CANNOT_DELETE_ADMIN_ACCOUNT'});const [p,v]=await Promise.all([pool.query('SELECT object_key FROM profile_photos WHERE user_id=$1',[id]),pool.query('SELECT selfie_object_key AS object_key FROM verification_submissions WHERE user_id=$1',[id])]);if((p.rowCount||v.rowCount)&&(!spaces||!process.env.SPACES_BUCKET))return res.status(503).json({error:'OBJECT_STORAGE_UNAVAILABLE'});await pool.query('DELETE FROM users WHERE id=$1',[id]);if(spaces&&process.env.SPACES_BUCKET)for(const x of [...p.rows,...v.rows]){await spaces.send(new DeleteObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:x.object_key})).catch(e=>console.error('AZUL admin object cleanup',e.name));if(String(x.object_key).startsWith('users/'))await spaces.send(new DeleteObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:x.object_key+'.natural2k.jpg'})).catch(e=>{if(e?.name!=='NoSuchKey'&&e?.$metadata?.httpStatusCode!==404)console.error('AZUL admin derived cleanup',e.name)})}res.json({success:true,deletedUserId:id})}));
 app.get('/api/admin/verification',auth,requireAzulAdmin,asyncRoute(async(_req,res)=>{
 if(!spaces||!process.env.SPACES_BUCKET)return res.status(503).json({error:'VERIFICATION_STORAGE_NOT_CONFIGURED'});
 const r=await pool.query(`SELECT v.user_id,v.selfie_object_key,v.status,v.submitted_at,regexp_replace(BTRIM(u.full_name), '[[:space:]]*[-‐‑‒–—―﹘﹣－][[:space:]]*(what|apa)[[:space:]]*[?]?([[:space:]]+[0-9]{1,3})?[[:space:]]*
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
 const d={...p.data,fullName:p.data.fullName.normalize('NFKC').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g,'').replace(/[\s\p{Pd}\u2212\uFE58\uFE63\uFF0D]+(?:what|apa)(?:[\s\p{P}]*\d{1,3})?[\s\p{P}]*$/iu,'').replace(/\s+/g,' ').trim()},c=await pool.connect();
 if(d.action==='approve'){const photoCount=await pool.query('SELECT COUNT(*)::int AS count FROM profile_photos WHERE user_id=$1',[req.params.userId]);if(!photoCount.rows[0]?.count)return res.status(409).json({error:'AT_LEAST_ONE_PROFILE_PHOTO_REQUIRED'});}
 try{
  await c.query('BEGIN');
  const v=await c.query("UPDATE verification_submissions SET status=$2,reviewed_at=now(),updated_at=now() WHERE user_id=$1 AND status='pending' RETURNING user_id",[req.params.userId,d.action==='approve'?'approved':'rejected']);
  if(!v.rowCount){await c.query('ROLLBACK');return res.status(404).json({error:'PENDING_VERIFICATION_NOT_FOUND'})}
  await c.query(`UPDATE users SET full_name=regexp_replace(BTRIM($2), '[[:space:]]*[-‐‑‒–—―﹘﹣－][[:space:]]*(what|apa)[[:space:]]*[?]?([[:space:]]+[0-9]{1,3})?[[:space:]]*$', '', 'i'),age=$3,gender=COALESCE($4,gender),country=$5 WHERE id=$1`,[req.params.userId,d.fullName,d.age,d.gender??null,d.country]);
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
// Provision GeoNames data automatically when a fresh server has no local directory files.
const AZUL_GEO_DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data');
async function ensureAzulGeoData() {
  const countryFile = path.join(AZUL_GEO_DATA_DIR, 'countryInfo.txt');
  const cityFile = path.join(AZUL_GEO_DATA_DIR, 'cities500.txt');
  if (existsSync(countryFile) && existsSync(cityFile)) return;
  try {
    mkdirSync(AZUL_GEO_DATA_DIR, { recursive: true });
    const fetchText = async (url) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error('GeoNames download failed: ' + response.status);
      return Buffer.from(await response.arrayBuffer());
    };
    if (!existsSync(countryFile)) {
      const data = await fetchText('https://download.geonames.org/export/dump/countryInfo.txt');
      writeFileSync(countryFile, data);
    }
    if (!existsSync(cityFile)) {
      const archivePath = path.join(AZUL_GEO_DATA_DIR, 'cities500.zip');
      const archive = await fetchText('https://download.geonames.org/export/dump/cities500.zip');
      writeFileSync(archivePath, archive);
      execFileSync('python3', ['-c',
        "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); z.extract('cities500.txt', sys.argv[2])",
        archivePath, AZUL_GEO_DATA_DIR
      ], { stdio: 'pipe' });
    }
  } catch (error) {
    console.error('AZUL city directory auto-provision failed:', error.message);
  }
}
await ensureAzulGeoData();
const azulCountryCodes = new Map();
const normalizeAzulCountry = (value) => String(value || '')
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/gi, ' ')
  .trim()
  .toLocaleLowerCase();
const addAzulCountryAlias = (alias, code) => {
  const exact = String(alias || '').trim().toLocaleLowerCase();
  const normalized = normalizeAzulCountry(alias);
  if (exact) azulCountryCodes.set(exact, code);
  if (normalized) azulCountryCodes.set(normalized, code);
};
try {
  const countryInfo = readFileSync(path.join(AZUL_GEO_DATA_DIR, 'countryInfo.txt'), 'utf8');
  for (const line of countryInfo.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const cols = line.split('\t');
    const code = (cols[0] || '').trim().toUpperCase();
    const iso3 = (cols[1] || '').trim().toUpperCase();
    if (!code) continue;
    // GeoNames countryInfo: ISO2, ISO3 and English country name.
    addAzulCountryAlias(code, code);
    if (iso3) addAzulCountryAlias(iso3, code);
    addAzulCountryAlias(cols[4], code);
  }
} catch (error) { console.error('AZUL city directory country metadata unavailable:', error.message); }
// Match the exact English labels used by the AZUL onboarding country picker.
const azulCountryAliases = [
  ['Iran, Islamic Republic of', 'IR'],
  ['Holy See (Vatican City State)', 'VA'],
  ['Congo, The Democratic Republic of the', 'CD'],
  ['Brunei Darussalam', 'BN'],
  ['Bolivia, Plurinational State of', 'BO'],
  ['Taiwan, Province of China', 'TW'],
  ['Tanzania, United Republic of', 'TZ'],
  ['Russian Federation', 'RU'],
  ["Côte d'Ivoire", 'CI'],
  ['Syrian Arab Republic', 'SY'],
  ['Palestine, State of', 'PS'],
  ['Venezuela, Bolivarian Republic of', 'VE'],
  ['Viet Nam', 'VN'],
  ['Korea, Republic of', 'KR'],
  ["Korea, Democratic People's Republic of", 'KP'],
  ["Lao People's Democratic Republic", 'LA'],
  ['Moldova, Republic of', 'MD'],
  ['Micronesia, Federated States of', 'FM'],
  ['Macao', 'MO'],
  ['Curaçao', 'CW'],
  ['Åland Islands', 'AX'],
  ['Czechia', 'CZ'],
  ['Türkiye', 'TR'],
  ['Cabo Verde', 'CV'],
  ['North Macedonia', 'MK'],
  ['Bonaire, Sint Eustatius and Saba', 'BQ'],
  ['Western Sahara', 'EH'],
  ['French Southern Territories', 'TF'],
  ['British Indian Ocean Territory', 'IO'],
  ['United States Minor Outlying Islands', 'UM'],
  ['Falkland Islands (Malvinas)', 'FK'],
  ['Virgin Islands, U.S.', 'VI'],
  ['Virgin Islands, British', 'VG'],
  ['South Georgia and the South Sandwich Islands', 'GS'],
  ['Saint Martin (French part)', 'MF'],
  ['Sint Maarten (Dutch part)', 'SX'],
  ['Saint Barthélemy', 'BL'],
  ['Saint Pierre and Miquelon', 'PM'],
  ['Saint Helena, Ascension and Tristan da Cunha', 'SH'],
  ['Réunion', 'RE'],
  ['French Polynesia', 'PF'],
  ['Guadeloupe', 'GP'],
  ['French Guiana', 'GF'],
  ['New Caledonia', 'NC'],
  ['Wallis and Futuna', 'WF'],
  ['Cocos (Keeling) Islands', 'CC'],
  ['Christmas Island', 'CX'],
  ['Norfolk Island', 'NF'],
  ['Heard Island and McDonald Islands', 'HM'],
  ['Bouvet Island', 'BV'],
  ['Svalbard and Jan Mayen', 'SJ'],
  ['Jersey', 'JE'],
  ['Guernsey', 'GG'],
  ['Isle of Man', 'IM'],
  ['Puerto Rico', 'PR'],
  ['Guam', 'GU'],
  ['American Samoa', 'AS'],
  ['Northern Mariana Islands', 'MP'],
  ['Cook Islands', 'CK'],
  ['Tokelau', 'TK'],
  ['Niue', 'NU'],
  ['Pitcairn', 'PN'],
  ['Turks and Caicos Islands', 'TC'],
  ['Cayman Islands', 'KY'],
  ['Bermuda', 'BM'],
  ['Gibraltar', 'GI'],
  ['Faroe Islands', 'FO'],
  ['Greenland', 'GL'],
  ['Aruba', 'AW'],
  ['Anguilla', 'AI'],
  ['Congo', 'CG'],
  ['Palestine', 'PS'],
  ['Turkiye', 'TR'],
  ['DR Congo', 'CD'],
  ['Democratic Republic of the Congo', 'CD']
];
for (const [alias, code] of azulCountryAliases) addAzulCountryAlias(alias, code);

const azulCitiesByCountry = new Map();
try {
  const cityRows = readFileSync(path.join(AZUL_GEO_DATA_DIR, 'cities500.txt'), 'utf8');
  for (const line of cityRows.split(/\r?\n/)) {
    if (!line) continue;
    const cols = line.split('\t');
    const code = (cols[8] || '').trim().toUpperCase();
    const name = (cols[1] || '').trim();
    const ascii = (cols[2] || '').trim();
    if (!code || !name || cols[6] !== 'P') continue;
    if (!azulCitiesByCountry.has(code)) azulCitiesByCountry.set(code, new Map());
    const names = azulCitiesByCountry.get(code);
    // Prefer GeoNames ASCII names so the onboarding city picker is English-only.
    const displayName = ascii || name;
    names.set(displayName.toLocaleLowerCase(), displayName);
  }
} catch (error) { console.error('AZUL city directory data unavailable:', error.message); }
app.get('/api/public/cities', (req, res) => {
  const countryInput = String(req.query.country || '').trim();
  const country = countryInput.toLocaleLowerCase();
  const normalizedCountry = normalizeAzulCountry(countryInput);
  const query = String(req.query.q || '').trim().toLocaleLowerCase();
  if (!countryInput || countryInput.length > 100 || query.length > 100) return res.status(400).json({ error: 'COUNTRY_REQUIRED' });
  const code = azulCountryCodes.get(country) || azulCountryCodes.get(normalizedCountry);
  const names = code ? azulCitiesByCountry.get(code) : null;
  if (!names) return res.json({ cities: [], total: 0, country: countryInput, countryCode: code || null });
  const cities = [...names.values()].filter(name => !query || name.toLocaleLowerCase().includes(query)).sort((a, b) => a.localeCompare(b, 'en'));
  res.set('Cache-Control', 'public, max-age=86400');
  res.json({ cities: cities.slice(0, 2000), total: cities.length, country: countryInput, countryCode: code });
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
      await client.query('DELETE FROM users WHERE id=$1 AND registration_completed=FALSE', [existing.rows[0].id]);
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
    `SELECT u.age,u.gender,u.country,p.city,us.settings->'onboardingProfile' AS onboarding,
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
    `UPDATE users
        SET country=COALESCE(NULLIF(BTRIM($2::text),''),country),
            registration_completed=TRUE,
            registration_started_at=NULL
      WHERE id=$1 AND status='active'
      RETURNING id,full_name,email,age,gender,country,created_at`,
    [req.user.id, typeof ob.country === 'string' ? ob.country.trim() : '']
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
  const r = await pool.query(
    `SELECT COALESCE((settings->>'azulVipActive')::boolean,false)
       AND (NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL
             AND (settings->>'azulVipExpiresAt')::timestamptz > NOW())
       ) AS active
       FROM user_settings WHERE user_id=$1`,
    [req.user.id]
  );
  res.set('Cache-Control','no-store');
  res.json({ vipActive: !!r.rows[0]?.active, source: 'server_expiring_entitlement' });
}));

app.get('/api/me', auth, asyncRoute(async (req, res) => {
  // Resolve the avatar from the canonical primary album photo first. This keeps
  // the profile header on the same exact display image across every UI language,
  // even if an older profiles.avatar_url value was left stale.
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.email,u.age,u.gender,u.country,p.bio,
            COALESCE(primary_photo.public_url,p.avatar_url,'') AS avatar_url,
            p.city,p.verified,
            COALESCE(us.settings->'onboardingProfile','{}'::jsonb) AS onboarding_profile
       FROM users u
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN user_settings us ON us.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT pp.public_url
           FROM profile_photos pp
          WHERE pp.user_id=u.id
          ORDER BY pp.is_primary DESC,pp.position,pp.created_at
          LIMIT 1
       ) primary_photo ON TRUE
      WHERE u.id=$1`,
    [req.user.id]
  );
  res.set('Cache-Control','no-store, no-cache, must-revalidate');
  res.json({ user: result.rows[0] });
}));

// Boost activation is stored in PostgreSQL so it survives app restarts and devices.
// Update the account's login email from authenticated settings.
app.patch('/api/me/email', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    email: z.string().trim().email().max(254).transform(value => value.toLowerCase())
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_EMAIL' });
  const email = parsed.data.email;
  const result = await pool.query(
    'UPDATE users SET email=$2 WHERE id=$1 RETURNING id,full_name,email',
    [req.user.id, email]
  ).catch(error => {
    if (error.code === '23505') return { duplicateEmail: true };
    throw error;
  });
  if (result?.duplicateEmail) return res.status(409).json({ error: 'EMAIL_ALREADY_REGISTERED' });
  if (!result.rowCount) return res.status(404).json({ error: 'ACCOUNT_NOT_FOUND' });
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, user: result.rows[0], token: tokenFor(result.rows[0]) });
}));

async function azulGetBoostQuota(db, userId) {
  const account = await db.query(
    `SELECT
       (COALESCE((settings->>'azulVipActive')::boolean,false)
         AND (NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL AND (settings->>'azulVipExpiresAt')::timestamptz > NOW())) AS vip_active,
       LOWER(COALESCE(settings->>'azulVipPlanKey',settings->>'azulVipPlan',
         settings->>'azulSubscriptionPlan',settings->>'subscriptionPlan',
         settings->>'membershipPlan','')) AS plan_key
     FROM user_settings WHERE user_id=$1`,
    [userId]
  );
  const vipActive = !!account.rows[0]?.vip_active;
  const planKey = String(account.rows[0]?.plan_key || '').trim();
  const diamond = vipActive && /diamond|unlimited|masi|ماسي/.test(planKey);
  const limit = diamond ? 5 : (vipActive ? 3 : 2);
  const usage = await db.query(
    vipActive
      ? `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
           FROM profile_boost_uses WHERE user_id=$1 AND created_at >= NOW() - INTERVAL '24 hours'`
      : `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
           FROM profile_boost_uses WHERE user_id=$1`,
    [userId]
  );
  const used = Number(usage.rows[0]?.used || 0);
  const oldestAt = usage.rows[0]?.oldest_at || null;
  const resetAt = vipActive
    ? (oldestAt ? new Date(new Date(oldestAt).getTime() + 24*60*60*1000).toISOString() : null)
    : null;
  return { limit, used, remaining: Math.max(0,limit-used), plan: diamond ? 'diamond' : (vipActive ? (planKey || 'vip') : 'free'), resetAt };
}

app.get('/api/me/boost', auth, asyncRoute(async (req, res) => {
  const [r, quota] = await Promise.all([
    pool.query('SELECT boost_until FROM profiles WHERE user_id=$1',[req.user.id]),
    azulGetBoostQuota(pool,req.user.id)
  ]);
  const until = r.rows[0]?.boost_until || null;
  res.set('Cache-Control','no-store');
  res.json({ boostUntil: until, active: !!until && new Date(until).getTime() > Date.now(), boostQuota: quota });
}));

app.post('/api/me/boost', auth, asyncRoute(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[req.user.id,'azul_profile_boost_quota']);
    const current = await client.query('SELECT boost_until FROM profiles WHERE user_id=$1 FOR UPDATE',[req.user.id]);
    if (!current.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PROFILE_NOT_FOUND' });
    }
    const currentUntil = current.rows[0]?.boost_until;
    if (currentUntil && new Date(currentUntil).getTime() > Date.now()) {
      const quota = await azulGetBoostQuota(client,req.user.id);
      await client.query('COMMIT');
      return res.status(200).json({ success:true, boostUntil:currentUntil, durationSeconds:1800, boostQuota:quota, alreadyActive:true });
    }
    const quotaBefore = await azulGetBoostQuota(client,req.user.id);
    if (quotaBefore.remaining <= 0) {
      await client.query('ROLLBACK');
      return res.status(429).json({ error:'BOOST_LIMIT_REACHED', boostQuota:quotaBefore });
    }
    await client.query('INSERT INTO profile_boost_uses(user_id) VALUES($1)',[req.user.id]);
    const updated = await client.query(
      `UPDATE profiles SET boost_until=now() + interval '30 minutes',updated_at=now()
       WHERE user_id=$1 RETURNING boost_until`,
      [req.user.id]
    );
    const boostQuota = await azulGetBoostQuota(client,req.user.id);
    await client.query('COMMIT');
    res.status(201).json({ success:true, boostUntil:updated.rows[0].boost_until, durationSeconds:1800, boostQuota });
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>{});
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/me/profile-visits/:profileId', auth, asyncRoute(async (req, res) => {
  const visitorId = req.user.id;
  const profileId = String(req.params.profileId || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(profileId)) {
    return res.status(400).json({ error: 'INVALID_PROFILE_ID' });
  }
  if (profileId === visitorId) return res.status(204).end();
  const target = await pool.query(
    `SELECT u.id
       FROM users u JOIN profiles p ON p.user_id=u.id
      WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE
        AND p.visibility='public' AND p.account_state='active'
        AND NOT (LOWER(COALESCE(u.email,'')) = ANY($2::text[]))
        AND NOT EXISTS (
          SELECT 1 FROM user_blocks b
          WHERE (b.blocker_id=$3 AND b.blocked_id=u.id)
             OR (b.blocker_id=u.id AND b.blocked_id=$3)
        )
        AND NOT EXISTS (
          SELECT 1 FROM verification_submissions pending_v
          WHERE pending_v.user_id=u.id AND pending_v.status='pending'
        )`,
    [profileId, Array.from(azulAdminEmails), visitorId]
  );
  if (!target.rowCount) return res.status(404).json({ error: 'PROFILE_NOT_FOUND' });
  await pool.query(
    `INSERT INTO profile_visits(visitor_id,profile_owner_id,last_visited_at,visit_count)
     VALUES($1,$2,now(),1)
     ON CONFLICT(visitor_id,profile_owner_id) DO UPDATE
       SET last_visited_at=now(),visit_count=profile_visits.visit_count+1`,
    [visitorId, profileId]
  );
  res.status(201).json({ success: true });
}));

app.get('/api/me/profile-visitors', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.age,u.gender,u.country,
            p.bio,p.city,p.avatar_url,p.verified,
            v.last_visited_at AS visited_at,v.visit_count,
            COALESCE(photo_data.photos,'[]'::jsonb) AS photos
       FROM profile_visits v
       JOIN users u ON u.id=v.visitor_id
       JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos
           FROM profile_photos pp WHERE pp.user_id=u.id
       ) photo_data ON TRUE
      WHERE v.profile_owner_id=$1
        AND u.status='active' AND u.registration_completed=TRUE
        AND p.visibility='public' AND p.account_state='active'
        AND NOT EXISTS (
          SELECT 1 FROM user_blocks b
          WHERE (b.blocker_id=$1 AND b.blocked_id=u.id)
             OR (b.blocker_id=u.id AND b.blocked_id=$1)
        )
        AND NOT EXISTS (
          SELECT 1 FROM verification_submissions pending_v
          WHERE pending_v.user_id=u.id AND pending_v.status='pending'
        )
      ORDER BY v.last_visited_at DESC
      LIMIT 100`,
    [req.user.id]
  );
  res.set('Cache-Control','no-store, no-cache, must-revalidate');
  res.json({ visitors: result.rows });
}));

app.get('/api/profiles/:profileId', auth, asyncRoute(async (req, res) => {
  const r = await pool.query(
    `SELECT u.id,regexp_replace(BTRIM(u.full_name), '[[:space:]]*[-‐‑‒–—―﹘﹣－][[:space:]]*(what|apa)[[:space:]]*[?]?([[:space:]]+[0-9]{1,3})?[[:space:]]*$', '', 'i') AS full_name,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified,
       COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile,
       COALESCE(
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'job'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'work'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'job'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'work'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'job'),''),
         NULLIF(BTRIM(us.settings->>'profession'),''),
         NULLIF(BTRIM(us.settings->>'occupation'),''),
         NULLIF(BTRIM(us.settings->>'job'),''),
         NULLIF(BTRIM(us.settings->>'work'),'')
       ) AS profession,
       COALESCE(photo_data.photos,'[]'::jsonb) AS photos
     FROM users u JOIN profiles p ON p.user_id=u.id
     LEFT JOIN user_settings us ON us.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos
       FROM profile_photos pp WHERE pp.user_id=u.id
     ) photo_data ON TRUE
     WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'
       AND NOT (LOWER(COALESCE(u.email,'')) = ANY($2::text[]))
       AND NOT EXISTS(SELECT 1 FROM verification_submissions pending_v WHERE pending_v.user_id=u.id AND pending_v.status='pending')`,
    [req.params.profileId, Array.from(azulAdminEmails)]
  );
  if (!r.rowCount) return res.status(404).json({error:'PROFILE_NOT_FOUND'});
  res.json({profile:r.rows[0]});
}));


// Resolve a member's registered city to its city-centre coordinates.
// Only city + country are sent to the geocoding service; no user/device GPS is used.
const azulCityGeoCache = new Map();
function azulLocationText(value) {
  return String(value ?? '').trim().replace(/\\s+/g, ' ');
}
const AZUL_MY_STATE_CENTRES = {johor:{latitude:1.4927,longitude:103.7414},kedah:{latitude:6.1248,longitude:100.3678},kelantan:{latitude:6.1254,longitude:102.2386},melaka:{latitude:2.1896,longitude:102.2501},'negeri sembilan':{latitude:2.7297,longitude:101.9381},pahang:{latitude:3.8077,longitude:103.3260},penang:{latitude:5.4141,longitude:100.3288},'pulau pinang':{latitude:5.4141,longitude:100.3288},perak:{latitude:4.5975,longitude:101.0901},perlis:{latitude:6.4414,longitude:100.1986},sabah:{latitude:5.9804,longitude:116.0735},sarawak:{latitude:1.5533,longitude:110.3592},selangor:{latitude:3.0733,longitude:101.5185},terengganu:{latitude:5.3302,longitude:103.1408},'kuala lumpur':{latitude:3.1390,longitude:101.6869},putrajaya:{latitude:2.9264,longitude:101.6964},labuan:{latitude:5.2767,longitude:115.2417}};
const AZUL_MY_CITY_TO_STATE = {'kuala lumpur':'kuala lumpur',kl:'kuala lumpur',ampang:'selangor',banting:'selangor','shah alam':'selangor','petaling jaya':'selangor','subang jaya':'selangor',klang:'selangor',kajang:'selangor',cyberjaya:'selangor',kuantan:'pahang',temerloh:'pahang',bentong:'pahang','johor bahru':'johor','batu pahat':'johor',muar:'johor',kulai:'johor','alor setar':'kedah','sungai petani':'kedah',kulim:'kedah','kota bharu':'kelantan','kuala terengganu':'terengganu',kemaman:'terengganu',seremban:'negeri sembilan','port dickson':'negeri sembilan','george town':'penang',butterworth:'penang','bukit mertajam':'penang',ipoh:'perak',taiping:'perak,',manjung:'perak',kangar:'perlis','kota kinabalu':'sabah',sandakan:'sabah',tawau:'sabah',kuching:'sarawak',miri:'sarawak',sibu:'sarawak'};
function azulProfileCityCountry(row) {
  const onboarding = row?.onboarding_profile && typeof row.onboarding_profile === 'object' ? row.onboarding_profile : {};
  const country = azulLocationText(row?.country || onboarding.countryName || onboarding.country_name || onboarding.country || onboarding.nationality);
  // AZUL registration stores the selected administrative division in profiles.city.
  // Treat that canonical column as the registered state/province, not as a town.
  const state = azulLocationText(row?.state || onboarding.state || onboarding.stateName || onboarding.state_name || onboarding.province || onboarding.provinceName || onboarding.region || row?.city);
  const city = azulLocationText(onboarding.cityName || onboarding.city_name || onboarding.location || row?.city || onboarding.city);
  return { city, state, country };
}
async function azulGeocodeRegisteredState(state, country, countryCode = null) {
  const cleanState = azulLocationText(state), cleanCountry = azulLocationText(country);
  if (!cleanState || !cleanCountry) return null;
  const cacheKey = 'state|' + cleanState.toLocaleLowerCase() + '|' + (countryCode || cleanCountry).toLocaleLowerCase();
  const cached = azulCityGeoCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const norm = value => String(value || '').normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const target = norm(cleanState), wantedCountry = norm(cleanCountry), wantedCode = String(countryCode || '').toLowerCase();
  const stateAliases = { 'bavaria':'bayern', 'munich':'bayern', 'sao paulo':'sao paulo', 'riyadh province':'riyadh', 'province of riyadh':'riyadh' };
  const targets = new Set([target, norm(stateAliases[target] || '')].filter(Boolean));
  let value = null;
  try {
    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.search = new URLSearchParams({ q: cleanState + ', ' + cleanCountry, format: 'jsonv2', limit: '20', addressdetails: '1' }).toString();
    const response = await fetch(url, {
      headers: { 'Accept': 'application/json', 'User-Agent': 'AZUL-app/1.0 (state-to-state distance)' },
      signal: AbortSignal.timeout(10000)
    });
    if (response.ok) {
      const results = await response.json();
      const matches = (Array.isArray(results) ? results : []).filter(item => {
        const address = item.address || {};
        const cc = String(address.country_code || '').toLowerCase();
        const countryMatch = wantedCode ? cc === wantedCode :
          (norm(address.country) === wantedCountry || norm(item.display_name).includes(wantedCountry));
        const adminNames = [item.name, address.state, address.province, address.region, address.state_district, address.county].map(norm).filter(Boolean);
        const adminCode = String(address['ISO3166-2-lvl4'] || address['ISO3166-2-lvl3'] || '').toUpperCase();
        const stateMatch = adminNames.some(name => targets.has(name)) || (!!wantedAdminCode && adminCode === wantedAdminCode);
        return countryMatch && stateMatch && item.lat && item.lon;
      });
      // Prefer a result explicitly tagged as an administrative boundary.
      const selected = matches.find(item => item.type === 'administrative') || matches[0] || null;
      if (selected) value = { latitude:Number(selected.lat), longitude:Number(selected.lon) };
    }
  } catch (error) {
    console.warn('AZUL administrative boundary lookup failed:', cleanState, cleanCountry, error?.message || error);
  }
  if (!value) {
    const params = new URLSearchParams({ name: cleanState, count: '30', language: 'en', format: 'json' });
    const response = await fetch('https://geocoding-api.open-meteo.com/v1/search?' + params.toString(), {
      headers: { 'Accept': 'application/json', 'User-Agent': 'AZUL-app/1.0 (registered-state distance)' },
      signal: AbortSignal.timeout(8000)
    });
    if (response.ok) {
      const payload = await response.json();
      const results = Array.isArray(payload?.results) ? payload.results : [];
      const matches = results.filter(item => {
        const cc = String(item.country_code || '').toLowerCase();
        const countryMatch = wantedCode ? cc === wantedCode :
          (norm(item.country) === wantedCountry || norm(item.country).includes(wantedCountry));
        const names = [item.name,item.admin1,item.admin2].map(norm);
        return countryMatch && names.some(name => targets.has(name));
      });
      const selected = matches.find(item => item.feature_code === 'ADM1') || matches[0] || null;
      if (selected && Number.isFinite(Number(selected.latitude)) && Number.isFinite(Number(selected.longitude)))
        value = { latitude:Number(selected.latitude), longitude:Number(selected.longitude) };
    }
  }
  azulCityGeoCache.set(cacheKey,{value,expiresAt:Date.now()+(value?30:1)*24*60*60*1000});
  return value;
}
async function azulGeocodeRegisteredCity(city, country) {
  const cleanCity = azulLocationText(city), cleanCountry = azulLocationText(country);
  if (!cleanCity || !cleanCountry) return null;
  const cacheKey = (cleanCity + '|' + cleanCountry).toLocaleLowerCase();
  const cached = azulCityGeoCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  if(cleanCountry.toLowerCase()==='malaysia') { const key=AZUL_MY_STATE_CENTRES[cleanCity.toLowerCase()]?cleanCity.toLowerCase():AZUL_MY_CITY_TO_STATE[cleanCity.toLowerCase()]; if(key&&AZUL_MY_STATE_CENTRES[key]) { const value=AZUL_MY_STATE_CENTRES[key]; azulCityGeoCache.set(cacheKey,{value,expiresAt:Date.now()+30*24*60*60*1000}); return value; } }
  const params = new URLSearchParams({ name: cleanCity, count: '10', language: 'en', format: 'json' });
  const response = await fetch('https://geocoding-api.open-meteo.com/v1/search?' + params.toString(), {
    headers: { 'Accept': 'application/json', 'User-Agent': 'AZUL-app/1.0 (registered-city distance)' },
    signal: AbortSignal.timeout(7000)
  });
  if (!response.ok) throw new Error('CITY_GEOCODING_UNAVAILABLE');
  const payload = await response.json();
  const results = Array.isArray(payload?.results) ? payload.results : [];
  const norm = value => String(value || '').normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const wantedCountry = norm(cleanCountry);
  const wantedCode = /^[a-z]{2}$/i.test(cleanCountry) ? cleanCountry.toUpperCase() : '';
  const match = results.find(item =>
    (wantedCode && String(item.country_code || '').toUpperCase() === wantedCode) ||
    norm(item.country) === wantedCountry ||
    norm(item.country).includes(wantedCountry) ||
    wantedCountry.includes(norm(item.country))
  );
  const selected = match || (results.length === 1 ? results[0] : null);
  const value = selected && Number.isFinite(Number(selected.latitude)) && Number.isFinite(Number(selected.longitude))
    ? { latitude: Number(selected.latitude), longitude: Number(selected.longitude) } : null;
  azulCityGeoCache.set(cacheKey, { value, expiresAt: Date.now() + (value ? 7 : 1) * 24 * 60 * 60 * 1000 });
  return value;
}
async function azulEnsureRegisteredCityCoordinates(row) {
  const { city, state, country } = azulProfileCityCountry(row);
  if ((!state && !city) || !country) {
    await pool.query("UPDATE profiles SET latitude=NULL,longitude=NULL,location_source='registration_city_v2',location_updated_at=NULL WHERE user_id=$1 AND location_source IS DISTINCT FROM 'registration_city'",[row.id]);
    return null;
  }
  let coords = null;
  if (state) {
    try { coords = await azulGeocodeRegisteredState(state,country,azulResolveCountryCode(country)); }
    catch (error) { console.warn('AZUL registered-state geocoding failed:',state,country,error?.message||error); }
  }
  if (!coords && row.location_source === 'registration_city' &&
      Number.isFinite(Number(row.latitude)) && Number.isFinite(Number(row.longitude)) &&
      row.latitude !== null && row.longitude !== null) {
    await pool.query("UPDATE profiles SET location_source='registration_city_v2',location_updated_at=COALESCE(location_updated_at,now()) WHERE user_id=$1",[row.id]);
    return {latitude:Number(row.latitude),longitude:Number(row.longitude)};
  }
  if (!coords) coords = await azulGeocodeRegisteredCity(city || state,country);
  if (!coords) {
    await pool.query("UPDATE profiles SET latitude=NULL,longitude=NULL,location_source='registration_city_v2',location_updated_at=NULL WHERE user_id=$1",[row.id]);
    return null;
  }
  await pool.query("UPDATE profiles SET latitude=$2,longitude=$3,location_source='registration_city_v2',location_updated_at=now(),updated_at=now() WHERE user_id=$1",[row.id,coords.latitude,coords.longitude]);
  return coords;
}
app.post('/api/me/location/city', auth, asyncRoute(async (req, res) => {
  const ownResult = await pool.query(
    `SELECT u.id,u.country,u.gender,p.city,p.latitude,p.longitude,p.location_source,
       COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile
     FROM users u JOIN profiles p ON p.user_id=u.id LEFT JOIN user_settings us ON us.user_id=u.id
     WHERE u.id=$1`, [req.user.id]
  );
  if (!ownResult.rowCount) return res.status(404).json({ error: 'PROFILE_NOT_FOUND' });
  const own = ownResult.rows[0];
  const parts = azulProfileCityCountry(own);
  if (!parts.city || !parts.country) return res.status(422).json({ error: 'REGISTRATION_CITY_REQUIRED' });
  const coords = await azulEnsureRegisteredCityCoordinates(own);
  if (!coords) return res.status(422).json({ error: 'REGISTRATION_CITY_NOT_FOUND' });
  res.json({ location: coords, city: parts.city, country: parts.country, source: 'registration_city' });
}));

app.get('/api/profiles', auth, asyncRoute(async (req, res) => {
  res.set('Cache-Control','no-store, no-cache, must-revalidate');
  res.set('Pragma','no-cache');
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);
  const radiusKm = Math.min(Math.max(Number(req.query.radiusKm) || 0, 0), 20000);
  const onlineOnly = String(req.query.onlineOnly || '') === '1';
  const me = await pool.query(
    `SELECT u.id,u.country,u.gender,p.city,p.latitude,p.longitude,p.location_source,
       COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile,
       (COALESCE((us.settings->>'azulVipActive')::boolean,false)
          AND (NULLIF(us.settings->>'azulVipExpiresAt','') IS NOT NULL
                AND (us.settings->>'azulVipExpiresAt')::timestamptz > NOW())
          ) AS azul_vip_active
     FROM users u JOIN profiles p ON p.user_id=u.id LEFT JOIN user_settings us ON us.user_id=u.id
     WHERE u.id=$1`, [req.user.id]
  );
  const own = me.rows[0] || {};
  const ownRegistration = own.onboarding_profile && typeof own.onboarding_profile === 'object' ? own.onboarding_profile : {};
  const accountCountry = String(own.country || '').trim();
  const registrationCountry = String(
    ownRegistration.countryName || ownRegistration.country_name || ownRegistration.country || ''
  ).trim();
  const ownCountry = accountCountry || registrationCountry;
  // users.country is the canonical country saved at registration and shown
  // in Edit profile. Never let a stale onboarding countryCode override it.
  const accountCountryUpper = accountCountry.toUpperCase();
  const accountCountryCode = /^[A-Z]{2}$/.test(accountCountryUpper)
    ? accountCountryUpper
    : (azulCountryCodes.get(accountCountry.toLocaleLowerCase()) ||
       azulCountryCodes.get(normalizeAzulCountry(accountCountry)) || '');
  const ownCountryCodeRaw = String(ownRegistration.countryCode || ownRegistration.country_code || '').trim().toUpperCase();
  const onboardingCountryCode = /^[A-Z]{2}$/.test(ownCountryCodeRaw) ? ownCountryCodeRaw : '';
  const ownCountryCode = accountCountryCode || onboardingCountryCode ||
    azulCountryCodes.get(registrationCountry.toLocaleLowerCase()) ||
    azulCountryCodes.get(normalizeAzulCountry(registrationCountry)) || '';
  const isVip = String(own.azul_vip_active || '').toLowerCase() === 'true';
  const requestedTravelCode = String(req.query.travelCountryCode || '').trim().toUpperCase();
  const requestedFilterCode = String(req.query.countryCode || '').trim().toUpperCase();
  const hasTravelCountry = /^[A-Z]{2}$/.test(requestedTravelCode);
  const hasFilterCountry = /^[A-Z]{2}$/.test(requestedFilterCode);
  // International discovery is a paid feature. Enforce this from the
  // authenticated account's server-side registration country and VIP flag;
  // never trust a country code supplied by the client.
  if (!isVip && (
    (hasTravelCountry && (!ownCountryCode || requestedTravelCode !== ownCountryCode)) ||
    (hasFilterCountry && (!ownCountryCode || requestedFilterCode !== ownCountryCode))
  )) {
    return res.status(403).json({ error: 'VIP_REQUIRED_COUNTRY_SEARCH' });
  }
  const targetCountryCode = (isVip && hasTravelCountry)
    ? requestedTravelCode
    : (hasFilterCountry ? requestedFilterCode : ownCountryCode);
  const targetCountryNames = targetCountryCode
    ? [...new Set([...azulCountryCodes.entries()].filter(([, code]) => code === targetCountryCode).map(([name]) => String(name).toLocaleLowerCase()))]
    : (ownCountry ? [ownCountry.toLocaleLowerCase()] : []);
  const preferredGender = String(own.gender || '').toLowerCase() === 'male' ? 'female'
    : String(own.gender || '').toLowerCase() === 'female' ? 'male' : '';
  if (!preferredGender || (!targetCountryCode && !targetCountryNames.length)) {
    return res.json({ profiles: [], locationEnabled: false, radiusKm, reason: 'PROFILE_PREFERENCES_INCOMPLETE' });
  }
  // Resolve the signed-in member's registered city before calculating distances.
  // This deliberately uses city-centre coordinates, not device GPS coordinates.
  let ownCityCoords = null;
  try {
    ownCityCoords = await azulEnsureRegisteredCityCoordinates(own);
  } catch (error) {
    console.warn('AZUL own registered-city geocoding failed:', req.user.id, error?.message || error);
  }
  if (ownCityCoords) {
    own.latitude = ownCityCoords.latitude;
    own.longitude = ownCityCoords.longitude;
    own.location_source = 'registration_city';
  }
  const hasLocation = own.location_source === 'registration_city' &&
    Number.isFinite(Number(own.latitude)) && Number.isFinite(Number(own.longitude)) &&
    own.latitude !== null && own.longitude !== null;
  if (hasLocation) {
    const candidateRows = await pool.query(
      `SELECT u.id,u.country,p.city,p.latitude,p.longitude,p.location_source,
         COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile
       FROM users u JOIN profiles p ON p.user_id=u.id LEFT JOIN user_settings us ON us.user_id=u.id
       WHERE u.status='active' AND u.registration_completed=TRUE AND u.id<>$1
         AND p.visibility='public' AND p.account_state='active'
         AND NOT (LOWER(COALESCE(u.email,'')) = ANY($2::text[]))
         AND NOT EXISTS(SELECT 1 FROM verification_submissions pending_v WHERE pending_v.user_id=u.id AND pending_v.status='pending')
         AND u.gender=$4
         AND (
           ($5::text IS NOT NULL AND UPPER(COALESCE(
             NULLIF(us.settings->'onboardingProfile'->>'countryCode',''),
             NULLIF(us.settings->'onboardingProfile'->>'country_code',''),
             NULLIF(us.settings->'profile'->'onboardingProfile'->>'countryCode',''),
             NULLIF(us.settings->'profile'->'onboardingProfile'->>'country_code',''),
             CASE WHEN u.country ~ '^[A-Za-z]{2}$' THEN u.country END
           ))=$5)
           OR LOWER(COALESCE(u.country,''))=ANY($6::text[])
           OR LOWER(COALESCE(us.settings->'onboardingProfile'->>'country',''))=ANY($6::text[])
           OR LOWER(COALESCE(us.settings->'onboardingProfile'->>'countryName',''))=ANY($6::text[])
         )
       ORDER BY (p.boost_until IS NOT NULL AND p.boost_until > now()) DESC,p.updated_at DESC
       LIMIT $3`,
      [req.user.id, Array.from(azulAdminEmails), Math.min(Math.max(limit * 2, 20), 40),
        preferredGender, targetCountryCode || null, targetCountryNames]
    );
    let next = 0;
    const workers = Array.from({ length: Math.min(4, candidateRows.rows.length) }, async () => {
      while (next < candidateRows.rows.length) {
        const row = candidateRows.rows[next++];
        try { await azulEnsureRegisteredCityCoordinates(row); }
        catch (error) { console.warn('AZUL registered city geocoding failed:', row.id, error?.message || error); }
      }
    });
    await Promise.all(workers);
  }
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified,
       u.created_at AS profile_created_at,
       ua.last_active_at,
       COALESCE(ua.last_active_at >= now() - interval '1 hour', false) AS is_online,
       COALESCE(ua.last_active_at >= now() - interval '6 hours', false) AS is_recently_active,
       (COALESCE((us.settings->>'azulVipActive')::boolean,false)
          AND (NULLIF(us.settings->>'azulVipExpiresAt','') IS NOT NULL
                AND (us.settings->>'azulVipExpiresAt')::timestamptz > NOW())
          ) AS azul_vip_active,
       COALESCE(us.settings->'onboardingProfile', us.settings->'profile'->'onboardingProfile', '{}'::jsonb) AS onboarding_profile,
       COALESCE(
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'job'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'work'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'job'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'work'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'job'),''),
         NULLIF(BTRIM(us.settings->>'profession'),''),
         NULLIF(BTRIM(us.settings->>'occupation'),''),
         NULLIF(BTRIM(us.settings->>'job'),''),
         NULLIF(BTRIM(us.settings->>'work'),'')
       ) AS profession,
       p.latitude,p.longitude,
       COALESCE(photo_data.photos, '[]'::jsonb) AS photos,
       CASE WHEN $2::boolean AND p.latitude IS NOT NULL AND p.longitude IS NOT NULL
         THEN 6371 * 2 * ASIN(SQRT(
           POWER(SIN(RADIANS(p.latitude - $3::float8)/2),2) +
           COS(RADIANS($3::float8))*COS(RADIANS(p.latitude))*
           POWER(SIN(RADIANS(p.longitude - $4::float8)/2),2)
         )) ELSE NULL END AS distance_km
     FROM users u JOIN profiles p ON p.user_id=u.id
     LEFT JOIN user_settings us ON us.user_id=u.id
     LEFT JOIN user_activity ua ON ua.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(jsonb_build_object(
         'url',COALESCE(pp.marriage_public_url,pp.public_url),'originalUrl',pp.public_url,'marriageUrl',COALESCE(pp.marriage_public_url,pp.public_url),'position',pp.position,
         'face',CASE WHEN pp.face_detection_status='detected' AND pp.face_x IS NOT NULL
           AND pp.face_y IS NOT NULL AND pp.face_width IS NOT NULL AND pp.face_height IS NOT NULL
           THEN jsonb_build_object('x',pp.face_x,'y',pp.face_y,'width',pp.face_width,'height',pp.face_height,'outline',pp.face_outline) ELSE NULL END,
         'faceStatus',pp.face_detection_status
       ) ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos
       FROM profile_photos pp WHERE pp.user_id=u.id
     ) photo_data ON TRUE
     WHERE u.status='active' AND u.registration_completed=TRUE AND u.id<>$1 AND p.visibility='public' AND p.account_state='active'
       AND ($11::boolean = false OR ua.last_active_at >= now() - interval '6 hours')
       AND NOT (LOWER(COALESCE(u.email,'')) = ANY($7::text[]))
       AND NOT EXISTS(SELECT 1 FROM verification_submissions pending_v WHERE pending_v.user_id=u.id AND pending_v.status='pending')
       AND u.gender=$8
       AND (
         ($9::text IS NOT NULL AND UPPER(COALESCE(
           NULLIF(us.settings->'onboardingProfile'->>'countryCode',''),
           NULLIF(us.settings->'onboardingProfile'->>'country_code',''),
           NULLIF(us.settings->'profile'->'onboardingProfile'->>'countryCode',''),
           NULLIF(us.settings->'profile'->'onboardingProfile'->>'country_code',''),
           CASE WHEN u.country ~ '^[A-Za-z]{2}$' THEN u.country END
         ))=$9)
         OR LOWER(COALESCE(u.country,''))=ANY($10::text[])
         OR LOWER(COALESCE(us.settings->'onboardingProfile'->>'country',''))=ANY($10::text[])
         OR LOWER(COALESCE(us.settings->'onboardingProfile'->>'countryName',''))=ANY($10::text[])
       )
       AND ($5::float8 = 0 OR (p.latitude IS NOT NULL AND p.longitude IS NOT NULL AND
         6371 * 2 * ASIN(SQRT(
           POWER(SIN(RADIANS(p.latitude - $3::float8)/2),2) +
           COS(RADIANS($3::float8))*COS(RADIANS(p.latitude))*
           POWER(SIN(RADIANS(p.longitude - $4::float8)/2),2)
         )) <= $5::float8))
     ORDER BY CASE WHEN $11::boolean THEN ua.last_active_at END DESC NULLS LAST,
       (p.boost_until IS NOT NULL AND p.boost_until > now()) DESC, distance_km ASC NULLS LAST, p.updated_at DESC LIMIT $6`,
    [req.user.id, hasLocation, hasLocation ? own.latitude : 0, hasLocation ? own.longitude : 0,
      radiusKm, limit, Array.from(azulAdminEmails), preferredGender, targetCountryCode || null,
      targetCountryNames, onlineOnly]);
  // The SQL query above already enforces the selected country and opposite gender
  // before LIMIT. Do not re-check every legacy country field here: older accounts
  // may contain stale/conflicting onboarding values, which previously discarded
  // otherwise valid SQL-matched profiles and made the Marriage feed appear empty.
  const countryFilteredRows = result.rows.map(row => ({
    ...row,
    country_code: targetCountryCode || null
  }));
  res.json({ profiles: countryFilteredRows, locationEnabled: hasLocation, radiusKm, countryCode: targetCountryCode || null });
}));

app.post('/api/me/activity', auth, asyncRoute(async (req, res) => {
  await pool.query(
    `INSERT INTO user_activity(user_id,last_active_at) VALUES($1,now())
     ON CONFLICT(user_id) DO UPDATE SET last_active_at=EXCLUDED.last_active_at`,
    [req.user.id]
  );
  res.set('Cache-Control','no-store');
  res.json({ success: true });
}));

app.patch('/api/me/location', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_LOCATION' });
  const { latitude, longitude } = parsed.data;
  const result = await pool.query(
    `UPDATE profiles SET latitude=$2,longitude=$3,location_source='device_gps',location_updated_at=now(),updated_at=now()
     WHERE user_id=$1 RETURNING latitude,longitude,location_updated_at`,
    [req.user.id, latitude, longitude]);
  res.json({ location: result.rows[0] });
}));

app.delete('/api/me/location', auth, asyncRoute(async (req, res) => {
  await pool.query(
    'UPDATE profiles SET latitude=NULL,longitude=NULL,location_source=NULL,location_updated_at=NULL,updated_at=now() WHERE user_id=$1',
    [req.user.id]);
  res.json({ locationRemoved: true });
}));

app.patch('/api/me/profile', auth, asyncRoute(async (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? req.body : {};
  const has = (...keys) => keys.some(key =>
    Object.prototype.hasOwnProperty.call(body, key) && body[key] !== null
  );
  const value = (...keys) => {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== null)
        return body[key];
    }
    return null;
  };
  const asText = v => (typeof v === 'string' || typeof v === 'number')
    ? String(v).trim() : '';

  const errors = {};
  let fullName = null, age = null, gender = null, country = null;

  if (has('fullName', 'name')) {
    fullName = asText(value('fullName', 'name'));
    if (fullName.length < 2 || fullName.length > 80)
      errors.fullName = ['يجب أن يتكون الاسم من 2 إلى 80 حرفاً'];
  }

  if (has('age')) {
    const rawAge = value('age');
    age = typeof rawAge === 'number' || (typeof rawAge === 'string' && rawAge.trim() !== '')
      ? Number(rawAge) : NaN;
    if (!Number.isInteger(age) || age < 18 || age > 100)
      errors.age = ['العمر يجب أن يكون بين 18 و100'];
  }

  if (has('gender')) {
    const rawGender = asText(value('gender')).toLowerCase();
    gender = ['female', 'أنثى', 'انثى', 'woman'].includes(rawGender) ? 'female' :
             ['male', 'ذكر', 'رجل', 'man'].includes(rawGender) ? 'male' : '';
    if (!gender) errors.gender = ['قيمة الجنس غير صحيحة'];
  }

  if (has('country', 'location')) {
    country = asText(value('country', 'location'));
    if (country.length < 2 || country.length > 80)
      errors.country = ['يرجى اختيار بلد صحيح'];
  }

  const onboardingProfile = body.onboardingProfile;
  if (onboardingProfile !== undefined &&
      (!onboardingProfile || typeof onboardingProfile !== 'object' || Array.isArray(onboardingProfile))) {
    return res.status(400).json({ error: 'INVALID_ONBOARDING_PROFILE' });
  }

  const bioProvided = has('bio', 'about', 'marriageBio', 'introduction');
  const cityProvided = has('city');
  const bio = bioProvided ? asText(value('bio', 'about', 'marriageBio', 'introduction')) : null;
  const city = cityProvided ? asText(value('city')) : null;

  if (bio !== null && bio.length > 500)
    errors.bio = ['النبذة لا يجب أن تتجاوز 500 حرف'];
  if (city !== null && city.length > 80)
    errors.city = ['اسم المدينة طويل جداً'];

  if (Object.keys(errors).length)
    return res.status(400).json({ error: 'INVALID_INPUT', details: { fieldErrors: errors } });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const userResult = await client.query(
      `UPDATE users
         SET full_name=COALESCE($2,full_name),
             age=COALESCE($3,age),
             gender=COALESCE($4,gender),
             country=COALESCE($5,country)
       WHERE id=$1
       RETURNING id,full_name,age,gender,country`,
      [req.user.id, fullName, age, gender, country]
    );

    if (!userResult.rowCount) throw new Error('USER_NOT_FOUND');

    const profileResult = await client.query(
      `INSERT INTO profiles(user_id,bio,city)
       VALUES($1,
         CASE WHEN $2::boolean THEN $3::text ELSE NULL END,
         CASE WHEN $4::boolean THEN $5::text ELSE NULL END)
       ON CONFLICT(user_id) DO UPDATE SET
         bio=CASE WHEN $2::boolean THEN $3::text ELSE profiles.bio END,
         city=CASE WHEN $4::boolean THEN $5::text ELSE profiles.city END,
         updated_at=now()
       RETURNING user_id,bio,city,avatar_url,verified`,
      [req.user.id, bioProvided, bio, cityProvided, city]
    );

    if (onboardingProfile) {
      // Persist edit-form preferences in the same transaction as the core profile.
      await client.query(
        `INSERT INTO user_settings(user_id, settings, updated_at)
         VALUES($1, jsonb_build_object('onboardingProfile', $2::jsonb), now())
         ON CONFLICT(user_id) DO UPDATE SET
           settings=jsonb_set(
             COALESCE(user_settings.settings, '{}'::jsonb),
             '{onboardingProfile}',
             COALESCE(user_settings.settings->'onboardingProfile', '{}'::jsonb)
               || EXCLUDED.settings->'onboardingProfile',
             true
           ),
           updated_at=now()`,
        [req.user.id, JSON.stringify(onboardingProfile)]
      );
    }

    await client.query('COMMIT');
    res.json({ user: userResult.rows[0], profile: profileResult.rows[0], settingsSaved: !!onboardingProfile });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));


app.post('/api/me/explore-history/migrate', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    passedProfileIds: z.array(z.string().uuid()).max(100).default([])
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_HISTORY_MIGRATION' });
  const ids = [...new Set(parsed.data.passedProfileIds)].filter(id => id !== req.user.id).sort();
  const client = await pool.connect();
  let migratedPasses = 0;
  try {
    await client.query('BEGIN');
    for (const targetId of ids) {
      const [first, second] = [req.user.id, targetId].sort();
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [first, second]);
      const inserted = await client.query(
        `INSERT INTO profile_actions(actor_id,target_id,action)
         SELECT $1,$2,'pass'
         WHERE NOT EXISTS (
           SELECT 1 FROM likes WHERE from_user_id=$1 AND to_user_id=$2
         )
         ON CONFLICT(actor_id,target_id,action) DO NOTHING`,
        [req.user.id, targetId]
      );
      migratedPasses += inserted.rowCount;
    }
    await client.query('COMMIT');
    res.json({ success: true, migratedPasses });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/me/explore-history', auth, asyncRoute(async (req, res) => {
  const userId = req.user.id;
  const [likedResult, passedResult, complimentResult, likedCountResult, passedCountResult, complimentCountResult] = await Promise.all([
    pool.query(
      `SELECT u.id,u.full_name AS name,u.full_name,u.age,u.gender,u.country,
              p.bio,p.city,p.avatar_url,p.verified,
              l.created_at AS action_at,
              COALESCE(photo_data.photos, '[]'::jsonb) AS photos
       FROM likes l
       JOIN users u ON u.id=l.to_user_id
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(pp.public_url ORDER BY pp.position,pp.created_at) AS photos
         FROM profile_photos pp WHERE pp.user_id=u.id
       ) photo_data ON TRUE
       WHERE l.from_user_id=$1 AND u.status='active' AND u.registration_completed=TRUE
         AND p.visibility='public' AND p.account_state='active'
       ORDER BY l.created_at DESC
       LIMIT 100`,
      [userId]
    ),
    pool.query(
      `SELECT u.id,u.full_name AS name,u.full_name,u.age,u.gender,u.country,
              p.bio,p.city,p.avatar_url,p.verified,
              a.created_at AS action_at,
              COALESCE(photo_data.photos, '[]'::jsonb) AS photos
       FROM profile_actions a
       JOIN users u ON u.id=a.target_id
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(pp.public_url ORDER BY pp.position,pp.created_at) AS photos
         FROM profile_photos pp WHERE pp.user_id=u.id
       ) photo_data ON TRUE
       WHERE a.actor_id=$1 AND a.action='pass' AND u.status='active' AND u.registration_completed=TRUE
         AND p.visibility='public' AND p.account_state='active'
         AND NOT EXISTS (
           SELECT 1 FROM likes l WHERE l.from_user_id=a.actor_id AND l.to_user_id=a.target_id
         )
       ORDER BY a.created_at DESC
       LIMIT 100`,
      [userId]
    ),
    pool.query(
      `SELECT DISTINCT ON (c.receiver_id)
              c.id AS compliment_id,c.receiver_id AS id,c.body,c.status,
              c.created_at AS action_at,c.opened_at,
              EXISTS (
                SELECT 1 FROM compliments opened
                WHERE opened.sender_id=c.sender_id
                  AND opened.receiver_id=c.receiver_id
                  AND opened.opened_at IS NOT NULL
              ) AS any_compliment_opened,
              u.full_name AS name,u.full_name,u.age,u.gender,u.country,
              p.bio,p.city,p.avatar_url,p.verified,
              COALESCE(photo_data.photos, '[]'::jsonb) AS photos
       FROM compliments c
       JOIN users u ON u.id=c.receiver_id
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(pp.public_url ORDER BY pp.position,pp.created_at) AS photos
         FROM profile_photos pp WHERE pp.user_id=u.id
       ) photo_data ON TRUE
       WHERE c.sender_id=$1 AND u.status='active' AND u.registration_completed=TRUE
         AND p.visibility='public' AND p.account_state='active'
       ORDER BY c.receiver_id,c.created_at DESC
       LIMIT 100`,
      [userId]
    ),
    pool.query('SELECT count(*)::int AS count FROM likes WHERE from_user_id=$1', [userId]),
    pool.query(`SELECT count(*)::int AS count FROM profile_actions a
      WHERE a.actor_id=$1 AND a.action='pass'
        AND NOT EXISTS (SELECT 1 FROM likes l WHERE l.from_user_id=a.actor_id AND l.to_user_id=a.target_id)`, [userId]),
    pool.query('SELECT count(DISTINCT receiver_id)::int AS count FROM compliments WHERE sender_id=$1', [userId])
  ]);
  const normalize = rows => rows.map(row => ({
    ...row,
    img: (Array.isArray(row.photos) && row.photos[0]) || row.avatar_url || '',
    photos: Array.isArray(row.photos) ? row.photos : [],
    city: row.city || ''
  }));
  const liked = normalize(likedResult.rows);
  const passed = normalize(passedResult.rows);
  const complimented = normalize(complimentResult.rows).map(row => ({
    ...row,
    complimentId: row.compliment_id,
    profileId: row.id,
    text: row.body || '',
    sentAt: row.action_at,
    openedAt: row.opened_at,
    anyComplimentOpened: row.any_compliment_opened === true || row.status === 'replied',
    responded: row.status === 'replied'
  }));
  res.json({
    liked,
    passed,
    complimented,
    counts: {
      liked: Number(likedCountResult.rows[0]?.count || 0),
      passed: Number(passedCountResult.rows[0]?.count || 0),
      complimented: Number(complimentCountResult.rows[0]?.count || 0)
    }
  });
}));

app.get('/api/me/likes/received', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified,
       l.created_at AS liked_at,
       EXISTS(
         SELECT 1 FROM likes mine
         WHERE mine.from_user_id=$1 AND mine.to_user_id=l.from_user_id
       ) AS liked_back,
       COALESCE(photo_data.photos, '[]'::jsonb) AS photos
     FROM likes l
     JOIN users u ON u.id=l.from_user_id
     JOIN profiles p ON p.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(jsonb_build_object('url',pp.public_url,'position',pp.position)
                        ORDER BY pp.position,pp.created_at) AS photos
       FROM profile_photos pp WHERE pp.user_id=u.id
     ) photo_data ON TRUE
     WHERE l.to_user_id=$1
       AND u.status='active' AND u.registration_completed=TRUE
       AND p.visibility='public'
       AND p.account_state='active'
     ORDER BY l.created_at DESC
     LIMIT 100`,
    [req.user.id]
  );
  res.json({ likes: result.rows });
}));

async function azulGetDailyLikeQuota(db, userId) {
  const account = await db.query(
    `SELECT
       (COALESCE((settings->>'azulVipActive')::boolean,false)
         AND (NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL
               AND (settings->>'azulVipExpiresAt')::timestamptz > NOW())) AS vip_active,
       LOWER(COALESCE(
         settings->>'azulVipPlanKey',
         settings->>'azulVipPlan',
         settings->>'azulSubscriptionPlan',
         settings->>'subscriptionPlan',
         settings->>'membershipPlan',
         ''
       )) AS plan_key
     FROM user_settings WHERE user_id=$1`,
    [userId]
  );
  const vipActive = !!account.rows[0]?.vip_active;
  const planKey = String(account.rows[0]?.plan_key || '').trim();
  const unlimited = vipActive && /diamond|unlimited|masi|ماسي/.test(planKey);
  const limit = unlimited ? null : (vipActive ? 50 : 19);
  const usage = await db.query(
    `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
       FROM likes
      WHERE from_user_id=$1 AND created_at >= NOW() - INTERVAL '24 hours'`,
    [userId]
  );
  const used = Number(usage.rows[0]?.used || 0);
  const remaining = unlimited ? null : Math.max(0, limit - used);
  const oldestAt = usage.rows[0]?.oldest_at || null;
  const resetAt = oldestAt ? new Date(new Date(oldestAt).getTime() + 24 * 60 * 60 * 1000).toISOString() : null;
  return { limit, used, remaining, unlimited, plan: unlimited ? 'diamond' : (vipActive ? (planKey || 'vip') : 'free'), resetAt };
}

app.get('/api/me/likes/quota', auth, asyncRoute(async (req, res) => {
  const quota = await azulGetDailyLikeQuota(pool, req.user.id);
  res.set('Cache-Control', 'no-store');
  res.json(quota);
}));

app.post('/api/likes/:userId', auth, asyncRoute(async (req, res) => {
  const targetId = req.params.userId;
  if (!z.string().uuid().safeParse(targetId).success || targetId === req.user.id)
    return res.status(400).json({ error: 'INVALID_LIKE_TARGET' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query(`SELECT u.id FROM users u JOIN profiles p ON p.user_id=u.id WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'`,[targetId]);
    if (!target.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'PROFILE_NOT_AVAILABLE'}); }
    // Serialize daily quota checks per account so simultaneous taps cannot
    // exceed the daily allowance. Repeated likes of the same profile are free.
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))",
      [req.user.id, 'azul_daily_likes']
    );
    const existingLike = await client.query(
      'SELECT 1 FROM likes WHERE from_user_id=$1 AND to_user_id=$2',
      [req.user.id, targetId]
    );
    if (!existingLike.rowCount) {
      const quotaBefore = await azulGetDailyLikeQuota(client, req.user.id);
      if (!quotaBefore.unlimited && quotaBefore.remaining <= 0) {
        await client.query('ROLLBACK');
        return res.status(429).json({ error: 'DAILY_LIKE_LIMIT_REACHED', likeQuota: quotaBefore });
      }
      await client.query(
        'INSERT INTO likes(from_user_id,to_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [req.user.id, targetId]
      );
    }
    const ids = [req.user.id, targetId].sort();
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', ids);
    await client.query(
      "DELETE FROM profile_actions WHERE actor_id=$1 AND target_id=$2 AND action='pass'",
      [req.user.id, targetId]
    );
    const reciprocal = await client.query(
      'SELECT 1 FROM likes WHERE from_user_id=$1 AND to_user_id=$2',
      [targetId, req.user.id]
    );
    let match = null;
    if (reciprocal.rowCount) {
      const created = await client.query(
        'INSERT INTO matches(user_a,user_b) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id',
        ids
      );
      const found = created.rowCount ? created : await client.query(
        'SELECT id FROM matches WHERE user_a=$1 AND user_b=$2', ids
      );
      match = { id: found.rows[0].id };
      // Persist a marriage chat at the moment the mutual match is confirmed,
      // so both users see the match after refresh or a fresh login.
      await client.query(
        "INSERT INTO chats(user_a,user_b,chat_kind) VALUES($1,$2,'marriage') ON CONFLICT(user_a,user_b,chat_kind) DO NOTHING",
        ids
      );
    }
    const likeQuota = await azulGetDailyLikeQuota(client, req.user.id);
    await client.query('COMMIT');
    res.status(201).json({ liked: true, match, likeQuota });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

// Compliments: persistent delivery, inbox, sent history, and reply-to-chat flow.
const complimentSchema = z.object({
  receiverId: z.string().uuid(),
  body: z.string().trim().min(1).max(1000)
}).strict();

async function azulGetDailyComplimentQuota(db, userId) {
  const account = await db.query(
    `SELECT
       (COALESCE((settings->>'azulVipActive')::boolean,false)
         AND NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL
         AND (settings->>'azulVipExpiresAt')::timestamptz > NOW()) AS vip_active,
       LOWER(COALESCE(
         settings->>'azulVipPlanKey',
         settings->>'azulVipPlan',
         settings->>'azulSubscriptionPlan',
         settings->>'subscriptionPlan',
         settings->>'membershipPlan',
         ''
       )) AS plan_key
     FROM user_settings WHERE user_id=$1`,
    [userId]
  );
  const vipActive = !!account.rows[0]?.vip_active;
  const planKey = String(account.rows[0]?.plan_key || '').trim();
  const diamond = vipActive && /diamond|unlimited|masi|ماسي/.test(planKey);
  const limit = diamond ? 2 : 1;
  const usage = await db.query(
    vipActive
      ? `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
           FROM compliments WHERE sender_id=$1 AND created_at >= NOW() - INTERVAL '24 hours'`
      : `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
           FROM compliments WHERE sender_id=$1 AND created_at >= date_trunc('month', NOW())`,
    [userId]
  );
  const used = Number(usage.rows[0]?.used || 0);
  const remaining = Math.max(0, limit - used);
  const oldestAt = usage.rows[0]?.oldest_at || null;
  const resetAt = vipActive
    ? (oldestAt ? new Date(new Date(oldestAt).getTime() + 24 * 60 * 60 * 1000).toISOString() : null)
    : new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1).toISOString();
  return { limit, used, remaining, unlimited: false, plan: diamond ? 'diamond' : (vipActive ? (planKey || 'vip') : 'free'), resetAt };
}

app.get('/api/me/compliments/quota', auth, asyncRoute(async (req, res) => {
  const quota = await azulGetDailyComplimentQuota(pool, req.user.id);
  res.set('Cache-Control', 'no-store');
  res.json(quota);
}));

app.post('/api/compliments', auth, asyncRoute(async (req, res) => {
  const parsed = complimentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT', details: parsed.error.flatten() });
  const { receiverId, body } = parsed.data;
  if (receiverId === req.user.id) return res.status(400).json({ error: 'CANNOT_COMPLIMENT_SELF' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[req.user.id,'azul_daily_compliments']);
    const receiver = await client.query(
      `SELECT u.id FROM users u JOIN profiles p ON p.user_id=u.id
       WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'`,
      [receiverId]
    );
    if (!receiver.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PROFILE_NOT_AVAILABLE' });
    }
    const quotaBefore = await azulGetDailyComplimentQuota(client, req.user.id);
    if (quotaBefore.remaining <= 0) {
      await client.query('ROLLBACK');
      return res.status(429).json({ error: 'COMPLIMENT_LIMIT_REACHED', complimentQuota: quotaBefore });
    }
    const inserted = await client.query(
      `INSERT INTO compliments(sender_id,receiver_id,body,status)
       VALUES($1,$2,$3,'pending')
       RETURNING id,sender_id,receiver_id,body,status,created_at`,
      [req.user.id, receiverId, body]
    );
    const complimentQuota = await azulGetDailyComplimentQuota(client, req.user.id);
    await client.query('COMMIT');
    res.status(201).json({ success: true, compliment: inserted.rows[0], complimentQuota });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/compliments/inbox', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT c.id,c.sender_id,c.receiver_id,c.body,c.status,c.created_at,c.opened_at,c.reply_body,c.replied_at,
            u.full_name AS sender_name,u.gender AS sender_gender,u.age AS sender_age,
            p.city AS sender_city, COALESCE(p.avatar_url,sphoto.public_url,'') AS sender_avatar_url
     FROM compliments c
     JOIN users u ON u.id=c.sender_id
     LEFT JOIN profiles p ON p.user_id=u.id
     LEFT JOIN LATERAL (SELECT public_url FROM profile_photos WHERE user_id=u.id ORDER BY is_primary DESC,position,created_at LIMIT 1) sphoto ON TRUE
     WHERE c.receiver_id=$1 AND u.status='active' AND u.registration_completed=TRUE ORDER BY c.created_at DESC LIMIT 100`,
    [req.user.id]
  );
  res.json({ compliments: result.rows });
}));

app.get('/api/compliments/sent', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT c.id,c.sender_id,c.receiver_id,c.body,c.status,c.created_at,c.opened_at,c.reply_body,c.replied_at,
            EXISTS (
              SELECT 1 FROM compliments opened
              WHERE opened.sender_id=c.sender_id
                AND opened.receiver_id=c.receiver_id
                AND opened.opened_at IS NOT NULL
            ) AS any_compliment_opened,
            u.full_name AS receiver_name,u.age,p.city,p.avatar_url AS receiver_avatar
     FROM compliments c JOIN users u ON u.id=c.receiver_id
     LEFT JOIN profiles p ON p.user_id=u.id
     WHERE c.sender_id=$1 AND u.status='active' AND u.registration_completed=TRUE ORDER BY c.created_at DESC LIMIT 100`,
    [req.user.id]
  );
  res.json({ compliments: result.rows });
}));

app.delete('/api/compliments/:complimentId', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.complimentId).success)
    return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const result = await pool.query(
    `DELETE FROM compliments
     WHERE id=$1 AND (
       sender_id=$2 OR (receiver_id=$2 AND status='replied')
     )
     RETURNING id`,
    [req.params.complimentId, req.user.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'COMPLIMENT_NOT_FOUND_OR_NOT_DELETABLE' });
  res.json({ success: true, deletedId: result.rows[0].id });
}));

app.post('/api/compliments/:complimentId/open', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.complimentId).success)
    return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const result = await pool.query(
    `UPDATE compliments SET opened_at=COALESCE(opened_at,now())
     WHERE id=$1 AND receiver_id=$2
     RETURNING id,opened_at,status`,
    [req.params.complimentId, req.user.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'COMPLIMENT_NOT_FOUND' });
  res.json({ success: true, compliment: result.rows[0] });
}));

app.post('/api/compliments/:complimentId/reject', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.complimentId).success)
    return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const result = await pool.query(
    `UPDATE compliments
     SET status='rejected', opened_at=COALESCE(opened_at,now())
     WHERE id=$1 AND receiver_id=$2 AND status='pending'
     RETURNING id,opened_at,status`,
    [req.params.complimentId, req.user.id]
  );
  if (result.rowCount) return res.json({ success: true, compliment: result.rows[0] });
  const existing = await pool.query(
    'SELECT id,status FROM compliments WHERE id=$1 AND receiver_id=$2',
    [req.params.complimentId, req.user.id]
  );
  if (!existing.rowCount) return res.status(404).json({ error: 'COMPLIMENT_NOT_FOUND' });
  return res.status(409).json({ error: 'COMPLIMENT_ALREADY_HANDLED', status: existing.rows[0].status });
}));

app.post('/api/compliments/:complimentId/reply', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.complimentId).success)
    return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const parsed = z.object({ body: z.string().trim().min(1).max(1000) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT', details: parsed.error.flatten() });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      `SELECT id,sender_id,receiver_id,status FROM compliments
       WHERE id=$1 AND receiver_id=$2 FOR UPDATE`,
      [req.params.complimentId, req.user.id]
    );
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'COMPLIMENT_NOT_FOUND' });
    }
    const compliment = found.rows[0];
    if (compliment.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'COMPLIMENT_ALREADY_HANDLED' });
    }

    const ids = [compliment.sender_id, compliment.receiver_id].sort();
    const chatResult = await client.query(
      `INSERT INTO chats(user_a,user_b,chat_kind) VALUES($1,$2,'marriage')
       ON CONFLICT(user_a,user_b,chat_kind) DO UPDATE SET user_a=EXCLUDED.user_a
       RETURNING id,user_a,user_b,created_at`, ids
    );
    const chat = chatResult.rows[0];
    await client.query(
      `UPDATE compliments SET status='replied',opened_at=COALESCE(opened_at,now()),reply_body=$2,replied_at=now() WHERE id=$1`,
      [compliment.id, parsed.data.body]
    );
    const messageResult = await client.query(
      `INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)
       RETURNING id,sender_id,body,created_at`,
      [chat.id, req.user.id, parsed.data.body]
    );
    await client.query('COMMIT');
    res.status(201).json({ success: true, chat, message: messageResult.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));
app.post('/api/chats', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ partnerId: z.string().uuid() }).safeParse(req.body);
  if (!parsed.success || parsed.data.partnerId === req.user.id) return res.status(400).json({ error: 'INVALID_INPUT' });
  const ids = [req.user.id, parsed.data.partnerId].sort();
  const [mutual, senderOpened, repliedCompliment] = await Promise.all([
    pool.query('SELECT 1 FROM matches WHERE user_a=$1 AND user_b=$2', ids),
    pool.query(`SELECT 1 FROM compliments WHERE sender_id=$1 AND receiver_id=$2
      AND opened_at IS NOT NULL AND status='pending' LIMIT 1`, [req.user.id, parsed.data.partnerId]),
    pool.query(`SELECT 1 FROM compliments WHERE
      ((sender_id=$1 AND receiver_id=$2) OR (sender_id=$2 AND receiver_id=$1))
      AND status='replied' LIMIT 1`, [req.user.id, parsed.data.partnerId])
  ]);
  // Pending opened compliments allow the sender; an actual reply allows both participants.
  if (!mutual.rowCount && !senderOpened.rowCount && !repliedCompliment.rowCount)
    return res.status(403).json({ error: 'MUTUAL_MATCH_OR_OPENED_COMPLIMENT_REQUIRED' });
  const created = await pool.query(`INSERT INTO chats(user_a,user_b,chat_kind) VALUES($1,$2,'marriage') ON CONFLICT(user_a,user_b,chat_kind) DO UPDATE SET user_a=EXCLUDED.user_a RETURNING id,user_a,user_b,chat_kind,created_at`, ids);
  res.status(201).json({ chat: created.rows[0] });
}));

// Unmatch a marriage partner and delete only the marriage chat for this pair.
app.delete('/api/chats/partner/:partnerId', auth, asyncRoute(async (req, res) => {
  const partnerId = req.params.partnerId;
  if (!z.string().uuid().safeParse(partnerId).success || partnerId === req.user.id)
    return res.status(400).json({ error: 'INVALID_PARTNER_ID' });

  const ids = [req.user.id, partnerId].sort();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const chatResult = await client.query(
      "DELETE FROM chats WHERE user_a=$1 AND user_b=$2 AND chat_kind='marriage' RETURNING id",
      ids
    );
    const matchResult = await client.query(
      'DELETE FROM matches WHERE user_a=$1 AND user_b=$2 RETURNING id',
      ids
    );
    const likesResult = await client.query(
      'DELETE FROM likes WHERE (from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)',
      [req.user.id, partnerId]
    );
    await client.query('COMMIT');
    res.json({
      success: true,
      unmatched: true,
      chatDeleted: chatResult.rowCount > 0,
      matchDeleted: matchResult.rowCount > 0,
      relationshipLikesDeleted: likesResult.rowCount
    });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/community/friend-chats', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({partnerId:z.string().uuid()}).strict().safeParse(req.body);
  if (!parsed.success || parsed.data.partnerId===req.user.id) return res.status(400).json({error:'INVALID_INPUT'});
  // Enforce paid publisher messaging on the server using the verified VIP access flag.
  const vipAccess = await pool.query(
    `SELECT (COALESCE((settings->>'azulVipActive')::boolean,false)
       AND (NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL AND (settings->>'azulVipExpiresAt')::timestamptz > NOW()))) AS active
       FROM user_settings WHERE user_id=$1`,
    [req.user.id]
  );
  if (!vipAccess.rows[0]?.active) return res.status(403).json({error:'VIP_REQUIRED'});
  const target = await pool.query(
    `SELECT COALESCE((us.settings->>'blockJamaaMessages')::boolean,false) AS blocks_jamaa_messages
       FROM users u JOIN profiles p ON p.user_id=u.id
       LEFT JOIN user_settings us ON us.user_id=u.id
      WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'`,
    [parsed.data.partnerId]
  );
  if (!target.rowCount) return res.status(404).json({error:'PROFILE_NOT_FOUND'});
  if (target.rows[0].blocks_jamaa_messages)
    return res.status(403).json({error:'JAMAA_MESSAGES_BLOCKED'});
  const ids=[req.user.id,parsed.data.partnerId].sort();
  const created=await pool.query(
    "INSERT INTO chats(user_a,user_b,chat_kind) VALUES($1,$2,'friends') ON CONFLICT(user_a,user_b,chat_kind) DO UPDATE SET user_a=EXCLUDED.user_a RETURNING id,user_a,user_b,chat_kind,created_at",
    ids
  );
  res.status(201).json({chat:created.rows[0]});
}));

app.post('/api/users/:userId/block', auth, asyncRoute(async (req, res) => {
  const parsed=z.string().uuid().safeParse(req.params.userId);
  if(!parsed.success||parsed.data===req.user.id)return res.status(400).json({error:'INVALID_USER'});
  const targetId=parsed.data;
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const target=await client.query("SELECT id FROM users WHERE id=$1 AND status='active'",[targetId]);
    if(!target.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'USER_NOT_FOUND'});}
    await client.query(
      'INSERT INTO user_blocks(blocker_id,blocked_id) VALUES($1,$2) ON CONFLICT(blocker_id,blocked_id) DO NOTHING',
      [req.user.id,targetId]
    );
    const a=req.user.id<targetId?req.user.id:targetId;
    const b=req.user.id<targetId?targetId:req.user.id;
    await client.query('DELETE FROM chats WHERE user_a=$1 AND user_b=$2',[a,b]);
    await client.query('DELETE FROM matches WHERE user_a=$1 AND user_b=$2',[a,b]);
    await client.query('DELETE FROM likes WHERE (from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)',[req.user.id,targetId]);
    await client.query('DELETE FROM compliments WHERE (sender_id=$1 AND receiver_id=$2) OR (sender_id=$2 AND receiver_id=$1)',[req.user.id,targetId]);
    await client.query('DELETE FROM profile_actions WHERE (actor_id=$1 AND target_id=$2) OR (actor_id=$2 AND target_id=$1)',[req.user.id,targetId]);
    await client.query('COMMIT');
    res.json({success:true,blockedId:targetId});
  }catch(error){
    await client.query('ROLLBACK');
    throw error;
  }finally{client.release();}
}));

app.get('/api/me/blocks', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT u.id,COALESCE(NULLIF(BTRIM(u.full_name),''),NULLIF(split_part(u.email,'@',1),''),'AZUL member') AS name,COALESCE(NULLIF(BTRIM(u.full_name),''),NULLIF(split_part(u.email,'@',1),''),'AZUL member') AS display_name,u.age,u.country,
       COALESCE(p.avatar_url,'') AS avatar,ub.created_at
       FROM user_blocks ub JOIN users u ON u.id=ub.blocked_id
       LEFT JOIN profiles p ON p.user_id=u.id
      WHERE ub.blocker_id=$1 ORDER BY ub.created_at DESC`,
    [req.user.id]
  );
  res.json({blocks:result.rows});
}));
app.delete('/api/me/blocks/:blockedId', auth, asyncRoute(async (req, res) => {
  const parsed=z.string().uuid().safeParse(req.params.blockedId);
  if(!parsed.success||parsed.data===req.user.id)return res.status(400).json({error:'INVALID_INPUT'});
  const result=await pool.query(
    'DELETE FROM user_blocks WHERE blocker_id=$1 AND blocked_id=$2 RETURNING blocked_id',
    [req.user.id,parsed.data]
  );
  if(!result.rowCount)return res.status(404).json({error:'BLOCK_NOT_FOUND'});
  res.json({success:true,unblockedId:result.rows[0].blocked_id});
}));

app.get('/api/community/posts', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT p.id,p.author_id,p.body,COALESCE(meta.category,'نقاش الزواج') AS category,u.full_name AS author,
      COALESCE(pr.avatar_url, photos.avatar, '') AS avatar,
      (SELECT count(*)::int FROM post_likes l WHERE l.post_id=p.id) AS likes_count,
      EXISTS(SELECT 1 FROM post_likes mine WHERE mine.post_id=p.id AND mine.user_id=$1) AS liked_by_me,
      (SELECT count(*)::int FROM post_comments c WHERE c.post_id=p.id) AS comments_count,
      (SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id',c.id,'author',cu.full_name,'body',c.body,'created_at',c.created_at
      ) ORDER BY c.created_at ASC),'[]'::jsonb)
       FROM (SELECT * FROM post_comments WHERE post_id=p.id ORDER BY created_at DESC LIMIT 30) c
       JOIN users cu ON cu.id=c.user_id WHERE cu.status='active' AND cu.registration_completed=TRUE) AS comments,
      (SELECT v.option_id FROM community_poll_votes v
       WHERE v.post_id=p.id AND v.user_id=$1) AS my_vote,
      CASE WHEN cp.post_id IS NULL THEN NULL ELSE jsonb_build_object(
        'totalVotes',(SELECT count(*)::int FROM community_poll_votes v WHERE v.post_id=p.id),
        'options',(SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'id',o.id,'label',o.label,'votes',(SELECT count(*)::int FROM community_poll_votes v WHERE v.post_id=p.id AND v.option_id=o.id)
        ) ORDER BY o.position),'[]'::jsonb) FROM community_poll_options o WHERE o.post_id=p.id)
      ) END AS poll
     FROM community_posts p
     JOIN users u ON u.id=p.author_id
     LEFT JOIN community_post_meta meta ON meta.post_id=p.id
     LEFT JOIN profiles pr ON pr.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT pp.public_url AS avatar FROM profile_photos pp
       WHERE pp.user_id=u.id ORDER BY pp.is_primary DESC,pp.position,pp.created_at LIMIT 1
     ) photos ON TRUE
     LEFT JOIN community_polls cp ON cp.post_id=p.id
     WHERE u.status='active' AND u.registration_completed=TRUE
     ORDER BY p.created_at DESC LIMIT 50`, [req.user.id]);
  res.json({ posts: result.rows });
}));

app.get('/api/community/progress', auth, asyncRoute(async (req, res) => {
  const result = await pool.query('SELECT count(*)::int AS liked_posts FROM post_likes WHERE user_id=$1', [req.user.id]);
  res.json({ likedPosts: result.rows[0].liked_posts, target: 5 });
}));

app.post('/api/community/posts', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    body: z.string().trim().min(1).max(3000),
    category: z.enum(['نقاش الزواج','نصائح وتجارب','استطلاع رأي']).default('نقاش الزواج'),
    pollOptions: z.array(z.string().trim().min(1).max(180)).max(3).optional().default([])
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT', details: parsed.error.flatten() });
  const options = parsed.data.pollOptions;
  if ((parsed.data.category === 'استطلاع رأي' || options.length) && options.length < 2)
    return res.status(400).json({ error: 'POLL_NEEDS_TWO_OPTIONS' });
  const normalizedOptions = options.map(option => option.replace(/[\s\u200e\u200f]+/g, ' ').trim().toLocaleLowerCase());
  if (new Set(normalizedOptions).size !== normalizedOptions.length)
    return res.status(400).json({ error: 'DUPLICATE_POLL_OPTIONS' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const created = await client.query(
      'INSERT INTO community_posts(author_id,body) VALUES($1,$2) RETURNING id,author_id,body,created_at',
      [req.user.id, parsed.data.body]);
    const post = created.rows[0];
    await client.query('INSERT INTO community_post_meta(post_id,category) VALUES($1,$2)', [post.id,parsed.data.category]);

    if (options.length) {
      await client.query('INSERT INTO community_polls(post_id) VALUES($1)', [post.id]);
      for (let i=0;i<options.length;i++)
        await client.query('INSERT INTO community_poll_options(post_id,label,position) VALUES($1,$2,$3)', [post.id,options[i],i]);
    }
    await client.query('COMMIT');
    res.status(201).json({ post });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/community/posts/:postId/like', auth, asyncRoute(async (req, res) => {
  const exists = await pool.query('SELECT 1 FROM community_posts WHERE id=$1', [req.params.postId]);
  if (!exists.rowCount) return res.status(404).json({ error: 'POST_NOT_FOUND' });
  const removed = await pool.query('DELETE FROM post_likes WHERE post_id=$1 AND user_id=$2 RETURNING post_id', [req.params.postId,req.user.id]);
  let liked = false;
  if (!removed.rowCount) {
    await pool.query('INSERT INTO post_likes(post_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.params.postId,req.user.id]);
    liked = true;
  }
  const count = await pool.query('SELECT count(*)::int AS count FROM post_likes WHERE post_id=$1', [req.params.postId]);
  res.json({ liked, likes: count.rows[0].count });
}));

app.post('/api/community/posts/:postId/comments', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ body: z.string().trim().min(1).max(1000) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT' });
  const created = await pool.query(
    `INSERT INTO post_comments(post_id,user_id,body)
     SELECT p.id,$2,$3 FROM community_posts p WHERE p.id=$1
     RETURNING id,post_id,user_id,body,created_at`,
    [req.params.postId,req.user.id,parsed.data.body]);
  if (!created.rowCount) return res.status(404).json({ error: 'POST_NOT_FOUND' });
  const user = await pool.query('SELECT full_name FROM users WHERE id=$1',[req.user.id]);
  res.status(201).json({ comment: {...created.rows[0],author:user.rows[0]?.full_name || 'عضو Azul'} });
}));

app.post('/api/community/posts/:postId/vote', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ optionId: z.string().uuid() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT' });
  const option = await pool.query(
    'SELECT 1 FROM community_poll_options WHERE post_id=$1 AND id=$2',
    [req.params.postId,parsed.data.optionId]);
  if (!option.rowCount) return res.status(404).json({ error: 'POLL_OPTION_NOT_FOUND' });
  await pool.query(
    `INSERT INTO community_poll_votes(post_id,option_id,user_id) VALUES($1,$2,$3)
     ON CONFLICT(post_id,user_id) DO UPDATE SET option_id=EXCLUDED.option_id,created_at=now()`,
    [req.params.postId,parsed.data.optionId,req.user.id]);
  res.json({ success: true });
}));

app.get('/api/chats', auth, asyncRoute(async (req, res) => {
  // Backfill chat rows for older mutual matches created before chat persistence
  // was coupled to the mutual-like transaction.
  await pool.query(
    "INSERT INTO chats(user_a,user_b,chat_kind) SELECT user_a,user_b,'marriage' FROM matches WHERE user_a=$1 OR user_b=$1 ON CONFLICT(user_a,user_b,chat_kind) DO NOTHING",
    [req.user.id]
  );
  const result = await pool.query(
    `SELECT c.id,c.created_at,
      partner.id AS partner_id,
      partner.full_name AS partner_name,
      p.city AS partner_city,
      COALESCE(photo_data.primary_photo, p.avatar_url, photo_data.first_photo, '') AS partner_avatar,
      COALESCE(photo_data.photos, '[]'::jsonb) AS partner_photos,
      COALESCE(photo_data.photo_metadata, '[]'::jsonb) AS partner_photo_metadata,
      (SELECT CASE WHEN m.body LIKE 'AZUL_CALL:%' THEN 'مكالمة' WHEN m.body LIKE 'AZUL_VOICE:%' THEN '🎤 رسالة صوتية' ELSE m.body END FROM messages m WHERE m.chat_id=c.id ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS last_message,
      EXISTS (
        SELECT 1 FROM messages incoming
        WHERE incoming.chat_id=c.id AND incoming.sender_id<>$1
          AND incoming.body NOT LIKE 'AZUL_CALL:%' AND incoming.body NOT LIKE 'AZUL_VOICE:%'
      ) AS has_incoming_message,
      (SELECT COUNT(*)::int FROM messages um WHERE um.chat_id=c.id AND um.sender_id<>$1 AND um.body NOT LIKE 'AZUL_CALL:%' AND um.created_at>COALESCE((SELECT rs.last_read_at FROM chat_read_states rs WHERE rs.chat_id=c.id AND rs.user_id=$1),'-infinity'::timestamptz)) AS unread_count
     FROM chats c
     JOIN users partner ON partner.id = CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END
     LEFT JOIN profiles p ON p.user_id=partner.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos,
         (array_agg(pp.public_url ORDER BY pp.position,pp.created_at))[1] AS first_photo,
         (array_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at))[1] AS primary_photo,
         jsonb_agg(jsonb_build_object(
           'url',pp.public_url,
           'face',CASE WHEN pp.face_detection_status='detected' AND pp.face_x IS NOT NULL AND pp.face_y IS NOT NULL
             THEN jsonb_build_object('x',pp.face_x,'y',pp.face_y,'width',pp.face_width,'height',pp.face_height,'outline',COALESCE(pp.face_outline,'[]'::jsonb))
             ELSE NULL END
         ) ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photo_metadata
       FROM profile_photos pp WHERE pp.user_id=partner.id
     ) photo_data ON TRUE
     WHERE partner.status='active' AND partner.registration_completed=TRUE AND c.chat_kind='marriage' AND (c.user_a=$1 OR c.user_b=$1)
       AND (
         EXISTS (
           SELECT 1 FROM matches mt
           WHERE mt.user_a=LEAST(c.user_a,c.user_b)
             AND mt.user_b=GREATEST(c.user_a,c.user_b)
         )
         OR EXISTS (
           SELECT 1 FROM compliments cp
           WHERE cp.sender_id=$1
             AND cp.receiver_id=CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END
             AND cp.opened_at IS NOT NULL
             AND cp.status='pending'
         )
         OR EXISTS (
           SELECT 1 FROM compliments cp
           WHERE cp.status='replied'
             AND (
               (cp.sender_id=c.user_a AND cp.receiver_id=c.user_b)
               OR (cp.sender_id=c.user_b AND cp.receiver_id=c.user_a)
             )
         )
       )
     ORDER BY c.created_at DESC`, [req.user.id]);
  const friends = await pool.query(
    `SELECT c.id,c.created_at,partner.id AS partner_id,partner.full_name AS partner_name,
       p.city AS partner_city,
       COALESCE(photo_data.primary_photo,p.avatar_url,photo_data.first_photo,'') AS partner_avatar,
       COALESCE(photo_data.photos,'[]'::jsonb) AS partner_photos,
       COALESCE(photo_data.photo_metadata,'[]'::jsonb) AS partner_photo_metadata,
       (SELECT CASE WHEN m.body LIKE 'AZUL_CALL:%' THEN 'مكالمة' WHEN m.body LIKE 'AZUL_VOICE:%' THEN '🎤 رسالة صوتية' ELSE m.body END FROM messages m WHERE m.chat_id=c.id ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS last_message,
      (SELECT COUNT(*)::int FROM messages um WHERE um.chat_id=c.id AND um.sender_id<>$1 AND um.body NOT LIKE 'AZUL_CALL:%' AND um.created_at>COALESCE((SELECT rs.last_read_at FROM chat_read_states rs WHERE rs.chat_id=c.id AND rs.user_id=$1),'-infinity'::timestamptz)) AS unread_count
     FROM chats c
     JOIN users partner ON partner.id=CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END
     LEFT JOIN profiles p ON p.user_id=partner.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos,
         (array_agg(pp.public_url ORDER BY pp.position,pp.created_at))[1] AS first_photo,
         (array_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at))[1] AS primary_photo,
         jsonb_agg(jsonb_build_object(
           'url',pp.public_url,
           'face',CASE WHEN pp.face_detection_status='detected' AND pp.face_x IS NOT NULL AND pp.face_y IS NOT NULL
             THEN jsonb_build_object('x',pp.face_x,'y',pp.face_y,'width',pp.face_width,'height',pp.face_height,'outline',COALESCE(pp.face_outline,'[]'::jsonb))
             ELSE NULL END
         ) ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photo_metadata
       FROM profile_photos pp WHERE pp.user_id=partner.id
     ) photo_data ON TRUE
     WHERE partner.status='active' AND partner.registration_completed=TRUE AND c.chat_kind='friends' AND (c.user_a=$1 OR c.user_b=$1)
     ORDER BY c.created_at DESC`,[req.user.id]);
  res.json({ chats: result.rows, friendChats: friends.rows });
}));

// AZUL realtime transport: private call events and voice files in DigitalOcean Spaces.
const AZUL_CALL_PREFIX='AZUL_CALL:',AZUL_VOICE_PREFIX='AZUL_VOICE:',AZUL_AUDIO_MAX_BYTES=12*1024*1024;
const AZUL_AUDIO_TYPES=['audio/webm','audio/ogg','audio/mp4','audio/mpeg','audio/aac'];
const azulCallBody=(id,type,payload={})=>AZUL_CALL_PREFIX+JSON.stringify({call_id:id,event_type:type,payload});
async function azulChatForMember(chatId,userId){const r=await pool.query('SELECT id,user_a,user_b FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)',[chatId,userId]);return r.rows[0]||null;}
async function azulInsertCallEvent(chatId,userId,id,type,payload={}){return pool.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3) RETURNING created_at',[chatId,userId,azulCallBody(id,type,payload)]);}
async function azulCallContext(id,userId){
 if(!/^[0-9a-f-]{36}$/i.test(String(id||'')))return null;
 const r=await pool.query('SELECT m.id,m.chat_id,m.sender_id,m.body,m.created_at,c.user_a,c.user_b FROM messages m JOIN chats c ON c.id=m.chat_id WHERE m.body LIKE $1 AND m.body LIKE $2 AND (c.user_a=$3 OR c.user_b=$3) ORDER BY m.created_at ASC,m.id ASC LIMIT 1000',[AZUL_CALL_PREFIX+'%','%'+id+'%',userId]);
 const rows=r.rows.map(row=>{try{return {...row,event:JSON.parse(row.body.slice(AZUL_CALL_PREFIX.length))};}catch{return null;}}).filter(x=>x&&x.event.call_id===id);
 const inv=rows.find(x=>x.event.event_type==='invite');if(!inv)return null;
 return {chatId:inv.chat_id,callerId:inv.event.payload.caller_id,calleeId:inv.event.payload.callee_id,callType:inv.event.payload.call_type,rows};
}
function azulCallState(ctx){
 const t=ctx.rows.map(x=>x.event.event_type);if(t.includes('hangup'))return 'ended';if(t.includes('reject'))return 'rejected';
 const inv=ctx.rows.find(x=>x.event.event_type==='invite'),accepted=t.includes('accept'),last=ctx.rows.reduce((v,x)=>!v||new Date(x.created_at)>new Date(v.created_at)?x:v,null),age=inv?Date.now()-new Date(inv.created_at).getTime():Infinity;
 if(!accepted&&age>90000)return 'missed';if(accepted&&last&&Date.now()-new Date(last.created_at).getTime()>45000)return 'ended';return accepted?'accepted':'ringing';
}
app.post('/api/chats/:chatId/calls',auth,asyncRoute(async(req,res)=>{
 const p=z.object({type:z.enum(['audio','video'])}).strict().safeParse(req.body);if(!p.success)return res.status(400).json({error:'INVALID_CALL_TYPE'});
 const client=await pool.connect();try{await client.query('BEGIN');const cr=await client.query('SELECT id,user_a,user_b FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2) FOR UPDATE',[req.params.chatId,req.user.id]),chat=cr.rows[0];
  if(!chat){await client.query('ROLLBACK');return res.status(404).json({error:'CHAT_NOT_FOUND'});}await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(chat.id)]);
  const recent=await client.query('SELECT body FROM messages WHERE chat_id=$1 AND body LIKE $2 ORDER BY created_at DESC LIMIT 150',[chat.id,AZUL_CALL_PREFIX+'%']);
  for(const row of recent.rows){try{const e=JSON.parse(row.body.slice(AZUL_CALL_PREFIX.length));if(e.event_type!=='invite')continue;const ctx=await azulCallContext(e.call_id,req.user.id);if(ctx&&['ringing','accepted'].includes(azulCallState(ctx))){await client.query('ROLLBACK');return res.status(409).json({error:'CALL_ALREADY_ACTIVE'});}}catch{}}
  const partner=chat.user_a===req.user.id?chat.user_b:chat.user_a,id=crypto.randomUUID();await client.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)',[chat.id,req.user.id,azulCallBody(id,'invite',{caller_id:req.user.id,callee_id:partner,call_type:p.data.type})]);await client.query('COMMIT');azulSendIncomingCallPush(partner,{id,chat_id:chat.id,caller_id:req.user.id,call_type:p.data.type}).catch(error=>console.warn('AZUL_FCM_SEND_FAILED:',error.code||error.message));res.status(201).json({call:{id,chat_id:chat.id,caller_id:req.user.id,callee_id:partner,call_type:p.data.type,status:'ringing'}});
 }catch(e){try{await client.query('ROLLBACK');}catch{}throw e;}finally{client.release();}
}));
app.post('/api/push/register',auth,asyncRoute(async(req,res)=>{
  const parsed=z.object({token:z.string().min(40).max(4096)}).strict().safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:'INVALID_PUSH_TOKEN'});
  await pool.query("INSERT INTO push_devices(user_id,provider,device_token) VALUES($1,'fcm',$2) ON CONFLICT(device_token) DO UPDATE SET user_id=EXCLUDED.user_id,provider='fcm'",[req.user.id,parsed.data.token]);
  res.json({success:true});
}));
app.delete('/api/push/register',auth,asyncRoute(async(req,res)=>{
  const parsed=z.object({token:z.string().min(40).max(4096)}).strict().safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:'INVALID_PUSH_TOKEN'});
  await pool.query("DELETE FROM push_devices WHERE user_id=$1 AND provider='fcm' AND device_token=$2",[req.user.id,parsed.data.token]);
  res.json({success:true});
}));

app.get('/api/calls/incoming',auth,asyncRoute(async(req,res)=>{
 const r=await pool.query(`
  WITH recent_events AS (
   SELECT m.id,m.chat_id,m.sender_id,m.body,m.created_at,
          substring(m.body from length($2)+1)::jsonb AS ev
   FROM messages m JOIN chats c ON c.id=m.chat_id
   WHERE (c.user_a=$1 OR c.user_b=$1) AND m.body LIKE $3
     AND m.created_at > now() - interval '3 minutes'
  ),
  incoming_ids AS (
   SELECT ev->>'call_id' AS call_id,chat_id,
          ev->'payload'->>'caller_id' AS caller_id,
          ev->'payload'->>'call_type' AS call_type,min(created_at) AS invited_at
   FROM recent_events WHERE ev->>'event_type'='invite' AND ev->'payload'->>'callee_id'=$1::text
   GROUP BY ev->>'call_id',chat_id,ev->'payload'->>'caller_id',ev->'payload'->>'call_type'
  ),
  active AS (
   SELECT i.*,e.last_event FROM incoming_ids i
   LEFT JOIN LATERAL (
    SELECT ev->>'event_type' AS last_event FROM recent_events x
    WHERE x.ev->>'call_id'=i.call_id ORDER BY created_at DESC,id DESC LIMIT 1
   ) e ON TRUE
   WHERE i.invited_at > now() - interval '90 seconds'
  )
  SELECT a.call_id AS id,a.chat_id,a.caller_id,a.call_type,
         COALESCE(u.full_name,'عضو AZUL') AS caller_name,COALESCE(ph.public_url,'') AS caller_avatar
  FROM active a LEFT JOIN users u ON u.id=a.caller_id::uuid
  LEFT JOIN LATERAL (SELECT public_url FROM profile_photos WHERE user_id=a.caller_id::uuid ORDER BY is_primary DESC,position,created_at LIMIT 1) ph ON TRUE
  WHERE a.last_event NOT IN ('accept','reject','hangup') ORDER BY a.invited_at DESC LIMIT 5
 `,[req.user.id,AZUL_CALL_PREFIX,AZUL_CALL_PREFIX+'%']);
 res.json({calls:r.rows});
}));
app.post('/api/calls/:callId/accept',auth,asyncRoute(async(req,res)=>{
 const client=await pool.connect();try{
  await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(req.params.callId)]);
  const c=await azulCallContext(req.params.callId,req.user.id);
  if(!c||c.calleeId!==req.user.id){await client.query('ROLLBACK');return res.status(404).json({error:'CALL_NOT_FOUND'});}
  const state=azulCallState(c);
  // Idempotent acceptance: if the server committed but the mobile response
  // was lost, a safe retry must return success instead of rejecting the call.
  if(state==='accepted'){await client.query('COMMIT');return res.json({success:true,alreadyAccepted:true});}
  if(state!=='ringing'){await client.query('ROLLBACK');return res.status(409).json({error:'CALL_NOT_RINGING'});}
  await client.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)',[c.chatId,req.user.id,azulCallBody(req.params.callId,'accept')]);
  await client.query('COMMIT');
  azulSendCallCancellationPush(c.calleeId,req.params.callId).catch(error=>console.warn('AZUL_FCM_CANCEL_FAILED:',error.code||error.message));
  res.json({success:true});
 }catch(e){try{await client.query('ROLLBACK');}catch{}throw e;}finally{client.release();}
}));
app.get('/api/calls/:callId/events',auth,asyncRoute(async(req,res)=>{const c=await azulCallContext(req.params.callId,req.user.id);if(!c)return res.status(404).json({error:'CALL_NOT_FOUND'});const after=String(req.query.after||''),all=c.rows.filter(x=>x.event.event_type!=='invite'),afterIndex=after?all.findIndex(x=>String(x.id)===after):-1,events=all.slice(afterIndex+1).map(x=>({id:String(x.id),sender_id:x.sender_id,event_type:x.event.event_type,payload:x.event.payload||{}}));res.json({events,callStatus:azulCallState(c)});}));
app.post('/api/calls/:callId/events',auth,asyncRoute(async(req,res)=>{
 const p=z.object({type:z.enum(['offer','answer','ice','reject','heartbeat','camera_request','camera_accept','camera_reject']),payload:z.unknown().optional()}).strict().safeParse(req.body);if(!p.success)return res.status(400).json({error:'INVALID_CALL_EVENT'});
 if(p.data.type==='heartbeat'&&(!p.data.payload||JSON.stringify(p.data.payload).length>1000))return res.status(400).json({error:'INVALID_HEARTBEAT'});
 if(p.data.type==='ice'&&(!p.data.payload||JSON.stringify(p.data.payload).length>12000))return res.status(400).json({error:'INVALID_ICE_CANDIDATE'});if(['offer','answer'].includes(p.data.type)&&(!p.data.payload||JSON.stringify(p.data.payload).length>64000))return res.status(400).json({error:'INVALID_SESSION_DESCRIPTION'});
 let c=null;const client=p.data.type==='reject'?await pool.connect():null;
 try{
  if(client){await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(req.params.callId)]);}
  c=await azulCallContext(req.params.callId,req.user.id);if(!c){if(client)await client.query('ROLLBACK');return res.status(404).json({error:'CALL_NOT_FOUND'});}
  const caller=c.callerId===req.user.id,callee=c.calleeId===req.user.id;if(!caller&&!callee){if(client)await client.query('ROLLBACK');return res.status(403).json({error:'CALL_FORBIDDEN'});}
  const state=azulCallState(c);if(['ended','rejected','missed'].includes(state)){if(client)await client.query('ROLLBACK');return res.status(409).json({error:'CALL_ALREADY_ENDED'});}
  if((p.data.type==='offer'&&!caller&&!c.rows.some(x=>x.event.event_type==='camera_accept'))||(p.data.type==='answer'&&!callee&&!c.rows.some(x=>x.event.event_type==='camera_accept'))){if(client)await client.query('ROLLBACK');return res.status(403).json({error:'CALL_EVENT_FORBIDDEN'});}
  if(p.data.type==='heartbeat'&&state!=='accepted'){if(client)await client.query('ROLLBACK');return res.status(409).json({error:'CALL_NOT_ACCEPTED'});}
  if(p.data.type==='reject'&&(!callee||state!=='ringing')){if(client)await client.query('ROLLBACK');return res.status(403).json({error:'CALL_EVENT_FORBIDDEN'});}
  if(client){await client.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)',[c.chatId,req.user.id,azulCallBody(req.params.callId,'reject')]);await client.query('COMMIT');}
  else await azulInsertCallEvent(c.chatId,req.user.id,req.params.callId,p.data.type,p.data.payload||{});
 }catch(error){if(client)try{await client.query('ROLLBACK');}catch{}throw error;}finally{client?.release();}
 if(p.data.type==='reject')azulSendCallCancellationPush(c.callerId,req.params.callId).catch(error=>console.warn('AZUL_FCM_CANCEL_FAILED:',error.code||error.message));
 res.status(201).json({success:true});
}));
app.post('/api/calls/:callId/end',auth,asyncRoute(async(req,res)=>{
 const parsed=z.object({durationSeconds:z.number().int().min(0).max(7200).optional()}).strict().safeParse(req.body||{});
 if(!parsed.success)return res.status(400).json({error:'INVALID_CALL_DURATION'});
 const client=await pool.connect();let c=null;
 try{
  await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(req.params.callId)]);
  c=await azulCallContext(req.params.callId,req.user.id);
  if(!c){await client.query('ROLLBACK');return res.status(404).json({error:'CALL_NOT_FOUND'});}
  const hasTerminalEvent=c.rows.some(x=>['hangup','reject'].includes(x.event.event_type));
  if(!hasTerminalEvent)await client.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)',[c.chatId,req.user.id,azulCallBody(req.params.callId,'hangup',{duration_seconds:parsed.data.durationSeconds??null})]);
  await client.query('COMMIT');
 }catch(error){try{await client.query('ROLLBACK');}catch{}throw error;}finally{client.release();}
 azulSendCallCancellationPush(c.callerId===req.user.id?c.calleeId:c.callerId,req.params.callId).catch(error=>console.warn('AZUL_FCM_CANCEL_FAILED:',error.code||error.message));
 res.json({success:true});
}));
app.get('/api/realtime/turn-credentials',auth,asyncRoute(async(_req,res)=>{const iceServers=[{urls:'stun:stun.l.google.com:19302'}],urls=String(process.env.TURN_URLS||'').split(',').map(x=>x.trim()).filter(Boolean),secret=process.env.TURN_SHARED_SECRET||'';let turnConfigured=false;if(urls.length&&secret){const username=`${Math.floor(Date.now()/1000)+3600}:azul`,credential=crypto.createHmac('sha1',secret).update(username).digest('base64');iceServers.push({urls,username,credential});turnConfigured=true;}res.set('Cache-Control','no-store');res.json({iceServers,turnConfigured});}));
app.post('/api/chats/:chatId/audio/upload-url',auth,asyncRoute(async(req,res)=>{
 if(!spaces||!process.env.SPACES_BUCKET||!cdnBase())return res.status(503).json({error:'AUDIO_STORAGE_NOT_CONFIGURED'});const p=z.object({contentType:z.enum(AZUL_AUDIO_TYPES),size:z.number().int().positive().max(AZUL_AUDIO_MAX_BYTES)}).strict().safeParse(req.body);if(!p.success)return res.status(400).json({error:'INVALID_AUDIO'});
 const chat=await azulChatForMember(req.params.chatId,req.user.id);if(!chat)return res.status(404).json({error:'CHAT_NOT_FOUND'});const ext=({'audio/webm':'webm','audio/ogg':'ogg','audio/mp4':'m4a','audio/mpeg':'mp3','audio/aac':'aac'})[p.data.contentType],key='chats/'+chat.id+'/audio/'+req.user.id+'/'+crypto.randomUUID()+'.'+ext;
 const uploadUrl=await getSignedUrl(spaces,new PutObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:key,ContentType:p.data.contentType}),{expiresIn:300});res.json({uploadUrl,key,contentType:p.data.contentType,size:p.data.size,expiresIn:300});
}));
app.post('/api/chats/:chatId/audio/complete',auth,asyncRoute(async(req,res)=>{
 if(!spaces||!process.env.SPACES_BUCKET||!cdnBase())return res.status(503).json({error:'AUDIO_STORAGE_NOT_CONFIGURED'});const p=z.object({key:z.string().min(1).max(500),contentType:z.enum(AZUL_AUDIO_TYPES),size:z.number().int().positive().max(AZUL_AUDIO_MAX_BYTES),durationSeconds:z.number().int().min(1).max(600)}).strict().safeParse(req.body),chat=await azulChatForMember(req.params.chatId,req.user.id);
 if(!p.success||!chat||!p.data.key.startsWith('chats/'+chat.id+'/audio/'+req.user.id+'/'))return res.status(400).json({error:'INVALID_AUDIO_UPLOAD'});const h=await spaces.send(new HeadObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:p.data.key}));
 if(!h.ContentLength||h.ContentLength!==p.data.size||h.ContentLength>AZUL_AUDIO_MAX_BYTES||h.ContentType!==p.data.contentType)return res.status(400).json({error:'AUDIO_METADATA_MISMATCH'});await spaces.send(new PutObjectAclCommand({Bucket:process.env.SPACES_BUCKET,Key:p.data.key,ACL:'public-read'}));
 const voice={audioUrl:cdnBase()+'/'+p.data.key,duration_seconds:p.data.durationSeconds,content_type:p.data.contentType};
 const existing=await pool.query('SELECT id,sender_id,created_at,body FROM messages WHERE chat_id=$1 AND sender_id=$2 AND body LIKE $3 ORDER BY created_at ASC LIMIT 1',[chat.id,req.user.id,AZUL_VOICE_PREFIX+'%'+p.data.key+'%']);
 if(existing.rowCount){let prior={};try{prior=JSON.parse(existing.rows[0].body.slice(AZUL_VOICE_PREFIX.length));}catch{}return res.status(200).json({message:{id:existing.rows[0].id,sender_id:existing.rows[0].sender_id,created_at:existing.rows[0].created_at,type:'voice',...prior},duplicate:true});}
 const saved=await pool.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3) RETURNING id,sender_id,created_at',[chat.id,req.user.id,AZUL_VOICE_PREFIX+JSON.stringify({...voice,storage_key:p.data.key})]);res.status(201).json({message:{...saved.rows[0],type:'voice',...voice}});

}));

app.post('/api/chats/:chatId/read', auth, asyncRoute(async (req, res) => {
  const member=await pool.query('SELECT 1 FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)',[req.params.chatId,req.user.id]);
  if(!member.rowCount)return res.status(404).json({error:'CHAT_NOT_FOUND'});
  await pool.query(`INSERT INTO chat_read_states(chat_id,user_id,last_read_at) VALUES($1,$2,now()) ON CONFLICT(chat_id,user_id) DO UPDATE SET last_read_at=GREATEST(chat_read_states.last_read_at,EXCLUDED.last_read_at)`,[req.params.chatId,req.user.id]);
  res.json({success:true,unreadCount:0});
}));

app.get('/api/chats/:chatId/messages', auth, asyncRoute(async (req, res) => {
  const member = await pool.query('SELECT 1 FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)', [req.params.chatId, req.user.id]);
  if (!member.rowCount) return res.status(404).json({ error: 'CHAT_NOT_FOUND' });
  const result = await pool.query('SELECT id,sender_id,body,created_at FROM (SELECT id,sender_id,body,created_at FROM messages WHERE chat_id=$1 ORDER BY created_at DESC,id DESC LIMIT 500) recent_messages ORDER BY created_at ASC,id ASC', [req.params.chatId]);
  const groupedCalls=new Map();
  for(const row of result.rows)if(row.body.startsWith(AZUL_CALL_PREFIX)){try{const ev=JSON.parse(row.body.slice(AZUL_CALL_PREFIX.length));if(!groupedCalls.has(ev.call_id))groupedCalls.set(ev.call_id,[]);groupedCalls.get(ev.call_id).push({...ev,sender_id:row.sender_id,created_at:row.created_at});}catch{}}
  const messages=result.rows.filter(row=>!row.body.startsWith(AZUL_CALL_PREFIX)).map(row=>{
    if(!row.body.startsWith(AZUL_VOICE_PREFIX))return {...row,type:'text'};
    try{return {...row,body:'',type:'voice',...JSON.parse(row.body.slice(AZUL_VOICE_PREFIX.length))};}catch{return {...row,body:'',type:'voice',audioUrl:'',duration_seconds:0};}
  });
  for(const [callId,events] of groupedCalls){const invite=events.find(e=>e.event_type==='invite');if(!invite)continue;const accepted=events.find(e=>e.event_type==='accept'),ended=events.find(e=>['hangup','reject'].includes(e.event_type));const start=accepted?.created_at||invite.created_at;const savedDuration=Number(ended?.payload?.duration_seconds);const measuredDuration=accepted&&ended?Math.max(0,Math.floor((new Date(ended.created_at)-new Date(start))/1000)):0;const durationSeconds=accepted&&ended&&Number.isFinite(savedDuration)&&savedDuration>=0?savedDuration:measuredDuration;messages.push({id:'call-'+callId,sender_id:invite.sender_id,created_at:invite.created_at,type:'call',call_type:invite.payload?.call_type||'audio',direction:invite.payload?.caller_id===req.user.id?'outgoing':'incoming',status:ended?(ended.event_type==='reject'?'rejected':'ended'):accepted?'active':'missed',duration_seconds:durationSeconds});}
  messages.sort((a,b)=>new Date(a.created_at)-new Date(b.created_at));res.json({messages});
}));

app.post('/api/chats/:chatId/messages', auth, asyncRoute(async (req, res) => {
let azulModerationSchemaPromise=null;
async function ensureAzulModerationSchema(){if(!azulModerationSchemaPromise)azulModerationSchemaPromise=pool.query("CREATE TABLE IF NOT EXISTS chat_moderation_flags(id BIGSERIAL PRIMARY KEY,chat_id UUID NOT NULL REFERENCES chats(id) ON DELETE CASCADE,message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,reason VARCHAR(40) NOT NULL,matched_terms JSONB NOT NULL DEFAULT '[]'::jsonb,status VARCHAR(20) NOT NULL DEFAULT 'pending',created_at TIMESTAMPTZ NOT NULL DEFAULT now(),reviewed_at TIMESTAMPTZ,reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,UNIQUE(message_id,reason))");return azulModerationSchemaPromise;}
const AZUL_MODERATION_TERMS=['sex','sexy','sexual','nude','naked','porn','porno','xxx','erotic','explicit','blowjob','orgasm','masturbat','fuck','dick','penis','vagina','pussy','boobs','breasts','sexe','nudite','baise','bite','chatte','seins','cul','جنس','جنسية','جنسي','اباحي','إباحية','عاري','عارية','تعري','استمناء','قضيب','مهبل','مؤخرة','طيز','زب','كس','نيك','seks','lucah','bogel','telanjang','pornografi','zakar','faraj','payudara','sexo','desnudo','desnuda','pornografía','pene','tetas','culo','çıplak','cinsel','سکس','سکسی','برهنہ','فحش'];
function azulDetectMessage(body){const text=String(body||'').normalize('NFKC').toLowerCase().replace(/[٠-٩]/g,d=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g,d=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[\u064b-\u065f\u0670ـ]/g,'');const hits=AZUL_MODERATION_TERMS.filter(t=>text.includes(t));const chunks=text.match(/[0-9+(). -]{8,26}/g)||[],phones=chunks.filter(x=>{const n=x.replace(/[^0-9]/g,'').length;return n>=8&&n<=15});return {sexual:[...new Set(hits)].slice(0,12),phones:[...new Set(phones)].slice(0,5)}}
async function flagAzulMessage(message){const found=azulDetectMessage(message.body);if(!found.sexual.length&&!found.phones.length)return;await ensureAzulModerationSchema();const entries=[];if(found.sexual.length)entries.push(['sexual_content',found.sexual]);if(found.phones.length)entries.push(['phone_number',found.phones]);for(const [reason,terms] of entries)await pool.query('INSERT INTO chat_moderation_flags(chat_id,message_id,sender_id,reason,matched_terms) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(message_id,reason) DO NOTHING',[message.chat_id,message.id,message.sender_id,reason,JSON.stringify(terms)])}

  const parsed = z.object({ body: z.string().trim().min(1).max(4000) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT' });
  const member = await pool.query('SELECT chat_kind FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)', [req.params.chatId, req.user.id]);
  if (!member.rowCount) return res.status(404).json({ error: 'CHAT_NOT_FOUND' });
  // Sending messages in publisher friend chats is temporarily free.
  const result = await pool.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3) RETURNING id,chat_id,sender_id,body,created_at', [req.params.chatId, req.user.id, parsed.data.body]);
  await flagAzulMessage(result.rows[0]).catch(error=>console.error('AZUL_CHAT_MODERATION_SCAN_FAILED',error.message));
  res.status(201).json({ message: result.rows[0] });
}));


// Cloud-first account state and profile actions.
app.get('/api/me/account-state', auth, asyncRoute(async (req, res) => {
  const r = await pool.query('SELECT visibility, account_state FROM profiles WHERE user_id=$1', [req.user.id]);
  res.json({ accountState: r.rows[0] || { visibility: 'public', account_state: 'active' } });
}));

app.patch('/api/me/account-action', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ action: z.enum(['start_again','hide_profile','take_break','met_partner','resume','delete_account']) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_ACTION' });
  const action = parsed.data.action;
  if (action === 'delete_account') {
    const client = await pool.connect();
    let requestedAt;
    try {
      await client.query('BEGIN');
      const result = await client.query(
        "UPDATE users SET status='deleted',deletion_requested_at=now() WHERE id=$1 AND status='active' RETURNING deletion_requested_at",
        [req.user.id]
      );
      if (!result.rowCount) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'ACCOUNT_NOT_ACTIVE' });
      }
      requestedAt = result.rows[0].deletion_requested_at;
      await client.query("UPDATE profiles SET visibility='private',account_state='paused',updated_at=now() WHERE user_id=$1", [req.user.id]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    const deletionDate = new Date(new Date(requestedAt).getTime() + 14 * 24 * 60 * 60 * 1000);
    return res.json({ success: true, deletionScheduledAt: deletionDate.toISOString(), gracePeriodDays: 14 });
  } else if (action === 'start_again') {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM likes WHERE from_user_id=$1', [req.user.id]);
      await client.query('DELETE FROM profile_actions WHERE actor_id=$1', [req.user.id]);
      await client.query('DELETE FROM compliments WHERE sender_id=$1', [req.user.id]);
      await client.query("UPDATE profiles SET visibility='public',account_state='active',updated_at=now() WHERE user_id=$1", [req.user.id]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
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
  const targetId = req.params.targetId;
  const parsed = z.object({ action: z.enum(['pass','compliment']) }).safeParse(req.body);
  if (!parsed.success || !z.string().uuid().safeParse(targetId).success || targetId === req.user.id)
    return res.status(400).json({ error: 'INVALID_ACTION' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query(`SELECT u.id FROM users u JOIN profiles p ON p.user_id=u.id WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'`,[targetId]);
    if (!target.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'PROFILE_NOT_AVAILABLE'}); }
    const ids = [req.user.id, targetId].sort();
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', ids);
    if (parsed.data.action === 'pass') {
      await client.query('DELETE FROM likes WHERE from_user_id=$1 AND to_user_id=$2', [req.user.id, targetId]);
    }
    await client.query(
      'INSERT INTO profile_actions(actor_id,target_id,action) VALUES($1,$2,$3) ON CONFLICT(actor_id,target_id,action) DO NOTHING',
      [req.user.id, targetId, parsed.data.action]
    );
    await client.query('COMMIT');
    res.status(201).json({ success: true, action: parsed.data.action });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));
app.delete('/api/me/profile-actions/:targetId', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.targetId).success || req.params.targetId === req.user.id)
    return res.status(400).json({ error: 'INVALID_PROFILE_ID' });
  await pool.query("DELETE FROM profile_actions WHERE actor_id=$1 AND target_id=$2 AND action='pass'", [req.user.id, req.params.targetId]);
  res.json({ success: true });
}));
app.delete('/api/me/profile-actions', auth, asyncRoute(async (req, res) => {
  await pool.query("DELETE FROM profile_actions WHERE actor_id=$1 AND action='pass'", [req.user.id]);
  res.json({ success: true });
}));


// Cloud-persisted onboarding settings. The client merges onboardingProfile into
// the existing JSON object before PUT, so unrelated settings remain intact.
app.get('/api/me/settings', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    'SELECT settings FROM user_settings WHERE user_id=$1', [req.user.id]
  );
  const settings = { ...(result.rows[0]?.settings || {}) };
  const expiresAt = settings.azulVipExpiresAt ? new Date(settings.azulVipExpiresAt) : null;
  settings.azulVipActive = settings.azulVipActive === true &&
    (!!expiresAt && Number.isFinite(expiresAt.getTime()) && expiresAt.getTime() > Date.now());
  res.set('Cache-Control','no-store');
  res.json({ settings });
}));

app.put('/api/me/settings', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ settings: z.record(z.string(), z.unknown()) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_SETTINGS' });
  const incoming = { ...parsed.data.settings };
  delete incoming.passcode;
  // Subscription entitlements are server-owned; ordinary profile/settings updates
  // must never extend, create, or revive a paid membership.
  for (const key of ['azulVipActive','azulVipPlanKey','azulVipStartedAt','azulVipExpiresAt']) delete incoming[key];
  const result = await pool.query(
    `INSERT INTO user_settings(user_id, settings, updated_at)
     VALUES($1, $2::jsonb, now())
     ON CONFLICT(user_id) DO UPDATE
       SET settings=(user_settings.settings - 'passcode') || $2::jsonb, updated_at=now()
     RETURNING settings, updated_at`,
    [req.user.id, JSON.stringify(incoming)]
  );
  res.json({ success: true, ...result.rows[0] });
}));

app.post('/api/me/vip-subscription/activate', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ planKey: z.enum(['weekly','monthly','diamond']) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_SUBSCRIPTION_PLAN' });
  const planKey = parsed.data.planKey;
  const result = await pool.query(
    `INSERT INTO user_settings(user_id,settings,updated_at)
     VALUES(
       $1,
       jsonb_build_object(
         'azulVipActive',true,
         'azulVipPlanKey',$2::text,
         'azulVipStartedAt',NOW(),
         'azulVipExpiresAt',CASE
           WHEN $2='weekly' THEN (NOW()+INTERVAL '7 days')::text
           WHEN $2='monthly' THEN (NOW()+INTERVAL '30 days')::text
           WHEN $2='diamond' THEN (NOW()+INTERVAL '1 year')::text
           ELSE NULL
         END
       ),
       NOW()
     )
     ON CONFLICT(user_id) DO UPDATE SET
       settings=(user_settings.settings - 'azulVipActive' - 'azulVipPlanKey' - 'azulVipStartedAt' - 'azulVipExpiresAt')
         || EXCLUDED.settings,
       updated_at=NOW()
     RETURNING settings`,
    [req.user.id,planKey]
  );
  res.set('Cache-Control','no-store');
  res.status(201).json({ success:true, settings:result.rows[0].settings });
}));

// Return stored face coordinates for a public profile photo.
// The URL must already belong to a registered profile_photos row.
app.get('/api/photos/face', auth, asyncRoute(async (req, res) => {
  const photoUrl = String(req.query.url || '');
  if (!photoUrl || photoUrl.length > 2048)
    return res.status(400).json({ error: 'INVALID_PHOTO_URL' });
  const result = await pool.query(
    `SELECT face_x, face_y, face_width, face_height, face_outline, face_detection_status
       FROM profile_photos WHERE public_url=$1 LIMIT 1`,
    [photoUrl]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'PHOTO_NOT_FOUND' });
  const row = result.rows[0];
  const detected = row.face_detection_status === 'detected' &&
    [row.face_x, row.face_y, row.face_width, row.face_height].every(v => v !== null && Number.isFinite(Number(v)));
  res.set('Cache-Control', 'private, max-age=300');
  res.json({
    detected,
    status: row.face_detection_status,
    face: detected ? {
      x: Number(row.face_x), y: Number(row.face_y),
      width: Number(row.face_width), height: Number(row.face_height), outline: row.face_outline || null
    } : null
  });
}));

// List the signed-in user's public profile photos.
app.get('/api/me/photos', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id, public_url AS url, position, is_primary AS "isPrimary",
            content_type AS "contentType", byte_size AS "byteSize", created_at,
            face_x AS "faceX", face_y AS "faceY", face_width AS "faceWidth",
            face_height AS "faceHeight", face_outline AS "faceOutline",
            face_detection_status AS "faceDetectionStatus"
       FROM profile_photos WHERE user_id=$1 ORDER BY position, created_at`,
    [req.user.id]
  );
  res.json({ photos: result.rows });
}));

// Public profile photo upload: browser uploads directly to Spaces, then /complete
// verifies the object before it is added to the user's album.
app.post('/api/me/photos/upload-url', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET || !cdnBase())
    return res.status(503).json({ error: 'PHOTO_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    contentType: z.enum(PHOTO_TYPES),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_IMAGE' });
  const count = await pool.query(
    'SELECT count(*)::int AS n FROM profile_photos WHERE user_id=$1', [req.user.id]
  );
  if (count.rows[0].n >= PHOTO_MAX_COUNT)
    return res.status(409).json({ error: 'PHOTO_LIMIT_REACHED', maxPhotos: PHOTO_MAX_COUNT });
  const ext = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' })[parsed.data.contentType];
  const key = `users/${req.user.id}/${crypto.randomUUID()}.${ext}`;
  // Upload first; /complete applies public-read server-side.
  // The mobile client does not need to send an x-amz-acl header.
  const command = new PutObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: key,
    ContentType: parsed.data.contentType
  });
  const uploadUrl = await getSignedUrl(spaces, command, { expiresIn: 300 });
  res.json({ uploadUrl, publicUrl: `${cdnBase()}/${key}`, key, contentType: parsed.data.contentType, size: parsed.data.size, expiresIn: 300 });
}));

app.post('/api/me/photos/complete', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET || !cdnBase())
    return res.status(503).json({ error: 'PHOTO_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    key: z.string().min(1).max(500),
    contentType: z.enum(PHOTO_TYPES),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success || !parsed.data.key.startsWith(`users/${req.user.id}/`))
    return res.status(400).json({ error: 'INVALID_PHOTO_UPLOAD' });

  const head = await spaces.send(new HeadObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: parsed.data.key
  }));
  if (!head.ContentLength || head.ContentLength !== parsed.data.size ||
      head.ContentLength > PHOTO_MAX_BYTES || head.ContentType !== parsed.data.contentType)
    return res.status(400).json({ error: 'PHOTO_METADATA_MISMATCH' });

  // Keep the uploaded original immutable. Apply conservative, non-generative sharpening
  // to every profile photo; only enlarge images whose long edge is below 2K.
  const displayPhoto = await prepareProfilePhotoForDisplay(parsed.data.key, parsed.data.contentType);
  // Detect on the final display image so face coordinates match what users see.
  const faceResult = await detectFaceForPhotoObject(displayPhoto.objectKey);
  const face = faceResult.face;
  let marriagePhoto = { objectKey: displayPhoto.objectKey, adjusted: false };
  if (faceResult.status === 'detected' && Number.isFinite(faceResult.foreheadTopRatio)) {
    try {
      marriagePhoto = await createMarriageSafePhoto(displayPhoto.objectKey, faceResult.foreheadTopRatio);
    } catch (marriageError) {
      // Marriage-only preprocessing must never block the user's photo upload or registration.
      console.warn('AZUL marriage photo preprocessing failed; keeping original display photo:', marriageError?.message || marriageError);
    }
  }

  // Profile photos are public in the app. Apply the ACL with server credentials,
  // not from the customer's phone. Verification selfies remain private.
  await spaces.send(new PutObjectAclCommand({
    Bucket: process.env.SPACES_BUCKET,
    Key: displayPhoto.objectKey,
    ACL: 'public-read'
  }));
  if (marriagePhoto.adjusted) await spaces.send(new PutObjectAclCommand({ Bucket: process.env.SPACES_BUCKET, Key: marriagePhoto.objectKey, ACL: 'public-read' }));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [req.user.id]);
    const count = await client.query(
      'SELECT count(*)::int AS n FROM profile_photos WHERE user_id=$1', [req.user.id]
    );
    if (count.rows[0].n >= PHOTO_MAX_COUNT) {
      await client.query('ROLLBACK');
      for (const key of new Set([displayPhoto.objectKey, displayPhoto.originalObjectKey || parsed.data.key])) {
        try { await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: key })); }
        catch (cleanupError) { console.error('AZUL rejected photo cleanup failed:', cleanupError); }
      }
      return res.status(409).json({ error: 'PHOTO_LIMIT_REACHED', maxPhotos: PHOTO_MAX_COUNT });
    }
    const position = count.rows[0].n;
    const isPrimary = position === 0;
    if (isPrimary) await client.query(
      'UPDATE profile_photos SET is_primary=false WHERE user_id=$1', [req.user.id]
    );
    const publicUrl = `${cdnBase()}/${displayPhoto.objectKey}`;
    const inserted = await client.query(
      `INSERT INTO profile_photos
         (user_id, object_key, original_object_key, public_url, content_type, byte_size, position, is_primary,
          face_x, face_y, face_width, face_height, face_outline, face_detection_status, face_model, face_detected_at,
          forehead_top_ratio, marriage_object_key, marriage_public_url, marriage_processing_status)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
              CASE WHEN $16 THEN now() ELSE NULL END,$17,$18,$19,$20)
       RETURNING id, public_url AS url, position, is_primary AS "isPrimary",
                 face_x AS "faceX", face_y AS "faceY",
                 face_width AS "faceWidth", face_height AS "faceHeight",
                 face_detection_status AS "faceDetectionStatus", forehead_top_ratio AS "foreheadTopRatio",
                 marriage_public_url AS "marriageUrl", marriage_processing_status AS "marriageProcessingStatus"`,
      [req.user.id, displayPhoto.objectKey, displayPhoto.originalObjectKey, publicUrl, displayPhoto.contentType, displayPhoto.byteSize,
       position, isPrimary, face?.x ?? null, face?.y ?? null,
       face?.width ?? null, face?.height ?? null, face?.outline ? JSON.stringify(face.outline) : null, faceResult.status,
       faceResult.status === 'detected' ? 'mediapipe_face_landmarker' : null,
       faceResult.status === 'detected', faceResult.foreheadTopRatio ?? null, marriagePhoto.objectKey,
       `${cdnBase()}/${marriagePhoto.objectKey}`, marriagePhoto.adjusted ? 'ready' : 'unchanged']
    );
    if (isPrimary) await client.query(
      'UPDATE profiles SET avatar_url=$2, updated_at=now() WHERE user_id=$1',
      [req.user.id, publicUrl]
    );
    await client.query('COMMIT');
    res.status(201).json({ photo: inserted.rows[0], faceDetection: faceResult.status, image: { width: displayPhoto.width, height: displayPhoto.height, format: displayPhoto.format, byteSize: displayPhoto.byteSize, maxEdge: displayPhoto.enhanced ? PHOTO_MAX_EDGE : Math.max(displayPhoto.width, displayPhoto.height), aiUpscaled: false, naturallyEnhanced: displayPhoto.enhanced, originalPreserved: Boolean(displayPhoto.originalObjectKey) } });
  } catch (error) {
    await client.query('ROLLBACK');
    if (displayPhoto.originalObjectKey) {
      try { await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: displayPhoto.objectKey })); }
      catch (cleanupError) { console.error('AZUL failed derivative cleanup:', cleanupError); }
    }
    throw error;
  } finally {
    client.release();
  }
}));

// Change the primary photo using a database transaction and keep profiles.avatar_url in sync.
app.patch('/api/me/photos/:photoId/primary', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.photoId).success)
    return res.status(400).json({ error: 'INVALID_PHOTO_ID' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query(
      'SELECT id, public_url FROM profile_photos WHERE id=$1 AND user_id=$2 FOR UPDATE',
      [req.params.photoId, req.user.id]
    );
    if (!selected.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PHOTO_NOT_FOUND' });
    }
    await client.query('UPDATE profile_photos SET is_primary=false WHERE user_id=$1', [req.user.id]);
    await client.query('UPDATE profile_photos SET is_primary=true WHERE id=$1 AND user_id=$2', [req.params.photoId, req.user.id]);
    await client.query(
      'UPDATE profiles SET avatar_url=$2, updated_at=now() WHERE user_id=$1',
      [req.user.id, selected.rows[0].public_url]
    );
    await client.query('COMMIT');
    res.json({ success: true, photoId: req.params.photoId, avatarUrl: selected.rows[0].public_url });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}));

// Delete only a photo owned by the signed-in user; promote the next photo if needed.
app.delete('/api/me/photos/:photoId', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.photoId).success)
    return res.status(400).json({ error: 'INVALID_PHOTO_ID' });
  const client = await pool.connect();
  let removed;
  let nextPrimary;
  try {
    await client.query('BEGIN');
    const found = await client.query(
      'SELECT id, object_key, original_object_key, is_primary FROM profile_photos WHERE id=$1 AND user_id=$2 FOR UPDATE',
      [req.params.photoId, req.user.id]
    );
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PHOTO_NOT_FOUND' });
    }
    removed = found.rows[0];
    await client.query('DELETE FROM profile_photos WHERE id=$1 AND user_id=$2', [req.params.photoId, req.user.id]);
    const remaining = await client.query(
      'SELECT id, object_key, public_url FROM profile_photos WHERE user_id=$1 ORDER BY position, created_at FOR UPDATE',
      [req.user.id]
    );
    if (removed.is_primary && remaining.rowCount) {
      nextPrimary = remaining.rows[0];
      await client.query('UPDATE profile_photos SET is_primary=false WHERE user_id=$1', [req.user.id]);
      await client.query('UPDATE profile_photos SET is_primary=true, position=0 WHERE id=$1', [nextPrimary.id]);
      await client.query('UPDATE profiles SET avatar_url=$2, updated_at=now() WHERE user_id=$1', [req.user.id, nextPrimary.public_url]);
    } else if (removed.is_primary) {
      await client.query('UPDATE profiles SET avatar_url=NULL, updated_at=now() WHERE user_id=$1', [req.user.id]);
    }
    // Compact positions without changing image bytes or quality.
    await client.query(
      `WITH ordered AS (SELECT id, row_number() OVER (ORDER BY is_primary DESC, position, created_at)-1 AS new_position
                        FROM profile_photos WHERE user_id=$1)
       UPDATE profile_photos p SET position=ordered.new_position FROM ordered WHERE p.id=ordered.id`,
      [req.user.id]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
  if (spaces && process.env.SPACES_BUCKET && removed?.object_key) {
    for (const key of new Set([removed.object_key, removed.original_object_key].filter(Boolean))) {
      try { await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: key })); }
      catch (error) { console.error('AZUL photo object cleanup failed:', error); }
    }
  }
  res.json({ success: true, deletedPhotoId: req.params.photoId, primaryPhoto: nextPrimary ? { id: nextPrimary.id, url: nextPrimary.public_url } : null });
}));

// Private selfie verification upload. The object is deliberately NOT public-read
// and no CDN/public URL is returned to the app.
app.post('/api/me/verification/selfie-upload-url', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET)
    return res.status(503).json({ error: 'VERIFICATION_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    contentType: z.enum(PHOTO_TYPES),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_SELFIE' });
  const ext = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' })[parsed.data.contentType];
  const key = `verification/${req.user.id}/${crypto.randomUUID()}.${ext}`;
  const uploadUrl = await getSignedUrl(spaces, new PutObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: key, ContentType: parsed.data.contentType
  }), { expiresIn: 300 });
  res.json({ uploadUrl, key, contentType: parsed.data.contentType, size: parsed.data.size, expiresIn: 300 });
}));

app.post('/api/me/verification/selfie-complete', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET)
    return res.status(503).json({ error: 'VERIFICATION_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    key: z.string().min(1).max(500),
    contentType: z.enum(PHOTO_TYPES),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success || !parsed.data.key.startsWith(`verification/${req.user.id}/`))
    return res.status(400).json({ error: 'INVALID_SELFIE_UPLOAD' });

  const head = await spaces.send(new HeadObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: parsed.data.key
  }));
  if (!head.ContentLength || head.ContentLength !== parsed.data.size ||
      head.ContentLength > PHOTO_MAX_BYTES || head.ContentType !== parsed.data.contentType)
    return res.status(400).json({ error: 'SELFIE_METADATA_MISMATCH' });

  await pool.query(
    `INSERT INTO verification_submissions
       (user_id, selfie_object_key, content_type, byte_size, status, submitted_at, reviewed_at, updated_at)
     VALUES($1,$2,$3,$4,'pending',now(),NULL,now())
     ON CONFLICT(user_id) DO UPDATE SET
       selfie_object_key=EXCLUDED.selfie_object_key,
       content_type=EXCLUDED.content_type,
       byte_size=EXCLUDED.byte_size,
       status='pending', submitted_at=now(), reviewed_at=NULL, updated_at=now()`,
    [req.user.id, parsed.data.key, head.ContentType, head.ContentLength]
  );
  res.status(201).json({ success: true, status: 'pending' });
}));

app.use((err, _req, res, _next) => {
  console.error(err);
  if (err && err.message === 'Origin not allowed') return res.status(403).json({ error: 'CORS_ORIGIN_NOT_ALLOWED' });
  res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
});
async function repairExistingProfilePhotoPermissions() {
  if (!spaces || !process.env.SPACES_BUCKET) return;
  const result = await pool.query('SELECT object_key FROM profile_photos ORDER BY created_at');
  let repaired = 0;
  for (const row of result.rows) {
    try {
      await spaces.send(new PutObjectAclCommand({
        Bucket: process.env.SPACES_BUCKET,
        Key: row.object_key,
        ACL: 'public-read'
      }));
      repaired++;
    } catch (error) {
      // Do not prevent the API from starting if an old object cannot be updated.
      console.error('Could not make profile photo public:', row.object_key, error.name, error.message);
    }
  }
  console.log(`Profile photo permissions checked: ${repaired}/${result.rows.length}`);
}

ensureOnboardingTables()
  .then(async () => {
    await purgeExpiredAzulAccounts();
    await purgeExpiredIncompleteRegistrations();
    const incompleteSweep=setInterval(()=>purgeExpiredIncompleteRegistrations().catch(error=>
      console.error('AZUL incomplete registration sweep failed:',error.message)
    ),5*60*1000);
    incompleteSweep.unref?.();
    const deletionSweep=setInterval(()=>purgeExpiredAzulAccounts().catch(error=>
      console.error('AZUL account deletion sweep failed:',error.message)
    ),60*60*1000);
    deletionSweep.unref?.();
    app.listen(port, () => {
      console.log(`AZUL API listening on ${port}`);
      repairExistingProfilePhotoPermissions().catch(error =>
        console.error('Profile photo permission repair failed:', error.message)
      );
      // Existing profiles are scanned gradually after the API is online.
      const legacyFaceSweep = setInterval(backfillLegacyProfilePhotoFaces, 30000);
      legacyFaceSweep.unref?.();
      backfillLegacyProfilePhotoFaces().catch(error =>
        console.error('Initial legacy face scan failed:', error.message)
      );
    });
  })
  .catch(error => { console.error('AZUL database initialization failed:', error); process.exit(1); });
, '', 'i') AS full_name,u.email,u.age,u.gender,u.country,p.city,p.bio,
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
 const d={...p.data,fullName:p.data.fullName.normalize('NFKC').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g,'').replace(/[\s\p{Pd}\u2212\uFE58\uFE63\uFF0D]+(?:what|apa)(?:[\s\p{P}]*\d{1,3})?[\s\p{P}]*$/iu,'').replace(/\s+/g,' ').trim()},c=await pool.connect();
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
// Provision GeoNames data automatically when a fresh server has no local directory files.
const AZUL_GEO_DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data');
async function ensureAzulGeoData() {
  const countryFile = path.join(AZUL_GEO_DATA_DIR, 'countryInfo.txt');
  const cityFile = path.join(AZUL_GEO_DATA_DIR, 'cities500.txt');
  if (existsSync(countryFile) && existsSync(cityFile)) return;
  try {
    mkdirSync(AZUL_GEO_DATA_DIR, { recursive: true });
    const fetchText = async (url) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error('GeoNames download failed: ' + response.status);
      return Buffer.from(await response.arrayBuffer());
    };
    if (!existsSync(countryFile)) {
      const data = await fetchText('https://download.geonames.org/export/dump/countryInfo.txt');
      writeFileSync(countryFile, data);
    }
    if (!existsSync(cityFile)) {
      const archivePath = path.join(AZUL_GEO_DATA_DIR, 'cities500.zip');
      const archive = await fetchText('https://download.geonames.org/export/dump/cities500.zip');
      writeFileSync(archivePath, archive);
      execFileSync('python3', ['-c',
        "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); z.extract('cities500.txt', sys.argv[2])",
        archivePath, AZUL_GEO_DATA_DIR
      ], { stdio: 'pipe' });
    }
  } catch (error) {
    console.error('AZUL city directory auto-provision failed:', error.message);
  }
}
await ensureAzulGeoData();
const azulCountryCodes = new Map();
const normalizeAzulCountry = (value) => String(value || '')
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/gi, ' ')
  .trim()
  .toLocaleLowerCase();
const addAzulCountryAlias = (alias, code) => {
  const exact = String(alias || '').trim().toLocaleLowerCase();
  const normalized = normalizeAzulCountry(alias);
  if (exact) azulCountryCodes.set(exact, code);
  if (normalized) azulCountryCodes.set(normalized, code);
};
try {
  const countryInfo = readFileSync(path.join(AZUL_GEO_DATA_DIR, 'countryInfo.txt'), 'utf8');
  for (const line of countryInfo.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const cols = line.split('\t');
    const code = (cols[0] || '').trim().toUpperCase();
    const iso3 = (cols[1] || '').trim().toUpperCase();
    if (!code) continue;
    // GeoNames countryInfo: ISO2, ISO3 and English country name.
    addAzulCountryAlias(code, code);
    if (iso3) addAzulCountryAlias(iso3, code);
    addAzulCountryAlias(cols[4], code);
  }
} catch (error) { console.error('AZUL city directory country metadata unavailable:', error.message); }
// Match the exact English labels used by the AZUL onboarding country picker.
const azulCountryAliases = [
  ['Iran, Islamic Republic of', 'IR'],
  ['Holy See (Vatican City State)', 'VA'],
  ['Congo, The Democratic Republic of the', 'CD'],
  ['Brunei Darussalam', 'BN'],
  ['Bolivia, Plurinational State of', 'BO'],
  ['Taiwan, Province of China', 'TW'],
  ['Tanzania, United Republic of', 'TZ'],
  ['Russian Federation', 'RU'],
  ["Côte d'Ivoire", 'CI'],
  ['Syrian Arab Republic', 'SY'],
  ['Palestine, State of', 'PS'],
  ['Venezuela, Bolivarian Republic of', 'VE'],
  ['Viet Nam', 'VN'],
  ['Korea, Republic of', 'KR'],
  ["Korea, Democratic People's Republic of", 'KP'],
  ["Lao People's Democratic Republic", 'LA'],
  ['Moldova, Republic of', 'MD'],
  ['Micronesia, Federated States of', 'FM'],
  ['Macao', 'MO'],
  ['Curaçao', 'CW'],
  ['Åland Islands', 'AX'],
  ['Czechia', 'CZ'],
  ['Türkiye', 'TR'],
  ['Cabo Verde', 'CV'],
  ['North Macedonia', 'MK'],
  ['Bonaire, Sint Eustatius and Saba', 'BQ'],
  ['Western Sahara', 'EH'],
  ['French Southern Territories', 'TF'],
  ['British Indian Ocean Territory', 'IO'],
  ['United States Minor Outlying Islands', 'UM'],
  ['Falkland Islands (Malvinas)', 'FK'],
  ['Virgin Islands, U.S.', 'VI'],
  ['Virgin Islands, British', 'VG'],
  ['South Georgia and the South Sandwich Islands', 'GS'],
  ['Saint Martin (French part)', 'MF'],
  ['Sint Maarten (Dutch part)', 'SX'],
  ['Saint Barthélemy', 'BL'],
  ['Saint Pierre and Miquelon', 'PM'],
  ['Saint Helena, Ascension and Tristan da Cunha', 'SH'],
  ['Réunion', 'RE'],
  ['French Polynesia', 'PF'],
  ['Guadeloupe', 'GP'],
  ['French Guiana', 'GF'],
  ['New Caledonia', 'NC'],
  ['Wallis and Futuna', 'WF'],
  ['Cocos (Keeling) Islands', 'CC'],
  ['Christmas Island', 'CX'],
  ['Norfolk Island', 'NF'],
  ['Heard Island and McDonald Islands', 'HM'],
  ['Bouvet Island', 'BV'],
  ['Svalbard and Jan Mayen', 'SJ'],
  ['Jersey', 'JE'],
  ['Guernsey', 'GG'],
  ['Isle of Man', 'IM'],
  ['Puerto Rico', 'PR'],
  ['Guam', 'GU'],
  ['American Samoa', 'AS'],
  ['Northern Mariana Islands', 'MP'],
  ['Cook Islands', 'CK'],
  ['Tokelau', 'TK'],
  ['Niue', 'NU'],
  ['Pitcairn', 'PN'],
  ['Turks and Caicos Islands', 'TC'],
  ['Cayman Islands', 'KY'],
  ['Bermuda', 'BM'],
  ['Gibraltar', 'GI'],
  ['Faroe Islands', 'FO'],
  ['Greenland', 'GL'],
  ['Aruba', 'AW'],
  ['Anguilla', 'AI'],
  ['Congo', 'CG'],
  ['Palestine', 'PS'],
  ['Turkiye', 'TR'],
  ['DR Congo', 'CD'],
  ['Democratic Republic of the Congo', 'CD']
];
for (const [alias, code] of azulCountryAliases) addAzulCountryAlias(alias, code);

const azulCitiesByCountry = new Map();
try {
  const cityRows = readFileSync(path.join(AZUL_GEO_DATA_DIR, 'cities500.txt'), 'utf8');
  for (const line of cityRows.split(/\r?\n/)) {
    if (!line) continue;
    const cols = line.split('\t');
    const code = (cols[8] || '').trim().toUpperCase();
    const name = (cols[1] || '').trim();
    const ascii = (cols[2] || '').trim();
    if (!code || !name || cols[6] !== 'P') continue;
    if (!azulCitiesByCountry.has(code)) azulCitiesByCountry.set(code, new Map());
    const names = azulCitiesByCountry.get(code);
    // Prefer GeoNames ASCII names so the onboarding city picker is English-only.
    const displayName = ascii || name;
    names.set(displayName.toLocaleLowerCase(), displayName);
  }
} catch (error) { console.error('AZUL city directory data unavailable:', error.message); }
app.get('/api/public/cities', (req, res) => {
  const countryInput = String(req.query.country || '').trim();
  const country = countryInput.toLocaleLowerCase();
  const normalizedCountry = normalizeAzulCountry(countryInput);
  const query = String(req.query.q || '').trim().toLocaleLowerCase();
  if (!countryInput || countryInput.length > 100 || query.length > 100) return res.status(400).json({ error: 'COUNTRY_REQUIRED' });
  const code = azulCountryCodes.get(country) || azulCountryCodes.get(normalizedCountry);
  const names = code ? azulCitiesByCountry.get(code) : null;
  if (!names) return res.json({ cities: [], total: 0, country: countryInput, countryCode: code || null });
  const cities = [...names.values()].filter(name => !query || name.toLocaleLowerCase().includes(query)).sort((a, b) => a.localeCompare(b, 'en'));
  res.set('Cache-Control', 'public, max-age=86400');
  res.json({ cities: cities.slice(0, 2000), total: cities.length, country: countryInput, countryCode: code });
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
      await client.query('DELETE FROM users WHERE id=$1 AND registration_completed=FALSE', [existing.rows[0].id]);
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
    `SELECT u.age,u.gender,u.country,p.city,us.settings->'onboardingProfile' AS onboarding,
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
    `UPDATE users
        SET country=COALESCE(NULLIF(BTRIM($2::text),''),country),
            registration_completed=TRUE,
            registration_started_at=NULL
      WHERE id=$1 AND status='active'
      RETURNING id,full_name,email,age,gender,country,created_at`,
    [req.user.id, typeof ob.country === 'string' ? ob.country.trim() : '']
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
  const r = await pool.query(
    `SELECT COALESCE((settings->>'azulVipActive')::boolean,false)
       AND (NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL
             AND (settings->>'azulVipExpiresAt')::timestamptz > NOW())
       ) AS active
       FROM user_settings WHERE user_id=$1`,
    [req.user.id]
  );
  res.set('Cache-Control','no-store');
  res.json({ vipActive: !!r.rows[0]?.active, source: 'server_expiring_entitlement' });
}));

app.get('/api/me', auth, asyncRoute(async (req, res) => {
  // Resolve the avatar from the canonical primary album photo first. This keeps
  // the profile header on the same exact display image across every UI language,
  // even if an older profiles.avatar_url value was left stale.
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.email,u.age,u.gender,u.country,p.bio,
            COALESCE(primary_photo.public_url,p.avatar_url,'') AS avatar_url,
            p.city,p.verified,
            COALESCE(us.settings->'onboardingProfile','{}'::jsonb) AS onboarding_profile
       FROM users u
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN user_settings us ON us.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT pp.public_url
           FROM profile_photos pp
          WHERE pp.user_id=u.id
          ORDER BY pp.is_primary DESC,pp.position,pp.created_at
          LIMIT 1
       ) primary_photo ON TRUE
      WHERE u.id=$1`,
    [req.user.id]
  );
  res.set('Cache-Control','no-store, no-cache, must-revalidate');
  res.json({ user: result.rows[0] });
}));

// Boost activation is stored in PostgreSQL so it survives app restarts and devices.
// Update the account's login email from authenticated settings.
app.patch('/api/me/email', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    email: z.string().trim().email().max(254).transform(value => value.toLowerCase())
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_EMAIL' });
  const email = parsed.data.email;
  const result = await pool.query(
    'UPDATE users SET email=$2 WHERE id=$1 RETURNING id,full_name,email',
    [req.user.id, email]
  ).catch(error => {
    if (error.code === '23505') return { duplicateEmail: true };
    throw error;
  });
  if (result?.duplicateEmail) return res.status(409).json({ error: 'EMAIL_ALREADY_REGISTERED' });
  if (!result.rowCount) return res.status(404).json({ error: 'ACCOUNT_NOT_FOUND' });
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, user: result.rows[0], token: tokenFor(result.rows[0]) });
}));

async function azulGetBoostQuota(db, userId) {
  const account = await db.query(
    `SELECT
       (COALESCE((settings->>'azulVipActive')::boolean,false)
         AND (NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL AND (settings->>'azulVipExpiresAt')::timestamptz > NOW())) AS vip_active,
       LOWER(COALESCE(settings->>'azulVipPlanKey',settings->>'azulVipPlan',
         settings->>'azulSubscriptionPlan',settings->>'subscriptionPlan',
         settings->>'membershipPlan','')) AS plan_key
     FROM user_settings WHERE user_id=$1`,
    [userId]
  );
  const vipActive = !!account.rows[0]?.vip_active;
  const planKey = String(account.rows[0]?.plan_key || '').trim();
  const diamond = vipActive && /diamond|unlimited|masi|ماسي/.test(planKey);
  const limit = diamond ? 5 : (vipActive ? 3 : 2);
  const usage = await db.query(
    vipActive
      ? `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
           FROM profile_boost_uses WHERE user_id=$1 AND created_at >= NOW() - INTERVAL '24 hours'`
      : `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
           FROM profile_boost_uses WHERE user_id=$1`,
    [userId]
  );
  const used = Number(usage.rows[0]?.used || 0);
  const oldestAt = usage.rows[0]?.oldest_at || null;
  const resetAt = vipActive
    ? (oldestAt ? new Date(new Date(oldestAt).getTime() + 24*60*60*1000).toISOString() : null)
    : null;
  return { limit, used, remaining: Math.max(0,limit-used), plan: diamond ? 'diamond' : (vipActive ? (planKey || 'vip') : 'free'), resetAt };
}

app.get('/api/me/boost', auth, asyncRoute(async (req, res) => {
  const [r, quota] = await Promise.all([
    pool.query('SELECT boost_until FROM profiles WHERE user_id=$1',[req.user.id]),
    azulGetBoostQuota(pool,req.user.id)
  ]);
  const until = r.rows[0]?.boost_until || null;
  res.set('Cache-Control','no-store');
  res.json({ boostUntil: until, active: !!until && new Date(until).getTime() > Date.now(), boostQuota: quota });
}));

app.post('/api/me/boost', auth, asyncRoute(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[req.user.id,'azul_profile_boost_quota']);
    const current = await client.query('SELECT boost_until FROM profiles WHERE user_id=$1 FOR UPDATE',[req.user.id]);
    if (!current.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PROFILE_NOT_FOUND' });
    }
    const currentUntil = current.rows[0]?.boost_until;
    if (currentUntil && new Date(currentUntil).getTime() > Date.now()) {
      const quota = await azulGetBoostQuota(client,req.user.id);
      await client.query('COMMIT');
      return res.status(200).json({ success:true, boostUntil:currentUntil, durationSeconds:1800, boostQuota:quota, alreadyActive:true });
    }
    const quotaBefore = await azulGetBoostQuota(client,req.user.id);
    if (quotaBefore.remaining <= 0) {
      await client.query('ROLLBACK');
      return res.status(429).json({ error:'BOOST_LIMIT_REACHED', boostQuota:quotaBefore });
    }
    await client.query('INSERT INTO profile_boost_uses(user_id) VALUES($1)',[req.user.id]);
    const updated = await client.query(
      `UPDATE profiles SET boost_until=now() + interval '30 minutes',updated_at=now()
       WHERE user_id=$1 RETURNING boost_until`,
      [req.user.id]
    );
    const boostQuota = await azulGetBoostQuota(client,req.user.id);
    await client.query('COMMIT');
    res.status(201).json({ success:true, boostUntil:updated.rows[0].boost_until, durationSeconds:1800, boostQuota });
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>{});
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/me/profile-visits/:profileId', auth, asyncRoute(async (req, res) => {
  const visitorId = req.user.id;
  const profileId = String(req.params.profileId || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(profileId)) {
    return res.status(400).json({ error: 'INVALID_PROFILE_ID' });
  }
  if (profileId === visitorId) return res.status(204).end();
  const target = await pool.query(
    `SELECT u.id
       FROM users u JOIN profiles p ON p.user_id=u.id
      WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE
        AND p.visibility='public' AND p.account_state='active'
        AND NOT (LOWER(COALESCE(u.email,'')) = ANY($2::text[]))
        AND NOT EXISTS (
          SELECT 1 FROM user_blocks b
          WHERE (b.blocker_id=$3 AND b.blocked_id=u.id)
             OR (b.blocker_id=u.id AND b.blocked_id=$3)
        )
        AND NOT EXISTS (
          SELECT 1 FROM verification_submissions pending_v
          WHERE pending_v.user_id=u.id AND pending_v.status='pending'
        )`,
    [profileId, Array.from(azulAdminEmails), visitorId]
  );
  if (!target.rowCount) return res.status(404).json({ error: 'PROFILE_NOT_FOUND' });
  await pool.query(
    `INSERT INTO profile_visits(visitor_id,profile_owner_id,last_visited_at,visit_count)
     VALUES($1,$2,now(),1)
     ON CONFLICT(visitor_id,profile_owner_id) DO UPDATE
       SET last_visited_at=now(),visit_count=profile_visits.visit_count+1`,
    [visitorId, profileId]
  );
  res.status(201).json({ success: true });
}));

app.get('/api/me/profile-visitors', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.age,u.gender,u.country,
            p.bio,p.city,p.avatar_url,p.verified,
            v.last_visited_at AS visited_at,v.visit_count,
            COALESCE(photo_data.photos,'[]'::jsonb) AS photos
       FROM profile_visits v
       JOIN users u ON u.id=v.visitor_id
       JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos
           FROM profile_photos pp WHERE pp.user_id=u.id
       ) photo_data ON TRUE
      WHERE v.profile_owner_id=$1
        AND u.status='active' AND u.registration_completed=TRUE
        AND p.visibility='public' AND p.account_state='active'
        AND NOT EXISTS (
          SELECT 1 FROM user_blocks b
          WHERE (b.blocker_id=$1 AND b.blocked_id=u.id)
             OR (b.blocker_id=u.id AND b.blocked_id=$1)
        )
        AND NOT EXISTS (
          SELECT 1 FROM verification_submissions pending_v
          WHERE pending_v.user_id=u.id AND pending_v.status='pending'
        )
      ORDER BY v.last_visited_at DESC
      LIMIT 100`,
    [req.user.id]
  );
  res.set('Cache-Control','no-store, no-cache, must-revalidate');
  res.json({ visitors: result.rows });
}));

app.get('/api/profiles/:profileId', auth, asyncRoute(async (req, res) => {
  const r = await pool.query(
    `SELECT u.id,regexp_replace(BTRIM(u.full_name), '[[:space:]]*[-‐‑‒–—―﹘﹣－][[:space:]]*(what|apa)[[:space:]]*[?]?([[:space:]]+[0-9]{1,3})?[[:space:]]*$', '', 'i') AS full_name,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified,
       COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile,
       COALESCE(
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'job'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'work'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'job'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'work'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'job'),''),
         NULLIF(BTRIM(us.settings->>'profession'),''),
         NULLIF(BTRIM(us.settings->>'occupation'),''),
         NULLIF(BTRIM(us.settings->>'job'),''),
         NULLIF(BTRIM(us.settings->>'work'),'')
       ) AS profession,
       COALESCE(photo_data.photos,'[]'::jsonb) AS photos
     FROM users u JOIN profiles p ON p.user_id=u.id
     LEFT JOIN user_settings us ON us.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos
       FROM profile_photos pp WHERE pp.user_id=u.id
     ) photo_data ON TRUE
     WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'
       AND NOT (LOWER(COALESCE(u.email,'')) = ANY($2::text[]))
       AND NOT EXISTS(SELECT 1 FROM verification_submissions pending_v WHERE pending_v.user_id=u.id AND pending_v.status='pending')`,
    [req.params.profileId, Array.from(azulAdminEmails)]
  );
  if (!r.rowCount) return res.status(404).json({error:'PROFILE_NOT_FOUND'});
  res.json({profile:r.rows[0]});
}));


// Resolve a member's registered city to its city-centre coordinates.
// Only city + country are sent to the geocoding service; no user/device GPS is used.
const azulCityGeoCache = new Map();
function azulLocationText(value) {
  return String(value ?? '').trim().replace(/\\s+/g, ' ');
}
const AZUL_MY_STATE_CENTRES = {johor:{latitude:1.4927,longitude:103.7414},kedah:{latitude:6.1248,longitude:100.3678},kelantan:{latitude:6.1254,longitude:102.2386},melaka:{latitude:2.1896,longitude:102.2501},'negeri sembilan':{latitude:2.7297,longitude:101.9381},pahang:{latitude:3.8077,longitude:103.3260},penang:{latitude:5.4141,longitude:100.3288},'pulau pinang':{latitude:5.4141,longitude:100.3288},perak:{latitude:4.5975,longitude:101.0901},perlis:{latitude:6.4414,longitude:100.1986},sabah:{latitude:5.9804,longitude:116.0735},sarawak:{latitude:1.5533,longitude:110.3592},selangor:{latitude:3.0733,longitude:101.5185},terengganu:{latitude:5.3302,longitude:103.1408},'kuala lumpur':{latitude:3.1390,longitude:101.6869},putrajaya:{latitude:2.9264,longitude:101.6964},labuan:{latitude:5.2767,longitude:115.2417}};
const AZUL_MY_CITY_TO_STATE = {'kuala lumpur':'kuala lumpur',kl:'kuala lumpur',ampang:'selangor',banting:'selangor','shah alam':'selangor','petaling jaya':'selangor','subang jaya':'selangor',klang:'selangor',kajang:'selangor',cyberjaya:'selangor',kuantan:'pahang',temerloh:'pahang',bentong:'pahang','johor bahru':'johor','batu pahat':'johor',muar:'johor',kulai:'johor','alor setar':'kedah','sungai petani':'kedah',kulim:'kedah','kota bharu':'kelantan','kuala terengganu':'terengganu',kemaman:'terengganu',seremban:'negeri sembilan','port dickson':'negeri sembilan','george town':'penang',butterworth:'penang','bukit mertajam':'penang',ipoh:'perak',taiping:'perak,',manjung:'perak',kangar:'perlis','kota kinabalu':'sabah',sandakan:'sabah',tawau:'sabah',kuching:'sarawak',miri:'sarawak',sibu:'sarawak'};
function azulProfileCityCountry(row) {
  const onboarding = row?.onboarding_profile && typeof row.onboarding_profile === 'object' ? row.onboarding_profile : {};
  const country = azulLocationText(row?.country || onboarding.countryName || onboarding.country_name || onboarding.country || onboarding.nationality);
  // AZUL registration stores the selected administrative division in profiles.city.
  // Treat that canonical column as the registered state/province, not as a town.
  const state = azulLocationText(row?.state || onboarding.state || onboarding.stateName || onboarding.state_name || onboarding.province || onboarding.provinceName || onboarding.region || row?.city);
  const city = azulLocationText(onboarding.cityName || onboarding.city_name || onboarding.location || row?.city || onboarding.city);
  return { city, state, country };
}
async function azulGeocodeRegisteredState(state, country, countryCode = null) {
  const cleanState = azulLocationText(state), cleanCountry = azulLocationText(country);
  if (!cleanState || !cleanCountry) return null;
  const cacheKey = 'state|' + cleanState.toLocaleLowerCase() + '|' + (countryCode || cleanCountry).toLocaleLowerCase();
  const cached = azulCityGeoCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const norm = value => String(value || '').normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const target = norm(cleanState), wantedCountry = norm(cleanCountry), wantedCode = String(countryCode || '').toLowerCase();
  const stateAliases = { 'bavaria':'bayern', 'munich':'bayern', 'sao paulo':'sao paulo', 'riyadh province':'riyadh', 'province of riyadh':'riyadh' };
  const targets = new Set([target, norm(stateAliases[target] || '')].filter(Boolean));
  let value = null;
  try {
    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.search = new URLSearchParams({ q: cleanState + ', ' + cleanCountry, format: 'jsonv2', limit: '20', addressdetails: '1' }).toString();
    const response = await fetch(url, {
      headers: { 'Accept': 'application/json', 'User-Agent': 'AZUL-app/1.0 (state-to-state distance)' },
      signal: AbortSignal.timeout(10000)
    });
    if (response.ok) {
      const results = await response.json();
      const matches = (Array.isArray(results) ? results : []).filter(item => {
        const address = item.address || {};
        const cc = String(address.country_code || '').toLowerCase();
        const countryMatch = wantedCode ? cc === wantedCode :
          (norm(address.country) === wantedCountry || norm(item.display_name).includes(wantedCountry));
        const adminNames = [item.name, address.state, address.province, address.region, address.state_district, address.county].map(norm).filter(Boolean);
        const adminCode = String(address['ISO3166-2-lvl4'] || address['ISO3166-2-lvl3'] || '').toUpperCase();
        const stateMatch = adminNames.some(name => targets.has(name)) || (!!wantedAdminCode && adminCode === wantedAdminCode);
        return countryMatch && stateMatch && item.lat && item.lon;
      });
      // Prefer a result explicitly tagged as an administrative boundary.
      const selected = matches.find(item => item.type === 'administrative') || matches[0] || null;
      if (selected) value = { latitude:Number(selected.lat), longitude:Number(selected.lon) };
    }
  } catch (error) {
    console.warn('AZUL administrative boundary lookup failed:', cleanState, cleanCountry, error?.message || error);
  }
  if (!value) {
    const params = new URLSearchParams({ name: cleanState, count: '30', language: 'en', format: 'json' });
    const response = await fetch('https://geocoding-api.open-meteo.com/v1/search?' + params.toString(), {
      headers: { 'Accept': 'application/json', 'User-Agent': 'AZUL-app/1.0 (registered-state distance)' },
      signal: AbortSignal.timeout(8000)
    });
    if (response.ok) {
      const payload = await response.json();
      const results = Array.isArray(payload?.results) ? payload.results : [];
      const matches = results.filter(item => {
        const cc = String(item.country_code || '').toLowerCase();
        const countryMatch = wantedCode ? cc === wantedCode :
          (norm(item.country) === wantedCountry || norm(item.country).includes(wantedCountry));
        const names = [item.name,item.admin1,item.admin2].map(norm);
        return countryMatch && names.some(name => targets.has(name));
      });
      const selected = matches.find(item => item.feature_code === 'ADM1') || matches[0] || null;
      if (selected && Number.isFinite(Number(selected.latitude)) && Number.isFinite(Number(selected.longitude)))
        value = { latitude:Number(selected.latitude), longitude:Number(selected.longitude) };
    }
  }
  azulCityGeoCache.set(cacheKey,{value,expiresAt:Date.now()+(value?30:1)*24*60*60*1000});
  return value;
}
async function azulGeocodeRegisteredCity(city, country) {
  const cleanCity = azulLocationText(city), cleanCountry = azulLocationText(country);
  if (!cleanCity || !cleanCountry) return null;
  const cacheKey = (cleanCity + '|' + cleanCountry).toLocaleLowerCase();
  const cached = azulCityGeoCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  if(cleanCountry.toLowerCase()==='malaysia') { const key=AZUL_MY_STATE_CENTRES[cleanCity.toLowerCase()]?cleanCity.toLowerCase():AZUL_MY_CITY_TO_STATE[cleanCity.toLowerCase()]; if(key&&AZUL_MY_STATE_CENTRES[key]) { const value=AZUL_MY_STATE_CENTRES[key]; azulCityGeoCache.set(cacheKey,{value,expiresAt:Date.now()+30*24*60*60*1000}); return value; } }
  const params = new URLSearchParams({ name: cleanCity, count: '10', language: 'en', format: 'json' });
  const response = await fetch('https://geocoding-api.open-meteo.com/v1/search?' + params.toString(), {
    headers: { 'Accept': 'application/json', 'User-Agent': 'AZUL-app/1.0 (registered-city distance)' },
    signal: AbortSignal.timeout(7000)
  });
  if (!response.ok) throw new Error('CITY_GEOCODING_UNAVAILABLE');
  const payload = await response.json();
  const results = Array.isArray(payload?.results) ? payload.results : [];
  const norm = value => String(value || '').normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const wantedCountry = norm(cleanCountry);
  const wantedCode = /^[a-z]{2}$/i.test(cleanCountry) ? cleanCountry.toUpperCase() : '';
  const match = results.find(item =>
    (wantedCode && String(item.country_code || '').toUpperCase() === wantedCode) ||
    norm(item.country) === wantedCountry ||
    norm(item.country).includes(wantedCountry) ||
    wantedCountry.includes(norm(item.country))
  );
  const selected = match || (results.length === 1 ? results[0] : null);
  const value = selected && Number.isFinite(Number(selected.latitude)) && Number.isFinite(Number(selected.longitude))
    ? { latitude: Number(selected.latitude), longitude: Number(selected.longitude) } : null;
  azulCityGeoCache.set(cacheKey, { value, expiresAt: Date.now() + (value ? 7 : 1) * 24 * 60 * 60 * 1000 });
  return value;
}
async function azulEnsureRegisteredCityCoordinates(row) {
  const { city, state, country } = azulProfileCityCountry(row);
  if ((!state && !city) || !country) {
    await pool.query("UPDATE profiles SET latitude=NULL,longitude=NULL,location_source='registration_city_v2',location_updated_at=NULL WHERE user_id=$1 AND location_source IS DISTINCT FROM 'registration_city'",[row.id]);
    return null;
  }
  let coords = null;
  if (state) {
    try { coords = await azulGeocodeRegisteredState(state,country,azulResolveCountryCode(country)); }
    catch (error) { console.warn('AZUL registered-state geocoding failed:',state,country,error?.message||error); }
  }
  if (!coords && row.location_source === 'registration_city' &&
      Number.isFinite(Number(row.latitude)) && Number.isFinite(Number(row.longitude)) &&
      row.latitude !== null && row.longitude !== null) {
    await pool.query("UPDATE profiles SET location_source='registration_city_v2',location_updated_at=COALESCE(location_updated_at,now()) WHERE user_id=$1",[row.id]);
    return {latitude:Number(row.latitude),longitude:Number(row.longitude)};
  }
  if (!coords) coords = await azulGeocodeRegisteredCity(city || state,country);
  if (!coords) {
    await pool.query("UPDATE profiles SET latitude=NULL,longitude=NULL,location_source='registration_city_v2',location_updated_at=NULL WHERE user_id=$1",[row.id]);
    return null;
  }
  await pool.query("UPDATE profiles SET latitude=$2,longitude=$3,location_source='registration_city_v2',location_updated_at=now(),updated_at=now() WHERE user_id=$1",[row.id,coords.latitude,coords.longitude]);
  return coords;
}
app.post('/api/me/location/city', auth, asyncRoute(async (req, res) => {
  const ownResult = await pool.query(
    `SELECT u.id,u.country,u.gender,p.city,p.latitude,p.longitude,p.location_source,
       COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile
     FROM users u JOIN profiles p ON p.user_id=u.id LEFT JOIN user_settings us ON us.user_id=u.id
     WHERE u.id=$1`, [req.user.id]
  );
  if (!ownResult.rowCount) return res.status(404).json({ error: 'PROFILE_NOT_FOUND' });
  const own = ownResult.rows[0];
  const parts = azulProfileCityCountry(own);
  if (!parts.city || !parts.country) return res.status(422).json({ error: 'REGISTRATION_CITY_REQUIRED' });
  const coords = await azulEnsureRegisteredCityCoordinates(own);
  if (!coords) return res.status(422).json({ error: 'REGISTRATION_CITY_NOT_FOUND' });
  res.json({ location: coords, city: parts.city, country: parts.country, source: 'registration_city' });
}));

app.get('/api/profiles', auth, asyncRoute(async (req, res) => {
  res.set('Cache-Control','no-store, no-cache, must-revalidate');
  res.set('Pragma','no-cache');
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);
  const radiusKm = Math.min(Math.max(Number(req.query.radiusKm) || 0, 0), 20000);
  const onlineOnly = String(req.query.onlineOnly || '') === '1';
  const me = await pool.query(
    `SELECT u.id,u.country,u.gender,p.city,p.latitude,p.longitude,p.location_source,
       COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile,
       (COALESCE((us.settings->>'azulVipActive')::boolean,false)
          AND (NULLIF(us.settings->>'azulVipExpiresAt','') IS NOT NULL
                AND (us.settings->>'azulVipExpiresAt')::timestamptz > NOW())
          ) AS azul_vip_active
     FROM users u JOIN profiles p ON p.user_id=u.id LEFT JOIN user_settings us ON us.user_id=u.id
     WHERE u.id=$1`, [req.user.id]
  );
  const own = me.rows[0] || {};
  const ownRegistration = own.onboarding_profile && typeof own.onboarding_profile === 'object' ? own.onboarding_profile : {};
  const accountCountry = String(own.country || '').trim();
  const registrationCountry = String(
    ownRegistration.countryName || ownRegistration.country_name || ownRegistration.country || ''
  ).trim();
  const ownCountry = accountCountry || registrationCountry;
  // users.country is the canonical country saved at registration and shown
  // in Edit profile. Never let a stale onboarding countryCode override it.
  const accountCountryUpper = accountCountry.toUpperCase();
  const accountCountryCode = /^[A-Z]{2}$/.test(accountCountryUpper)
    ? accountCountryUpper
    : (azulCountryCodes.get(accountCountry.toLocaleLowerCase()) ||
       azulCountryCodes.get(normalizeAzulCountry(accountCountry)) || '');
  const ownCountryCodeRaw = String(ownRegistration.countryCode || ownRegistration.country_code || '').trim().toUpperCase();
  const onboardingCountryCode = /^[A-Z]{2}$/.test(ownCountryCodeRaw) ? ownCountryCodeRaw : '';
  const ownCountryCode = accountCountryCode || onboardingCountryCode ||
    azulCountryCodes.get(registrationCountry.toLocaleLowerCase()) ||
    azulCountryCodes.get(normalizeAzulCountry(registrationCountry)) || '';
  const isVip = String(own.azul_vip_active || '').toLowerCase() === 'true';
  const requestedTravelCode = String(req.query.travelCountryCode || '').trim().toUpperCase();
  const requestedFilterCode = String(req.query.countryCode || '').trim().toUpperCase();
  const hasTravelCountry = /^[A-Z]{2}$/.test(requestedTravelCode);
  const hasFilterCountry = /^[A-Z]{2}$/.test(requestedFilterCode);
  // International discovery is a paid feature. Enforce this from the
  // authenticated account's server-side registration country and VIP flag;
  // never trust a country code supplied by the client.
  if (!isVip && (
    (hasTravelCountry && (!ownCountryCode || requestedTravelCode !== ownCountryCode)) ||
    (hasFilterCountry && (!ownCountryCode || requestedFilterCode !== ownCountryCode))
  )) {
    return res.status(403).json({ error: 'VIP_REQUIRED_COUNTRY_SEARCH' });
  }
  const targetCountryCode = (isVip && hasTravelCountry)
    ? requestedTravelCode
    : (hasFilterCountry ? requestedFilterCode : ownCountryCode);
  const targetCountryNames = targetCountryCode
    ? [...new Set([...azulCountryCodes.entries()].filter(([, code]) => code === targetCountryCode).map(([name]) => String(name).toLocaleLowerCase()))]
    : (ownCountry ? [ownCountry.toLocaleLowerCase()] : []);
  const preferredGender = String(own.gender || '').toLowerCase() === 'male' ? 'female'
    : String(own.gender || '').toLowerCase() === 'female' ? 'male' : '';
  if (!preferredGender || (!targetCountryCode && !targetCountryNames.length)) {
    return res.json({ profiles: [], locationEnabled: false, radiusKm, reason: 'PROFILE_PREFERENCES_INCOMPLETE' });
  }
  // Resolve the signed-in member's registered city before calculating distances.
  // This deliberately uses city-centre coordinates, not device GPS coordinates.
  let ownCityCoords = null;
  try {
    ownCityCoords = await azulEnsureRegisteredCityCoordinates(own);
  } catch (error) {
    console.warn('AZUL own registered-city geocoding failed:', req.user.id, error?.message || error);
  }
  if (ownCityCoords) {
    own.latitude = ownCityCoords.latitude;
    own.longitude = ownCityCoords.longitude;
    own.location_source = 'registration_city';
  }
  const hasLocation = own.location_source === 'registration_city' &&
    Number.isFinite(Number(own.latitude)) && Number.isFinite(Number(own.longitude)) &&
    own.latitude !== null && own.longitude !== null;
  if (hasLocation) {
    const candidateRows = await pool.query(
      `SELECT u.id,u.country,p.city,p.latitude,p.longitude,p.location_source,
         COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile
       FROM users u JOIN profiles p ON p.user_id=u.id LEFT JOIN user_settings us ON us.user_id=u.id
       WHERE u.status='active' AND u.registration_completed=TRUE AND u.id<>$1
         AND p.visibility='public' AND p.account_state='active'
         AND NOT (LOWER(COALESCE(u.email,'')) = ANY($2::text[]))
         AND NOT EXISTS(SELECT 1 FROM verification_submissions pending_v WHERE pending_v.user_id=u.id AND pending_v.status='pending')
         AND u.gender=$4
         AND (
           ($5::text IS NOT NULL AND UPPER(COALESCE(
             NULLIF(us.settings->'onboardingProfile'->>'countryCode',''),
             NULLIF(us.settings->'onboardingProfile'->>'country_code',''),
             NULLIF(us.settings->'profile'->'onboardingProfile'->>'countryCode',''),
             NULLIF(us.settings->'profile'->'onboardingProfile'->>'country_code',''),
             CASE WHEN u.country ~ '^[A-Za-z]{2}$' THEN u.country END
           ))=$5)
           OR LOWER(COALESCE(u.country,''))=ANY($6::text[])
           OR LOWER(COALESCE(us.settings->'onboardingProfile'->>'country',''))=ANY($6::text[])
           OR LOWER(COALESCE(us.settings->'onboardingProfile'->>'countryName',''))=ANY($6::text[])
         )
       ORDER BY (p.boost_until IS NOT NULL AND p.boost_until > now()) DESC,p.updated_at DESC
       LIMIT $3`,
      [req.user.id, Array.from(azulAdminEmails), Math.min(Math.max(limit * 2, 20), 40),
        preferredGender, targetCountryCode || null, targetCountryNames]
    );
    let next = 0;
    const workers = Array.from({ length: Math.min(4, candidateRows.rows.length) }, async () => {
      while (next < candidateRows.rows.length) {
        const row = candidateRows.rows[next++];
        try { await azulEnsureRegisteredCityCoordinates(row); }
        catch (error) { console.warn('AZUL registered city geocoding failed:', row.id, error?.message || error); }
      }
    });
    await Promise.all(workers);
  }
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified,
       u.created_at AS profile_created_at,
       ua.last_active_at,
       COALESCE(ua.last_active_at >= now() - interval '1 hour', false) AS is_online,
       COALESCE(ua.last_active_at >= now() - interval '6 hours', false) AS is_recently_active,
       (COALESCE((us.settings->>'azulVipActive')::boolean,false)
          AND (NULLIF(us.settings->>'azulVipExpiresAt','') IS NOT NULL
                AND (us.settings->>'azulVipExpiresAt')::timestamptz > NOW())
          ) AS azul_vip_active,
       COALESCE(us.settings->'onboardingProfile', us.settings->'profile'->'onboardingProfile', '{}'::jsonb) AS onboarding_profile,
       COALESCE(
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'job'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'work'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'job'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'work'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'job'),''),
         NULLIF(BTRIM(us.settings->>'profession'),''),
         NULLIF(BTRIM(us.settings->>'occupation'),''),
         NULLIF(BTRIM(us.settings->>'job'),''),
         NULLIF(BTRIM(us.settings->>'work'),'')
       ) AS profession,
       p.latitude,p.longitude,
       COALESCE(photo_data.photos, '[]'::jsonb) AS photos,
       CASE WHEN $2::boolean AND p.latitude IS NOT NULL AND p.longitude IS NOT NULL
         THEN 6371 * 2 * ASIN(SQRT(
           POWER(SIN(RADIANS(p.latitude - $3::float8)/2),2) +
           COS(RADIANS($3::float8))*COS(RADIANS(p.latitude))*
           POWER(SIN(RADIANS(p.longitude - $4::float8)/2),2)
         )) ELSE NULL END AS distance_km
     FROM users u JOIN profiles p ON p.user_id=u.id
     LEFT JOIN user_settings us ON us.user_id=u.id
     LEFT JOIN user_activity ua ON ua.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(jsonb_build_object(
         'url',COALESCE(pp.marriage_public_url,pp.public_url),'originalUrl',pp.public_url,'marriageUrl',COALESCE(pp.marriage_public_url,pp.public_url),'position',pp.position,
         'face',CASE WHEN pp.face_detection_status='detected' AND pp.face_x IS NOT NULL
           AND pp.face_y IS NOT NULL AND pp.face_width IS NOT NULL AND pp.face_height IS NOT NULL
           THEN jsonb_build_object('x',pp.face_x,'y',pp.face_y,'width',pp.face_width,'height',pp.face_height,'outline',pp.face_outline) ELSE NULL END,
         'faceStatus',pp.face_detection_status
       ) ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos
       FROM profile_photos pp WHERE pp.user_id=u.id
     ) photo_data ON TRUE
     WHERE u.status='active' AND u.registration_completed=TRUE AND u.id<>$1 AND p.visibility='public' AND p.account_state='active'
       AND ($11::boolean = false OR ua.last_active_at >= now() - interval '6 hours')
       AND NOT (LOWER(COALESCE(u.email,'')) = ANY($7::text[]))
       AND NOT EXISTS(SELECT 1 FROM verification_submissions pending_v WHERE pending_v.user_id=u.id AND pending_v.status='pending')
       AND u.gender=$8
       AND (
         ($9::text IS NOT NULL AND UPPER(COALESCE(
           NULLIF(us.settings->'onboardingProfile'->>'countryCode',''),
           NULLIF(us.settings->'onboardingProfile'->>'country_code',''),
           NULLIF(us.settings->'profile'->'onboardingProfile'->>'countryCode',''),
           NULLIF(us.settings->'profile'->'onboardingProfile'->>'country_code',''),
           CASE WHEN u.country ~ '^[A-Za-z]{2}$' THEN u.country END
         ))=$9)
         OR LOWER(COALESCE(u.country,''))=ANY($10::text[])
         OR LOWER(COALESCE(us.settings->'onboardingProfile'->>'country',''))=ANY($10::text[])
         OR LOWER(COALESCE(us.settings->'onboardingProfile'->>'countryName',''))=ANY($10::text[])
       )
       AND ($5::float8 = 0 OR (p.latitude IS NOT NULL AND p.longitude IS NOT NULL AND
         6371 * 2 * ASIN(SQRT(
           POWER(SIN(RADIANS(p.latitude - $3::float8)/2),2) +
           COS(RADIANS($3::float8))*COS(RADIANS(p.latitude))*
           POWER(SIN(RADIANS(p.longitude - $4::float8)/2),2)
         )) <= $5::float8))
     ORDER BY CASE WHEN $11::boolean THEN ua.last_active_at END DESC NULLS LAST,
       (p.boost_until IS NOT NULL AND p.boost_until > now()) DESC, distance_km ASC NULLS LAST, p.updated_at DESC LIMIT $6`,
    [req.user.id, hasLocation, hasLocation ? own.latitude : 0, hasLocation ? own.longitude : 0,
      radiusKm, limit, Array.from(azulAdminEmails), preferredGender, targetCountryCode || null,
      targetCountryNames, onlineOnly]);
  // The SQL query above already enforces the selected country and opposite gender
  // before LIMIT. Do not re-check every legacy country field here: older accounts
  // may contain stale/conflicting onboarding values, which previously discarded
  // otherwise valid SQL-matched profiles and made the Marriage feed appear empty.
  const countryFilteredRows = result.rows.map(row => ({
    ...row,
    country_code: targetCountryCode || null
  }));
  res.json({ profiles: countryFilteredRows, locationEnabled: hasLocation, radiusKm, countryCode: targetCountryCode || null });
}));

app.post('/api/me/activity', auth, asyncRoute(async (req, res) => {
  await pool.query(
    `INSERT INTO user_activity(user_id,last_active_at) VALUES($1,now())
     ON CONFLICT(user_id) DO UPDATE SET last_active_at=EXCLUDED.last_active_at`,
    [req.user.id]
  );
  res.set('Cache-Control','no-store');
  res.json({ success: true });
}));

app.patch('/api/me/location', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_LOCATION' });
  const { latitude, longitude } = parsed.data;
  const result = await pool.query(
    `UPDATE profiles SET latitude=$2,longitude=$3,location_source='device_gps',location_updated_at=now(),updated_at=now()
     WHERE user_id=$1 RETURNING latitude,longitude,location_updated_at`,
    [req.user.id, latitude, longitude]);
  res.json({ location: result.rows[0] });
}));

app.delete('/api/me/location', auth, asyncRoute(async (req, res) => {
  await pool.query(
    'UPDATE profiles SET latitude=NULL,longitude=NULL,location_source=NULL,location_updated_at=NULL,updated_at=now() WHERE user_id=$1',
    [req.user.id]);
  res.json({ locationRemoved: true });
}));

app.patch('/api/me/profile', auth, asyncRoute(async (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? req.body : {};
  const has = (...keys) => keys.some(key =>
    Object.prototype.hasOwnProperty.call(body, key) && body[key] !== null
  );
  const value = (...keys) => {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== null)
        return body[key];
    }
    return null;
  };
  const asText = v => (typeof v === 'string' || typeof v === 'number')
    ? String(v).trim() : '';

  const errors = {};
  let fullName = null, age = null, gender = null, country = null;

  if (has('fullName', 'name')) {
    fullName = asText(value('fullName', 'name'));
    if (fullName.length < 2 || fullName.length > 80)
      errors.fullName = ['يجب أن يتكون الاسم من 2 إلى 80 حرفاً'];
  }

  if (has('age')) {
    const rawAge = value('age');
    age = typeof rawAge === 'number' || (typeof rawAge === 'string' && rawAge.trim() !== '')
      ? Number(rawAge) : NaN;
    if (!Number.isInteger(age) || age < 18 || age > 100)
      errors.age = ['العمر يجب أن يكون بين 18 و100'];
  }

  if (has('gender')) {
    const rawGender = asText(value('gender')).toLowerCase();
    gender = ['female', 'أنثى', 'انثى', 'woman'].includes(rawGender) ? 'female' :
             ['male', 'ذكر', 'رجل', 'man'].includes(rawGender) ? 'male' : '';
    if (!gender) errors.gender = ['قيمة الجنس غير صحيحة'];
  }

  if (has('country', 'location')) {
    country = asText(value('country', 'location'));
    if (country.length < 2 || country.length > 80)
      errors.country = ['يرجى اختيار بلد صحيح'];
  }

  const onboardingProfile = body.onboardingProfile;
  if (onboardingProfile !== undefined &&
      (!onboardingProfile || typeof onboardingProfile !== 'object' || Array.isArray(onboardingProfile))) {
    return res.status(400).json({ error: 'INVALID_ONBOARDING_PROFILE' });
  }

  const bioProvided = has('bio', 'about', 'marriageBio', 'introduction');
  const cityProvided = has('city');
  const bio = bioProvided ? asText(value('bio', 'about', 'marriageBio', 'introduction')) : null;
  const city = cityProvided ? asText(value('city')) : null;

  if (bio !== null && bio.length > 500)
    errors.bio = ['النبذة لا يجب أن تتجاوز 500 حرف'];
  if (city !== null && city.length > 80)
    errors.city = ['اسم المدينة طويل جداً'];

  if (Object.keys(errors).length)
    return res.status(400).json({ error: 'INVALID_INPUT', details: { fieldErrors: errors } });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const userResult = await client.query(
      `UPDATE users
         SET full_name=COALESCE($2,full_name),
             age=COALESCE($3,age),
             gender=COALESCE($4,gender),
             country=COALESCE($5,country)
       WHERE id=$1
       RETURNING id,full_name,age,gender,country`,
      [req.user.id, fullName, age, gender, country]
    );

    if (!userResult.rowCount) throw new Error('USER_NOT_FOUND');

    const profileResult = await client.query(
      `INSERT INTO profiles(user_id,bio,city)
       VALUES($1,
         CASE WHEN $2::boolean THEN $3::text ELSE NULL END,
         CASE WHEN $4::boolean THEN $5::text ELSE NULL END)
       ON CONFLICT(user_id) DO UPDATE SET
         bio=CASE WHEN $2::boolean THEN $3::text ELSE profiles.bio END,
         city=CASE WHEN $4::boolean THEN $5::text ELSE profiles.city END,
         updated_at=now()
       RETURNING user_id,bio,city,avatar_url,verified`,
      [req.user.id, bioProvided, bio, cityProvided, city]
    );

    if (onboardingProfile) {
      // Persist edit-form preferences in the same transaction as the core profile.
      await client.query(
        `INSERT INTO user_settings(user_id, settings, updated_at)
         VALUES($1, jsonb_build_object('onboardingProfile', $2::jsonb), now())
         ON CONFLICT(user_id) DO UPDATE SET
           settings=jsonb_set(
             COALESCE(user_settings.settings, '{}'::jsonb),
             '{onboardingProfile}',
             COALESCE(user_settings.settings->'onboardingProfile', '{}'::jsonb)
               || EXCLUDED.settings->'onboardingProfile',
             true
           ),
           updated_at=now()`,
        [req.user.id, JSON.stringify(onboardingProfile)]
      );
    }

    await client.query('COMMIT');
    res.json({ user: userResult.rows[0], profile: profileResult.rows[0], settingsSaved: !!onboardingProfile });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));


app.post('/api/me/explore-history/migrate', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    passedProfileIds: z.array(z.string().uuid()).max(100).default([])
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_HISTORY_MIGRATION' });
  const ids = [...new Set(parsed.data.passedProfileIds)].filter(id => id !== req.user.id).sort();
  const client = await pool.connect();
  let migratedPasses = 0;
  try {
    await client.query('BEGIN');
    for (const targetId of ids) {
      const [first, second] = [req.user.id, targetId].sort();
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [first, second]);
      const inserted = await client.query(
        `INSERT INTO profile_actions(actor_id,target_id,action)
         SELECT $1,$2,'pass'
         WHERE NOT EXISTS (
           SELECT 1 FROM likes WHERE from_user_id=$1 AND to_user_id=$2
         )
         ON CONFLICT(actor_id,target_id,action) DO NOTHING`,
        [req.user.id, targetId]
      );
      migratedPasses += inserted.rowCount;
    }
    await client.query('COMMIT');
    res.json({ success: true, migratedPasses });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/me/explore-history', auth, asyncRoute(async (req, res) => {
  const userId = req.user.id;
  const [likedResult, passedResult, complimentResult, likedCountResult, passedCountResult, complimentCountResult] = await Promise.all([
    pool.query(
      `SELECT u.id,u.full_name AS name,u.full_name,u.age,u.gender,u.country,
              p.bio,p.city,p.avatar_url,p.verified,
              l.created_at AS action_at,
              COALESCE(photo_data.photos, '[]'::jsonb) AS photos
       FROM likes l
       JOIN users u ON u.id=l.to_user_id
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(pp.public_url ORDER BY pp.position,pp.created_at) AS photos
         FROM profile_photos pp WHERE pp.user_id=u.id
       ) photo_data ON TRUE
       WHERE l.from_user_id=$1 AND u.status='active' AND u.registration_completed=TRUE
         AND p.visibility='public' AND p.account_state='active'
       ORDER BY l.created_at DESC
       LIMIT 100`,
      [userId]
    ),
    pool.query(
      `SELECT u.id,u.full_name AS name,u.full_name,u.age,u.gender,u.country,
              p.bio,p.city,p.avatar_url,p.verified,
              a.created_at AS action_at,
              COALESCE(photo_data.photos, '[]'::jsonb) AS photos
       FROM profile_actions a
       JOIN users u ON u.id=a.target_id
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(pp.public_url ORDER BY pp.position,pp.created_at) AS photos
         FROM profile_photos pp WHERE pp.user_id=u.id
       ) photo_data ON TRUE
       WHERE a.actor_id=$1 AND a.action='pass' AND u.status='active' AND u.registration_completed=TRUE
         AND p.visibility='public' AND p.account_state='active'
         AND NOT EXISTS (
           SELECT 1 FROM likes l WHERE l.from_user_id=a.actor_id AND l.to_user_id=a.target_id
         )
       ORDER BY a.created_at DESC
       LIMIT 100`,
      [userId]
    ),
    pool.query(
      `SELECT DISTINCT ON (c.receiver_id)
              c.id AS compliment_id,c.receiver_id AS id,c.body,c.status,
              c.created_at AS action_at,c.opened_at,
              EXISTS (
                SELECT 1 FROM compliments opened
                WHERE opened.sender_id=c.sender_id
                  AND opened.receiver_id=c.receiver_id
                  AND opened.opened_at IS NOT NULL
              ) AS any_compliment_opened,
              u.full_name AS name,u.full_name,u.age,u.gender,u.country,
              p.bio,p.city,p.avatar_url,p.verified,
              COALESCE(photo_data.photos, '[]'::jsonb) AS photos
       FROM compliments c
       JOIN users u ON u.id=c.receiver_id
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(pp.public_url ORDER BY pp.position,pp.created_at) AS photos
         FROM profile_photos pp WHERE pp.user_id=u.id
       ) photo_data ON TRUE
       WHERE c.sender_id=$1 AND u.status='active' AND u.registration_completed=TRUE
         AND p.visibility='public' AND p.account_state='active'
       ORDER BY c.receiver_id,c.created_at DESC
       LIMIT 100`,
      [userId]
    ),
    pool.query('SELECT count(*)::int AS count FROM likes WHERE from_user_id=$1', [userId]),
    pool.query(`SELECT count(*)::int AS count FROM profile_actions a
      WHERE a.actor_id=$1 AND a.action='pass'
        AND NOT EXISTS (SELECT 1 FROM likes l WHERE l.from_user_id=a.actor_id AND l.to_user_id=a.target_id)`, [userId]),
    pool.query('SELECT count(DISTINCT receiver_id)::int AS count FROM compliments WHERE sender_id=$1', [userId])
  ]);
  const normalize = rows => rows.map(row => ({
    ...row,
    img: (Array.isArray(row.photos) && row.photos[0]) || row.avatar_url || '',
    photos: Array.isArray(row.photos) ? row.photos : [],
    city: row.city || ''
  }));
  const liked = normalize(likedResult.rows);
  const passed = normalize(passedResult.rows);
  const complimented = normalize(complimentResult.rows).map(row => ({
    ...row,
    complimentId: row.compliment_id,
    profileId: row.id,
    text: row.body || '',
    sentAt: row.action_at,
    openedAt: row.opened_at,
    anyComplimentOpened: row.any_compliment_opened === true || row.status === 'replied',
    responded: row.status === 'replied'
  }));
  res.json({
    liked,
    passed,
    complimented,
    counts: {
      liked: Number(likedCountResult.rows[0]?.count || 0),
      passed: Number(passedCountResult.rows[0]?.count || 0),
      complimented: Number(complimentCountResult.rows[0]?.count || 0)
    }
  });
}));

app.get('/api/me/likes/received', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified,
       l.created_at AS liked_at,
       EXISTS(
         SELECT 1 FROM likes mine
         WHERE mine.from_user_id=$1 AND mine.to_user_id=l.from_user_id
       ) AS liked_back,
       COALESCE(photo_data.photos, '[]'::jsonb) AS photos
     FROM likes l
     JOIN users u ON u.id=l.from_user_id
     JOIN profiles p ON p.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(jsonb_build_object('url',pp.public_url,'position',pp.position)
                        ORDER BY pp.position,pp.created_at) AS photos
       FROM profile_photos pp WHERE pp.user_id=u.id
     ) photo_data ON TRUE
     WHERE l.to_user_id=$1
       AND u.status='active' AND u.registration_completed=TRUE
       AND p.visibility='public'
       AND p.account_state='active'
     ORDER BY l.created_at DESC
     LIMIT 100`,
    [req.user.id]
  );
  res.json({ likes: result.rows });
}));

async function azulGetDailyLikeQuota(db, userId) {
  const account = await db.query(
    `SELECT
       (COALESCE((settings->>'azulVipActive')::boolean,false)
         AND (NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL
               AND (settings->>'azulVipExpiresAt')::timestamptz > NOW())) AS vip_active,
       LOWER(COALESCE(
         settings->>'azulVipPlanKey',
         settings->>'azulVipPlan',
         settings->>'azulSubscriptionPlan',
         settings->>'subscriptionPlan',
         settings->>'membershipPlan',
         ''
       )) AS plan_key
     FROM user_settings WHERE user_id=$1`,
    [userId]
  );
  const vipActive = !!account.rows[0]?.vip_active;
  const planKey = String(account.rows[0]?.plan_key || '').trim();
  const unlimited = vipActive && /diamond|unlimited|masi|ماسي/.test(planKey);
  const limit = unlimited ? null : (vipActive ? 50 : 19);
  const usage = await db.query(
    `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
       FROM likes
      WHERE from_user_id=$1 AND created_at >= NOW() - INTERVAL '24 hours'`,
    [userId]
  );
  const used = Number(usage.rows[0]?.used || 0);
  const remaining = unlimited ? null : Math.max(0, limit - used);
  const oldestAt = usage.rows[0]?.oldest_at || null;
  const resetAt = oldestAt ? new Date(new Date(oldestAt).getTime() + 24 * 60 * 60 * 1000).toISOString() : null;
  return { limit, used, remaining, unlimited, plan: unlimited ? 'diamond' : (vipActive ? (planKey || 'vip') : 'free'), resetAt };
}

app.get('/api/me/likes/quota', auth, asyncRoute(async (req, res) => {
  const quota = await azulGetDailyLikeQuota(pool, req.user.id);
  res.set('Cache-Control', 'no-store');
  res.json(quota);
}));

app.post('/api/likes/:userId', auth, asyncRoute(async (req, res) => {
  const targetId = req.params.userId;
  if (!z.string().uuid().safeParse(targetId).success || targetId === req.user.id)
    return res.status(400).json({ error: 'INVALID_LIKE_TARGET' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query(`SELECT u.id FROM users u JOIN profiles p ON p.user_id=u.id WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'`,[targetId]);
    if (!target.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'PROFILE_NOT_AVAILABLE'}); }
    // Serialize daily quota checks per account so simultaneous taps cannot
    // exceed the daily allowance. Repeated likes of the same profile are free.
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))",
      [req.user.id, 'azul_daily_likes']
    );
    const existingLike = await client.query(
      'SELECT 1 FROM likes WHERE from_user_id=$1 AND to_user_id=$2',
      [req.user.id, targetId]
    );
    if (!existingLike.rowCount) {
      const quotaBefore = await azulGetDailyLikeQuota(client, req.user.id);
      if (!quotaBefore.unlimited && quotaBefore.remaining <= 0) {
        await client.query('ROLLBACK');
        return res.status(429).json({ error: 'DAILY_LIKE_LIMIT_REACHED', likeQuota: quotaBefore });
      }
      await client.query(
        'INSERT INTO likes(from_user_id,to_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [req.user.id, targetId]
      );
    }
    const ids = [req.user.id, targetId].sort();
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', ids);
    await client.query(
      "DELETE FROM profile_actions WHERE actor_id=$1 AND target_id=$2 AND action='pass'",
      [req.user.id, targetId]
    );
    const reciprocal = await client.query(
      'SELECT 1 FROM likes WHERE from_user_id=$1 AND to_user_id=$2',
      [targetId, req.user.id]
    );
    let match = null;
    if (reciprocal.rowCount) {
      const created = await client.query(
        'INSERT INTO matches(user_a,user_b) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id',
        ids
      );
      const found = created.rowCount ? created : await client.query(
        'SELECT id FROM matches WHERE user_a=$1 AND user_b=$2', ids
      );
      match = { id: found.rows[0].id };
      // Persist a marriage chat at the moment the mutual match is confirmed,
      // so both users see the match after refresh or a fresh login.
      await client.query(
        "INSERT INTO chats(user_a,user_b,chat_kind) VALUES($1,$2,'marriage') ON CONFLICT(user_a,user_b,chat_kind) DO NOTHING",
        ids
      );
    }
    const likeQuota = await azulGetDailyLikeQuota(client, req.user.id);
    await client.query('COMMIT');
    res.status(201).json({ liked: true, match, likeQuota });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

// Compliments: persistent delivery, inbox, sent history, and reply-to-chat flow.
const complimentSchema = z.object({
  receiverId: z.string().uuid(),
  body: z.string().trim().min(1).max(1000)
}).strict();

async function azulGetDailyComplimentQuota(db, userId) {
  const account = await db.query(
    `SELECT
       (COALESCE((settings->>'azulVipActive')::boolean,false)
         AND NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL
         AND (settings->>'azulVipExpiresAt')::timestamptz > NOW()) AS vip_active,
       LOWER(COALESCE(
         settings->>'azulVipPlanKey',
         settings->>'azulVipPlan',
         settings->>'azulSubscriptionPlan',
         settings->>'subscriptionPlan',
         settings->>'membershipPlan',
         ''
       )) AS plan_key
     FROM user_settings WHERE user_id=$1`,
    [userId]
  );
  const vipActive = !!account.rows[0]?.vip_active;
  const planKey = String(account.rows[0]?.plan_key || '').trim();
  const diamond = vipActive && /diamond|unlimited|masi|ماسي/.test(planKey);
  const limit = diamond ? 2 : 1;
  const usage = await db.query(
    vipActive
      ? `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
           FROM compliments WHERE sender_id=$1 AND created_at >= NOW() - INTERVAL '24 hours'`
      : `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
           FROM compliments WHERE sender_id=$1 AND created_at >= date_trunc('month', NOW())`,
    [userId]
  );
  const used = Number(usage.rows[0]?.used || 0);
  const remaining = Math.max(0, limit - used);
  const oldestAt = usage.rows[0]?.oldest_at || null;
  const resetAt = vipActive
    ? (oldestAt ? new Date(new Date(oldestAt).getTime() + 24 * 60 * 60 * 1000).toISOString() : null)
    : new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1).toISOString();
  return { limit, used, remaining, unlimited: false, plan: diamond ? 'diamond' : (vipActive ? (planKey || 'vip') : 'free'), resetAt };
}

app.get('/api/me/compliments/quota', auth, asyncRoute(async (req, res) => {
  const quota = await azulGetDailyComplimentQuota(pool, req.user.id);
  res.set('Cache-Control', 'no-store');
  res.json(quota);
}));

app.post('/api/compliments', auth, asyncRoute(async (req, res) => {
  const parsed = complimentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT', details: parsed.error.flatten() });
  const { receiverId, body } = parsed.data;
  if (receiverId === req.user.id) return res.status(400).json({ error: 'CANNOT_COMPLIMENT_SELF' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[req.user.id,'azul_daily_compliments']);
    const receiver = await client.query(
      `SELECT u.id FROM users u JOIN profiles p ON p.user_id=u.id
       WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'`,
      [receiverId]
    );
    if (!receiver.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PROFILE_NOT_AVAILABLE' });
    }
    const quotaBefore = await azulGetDailyComplimentQuota(client, req.user.id);
    if (quotaBefore.remaining <= 0) {
      await client.query('ROLLBACK');
      return res.status(429).json({ error: 'COMPLIMENT_LIMIT_REACHED', complimentQuota: quotaBefore });
    }
    const inserted = await client.query(
      `INSERT INTO compliments(sender_id,receiver_id,body,status)
       VALUES($1,$2,$3,'pending')
       RETURNING id,sender_id,receiver_id,body,status,created_at`,
      [req.user.id, receiverId, body]
    );
    const complimentQuota = await azulGetDailyComplimentQuota(client, req.user.id);
    await client.query('COMMIT');
    res.status(201).json({ success: true, compliment: inserted.rows[0], complimentQuota });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/compliments/inbox', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT c.id,c.sender_id,c.receiver_id,c.body,c.status,c.created_at,c.opened_at,c.reply_body,c.replied_at,
            u.full_name AS sender_name,u.gender AS sender_gender,u.age AS sender_age,
            p.city AS sender_city, COALESCE(p.avatar_url,sphoto.public_url,'') AS sender_avatar_url
     FROM compliments c
     JOIN users u ON u.id=c.sender_id
     LEFT JOIN profiles p ON p.user_id=u.id
     LEFT JOIN LATERAL (SELECT public_url FROM profile_photos WHERE user_id=u.id ORDER BY is_primary DESC,position,created_at LIMIT 1) sphoto ON TRUE
     WHERE c.receiver_id=$1 AND u.status='active' AND u.registration_completed=TRUE ORDER BY c.created_at DESC LIMIT 100`,
    [req.user.id]
  );
  res.json({ compliments: result.rows });
}));

app.get('/api/compliments/sent', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT c.id,c.sender_id,c.receiver_id,c.body,c.status,c.created_at,c.opened_at,c.reply_body,c.replied_at,
            EXISTS (
              SELECT 1 FROM compliments opened
              WHERE opened.sender_id=c.sender_id
                AND opened.receiver_id=c.receiver_id
                AND opened.opened_at IS NOT NULL
            ) AS any_compliment_opened,
            u.full_name AS receiver_name,u.age,p.city,p.avatar_url AS receiver_avatar
     FROM compliments c JOIN users u ON u.id=c.receiver_id
     LEFT JOIN profiles p ON p.user_id=u.id
     WHERE c.sender_id=$1 AND u.status='active' AND u.registration_completed=TRUE ORDER BY c.created_at DESC LIMIT 100`,
    [req.user.id]
  );
  res.json({ compliments: result.rows });
}));

app.delete('/api/compliments/:complimentId', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.complimentId).success)
    return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const result = await pool.query(
    `DELETE FROM compliments
     WHERE id=$1 AND (
       sender_id=$2 OR (receiver_id=$2 AND status='replied')
     )
     RETURNING id`,
    [req.params.complimentId, req.user.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'COMPLIMENT_NOT_FOUND_OR_NOT_DELETABLE' });
  res.json({ success: true, deletedId: result.rows[0].id });
}));

app.post('/api/compliments/:complimentId/open', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.complimentId).success)
    return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const result = await pool.query(
    `UPDATE compliments SET opened_at=COALESCE(opened_at,now())
     WHERE id=$1 AND receiver_id=$2
     RETURNING id,opened_at,status`,
    [req.params.complimentId, req.user.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'COMPLIMENT_NOT_FOUND' });
  res.json({ success: true, compliment: result.rows[0] });
}));

app.post('/api/compliments/:complimentId/reject', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.complimentId).success)
    return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const result = await pool.query(
    `UPDATE compliments
     SET status='rejected', opened_at=COALESCE(opened_at,now())
     WHERE id=$1 AND receiver_id=$2 AND status='pending'
     RETURNING id,opened_at,status`,
    [req.params.complimentId, req.user.id]
  );
  if (result.rowCount) return res.json({ success: true, compliment: result.rows[0] });
  const existing = await pool.query(
    'SELECT id,status FROM compliments WHERE id=$1 AND receiver_id=$2',
    [req.params.complimentId, req.user.id]
  );
  if (!existing.rowCount) return res.status(404).json({ error: 'COMPLIMENT_NOT_FOUND' });
  return res.status(409).json({ error: 'COMPLIMENT_ALREADY_HANDLED', status: existing.rows[0].status });
}));

app.post('/api/compliments/:complimentId/reply', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.complimentId).success)
    return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const parsed = z.object({ body: z.string().trim().min(1).max(1000) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT', details: parsed.error.flatten() });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      `SELECT id,sender_id,receiver_id,status FROM compliments
       WHERE id=$1 AND receiver_id=$2 FOR UPDATE`,
      [req.params.complimentId, req.user.id]
    );
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'COMPLIMENT_NOT_FOUND' });
    }
    const compliment = found.rows[0];
    if (compliment.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'COMPLIMENT_ALREADY_HANDLED' });
    }

    const ids = [compliment.sender_id, compliment.receiver_id].sort();
    const chatResult = await client.query(
      `INSERT INTO chats(user_a,user_b,chat_kind) VALUES($1,$2,'marriage')
       ON CONFLICT(user_a,user_b,chat_kind) DO UPDATE SET user_a=EXCLUDED.user_a
       RETURNING id,user_a,user_b,created_at`, ids
    );
    const chat = chatResult.rows[0];
    await client.query(
      `UPDATE compliments SET status='replied',opened_at=COALESCE(opened_at,now()),reply_body=$2,replied_at=now() WHERE id=$1`,
      [compliment.id, parsed.data.body]
    );
    const messageResult = await client.query(
      `INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)
       RETURNING id,sender_id,body,created_at`,
      [chat.id, req.user.id, parsed.data.body]
    );
    await client.query('COMMIT');
    res.status(201).json({ success: true, chat, message: messageResult.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));
app.post('/api/chats', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ partnerId: z.string().uuid() }).safeParse(req.body);
  if (!parsed.success || parsed.data.partnerId === req.user.id) return res.status(400).json({ error: 'INVALID_INPUT' });
  const ids = [req.user.id, parsed.data.partnerId].sort();
  const [mutual, senderOpened, repliedCompliment] = await Promise.all([
    pool.query('SELECT 1 FROM matches WHERE user_a=$1 AND user_b=$2', ids),
    pool.query(`SELECT 1 FROM compliments WHERE sender_id=$1 AND receiver_id=$2
      AND opened_at IS NOT NULL AND status='pending' LIMIT 1`, [req.user.id, parsed.data.partnerId]),
    pool.query(`SELECT 1 FROM compliments WHERE
      ((sender_id=$1 AND receiver_id=$2) OR (sender_id=$2 AND receiver_id=$1))
      AND status='replied' LIMIT 1`, [req.user.id, parsed.data.partnerId])
  ]);
  // Pending opened compliments allow the sender; an actual reply allows both participants.
  if (!mutual.rowCount && !senderOpened.rowCount && !repliedCompliment.rowCount)
    return res.status(403).json({ error: 'MUTUAL_MATCH_OR_OPENED_COMPLIMENT_REQUIRED' });
  const created = await pool.query(`INSERT INTO chats(user_a,user_b,chat_kind) VALUES($1,$2,'marriage') ON CONFLICT(user_a,user_b,chat_kind) DO UPDATE SET user_a=EXCLUDED.user_a RETURNING id,user_a,user_b,chat_kind,created_at`, ids);
  res.status(201).json({ chat: created.rows[0] });
}));

// Unmatch a marriage partner and delete only the marriage chat for this pair.
app.delete('/api/chats/partner/:partnerId', auth, asyncRoute(async (req, res) => {
  const partnerId = req.params.partnerId;
  if (!z.string().uuid().safeParse(partnerId).success || partnerId === req.user.id)
    return res.status(400).json({ error: 'INVALID_PARTNER_ID' });

  const ids = [req.user.id, partnerId].sort();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const chatResult = await client.query(
      "DELETE FROM chats WHERE user_a=$1 AND user_b=$2 AND chat_kind='marriage' RETURNING id",
      ids
    );
    const matchResult = await client.query(
      'DELETE FROM matches WHERE user_a=$1 AND user_b=$2 RETURNING id',
      ids
    );
    const likesResult = await client.query(
      'DELETE FROM likes WHERE (from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)',
      [req.user.id, partnerId]
    );
    await client.query('COMMIT');
    res.json({
      success: true,
      unmatched: true,
      chatDeleted: chatResult.rowCount > 0,
      matchDeleted: matchResult.rowCount > 0,
      relationshipLikesDeleted: likesResult.rowCount
    });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/community/friend-chats', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({partnerId:z.string().uuid()}).strict().safeParse(req.body);
  if (!parsed.success || parsed.data.partnerId===req.user.id) return res.status(400).json({error:'INVALID_INPUT'});
  // Enforce paid publisher messaging on the server using the verified VIP access flag.
  const vipAccess = await pool.query(
    `SELECT (COALESCE((settings->>'azulVipActive')::boolean,false)
       AND (NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL AND (settings->>'azulVipExpiresAt')::timestamptz > NOW()))) AS active
       FROM user_settings WHERE user_id=$1`,
    [req.user.id]
  );
  if (!vipAccess.rows[0]?.active) return res.status(403).json({error:'VIP_REQUIRED'});
  const target = await pool.query(
    `SELECT COALESCE((us.settings->>'blockJamaaMessages')::boolean,false) AS blocks_jamaa_messages
       FROM users u JOIN profiles p ON p.user_id=u.id
       LEFT JOIN user_settings us ON us.user_id=u.id
      WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'`,
    [parsed.data.partnerId]
  );
  if (!target.rowCount) return res.status(404).json({error:'PROFILE_NOT_FOUND'});
  if (target.rows[0].blocks_jamaa_messages)
    return res.status(403).json({error:'JAMAA_MESSAGES_BLOCKED'});
  const ids=[req.user.id,parsed.data.partnerId].sort();
  const created=await pool.query(
    "INSERT INTO chats(user_a,user_b,chat_kind) VALUES($1,$2,'friends') ON CONFLICT(user_a,user_b,chat_kind) DO UPDATE SET user_a=EXCLUDED.user_a RETURNING id,user_a,user_b,chat_kind,created_at",
    ids
  );
  res.status(201).json({chat:created.rows[0]});
}));

app.post('/api/users/:userId/block', auth, asyncRoute(async (req, res) => {
  const parsed=z.string().uuid().safeParse(req.params.userId);
  if(!parsed.success||parsed.data===req.user.id)return res.status(400).json({error:'INVALID_USER'});
  const targetId=parsed.data;
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const target=await client.query("SELECT id FROM users WHERE id=$1 AND status='active'",[targetId]);
    if(!target.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'USER_NOT_FOUND'});}
    await client.query(
      'INSERT INTO user_blocks(blocker_id,blocked_id) VALUES($1,$2) ON CONFLICT(blocker_id,blocked_id) DO NOTHING',
      [req.user.id,targetId]
    );
    const a=req.user.id<targetId?req.user.id:targetId;
    const b=req.user.id<targetId?targetId:req.user.id;
    await client.query('DELETE FROM chats WHERE user_a=$1 AND user_b=$2',[a,b]);
    await client.query('DELETE FROM matches WHERE user_a=$1 AND user_b=$2',[a,b]);
    await client.query('DELETE FROM likes WHERE (from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)',[req.user.id,targetId]);
    await client.query('DELETE FROM compliments WHERE (sender_id=$1 AND receiver_id=$2) OR (sender_id=$2 AND receiver_id=$1)',[req.user.id,targetId]);
    await client.query('DELETE FROM profile_actions WHERE (actor_id=$1 AND target_id=$2) OR (actor_id=$2 AND target_id=$1)',[req.user.id,targetId]);
    await client.query('COMMIT');
    res.json({success:true,blockedId:targetId});
  }catch(error){
    await client.query('ROLLBACK');
    throw error;
  }finally{client.release();}
}));

app.get('/api/me/blocks', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT u.id,COALESCE(NULLIF(BTRIM(u.full_name),''),NULLIF(split_part(u.email,'@',1),''),'AZUL member') AS name,COALESCE(NULLIF(BTRIM(u.full_name),''),NULLIF(split_part(u.email,'@',1),''),'AZUL member') AS display_name,u.age,u.country,
       COALESCE(p.avatar_url,'') AS avatar,ub.created_at
       FROM user_blocks ub JOIN users u ON u.id=ub.blocked_id
       LEFT JOIN profiles p ON p.user_id=u.id
      WHERE ub.blocker_id=$1 ORDER BY ub.created_at DESC`,
    [req.user.id]
  );
  res.json({blocks:result.rows});
}));
app.delete('/api/me/blocks/:blockedId', auth, asyncRoute(async (req, res) => {
  const parsed=z.string().uuid().safeParse(req.params.blockedId);
  if(!parsed.success||parsed.data===req.user.id)return res.status(400).json({error:'INVALID_INPUT'});
  const result=await pool.query(
    'DELETE FROM user_blocks WHERE blocker_id=$1 AND blocked_id=$2 RETURNING blocked_id',
    [req.user.id,parsed.data]
  );
  if(!result.rowCount)return res.status(404).json({error:'BLOCK_NOT_FOUND'});
  res.json({success:true,unblockedId:result.rows[0].blocked_id});
}));

app.get('/api/community/posts', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT p.id,p.author_id,p.body,COALESCE(meta.category,'نقاش الزواج') AS category,u.full_name AS author,
      COALESCE(pr.avatar_url, photos.avatar, '') AS avatar,
      (SELECT count(*)::int FROM post_likes l WHERE l.post_id=p.id) AS likes_count,
      EXISTS(SELECT 1 FROM post_likes mine WHERE mine.post_id=p.id AND mine.user_id=$1) AS liked_by_me,
      (SELECT count(*)::int FROM post_comments c WHERE c.post_id=p.id) AS comments_count,
      (SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id',c.id,'author',cu.full_name,'body',c.body,'created_at',c.created_at
      ) ORDER BY c.created_at ASC),'[]'::jsonb)
       FROM (SELECT * FROM post_comments WHERE post_id=p.id ORDER BY created_at DESC LIMIT 30) c
       JOIN users cu ON cu.id=c.user_id WHERE cu.status='active' AND cu.registration_completed=TRUE) AS comments,
      (SELECT v.option_id FROM community_poll_votes v
       WHERE v.post_id=p.id AND v.user_id=$1) AS my_vote,
      CASE WHEN cp.post_id IS NULL THEN NULL ELSE jsonb_build_object(
        'totalVotes',(SELECT count(*)::int FROM community_poll_votes v WHERE v.post_id=p.id),
        'options',(SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'id',o.id,'label',o.label,'votes',(SELECT count(*)::int FROM community_poll_votes v WHERE v.post_id=p.id AND v.option_id=o.id)
        ) ORDER BY o.position),'[]'::jsonb) FROM community_poll_options o WHERE o.post_id=p.id)
      ) END AS poll
     FROM community_posts p
     JOIN users u ON u.id=p.author_id
     LEFT JOIN community_post_meta meta ON meta.post_id=p.id
     LEFT JOIN profiles pr ON pr.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT pp.public_url AS avatar FROM profile_photos pp
       WHERE pp.user_id=u.id ORDER BY pp.is_primary DESC,pp.position,pp.created_at LIMIT 1
     ) photos ON TRUE
     LEFT JOIN community_polls cp ON cp.post_id=p.id
     WHERE u.status='active' AND u.registration_completed=TRUE
     ORDER BY p.created_at DESC LIMIT 50`, [req.user.id]);
  res.json({ posts: result.rows });
}));

app.get('/api/community/progress', auth, asyncRoute(async (req, res) => {
  const result = await pool.query('SELECT count(*)::int AS liked_posts FROM post_likes WHERE user_id=$1', [req.user.id]);
  res.json({ likedPosts: result.rows[0].liked_posts, target: 5 });
}));

app.post('/api/community/posts', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    body: z.string().trim().min(1).max(3000),
    category: z.enum(['نقاش الزواج','نصائح وتجارب','استطلاع رأي']).default('نقاش الزواج'),
    pollOptions: z.array(z.string().trim().min(1).max(180)).max(3).optional().default([])
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT', details: parsed.error.flatten() });
  const options = parsed.data.pollOptions;
  if ((parsed.data.category === 'استطلاع رأي' || options.length) && options.length < 2)
    return res.status(400).json({ error: 'POLL_NEEDS_TWO_OPTIONS' });
  const normalizedOptions = options.map(option => option.replace(/[\s\u200e\u200f]+/g, ' ').trim().toLocaleLowerCase());
  if (new Set(normalizedOptions).size !== normalizedOptions.length)
    return res.status(400).json({ error: 'DUPLICATE_POLL_OPTIONS' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const created = await client.query(
      'INSERT INTO community_posts(author_id,body) VALUES($1,$2) RETURNING id,author_id,body,created_at',
      [req.user.id, parsed.data.body]);
    const post = created.rows[0];
    await client.query('INSERT INTO community_post_meta(post_id,category) VALUES($1,$2)', [post.id,parsed.data.category]);

    if (options.length) {
      await client.query('INSERT INTO community_polls(post_id) VALUES($1)', [post.id]);
      for (let i=0;i<options.length;i++)
        await client.query('INSERT INTO community_poll_options(post_id,label,position) VALUES($1,$2,$3)', [post.id,options[i],i]);
    }
    await client.query('COMMIT');
    res.status(201).json({ post });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/community/posts/:postId/like', auth, asyncRoute(async (req, res) => {
  const exists = await pool.query('SELECT 1 FROM community_posts WHERE id=$1', [req.params.postId]);
  if (!exists.rowCount) return res.status(404).json({ error: 'POST_NOT_FOUND' });
  const removed = await pool.query('DELETE FROM post_likes WHERE post_id=$1 AND user_id=$2 RETURNING post_id', [req.params.postId,req.user.id]);
  let liked = false;
  if (!removed.rowCount) {
    await pool.query('INSERT INTO post_likes(post_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.params.postId,req.user.id]);
    liked = true;
  }
  const count = await pool.query('SELECT count(*)::int AS count FROM post_likes WHERE post_id=$1', [req.params.postId]);
  res.json({ liked, likes: count.rows[0].count });
}));

app.post('/api/community/posts/:postId/comments', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ body: z.string().trim().min(1).max(1000) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT' });
  const created = await pool.query(
    `INSERT INTO post_comments(post_id,user_id,body)
     SELECT p.id,$2,$3 FROM community_posts p WHERE p.id=$1
     RETURNING id,post_id,user_id,body,created_at`,
    [req.params.postId,req.user.id,parsed.data.body]);
  if (!created.rowCount) return res.status(404).json({ error: 'POST_NOT_FOUND' });
  const user = await pool.query('SELECT full_name FROM users WHERE id=$1',[req.user.id]);
  res.status(201).json({ comment: {...created.rows[0],author:user.rows[0]?.full_name || 'عضو Azul'} });
}));

app.post('/api/community/posts/:postId/vote', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ optionId: z.string().uuid() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT' });
  const option = await pool.query(
    'SELECT 1 FROM community_poll_options WHERE post_id=$1 AND id=$2',
    [req.params.postId,parsed.data.optionId]);
  if (!option.rowCount) return res.status(404).json({ error: 'POLL_OPTION_NOT_FOUND' });
  await pool.query(
    `INSERT INTO community_poll_votes(post_id,option_id,user_id) VALUES($1,$2,$3)
     ON CONFLICT(post_id,user_id) DO UPDATE SET option_id=EXCLUDED.option_id,created_at=now()`,
    [req.params.postId,parsed.data.optionId,req.user.id]);
  res.json({ success: true });
}));

app.get('/api/chats', auth, asyncRoute(async (req, res) => {
  // Backfill chat rows for older mutual matches created before chat persistence
  // was coupled to the mutual-like transaction.
  await pool.query(
    "INSERT INTO chats(user_a,user_b,chat_kind) SELECT user_a,user_b,'marriage' FROM matches WHERE user_a=$1 OR user_b=$1 ON CONFLICT(user_a,user_b,chat_kind) DO NOTHING",
    [req.user.id]
  );
  const result = await pool.query(
    `SELECT c.id,c.created_at,
      partner.id AS partner_id,
      partner.full_name AS partner_name,
      p.city AS partner_city,
      COALESCE(photo_data.primary_photo, p.avatar_url, photo_data.first_photo, '') AS partner_avatar,
      COALESCE(photo_data.photos, '[]'::jsonb) AS partner_photos,
      COALESCE(photo_data.photo_metadata, '[]'::jsonb) AS partner_photo_metadata,
      (SELECT CASE WHEN m.body LIKE 'AZUL_CALL:%' THEN 'مكالمة' WHEN m.body LIKE 'AZUL_VOICE:%' THEN '🎤 رسالة صوتية' ELSE m.body END FROM messages m WHERE m.chat_id=c.id ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS last_message,
      EXISTS (
        SELECT 1 FROM messages incoming
        WHERE incoming.chat_id=c.id AND incoming.sender_id<>$1
          AND incoming.body NOT LIKE 'AZUL_CALL:%' AND incoming.body NOT LIKE 'AZUL_VOICE:%'
      ) AS has_incoming_message,
      (SELECT COUNT(*)::int FROM messages um WHERE um.chat_id=c.id AND um.sender_id<>$1 AND um.body NOT LIKE 'AZUL_CALL:%' AND um.created_at>COALESCE((SELECT rs.last_read_at FROM chat_read_states rs WHERE rs.chat_id=c.id AND rs.user_id=$1),'-infinity'::timestamptz)) AS unread_count
     FROM chats c
     JOIN users partner ON partner.id = CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END
     LEFT JOIN profiles p ON p.user_id=partner.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos,
         (array_agg(pp.public_url ORDER BY pp.position,pp.created_at))[1] AS first_photo,
         (array_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at))[1] AS primary_photo,
         jsonb_agg(jsonb_build_object(
           'url',pp.public_url,
           'face',CASE WHEN pp.face_detection_status='detected' AND pp.face_x IS NOT NULL AND pp.face_y IS NOT NULL
             THEN jsonb_build_object('x',pp.face_x,'y',pp.face_y,'width',pp.face_width,'height',pp.face_height,'outline',COALESCE(pp.face_outline,'[]'::jsonb))
             ELSE NULL END
         ) ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photo_metadata
       FROM profile_photos pp WHERE pp.user_id=partner.id
     ) photo_data ON TRUE
     WHERE partner.status='active' AND partner.registration_completed=TRUE AND c.chat_kind='marriage' AND (c.user_a=$1 OR c.user_b=$1)
       AND (
         EXISTS (
           SELECT 1 FROM matches mt
           WHERE mt.user_a=LEAST(c.user_a,c.user_b)
             AND mt.user_b=GREATEST(c.user_a,c.user_b)
         )
         OR EXISTS (
           SELECT 1 FROM compliments cp
           WHERE cp.sender_id=$1
             AND cp.receiver_id=CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END
             AND cp.opened_at IS NOT NULL
             AND cp.status='pending'
         )
         OR EXISTS (
           SELECT 1 FROM compliments cp
           WHERE cp.status='replied'
             AND (
               (cp.sender_id=c.user_a AND cp.receiver_id=c.user_b)
               OR (cp.sender_id=c.user_b AND cp.receiver_id=c.user_a)
             )
         )
       )
     ORDER BY c.created_at DESC`, [req.user.id]);
  const friends = await pool.query(
    `SELECT c.id,c.created_at,partner.id AS partner_id,partner.full_name AS partner_name,
       p.city AS partner_city,
       COALESCE(photo_data.primary_photo,p.avatar_url,photo_data.first_photo,'') AS partner_avatar,
       COALESCE(photo_data.photos,'[]'::jsonb) AS partner_photos,
       COALESCE(photo_data.photo_metadata,'[]'::jsonb) AS partner_photo_metadata,
       (SELECT CASE WHEN m.body LIKE 'AZUL_CALL:%' THEN 'مكالمة' WHEN m.body LIKE 'AZUL_VOICE:%' THEN '🎤 رسالة صوتية' ELSE m.body END FROM messages m WHERE m.chat_id=c.id ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS last_message,
      (SELECT COUNT(*)::int FROM messages um WHERE um.chat_id=c.id AND um.sender_id<>$1 AND um.body NOT LIKE 'AZUL_CALL:%' AND um.created_at>COALESCE((SELECT rs.last_read_at FROM chat_read_states rs WHERE rs.chat_id=c.id AND rs.user_id=$1),'-infinity'::timestamptz)) AS unread_count
     FROM chats c
     JOIN users partner ON partner.id=CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END
     LEFT JOIN profiles p ON p.user_id=partner.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos,
         (array_agg(pp.public_url ORDER BY pp.position,pp.created_at))[1] AS first_photo,
         (array_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at))[1] AS primary_photo,
         jsonb_agg(jsonb_build_object(
           'url',pp.public_url,
           'face',CASE WHEN pp.face_detection_status='detected' AND pp.face_x IS NOT NULL AND pp.face_y IS NOT NULL
             THEN jsonb_build_object('x',pp.face_x,'y',pp.face_y,'width',pp.face_width,'height',pp.face_height,'outline',COALESCE(pp.face_outline,'[]'::jsonb))
             ELSE NULL END
         ) ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photo_metadata
       FROM profile_photos pp WHERE pp.user_id=partner.id
     ) photo_data ON TRUE
     WHERE partner.status='active' AND partner.registration_completed=TRUE AND c.chat_kind='friends' AND (c.user_a=$1 OR c.user_b=$1)
     ORDER BY c.created_at DESC`,[req.user.id]);
  res.json({ chats: result.rows, friendChats: friends.rows });
}));

// AZUL realtime transport: private call events and voice files in DigitalOcean Spaces.
const AZUL_CALL_PREFIX='AZUL_CALL:',AZUL_VOICE_PREFIX='AZUL_VOICE:',AZUL_AUDIO_MAX_BYTES=12*1024*1024;
const AZUL_AUDIO_TYPES=['audio/webm','audio/ogg','audio/mp4','audio/mpeg','audio/aac'];
const azulCallBody=(id,type,payload={})=>AZUL_CALL_PREFIX+JSON.stringify({call_id:id,event_type:type,payload});
async function azulChatForMember(chatId,userId){const r=await pool.query('SELECT id,user_a,user_b FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)',[chatId,userId]);return r.rows[0]||null;}
async function azulInsertCallEvent(chatId,userId,id,type,payload={}){return pool.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3) RETURNING created_at',[chatId,userId,azulCallBody(id,type,payload)]);}
async function azulCallContext(id,userId){
 if(!/^[0-9a-f-]{36}$/i.test(String(id||'')))return null;
 const r=await pool.query('SELECT m.id,m.chat_id,m.sender_id,m.body,m.created_at,c.user_a,c.user_b FROM messages m JOIN chats c ON c.id=m.chat_id WHERE m.body LIKE $1 AND m.body LIKE $2 AND (c.user_a=$3 OR c.user_b=$3) ORDER BY m.created_at ASC,m.id ASC LIMIT 1000',[AZUL_CALL_PREFIX+'%','%'+id+'%',userId]);
 const rows=r.rows.map(row=>{try{return {...row,event:JSON.parse(row.body.slice(AZUL_CALL_PREFIX.length))};}catch{return null;}}).filter(x=>x&&x.event.call_id===id);
 const inv=rows.find(x=>x.event.event_type==='invite');if(!inv)return null;
 return {chatId:inv.chat_id,callerId:inv.event.payload.caller_id,calleeId:inv.event.payload.callee_id,callType:inv.event.payload.call_type,rows};
}
function azulCallState(ctx){
 const t=ctx.rows.map(x=>x.event.event_type);if(t.includes('hangup'))return 'ended';if(t.includes('reject'))return 'rejected';
 const inv=ctx.rows.find(x=>x.event.event_type==='invite'),accepted=t.includes('accept'),last=ctx.rows.reduce((v,x)=>!v||new Date(x.created_at)>new Date(v.created_at)?x:v,null),age=inv?Date.now()-new Date(inv.created_at).getTime():Infinity;
 if(!accepted&&age>90000)return 'missed';if(accepted&&last&&Date.now()-new Date(last.created_at).getTime()>45000)return 'ended';return accepted?'accepted':'ringing';
}
app.post('/api/chats/:chatId/calls',auth,asyncRoute(async(req,res)=>{
 const p=z.object({type:z.enum(['audio','video'])}).strict().safeParse(req.body);if(!p.success)return res.status(400).json({error:'INVALID_CALL_TYPE'});
 const client=await pool.connect();try{await client.query('BEGIN');const cr=await client.query('SELECT id,user_a,user_b FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2) FOR UPDATE',[req.params.chatId,req.user.id]),chat=cr.rows[0];
  if(!chat){await client.query('ROLLBACK');return res.status(404).json({error:'CHAT_NOT_FOUND'});}await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(chat.id)]);
  const recent=await client.query('SELECT body FROM messages WHERE chat_id=$1 AND body LIKE $2 ORDER BY created_at DESC LIMIT 150',[chat.id,AZUL_CALL_PREFIX+'%']);
  for(const row of recent.rows){try{const e=JSON.parse(row.body.slice(AZUL_CALL_PREFIX.length));if(e.event_type!=='invite')continue;const ctx=await azulCallContext(e.call_id,req.user.id);if(ctx&&['ringing','accepted'].includes(azulCallState(ctx))){await client.query('ROLLBACK');return res.status(409).json({error:'CALL_ALREADY_ACTIVE'});}}catch{}}
  const partner=chat.user_a===req.user.id?chat.user_b:chat.user_a,id=crypto.randomUUID();await client.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)',[chat.id,req.user.id,azulCallBody(id,'invite',{caller_id:req.user.id,callee_id:partner,call_type:p.data.type})]);await client.query('COMMIT');azulSendIncomingCallPush(partner,{id,chat_id:chat.id,caller_id:req.user.id,call_type:p.data.type}).catch(error=>console.warn('AZUL_FCM_SEND_FAILED:',error.code||error.message));res.status(201).json({call:{id,chat_id:chat.id,caller_id:req.user.id,callee_id:partner,call_type:p.data.type,status:'ringing'}});
 }catch(e){try{await client.query('ROLLBACK');}catch{}throw e;}finally{client.release();}
}));
app.post('/api/push/register',auth,asyncRoute(async(req,res)=>{
  const parsed=z.object({token:z.string().min(40).max(4096)}).strict().safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:'INVALID_PUSH_TOKEN'});
  await pool.query("INSERT INTO push_devices(user_id,provider,device_token) VALUES($1,'fcm',$2) ON CONFLICT(device_token) DO UPDATE SET user_id=EXCLUDED.user_id,provider='fcm'",[req.user.id,parsed.data.token]);
  res.json({success:true});
}));
app.delete('/api/push/register',auth,asyncRoute(async(req,res)=>{
  const parsed=z.object({token:z.string().min(40).max(4096)}).strict().safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:'INVALID_PUSH_TOKEN'});
  await pool.query("DELETE FROM push_devices WHERE user_id=$1 AND provider='fcm' AND device_token=$2",[req.user.id,parsed.data.token]);
  res.json({success:true});
}));

app.get('/api/calls/incoming',auth,asyncRoute(async(req,res)=>{
 const r=await pool.query(`
  WITH recent_events AS (
   SELECT m.id,m.chat_id,m.sender_id,m.body,m.created_at,
          substring(m.body from length($2)+1)::jsonb AS ev
   FROM messages m JOIN chats c ON c.id=m.chat_id
   WHERE (c.user_a=$1 OR c.user_b=$1) AND m.body LIKE $3
     AND m.created_at > now() - interval '3 minutes'
  ),
  incoming_ids AS (
   SELECT ev->>'call_id' AS call_id,chat_id,
          ev->'payload'->>'caller_id' AS caller_id,
          ev->'payload'->>'call_type' AS call_type,min(created_at) AS invited_at
   FROM recent_events WHERE ev->>'event_type'='invite' AND ev->'payload'->>'callee_id'=$1::text
   GROUP BY ev->>'call_id',chat_id,ev->'payload'->>'caller_id',ev->'payload'->>'call_type'
  ),
  active AS (
   SELECT i.*,e.last_event FROM incoming_ids i
   LEFT JOIN LATERAL (
    SELECT ev->>'event_type' AS last_event FROM recent_events x
    WHERE x.ev->>'call_id'=i.call_id ORDER BY created_at DESC,id DESC LIMIT 1
   ) e ON TRUE
   WHERE i.invited_at > now() - interval '90 seconds'
  )
  SELECT a.call_id AS id,a.chat_id,a.caller_id,a.call_type,
         COALESCE(u.full_name,'عضو AZUL') AS caller_name,COALESCE(ph.public_url,'') AS caller_avatar
  FROM active a LEFT JOIN users u ON u.id=a.caller_id::uuid
  LEFT JOIN LATERAL (SELECT public_url FROM profile_photos WHERE user_id=a.caller_id::uuid ORDER BY is_primary DESC,position,created_at LIMIT 1) ph ON TRUE
  WHERE a.last_event NOT IN ('accept','reject','hangup') ORDER BY a.invited_at DESC LIMIT 5
 `,[req.user.id,AZUL_CALL_PREFIX,AZUL_CALL_PREFIX+'%']);
 res.json({calls:r.rows});
}));
app.post('/api/calls/:callId/accept',auth,asyncRoute(async(req,res)=>{
 const client=await pool.connect();try{
  await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(req.params.callId)]);
  const c=await azulCallContext(req.params.callId,req.user.id);
  if(!c||c.calleeId!==req.user.id){await client.query('ROLLBACK');return res.status(404).json({error:'CALL_NOT_FOUND'});}
  const state=azulCallState(c);
  // Idempotent acceptance: if the server committed but the mobile response
  // was lost, a safe retry must return success instead of rejecting the call.
  if(state==='accepted'){await client.query('COMMIT');return res.json({success:true,alreadyAccepted:true});}
  if(state!=='ringing'){await client.query('ROLLBACK');return res.status(409).json({error:'CALL_NOT_RINGING'});}
  await client.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)',[c.chatId,req.user.id,azulCallBody(req.params.callId,'accept')]);
  await client.query('COMMIT');
  azulSendCallCancellationPush(c.calleeId,req.params.callId).catch(error=>console.warn('AZUL_FCM_CANCEL_FAILED:',error.code||error.message));
  res.json({success:true});
 }catch(e){try{await client.query('ROLLBACK');}catch{}throw e;}finally{client.release();}
}));
app.get('/api/calls/:callId/events',auth,asyncRoute(async(req,res)=>{const c=await azulCallContext(req.params.callId,req.user.id);if(!c)return res.status(404).json({error:'CALL_NOT_FOUND'});const after=String(req.query.after||''),all=c.rows.filter(x=>x.event.event_type!=='invite'),afterIndex=after?all.findIndex(x=>String(x.id)===after):-1,events=all.slice(afterIndex+1).map(x=>({id:String(x.id),sender_id:x.sender_id,event_type:x.event.event_type,payload:x.event.payload||{}}));res.json({events,callStatus:azulCallState(c)});}));
app.post('/api/calls/:callId/events',auth,asyncRoute(async(req,res)=>{
 const p=z.object({type:z.enum(['offer','answer','ice','reject','heartbeat','camera_request','camera_accept','camera_reject']),payload:z.unknown().optional()}).strict().safeParse(req.body);if(!p.success)return res.status(400).json({error:'INVALID_CALL_EVENT'});
 if(p.data.type==='heartbeat'&&(!p.data.payload||JSON.stringify(p.data.payload).length>1000))return res.status(400).json({error:'INVALID_HEARTBEAT'});
 if(p.data.type==='ice'&&(!p.data.payload||JSON.stringify(p.data.payload).length>12000))return res.status(400).json({error:'INVALID_ICE_CANDIDATE'});if(['offer','answer'].includes(p.data.type)&&(!p.data.payload||JSON.stringify(p.data.payload).length>64000))return res.status(400).json({error:'INVALID_SESSION_DESCRIPTION'});
 let c=null;const client=p.data.type==='reject'?await pool.connect():null;
 try{
  if(client){await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(req.params.callId)]);}
  c=await azulCallContext(req.params.callId,req.user.id);if(!c){if(client)await client.query('ROLLBACK');return res.status(404).json({error:'CALL_NOT_FOUND'});}
  const caller=c.callerId===req.user.id,callee=c.calleeId===req.user.id;if(!caller&&!callee){if(client)await client.query('ROLLBACK');return res.status(403).json({error:'CALL_FORBIDDEN'});}
  const state=azulCallState(c);if(['ended','rejected','missed'].includes(state)){if(client)await client.query('ROLLBACK');return res.status(409).json({error:'CALL_ALREADY_ENDED'});}
  if((p.data.type==='offer'&&!caller&&!c.rows.some(x=>x.event.event_type==='camera_accept'))||(p.data.type==='answer'&&!callee&&!c.rows.some(x=>x.event.event_type==='camera_accept'))){if(client)await client.query('ROLLBACK');return res.status(403).json({error:'CALL_EVENT_FORBIDDEN'});}
  if(p.data.type==='heartbeat'&&state!=='accepted'){if(client)await client.query('ROLLBACK');return res.status(409).json({error:'CALL_NOT_ACCEPTED'});}
  if(p.data.type==='reject'&&(!callee||state!=='ringing')){if(client)await client.query('ROLLBACK');return res.status(403).json({error:'CALL_EVENT_FORBIDDEN'});}
  if(client){await client.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)',[c.chatId,req.user.id,azulCallBody(req.params.callId,'reject')]);await client.query('COMMIT');}
  else await azulInsertCallEvent(c.chatId,req.user.id,req.params.callId,p.data.type,p.data.payload||{});
 }catch(error){if(client)try{await client.query('ROLLBACK');}catch{}throw error;}finally{client?.release();}
 if(p.data.type==='reject')azulSendCallCancellationPush(c.callerId,req.params.callId).catch(error=>console.warn('AZUL_FCM_CANCEL_FAILED:',error.code||error.message));
 res.status(201).json({success:true});
}));
app.post('/api/calls/:callId/end',auth,asyncRoute(async(req,res)=>{
 const parsed=z.object({durationSeconds:z.number().int().min(0).max(7200).optional()}).strict().safeParse(req.body||{});
 if(!parsed.success)return res.status(400).json({error:'INVALID_CALL_DURATION'});
 const client=await pool.connect();let c=null;
 try{
  await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(req.params.callId)]);
  c=await azulCallContext(req.params.callId,req.user.id);
  if(!c){await client.query('ROLLBACK');return res.status(404).json({error:'CALL_NOT_FOUND'});}
  const hasTerminalEvent=c.rows.some(x=>['hangup','reject'].includes(x.event.event_type));
  if(!hasTerminalEvent)await client.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)',[c.chatId,req.user.id,azulCallBody(req.params.callId,'hangup',{duration_seconds:parsed.data.durationSeconds??null})]);
  await client.query('COMMIT');
 }catch(error){try{await client.query('ROLLBACK');}catch{}throw error;}finally{client.release();}
 azulSendCallCancellationPush(c.callerId===req.user.id?c.calleeId:c.callerId,req.params.callId).catch(error=>console.warn('AZUL_FCM_CANCEL_FAILED:',error.code||error.message));
 res.json({success:true});
}));
app.get('/api/realtime/turn-credentials',auth,asyncRoute(async(_req,res)=>{const iceServers=[{urls:'stun:stun.l.google.com:19302'}],urls=String(process.env.TURN_URLS||'').split(',').map(x=>x.trim()).filter(Boolean),secret=process.env.TURN_SHARED_SECRET||'';let turnConfigured=false;if(urls.length&&secret){const username=`${Math.floor(Date.now()/1000)+3600}:azul`,credential=crypto.createHmac('sha1',secret).update(username).digest('base64');iceServers.push({urls,username,credential});turnConfigured=true;}res.set('Cache-Control','no-store');res.json({iceServers,turnConfigured});}));
app.post('/api/chats/:chatId/audio/upload-url',auth,asyncRoute(async(req,res)=>{
 if(!spaces||!process.env.SPACES_BUCKET||!cdnBase())return res.status(503).json({error:'AUDIO_STORAGE_NOT_CONFIGURED'});const p=z.object({contentType:z.enum(AZUL_AUDIO_TYPES),size:z.number().int().positive().max(AZUL_AUDIO_MAX_BYTES)}).strict().safeParse(req.body);if(!p.success)return res.status(400).json({error:'INVALID_AUDIO'});
 const chat=await azulChatForMember(req.params.chatId,req.user.id);if(!chat)return res.status(404).json({error:'CHAT_NOT_FOUND'});const ext=({'audio/webm':'webm','audio/ogg':'ogg','audio/mp4':'m4a','audio/mpeg':'mp3','audio/aac':'aac'})[p.data.contentType],key='chats/'+chat.id+'/audio/'+req.user.id+'/'+crypto.randomUUID()+'.'+ext;
 const uploadUrl=await getSignedUrl(spaces,new PutObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:key,ContentType:p.data.contentType}),{expiresIn:300});res.json({uploadUrl,key,contentType:p.data.contentType,size:p.data.size,expiresIn:300});
}));
app.post('/api/chats/:chatId/audio/complete',auth,asyncRoute(async(req,res)=>{
 if(!spaces||!process.env.SPACES_BUCKET||!cdnBase())return res.status(503).json({error:'AUDIO_STORAGE_NOT_CONFIGURED'});const p=z.object({key:z.string().min(1).max(500),contentType:z.enum(AZUL_AUDIO_TYPES),size:z.number().int().positive().max(AZUL_AUDIO_MAX_BYTES),durationSeconds:z.number().int().min(1).max(600)}).strict().safeParse(req.body),chat=await azulChatForMember(req.params.chatId,req.user.id);
 if(!p.success||!chat||!p.data.key.startsWith('chats/'+chat.id+'/audio/'+req.user.id+'/'))return res.status(400).json({error:'INVALID_AUDIO_UPLOAD'});const h=await spaces.send(new HeadObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:p.data.key}));
 if(!h.ContentLength||h.ContentLength!==p.data.size||h.ContentLength>AZUL_AUDIO_MAX_BYTES||h.ContentType!==p.data.contentType)return res.status(400).json({error:'AUDIO_METADATA_MISMATCH'});await spaces.send(new PutObjectAclCommand({Bucket:process.env.SPACES_BUCKET,Key:p.data.key,ACL:'public-read'}));
 const voice={audioUrl:cdnBase()+'/'+p.data.key,duration_seconds:p.data.durationSeconds,content_type:p.data.contentType};
 const existing=await pool.query('SELECT id,sender_id,created_at,body FROM messages WHERE chat_id=$1 AND sender_id=$2 AND body LIKE $3 ORDER BY created_at ASC LIMIT 1',[chat.id,req.user.id,AZUL_VOICE_PREFIX+'%'+p.data.key+'%']);
 if(existing.rowCount){let prior={};try{prior=JSON.parse(existing.rows[0].body.slice(AZUL_VOICE_PREFIX.length));}catch{}return res.status(200).json({message:{id:existing.rows[0].id,sender_id:existing.rows[0].sender_id,created_at:existing.rows[0].created_at,type:'voice',...prior},duplicate:true});}
 const saved=await pool.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3) RETURNING id,sender_id,created_at',[chat.id,req.user.id,AZUL_VOICE_PREFIX+JSON.stringify({...voice,storage_key:p.data.key})]);res.status(201).json({message:{...saved.rows[0],type:'voice',...voice}});

}));

app.post('/api/chats/:chatId/read', auth, asyncRoute(async (req, res) => {
  const member=await pool.query('SELECT 1 FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)',[req.params.chatId,req.user.id]);
  if(!member.rowCount)return res.status(404).json({error:'CHAT_NOT_FOUND'});
  await pool.query(`INSERT INTO chat_read_states(chat_id,user_id,last_read_at) VALUES($1,$2,now()) ON CONFLICT(chat_id,user_id) DO UPDATE SET last_read_at=GREATEST(chat_read_states.last_read_at,EXCLUDED.last_read_at)`,[req.params.chatId,req.user.id]);
  res.json({success:true,unreadCount:0});
}));

app.get('/api/chats/:chatId/messages', auth, asyncRoute(async (req, res) => {
  const member = await pool.query('SELECT 1 FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)', [req.params.chatId, req.user.id]);
  if (!member.rowCount) return res.status(404).json({ error: 'CHAT_NOT_FOUND' });
  const result = await pool.query('SELECT id,sender_id,body,created_at FROM (SELECT id,sender_id,body,created_at FROM messages WHERE chat_id=$1 ORDER BY created_at DESC,id DESC LIMIT 500) recent_messages ORDER BY created_at ASC,id ASC', [req.params.chatId]);
  const groupedCalls=new Map();
  for(const row of result.rows)if(row.body.startsWith(AZUL_CALL_PREFIX)){try{const ev=JSON.parse(row.body.slice(AZUL_CALL_PREFIX.length));if(!groupedCalls.has(ev.call_id))groupedCalls.set(ev.call_id,[]);groupedCalls.get(ev.call_id).push({...ev,sender_id:row.sender_id,created_at:row.created_at});}catch{}}
  const messages=result.rows.filter(row=>!row.body.startsWith(AZUL_CALL_PREFIX)).map(row=>{
    if(!row.body.startsWith(AZUL_VOICE_PREFIX))return {...row,type:'text'};
    try{return {...row,body:'',type:'voice',...JSON.parse(row.body.slice(AZUL_VOICE_PREFIX.length))};}catch{return {...row,body:'',type:'voice',audioUrl:'',duration_seconds:0};}
  });
  for(const [callId,events] of groupedCalls){const invite=events.find(e=>e.event_type==='invite');if(!invite)continue;const accepted=events.find(e=>e.event_type==='accept'),ended=events.find(e=>['hangup','reject'].includes(e.event_type));const start=accepted?.created_at||invite.created_at;const savedDuration=Number(ended?.payload?.duration_seconds);const measuredDuration=accepted&&ended?Math.max(0,Math.floor((new Date(ended.created_at)-new Date(start))/1000)):0;const durationSeconds=accepted&&ended&&Number.isFinite(savedDuration)&&savedDuration>=0?savedDuration:measuredDuration;messages.push({id:'call-'+callId,sender_id:invite.sender_id,created_at:invite.created_at,type:'call',call_type:invite.payload?.call_type||'audio',direction:invite.payload?.caller_id===req.user.id?'outgoing':'incoming',status:ended?(ended.event_type==='reject'?'rejected':'ended'):accepted?'active':'missed',duration_seconds:durationSeconds});}
  messages.sort((a,b)=>new Date(a.created_at)-new Date(b.created_at));res.json({messages});
}));

app.post('/api/chats/:chatId/messages', auth, asyncRoute(async (req, res) => {
let azulModerationSchemaPromise=null;
async function ensureAzulModerationSchema(){if(!azulModerationSchemaPromise)azulModerationSchemaPromise=pool.query("CREATE TABLE IF NOT EXISTS chat_moderation_flags(id BIGSERIAL PRIMARY KEY,chat_id UUID NOT NULL REFERENCES chats(id) ON DELETE CASCADE,message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,reason VARCHAR(40) NOT NULL,matched_terms JSONB NOT NULL DEFAULT '[]'::jsonb,status VARCHAR(20) NOT NULL DEFAULT 'pending',created_at TIMESTAMPTZ NOT NULL DEFAULT now(),reviewed_at TIMESTAMPTZ,reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,UNIQUE(message_id,reason))");return azulModerationSchemaPromise;}
const AZUL_MODERATION_TERMS=['sex','sexy','sexual','nude','naked','porn','porno','xxx','erotic','explicit','blowjob','orgasm','masturbat','fuck','dick','penis','vagina','pussy','boobs','breasts','sexe','nudite','baise','bite','chatte','seins','cul','جنس','جنسية','جنسي','اباحي','إباحية','عاري','عارية','تعري','استمناء','قضيب','مهبل','مؤخرة','طيز','زب','كس','نيك','seks','lucah','bogel','telanjang','pornografi','zakar','faraj','payudara','sexo','desnudo','desnuda','pornografía','pene','tetas','culo','çıplak','cinsel','سکس','سکسی','برهنہ','فحش'];
function azulDetectMessage(body){const text=String(body||'').normalize('NFKC').toLowerCase().replace(/[٠-٩]/g,d=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g,d=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[\u064b-\u065f\u0670ـ]/g,'');const hits=AZUL_MODERATION_TERMS.filter(t=>text.includes(t));const chunks=text.match(/[0-9+(). -]{8,26}/g)||[],phones=chunks.filter(x=>{const n=x.replace(/[^0-9]/g,'').length;return n>=8&&n<=15});return {sexual:[...new Set(hits)].slice(0,12),phones:[...new Set(phones)].slice(0,5)}}
async function flagAzulMessage(message){const found=azulDetectMessage(message.body);if(!found.sexual.length&&!found.phones.length)return;await ensureAzulModerationSchema();const entries=[];if(found.sexual.length)entries.push(['sexual_content',found.sexual]);if(found.phones.length)entries.push(['phone_number',found.phones]);for(const [reason,terms] of entries)await pool.query('INSERT INTO chat_moderation_flags(chat_id,message_id,sender_id,reason,matched_terms) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(message_id,reason) DO NOTHING',[message.chat_id,message.id,message.sender_id,reason,JSON.stringify(terms)])}

  const parsed = z.object({ body: z.string().trim().min(1).max(4000) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT' });
  const member = await pool.query('SELECT chat_kind FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)', [req.params.chatId, req.user.id]);
  if (!member.rowCount) return res.status(404).json({ error: 'CHAT_NOT_FOUND' });
  // Sending messages in publisher friend chats is temporarily free.
  const result = await pool.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3) RETURNING id,chat_id,sender_id,body,created_at', [req.params.chatId, req.user.id, parsed.data.body]);
  await flagAzulMessage(result.rows[0]).catch(error=>console.error('AZUL_CHAT_MODERATION_SCAN_FAILED',error.message));
  res.status(201).json({ message: result.rows[0] });
}));


// Cloud-first account state and profile actions.
app.get('/api/me/account-state', auth, asyncRoute(async (req, res) => {
  const r = await pool.query('SELECT visibility, account_state FROM profiles WHERE user_id=$1', [req.user.id]);
  res.json({ accountState: r.rows[0] || { visibility: 'public', account_state: 'active' } });
}));

app.patch('/api/me/account-action', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ action: z.enum(['start_again','hide_profile','take_break','met_partner','resume','delete_account']) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_ACTION' });
  const action = parsed.data.action;
  if (action === 'delete_account') {
    const client = await pool.connect();
    let requestedAt;
    try {
      await client.query('BEGIN');
      const result = await client.query(
        "UPDATE users SET status='deleted',deletion_requested_at=now() WHERE id=$1 AND status='active' RETURNING deletion_requested_at",
        [req.user.id]
      );
      if (!result.rowCount) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'ACCOUNT_NOT_ACTIVE' });
      }
      requestedAt = result.rows[0].deletion_requested_at;
      await client.query("UPDATE profiles SET visibility='private',account_state='paused',updated_at=now() WHERE user_id=$1", [req.user.id]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    const deletionDate = new Date(new Date(requestedAt).getTime() + 14 * 24 * 60 * 60 * 1000);
    return res.json({ success: true, deletionScheduledAt: deletionDate.toISOString(), gracePeriodDays: 14 });
  } else if (action === 'start_again') {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM likes WHERE from_user_id=$1', [req.user.id]);
      await client.query('DELETE FROM profile_actions WHERE actor_id=$1', [req.user.id]);
      await client.query('DELETE FROM compliments WHERE sender_id=$1', [req.user.id]);
      await client.query("UPDATE profiles SET visibility='public',account_state='active',updated_at=now() WHERE user_id=$1", [req.user.id]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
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
  const targetId = req.params.targetId;
  const parsed = z.object({ action: z.enum(['pass','compliment']) }).safeParse(req.body);
  if (!parsed.success || !z.string().uuid().safeParse(targetId).success || targetId === req.user.id)
    return res.status(400).json({ error: 'INVALID_ACTION' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query(`SELECT u.id FROM users u JOIN profiles p ON p.user_id=u.id WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'`,[targetId]);
    if (!target.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'PROFILE_NOT_AVAILABLE'}); }
    const ids = [req.user.id, targetId].sort();
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', ids);
    if (parsed.data.action === 'pass') {
      await client.query('DELETE FROM likes WHERE from_user_id=$1 AND to_user_id=$2', [req.user.id, targetId]);
    }
    await client.query(
      'INSERT INTO profile_actions(actor_id,target_id,action) VALUES($1,$2,$3) ON CONFLICT(actor_id,target_id,action) DO NOTHING',
      [req.user.id, targetId, parsed.data.action]
    );
    await client.query('COMMIT');
    res.status(201).json({ success: true, action: parsed.data.action });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));
app.delete('/api/me/profile-actions/:targetId', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.targetId).success || req.params.targetId === req.user.id)
    return res.status(400).json({ error: 'INVALID_PROFILE_ID' });
  await pool.query("DELETE FROM profile_actions WHERE actor_id=$1 AND target_id=$2 AND action='pass'", [req.user.id, req.params.targetId]);
  res.json({ success: true });
}));
app.delete('/api/me/profile-actions', auth, asyncRoute(async (req, res) => {
  await pool.query("DELETE FROM profile_actions WHERE actor_id=$1 AND action='pass'", [req.user.id]);
  res.json({ success: true });
}));


// Cloud-persisted onboarding settings. The client merges onboardingProfile into
// the existing JSON object before PUT, so unrelated settings remain intact.
app.get('/api/me/settings', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    'SELECT settings FROM user_settings WHERE user_id=$1', [req.user.id]
  );
  const settings = { ...(result.rows[0]?.settings || {}) };
  const expiresAt = settings.azulVipExpiresAt ? new Date(settings.azulVipExpiresAt) : null;
  settings.azulVipActive = settings.azulVipActive === true &&
    (!!expiresAt && Number.isFinite(expiresAt.getTime()) && expiresAt.getTime() > Date.now());
  res.set('Cache-Control','no-store');
  res.json({ settings });
}));

app.put('/api/me/settings', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ settings: z.record(z.string(), z.unknown()) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_SETTINGS' });
  const incoming = { ...parsed.data.settings };
  delete incoming.passcode;
  // Subscription entitlements are server-owned; ordinary profile/settings updates
  // must never extend, create, or revive a paid membership.
  for (const key of ['azulVipActive','azulVipPlanKey','azulVipStartedAt','azulVipExpiresAt']) delete incoming[key];
  const result = await pool.query(
    `INSERT INTO user_settings(user_id, settings, updated_at)
     VALUES($1, $2::jsonb, now())
     ON CONFLICT(user_id) DO UPDATE
       SET settings=(user_settings.settings - 'passcode') || $2::jsonb, updated_at=now()
     RETURNING settings, updated_at`,
    [req.user.id, JSON.stringify(incoming)]
  );
  res.json({ success: true, ...result.rows[0] });
}));

app.post('/api/me/vip-subscription/activate', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ planKey: z.enum(['weekly','monthly','diamond']) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_SUBSCRIPTION_PLAN' });
  const planKey = parsed.data.planKey;
  const result = await pool.query(
    `INSERT INTO user_settings(user_id,settings,updated_at)
     VALUES(
       $1,
       jsonb_build_object(
         'azulVipActive',true,
         'azulVipPlanKey',$2::text,
         'azulVipStartedAt',NOW(),
         'azulVipExpiresAt',CASE
           WHEN $2='weekly' THEN (NOW()+INTERVAL '7 days')::text
           WHEN $2='monthly' THEN (NOW()+INTERVAL '30 days')::text
           WHEN $2='diamond' THEN (NOW()+INTERVAL '1 year')::text
           ELSE NULL
         END
       ),
       NOW()
     )
     ON CONFLICT(user_id) DO UPDATE SET
       settings=(user_settings.settings - 'azulVipActive' - 'azulVipPlanKey' - 'azulVipStartedAt' - 'azulVipExpiresAt')
         || EXCLUDED.settings,
       updated_at=NOW()
     RETURNING settings`,
    [req.user.id,planKey]
  );
  res.set('Cache-Control','no-store');
  res.status(201).json({ success:true, settings:result.rows[0].settings });
}));

// Return stored face coordinates for a public profile photo.
// The URL must already belong to a registered profile_photos row.
app.get('/api/photos/face', auth, asyncRoute(async (req, res) => {
  const photoUrl = String(req.query.url || '');
  if (!photoUrl || photoUrl.length > 2048)
    return res.status(400).json({ error: 'INVALID_PHOTO_URL' });
  const result = await pool.query(
    `SELECT face_x, face_y, face_width, face_height, face_outline, face_detection_status
       FROM profile_photos WHERE public_url=$1 LIMIT 1`,
    [photoUrl]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'PHOTO_NOT_FOUND' });
  const row = result.rows[0];
  const detected = row.face_detection_status === 'detected' &&
    [row.face_x, row.face_y, row.face_width, row.face_height].every(v => v !== null && Number.isFinite(Number(v)));
  res.set('Cache-Control', 'private, max-age=300');
  res.json({
    detected,
    status: row.face_detection_status,
    face: detected ? {
      x: Number(row.face_x), y: Number(row.face_y),
      width: Number(row.face_width), height: Number(row.face_height), outline: row.face_outline || null
    } : null
  });
}));

// List the signed-in user's public profile photos.
app.get('/api/me/photos', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id, public_url AS url, position, is_primary AS "isPrimary",
            content_type AS "contentType", byte_size AS "byteSize", created_at,
            face_x AS "faceX", face_y AS "faceY", face_width AS "faceWidth",
            face_height AS "faceHeight", face_outline AS "faceOutline",
            face_detection_status AS "faceDetectionStatus"
       FROM profile_photos WHERE user_id=$1 ORDER BY position, created_at`,
    [req.user.id]
  );
  res.json({ photos: result.rows });
}));

// Public profile photo upload: browser uploads directly to Spaces, then /complete
// verifies the object before it is added to the user's album.
app.post('/api/me/photos/upload-url', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET || !cdnBase())
    return res.status(503).json({ error: 'PHOTO_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    contentType: z.enum(PHOTO_TYPES),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_IMAGE' });
  const count = await pool.query(
    'SELECT count(*)::int AS n FROM profile_photos WHERE user_id=$1', [req.user.id]
  );
  if (count.rows[0].n >= PHOTO_MAX_COUNT)
    return res.status(409).json({ error: 'PHOTO_LIMIT_REACHED', maxPhotos: PHOTO_MAX_COUNT });
  const ext = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' })[parsed.data.contentType];
  const key = `users/${req.user.id}/${crypto.randomUUID()}.${ext}`;
  // Upload first; /complete applies public-read server-side.
  // The mobile client does not need to send an x-amz-acl header.
  const command = new PutObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: key,
    ContentType: parsed.data.contentType
  });
  const uploadUrl = await getSignedUrl(spaces, command, { expiresIn: 300 });
  res.json({ uploadUrl, publicUrl: `${cdnBase()}/${key}`, key, contentType: parsed.data.contentType, size: parsed.data.size, expiresIn: 300 });
}));

app.post('/api/me/photos/complete', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET || !cdnBase())
    return res.status(503).json({ error: 'PHOTO_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    key: z.string().min(1).max(500),
    contentType: z.enum(PHOTO_TYPES),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success || !parsed.data.key.startsWith(`users/${req.user.id}/`))
    return res.status(400).json({ error: 'INVALID_PHOTO_UPLOAD' });

  const head = await spaces.send(new HeadObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: parsed.data.key
  }));
  if (!head.ContentLength || head.ContentLength !== parsed.data.size ||
      head.ContentLength > PHOTO_MAX_BYTES || head.ContentType !== parsed.data.contentType)
    return res.status(400).json({ error: 'PHOTO_METADATA_MISMATCH' });

  // Keep the uploaded original immutable. Apply conservative, non-generative sharpening
  // to every profile photo; only enlarge images whose long edge is below 2K.
  const displayPhoto = await prepareProfilePhotoForDisplay(parsed.data.key, parsed.data.contentType);
  // Detect on the final display image so face coordinates match what users see.
  const faceResult = await detectFaceForPhotoObject(displayPhoto.objectKey);
  const face = faceResult.face;
  let marriagePhoto = { objectKey: displayPhoto.objectKey, adjusted: false };
  if (faceResult.status === 'detected' && Number.isFinite(faceResult.foreheadTopRatio)) {
    try {
      marriagePhoto = await createMarriageSafePhoto(displayPhoto.objectKey, faceResult.foreheadTopRatio);
    } catch (marriageError) {
      // Marriage-only preprocessing must never block the user's photo upload or registration.
      console.warn('AZUL marriage photo preprocessing failed; keeping original display photo:', marriageError?.message || marriageError);
    }
  }

  // Profile photos are public in the app. Apply the ACL with server credentials,
  // not from the customer's phone. Verification selfies remain private.
  await spaces.send(new PutObjectAclCommand({
    Bucket: process.env.SPACES_BUCKET,
    Key: displayPhoto.objectKey,
    ACL: 'public-read'
  }));
  if (marriagePhoto.adjusted) await spaces.send(new PutObjectAclCommand({ Bucket: process.env.SPACES_BUCKET, Key: marriagePhoto.objectKey, ACL: 'public-read' }));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [req.user.id]);
    const count = await client.query(
      'SELECT count(*)::int AS n FROM profile_photos WHERE user_id=$1', [req.user.id]
    );
    if (count.rows[0].n >= PHOTO_MAX_COUNT) {
      await client.query('ROLLBACK');
      for (const key of new Set([displayPhoto.objectKey, displayPhoto.originalObjectKey || parsed.data.key])) {
        try { await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: key })); }
        catch (cleanupError) { console.error('AZUL rejected photo cleanup failed:', cleanupError); }
      }
      return res.status(409).json({ error: 'PHOTO_LIMIT_REACHED', maxPhotos: PHOTO_MAX_COUNT });
    }
    const position = count.rows[0].n;
    const isPrimary = position === 0;
    if (isPrimary) await client.query(
      'UPDATE profile_photos SET is_primary=false WHERE user_id=$1', [req.user.id]
    );
    const publicUrl = `${cdnBase()}/${displayPhoto.objectKey}`;
    const inserted = await client.query(
      `INSERT INTO profile_photos
         (user_id, object_key, original_object_key, public_url, content_type, byte_size, position, is_primary,
          face_x, face_y, face_width, face_height, face_outline, face_detection_status, face_model, face_detected_at,
          forehead_top_ratio, marriage_object_key, marriage_public_url, marriage_processing_status)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
              CASE WHEN $16 THEN now() ELSE NULL END,$17,$18,$19,$20)
       RETURNING id, public_url AS url, position, is_primary AS "isPrimary",
                 face_x AS "faceX", face_y AS "faceY",
                 face_width AS "faceWidth", face_height AS "faceHeight",
                 face_detection_status AS "faceDetectionStatus", forehead_top_ratio AS "foreheadTopRatio",
                 marriage_public_url AS "marriageUrl", marriage_processing_status AS "marriageProcessingStatus"`,
      [req.user.id, displayPhoto.objectKey, displayPhoto.originalObjectKey, publicUrl, displayPhoto.contentType, displayPhoto.byteSize,
       position, isPrimary, face?.x ?? null, face?.y ?? null,
       face?.width ?? null, face?.height ?? null, face?.outline ? JSON.stringify(face.outline) : null, faceResult.status,
       faceResult.status === 'detected' ? 'mediapipe_face_landmarker' : null,
       faceResult.status === 'detected', faceResult.foreheadTopRatio ?? null, marriagePhoto.objectKey,
       `${cdnBase()}/${marriagePhoto.objectKey}`, marriagePhoto.adjusted ? 'ready' : 'unchanged']
    );
    if (isPrimary) await client.query(
      'UPDATE profiles SET avatar_url=$2, updated_at=now() WHERE user_id=$1',
      [req.user.id, publicUrl]
    );
    await client.query('COMMIT');
    res.status(201).json({ photo: inserted.rows[0], faceDetection: faceResult.status, image: { width: displayPhoto.width, height: displayPhoto.height, format: displayPhoto.format, byteSize: displayPhoto.byteSize, maxEdge: displayPhoto.enhanced ? PHOTO_MAX_EDGE : Math.max(displayPhoto.width, displayPhoto.height), aiUpscaled: false, naturallyEnhanced: displayPhoto.enhanced, originalPreserved: Boolean(displayPhoto.originalObjectKey) } });
  } catch (error) {
    await client.query('ROLLBACK');
    if (displayPhoto.originalObjectKey) {
      try { await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: displayPhoto.objectKey })); }
      catch (cleanupError) { console.error('AZUL failed derivative cleanup:', cleanupError); }
    }
    throw error;
  } finally {
    client.release();
  }
}));

// Change the primary photo using a database transaction and keep profiles.avatar_url in sync.
app.patch('/api/me/photos/:photoId/primary', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.photoId).success)
    return res.status(400).json({ error: 'INVALID_PHOTO_ID' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query(
      'SELECT id, public_url FROM profile_photos WHERE id=$1 AND user_id=$2 FOR UPDATE',
      [req.params.photoId, req.user.id]
    );
    if (!selected.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PHOTO_NOT_FOUND' });
    }
    await client.query('UPDATE profile_photos SET is_primary=false WHERE user_id=$1', [req.user.id]);
    await client.query('UPDATE profile_photos SET is_primary=true WHERE id=$1 AND user_id=$2', [req.params.photoId, req.user.id]);
    await client.query(
      'UPDATE profiles SET avatar_url=$2, updated_at=now() WHERE user_id=$1',
      [req.user.id, selected.rows[0].public_url]
    );
    await client.query('COMMIT');
    res.json({ success: true, photoId: req.params.photoId, avatarUrl: selected.rows[0].public_url });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}));

// Delete only a photo owned by the signed-in user; promote the next photo if needed.
app.delete('/api/me/photos/:photoId', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.photoId).success)
    return res.status(400).json({ error: 'INVALID_PHOTO_ID' });
  const client = await pool.connect();
  let removed;
  let nextPrimary;
  try {
    await client.query('BEGIN');
    const found = await client.query(
      'SELECT id, object_key, original_object_key, is_primary FROM profile_photos WHERE id=$1 AND user_id=$2 FOR UPDATE',
      [req.params.photoId, req.user.id]
    );
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PHOTO_NOT_FOUND' });
    }
    removed = found.rows[0];
    await client.query('DELETE FROM profile_photos WHERE id=$1 AND user_id=$2', [req.params.photoId, req.user.id]);
    const remaining = await client.query(
      'SELECT id, object_key, public_url FROM profile_photos WHERE user_id=$1 ORDER BY position, created_at FOR UPDATE',
      [req.user.id]
    );
    if (removed.is_primary && remaining.rowCount) {
      nextPrimary = remaining.rows[0];
      await client.query('UPDATE profile_photos SET is_primary=false WHERE user_id=$1', [req.user.id]);
      await client.query('UPDATE profile_photos SET is_primary=true, position=0 WHERE id=$1', [nextPrimary.id]);
      await client.query('UPDATE profiles SET avatar_url=$2, updated_at=now() WHERE user_id=$1', [req.user.id, nextPrimary.public_url]);
    } else if (removed.is_primary) {
      await client.query('UPDATE profiles SET avatar_url=NULL, updated_at=now() WHERE user_id=$1', [req.user.id]);
    }
    // Compact positions without changing image bytes or quality.
    await client.query(
      `WITH ordered AS (SELECT id, row_number() OVER (ORDER BY is_primary DESC, position, created_at)-1 AS new_position
                        FROM profile_photos WHERE user_id=$1)
       UPDATE profile_photos p SET position=ordered.new_position FROM ordered WHERE p.id=ordered.id`,
      [req.user.id]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
  if (spaces && process.env.SPACES_BUCKET && removed?.object_key) {
    for (const key of new Set([removed.object_key, removed.original_object_key].filter(Boolean))) {
      try { await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: key })); }
      catch (error) { console.error('AZUL photo object cleanup failed:', error); }
    }
  }
  res.json({ success: true, deletedPhotoId: req.params.photoId, primaryPhoto: nextPrimary ? { id: nextPrimary.id, url: nextPrimary.public_url } : null });
}));

// Private selfie verification upload. The object is deliberately NOT public-read
// and no CDN/public URL is returned to the app.
app.post('/api/me/verification/selfie-upload-url', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET)
    return res.status(503).json({ error: 'VERIFICATION_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    contentType: z.enum(PHOTO_TYPES),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_SELFIE' });
  const ext = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' })[parsed.data.contentType];
  const key = `verification/${req.user.id}/${crypto.randomUUID()}.${ext}`;
  const uploadUrl = await getSignedUrl(spaces, new PutObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: key, ContentType: parsed.data.contentType
  }), { expiresIn: 300 });
  res.json({ uploadUrl, key, contentType: parsed.data.contentType, size: parsed.data.size, expiresIn: 300 });
}));

app.post('/api/me/verification/selfie-complete', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET)
    return res.status(503).json({ error: 'VERIFICATION_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    key: z.string().min(1).max(500),
    contentType: z.enum(PHOTO_TYPES),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success || !parsed.data.key.startsWith(`verification/${req.user.id}/`))
    return res.status(400).json({ error: 'INVALID_SELFIE_UPLOAD' });

  const head = await spaces.send(new HeadObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: parsed.data.key
  }));
  if (!head.ContentLength || head.ContentLength !== parsed.data.size ||
      head.ContentLength > PHOTO_MAX_BYTES || head.ContentType !== parsed.data.contentType)
    return res.status(400).json({ error: 'SELFIE_METADATA_MISMATCH' });

  await pool.query(
    `INSERT INTO verification_submissions
       (user_id, selfie_object_key, content_type, byte_size, status, submitted_at, reviewed_at, updated_at)
     VALUES($1,$2,$3,$4,'pending',now(),NULL,now())
     ON CONFLICT(user_id) DO UPDATE SET
       selfie_object_key=EXCLUDED.selfie_object_key,
       content_type=EXCLUDED.content_type,
       byte_size=EXCLUDED.byte_size,
       status='pending', submitted_at=now(), reviewed_at=NULL, updated_at=now()`,
    [req.user.id, parsed.data.key, head.ContentType, head.ContentLength]
  );
  res.status(201).json({ success: true, status: 'pending' });
}));

app.use((err, _req, res, _next) => {
  console.error(err);
  if (err && err.message === 'Origin not allowed') return res.status(403).json({ error: 'CORS_ORIGIN_NOT_ALLOWED' });
  res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
});
async function repairExistingProfilePhotoPermissions() {
  if (!spaces || !process.env.SPACES_BUCKET) return;
  const result = await pool.query('SELECT object_key FROM profile_photos ORDER BY created_at');
  let repaired = 0;
  for (const row of result.rows) {
    try {
      await spaces.send(new PutObjectAclCommand({
        Bucket: process.env.SPACES_BUCKET,
        Key: row.object_key,
        ACL: 'public-read'
      }));
      repaired++;
    } catch (error) {
      // Do not prevent the API from starting if an old object cannot be updated.
      console.error('Could not make profile photo public:', row.object_key, error.name, error.message);
    }
  }
  console.log(`Profile photo permissions checked: ${repaired}/${result.rows.length}`);
}

ensureOnboardingTables()
  .then(async () => {
    await purgeExpiredAzulAccounts();
    await purgeExpiredIncompleteRegistrations();
    const incompleteSweep=setInterval(()=>purgeExpiredIncompleteRegistrations().catch(error=>
      console.error('AZUL incomplete registration sweep failed:',error.message)
    ),5*60*1000);
    incompleteSweep.unref?.();
    const deletionSweep=setInterval(()=>purgeExpiredAzulAccounts().catch(error=>
      console.error('AZUL account deletion sweep failed:',error.message)
    ),60*60*1000);
    deletionSweep.unref?.();
    app.listen(port, () => {
      console.log(`AZUL API listening on ${port}`);
      repairExistingProfilePhotoPermissions().catch(error =>
        console.error('Profile photo permission repair failed:', error.message)
      );
      // Existing profiles are scanned gradually after the API is online.
      const legacyFaceSweep = setInterval(backfillLegacyProfilePhotoFaces, 30000);
      legacyFaceSweep.unref?.();
      backfillLegacyProfilePhotoFaces().catch(error =>
        console.error('Initial legacy face scan failed:', error.message)
      );
    });
  })
  .catch(error => { console.error('AZUL database initialization failed:', error); process.exit(1); });
, '', 'i'),age=$3,gender=COALESCE($4,gender),country=$5 WHERE id=$1",[req.params.userId,d.fullName,d.age,d.gender??null,d.country]);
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
// Provision GeoNames data automatically when a fresh server has no local directory files.
const AZUL_GEO_DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data');
async function ensureAzulGeoData() {
  const countryFile = path.join(AZUL_GEO_DATA_DIR, 'countryInfo.txt');
  const cityFile = path.join(AZUL_GEO_DATA_DIR, 'cities500.txt');
  if (existsSync(countryFile) && existsSync(cityFile)) return;
  try {
    mkdirSync(AZUL_GEO_DATA_DIR, { recursive: true });
    const fetchText = async (url) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error('GeoNames download failed: ' + response.status);
      return Buffer.from(await response.arrayBuffer());
    };
    if (!existsSync(countryFile)) {
      const data = await fetchText('https://download.geonames.org/export/dump/countryInfo.txt');
      writeFileSync(countryFile, data);
    }
    if (!existsSync(cityFile)) {
      const archivePath = path.join(AZUL_GEO_DATA_DIR, 'cities500.zip');
      const archive = await fetchText('https://download.geonames.org/export/dump/cities500.zip');
      writeFileSync(archivePath, archive);
      execFileSync('python3', ['-c',
        "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); z.extract('cities500.txt', sys.argv[2])",
        archivePath, AZUL_GEO_DATA_DIR
      ], { stdio: 'pipe' });
    }
  } catch (error) {
    console.error('AZUL city directory auto-provision failed:', error.message);
  }
}
await ensureAzulGeoData();
const azulCountryCodes = new Map();
const normalizeAzulCountry = (value) => String(value || '')
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/gi, ' ')
  .trim()
  .toLocaleLowerCase();
const addAzulCountryAlias = (alias, code) => {
  const exact = String(alias || '').trim().toLocaleLowerCase();
  const normalized = normalizeAzulCountry(alias);
  if (exact) azulCountryCodes.set(exact, code);
  if (normalized) azulCountryCodes.set(normalized, code);
};
try {
  const countryInfo = readFileSync(path.join(AZUL_GEO_DATA_DIR, 'countryInfo.txt'), 'utf8');
  for (const line of countryInfo.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const cols = line.split('\t');
    const code = (cols[0] || '').trim().toUpperCase();
    const iso3 = (cols[1] || '').trim().toUpperCase();
    if (!code) continue;
    // GeoNames countryInfo: ISO2, ISO3 and English country name.
    addAzulCountryAlias(code, code);
    if (iso3) addAzulCountryAlias(iso3, code);
    addAzulCountryAlias(cols[4], code);
  }
} catch (error) { console.error('AZUL city directory country metadata unavailable:', error.message); }
// Match the exact English labels used by the AZUL onboarding country picker.
const azulCountryAliases = [
  ['Iran, Islamic Republic of', 'IR'],
  ['Holy See (Vatican City State)', 'VA'],
  ['Congo, The Democratic Republic of the', 'CD'],
  ['Brunei Darussalam', 'BN'],
  ['Bolivia, Plurinational State of', 'BO'],
  ['Taiwan, Province of China', 'TW'],
  ['Tanzania, United Republic of', 'TZ'],
  ['Russian Federation', 'RU'],
  ["Côte d'Ivoire", 'CI'],
  ['Syrian Arab Republic', 'SY'],
  ['Palestine, State of', 'PS'],
  ['Venezuela, Bolivarian Republic of', 'VE'],
  ['Viet Nam', 'VN'],
  ['Korea, Republic of', 'KR'],
  ["Korea, Democratic People's Republic of", 'KP'],
  ["Lao People's Democratic Republic", 'LA'],
  ['Moldova, Republic of', 'MD'],
  ['Micronesia, Federated States of', 'FM'],
  ['Macao', 'MO'],
  ['Curaçao', 'CW'],
  ['Åland Islands', 'AX'],
  ['Czechia', 'CZ'],
  ['Türkiye', 'TR'],
  ['Cabo Verde', 'CV'],
  ['North Macedonia', 'MK'],
  ['Bonaire, Sint Eustatius and Saba', 'BQ'],
  ['Western Sahara', 'EH'],
  ['French Southern Territories', 'TF'],
  ['British Indian Ocean Territory', 'IO'],
  ['United States Minor Outlying Islands', 'UM'],
  ['Falkland Islands (Malvinas)', 'FK'],
  ['Virgin Islands, U.S.', 'VI'],
  ['Virgin Islands, British', 'VG'],
  ['South Georgia and the South Sandwich Islands', 'GS'],
  ['Saint Martin (French part)', 'MF'],
  ['Sint Maarten (Dutch part)', 'SX'],
  ['Saint Barthélemy', 'BL'],
  ['Saint Pierre and Miquelon', 'PM'],
  ['Saint Helena, Ascension and Tristan da Cunha', 'SH'],
  ['Réunion', 'RE'],
  ['French Polynesia', 'PF'],
  ['Guadeloupe', 'GP'],
  ['French Guiana', 'GF'],
  ['New Caledonia', 'NC'],
  ['Wallis and Futuna', 'WF'],
  ['Cocos (Keeling) Islands', 'CC'],
  ['Christmas Island', 'CX'],
  ['Norfolk Island', 'NF'],
  ['Heard Island and McDonald Islands', 'HM'],
  ['Bouvet Island', 'BV'],
  ['Svalbard and Jan Mayen', 'SJ'],
  ['Jersey', 'JE'],
  ['Guernsey', 'GG'],
  ['Isle of Man', 'IM'],
  ['Puerto Rico', 'PR'],
  ['Guam', 'GU'],
  ['American Samoa', 'AS'],
  ['Northern Mariana Islands', 'MP'],
  ['Cook Islands', 'CK'],
  ['Tokelau', 'TK'],
  ['Niue', 'NU'],
  ['Pitcairn', 'PN'],
  ['Turks and Caicos Islands', 'TC'],
  ['Cayman Islands', 'KY'],
  ['Bermuda', 'BM'],
  ['Gibraltar', 'GI'],
  ['Faroe Islands', 'FO'],
  ['Greenland', 'GL'],
  ['Aruba', 'AW'],
  ['Anguilla', 'AI'],
  ['Congo', 'CG'],
  ['Palestine', 'PS'],
  ['Turkiye', 'TR'],
  ['DR Congo', 'CD'],
  ['Democratic Republic of the Congo', 'CD']
];
for (const [alias, code] of azulCountryAliases) addAzulCountryAlias(alias, code);

const azulCitiesByCountry = new Map();
try {
  const cityRows = readFileSync(path.join(AZUL_GEO_DATA_DIR, 'cities500.txt'), 'utf8');
  for (const line of cityRows.split(/\r?\n/)) {
    if (!line) continue;
    const cols = line.split('\t');
    const code = (cols[8] || '').trim().toUpperCase();
    const name = (cols[1] || '').trim();
    const ascii = (cols[2] || '').trim();
    if (!code || !name || cols[6] !== 'P') continue;
    if (!azulCitiesByCountry.has(code)) azulCitiesByCountry.set(code, new Map());
    const names = azulCitiesByCountry.get(code);
    // Prefer GeoNames ASCII names so the onboarding city picker is English-only.
    const displayName = ascii || name;
    names.set(displayName.toLocaleLowerCase(), displayName);
  }
} catch (error) { console.error('AZUL city directory data unavailable:', error.message); }
app.get('/api/public/cities', (req, res) => {
  const countryInput = String(req.query.country || '').trim();
  const country = countryInput.toLocaleLowerCase();
  const normalizedCountry = normalizeAzulCountry(countryInput);
  const query = String(req.query.q || '').trim().toLocaleLowerCase();
  if (!countryInput || countryInput.length > 100 || query.length > 100) return res.status(400).json({ error: 'COUNTRY_REQUIRED' });
  const code = azulCountryCodes.get(country) || azulCountryCodes.get(normalizedCountry);
  const names = code ? azulCitiesByCountry.get(code) : null;
  if (!names) return res.json({ cities: [], total: 0, country: countryInput, countryCode: code || null });
  const cities = [...names.values()].filter(name => !query || name.toLocaleLowerCase().includes(query)).sort((a, b) => a.localeCompare(b, 'en'));
  res.set('Cache-Control', 'public, max-age=86400');
  res.json({ cities: cities.slice(0, 2000), total: cities.length, country: countryInput, countryCode: code });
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
      await client.query('DELETE FROM users WHERE id=$1 AND registration_completed=FALSE', [existing.rows[0].id]);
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
    `SELECT u.age,u.gender,u.country,p.city,us.settings->'onboardingProfile' AS onboarding,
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
    `UPDATE users
        SET country=COALESCE(NULLIF(BTRIM($2::text),''),country),
            registration_completed=TRUE,
            registration_started_at=NULL
      WHERE id=$1 AND status='active'
      RETURNING id,full_name,email,age,gender,country,created_at`,
    [req.user.id, typeof ob.country === 'string' ? ob.country.trim() : '']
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
  const r = await pool.query(
    `SELECT COALESCE((settings->>'azulVipActive')::boolean,false)
       AND (NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL
             AND (settings->>'azulVipExpiresAt')::timestamptz > NOW())
       ) AS active
       FROM user_settings WHERE user_id=$1`,
    [req.user.id]
  );
  res.set('Cache-Control','no-store');
  res.json({ vipActive: !!r.rows[0]?.active, source: 'server_expiring_entitlement' });
}));

app.get('/api/me', auth, asyncRoute(async (req, res) => {
  // Resolve the avatar from the canonical primary album photo first. This keeps
  // the profile header on the same exact display image across every UI language,
  // even if an older profiles.avatar_url value was left stale.
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.email,u.age,u.gender,u.country,p.bio,
            COALESCE(primary_photo.public_url,p.avatar_url,'') AS avatar_url,
            p.city,p.verified,
            COALESCE(us.settings->'onboardingProfile','{}'::jsonb) AS onboarding_profile
       FROM users u
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN user_settings us ON us.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT pp.public_url
           FROM profile_photos pp
          WHERE pp.user_id=u.id
          ORDER BY pp.is_primary DESC,pp.position,pp.created_at
          LIMIT 1
       ) primary_photo ON TRUE
      WHERE u.id=$1`,
    [req.user.id]
  );
  res.set('Cache-Control','no-store, no-cache, must-revalidate');
  res.json({ user: result.rows[0] });
}));

// Boost activation is stored in PostgreSQL so it survives app restarts and devices.
// Update the account's login email from authenticated settings.
app.patch('/api/me/email', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    email: z.string().trim().email().max(254).transform(value => value.toLowerCase())
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_EMAIL' });
  const email = parsed.data.email;
  const result = await pool.query(
    'UPDATE users SET email=$2 WHERE id=$1 RETURNING id,full_name,email',
    [req.user.id, email]
  ).catch(error => {
    if (error.code === '23505') return { duplicateEmail: true };
    throw error;
  });
  if (result?.duplicateEmail) return res.status(409).json({ error: 'EMAIL_ALREADY_REGISTERED' });
  if (!result.rowCount) return res.status(404).json({ error: 'ACCOUNT_NOT_FOUND' });
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, user: result.rows[0], token: tokenFor(result.rows[0]) });
}));

async function azulGetBoostQuota(db, userId) {
  const account = await db.query(
    `SELECT
       (COALESCE((settings->>'azulVipActive')::boolean,false)
         AND (NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL AND (settings->>'azulVipExpiresAt')::timestamptz > NOW())) AS vip_active,
       LOWER(COALESCE(settings->>'azulVipPlanKey',settings->>'azulVipPlan',
         settings->>'azulSubscriptionPlan',settings->>'subscriptionPlan',
         settings->>'membershipPlan','')) AS plan_key
     FROM user_settings WHERE user_id=$1`,
    [userId]
  );
  const vipActive = !!account.rows[0]?.vip_active;
  const planKey = String(account.rows[0]?.plan_key || '').trim();
  const diamond = vipActive && /diamond|unlimited|masi|ماسي/.test(planKey);
  const limit = diamond ? 5 : (vipActive ? 3 : 2);
  const usage = await db.query(
    vipActive
      ? `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
           FROM profile_boost_uses WHERE user_id=$1 AND created_at >= NOW() - INTERVAL '24 hours'`
      : `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
           FROM profile_boost_uses WHERE user_id=$1`,
    [userId]
  );
  const used = Number(usage.rows[0]?.used || 0);
  const oldestAt = usage.rows[0]?.oldest_at || null;
  const resetAt = vipActive
    ? (oldestAt ? new Date(new Date(oldestAt).getTime() + 24*60*60*1000).toISOString() : null)
    : null;
  return { limit, used, remaining: Math.max(0,limit-used), plan: diamond ? 'diamond' : (vipActive ? (planKey || 'vip') : 'free'), resetAt };
}

app.get('/api/me/boost', auth, asyncRoute(async (req, res) => {
  const [r, quota] = await Promise.all([
    pool.query('SELECT boost_until FROM profiles WHERE user_id=$1',[req.user.id]),
    azulGetBoostQuota(pool,req.user.id)
  ]);
  const until = r.rows[0]?.boost_until || null;
  res.set('Cache-Control','no-store');
  res.json({ boostUntil: until, active: !!until && new Date(until).getTime() > Date.now(), boostQuota: quota });
}));

app.post('/api/me/boost', auth, asyncRoute(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[req.user.id,'azul_profile_boost_quota']);
    const current = await client.query('SELECT boost_until FROM profiles WHERE user_id=$1 FOR UPDATE',[req.user.id]);
    if (!current.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PROFILE_NOT_FOUND' });
    }
    const currentUntil = current.rows[0]?.boost_until;
    if (currentUntil && new Date(currentUntil).getTime() > Date.now()) {
      const quota = await azulGetBoostQuota(client,req.user.id);
      await client.query('COMMIT');
      return res.status(200).json({ success:true, boostUntil:currentUntil, durationSeconds:1800, boostQuota:quota, alreadyActive:true });
    }
    const quotaBefore = await azulGetBoostQuota(client,req.user.id);
    if (quotaBefore.remaining <= 0) {
      await client.query('ROLLBACK');
      return res.status(429).json({ error:'BOOST_LIMIT_REACHED', boostQuota:quotaBefore });
    }
    await client.query('INSERT INTO profile_boost_uses(user_id) VALUES($1)',[req.user.id]);
    const updated = await client.query(
      `UPDATE profiles SET boost_until=now() + interval '30 minutes',updated_at=now()
       WHERE user_id=$1 RETURNING boost_until`,
      [req.user.id]
    );
    const boostQuota = await azulGetBoostQuota(client,req.user.id);
    await client.query('COMMIT');
    res.status(201).json({ success:true, boostUntil:updated.rows[0].boost_until, durationSeconds:1800, boostQuota });
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>{});
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/me/profile-visits/:profileId', auth, asyncRoute(async (req, res) => {
  const visitorId = req.user.id;
  const profileId = String(req.params.profileId || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(profileId)) {
    return res.status(400).json({ error: 'INVALID_PROFILE_ID' });
  }
  if (profileId === visitorId) return res.status(204).end();
  const target = await pool.query(
    `SELECT u.id
       FROM users u JOIN profiles p ON p.user_id=u.id
      WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE
        AND p.visibility='public' AND p.account_state='active'
        AND NOT (LOWER(COALESCE(u.email,'')) = ANY($2::text[]))
        AND NOT EXISTS (
          SELECT 1 FROM user_blocks b
          WHERE (b.blocker_id=$3 AND b.blocked_id=u.id)
             OR (b.blocker_id=u.id AND b.blocked_id=$3)
        )
        AND NOT EXISTS (
          SELECT 1 FROM verification_submissions pending_v
          WHERE pending_v.user_id=u.id AND pending_v.status='pending'
        )`,
    [profileId, Array.from(azulAdminEmails), visitorId]
  );
  if (!target.rowCount) return res.status(404).json({ error: 'PROFILE_NOT_FOUND' });
  await pool.query(
    `INSERT INTO profile_visits(visitor_id,profile_owner_id,last_visited_at,visit_count)
     VALUES($1,$2,now(),1)
     ON CONFLICT(visitor_id,profile_owner_id) DO UPDATE
       SET last_visited_at=now(),visit_count=profile_visits.visit_count+1`,
    [visitorId, profileId]
  );
  res.status(201).json({ success: true });
}));

app.get('/api/me/profile-visitors', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.age,u.gender,u.country,
            p.bio,p.city,p.avatar_url,p.verified,
            v.last_visited_at AS visited_at,v.visit_count,
            COALESCE(photo_data.photos,'[]'::jsonb) AS photos
       FROM profile_visits v
       JOIN users u ON u.id=v.visitor_id
       JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos
           FROM profile_photos pp WHERE pp.user_id=u.id
       ) photo_data ON TRUE
      WHERE v.profile_owner_id=$1
        AND u.status='active' AND u.registration_completed=TRUE
        AND p.visibility='public' AND p.account_state='active'
        AND NOT EXISTS (
          SELECT 1 FROM user_blocks b
          WHERE (b.blocker_id=$1 AND b.blocked_id=u.id)
             OR (b.blocker_id=u.id AND b.blocked_id=$1)
        )
        AND NOT EXISTS (
          SELECT 1 FROM verification_submissions pending_v
          WHERE pending_v.user_id=u.id AND pending_v.status='pending'
        )
      ORDER BY v.last_visited_at DESC
      LIMIT 100`,
    [req.user.id]
  );
  res.set('Cache-Control','no-store, no-cache, must-revalidate');
  res.json({ visitors: result.rows });
}));

app.get('/api/profiles/:profileId', auth, asyncRoute(async (req, res) => {
  const r = await pool.query(
    `SELECT u.id,regexp_replace(BTRIM(u.full_name), '[[:space:]]*[-‐‑‒–—―﹘﹣－][[:space:]]*(what|apa)[[:space:]]*[?]?([[:space:]]+[0-9]{1,3})?[[:space:]]*$', '', 'i') AS full_name,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified,
       COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile,
       COALESCE(
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'job'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'work'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'job'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'work'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'job'),''),
         NULLIF(BTRIM(us.settings->>'profession'),''),
         NULLIF(BTRIM(us.settings->>'occupation'),''),
         NULLIF(BTRIM(us.settings->>'job'),''),
         NULLIF(BTRIM(us.settings->>'work'),'')
       ) AS profession,
       COALESCE(photo_data.photos,'[]'::jsonb) AS photos
     FROM users u JOIN profiles p ON p.user_id=u.id
     LEFT JOIN user_settings us ON us.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos
       FROM profile_photos pp WHERE pp.user_id=u.id
     ) photo_data ON TRUE
     WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'
       AND NOT (LOWER(COALESCE(u.email,'')) = ANY($2::text[]))
       AND NOT EXISTS(SELECT 1 FROM verification_submissions pending_v WHERE pending_v.user_id=u.id AND pending_v.status='pending')`,
    [req.params.profileId, Array.from(azulAdminEmails)]
  );
  if (!r.rowCount) return res.status(404).json({error:'PROFILE_NOT_FOUND'});
  res.json({profile:r.rows[0]});
}));


// Resolve a member's registered city to its city-centre coordinates.
// Only city + country are sent to the geocoding service; no user/device GPS is used.
const azulCityGeoCache = new Map();
function azulLocationText(value) {
  return String(value ?? '').trim().replace(/\\s+/g, ' ');
}
const AZUL_MY_STATE_CENTRES = {johor:{latitude:1.4927,longitude:103.7414},kedah:{latitude:6.1248,longitude:100.3678},kelantan:{latitude:6.1254,longitude:102.2386},melaka:{latitude:2.1896,longitude:102.2501},'negeri sembilan':{latitude:2.7297,longitude:101.9381},pahang:{latitude:3.8077,longitude:103.3260},penang:{latitude:5.4141,longitude:100.3288},'pulau pinang':{latitude:5.4141,longitude:100.3288},perak:{latitude:4.5975,longitude:101.0901},perlis:{latitude:6.4414,longitude:100.1986},sabah:{latitude:5.9804,longitude:116.0735},sarawak:{latitude:1.5533,longitude:110.3592},selangor:{latitude:3.0733,longitude:101.5185},terengganu:{latitude:5.3302,longitude:103.1408},'kuala lumpur':{latitude:3.1390,longitude:101.6869},putrajaya:{latitude:2.9264,longitude:101.6964},labuan:{latitude:5.2767,longitude:115.2417}};
const AZUL_MY_CITY_TO_STATE = {'kuala lumpur':'kuala lumpur',kl:'kuala lumpur',ampang:'selangor',banting:'selangor','shah alam':'selangor','petaling jaya':'selangor','subang jaya':'selangor',klang:'selangor',kajang:'selangor',cyberjaya:'selangor',kuantan:'pahang',temerloh:'pahang',bentong:'pahang','johor bahru':'johor','batu pahat':'johor',muar:'johor',kulai:'johor','alor setar':'kedah','sungai petani':'kedah',kulim:'kedah','kota bharu':'kelantan','kuala terengganu':'terengganu',kemaman:'terengganu',seremban:'negeri sembilan','port dickson':'negeri sembilan','george town':'penang',butterworth:'penang','bukit mertajam':'penang',ipoh:'perak',taiping:'perak,',manjung:'perak',kangar:'perlis','kota kinabalu':'sabah',sandakan:'sabah',tawau:'sabah',kuching:'sarawak',miri:'sarawak',sibu:'sarawak'};
function azulProfileCityCountry(row) {
  const onboarding = row?.onboarding_profile && typeof row.onboarding_profile === 'object' ? row.onboarding_profile : {};
  const country = azulLocationText(row?.country || onboarding.countryName || onboarding.country_name || onboarding.country || onboarding.nationality);
  // AZUL registration stores the selected administrative division in profiles.city.
  // Treat that canonical column as the registered state/province, not as a town.
  const state = azulLocationText(row?.state || onboarding.state || onboarding.stateName || onboarding.state_name || onboarding.province || onboarding.provinceName || onboarding.region || row?.city);
  const city = azulLocationText(onboarding.cityName || onboarding.city_name || onboarding.location || row?.city || onboarding.city);
  return { city, state, country };
}
async function azulGeocodeRegisteredState(state, country, countryCode = null) {
  const cleanState = azulLocationText(state), cleanCountry = azulLocationText(country);
  if (!cleanState || !cleanCountry) return null;
  const cacheKey = 'state|' + cleanState.toLocaleLowerCase() + '|' + (countryCode || cleanCountry).toLocaleLowerCase();
  const cached = azulCityGeoCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const norm = value => String(value || '').normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const target = norm(cleanState), wantedCountry = norm(cleanCountry), wantedCode = String(countryCode || '').toLowerCase();
  const stateAliases = { 'bavaria':'bayern', 'munich':'bayern', 'sao paulo':'sao paulo', 'riyadh province':'riyadh', 'province of riyadh':'riyadh' };
  const targets = new Set([target, norm(stateAliases[target] || '')].filter(Boolean));
  let value = null;
  try {
    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.search = new URLSearchParams({ q: cleanState + ', ' + cleanCountry, format: 'jsonv2', limit: '20', addressdetails: '1' }).toString();
    const response = await fetch(url, {
      headers: { 'Accept': 'application/json', 'User-Agent': 'AZUL-app/1.0 (state-to-state distance)' },
      signal: AbortSignal.timeout(10000)
    });
    if (response.ok) {
      const results = await response.json();
      const matches = (Array.isArray(results) ? results : []).filter(item => {
        const address = item.address || {};
        const cc = String(address.country_code || '').toLowerCase();
        const countryMatch = wantedCode ? cc === wantedCode :
          (norm(address.country) === wantedCountry || norm(item.display_name).includes(wantedCountry));
        const adminNames = [item.name, address.state, address.province, address.region, address.state_district, address.county].map(norm).filter(Boolean);
        const adminCode = String(address['ISO3166-2-lvl4'] || address['ISO3166-2-lvl3'] || '').toUpperCase();
        const stateMatch = adminNames.some(name => targets.has(name)) || (!!wantedAdminCode && adminCode === wantedAdminCode);
        return countryMatch && stateMatch && item.lat && item.lon;
      });
      // Prefer a result explicitly tagged as an administrative boundary.
      const selected = matches.find(item => item.type === 'administrative') || matches[0] || null;
      if (selected) value = { latitude:Number(selected.lat), longitude:Number(selected.lon) };
    }
  } catch (error) {
    console.warn('AZUL administrative boundary lookup failed:', cleanState, cleanCountry, error?.message || error);
  }
  if (!value) {
    const params = new URLSearchParams({ name: cleanState, count: '30', language: 'en', format: 'json' });
    const response = await fetch('https://geocoding-api.open-meteo.com/v1/search?' + params.toString(), {
      headers: { 'Accept': 'application/json', 'User-Agent': 'AZUL-app/1.0 (registered-state distance)' },
      signal: AbortSignal.timeout(8000)
    });
    if (response.ok) {
      const payload = await response.json();
      const results = Array.isArray(payload?.results) ? payload.results : [];
      const matches = results.filter(item => {
        const cc = String(item.country_code || '').toLowerCase();
        const countryMatch = wantedCode ? cc === wantedCode :
          (norm(item.country) === wantedCountry || norm(item.country).includes(wantedCountry));
        const names = [item.name,item.admin1,item.admin2].map(norm);
        return countryMatch && names.some(name => targets.has(name));
      });
      const selected = matches.find(item => item.feature_code === 'ADM1') || matches[0] || null;
      if (selected && Number.isFinite(Number(selected.latitude)) && Number.isFinite(Number(selected.longitude)))
        value = { latitude:Number(selected.latitude), longitude:Number(selected.longitude) };
    }
  }
  azulCityGeoCache.set(cacheKey,{value,expiresAt:Date.now()+(value?30:1)*24*60*60*1000});
  return value;
}
async function azulGeocodeRegisteredCity(city, country) {
  const cleanCity = azulLocationText(city), cleanCountry = azulLocationText(country);
  if (!cleanCity || !cleanCountry) return null;
  const cacheKey = (cleanCity + '|' + cleanCountry).toLocaleLowerCase();
  const cached = azulCityGeoCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  if(cleanCountry.toLowerCase()==='malaysia') { const key=AZUL_MY_STATE_CENTRES[cleanCity.toLowerCase()]?cleanCity.toLowerCase():AZUL_MY_CITY_TO_STATE[cleanCity.toLowerCase()]; if(key&&AZUL_MY_STATE_CENTRES[key]) { const value=AZUL_MY_STATE_CENTRES[key]; azulCityGeoCache.set(cacheKey,{value,expiresAt:Date.now()+30*24*60*60*1000}); return value; } }
  const params = new URLSearchParams({ name: cleanCity, count: '10', language: 'en', format: 'json' });
  const response = await fetch('https://geocoding-api.open-meteo.com/v1/search?' + params.toString(), {
    headers: { 'Accept': 'application/json', 'User-Agent': 'AZUL-app/1.0 (registered-city distance)' },
    signal: AbortSignal.timeout(7000)
  });
  if (!response.ok) throw new Error('CITY_GEOCODING_UNAVAILABLE');
  const payload = await response.json();
  const results = Array.isArray(payload?.results) ? payload.results : [];
  const norm = value => String(value || '').normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const wantedCountry = norm(cleanCountry);
  const wantedCode = /^[a-z]{2}$/i.test(cleanCountry) ? cleanCountry.toUpperCase() : '';
  const match = results.find(item =>
    (wantedCode && String(item.country_code || '').toUpperCase() === wantedCode) ||
    norm(item.country) === wantedCountry ||
    norm(item.country).includes(wantedCountry) ||
    wantedCountry.includes(norm(item.country))
  );
  const selected = match || (results.length === 1 ? results[0] : null);
  const value = selected && Number.isFinite(Number(selected.latitude)) && Number.isFinite(Number(selected.longitude))
    ? { latitude: Number(selected.latitude), longitude: Number(selected.longitude) } : null;
  azulCityGeoCache.set(cacheKey, { value, expiresAt: Date.now() + (value ? 7 : 1) * 24 * 60 * 60 * 1000 });
  return value;
}
async function azulEnsureRegisteredCityCoordinates(row) {
  const { city, state, country } = azulProfileCityCountry(row);
  if ((!state && !city) || !country) {
    await pool.query("UPDATE profiles SET latitude=NULL,longitude=NULL,location_source='registration_city_v2',location_updated_at=NULL WHERE user_id=$1 AND location_source IS DISTINCT FROM 'registration_city'",[row.id]);
    return null;
  }
  let coords = null;
  if (state) {
    try { coords = await azulGeocodeRegisteredState(state,country,azulResolveCountryCode(country)); }
    catch (error) { console.warn('AZUL registered-state geocoding failed:',state,country,error?.message||error); }
  }
  if (!coords && row.location_source === 'registration_city' &&
      Number.isFinite(Number(row.latitude)) && Number.isFinite(Number(row.longitude)) &&
      row.latitude !== null && row.longitude !== null) {
    await pool.query("UPDATE profiles SET location_source='registration_city_v2',location_updated_at=COALESCE(location_updated_at,now()) WHERE user_id=$1",[row.id]);
    return {latitude:Number(row.latitude),longitude:Number(row.longitude)};
  }
  if (!coords) coords = await azulGeocodeRegisteredCity(city || state,country);
  if (!coords) {
    await pool.query("UPDATE profiles SET latitude=NULL,longitude=NULL,location_source='registration_city_v2',location_updated_at=NULL WHERE user_id=$1",[row.id]);
    return null;
  }
  await pool.query("UPDATE profiles SET latitude=$2,longitude=$3,location_source='registration_city_v2',location_updated_at=now(),updated_at=now() WHERE user_id=$1",[row.id,coords.latitude,coords.longitude]);
  return coords;
}
app.post('/api/me/location/city', auth, asyncRoute(async (req, res) => {
  const ownResult = await pool.query(
    `SELECT u.id,u.country,u.gender,p.city,p.latitude,p.longitude,p.location_source,
       COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile
     FROM users u JOIN profiles p ON p.user_id=u.id LEFT JOIN user_settings us ON us.user_id=u.id
     WHERE u.id=$1`, [req.user.id]
  );
  if (!ownResult.rowCount) return res.status(404).json({ error: 'PROFILE_NOT_FOUND' });
  const own = ownResult.rows[0];
  const parts = azulProfileCityCountry(own);
  if (!parts.city || !parts.country) return res.status(422).json({ error: 'REGISTRATION_CITY_REQUIRED' });
  const coords = await azulEnsureRegisteredCityCoordinates(own);
  if (!coords) return res.status(422).json({ error: 'REGISTRATION_CITY_NOT_FOUND' });
  res.json({ location: coords, city: parts.city, country: parts.country, source: 'registration_city' });
}));

app.get('/api/profiles', auth, asyncRoute(async (req, res) => {
  res.set('Cache-Control','no-store, no-cache, must-revalidate');
  res.set('Pragma','no-cache');
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);
  const radiusKm = Math.min(Math.max(Number(req.query.radiusKm) || 0, 0), 20000);
  const onlineOnly = String(req.query.onlineOnly || '') === '1';
  const me = await pool.query(
    `SELECT u.id,u.country,u.gender,p.city,p.latitude,p.longitude,p.location_source,
       COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile,
       (COALESCE((us.settings->>'azulVipActive')::boolean,false)
          AND (NULLIF(us.settings->>'azulVipExpiresAt','') IS NOT NULL
                AND (us.settings->>'azulVipExpiresAt')::timestamptz > NOW())
          ) AS azul_vip_active
     FROM users u JOIN profiles p ON p.user_id=u.id LEFT JOIN user_settings us ON us.user_id=u.id
     WHERE u.id=$1`, [req.user.id]
  );
  const own = me.rows[0] || {};
  const ownRegistration = own.onboarding_profile && typeof own.onboarding_profile === 'object' ? own.onboarding_profile : {};
  const accountCountry = String(own.country || '').trim();
  const registrationCountry = String(
    ownRegistration.countryName || ownRegistration.country_name || ownRegistration.country || ''
  ).trim();
  const ownCountry = accountCountry || registrationCountry;
  // users.country is the canonical country saved at registration and shown
  // in Edit profile. Never let a stale onboarding countryCode override it.
  const accountCountryUpper = accountCountry.toUpperCase();
  const accountCountryCode = /^[A-Z]{2}$/.test(accountCountryUpper)
    ? accountCountryUpper
    : (azulCountryCodes.get(accountCountry.toLocaleLowerCase()) ||
       azulCountryCodes.get(normalizeAzulCountry(accountCountry)) || '');
  const ownCountryCodeRaw = String(ownRegistration.countryCode || ownRegistration.country_code || '').trim().toUpperCase();
  const onboardingCountryCode = /^[A-Z]{2}$/.test(ownCountryCodeRaw) ? ownCountryCodeRaw : '';
  const ownCountryCode = accountCountryCode || onboardingCountryCode ||
    azulCountryCodes.get(registrationCountry.toLocaleLowerCase()) ||
    azulCountryCodes.get(normalizeAzulCountry(registrationCountry)) || '';
  const isVip = String(own.azul_vip_active || '').toLowerCase() === 'true';
  const requestedTravelCode = String(req.query.travelCountryCode || '').trim().toUpperCase();
  const requestedFilterCode = String(req.query.countryCode || '').trim().toUpperCase();
  const hasTravelCountry = /^[A-Z]{2}$/.test(requestedTravelCode);
  const hasFilterCountry = /^[A-Z]{2}$/.test(requestedFilterCode);
  // International discovery is a paid feature. Enforce this from the
  // authenticated account's server-side registration country and VIP flag;
  // never trust a country code supplied by the client.
  if (!isVip && (
    (hasTravelCountry && (!ownCountryCode || requestedTravelCode !== ownCountryCode)) ||
    (hasFilterCountry && (!ownCountryCode || requestedFilterCode !== ownCountryCode))
  )) {
    return res.status(403).json({ error: 'VIP_REQUIRED_COUNTRY_SEARCH' });
  }
  const targetCountryCode = (isVip && hasTravelCountry)
    ? requestedTravelCode
    : (hasFilterCountry ? requestedFilterCode : ownCountryCode);
  const targetCountryNames = targetCountryCode
    ? [...new Set([...azulCountryCodes.entries()].filter(([, code]) => code === targetCountryCode).map(([name]) => String(name).toLocaleLowerCase()))]
    : (ownCountry ? [ownCountry.toLocaleLowerCase()] : []);
  const preferredGender = String(own.gender || '').toLowerCase() === 'male' ? 'female'
    : String(own.gender || '').toLowerCase() === 'female' ? 'male' : '';
  if (!preferredGender || (!targetCountryCode && !targetCountryNames.length)) {
    return res.json({ profiles: [], locationEnabled: false, radiusKm, reason: 'PROFILE_PREFERENCES_INCOMPLETE' });
  }
  // Resolve the signed-in member's registered city before calculating distances.
  // This deliberately uses city-centre coordinates, not device GPS coordinates.
  let ownCityCoords = null;
  try {
    ownCityCoords = await azulEnsureRegisteredCityCoordinates(own);
  } catch (error) {
    console.warn('AZUL own registered-city geocoding failed:', req.user.id, error?.message || error);
  }
  if (ownCityCoords) {
    own.latitude = ownCityCoords.latitude;
    own.longitude = ownCityCoords.longitude;
    own.location_source = 'registration_city';
  }
  const hasLocation = own.location_source === 'registration_city' &&
    Number.isFinite(Number(own.latitude)) && Number.isFinite(Number(own.longitude)) &&
    own.latitude !== null && own.longitude !== null;
  if (hasLocation) {
    const candidateRows = await pool.query(
      `SELECT u.id,u.country,p.city,p.latitude,p.longitude,p.location_source,
         COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile
       FROM users u JOIN profiles p ON p.user_id=u.id LEFT JOIN user_settings us ON us.user_id=u.id
       WHERE u.status='active' AND u.registration_completed=TRUE AND u.id<>$1
         AND p.visibility='public' AND p.account_state='active'
         AND NOT (LOWER(COALESCE(u.email,'')) = ANY($2::text[]))
         AND NOT EXISTS(SELECT 1 FROM verification_submissions pending_v WHERE pending_v.user_id=u.id AND pending_v.status='pending')
         AND u.gender=$4
         AND (
           ($5::text IS NOT NULL AND UPPER(COALESCE(
             NULLIF(us.settings->'onboardingProfile'->>'countryCode',''),
             NULLIF(us.settings->'onboardingProfile'->>'country_code',''),
             NULLIF(us.settings->'profile'->'onboardingProfile'->>'countryCode',''),
             NULLIF(us.settings->'profile'->'onboardingProfile'->>'country_code',''),
             CASE WHEN u.country ~ '^[A-Za-z]{2}$' THEN u.country END
           ))=$5)
           OR LOWER(COALESCE(u.country,''))=ANY($6::text[])
           OR LOWER(COALESCE(us.settings->'onboardingProfile'->>'country',''))=ANY($6::text[])
           OR LOWER(COALESCE(us.settings->'onboardingProfile'->>'countryName',''))=ANY($6::text[])
         )
       ORDER BY (p.boost_until IS NOT NULL AND p.boost_until > now()) DESC,p.updated_at DESC
       LIMIT $3`,
      [req.user.id, Array.from(azulAdminEmails), Math.min(Math.max(limit * 2, 20), 40),
        preferredGender, targetCountryCode || null, targetCountryNames]
    );
    let next = 0;
    const workers = Array.from({ length: Math.min(4, candidateRows.rows.length) }, async () => {
      while (next < candidateRows.rows.length) {
        const row = candidateRows.rows[next++];
        try { await azulEnsureRegisteredCityCoordinates(row); }
        catch (error) { console.warn('AZUL registered city geocoding failed:', row.id, error?.message || error); }
      }
    });
    await Promise.all(workers);
  }
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified,
       u.created_at AS profile_created_at,
       ua.last_active_at,
       COALESCE(ua.last_active_at >= now() - interval '1 hour', false) AS is_online,
       COALESCE(ua.last_active_at >= now() - interval '6 hours', false) AS is_recently_active,
       (COALESCE((us.settings->>'azulVipActive')::boolean,false)
          AND (NULLIF(us.settings->>'azulVipExpiresAt','') IS NOT NULL
                AND (us.settings->>'azulVipExpiresAt')::timestamptz > NOW())
          ) AS azul_vip_active,
       COALESCE(us.settings->'onboardingProfile', us.settings->'profile'->'onboardingProfile', '{}'::jsonb) AS onboarding_profile,
       COALESCE(
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'job'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'work'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'job'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'work'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'job'),''),
         NULLIF(BTRIM(us.settings->>'profession'),''),
         NULLIF(BTRIM(us.settings->>'occupation'),''),
         NULLIF(BTRIM(us.settings->>'job'),''),
         NULLIF(BTRIM(us.settings->>'work'),'')
       ) AS profession,
       p.latitude,p.longitude,
       COALESCE(photo_data.photos, '[]'::jsonb) AS photos,
       CASE WHEN $2::boolean AND p.latitude IS NOT NULL AND p.longitude IS NOT NULL
         THEN 6371 * 2 * ASIN(SQRT(
           POWER(SIN(RADIANS(p.latitude - $3::float8)/2),2) +
           COS(RADIANS($3::float8))*COS(RADIANS(p.latitude))*
           POWER(SIN(RADIANS(p.longitude - $4::float8)/2),2)
         )) ELSE NULL END AS distance_km
     FROM users u JOIN profiles p ON p.user_id=u.id
     LEFT JOIN user_settings us ON us.user_id=u.id
     LEFT JOIN user_activity ua ON ua.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(jsonb_build_object(
         'url',COALESCE(pp.marriage_public_url,pp.public_url),'originalUrl',pp.public_url,'marriageUrl',COALESCE(pp.marriage_public_url,pp.public_url),'position',pp.position,
         'face',CASE WHEN pp.face_detection_status='detected' AND pp.face_x IS NOT NULL
           AND pp.face_y IS NOT NULL AND pp.face_width IS NOT NULL AND pp.face_height IS NOT NULL
           THEN jsonb_build_object('x',pp.face_x,'y',pp.face_y,'width',pp.face_width,'height',pp.face_height,'outline',pp.face_outline) ELSE NULL END,
         'faceStatus',pp.face_detection_status
       ) ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos
       FROM profile_photos pp WHERE pp.user_id=u.id
     ) photo_data ON TRUE
     WHERE u.status='active' AND u.registration_completed=TRUE AND u.id<>$1 AND p.visibility='public' AND p.account_state='active'
       AND ($11::boolean = false OR ua.last_active_at >= now() - interval '6 hours')
       AND NOT (LOWER(COALESCE(u.email,'')) = ANY($7::text[]))
       AND NOT EXISTS(SELECT 1 FROM verification_submissions pending_v WHERE pending_v.user_id=u.id AND pending_v.status='pending')
       AND u.gender=$8
       AND (
         ($9::text IS NOT NULL AND UPPER(COALESCE(
           NULLIF(us.settings->'onboardingProfile'->>'countryCode',''),
           NULLIF(us.settings->'onboardingProfile'->>'country_code',''),
           NULLIF(us.settings->'profile'->'onboardingProfile'->>'countryCode',''),
           NULLIF(us.settings->'profile'->'onboardingProfile'->>'country_code',''),
           CASE WHEN u.country ~ '^[A-Za-z]{2}$' THEN u.country END
         ))=$9)
         OR LOWER(COALESCE(u.country,''))=ANY($10::text[])
         OR LOWER(COALESCE(us.settings->'onboardingProfile'->>'country',''))=ANY($10::text[])
         OR LOWER(COALESCE(us.settings->'onboardingProfile'->>'countryName',''))=ANY($10::text[])
       )
       AND ($5::float8 = 0 OR (p.latitude IS NOT NULL AND p.longitude IS NOT NULL AND
         6371 * 2 * ASIN(SQRT(
           POWER(SIN(RADIANS(p.latitude - $3::float8)/2),2) +
           COS(RADIANS($3::float8))*COS(RADIANS(p.latitude))*
           POWER(SIN(RADIANS(p.longitude - $4::float8)/2),2)
         )) <= $5::float8))
     ORDER BY CASE WHEN $11::boolean THEN ua.last_active_at END DESC NULLS LAST,
       (p.boost_until IS NOT NULL AND p.boost_until > now()) DESC, distance_km ASC NULLS LAST, p.updated_at DESC LIMIT $6`,
    [req.user.id, hasLocation, hasLocation ? own.latitude : 0, hasLocation ? own.longitude : 0,
      radiusKm, limit, Array.from(azulAdminEmails), preferredGender, targetCountryCode || null,
      targetCountryNames, onlineOnly]);
  // The SQL query above already enforces the selected country and opposite gender
  // before LIMIT. Do not re-check every legacy country field here: older accounts
  // may contain stale/conflicting onboarding values, which previously discarded
  // otherwise valid SQL-matched profiles and made the Marriage feed appear empty.
  const countryFilteredRows = result.rows.map(row => ({
    ...row,
    country_code: targetCountryCode || null
  }));
  res.json({ profiles: countryFilteredRows, locationEnabled: hasLocation, radiusKm, countryCode: targetCountryCode || null });
}));

app.post('/api/me/activity', auth, asyncRoute(async (req, res) => {
  await pool.query(
    `INSERT INTO user_activity(user_id,last_active_at) VALUES($1,now())
     ON CONFLICT(user_id) DO UPDATE SET last_active_at=EXCLUDED.last_active_at`,
    [req.user.id]
  );
  res.set('Cache-Control','no-store');
  res.json({ success: true });
}));

app.patch('/api/me/location', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_LOCATION' });
  const { latitude, longitude } = parsed.data;
  const result = await pool.query(
    `UPDATE profiles SET latitude=$2,longitude=$3,location_source='device_gps',location_updated_at=now(),updated_at=now()
     WHERE user_id=$1 RETURNING latitude,longitude,location_updated_at`,
    [req.user.id, latitude, longitude]);
  res.json({ location: result.rows[0] });
}));

app.delete('/api/me/location', auth, asyncRoute(async (req, res) => {
  await pool.query(
    'UPDATE profiles SET latitude=NULL,longitude=NULL,location_source=NULL,location_updated_at=NULL,updated_at=now() WHERE user_id=$1',
    [req.user.id]);
  res.json({ locationRemoved: true });
}));

app.patch('/api/me/profile', auth, asyncRoute(async (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? req.body : {};
  const has = (...keys) => keys.some(key =>
    Object.prototype.hasOwnProperty.call(body, key) && body[key] !== null
  );
  const value = (...keys) => {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== null)
        return body[key];
    }
    return null;
  };
  const asText = v => (typeof v === 'string' || typeof v === 'number')
    ? String(v).trim() : '';

  const errors = {};
  let fullName = null, age = null, gender = null, country = null;

  if (has('fullName', 'name')) {
    fullName = asText(value('fullName', 'name'));
    if (fullName.length < 2 || fullName.length > 80)
      errors.fullName = ['يجب أن يتكون الاسم من 2 إلى 80 حرفاً'];
  }

  if (has('age')) {
    const rawAge = value('age');
    age = typeof rawAge === 'number' || (typeof rawAge === 'string' && rawAge.trim() !== '')
      ? Number(rawAge) : NaN;
    if (!Number.isInteger(age) || age < 18 || age > 100)
      errors.age = ['العمر يجب أن يكون بين 18 و100'];
  }

  if (has('gender')) {
    const rawGender = asText(value('gender')).toLowerCase();
    gender = ['female', 'أنثى', 'انثى', 'woman'].includes(rawGender) ? 'female' :
             ['male', 'ذكر', 'رجل', 'man'].includes(rawGender) ? 'male' : '';
    if (!gender) errors.gender = ['قيمة الجنس غير صحيحة'];
  }

  if (has('country', 'location')) {
    country = asText(value('country', 'location'));
    if (country.length < 2 || country.length > 80)
      errors.country = ['يرجى اختيار بلد صحيح'];
  }

  const onboardingProfile = body.onboardingProfile;
  if (onboardingProfile !== undefined &&
      (!onboardingProfile || typeof onboardingProfile !== 'object' || Array.isArray(onboardingProfile))) {
    return res.status(400).json({ error: 'INVALID_ONBOARDING_PROFILE' });
  }

  const bioProvided = has('bio', 'about', 'marriageBio', 'introduction');
  const cityProvided = has('city');
  const bio = bioProvided ? asText(value('bio', 'about', 'marriageBio', 'introduction')) : null;
  const city = cityProvided ? asText(value('city')) : null;

  if (bio !== null && bio.length > 500)
    errors.bio = ['النبذة لا يجب أن تتجاوز 500 حرف'];
  if (city !== null && city.length > 80)
    errors.city = ['اسم المدينة طويل جداً'];

  if (Object.keys(errors).length)
    return res.status(400).json({ error: 'INVALID_INPUT', details: { fieldErrors: errors } });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const userResult = await client.query(
      `UPDATE users
         SET full_name=COALESCE($2,full_name),
             age=COALESCE($3,age),
             gender=COALESCE($4,gender),
             country=COALESCE($5,country)
       WHERE id=$1
       RETURNING id,full_name,age,gender,country`,
      [req.user.id, fullName, age, gender, country]
    );

    if (!userResult.rowCount) throw new Error('USER_NOT_FOUND');

    const profileResult = await client.query(
      `INSERT INTO profiles(user_id,bio,city)
       VALUES($1,
         CASE WHEN $2::boolean THEN $3::text ELSE NULL END,
         CASE WHEN $4::boolean THEN $5::text ELSE NULL END)
       ON CONFLICT(user_id) DO UPDATE SET
         bio=CASE WHEN $2::boolean THEN $3::text ELSE profiles.bio END,
         city=CASE WHEN $4::boolean THEN $5::text ELSE profiles.city END,
         updated_at=now()
       RETURNING user_id,bio,city,avatar_url,verified`,
      [req.user.id, bioProvided, bio, cityProvided, city]
    );

    if (onboardingProfile) {
      // Persist edit-form preferences in the same transaction as the core profile.
      await client.query(
        `INSERT INTO user_settings(user_id, settings, updated_at)
         VALUES($1, jsonb_build_object('onboardingProfile', $2::jsonb), now())
         ON CONFLICT(user_id) DO UPDATE SET
           settings=jsonb_set(
             COALESCE(user_settings.settings, '{}'::jsonb),
             '{onboardingProfile}',
             COALESCE(user_settings.settings->'onboardingProfile', '{}'::jsonb)
               || EXCLUDED.settings->'onboardingProfile',
             true
           ),
           updated_at=now()`,
        [req.user.id, JSON.stringify(onboardingProfile)]
      );
    }

    await client.query('COMMIT');
    res.json({ user: userResult.rows[0], profile: profileResult.rows[0], settingsSaved: !!onboardingProfile });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));


app.post('/api/me/explore-history/migrate', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    passedProfileIds: z.array(z.string().uuid()).max(100).default([])
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_HISTORY_MIGRATION' });
  const ids = [...new Set(parsed.data.passedProfileIds)].filter(id => id !== req.user.id).sort();
  const client = await pool.connect();
  let migratedPasses = 0;
  try {
    await client.query('BEGIN');
    for (const targetId of ids) {
      const [first, second] = [req.user.id, targetId].sort();
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [first, second]);
      const inserted = await client.query(
        `INSERT INTO profile_actions(actor_id,target_id,action)
         SELECT $1,$2,'pass'
         WHERE NOT EXISTS (
           SELECT 1 FROM likes WHERE from_user_id=$1 AND to_user_id=$2
         )
         ON CONFLICT(actor_id,target_id,action) DO NOTHING`,
        [req.user.id, targetId]
      );
      migratedPasses += inserted.rowCount;
    }
    await client.query('COMMIT');
    res.json({ success: true, migratedPasses });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/me/explore-history', auth, asyncRoute(async (req, res) => {
  const userId = req.user.id;
  const [likedResult, passedResult, complimentResult, likedCountResult, passedCountResult, complimentCountResult] = await Promise.all([
    pool.query(
      `SELECT u.id,u.full_name AS name,u.full_name,u.age,u.gender,u.country,
              p.bio,p.city,p.avatar_url,p.verified,
              l.created_at AS action_at,
              COALESCE(photo_data.photos, '[]'::jsonb) AS photos
       FROM likes l
       JOIN users u ON u.id=l.to_user_id
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(pp.public_url ORDER BY pp.position,pp.created_at) AS photos
         FROM profile_photos pp WHERE pp.user_id=u.id
       ) photo_data ON TRUE
       WHERE l.from_user_id=$1 AND u.status='active' AND u.registration_completed=TRUE
         AND p.visibility='public' AND p.account_state='active'
       ORDER BY l.created_at DESC
       LIMIT 100`,
      [userId]
    ),
    pool.query(
      `SELECT u.id,u.full_name AS name,u.full_name,u.age,u.gender,u.country,
              p.bio,p.city,p.avatar_url,p.verified,
              a.created_at AS action_at,
              COALESCE(photo_data.photos, '[]'::jsonb) AS photos
       FROM profile_actions a
       JOIN users u ON u.id=a.target_id
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(pp.public_url ORDER BY pp.position,pp.created_at) AS photos
         FROM profile_photos pp WHERE pp.user_id=u.id
       ) photo_data ON TRUE
       WHERE a.actor_id=$1 AND a.action='pass' AND u.status='active' AND u.registration_completed=TRUE
         AND p.visibility='public' AND p.account_state='active'
         AND NOT EXISTS (
           SELECT 1 FROM likes l WHERE l.from_user_id=a.actor_id AND l.to_user_id=a.target_id
         )
       ORDER BY a.created_at DESC
       LIMIT 100`,
      [userId]
    ),
    pool.query(
      `SELECT DISTINCT ON (c.receiver_id)
              c.id AS compliment_id,c.receiver_id AS id,c.body,c.status,
              c.created_at AS action_at,c.opened_at,
              EXISTS (
                SELECT 1 FROM compliments opened
                WHERE opened.sender_id=c.sender_id
                  AND opened.receiver_id=c.receiver_id
                  AND opened.opened_at IS NOT NULL
              ) AS any_compliment_opened,
              u.full_name AS name,u.full_name,u.age,u.gender,u.country,
              p.bio,p.city,p.avatar_url,p.verified,
              COALESCE(photo_data.photos, '[]'::jsonb) AS photos
       FROM compliments c
       JOIN users u ON u.id=c.receiver_id
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(pp.public_url ORDER BY pp.position,pp.created_at) AS photos
         FROM profile_photos pp WHERE pp.user_id=u.id
       ) photo_data ON TRUE
       WHERE c.sender_id=$1 AND u.status='active' AND u.registration_completed=TRUE
         AND p.visibility='public' AND p.account_state='active'
       ORDER BY c.receiver_id,c.created_at DESC
       LIMIT 100`,
      [userId]
    ),
    pool.query('SELECT count(*)::int AS count FROM likes WHERE from_user_id=$1', [userId]),
    pool.query(`SELECT count(*)::int AS count FROM profile_actions a
      WHERE a.actor_id=$1 AND a.action='pass'
        AND NOT EXISTS (SELECT 1 FROM likes l WHERE l.from_user_id=a.actor_id AND l.to_user_id=a.target_id)`, [userId]),
    pool.query('SELECT count(DISTINCT receiver_id)::int AS count FROM compliments WHERE sender_id=$1', [userId])
  ]);
  const normalize = rows => rows.map(row => ({
    ...row,
    img: (Array.isArray(row.photos) && row.photos[0]) || row.avatar_url || '',
    photos: Array.isArray(row.photos) ? row.photos : [],
    city: row.city || ''
  }));
  const liked = normalize(likedResult.rows);
  const passed = normalize(passedResult.rows);
  const complimented = normalize(complimentResult.rows).map(row => ({
    ...row,
    complimentId: row.compliment_id,
    profileId: row.id,
    text: row.body || '',
    sentAt: row.action_at,
    openedAt: row.opened_at,
    anyComplimentOpened: row.any_compliment_opened === true || row.status === 'replied',
    responded: row.status === 'replied'
  }));
  res.json({
    liked,
    passed,
    complimented,
    counts: {
      liked: Number(likedCountResult.rows[0]?.count || 0),
      passed: Number(passedCountResult.rows[0]?.count || 0),
      complimented: Number(complimentCountResult.rows[0]?.count || 0)
    }
  });
}));

app.get('/api/me/likes/received', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified,
       l.created_at AS liked_at,
       EXISTS(
         SELECT 1 FROM likes mine
         WHERE mine.from_user_id=$1 AND mine.to_user_id=l.from_user_id
       ) AS liked_back,
       COALESCE(photo_data.photos, '[]'::jsonb) AS photos
     FROM likes l
     JOIN users u ON u.id=l.from_user_id
     JOIN profiles p ON p.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(jsonb_build_object('url',pp.public_url,'position',pp.position)
                        ORDER BY pp.position,pp.created_at) AS photos
       FROM profile_photos pp WHERE pp.user_id=u.id
     ) photo_data ON TRUE
     WHERE l.to_user_id=$1
       AND u.status='active' AND u.registration_completed=TRUE
       AND p.visibility='public'
       AND p.account_state='active'
     ORDER BY l.created_at DESC
     LIMIT 100`,
    [req.user.id]
  );
  res.json({ likes: result.rows });
}));

async function azulGetDailyLikeQuota(db, userId) {
  const account = await db.query(
    `SELECT
       (COALESCE((settings->>'azulVipActive')::boolean,false)
         AND (NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL
               AND (settings->>'azulVipExpiresAt')::timestamptz > NOW())) AS vip_active,
       LOWER(COALESCE(
         settings->>'azulVipPlanKey',
         settings->>'azulVipPlan',
         settings->>'azulSubscriptionPlan',
         settings->>'subscriptionPlan',
         settings->>'membershipPlan',
         ''
       )) AS plan_key
     FROM user_settings WHERE user_id=$1`,
    [userId]
  );
  const vipActive = !!account.rows[0]?.vip_active;
  const planKey = String(account.rows[0]?.plan_key || '').trim();
  const unlimited = vipActive && /diamond|unlimited|masi|ماسي/.test(planKey);
  const limit = unlimited ? null : (vipActive ? 50 : 19);
  const usage = await db.query(
    `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
       FROM likes
      WHERE from_user_id=$1 AND created_at >= NOW() - INTERVAL '24 hours'`,
    [userId]
  );
  const used = Number(usage.rows[0]?.used || 0);
  const remaining = unlimited ? null : Math.max(0, limit - used);
  const oldestAt = usage.rows[0]?.oldest_at || null;
  const resetAt = oldestAt ? new Date(new Date(oldestAt).getTime() + 24 * 60 * 60 * 1000).toISOString() : null;
  return { limit, used, remaining, unlimited, plan: unlimited ? 'diamond' : (vipActive ? (planKey || 'vip') : 'free'), resetAt };
}

app.get('/api/me/likes/quota', auth, asyncRoute(async (req, res) => {
  const quota = await azulGetDailyLikeQuota(pool, req.user.id);
  res.set('Cache-Control', 'no-store');
  res.json(quota);
}));

app.post('/api/likes/:userId', auth, asyncRoute(async (req, res) => {
  const targetId = req.params.userId;
  if (!z.string().uuid().safeParse(targetId).success || targetId === req.user.id)
    return res.status(400).json({ error: 'INVALID_LIKE_TARGET' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query(`SELECT u.id FROM users u JOIN profiles p ON p.user_id=u.id WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'`,[targetId]);
    if (!target.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'PROFILE_NOT_AVAILABLE'}); }
    // Serialize daily quota checks per account so simultaneous taps cannot
    // exceed the daily allowance. Repeated likes of the same profile are free.
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))",
      [req.user.id, 'azul_daily_likes']
    );
    const existingLike = await client.query(
      'SELECT 1 FROM likes WHERE from_user_id=$1 AND to_user_id=$2',
      [req.user.id, targetId]
    );
    if (!existingLike.rowCount) {
      const quotaBefore = await azulGetDailyLikeQuota(client, req.user.id);
      if (!quotaBefore.unlimited && quotaBefore.remaining <= 0) {
        await client.query('ROLLBACK');
        return res.status(429).json({ error: 'DAILY_LIKE_LIMIT_REACHED', likeQuota: quotaBefore });
      }
      await client.query(
        'INSERT INTO likes(from_user_id,to_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [req.user.id, targetId]
      );
    }
    const ids = [req.user.id, targetId].sort();
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', ids);
    await client.query(
      "DELETE FROM profile_actions WHERE actor_id=$1 AND target_id=$2 AND action='pass'",
      [req.user.id, targetId]
    );
    const reciprocal = await client.query(
      'SELECT 1 FROM likes WHERE from_user_id=$1 AND to_user_id=$2',
      [targetId, req.user.id]
    );
    let match = null;
    if (reciprocal.rowCount) {
      const created = await client.query(
        'INSERT INTO matches(user_a,user_b) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id',
        ids
      );
      const found = created.rowCount ? created : await client.query(
        'SELECT id FROM matches WHERE user_a=$1 AND user_b=$2', ids
      );
      match = { id: found.rows[0].id };
      // Persist a marriage chat at the moment the mutual match is confirmed,
      // so both users see the match after refresh or a fresh login.
      await client.query(
        "INSERT INTO chats(user_a,user_b,chat_kind) VALUES($1,$2,'marriage') ON CONFLICT(user_a,user_b,chat_kind) DO NOTHING",
        ids
      );
    }
    const likeQuota = await azulGetDailyLikeQuota(client, req.user.id);
    await client.query('COMMIT');
    res.status(201).json({ liked: true, match, likeQuota });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

// Compliments: persistent delivery, inbox, sent history, and reply-to-chat flow.
const complimentSchema = z.object({
  receiverId: z.string().uuid(),
  body: z.string().trim().min(1).max(1000)
}).strict();

async function azulGetDailyComplimentQuota(db, userId) {
  const account = await db.query(
    `SELECT
       (COALESCE((settings->>'azulVipActive')::boolean,false)
         AND NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL
         AND (settings->>'azulVipExpiresAt')::timestamptz > NOW()) AS vip_active,
       LOWER(COALESCE(
         settings->>'azulVipPlanKey',
         settings->>'azulVipPlan',
         settings->>'azulSubscriptionPlan',
         settings->>'subscriptionPlan',
         settings->>'membershipPlan',
         ''
       )) AS plan_key
     FROM user_settings WHERE user_id=$1`,
    [userId]
  );
  const vipActive = !!account.rows[0]?.vip_active;
  const planKey = String(account.rows[0]?.plan_key || '').trim();
  const diamond = vipActive && /diamond|unlimited|masi|ماسي/.test(planKey);
  const limit = diamond ? 2 : 1;
  const usage = await db.query(
    vipActive
      ? `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
           FROM compliments WHERE sender_id=$1 AND created_at >= NOW() - INTERVAL '24 hours'`
      : `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
           FROM compliments WHERE sender_id=$1 AND created_at >= date_trunc('month', NOW())`,
    [userId]
  );
  const used = Number(usage.rows[0]?.used || 0);
  const remaining = Math.max(0, limit - used);
  const oldestAt = usage.rows[0]?.oldest_at || null;
  const resetAt = vipActive
    ? (oldestAt ? new Date(new Date(oldestAt).getTime() + 24 * 60 * 60 * 1000).toISOString() : null)
    : new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1).toISOString();
  return { limit, used, remaining, unlimited: false, plan: diamond ? 'diamond' : (vipActive ? (planKey || 'vip') : 'free'), resetAt };
}

app.get('/api/me/compliments/quota', auth, asyncRoute(async (req, res) => {
  const quota = await azulGetDailyComplimentQuota(pool, req.user.id);
  res.set('Cache-Control', 'no-store');
  res.json(quota);
}));

app.post('/api/compliments', auth, asyncRoute(async (req, res) => {
  const parsed = complimentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT', details: parsed.error.flatten() });
  const { receiverId, body } = parsed.data;
  if (receiverId === req.user.id) return res.status(400).json({ error: 'CANNOT_COMPLIMENT_SELF' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[req.user.id,'azul_daily_compliments']);
    const receiver = await client.query(
      `SELECT u.id FROM users u JOIN profiles p ON p.user_id=u.id
       WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'`,
      [receiverId]
    );
    if (!receiver.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PROFILE_NOT_AVAILABLE' });
    }
    const quotaBefore = await azulGetDailyComplimentQuota(client, req.user.id);
    if (quotaBefore.remaining <= 0) {
      await client.query('ROLLBACK');
      return res.status(429).json({ error: 'COMPLIMENT_LIMIT_REACHED', complimentQuota: quotaBefore });
    }
    const inserted = await client.query(
      `INSERT INTO compliments(sender_id,receiver_id,body,status)
       VALUES($1,$2,$3,'pending')
       RETURNING id,sender_id,receiver_id,body,status,created_at`,
      [req.user.id, receiverId, body]
    );
    const complimentQuota = await azulGetDailyComplimentQuota(client, req.user.id);
    await client.query('COMMIT');
    res.status(201).json({ success: true, compliment: inserted.rows[0], complimentQuota });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/compliments/inbox', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT c.id,c.sender_id,c.receiver_id,c.body,c.status,c.created_at,c.opened_at,c.reply_body,c.replied_at,
            u.full_name AS sender_name,u.gender AS sender_gender,u.age AS sender_age,
            p.city AS sender_city, COALESCE(p.avatar_url,sphoto.public_url,'') AS sender_avatar_url
     FROM compliments c
     JOIN users u ON u.id=c.sender_id
     LEFT JOIN profiles p ON p.user_id=u.id
     LEFT JOIN LATERAL (SELECT public_url FROM profile_photos WHERE user_id=u.id ORDER BY is_primary DESC,position,created_at LIMIT 1) sphoto ON TRUE
     WHERE c.receiver_id=$1 AND u.status='active' AND u.registration_completed=TRUE ORDER BY c.created_at DESC LIMIT 100`,
    [req.user.id]
  );
  res.json({ compliments: result.rows });
}));

app.get('/api/compliments/sent', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT c.id,c.sender_id,c.receiver_id,c.body,c.status,c.created_at,c.opened_at,c.reply_body,c.replied_at,
            EXISTS (
              SELECT 1 FROM compliments opened
              WHERE opened.sender_id=c.sender_id
                AND opened.receiver_id=c.receiver_id
                AND opened.opened_at IS NOT NULL
            ) AS any_compliment_opened,
            u.full_name AS receiver_name,u.age,p.city,p.avatar_url AS receiver_avatar
     FROM compliments c JOIN users u ON u.id=c.receiver_id
     LEFT JOIN profiles p ON p.user_id=u.id
     WHERE c.sender_id=$1 AND u.status='active' AND u.registration_completed=TRUE ORDER BY c.created_at DESC LIMIT 100`,
    [req.user.id]
  );
  res.json({ compliments: result.rows });
}));

app.delete('/api/compliments/:complimentId', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.complimentId).success)
    return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const result = await pool.query(
    `DELETE FROM compliments
     WHERE id=$1 AND (
       sender_id=$2 OR (receiver_id=$2 AND status='replied')
     )
     RETURNING id`,
    [req.params.complimentId, req.user.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'COMPLIMENT_NOT_FOUND_OR_NOT_DELETABLE' });
  res.json({ success: true, deletedId: result.rows[0].id });
}));

app.post('/api/compliments/:complimentId/open', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.complimentId).success)
    return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const result = await pool.query(
    `UPDATE compliments SET opened_at=COALESCE(opened_at,now())
     WHERE id=$1 AND receiver_id=$2
     RETURNING id,opened_at,status`,
    [req.params.complimentId, req.user.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'COMPLIMENT_NOT_FOUND' });
  res.json({ success: true, compliment: result.rows[0] });
}));

app.post('/api/compliments/:complimentId/reject', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.complimentId).success)
    return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const result = await pool.query(
    `UPDATE compliments
     SET status='rejected', opened_at=COALESCE(opened_at,now())
     WHERE id=$1 AND receiver_id=$2 AND status='pending'
     RETURNING id,opened_at,status`,
    [req.params.complimentId, req.user.id]
  );
  if (result.rowCount) return res.json({ success: true, compliment: result.rows[0] });
  const existing = await pool.query(
    'SELECT id,status FROM compliments WHERE id=$1 AND receiver_id=$2',
    [req.params.complimentId, req.user.id]
  );
  if (!existing.rowCount) return res.status(404).json({ error: 'COMPLIMENT_NOT_FOUND' });
  return res.status(409).json({ error: 'COMPLIMENT_ALREADY_HANDLED', status: existing.rows[0].status });
}));

app.post('/api/compliments/:complimentId/reply', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.complimentId).success)
    return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const parsed = z.object({ body: z.string().trim().min(1).max(1000) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT', details: parsed.error.flatten() });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      `SELECT id,sender_id,receiver_id,status FROM compliments
       WHERE id=$1 AND receiver_id=$2 FOR UPDATE`,
      [req.params.complimentId, req.user.id]
    );
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'COMPLIMENT_NOT_FOUND' });
    }
    const compliment = found.rows[0];
    if (compliment.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'COMPLIMENT_ALREADY_HANDLED' });
    }

    const ids = [compliment.sender_id, compliment.receiver_id].sort();
    const chatResult = await client.query(
      `INSERT INTO chats(user_a,user_b,chat_kind) VALUES($1,$2,'marriage')
       ON CONFLICT(user_a,user_b,chat_kind) DO UPDATE SET user_a=EXCLUDED.user_a
       RETURNING id,user_a,user_b,created_at`, ids
    );
    const chat = chatResult.rows[0];
    await client.query(
      `UPDATE compliments SET status='replied',opened_at=COALESCE(opened_at,now()),reply_body=$2,replied_at=now() WHERE id=$1`,
      [compliment.id, parsed.data.body]
    );
    const messageResult = await client.query(
      `INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)
       RETURNING id,sender_id,body,created_at`,
      [chat.id, req.user.id, parsed.data.body]
    );
    await client.query('COMMIT');
    res.status(201).json({ success: true, chat, message: messageResult.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));
app.post('/api/chats', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ partnerId: z.string().uuid() }).safeParse(req.body);
  if (!parsed.success || parsed.data.partnerId === req.user.id) return res.status(400).json({ error: 'INVALID_INPUT' });
  const ids = [req.user.id, parsed.data.partnerId].sort();
  const [mutual, senderOpened, repliedCompliment] = await Promise.all([
    pool.query('SELECT 1 FROM matches WHERE user_a=$1 AND user_b=$2', ids),
    pool.query(`SELECT 1 FROM compliments WHERE sender_id=$1 AND receiver_id=$2
      AND opened_at IS NOT NULL AND status='pending' LIMIT 1`, [req.user.id, parsed.data.partnerId]),
    pool.query(`SELECT 1 FROM compliments WHERE
      ((sender_id=$1 AND receiver_id=$2) OR (sender_id=$2 AND receiver_id=$1))
      AND status='replied' LIMIT 1`, [req.user.id, parsed.data.partnerId])
  ]);
  // Pending opened compliments allow the sender; an actual reply allows both participants.
  if (!mutual.rowCount && !senderOpened.rowCount && !repliedCompliment.rowCount)
    return res.status(403).json({ error: 'MUTUAL_MATCH_OR_OPENED_COMPLIMENT_REQUIRED' });
  const created = await pool.query(`INSERT INTO chats(user_a,user_b,chat_kind) VALUES($1,$2,'marriage') ON CONFLICT(user_a,user_b,chat_kind) DO UPDATE SET user_a=EXCLUDED.user_a RETURNING id,user_a,user_b,chat_kind,created_at`, ids);
  res.status(201).json({ chat: created.rows[0] });
}));

// Unmatch a marriage partner and delete only the marriage chat for this pair.
app.delete('/api/chats/partner/:partnerId', auth, asyncRoute(async (req, res) => {
  const partnerId = req.params.partnerId;
  if (!z.string().uuid().safeParse(partnerId).success || partnerId === req.user.id)
    return res.status(400).json({ error: 'INVALID_PARTNER_ID' });

  const ids = [req.user.id, partnerId].sort();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const chatResult = await client.query(
      "DELETE FROM chats WHERE user_a=$1 AND user_b=$2 AND chat_kind='marriage' RETURNING id",
      ids
    );
    const matchResult = await client.query(
      'DELETE FROM matches WHERE user_a=$1 AND user_b=$2 RETURNING id',
      ids
    );
    const likesResult = await client.query(
      'DELETE FROM likes WHERE (from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)',
      [req.user.id, partnerId]
    );
    await client.query('COMMIT');
    res.json({
      success: true,
      unmatched: true,
      chatDeleted: chatResult.rowCount > 0,
      matchDeleted: matchResult.rowCount > 0,
      relationshipLikesDeleted: likesResult.rowCount
    });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/community/friend-chats', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({partnerId:z.string().uuid()}).strict().safeParse(req.body);
  if (!parsed.success || parsed.data.partnerId===req.user.id) return res.status(400).json({error:'INVALID_INPUT'});
  // Enforce paid publisher messaging on the server using the verified VIP access flag.
  const vipAccess = await pool.query(
    `SELECT (COALESCE((settings->>'azulVipActive')::boolean,false)
       AND (NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL AND (settings->>'azulVipExpiresAt')::timestamptz > NOW()))) AS active
       FROM user_settings WHERE user_id=$1`,
    [req.user.id]
  );
  if (!vipAccess.rows[0]?.active) return res.status(403).json({error:'VIP_REQUIRED'});
  const target = await pool.query(
    `SELECT COALESCE((us.settings->>'blockJamaaMessages')::boolean,false) AS blocks_jamaa_messages
       FROM users u JOIN profiles p ON p.user_id=u.id
       LEFT JOIN user_settings us ON us.user_id=u.id
      WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'`,
    [parsed.data.partnerId]
  );
  if (!target.rowCount) return res.status(404).json({error:'PROFILE_NOT_FOUND'});
  if (target.rows[0].blocks_jamaa_messages)
    return res.status(403).json({error:'JAMAA_MESSAGES_BLOCKED'});
  const ids=[req.user.id,parsed.data.partnerId].sort();
  const created=await pool.query(
    "INSERT INTO chats(user_a,user_b,chat_kind) VALUES($1,$2,'friends') ON CONFLICT(user_a,user_b,chat_kind) DO UPDATE SET user_a=EXCLUDED.user_a RETURNING id,user_a,user_b,chat_kind,created_at",
    ids
  );
  res.status(201).json({chat:created.rows[0]});
}));

app.post('/api/users/:userId/block', auth, asyncRoute(async (req, res) => {
  const parsed=z.string().uuid().safeParse(req.params.userId);
  if(!parsed.success||parsed.data===req.user.id)return res.status(400).json({error:'INVALID_USER'});
  const targetId=parsed.data;
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const target=await client.query("SELECT id FROM users WHERE id=$1 AND status='active'",[targetId]);
    if(!target.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'USER_NOT_FOUND'});}
    await client.query(
      'INSERT INTO user_blocks(blocker_id,blocked_id) VALUES($1,$2) ON CONFLICT(blocker_id,blocked_id) DO NOTHING',
      [req.user.id,targetId]
    );
    const a=req.user.id<targetId?req.user.id:targetId;
    const b=req.user.id<targetId?targetId:req.user.id;
    await client.query('DELETE FROM chats WHERE user_a=$1 AND user_b=$2',[a,b]);
    await client.query('DELETE FROM matches WHERE user_a=$1 AND user_b=$2',[a,b]);
    await client.query('DELETE FROM likes WHERE (from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)',[req.user.id,targetId]);
    await client.query('DELETE FROM compliments WHERE (sender_id=$1 AND receiver_id=$2) OR (sender_id=$2 AND receiver_id=$1)',[req.user.id,targetId]);
    await client.query('DELETE FROM profile_actions WHERE (actor_id=$1 AND target_id=$2) OR (actor_id=$2 AND target_id=$1)',[req.user.id,targetId]);
    await client.query('COMMIT');
    res.json({success:true,blockedId:targetId});
  }catch(error){
    await client.query('ROLLBACK');
    throw error;
  }finally{client.release();}
}));

app.get('/api/me/blocks', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT u.id,COALESCE(NULLIF(BTRIM(u.full_name),''),NULLIF(split_part(u.email,'@',1),''),'AZUL member') AS name,COALESCE(NULLIF(BTRIM(u.full_name),''),NULLIF(split_part(u.email,'@',1),''),'AZUL member') AS display_name,u.age,u.country,
       COALESCE(p.avatar_url,'') AS avatar,ub.created_at
       FROM user_blocks ub JOIN users u ON u.id=ub.blocked_id
       LEFT JOIN profiles p ON p.user_id=u.id
      WHERE ub.blocker_id=$1 ORDER BY ub.created_at DESC`,
    [req.user.id]
  );
  res.json({blocks:result.rows});
}));
app.delete('/api/me/blocks/:blockedId', auth, asyncRoute(async (req, res) => {
  const parsed=z.string().uuid().safeParse(req.params.blockedId);
  if(!parsed.success||parsed.data===req.user.id)return res.status(400).json({error:'INVALID_INPUT'});
  const result=await pool.query(
    'DELETE FROM user_blocks WHERE blocker_id=$1 AND blocked_id=$2 RETURNING blocked_id',
    [req.user.id,parsed.data]
  );
  if(!result.rowCount)return res.status(404).json({error:'BLOCK_NOT_FOUND'});
  res.json({success:true,unblockedId:result.rows[0].blocked_id});
}));

app.get('/api/community/posts', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT p.id,p.author_id,p.body,COALESCE(meta.category,'نقاش الزواج') AS category,u.full_name AS author,
      COALESCE(pr.avatar_url, photos.avatar, '') AS avatar,
      (SELECT count(*)::int FROM post_likes l WHERE l.post_id=p.id) AS likes_count,
      EXISTS(SELECT 1 FROM post_likes mine WHERE mine.post_id=p.id AND mine.user_id=$1) AS liked_by_me,
      (SELECT count(*)::int FROM post_comments c WHERE c.post_id=p.id) AS comments_count,
      (SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id',c.id,'author',cu.full_name,'body',c.body,'created_at',c.created_at
      ) ORDER BY c.created_at ASC),'[]'::jsonb)
       FROM (SELECT * FROM post_comments WHERE post_id=p.id ORDER BY created_at DESC LIMIT 30) c
       JOIN users cu ON cu.id=c.user_id WHERE cu.status='active' AND cu.registration_completed=TRUE) AS comments,
      (SELECT v.option_id FROM community_poll_votes v
       WHERE v.post_id=p.id AND v.user_id=$1) AS my_vote,
      CASE WHEN cp.post_id IS NULL THEN NULL ELSE jsonb_build_object(
        'totalVotes',(SELECT count(*)::int FROM community_poll_votes v WHERE v.post_id=p.id),
        'options',(SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'id',o.id,'label',o.label,'votes',(SELECT count(*)::int FROM community_poll_votes v WHERE v.post_id=p.id AND v.option_id=o.id)
        ) ORDER BY o.position),'[]'::jsonb) FROM community_poll_options o WHERE o.post_id=p.id)
      ) END AS poll
     FROM community_posts p
     JOIN users u ON u.id=p.author_id
     LEFT JOIN community_post_meta meta ON meta.post_id=p.id
     LEFT JOIN profiles pr ON pr.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT pp.public_url AS avatar FROM profile_photos pp
       WHERE pp.user_id=u.id ORDER BY pp.is_primary DESC,pp.position,pp.created_at LIMIT 1
     ) photos ON TRUE
     LEFT JOIN community_polls cp ON cp.post_id=p.id
     WHERE u.status='active' AND u.registration_completed=TRUE
     ORDER BY p.created_at DESC LIMIT 50`, [req.user.id]);
  res.json({ posts: result.rows });
}));

app.get('/api/community/progress', auth, asyncRoute(async (req, res) => {
  const result = await pool.query('SELECT count(*)::int AS liked_posts FROM post_likes WHERE user_id=$1', [req.user.id]);
  res.json({ likedPosts: result.rows[0].liked_posts, target: 5 });
}));

app.post('/api/community/posts', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    body: z.string().trim().min(1).max(3000),
    category: z.enum(['نقاش الزواج','نصائح وتجارب','استطلاع رأي']).default('نقاش الزواج'),
    pollOptions: z.array(z.string().trim().min(1).max(180)).max(3).optional().default([])
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT', details: parsed.error.flatten() });
  const options = parsed.data.pollOptions;
  if ((parsed.data.category === 'استطلاع رأي' || options.length) && options.length < 2)
    return res.status(400).json({ error: 'POLL_NEEDS_TWO_OPTIONS' });
  const normalizedOptions = options.map(option => option.replace(/[\s\u200e\u200f]+/g, ' ').trim().toLocaleLowerCase());
  if (new Set(normalizedOptions).size !== normalizedOptions.length)
    return res.status(400).json({ error: 'DUPLICATE_POLL_OPTIONS' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const created = await client.query(
      'INSERT INTO community_posts(author_id,body) VALUES($1,$2) RETURNING id,author_id,body,created_at',
      [req.user.id, parsed.data.body]);
    const post = created.rows[0];
    await client.query('INSERT INTO community_post_meta(post_id,category) VALUES($1,$2)', [post.id,parsed.data.category]);

    if (options.length) {
      await client.query('INSERT INTO community_polls(post_id) VALUES($1)', [post.id]);
      for (let i=0;i<options.length;i++)
        await client.query('INSERT INTO community_poll_options(post_id,label,position) VALUES($1,$2,$3)', [post.id,options[i],i]);
    }
    await client.query('COMMIT');
    res.status(201).json({ post });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/community/posts/:postId/like', auth, asyncRoute(async (req, res) => {
  const exists = await pool.query('SELECT 1 FROM community_posts WHERE id=$1', [req.params.postId]);
  if (!exists.rowCount) return res.status(404).json({ error: 'POST_NOT_FOUND' });
  const removed = await pool.query('DELETE FROM post_likes WHERE post_id=$1 AND user_id=$2 RETURNING post_id', [req.params.postId,req.user.id]);
  let liked = false;
  if (!removed.rowCount) {
    await pool.query('INSERT INTO post_likes(post_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.params.postId,req.user.id]);
    liked = true;
  }
  const count = await pool.query('SELECT count(*)::int AS count FROM post_likes WHERE post_id=$1', [req.params.postId]);
  res.json({ liked, likes: count.rows[0].count });
}));

app.post('/api/community/posts/:postId/comments', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ body: z.string().trim().min(1).max(1000) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT' });
  const created = await pool.query(
    `INSERT INTO post_comments(post_id,user_id,body)
     SELECT p.id,$2,$3 FROM community_posts p WHERE p.id=$1
     RETURNING id,post_id,user_id,body,created_at`,
    [req.params.postId,req.user.id,parsed.data.body]);
  if (!created.rowCount) return res.status(404).json({ error: 'POST_NOT_FOUND' });
  const user = await pool.query('SELECT full_name FROM users WHERE id=$1',[req.user.id]);
  res.status(201).json({ comment: {...created.rows[0],author:user.rows[0]?.full_name || 'عضو Azul'} });
}));

app.post('/api/community/posts/:postId/vote', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ optionId: z.string().uuid() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT' });
  const option = await pool.query(
    'SELECT 1 FROM community_poll_options WHERE post_id=$1 AND id=$2',
    [req.params.postId,parsed.data.optionId]);
  if (!option.rowCount) return res.status(404).json({ error: 'POLL_OPTION_NOT_FOUND' });
  await pool.query(
    `INSERT INTO community_poll_votes(post_id,option_id,user_id) VALUES($1,$2,$3)
     ON CONFLICT(post_id,user_id) DO UPDATE SET option_id=EXCLUDED.option_id,created_at=now()`,
    [req.params.postId,parsed.data.optionId,req.user.id]);
  res.json({ success: true });
}));

app.get('/api/chats', auth, asyncRoute(async (req, res) => {
  // Backfill chat rows for older mutual matches created before chat persistence
  // was coupled to the mutual-like transaction.
  await pool.query(
    "INSERT INTO chats(user_a,user_b,chat_kind) SELECT user_a,user_b,'marriage' FROM matches WHERE user_a=$1 OR user_b=$1 ON CONFLICT(user_a,user_b,chat_kind) DO NOTHING",
    [req.user.id]
  );
  const result = await pool.query(
    `SELECT c.id,c.created_at,
      partner.id AS partner_id,
      partner.full_name AS partner_name,
      p.city AS partner_city,
      COALESCE(photo_data.primary_photo, p.avatar_url, photo_data.first_photo, '') AS partner_avatar,
      COALESCE(photo_data.photos, '[]'::jsonb) AS partner_photos,
      COALESCE(photo_data.photo_metadata, '[]'::jsonb) AS partner_photo_metadata,
      (SELECT CASE WHEN m.body LIKE 'AZUL_CALL:%' THEN 'مكالمة' WHEN m.body LIKE 'AZUL_VOICE:%' THEN '🎤 رسالة صوتية' ELSE m.body END FROM messages m WHERE m.chat_id=c.id ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS last_message,
      EXISTS (
        SELECT 1 FROM messages incoming
        WHERE incoming.chat_id=c.id AND incoming.sender_id<>$1
          AND incoming.body NOT LIKE 'AZUL_CALL:%' AND incoming.body NOT LIKE 'AZUL_VOICE:%'
      ) AS has_incoming_message,
      (SELECT COUNT(*)::int FROM messages um WHERE um.chat_id=c.id AND um.sender_id<>$1 AND um.body NOT LIKE 'AZUL_CALL:%' AND um.created_at>COALESCE((SELECT rs.last_read_at FROM chat_read_states rs WHERE rs.chat_id=c.id AND rs.user_id=$1),'-infinity'::timestamptz)) AS unread_count
     FROM chats c
     JOIN users partner ON partner.id = CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END
     LEFT JOIN profiles p ON p.user_id=partner.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos,
         (array_agg(pp.public_url ORDER BY pp.position,pp.created_at))[1] AS first_photo,
         (array_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at))[1] AS primary_photo,
         jsonb_agg(jsonb_build_object(
           'url',pp.public_url,
           'face',CASE WHEN pp.face_detection_status='detected' AND pp.face_x IS NOT NULL AND pp.face_y IS NOT NULL
             THEN jsonb_build_object('x',pp.face_x,'y',pp.face_y,'width',pp.face_width,'height',pp.face_height,'outline',COALESCE(pp.face_outline,'[]'::jsonb))
             ELSE NULL END
         ) ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photo_metadata
       FROM profile_photos pp WHERE pp.user_id=partner.id
     ) photo_data ON TRUE
     WHERE partner.status='active' AND partner.registration_completed=TRUE AND c.chat_kind='marriage' AND (c.user_a=$1 OR c.user_b=$1)
       AND (
         EXISTS (
           SELECT 1 FROM matches mt
           WHERE mt.user_a=LEAST(c.user_a,c.user_b)
             AND mt.user_b=GREATEST(c.user_a,c.user_b)
         )
         OR EXISTS (
           SELECT 1 FROM compliments cp
           WHERE cp.sender_id=$1
             AND cp.receiver_id=CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END
             AND cp.opened_at IS NOT NULL
             AND cp.status='pending'
         )
         OR EXISTS (
           SELECT 1 FROM compliments cp
           WHERE cp.status='replied'
             AND (
               (cp.sender_id=c.user_a AND cp.receiver_id=c.user_b)
               OR (cp.sender_id=c.user_b AND cp.receiver_id=c.user_a)
             )
         )
       )
     ORDER BY c.created_at DESC`, [req.user.id]);
  const friends = await pool.query(
    `SELECT c.id,c.created_at,partner.id AS partner_id,partner.full_name AS partner_name,
       p.city AS partner_city,
       COALESCE(photo_data.primary_photo,p.avatar_url,photo_data.first_photo,'') AS partner_avatar,
       COALESCE(photo_data.photos,'[]'::jsonb) AS partner_photos,
       COALESCE(photo_data.photo_metadata,'[]'::jsonb) AS partner_photo_metadata,
       (SELECT CASE WHEN m.body LIKE 'AZUL_CALL:%' THEN 'مكالمة' WHEN m.body LIKE 'AZUL_VOICE:%' THEN '🎤 رسالة صوتية' ELSE m.body END FROM messages m WHERE m.chat_id=c.id ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS last_message,
      (SELECT COUNT(*)::int FROM messages um WHERE um.chat_id=c.id AND um.sender_id<>$1 AND um.body NOT LIKE 'AZUL_CALL:%' AND um.created_at>COALESCE((SELECT rs.last_read_at FROM chat_read_states rs WHERE rs.chat_id=c.id AND rs.user_id=$1),'-infinity'::timestamptz)) AS unread_count
     FROM chats c
     JOIN users partner ON partner.id=CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END
     LEFT JOIN profiles p ON p.user_id=partner.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos,
         (array_agg(pp.public_url ORDER BY pp.position,pp.created_at))[1] AS first_photo,
         (array_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at))[1] AS primary_photo,
         jsonb_agg(jsonb_build_object(
           'url',pp.public_url,
           'face',CASE WHEN pp.face_detection_status='detected' AND pp.face_x IS NOT NULL AND pp.face_y IS NOT NULL
             THEN jsonb_build_object('x',pp.face_x,'y',pp.face_y,'width',pp.face_width,'height',pp.face_height,'outline',COALESCE(pp.face_outline,'[]'::jsonb))
             ELSE NULL END
         ) ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photo_metadata
       FROM profile_photos pp WHERE pp.user_id=partner.id
     ) photo_data ON TRUE
     WHERE partner.status='active' AND partner.registration_completed=TRUE AND c.chat_kind='friends' AND (c.user_a=$1 OR c.user_b=$1)
     ORDER BY c.created_at DESC`,[req.user.id]);
  res.json({ chats: result.rows, friendChats: friends.rows });
}));

// AZUL realtime transport: private call events and voice files in DigitalOcean Spaces.
const AZUL_CALL_PREFIX='AZUL_CALL:',AZUL_VOICE_PREFIX='AZUL_VOICE:',AZUL_AUDIO_MAX_BYTES=12*1024*1024;
const AZUL_AUDIO_TYPES=['audio/webm','audio/ogg','audio/mp4','audio/mpeg','audio/aac'];
const azulCallBody=(id,type,payload={})=>AZUL_CALL_PREFIX+JSON.stringify({call_id:id,event_type:type,payload});
async function azulChatForMember(chatId,userId){const r=await pool.query('SELECT id,user_a,user_b FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)',[chatId,userId]);return r.rows[0]||null;}
async function azulInsertCallEvent(chatId,userId,id,type,payload={}){return pool.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3) RETURNING created_at',[chatId,userId,azulCallBody(id,type,payload)]);}
async function azulCallContext(id,userId){
 if(!/^[0-9a-f-]{36}$/i.test(String(id||'')))return null;
 const r=await pool.query('SELECT m.id,m.chat_id,m.sender_id,m.body,m.created_at,c.user_a,c.user_b FROM messages m JOIN chats c ON c.id=m.chat_id WHERE m.body LIKE $1 AND m.body LIKE $2 AND (c.user_a=$3 OR c.user_b=$3) ORDER BY m.created_at ASC,m.id ASC LIMIT 1000',[AZUL_CALL_PREFIX+'%','%'+id+'%',userId]);
 const rows=r.rows.map(row=>{try{return {...row,event:JSON.parse(row.body.slice(AZUL_CALL_PREFIX.length))};}catch{return null;}}).filter(x=>x&&x.event.call_id===id);
 const inv=rows.find(x=>x.event.event_type==='invite');if(!inv)return null;
 return {chatId:inv.chat_id,callerId:inv.event.payload.caller_id,calleeId:inv.event.payload.callee_id,callType:inv.event.payload.call_type,rows};
}
function azulCallState(ctx){
 const t=ctx.rows.map(x=>x.event.event_type);if(t.includes('hangup'))return 'ended';if(t.includes('reject'))return 'rejected';
 const inv=ctx.rows.find(x=>x.event.event_type==='invite'),accepted=t.includes('accept'),last=ctx.rows.reduce((v,x)=>!v||new Date(x.created_at)>new Date(v.created_at)?x:v,null),age=inv?Date.now()-new Date(inv.created_at).getTime():Infinity;
 if(!accepted&&age>90000)return 'missed';if(accepted&&last&&Date.now()-new Date(last.created_at).getTime()>45000)return 'ended';return accepted?'accepted':'ringing';
}
app.post('/api/chats/:chatId/calls',auth,asyncRoute(async(req,res)=>{
 const p=z.object({type:z.enum(['audio','video'])}).strict().safeParse(req.body);if(!p.success)return res.status(400).json({error:'INVALID_CALL_TYPE'});
 const client=await pool.connect();try{await client.query('BEGIN');const cr=await client.query('SELECT id,user_a,user_b FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2) FOR UPDATE',[req.params.chatId,req.user.id]),chat=cr.rows[0];
  if(!chat){await client.query('ROLLBACK');return res.status(404).json({error:'CHAT_NOT_FOUND'});}await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(chat.id)]);
  const recent=await client.query('SELECT body FROM messages WHERE chat_id=$1 AND body LIKE $2 ORDER BY created_at DESC LIMIT 150',[chat.id,AZUL_CALL_PREFIX+'%']);
  for(const row of recent.rows){try{const e=JSON.parse(row.body.slice(AZUL_CALL_PREFIX.length));if(e.event_type!=='invite')continue;const ctx=await azulCallContext(e.call_id,req.user.id);if(ctx&&['ringing','accepted'].includes(azulCallState(ctx))){await client.query('ROLLBACK');return res.status(409).json({error:'CALL_ALREADY_ACTIVE'});}}catch{}}
  const partner=chat.user_a===req.user.id?chat.user_b:chat.user_a,id=crypto.randomUUID();await client.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)',[chat.id,req.user.id,azulCallBody(id,'invite',{caller_id:req.user.id,callee_id:partner,call_type:p.data.type})]);await client.query('COMMIT');azulSendIncomingCallPush(partner,{id,chat_id:chat.id,caller_id:req.user.id,call_type:p.data.type}).catch(error=>console.warn('AZUL_FCM_SEND_FAILED:',error.code||error.message));res.status(201).json({call:{id,chat_id:chat.id,caller_id:req.user.id,callee_id:partner,call_type:p.data.type,status:'ringing'}});
 }catch(e){try{await client.query('ROLLBACK');}catch{}throw e;}finally{client.release();}
}));
app.post('/api/push/register',auth,asyncRoute(async(req,res)=>{
  const parsed=z.object({token:z.string().min(40).max(4096)}).strict().safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:'INVALID_PUSH_TOKEN'});
  await pool.query("INSERT INTO push_devices(user_id,provider,device_token) VALUES($1,'fcm',$2) ON CONFLICT(device_token) DO UPDATE SET user_id=EXCLUDED.user_id,provider='fcm'",[req.user.id,parsed.data.token]);
  res.json({success:true});
}));
app.delete('/api/push/register',auth,asyncRoute(async(req,res)=>{
  const parsed=z.object({token:z.string().min(40).max(4096)}).strict().safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:'INVALID_PUSH_TOKEN'});
  await pool.query("DELETE FROM push_devices WHERE user_id=$1 AND provider='fcm' AND device_token=$2",[req.user.id,parsed.data.token]);
  res.json({success:true});
}));

app.get('/api/calls/incoming',auth,asyncRoute(async(req,res)=>{
 const r=await pool.query(`
  WITH recent_events AS (
   SELECT m.id,m.chat_id,m.sender_id,m.body,m.created_at,
          substring(m.body from length($2)+1)::jsonb AS ev
   FROM messages m JOIN chats c ON c.id=m.chat_id
   WHERE (c.user_a=$1 OR c.user_b=$1) AND m.body LIKE $3
     AND m.created_at > now() - interval '3 minutes'
  ),
  incoming_ids AS (
   SELECT ev->>'call_id' AS call_id,chat_id,
          ev->'payload'->>'caller_id' AS caller_id,
          ev->'payload'->>'call_type' AS call_type,min(created_at) AS invited_at
   FROM recent_events WHERE ev->>'event_type'='invite' AND ev->'payload'->>'callee_id'=$1::text
   GROUP BY ev->>'call_id',chat_id,ev->'payload'->>'caller_id',ev->'payload'->>'call_type'
  ),
  active AS (
   SELECT i.*,e.last_event FROM incoming_ids i
   LEFT JOIN LATERAL (
    SELECT ev->>'event_type' AS last_event FROM recent_events x
    WHERE x.ev->>'call_id'=i.call_id ORDER BY created_at DESC,id DESC LIMIT 1
   ) e ON TRUE
   WHERE i.invited_at > now() - interval '90 seconds'
  )
  SELECT a.call_id AS id,a.chat_id,a.caller_id,a.call_type,
         COALESCE(u.full_name,'عضو AZUL') AS caller_name,COALESCE(ph.public_url,'') AS caller_avatar
  FROM active a LEFT JOIN users u ON u.id=a.caller_id::uuid
  LEFT JOIN LATERAL (SELECT public_url FROM profile_photos WHERE user_id=a.caller_id::uuid ORDER BY is_primary DESC,position,created_at LIMIT 1) ph ON TRUE
  WHERE a.last_event NOT IN ('accept','reject','hangup') ORDER BY a.invited_at DESC LIMIT 5
 `,[req.user.id,AZUL_CALL_PREFIX,AZUL_CALL_PREFIX+'%']);
 res.json({calls:r.rows});
}));
app.post('/api/calls/:callId/accept',auth,asyncRoute(async(req,res)=>{
 const client=await pool.connect();try{
  await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(req.params.callId)]);
  const c=await azulCallContext(req.params.callId,req.user.id);
  if(!c||c.calleeId!==req.user.id){await client.query('ROLLBACK');return res.status(404).json({error:'CALL_NOT_FOUND'});}
  const state=azulCallState(c);
  // Idempotent acceptance: if the server committed but the mobile response
  // was lost, a safe retry must return success instead of rejecting the call.
  if(state==='accepted'){await client.query('COMMIT');return res.json({success:true,alreadyAccepted:true});}
  if(state!=='ringing'){await client.query('ROLLBACK');return res.status(409).json({error:'CALL_NOT_RINGING'});}
  await client.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)',[c.chatId,req.user.id,azulCallBody(req.params.callId,'accept')]);
  await client.query('COMMIT');
  azulSendCallCancellationPush(c.calleeId,req.params.callId).catch(error=>console.warn('AZUL_FCM_CANCEL_FAILED:',error.code||error.message));
  res.json({success:true});
 }catch(e){try{await client.query('ROLLBACK');}catch{}throw e;}finally{client.release();}
}));
app.get('/api/calls/:callId/events',auth,asyncRoute(async(req,res)=>{const c=await azulCallContext(req.params.callId,req.user.id);if(!c)return res.status(404).json({error:'CALL_NOT_FOUND'});const after=String(req.query.after||''),all=c.rows.filter(x=>x.event.event_type!=='invite'),afterIndex=after?all.findIndex(x=>String(x.id)===after):-1,events=all.slice(afterIndex+1).map(x=>({id:String(x.id),sender_id:x.sender_id,event_type:x.event.event_type,payload:x.event.payload||{}}));res.json({events,callStatus:azulCallState(c)});}));
app.post('/api/calls/:callId/events',auth,asyncRoute(async(req,res)=>{
 const p=z.object({type:z.enum(['offer','answer','ice','reject','heartbeat','camera_request','camera_accept','camera_reject']),payload:z.unknown().optional()}).strict().safeParse(req.body);if(!p.success)return res.status(400).json({error:'INVALID_CALL_EVENT'});
 if(p.data.type==='heartbeat'&&(!p.data.payload||JSON.stringify(p.data.payload).length>1000))return res.status(400).json({error:'INVALID_HEARTBEAT'});
 if(p.data.type==='ice'&&(!p.data.payload||JSON.stringify(p.data.payload).length>12000))return res.status(400).json({error:'INVALID_ICE_CANDIDATE'});if(['offer','answer'].includes(p.data.type)&&(!p.data.payload||JSON.stringify(p.data.payload).length>64000))return res.status(400).json({error:'INVALID_SESSION_DESCRIPTION'});
 let c=null;const client=p.data.type==='reject'?await pool.connect():null;
 try{
  if(client){await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(req.params.callId)]);}
  c=await azulCallContext(req.params.callId,req.user.id);if(!c){if(client)await client.query('ROLLBACK');return res.status(404).json({error:'CALL_NOT_FOUND'});}
  const caller=c.callerId===req.user.id,callee=c.calleeId===req.user.id;if(!caller&&!callee){if(client)await client.query('ROLLBACK');return res.status(403).json({error:'CALL_FORBIDDEN'});}
  const state=azulCallState(c);if(['ended','rejected','missed'].includes(state)){if(client)await client.query('ROLLBACK');return res.status(409).json({error:'CALL_ALREADY_ENDED'});}
  if((p.data.type==='offer'&&!caller&&!c.rows.some(x=>x.event.event_type==='camera_accept'))||(p.data.type==='answer'&&!callee&&!c.rows.some(x=>x.event.event_type==='camera_accept'))){if(client)await client.query('ROLLBACK');return res.status(403).json({error:'CALL_EVENT_FORBIDDEN'});}
  if(p.data.type==='heartbeat'&&state!=='accepted'){if(client)await client.query('ROLLBACK');return res.status(409).json({error:'CALL_NOT_ACCEPTED'});}
  if(p.data.type==='reject'&&(!callee||state!=='ringing')){if(client)await client.query('ROLLBACK');return res.status(403).json({error:'CALL_EVENT_FORBIDDEN'});}
  if(client){await client.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)',[c.chatId,req.user.id,azulCallBody(req.params.callId,'reject')]);await client.query('COMMIT');}
  else await azulInsertCallEvent(c.chatId,req.user.id,req.params.callId,p.data.type,p.data.payload||{});
 }catch(error){if(client)try{await client.query('ROLLBACK');}catch{}throw error;}finally{client?.release();}
 if(p.data.type==='reject')azulSendCallCancellationPush(c.callerId,req.params.callId).catch(error=>console.warn('AZUL_FCM_CANCEL_FAILED:',error.code||error.message));
 res.status(201).json({success:true});
}));
app.post('/api/calls/:callId/end',auth,asyncRoute(async(req,res)=>{
 const parsed=z.object({durationSeconds:z.number().int().min(0).max(7200).optional()}).strict().safeParse(req.body||{});
 if(!parsed.success)return res.status(400).json({error:'INVALID_CALL_DURATION'});
 const client=await pool.connect();let c=null;
 try{
  await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(req.params.callId)]);
  c=await azulCallContext(req.params.callId,req.user.id);
  if(!c){await client.query('ROLLBACK');return res.status(404).json({error:'CALL_NOT_FOUND'});}
  const hasTerminalEvent=c.rows.some(x=>['hangup','reject'].includes(x.event.event_type));
  if(!hasTerminalEvent)await client.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)',[c.chatId,req.user.id,azulCallBody(req.params.callId,'hangup',{duration_seconds:parsed.data.durationSeconds??null})]);
  await client.query('COMMIT');
 }catch(error){try{await client.query('ROLLBACK');}catch{}throw error;}finally{client.release();}
 azulSendCallCancellationPush(c.callerId===req.user.id?c.calleeId:c.callerId,req.params.callId).catch(error=>console.warn('AZUL_FCM_CANCEL_FAILED:',error.code||error.message));
 res.json({success:true});
}));
app.get('/api/realtime/turn-credentials',auth,asyncRoute(async(_req,res)=>{const iceServers=[{urls:'stun:stun.l.google.com:19302'}],urls=String(process.env.TURN_URLS||'').split(',').map(x=>x.trim()).filter(Boolean),secret=process.env.TURN_SHARED_SECRET||'';let turnConfigured=false;if(urls.length&&secret){const username=`${Math.floor(Date.now()/1000)+3600}:azul`,credential=crypto.createHmac('sha1',secret).update(username).digest('base64');iceServers.push({urls,username,credential});turnConfigured=true;}res.set('Cache-Control','no-store');res.json({iceServers,turnConfigured});}));
app.post('/api/chats/:chatId/audio/upload-url',auth,asyncRoute(async(req,res)=>{
 if(!spaces||!process.env.SPACES_BUCKET||!cdnBase())return res.status(503).json({error:'AUDIO_STORAGE_NOT_CONFIGURED'});const p=z.object({contentType:z.enum(AZUL_AUDIO_TYPES),size:z.number().int().positive().max(AZUL_AUDIO_MAX_BYTES)}).strict().safeParse(req.body);if(!p.success)return res.status(400).json({error:'INVALID_AUDIO'});
 const chat=await azulChatForMember(req.params.chatId,req.user.id);if(!chat)return res.status(404).json({error:'CHAT_NOT_FOUND'});const ext=({'audio/webm':'webm','audio/ogg':'ogg','audio/mp4':'m4a','audio/mpeg':'mp3','audio/aac':'aac'})[p.data.contentType],key='chats/'+chat.id+'/audio/'+req.user.id+'/'+crypto.randomUUID()+'.'+ext;
 const uploadUrl=await getSignedUrl(spaces,new PutObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:key,ContentType:p.data.contentType}),{expiresIn:300});res.json({uploadUrl,key,contentType:p.data.contentType,size:p.data.size,expiresIn:300});
}));
app.post('/api/chats/:chatId/audio/complete',auth,asyncRoute(async(req,res)=>{
 if(!spaces||!process.env.SPACES_BUCKET||!cdnBase())return res.status(503).json({error:'AUDIO_STORAGE_NOT_CONFIGURED'});const p=z.object({key:z.string().min(1).max(500),contentType:z.enum(AZUL_AUDIO_TYPES),size:z.number().int().positive().max(AZUL_AUDIO_MAX_BYTES),durationSeconds:z.number().int().min(1).max(600)}).strict().safeParse(req.body),chat=await azulChatForMember(req.params.chatId,req.user.id);
 if(!p.success||!chat||!p.data.key.startsWith('chats/'+chat.id+'/audio/'+req.user.id+'/'))return res.status(400).json({error:'INVALID_AUDIO_UPLOAD'});const h=await spaces.send(new HeadObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:p.data.key}));
 if(!h.ContentLength||h.ContentLength!==p.data.size||h.ContentLength>AZUL_AUDIO_MAX_BYTES||h.ContentType!==p.data.contentType)return res.status(400).json({error:'AUDIO_METADATA_MISMATCH'});await spaces.send(new PutObjectAclCommand({Bucket:process.env.SPACES_BUCKET,Key:p.data.key,ACL:'public-read'}));
 const voice={audioUrl:cdnBase()+'/'+p.data.key,duration_seconds:p.data.durationSeconds,content_type:p.data.contentType};
 const existing=await pool.query('SELECT id,sender_id,created_at,body FROM messages WHERE chat_id=$1 AND sender_id=$2 AND body LIKE $3 ORDER BY created_at ASC LIMIT 1',[chat.id,req.user.id,AZUL_VOICE_PREFIX+'%'+p.data.key+'%']);
 if(existing.rowCount){let prior={};try{prior=JSON.parse(existing.rows[0].body.slice(AZUL_VOICE_PREFIX.length));}catch{}return res.status(200).json({message:{id:existing.rows[0].id,sender_id:existing.rows[0].sender_id,created_at:existing.rows[0].created_at,type:'voice',...prior},duplicate:true});}
 const saved=await pool.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3) RETURNING id,sender_id,created_at',[chat.id,req.user.id,AZUL_VOICE_PREFIX+JSON.stringify({...voice,storage_key:p.data.key})]);res.status(201).json({message:{...saved.rows[0],type:'voice',...voice}});

}));

app.post('/api/chats/:chatId/read', auth, asyncRoute(async (req, res) => {
  const member=await pool.query('SELECT 1 FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)',[req.params.chatId,req.user.id]);
  if(!member.rowCount)return res.status(404).json({error:'CHAT_NOT_FOUND'});
  await pool.query(`INSERT INTO chat_read_states(chat_id,user_id,last_read_at) VALUES($1,$2,now()) ON CONFLICT(chat_id,user_id) DO UPDATE SET last_read_at=GREATEST(chat_read_states.last_read_at,EXCLUDED.last_read_at)`,[req.params.chatId,req.user.id]);
  res.json({success:true,unreadCount:0});
}));

app.get('/api/chats/:chatId/messages', auth, asyncRoute(async (req, res) => {
  const member = await pool.query('SELECT 1 FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)', [req.params.chatId, req.user.id]);
  if (!member.rowCount) return res.status(404).json({ error: 'CHAT_NOT_FOUND' });
  const result = await pool.query('SELECT id,sender_id,body,created_at FROM (SELECT id,sender_id,body,created_at FROM messages WHERE chat_id=$1 ORDER BY created_at DESC,id DESC LIMIT 500) recent_messages ORDER BY created_at ASC,id ASC', [req.params.chatId]);
  const groupedCalls=new Map();
  for(const row of result.rows)if(row.body.startsWith(AZUL_CALL_PREFIX)){try{const ev=JSON.parse(row.body.slice(AZUL_CALL_PREFIX.length));if(!groupedCalls.has(ev.call_id))groupedCalls.set(ev.call_id,[]);groupedCalls.get(ev.call_id).push({...ev,sender_id:row.sender_id,created_at:row.created_at});}catch{}}
  const messages=result.rows.filter(row=>!row.body.startsWith(AZUL_CALL_PREFIX)).map(row=>{
    if(!row.body.startsWith(AZUL_VOICE_PREFIX))return {...row,type:'text'};
    try{return {...row,body:'',type:'voice',...JSON.parse(row.body.slice(AZUL_VOICE_PREFIX.length))};}catch{return {...row,body:'',type:'voice',audioUrl:'',duration_seconds:0};}
  });
  for(const [callId,events] of groupedCalls){const invite=events.find(e=>e.event_type==='invite');if(!invite)continue;const accepted=events.find(e=>e.event_type==='accept'),ended=events.find(e=>['hangup','reject'].includes(e.event_type));const start=accepted?.created_at||invite.created_at;const savedDuration=Number(ended?.payload?.duration_seconds);const measuredDuration=accepted&&ended?Math.max(0,Math.floor((new Date(ended.created_at)-new Date(start))/1000)):0;const durationSeconds=accepted&&ended&&Number.isFinite(savedDuration)&&savedDuration>=0?savedDuration:measuredDuration;messages.push({id:'call-'+callId,sender_id:invite.sender_id,created_at:invite.created_at,type:'call',call_type:invite.payload?.call_type||'audio',direction:invite.payload?.caller_id===req.user.id?'outgoing':'incoming',status:ended?(ended.event_type==='reject'?'rejected':'ended'):accepted?'active':'missed',duration_seconds:durationSeconds});}
  messages.sort((a,b)=>new Date(a.created_at)-new Date(b.created_at));res.json({messages});
}));

app.post('/api/chats/:chatId/messages', auth, asyncRoute(async (req, res) => {
let azulModerationSchemaPromise=null;
async function ensureAzulModerationSchema(){if(!azulModerationSchemaPromise)azulModerationSchemaPromise=pool.query("CREATE TABLE IF NOT EXISTS chat_moderation_flags(id BIGSERIAL PRIMARY KEY,chat_id UUID NOT NULL REFERENCES chats(id) ON DELETE CASCADE,message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,reason VARCHAR(40) NOT NULL,matched_terms JSONB NOT NULL DEFAULT '[]'::jsonb,status VARCHAR(20) NOT NULL DEFAULT 'pending',created_at TIMESTAMPTZ NOT NULL DEFAULT now(),reviewed_at TIMESTAMPTZ,reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,UNIQUE(message_id,reason))");return azulModerationSchemaPromise;}
const AZUL_MODERATION_TERMS=['sex','sexy','sexual','nude','naked','porn','porno','xxx','erotic','explicit','blowjob','orgasm','masturbat','fuck','dick','penis','vagina','pussy','boobs','breasts','sexe','nudite','baise','bite','chatte','seins','cul','جنس','جنسية','جنسي','اباحي','إباحية','عاري','عارية','تعري','استمناء','قضيب','مهبل','مؤخرة','طيز','زب','كس','نيك','seks','lucah','bogel','telanjang','pornografi','zakar','faraj','payudara','sexo','desnudo','desnuda','pornografía','pene','tetas','culo','çıplak','cinsel','سکس','سکسی','برهنہ','فحش'];
function azulDetectMessage(body){const text=String(body||'').normalize('NFKC').toLowerCase().replace(/[٠-٩]/g,d=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g,d=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[\u064b-\u065f\u0670ـ]/g,'');const hits=AZUL_MODERATION_TERMS.filter(t=>text.includes(t));const chunks=text.match(/[0-9+(). -]{8,26}/g)||[],phones=chunks.filter(x=>{const n=x.replace(/[^0-9]/g,'').length;return n>=8&&n<=15});return {sexual:[...new Set(hits)].slice(0,12),phones:[...new Set(phones)].slice(0,5)}}
async function flagAzulMessage(message){const found=azulDetectMessage(message.body);if(!found.sexual.length&&!found.phones.length)return;await ensureAzulModerationSchema();const entries=[];if(found.sexual.length)entries.push(['sexual_content',found.sexual]);if(found.phones.length)entries.push(['phone_number',found.phones]);for(const [reason,terms] of entries)await pool.query('INSERT INTO chat_moderation_flags(chat_id,message_id,sender_id,reason,matched_terms) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(message_id,reason) DO NOTHING',[message.chat_id,message.id,message.sender_id,reason,JSON.stringify(terms)])}

  const parsed = z.object({ body: z.string().trim().min(1).max(4000) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT' });
  const member = await pool.query('SELECT chat_kind FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)', [req.params.chatId, req.user.id]);
  if (!member.rowCount) return res.status(404).json({ error: 'CHAT_NOT_FOUND' });
  // Sending messages in publisher friend chats is temporarily free.
  const result = await pool.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3) RETURNING id,chat_id,sender_id,body,created_at', [req.params.chatId, req.user.id, parsed.data.body]);
  await flagAzulMessage(result.rows[0]).catch(error=>console.error('AZUL_CHAT_MODERATION_SCAN_FAILED',error.message));
  res.status(201).json({ message: result.rows[0] });
}));


// Cloud-first account state and profile actions.
app.get('/api/me/account-state', auth, asyncRoute(async (req, res) => {
  const r = await pool.query('SELECT visibility, account_state FROM profiles WHERE user_id=$1', [req.user.id]);
  res.json({ accountState: r.rows[0] || { visibility: 'public', account_state: 'active' } });
}));

app.patch('/api/me/account-action', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ action: z.enum(['start_again','hide_profile','take_break','met_partner','resume','delete_account']) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_ACTION' });
  const action = parsed.data.action;
  if (action === 'delete_account') {
    const client = await pool.connect();
    let requestedAt;
    try {
      await client.query('BEGIN');
      const result = await client.query(
        "UPDATE users SET status='deleted',deletion_requested_at=now() WHERE id=$1 AND status='active' RETURNING deletion_requested_at",
        [req.user.id]
      );
      if (!result.rowCount) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'ACCOUNT_NOT_ACTIVE' });
      }
      requestedAt = result.rows[0].deletion_requested_at;
      await client.query("UPDATE profiles SET visibility='private',account_state='paused',updated_at=now() WHERE user_id=$1", [req.user.id]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    const deletionDate = new Date(new Date(requestedAt).getTime() + 14 * 24 * 60 * 60 * 1000);
    return res.json({ success: true, deletionScheduledAt: deletionDate.toISOString(), gracePeriodDays: 14 });
  } else if (action === 'start_again') {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM likes WHERE from_user_id=$1', [req.user.id]);
      await client.query('DELETE FROM profile_actions WHERE actor_id=$1', [req.user.id]);
      await client.query('DELETE FROM compliments WHERE sender_id=$1', [req.user.id]);
      await client.query("UPDATE profiles SET visibility='public',account_state='active',updated_at=now() WHERE user_id=$1", [req.user.id]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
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
  const targetId = req.params.targetId;
  const parsed = z.object({ action: z.enum(['pass','compliment']) }).safeParse(req.body);
  if (!parsed.success || !z.string().uuid().safeParse(targetId).success || targetId === req.user.id)
    return res.status(400).json({ error: 'INVALID_ACTION' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query(`SELECT u.id FROM users u JOIN profiles p ON p.user_id=u.id WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'`,[targetId]);
    if (!target.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'PROFILE_NOT_AVAILABLE'}); }
    const ids = [req.user.id, targetId].sort();
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', ids);
    if (parsed.data.action === 'pass') {
      await client.query('DELETE FROM likes WHERE from_user_id=$1 AND to_user_id=$2', [req.user.id, targetId]);
    }
    await client.query(
      'INSERT INTO profile_actions(actor_id,target_id,action) VALUES($1,$2,$3) ON CONFLICT(actor_id,target_id,action) DO NOTHING',
      [req.user.id, targetId, parsed.data.action]
    );
    await client.query('COMMIT');
    res.status(201).json({ success: true, action: parsed.data.action });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));
app.delete('/api/me/profile-actions/:targetId', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.targetId).success || req.params.targetId === req.user.id)
    return res.status(400).json({ error: 'INVALID_PROFILE_ID' });
  await pool.query("DELETE FROM profile_actions WHERE actor_id=$1 AND target_id=$2 AND action='pass'", [req.user.id, req.params.targetId]);
  res.json({ success: true });
}));
app.delete('/api/me/profile-actions', auth, asyncRoute(async (req, res) => {
  await pool.query("DELETE FROM profile_actions WHERE actor_id=$1 AND action='pass'", [req.user.id]);
  res.json({ success: true });
}));


// Cloud-persisted onboarding settings. The client merges onboardingProfile into
// the existing JSON object before PUT, so unrelated settings remain intact.
app.get('/api/me/settings', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    'SELECT settings FROM user_settings WHERE user_id=$1', [req.user.id]
  );
  const settings = { ...(result.rows[0]?.settings || {}) };
  const expiresAt = settings.azulVipExpiresAt ? new Date(settings.azulVipExpiresAt) : null;
  settings.azulVipActive = settings.azulVipActive === true &&
    (!!expiresAt && Number.isFinite(expiresAt.getTime()) && expiresAt.getTime() > Date.now());
  res.set('Cache-Control','no-store');
  res.json({ settings });
}));

app.put('/api/me/settings', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ settings: z.record(z.string(), z.unknown()) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_SETTINGS' });
  const incoming = { ...parsed.data.settings };
  delete incoming.passcode;
  // Subscription entitlements are server-owned; ordinary profile/settings updates
  // must never extend, create, or revive a paid membership.
  for (const key of ['azulVipActive','azulVipPlanKey','azulVipStartedAt','azulVipExpiresAt']) delete incoming[key];
  const result = await pool.query(
    `INSERT INTO user_settings(user_id, settings, updated_at)
     VALUES($1, $2::jsonb, now())
     ON CONFLICT(user_id) DO UPDATE
       SET settings=(user_settings.settings - 'passcode') || $2::jsonb, updated_at=now()
     RETURNING settings, updated_at`,
    [req.user.id, JSON.stringify(incoming)]
  );
  res.json({ success: true, ...result.rows[0] });
}));

app.post('/api/me/vip-subscription/activate', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ planKey: z.enum(['weekly','monthly','diamond']) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_SUBSCRIPTION_PLAN' });
  const planKey = parsed.data.planKey;
  const result = await pool.query(
    `INSERT INTO user_settings(user_id,settings,updated_at)
     VALUES(
       $1,
       jsonb_build_object(
         'azulVipActive',true,
         'azulVipPlanKey',$2::text,
         'azulVipStartedAt',NOW(),
         'azulVipExpiresAt',CASE
           WHEN $2='weekly' THEN (NOW()+INTERVAL '7 days')::text
           WHEN $2='monthly' THEN (NOW()+INTERVAL '30 days')::text
           WHEN $2='diamond' THEN (NOW()+INTERVAL '1 year')::text
           ELSE NULL
         END
       ),
       NOW()
     )
     ON CONFLICT(user_id) DO UPDATE SET
       settings=(user_settings.settings - 'azulVipActive' - 'azulVipPlanKey' - 'azulVipStartedAt' - 'azulVipExpiresAt')
         || EXCLUDED.settings,
       updated_at=NOW()
     RETURNING settings`,
    [req.user.id,planKey]
  );
  res.set('Cache-Control','no-store');
  res.status(201).json({ success:true, settings:result.rows[0].settings });
}));

// Return stored face coordinates for a public profile photo.
// The URL must already belong to a registered profile_photos row.
app.get('/api/photos/face', auth, asyncRoute(async (req, res) => {
  const photoUrl = String(req.query.url || '');
  if (!photoUrl || photoUrl.length > 2048)
    return res.status(400).json({ error: 'INVALID_PHOTO_URL' });
  const result = await pool.query(
    `SELECT face_x, face_y, face_width, face_height, face_outline, face_detection_status
       FROM profile_photos WHERE public_url=$1 LIMIT 1`,
    [photoUrl]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'PHOTO_NOT_FOUND' });
  const row = result.rows[0];
  const detected = row.face_detection_status === 'detected' &&
    [row.face_x, row.face_y, row.face_width, row.face_height].every(v => v !== null && Number.isFinite(Number(v)));
  res.set('Cache-Control', 'private, max-age=300');
  res.json({
    detected,
    status: row.face_detection_status,
    face: detected ? {
      x: Number(row.face_x), y: Number(row.face_y),
      width: Number(row.face_width), height: Number(row.face_height), outline: row.face_outline || null
    } : null
  });
}));

// List the signed-in user's public profile photos.
app.get('/api/me/photos', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id, public_url AS url, position, is_primary AS "isPrimary",
            content_type AS "contentType", byte_size AS "byteSize", created_at,
            face_x AS "faceX", face_y AS "faceY", face_width AS "faceWidth",
            face_height AS "faceHeight", face_outline AS "faceOutline",
            face_detection_status AS "faceDetectionStatus"
       FROM profile_photos WHERE user_id=$1 ORDER BY position, created_at`,
    [req.user.id]
  );
  res.json({ photos: result.rows });
}));

// Public profile photo upload: browser uploads directly to Spaces, then /complete
// verifies the object before it is added to the user's album.
app.post('/api/me/photos/upload-url', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET || !cdnBase())
    return res.status(503).json({ error: 'PHOTO_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    contentType: z.enum(PHOTO_TYPES),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_IMAGE' });
  const count = await pool.query(
    'SELECT count(*)::int AS n FROM profile_photos WHERE user_id=$1', [req.user.id]
  );
  if (count.rows[0].n >= PHOTO_MAX_COUNT)
    return res.status(409).json({ error: 'PHOTO_LIMIT_REACHED', maxPhotos: PHOTO_MAX_COUNT });
  const ext = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' })[parsed.data.contentType];
  const key = `users/${req.user.id}/${crypto.randomUUID()}.${ext}`;
  // Upload first; /complete applies public-read server-side.
  // The mobile client does not need to send an x-amz-acl header.
  const command = new PutObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: key,
    ContentType: parsed.data.contentType
  });
  const uploadUrl = await getSignedUrl(spaces, command, { expiresIn: 300 });
  res.json({ uploadUrl, publicUrl: `${cdnBase()}/${key}`, key, contentType: parsed.data.contentType, size: parsed.data.size, expiresIn: 300 });
}));

app.post('/api/me/photos/complete', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET || !cdnBase())
    return res.status(503).json({ error: 'PHOTO_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    key: z.string().min(1).max(500),
    contentType: z.enum(PHOTO_TYPES),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success || !parsed.data.key.startsWith(`users/${req.user.id}/`))
    return res.status(400).json({ error: 'INVALID_PHOTO_UPLOAD' });

  const head = await spaces.send(new HeadObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: parsed.data.key
  }));
  if (!head.ContentLength || head.ContentLength !== parsed.data.size ||
      head.ContentLength > PHOTO_MAX_BYTES || head.ContentType !== parsed.data.contentType)
    return res.status(400).json({ error: 'PHOTO_METADATA_MISMATCH' });

  // Keep the uploaded original immutable. Apply conservative, non-generative sharpening
  // to every profile photo; only enlarge images whose long edge is below 2K.
  const displayPhoto = await prepareProfilePhotoForDisplay(parsed.data.key, parsed.data.contentType);
  // Detect on the final display image so face coordinates match what users see.
  const faceResult = await detectFaceForPhotoObject(displayPhoto.objectKey);
  const face = faceResult.face;
  let marriagePhoto = { objectKey: displayPhoto.objectKey, adjusted: false };
  if (faceResult.status === 'detected' && Number.isFinite(faceResult.foreheadTopRatio)) {
    try {
      marriagePhoto = await createMarriageSafePhoto(displayPhoto.objectKey, faceResult.foreheadTopRatio);
    } catch (marriageError) {
      // Marriage-only preprocessing must never block the user's photo upload or registration.
      console.warn('AZUL marriage photo preprocessing failed; keeping original display photo:', marriageError?.message || marriageError);
    }
  }

  // Profile photos are public in the app. Apply the ACL with server credentials,
  // not from the customer's phone. Verification selfies remain private.
  await spaces.send(new PutObjectAclCommand({
    Bucket: process.env.SPACES_BUCKET,
    Key: displayPhoto.objectKey,
    ACL: 'public-read'
  }));
  if (marriagePhoto.adjusted) await spaces.send(new PutObjectAclCommand({ Bucket: process.env.SPACES_BUCKET, Key: marriagePhoto.objectKey, ACL: 'public-read' }));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [req.user.id]);
    const count = await client.query(
      'SELECT count(*)::int AS n FROM profile_photos WHERE user_id=$1', [req.user.id]
    );
    if (count.rows[0].n >= PHOTO_MAX_COUNT) {
      await client.query('ROLLBACK');
      for (const key of new Set([displayPhoto.objectKey, displayPhoto.originalObjectKey || parsed.data.key])) {
        try { await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: key })); }
        catch (cleanupError) { console.error('AZUL rejected photo cleanup failed:', cleanupError); }
      }
      return res.status(409).json({ error: 'PHOTO_LIMIT_REACHED', maxPhotos: PHOTO_MAX_COUNT });
    }
    const position = count.rows[0].n;
    const isPrimary = position === 0;
    if (isPrimary) await client.query(
      'UPDATE profile_photos SET is_primary=false WHERE user_id=$1', [req.user.id]
    );
    const publicUrl = `${cdnBase()}/${displayPhoto.objectKey}`;
    const inserted = await client.query(
      `INSERT INTO profile_photos
         (user_id, object_key, original_object_key, public_url, content_type, byte_size, position, is_primary,
          face_x, face_y, face_width, face_height, face_outline, face_detection_status, face_model, face_detected_at,
          forehead_top_ratio, marriage_object_key, marriage_public_url, marriage_processing_status)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
              CASE WHEN $16 THEN now() ELSE NULL END,$17,$18,$19,$20)
       RETURNING id, public_url AS url, position, is_primary AS "isPrimary",
                 face_x AS "faceX", face_y AS "faceY",
                 face_width AS "faceWidth", face_height AS "faceHeight",
                 face_detection_status AS "faceDetectionStatus", forehead_top_ratio AS "foreheadTopRatio",
                 marriage_public_url AS "marriageUrl", marriage_processing_status AS "marriageProcessingStatus"`,
      [req.user.id, displayPhoto.objectKey, displayPhoto.originalObjectKey, publicUrl, displayPhoto.contentType, displayPhoto.byteSize,
       position, isPrimary, face?.x ?? null, face?.y ?? null,
       face?.width ?? null, face?.height ?? null, face?.outline ? JSON.stringify(face.outline) : null, faceResult.status,
       faceResult.status === 'detected' ? 'mediapipe_face_landmarker' : null,
       faceResult.status === 'detected', faceResult.foreheadTopRatio ?? null, marriagePhoto.objectKey,
       `${cdnBase()}/${marriagePhoto.objectKey}`, marriagePhoto.adjusted ? 'ready' : 'unchanged']
    );
    if (isPrimary) await client.query(
      'UPDATE profiles SET avatar_url=$2, updated_at=now() WHERE user_id=$1',
      [req.user.id, publicUrl]
    );
    await client.query('COMMIT');
    res.status(201).json({ photo: inserted.rows[0], faceDetection: faceResult.status, image: { width: displayPhoto.width, height: displayPhoto.height, format: displayPhoto.format, byteSize: displayPhoto.byteSize, maxEdge: displayPhoto.enhanced ? PHOTO_MAX_EDGE : Math.max(displayPhoto.width, displayPhoto.height), aiUpscaled: false, naturallyEnhanced: displayPhoto.enhanced, originalPreserved: Boolean(displayPhoto.originalObjectKey) } });
  } catch (error) {
    await client.query('ROLLBACK');
    if (displayPhoto.originalObjectKey) {
      try { await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: displayPhoto.objectKey })); }
      catch (cleanupError) { console.error('AZUL failed derivative cleanup:', cleanupError); }
    }
    throw error;
  } finally {
    client.release();
  }
}));

// Change the primary photo using a database transaction and keep profiles.avatar_url in sync.
app.patch('/api/me/photos/:photoId/primary', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.photoId).success)
    return res.status(400).json({ error: 'INVALID_PHOTO_ID' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query(
      'SELECT id, public_url FROM profile_photos WHERE id=$1 AND user_id=$2 FOR UPDATE',
      [req.params.photoId, req.user.id]
    );
    if (!selected.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PHOTO_NOT_FOUND' });
    }
    await client.query('UPDATE profile_photos SET is_primary=false WHERE user_id=$1', [req.user.id]);
    await client.query('UPDATE profile_photos SET is_primary=true WHERE id=$1 AND user_id=$2', [req.params.photoId, req.user.id]);
    await client.query(
      'UPDATE profiles SET avatar_url=$2, updated_at=now() WHERE user_id=$1',
      [req.user.id, selected.rows[0].public_url]
    );
    await client.query('COMMIT');
    res.json({ success: true, photoId: req.params.photoId, avatarUrl: selected.rows[0].public_url });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}));

// Delete only a photo owned by the signed-in user; promote the next photo if needed.
app.delete('/api/me/photos/:photoId', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.photoId).success)
    return res.status(400).json({ error: 'INVALID_PHOTO_ID' });
  const client = await pool.connect();
  let removed;
  let nextPrimary;
  try {
    await client.query('BEGIN');
    const found = await client.query(
      'SELECT id, object_key, original_object_key, is_primary FROM profile_photos WHERE id=$1 AND user_id=$2 FOR UPDATE',
      [req.params.photoId, req.user.id]
    );
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PHOTO_NOT_FOUND' });
    }
    removed = found.rows[0];
    await client.query('DELETE FROM profile_photos WHERE id=$1 AND user_id=$2', [req.params.photoId, req.user.id]);
    const remaining = await client.query(
      'SELECT id, object_key, public_url FROM profile_photos WHERE user_id=$1 ORDER BY position, created_at FOR UPDATE',
      [req.user.id]
    );
    if (removed.is_primary && remaining.rowCount) {
      nextPrimary = remaining.rows[0];
      await client.query('UPDATE profile_photos SET is_primary=false WHERE user_id=$1', [req.user.id]);
      await client.query('UPDATE profile_photos SET is_primary=true, position=0 WHERE id=$1', [nextPrimary.id]);
      await client.query('UPDATE profiles SET avatar_url=$2, updated_at=now() WHERE user_id=$1', [req.user.id, nextPrimary.public_url]);
    } else if (removed.is_primary) {
      await client.query('UPDATE profiles SET avatar_url=NULL, updated_at=now() WHERE user_id=$1', [req.user.id]);
    }
    // Compact positions without changing image bytes or quality.
    await client.query(
      `WITH ordered AS (SELECT id, row_number() OVER (ORDER BY is_primary DESC, position, created_at)-1 AS new_position
                        FROM profile_photos WHERE user_id=$1)
       UPDATE profile_photos p SET position=ordered.new_position FROM ordered WHERE p.id=ordered.id`,
      [req.user.id]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
  if (spaces && process.env.SPACES_BUCKET && removed?.object_key) {
    for (const key of new Set([removed.object_key, removed.original_object_key].filter(Boolean))) {
      try { await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: key })); }
      catch (error) { console.error('AZUL photo object cleanup failed:', error); }
    }
  }
  res.json({ success: true, deletedPhotoId: req.params.photoId, primaryPhoto: nextPrimary ? { id: nextPrimary.id, url: nextPrimary.public_url } : null });
}));

// Private selfie verification upload. The object is deliberately NOT public-read
// and no CDN/public URL is returned to the app.
app.post('/api/me/verification/selfie-upload-url', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET)
    return res.status(503).json({ error: 'VERIFICATION_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    contentType: z.enum(PHOTO_TYPES),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_SELFIE' });
  const ext = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' })[parsed.data.contentType];
  const key = `verification/${req.user.id}/${crypto.randomUUID()}.${ext}`;
  const uploadUrl = await getSignedUrl(spaces, new PutObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: key, ContentType: parsed.data.contentType
  }), { expiresIn: 300 });
  res.json({ uploadUrl, key, contentType: parsed.data.contentType, size: parsed.data.size, expiresIn: 300 });
}));

app.post('/api/me/verification/selfie-complete', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET)
    return res.status(503).json({ error: 'VERIFICATION_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    key: z.string().min(1).max(500),
    contentType: z.enum(PHOTO_TYPES),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success || !parsed.data.key.startsWith(`verification/${req.user.id}/`))
    return res.status(400).json({ error: 'INVALID_SELFIE_UPLOAD' });

  const head = await spaces.send(new HeadObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: parsed.data.key
  }));
  if (!head.ContentLength || head.ContentLength !== parsed.data.size ||
      head.ContentLength > PHOTO_MAX_BYTES || head.ContentType !== parsed.data.contentType)
    return res.status(400).json({ error: 'SELFIE_METADATA_MISMATCH' });

  await pool.query(
    `INSERT INTO verification_submissions
       (user_id, selfie_object_key, content_type, byte_size, status, submitted_at, reviewed_at, updated_at)
     VALUES($1,$2,$3,$4,'pending',now(),NULL,now())
     ON CONFLICT(user_id) DO UPDATE SET
       selfie_object_key=EXCLUDED.selfie_object_key,
       content_type=EXCLUDED.content_type,
       byte_size=EXCLUDED.byte_size,
       status='pending', submitted_at=now(), reviewed_at=NULL, updated_at=now()`,
    [req.user.id, parsed.data.key, head.ContentType, head.ContentLength]
  );
  res.status(201).json({ success: true, status: 'pending' });
}));

app.use((err, _req, res, _next) => {
  console.error(err);
  if (err && err.message === 'Origin not allowed') return res.status(403).json({ error: 'CORS_ORIGIN_NOT_ALLOWED' });
  res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
});
async function repairExistingProfilePhotoPermissions() {
  if (!spaces || !process.env.SPACES_BUCKET) return;
  const result = await pool.query('SELECT object_key FROM profile_photos ORDER BY created_at');
  let repaired = 0;
  for (const row of result.rows) {
    try {
      await spaces.send(new PutObjectAclCommand({
        Bucket: process.env.SPACES_BUCKET,
        Key: row.object_key,
        ACL: 'public-read'
      }));
      repaired++;
    } catch (error) {
      // Do not prevent the API from starting if an old object cannot be updated.
      console.error('Could not make profile photo public:', row.object_key, error.name, error.message);
    }
  }
  console.log(`Profile photo permissions checked: ${repaired}/${result.rows.length}`);
}

ensureOnboardingTables()
  .then(async () => {
    await purgeExpiredAzulAccounts();
    await purgeExpiredIncompleteRegistrations();
    const incompleteSweep=setInterval(()=>purgeExpiredIncompleteRegistrations().catch(error=>
      console.error('AZUL incomplete registration sweep failed:',error.message)
    ),5*60*1000);
    incompleteSweep.unref?.();
    const deletionSweep=setInterval(()=>purgeExpiredAzulAccounts().catch(error=>
      console.error('AZUL account deletion sweep failed:',error.message)
    ),60*60*1000);
    deletionSweep.unref?.();
    app.listen(port, () => {
      console.log(`AZUL API listening on ${port}`);
      repairExistingProfilePhotoPermissions().catch(error =>
        console.error('Profile photo permission repair failed:', error.message)
      );
      // Existing profiles are scanned gradually after the API is online.
      const legacyFaceSweep = setInterval(backfillLegacyProfilePhotoFaces, 30000);
      legacyFaceSweep.unref?.();
      backfillLegacyProfilePhotoFaces().catch(error =>
        console.error('Initial legacy face scan failed:', error.message)
      );
    });
  })
  .catch(error => { console.error('AZUL database initialization failed:', error); process.exit(1); });
, '', 'i') AS full_name,u.email,u.age,u.gender,u.country,p.city,p.bio,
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
 const d={...p.data,fullName:p.data.fullName.normalize('NFKC').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g,'').replace(/[\s\p{Pd}\u2212\uFE58\uFE63\uFF0D]+(?:what|apa)(?:[\s\p{P}]*\d{1,3})?[\s\p{P}]*$/iu,'').replace(/\s+/g,' ').trim()},c=await pool.connect();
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
// Provision GeoNames data automatically when a fresh server has no local directory files.
const AZUL_GEO_DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data');
async function ensureAzulGeoData() {
  const countryFile = path.join(AZUL_GEO_DATA_DIR, 'countryInfo.txt');
  const cityFile = path.join(AZUL_GEO_DATA_DIR, 'cities500.txt');
  if (existsSync(countryFile) && existsSync(cityFile)) return;
  try {
    mkdirSync(AZUL_GEO_DATA_DIR, { recursive: true });
    const fetchText = async (url) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error('GeoNames download failed: ' + response.status);
      return Buffer.from(await response.arrayBuffer());
    };
    if (!existsSync(countryFile)) {
      const data = await fetchText('https://download.geonames.org/export/dump/countryInfo.txt');
      writeFileSync(countryFile, data);
    }
    if (!existsSync(cityFile)) {
      const archivePath = path.join(AZUL_GEO_DATA_DIR, 'cities500.zip');
      const archive = await fetchText('https://download.geonames.org/export/dump/cities500.zip');
      writeFileSync(archivePath, archive);
      execFileSync('python3', ['-c',
        "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); z.extract('cities500.txt', sys.argv[2])",
        archivePath, AZUL_GEO_DATA_DIR
      ], { stdio: 'pipe' });
    }
  } catch (error) {
    console.error('AZUL city directory auto-provision failed:', error.message);
  }
}
await ensureAzulGeoData();
const azulCountryCodes = new Map();
const normalizeAzulCountry = (value) => String(value || '')
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/gi, ' ')
  .trim()
  .toLocaleLowerCase();
const addAzulCountryAlias = (alias, code) => {
  const exact = String(alias || '').trim().toLocaleLowerCase();
  const normalized = normalizeAzulCountry(alias);
  if (exact) azulCountryCodes.set(exact, code);
  if (normalized) azulCountryCodes.set(normalized, code);
};
try {
  const countryInfo = readFileSync(path.join(AZUL_GEO_DATA_DIR, 'countryInfo.txt'), 'utf8');
  for (const line of countryInfo.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const cols = line.split('\t');
    const code = (cols[0] || '').trim().toUpperCase();
    const iso3 = (cols[1] || '').trim().toUpperCase();
    if (!code) continue;
    // GeoNames countryInfo: ISO2, ISO3 and English country name.
    addAzulCountryAlias(code, code);
    if (iso3) addAzulCountryAlias(iso3, code);
    addAzulCountryAlias(cols[4], code);
  }
} catch (error) { console.error('AZUL city directory country metadata unavailable:', error.message); }
// Match the exact English labels used by the AZUL onboarding country picker.
const azulCountryAliases = [
  ['Iran, Islamic Republic of', 'IR'],
  ['Holy See (Vatican City State)', 'VA'],
  ['Congo, The Democratic Republic of the', 'CD'],
  ['Brunei Darussalam', 'BN'],
  ['Bolivia, Plurinational State of', 'BO'],
  ['Taiwan, Province of China', 'TW'],
  ['Tanzania, United Republic of', 'TZ'],
  ['Russian Federation', 'RU'],
  ["Côte d'Ivoire", 'CI'],
  ['Syrian Arab Republic', 'SY'],
  ['Palestine, State of', 'PS'],
  ['Venezuela, Bolivarian Republic of', 'VE'],
  ['Viet Nam', 'VN'],
  ['Korea, Republic of', 'KR'],
  ["Korea, Democratic People's Republic of", 'KP'],
  ["Lao People's Democratic Republic", 'LA'],
  ['Moldova, Republic of', 'MD'],
  ['Micronesia, Federated States of', 'FM'],
  ['Macao', 'MO'],
  ['Curaçao', 'CW'],
  ['Åland Islands', 'AX'],
  ['Czechia', 'CZ'],
  ['Türkiye', 'TR'],
  ['Cabo Verde', 'CV'],
  ['North Macedonia', 'MK'],
  ['Bonaire, Sint Eustatius and Saba', 'BQ'],
  ['Western Sahara', 'EH'],
  ['French Southern Territories', 'TF'],
  ['British Indian Ocean Territory', 'IO'],
  ['United States Minor Outlying Islands', 'UM'],
  ['Falkland Islands (Malvinas)', 'FK'],
  ['Virgin Islands, U.S.', 'VI'],
  ['Virgin Islands, British', 'VG'],
  ['South Georgia and the South Sandwich Islands', 'GS'],
  ['Saint Martin (French part)', 'MF'],
  ['Sint Maarten (Dutch part)', 'SX'],
  ['Saint Barthélemy', 'BL'],
  ['Saint Pierre and Miquelon', 'PM'],
  ['Saint Helena, Ascension and Tristan da Cunha', 'SH'],
  ['Réunion', 'RE'],
  ['French Polynesia', 'PF'],
  ['Guadeloupe', 'GP'],
  ['French Guiana', 'GF'],
  ['New Caledonia', 'NC'],
  ['Wallis and Futuna', 'WF'],
  ['Cocos (Keeling) Islands', 'CC'],
  ['Christmas Island', 'CX'],
  ['Norfolk Island', 'NF'],
  ['Heard Island and McDonald Islands', 'HM'],
  ['Bouvet Island', 'BV'],
  ['Svalbard and Jan Mayen', 'SJ'],
  ['Jersey', 'JE'],
  ['Guernsey', 'GG'],
  ['Isle of Man', 'IM'],
  ['Puerto Rico', 'PR'],
  ['Guam', 'GU'],
  ['American Samoa', 'AS'],
  ['Northern Mariana Islands', 'MP'],
  ['Cook Islands', 'CK'],
  ['Tokelau', 'TK'],
  ['Niue', 'NU'],
  ['Pitcairn', 'PN'],
  ['Turks and Caicos Islands', 'TC'],
  ['Cayman Islands', 'KY'],
  ['Bermuda', 'BM'],
  ['Gibraltar', 'GI'],
  ['Faroe Islands', 'FO'],
  ['Greenland', 'GL'],
  ['Aruba', 'AW'],
  ['Anguilla', 'AI'],
  ['Congo', 'CG'],
  ['Palestine', 'PS'],
  ['Turkiye', 'TR'],
  ['DR Congo', 'CD'],
  ['Democratic Republic of the Congo', 'CD']
];
for (const [alias, code] of azulCountryAliases) addAzulCountryAlias(alias, code);

const azulCitiesByCountry = new Map();
try {
  const cityRows = readFileSync(path.join(AZUL_GEO_DATA_DIR, 'cities500.txt'), 'utf8');
  for (const line of cityRows.split(/\r?\n/)) {
    if (!line) continue;
    const cols = line.split('\t');
    const code = (cols[8] || '').trim().toUpperCase();
    const name = (cols[1] || '').trim();
    const ascii = (cols[2] || '').trim();
    if (!code || !name || cols[6] !== 'P') continue;
    if (!azulCitiesByCountry.has(code)) azulCitiesByCountry.set(code, new Map());
    const names = azulCitiesByCountry.get(code);
    // Prefer GeoNames ASCII names so the onboarding city picker is English-only.
    const displayName = ascii || name;
    names.set(displayName.toLocaleLowerCase(), displayName);
  }
} catch (error) { console.error('AZUL city directory data unavailable:', error.message); }
app.get('/api/public/cities', (req, res) => {
  const countryInput = String(req.query.country || '').trim();
  const country = countryInput.toLocaleLowerCase();
  const normalizedCountry = normalizeAzulCountry(countryInput);
  const query = String(req.query.q || '').trim().toLocaleLowerCase();
  if (!countryInput || countryInput.length > 100 || query.length > 100) return res.status(400).json({ error: 'COUNTRY_REQUIRED' });
  const code = azulCountryCodes.get(country) || azulCountryCodes.get(normalizedCountry);
  const names = code ? azulCitiesByCountry.get(code) : null;
  if (!names) return res.json({ cities: [], total: 0, country: countryInput, countryCode: code || null });
  const cities = [...names.values()].filter(name => !query || name.toLocaleLowerCase().includes(query)).sort((a, b) => a.localeCompare(b, 'en'));
  res.set('Cache-Control', 'public, max-age=86400');
  res.json({ cities: cities.slice(0, 2000), total: cities.length, country: countryInput, countryCode: code });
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
      await client.query('DELETE FROM users WHERE id=$1 AND registration_completed=FALSE', [existing.rows[0].id]);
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
    `SELECT u.age,u.gender,u.country,p.city,us.settings->'onboardingProfile' AS onboarding,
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
    `UPDATE users
        SET country=COALESCE(NULLIF(BTRIM($2::text),''),country),
            registration_completed=TRUE,
            registration_started_at=NULL
      WHERE id=$1 AND status='active'
      RETURNING id,full_name,email,age,gender,country,created_at`,
    [req.user.id, typeof ob.country === 'string' ? ob.country.trim() : '']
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
  const r = await pool.query(
    `SELECT COALESCE((settings->>'azulVipActive')::boolean,false)
       AND (NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL
             AND (settings->>'azulVipExpiresAt')::timestamptz > NOW())
       ) AS active
       FROM user_settings WHERE user_id=$1`,
    [req.user.id]
  );
  res.set('Cache-Control','no-store');
  res.json({ vipActive: !!r.rows[0]?.active, source: 'server_expiring_entitlement' });
}));

app.get('/api/me', auth, asyncRoute(async (req, res) => {
  // Resolve the avatar from the canonical primary album photo first. This keeps
  // the profile header on the same exact display image across every UI language,
  // even if an older profiles.avatar_url value was left stale.
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.email,u.age,u.gender,u.country,p.bio,
            COALESCE(primary_photo.public_url,p.avatar_url,'') AS avatar_url,
            p.city,p.verified,
            COALESCE(us.settings->'onboardingProfile','{}'::jsonb) AS onboarding_profile
       FROM users u
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN user_settings us ON us.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT pp.public_url
           FROM profile_photos pp
          WHERE pp.user_id=u.id
          ORDER BY pp.is_primary DESC,pp.position,pp.created_at
          LIMIT 1
       ) primary_photo ON TRUE
      WHERE u.id=$1`,
    [req.user.id]
  );
  res.set('Cache-Control','no-store, no-cache, must-revalidate');
  res.json({ user: result.rows[0] });
}));

// Boost activation is stored in PostgreSQL so it survives app restarts and devices.
// Update the account's login email from authenticated settings.
app.patch('/api/me/email', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    email: z.string().trim().email().max(254).transform(value => value.toLowerCase())
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_EMAIL' });
  const email = parsed.data.email;
  const result = await pool.query(
    'UPDATE users SET email=$2 WHERE id=$1 RETURNING id,full_name,email',
    [req.user.id, email]
  ).catch(error => {
    if (error.code === '23505') return { duplicateEmail: true };
    throw error;
  });
  if (result?.duplicateEmail) return res.status(409).json({ error: 'EMAIL_ALREADY_REGISTERED' });
  if (!result.rowCount) return res.status(404).json({ error: 'ACCOUNT_NOT_FOUND' });
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, user: result.rows[0], token: tokenFor(result.rows[0]) });
}));

async function azulGetBoostQuota(db, userId) {
  const account = await db.query(
    `SELECT
       (COALESCE((settings->>'azulVipActive')::boolean,false)
         AND (NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL AND (settings->>'azulVipExpiresAt')::timestamptz > NOW())) AS vip_active,
       LOWER(COALESCE(settings->>'azulVipPlanKey',settings->>'azulVipPlan',
         settings->>'azulSubscriptionPlan',settings->>'subscriptionPlan',
         settings->>'membershipPlan','')) AS plan_key
     FROM user_settings WHERE user_id=$1`,
    [userId]
  );
  const vipActive = !!account.rows[0]?.vip_active;
  const planKey = String(account.rows[0]?.plan_key || '').trim();
  const diamond = vipActive && /diamond|unlimited|masi|ماسي/.test(planKey);
  const limit = diamond ? 5 : (vipActive ? 3 : 2);
  const usage = await db.query(
    vipActive
      ? `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
           FROM profile_boost_uses WHERE user_id=$1 AND created_at >= NOW() - INTERVAL '24 hours'`
      : `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
           FROM profile_boost_uses WHERE user_id=$1`,
    [userId]
  );
  const used = Number(usage.rows[0]?.used || 0);
  const oldestAt = usage.rows[0]?.oldest_at || null;
  const resetAt = vipActive
    ? (oldestAt ? new Date(new Date(oldestAt).getTime() + 24*60*60*1000).toISOString() : null)
    : null;
  return { limit, used, remaining: Math.max(0,limit-used), plan: diamond ? 'diamond' : (vipActive ? (planKey || 'vip') : 'free'), resetAt };
}

app.get('/api/me/boost', auth, asyncRoute(async (req, res) => {
  const [r, quota] = await Promise.all([
    pool.query('SELECT boost_until FROM profiles WHERE user_id=$1',[req.user.id]),
    azulGetBoostQuota(pool,req.user.id)
  ]);
  const until = r.rows[0]?.boost_until || null;
  res.set('Cache-Control','no-store');
  res.json({ boostUntil: until, active: !!until && new Date(until).getTime() > Date.now(), boostQuota: quota });
}));

app.post('/api/me/boost', auth, asyncRoute(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[req.user.id,'azul_profile_boost_quota']);
    const current = await client.query('SELECT boost_until FROM profiles WHERE user_id=$1 FOR UPDATE',[req.user.id]);
    if (!current.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PROFILE_NOT_FOUND' });
    }
    const currentUntil = current.rows[0]?.boost_until;
    if (currentUntil && new Date(currentUntil).getTime() > Date.now()) {
      const quota = await azulGetBoostQuota(client,req.user.id);
      await client.query('COMMIT');
      return res.status(200).json({ success:true, boostUntil:currentUntil, durationSeconds:1800, boostQuota:quota, alreadyActive:true });
    }
    const quotaBefore = await azulGetBoostQuota(client,req.user.id);
    if (quotaBefore.remaining <= 0) {
      await client.query('ROLLBACK');
      return res.status(429).json({ error:'BOOST_LIMIT_REACHED', boostQuota:quotaBefore });
    }
    await client.query('INSERT INTO profile_boost_uses(user_id) VALUES($1)',[req.user.id]);
    const updated = await client.query(
      `UPDATE profiles SET boost_until=now() + interval '30 minutes',updated_at=now()
       WHERE user_id=$1 RETURNING boost_until`,
      [req.user.id]
    );
    const boostQuota = await azulGetBoostQuota(client,req.user.id);
    await client.query('COMMIT');
    res.status(201).json({ success:true, boostUntil:updated.rows[0].boost_until, durationSeconds:1800, boostQuota });
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>{});
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/me/profile-visits/:profileId', auth, asyncRoute(async (req, res) => {
  const visitorId = req.user.id;
  const profileId = String(req.params.profileId || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(profileId)) {
    return res.status(400).json({ error: 'INVALID_PROFILE_ID' });
  }
  if (profileId === visitorId) return res.status(204).end();
  const target = await pool.query(
    `SELECT u.id
       FROM users u JOIN profiles p ON p.user_id=u.id
      WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE
        AND p.visibility='public' AND p.account_state='active'
        AND NOT (LOWER(COALESCE(u.email,'')) = ANY($2::text[]))
        AND NOT EXISTS (
          SELECT 1 FROM user_blocks b
          WHERE (b.blocker_id=$3 AND b.blocked_id=u.id)
             OR (b.blocker_id=u.id AND b.blocked_id=$3)
        )
        AND NOT EXISTS (
          SELECT 1 FROM verification_submissions pending_v
          WHERE pending_v.user_id=u.id AND pending_v.status='pending'
        )`,
    [profileId, Array.from(azulAdminEmails), visitorId]
  );
  if (!target.rowCount) return res.status(404).json({ error: 'PROFILE_NOT_FOUND' });
  await pool.query(
    `INSERT INTO profile_visits(visitor_id,profile_owner_id,last_visited_at,visit_count)
     VALUES($1,$2,now(),1)
     ON CONFLICT(visitor_id,profile_owner_id) DO UPDATE
       SET last_visited_at=now(),visit_count=profile_visits.visit_count+1`,
    [visitorId, profileId]
  );
  res.status(201).json({ success: true });
}));

app.get('/api/me/profile-visitors', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.age,u.gender,u.country,
            p.bio,p.city,p.avatar_url,p.verified,
            v.last_visited_at AS visited_at,v.visit_count,
            COALESCE(photo_data.photos,'[]'::jsonb) AS photos
       FROM profile_visits v
       JOIN users u ON u.id=v.visitor_id
       JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos
           FROM profile_photos pp WHERE pp.user_id=u.id
       ) photo_data ON TRUE
      WHERE v.profile_owner_id=$1
        AND u.status='active' AND u.registration_completed=TRUE
        AND p.visibility='public' AND p.account_state='active'
        AND NOT EXISTS (
          SELECT 1 FROM user_blocks b
          WHERE (b.blocker_id=$1 AND b.blocked_id=u.id)
             OR (b.blocker_id=u.id AND b.blocked_id=$1)
        )
        AND NOT EXISTS (
          SELECT 1 FROM verification_submissions pending_v
          WHERE pending_v.user_id=u.id AND pending_v.status='pending'
        )
      ORDER BY v.last_visited_at DESC
      LIMIT 100`,
    [req.user.id]
  );
  res.set('Cache-Control','no-store, no-cache, must-revalidate');
  res.json({ visitors: result.rows });
}));

app.get('/api/profiles/:profileId', auth, asyncRoute(async (req, res) => {
  const r = await pool.query(
    `SELECT u.id,regexp_replace(BTRIM(u.full_name), '[[:space:]]*[-‐‑‒–—―﹘﹣－][[:space:]]*(what|apa)[[:space:]]*[?]?([[:space:]]+[0-9]{1,3})?[[:space:]]*$', '', 'i') AS full_name,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified,
       COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile,
       COALESCE(
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'job'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'work'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'job'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'work'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'job'),''),
         NULLIF(BTRIM(us.settings->>'profession'),''),
         NULLIF(BTRIM(us.settings->>'occupation'),''),
         NULLIF(BTRIM(us.settings->>'job'),''),
         NULLIF(BTRIM(us.settings->>'work'),'')
       ) AS profession,
       COALESCE(photo_data.photos,'[]'::jsonb) AS photos
     FROM users u JOIN profiles p ON p.user_id=u.id
     LEFT JOIN user_settings us ON us.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos
       FROM profile_photos pp WHERE pp.user_id=u.id
     ) photo_data ON TRUE
     WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'
       AND NOT (LOWER(COALESCE(u.email,'')) = ANY($2::text[]))
       AND NOT EXISTS(SELECT 1 FROM verification_submissions pending_v WHERE pending_v.user_id=u.id AND pending_v.status='pending')`,
    [req.params.profileId, Array.from(azulAdminEmails)]
  );
  if (!r.rowCount) return res.status(404).json({error:'PROFILE_NOT_FOUND'});
  res.json({profile:r.rows[0]});
}));


// Resolve a member's registered city to its city-centre coordinates.
// Only city + country are sent to the geocoding service; no user/device GPS is used.
const azulCityGeoCache = new Map();
function azulLocationText(value) {
  return String(value ?? '').trim().replace(/\\s+/g, ' ');
}
const AZUL_MY_STATE_CENTRES = {johor:{latitude:1.4927,longitude:103.7414},kedah:{latitude:6.1248,longitude:100.3678},kelantan:{latitude:6.1254,longitude:102.2386},melaka:{latitude:2.1896,longitude:102.2501},'negeri sembilan':{latitude:2.7297,longitude:101.9381},pahang:{latitude:3.8077,longitude:103.3260},penang:{latitude:5.4141,longitude:100.3288},'pulau pinang':{latitude:5.4141,longitude:100.3288},perak:{latitude:4.5975,longitude:101.0901},perlis:{latitude:6.4414,longitude:100.1986},sabah:{latitude:5.9804,longitude:116.0735},sarawak:{latitude:1.5533,longitude:110.3592},selangor:{latitude:3.0733,longitude:101.5185},terengganu:{latitude:5.3302,longitude:103.1408},'kuala lumpur':{latitude:3.1390,longitude:101.6869},putrajaya:{latitude:2.9264,longitude:101.6964},labuan:{latitude:5.2767,longitude:115.2417}};
const AZUL_MY_CITY_TO_STATE = {'kuala lumpur':'kuala lumpur',kl:'kuala lumpur',ampang:'selangor',banting:'selangor','shah alam':'selangor','petaling jaya':'selangor','subang jaya':'selangor',klang:'selangor',kajang:'selangor',cyberjaya:'selangor',kuantan:'pahang',temerloh:'pahang',bentong:'pahang','johor bahru':'johor','batu pahat':'johor',muar:'johor',kulai:'johor','alor setar':'kedah','sungai petani':'kedah',kulim:'kedah','kota bharu':'kelantan','kuala terengganu':'terengganu',kemaman:'terengganu',seremban:'negeri sembilan','port dickson':'negeri sembilan','george town':'penang',butterworth:'penang','bukit mertajam':'penang',ipoh:'perak',taiping:'perak,',manjung:'perak',kangar:'perlis','kota kinabalu':'sabah',sandakan:'sabah',tawau:'sabah',kuching:'sarawak',miri:'sarawak',sibu:'sarawak'};
function azulProfileCityCountry(row) {
  const onboarding = row?.onboarding_profile && typeof row.onboarding_profile === 'object' ? row.onboarding_profile : {};
  const country = azulLocationText(row?.country || onboarding.countryName || onboarding.country_name || onboarding.country || onboarding.nationality);
  // AZUL registration stores the selected administrative division in profiles.city.
  // Treat that canonical column as the registered state/province, not as a town.
  const state = azulLocationText(row?.state || onboarding.state || onboarding.stateName || onboarding.state_name || onboarding.province || onboarding.provinceName || onboarding.region || row?.city);
  const city = azulLocationText(onboarding.cityName || onboarding.city_name || onboarding.location || row?.city || onboarding.city);
  return { city, state, country };
}
async function azulGeocodeRegisteredState(state, country, countryCode = null) {
  const cleanState = azulLocationText(state), cleanCountry = azulLocationText(country);
  if (!cleanState || !cleanCountry) return null;
  const cacheKey = 'state|' + cleanState.toLocaleLowerCase() + '|' + (countryCode || cleanCountry).toLocaleLowerCase();
  const cached = azulCityGeoCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const norm = value => String(value || '').normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const target = norm(cleanState), wantedCountry = norm(cleanCountry), wantedCode = String(countryCode || '').toLowerCase();
  const stateAliases = { 'bavaria':'bayern', 'munich':'bayern', 'sao paulo':'sao paulo', 'riyadh province':'riyadh', 'province of riyadh':'riyadh' };
  const targets = new Set([target, norm(stateAliases[target] || '')].filter(Boolean));
  let value = null;
  try {
    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.search = new URLSearchParams({ q: cleanState + ', ' + cleanCountry, format: 'jsonv2', limit: '20', addressdetails: '1' }).toString();
    const response = await fetch(url, {
      headers: { 'Accept': 'application/json', 'User-Agent': 'AZUL-app/1.0 (state-to-state distance)' },
      signal: AbortSignal.timeout(10000)
    });
    if (response.ok) {
      const results = await response.json();
      const matches = (Array.isArray(results) ? results : []).filter(item => {
        const address = item.address || {};
        const cc = String(address.country_code || '').toLowerCase();
        const countryMatch = wantedCode ? cc === wantedCode :
          (norm(address.country) === wantedCountry || norm(item.display_name).includes(wantedCountry));
        const adminNames = [item.name, address.state, address.province, address.region, address.state_district, address.county].map(norm).filter(Boolean);
        const adminCode = String(address['ISO3166-2-lvl4'] || address['ISO3166-2-lvl3'] || '').toUpperCase();
        const stateMatch = adminNames.some(name => targets.has(name)) || (!!wantedAdminCode && adminCode === wantedAdminCode);
        return countryMatch && stateMatch && item.lat && item.lon;
      });
      // Prefer a result explicitly tagged as an administrative boundary.
      const selected = matches.find(item => item.type === 'administrative') || matches[0] || null;
      if (selected) value = { latitude:Number(selected.lat), longitude:Number(selected.lon) };
    }
  } catch (error) {
    console.warn('AZUL administrative boundary lookup failed:', cleanState, cleanCountry, error?.message || error);
  }
  if (!value) {
    const params = new URLSearchParams({ name: cleanState, count: '30', language: 'en', format: 'json' });
    const response = await fetch('https://geocoding-api.open-meteo.com/v1/search?' + params.toString(), {
      headers: { 'Accept': 'application/json', 'User-Agent': 'AZUL-app/1.0 (registered-state distance)' },
      signal: AbortSignal.timeout(8000)
    });
    if (response.ok) {
      const payload = await response.json();
      const results = Array.isArray(payload?.results) ? payload.results : [];
      const matches = results.filter(item => {
        const cc = String(item.country_code || '').toLowerCase();
        const countryMatch = wantedCode ? cc === wantedCode :
          (norm(item.country) === wantedCountry || norm(item.country).includes(wantedCountry));
        const names = [item.name,item.admin1,item.admin2].map(norm);
        return countryMatch && names.some(name => targets.has(name));
      });
      const selected = matches.find(item => item.feature_code === 'ADM1') || matches[0] || null;
      if (selected && Number.isFinite(Number(selected.latitude)) && Number.isFinite(Number(selected.longitude)))
        value = { latitude:Number(selected.latitude), longitude:Number(selected.longitude) };
    }
  }
  azulCityGeoCache.set(cacheKey,{value,expiresAt:Date.now()+(value?30:1)*24*60*60*1000});
  return value;
}
async function azulGeocodeRegisteredCity(city, country) {
  const cleanCity = azulLocationText(city), cleanCountry = azulLocationText(country);
  if (!cleanCity || !cleanCountry) return null;
  const cacheKey = (cleanCity + '|' + cleanCountry).toLocaleLowerCase();
  const cached = azulCityGeoCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  if(cleanCountry.toLowerCase()==='malaysia') { const key=AZUL_MY_STATE_CENTRES[cleanCity.toLowerCase()]?cleanCity.toLowerCase():AZUL_MY_CITY_TO_STATE[cleanCity.toLowerCase()]; if(key&&AZUL_MY_STATE_CENTRES[key]) { const value=AZUL_MY_STATE_CENTRES[key]; azulCityGeoCache.set(cacheKey,{value,expiresAt:Date.now()+30*24*60*60*1000}); return value; } }
  const params = new URLSearchParams({ name: cleanCity, count: '10', language: 'en', format: 'json' });
  const response = await fetch('https://geocoding-api.open-meteo.com/v1/search?' + params.toString(), {
    headers: { 'Accept': 'application/json', 'User-Agent': 'AZUL-app/1.0 (registered-city distance)' },
    signal: AbortSignal.timeout(7000)
  });
  if (!response.ok) throw new Error('CITY_GEOCODING_UNAVAILABLE');
  const payload = await response.json();
  const results = Array.isArray(payload?.results) ? payload.results : [];
  const norm = value => String(value || '').normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const wantedCountry = norm(cleanCountry);
  const wantedCode = /^[a-z]{2}$/i.test(cleanCountry) ? cleanCountry.toUpperCase() : '';
  const match = results.find(item =>
    (wantedCode && String(item.country_code || '').toUpperCase() === wantedCode) ||
    norm(item.country) === wantedCountry ||
    norm(item.country).includes(wantedCountry) ||
    wantedCountry.includes(norm(item.country))
  );
  const selected = match || (results.length === 1 ? results[0] : null);
  const value = selected && Number.isFinite(Number(selected.latitude)) && Number.isFinite(Number(selected.longitude))
    ? { latitude: Number(selected.latitude), longitude: Number(selected.longitude) } : null;
  azulCityGeoCache.set(cacheKey, { value, expiresAt: Date.now() + (value ? 7 : 1) * 24 * 60 * 60 * 1000 });
  return value;
}
async function azulEnsureRegisteredCityCoordinates(row) {
  const { city, state, country } = azulProfileCityCountry(row);
  if ((!state && !city) || !country) {
    await pool.query("UPDATE profiles SET latitude=NULL,longitude=NULL,location_source='registration_city_v2',location_updated_at=NULL WHERE user_id=$1 AND location_source IS DISTINCT FROM 'registration_city'",[row.id]);
    return null;
  }
  let coords = null;
  if (state) {
    try { coords = await azulGeocodeRegisteredState(state,country,azulResolveCountryCode(country)); }
    catch (error) { console.warn('AZUL registered-state geocoding failed:',state,country,error?.message||error); }
  }
  if (!coords && row.location_source === 'registration_city' &&
      Number.isFinite(Number(row.latitude)) && Number.isFinite(Number(row.longitude)) &&
      row.latitude !== null && row.longitude !== null) {
    await pool.query("UPDATE profiles SET location_source='registration_city_v2',location_updated_at=COALESCE(location_updated_at,now()) WHERE user_id=$1",[row.id]);
    return {latitude:Number(row.latitude),longitude:Number(row.longitude)};
  }
  if (!coords) coords = await azulGeocodeRegisteredCity(city || state,country);
  if (!coords) {
    await pool.query("UPDATE profiles SET latitude=NULL,longitude=NULL,location_source='registration_city_v2',location_updated_at=NULL WHERE user_id=$1",[row.id]);
    return null;
  }
  await pool.query("UPDATE profiles SET latitude=$2,longitude=$3,location_source='registration_city_v2',location_updated_at=now(),updated_at=now() WHERE user_id=$1",[row.id,coords.latitude,coords.longitude]);
  return coords;
}
app.post('/api/me/location/city', auth, asyncRoute(async (req, res) => {
  const ownResult = await pool.query(
    `SELECT u.id,u.country,u.gender,p.city,p.latitude,p.longitude,p.location_source,
       COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile
     FROM users u JOIN profiles p ON p.user_id=u.id LEFT JOIN user_settings us ON us.user_id=u.id
     WHERE u.id=$1`, [req.user.id]
  );
  if (!ownResult.rowCount) return res.status(404).json({ error: 'PROFILE_NOT_FOUND' });
  const own = ownResult.rows[0];
  const parts = azulProfileCityCountry(own);
  if (!parts.city || !parts.country) return res.status(422).json({ error: 'REGISTRATION_CITY_REQUIRED' });
  const coords = await azulEnsureRegisteredCityCoordinates(own);
  if (!coords) return res.status(422).json({ error: 'REGISTRATION_CITY_NOT_FOUND' });
  res.json({ location: coords, city: parts.city, country: parts.country, source: 'registration_city' });
}));

app.get('/api/profiles', auth, asyncRoute(async (req, res) => {
  res.set('Cache-Control','no-store, no-cache, must-revalidate');
  res.set('Pragma','no-cache');
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);
  const radiusKm = Math.min(Math.max(Number(req.query.radiusKm) || 0, 0), 20000);
  const onlineOnly = String(req.query.onlineOnly || '') === '1';
  const me = await pool.query(
    `SELECT u.id,u.country,u.gender,p.city,p.latitude,p.longitude,p.location_source,
       COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile,
       (COALESCE((us.settings->>'azulVipActive')::boolean,false)
          AND (NULLIF(us.settings->>'azulVipExpiresAt','') IS NOT NULL
                AND (us.settings->>'azulVipExpiresAt')::timestamptz > NOW())
          ) AS azul_vip_active
     FROM users u JOIN profiles p ON p.user_id=u.id LEFT JOIN user_settings us ON us.user_id=u.id
     WHERE u.id=$1`, [req.user.id]
  );
  const own = me.rows[0] || {};
  const ownRegistration = own.onboarding_profile && typeof own.onboarding_profile === 'object' ? own.onboarding_profile : {};
  const accountCountry = String(own.country || '').trim();
  const registrationCountry = String(
    ownRegistration.countryName || ownRegistration.country_name || ownRegistration.country || ''
  ).trim();
  const ownCountry = accountCountry || registrationCountry;
  // users.country is the canonical country saved at registration and shown
  // in Edit profile. Never let a stale onboarding countryCode override it.
  const accountCountryUpper = accountCountry.toUpperCase();
  const accountCountryCode = /^[A-Z]{2}$/.test(accountCountryUpper)
    ? accountCountryUpper
    : (azulCountryCodes.get(accountCountry.toLocaleLowerCase()) ||
       azulCountryCodes.get(normalizeAzulCountry(accountCountry)) || '');
  const ownCountryCodeRaw = String(ownRegistration.countryCode || ownRegistration.country_code || '').trim().toUpperCase();
  const onboardingCountryCode = /^[A-Z]{2}$/.test(ownCountryCodeRaw) ? ownCountryCodeRaw : '';
  const ownCountryCode = accountCountryCode || onboardingCountryCode ||
    azulCountryCodes.get(registrationCountry.toLocaleLowerCase()) ||
    azulCountryCodes.get(normalizeAzulCountry(registrationCountry)) || '';
  const isVip = String(own.azul_vip_active || '').toLowerCase() === 'true';
  const requestedTravelCode = String(req.query.travelCountryCode || '').trim().toUpperCase();
  const requestedFilterCode = String(req.query.countryCode || '').trim().toUpperCase();
  const hasTravelCountry = /^[A-Z]{2}$/.test(requestedTravelCode);
  const hasFilterCountry = /^[A-Z]{2}$/.test(requestedFilterCode);
  // International discovery is a paid feature. Enforce this from the
  // authenticated account's server-side registration country and VIP flag;
  // never trust a country code supplied by the client.
  if (!isVip && (
    (hasTravelCountry && (!ownCountryCode || requestedTravelCode !== ownCountryCode)) ||
    (hasFilterCountry && (!ownCountryCode || requestedFilterCode !== ownCountryCode))
  )) {
    return res.status(403).json({ error: 'VIP_REQUIRED_COUNTRY_SEARCH' });
  }
  const targetCountryCode = (isVip && hasTravelCountry)
    ? requestedTravelCode
    : (hasFilterCountry ? requestedFilterCode : ownCountryCode);
  const targetCountryNames = targetCountryCode
    ? [...new Set([...azulCountryCodes.entries()].filter(([, code]) => code === targetCountryCode).map(([name]) => String(name).toLocaleLowerCase()))]
    : (ownCountry ? [ownCountry.toLocaleLowerCase()] : []);
  const preferredGender = String(own.gender || '').toLowerCase() === 'male' ? 'female'
    : String(own.gender || '').toLowerCase() === 'female' ? 'male' : '';
  if (!preferredGender || (!targetCountryCode && !targetCountryNames.length)) {
    return res.json({ profiles: [], locationEnabled: false, radiusKm, reason: 'PROFILE_PREFERENCES_INCOMPLETE' });
  }
  // Resolve the signed-in member's registered city before calculating distances.
  // This deliberately uses city-centre coordinates, not device GPS coordinates.
  let ownCityCoords = null;
  try {
    ownCityCoords = await azulEnsureRegisteredCityCoordinates(own);
  } catch (error) {
    console.warn('AZUL own registered-city geocoding failed:', req.user.id, error?.message || error);
  }
  if (ownCityCoords) {
    own.latitude = ownCityCoords.latitude;
    own.longitude = ownCityCoords.longitude;
    own.location_source = 'registration_city';
  }
  const hasLocation = own.location_source === 'registration_city' &&
    Number.isFinite(Number(own.latitude)) && Number.isFinite(Number(own.longitude)) &&
    own.latitude !== null && own.longitude !== null;
  if (hasLocation) {
    const candidateRows = await pool.query(
      `SELECT u.id,u.country,p.city,p.latitude,p.longitude,p.location_source,
         COALESCE(us.settings->'onboardingProfile',us.settings->'profile'->'onboardingProfile','{}'::jsonb) AS onboarding_profile
       FROM users u JOIN profiles p ON p.user_id=u.id LEFT JOIN user_settings us ON us.user_id=u.id
       WHERE u.status='active' AND u.registration_completed=TRUE AND u.id<>$1
         AND p.visibility='public' AND p.account_state='active'
         AND NOT (LOWER(COALESCE(u.email,'')) = ANY($2::text[]))
         AND NOT EXISTS(SELECT 1 FROM verification_submissions pending_v WHERE pending_v.user_id=u.id AND pending_v.status='pending')
         AND u.gender=$4
         AND (
           ($5::text IS NOT NULL AND UPPER(COALESCE(
             NULLIF(us.settings->'onboardingProfile'->>'countryCode',''),
             NULLIF(us.settings->'onboardingProfile'->>'country_code',''),
             NULLIF(us.settings->'profile'->'onboardingProfile'->>'countryCode',''),
             NULLIF(us.settings->'profile'->'onboardingProfile'->>'country_code',''),
             CASE WHEN u.country ~ '^[A-Za-z]{2}$' THEN u.country END
           ))=$5)
           OR LOWER(COALESCE(u.country,''))=ANY($6::text[])
           OR LOWER(COALESCE(us.settings->'onboardingProfile'->>'country',''))=ANY($6::text[])
           OR LOWER(COALESCE(us.settings->'onboardingProfile'->>'countryName',''))=ANY($6::text[])
         )
       ORDER BY (p.boost_until IS NOT NULL AND p.boost_until > now()) DESC,p.updated_at DESC
       LIMIT $3`,
      [req.user.id, Array.from(azulAdminEmails), Math.min(Math.max(limit * 2, 20), 40),
        preferredGender, targetCountryCode || null, targetCountryNames]
    );
    let next = 0;
    const workers = Array.from({ length: Math.min(4, candidateRows.rows.length) }, async () => {
      while (next < candidateRows.rows.length) {
        const row = candidateRows.rows[next++];
        try { await azulEnsureRegisteredCityCoordinates(row); }
        catch (error) { console.warn('AZUL registered city geocoding failed:', row.id, error?.message || error); }
      }
    });
    await Promise.all(workers);
  }
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified,
       u.created_at AS profile_created_at,
       ua.last_active_at,
       COALESCE(ua.last_active_at >= now() - interval '1 hour', false) AS is_online,
       COALESCE(ua.last_active_at >= now() - interval '6 hours', false) AS is_recently_active,
       (COALESCE((us.settings->>'azulVipActive')::boolean,false)
          AND (NULLIF(us.settings->>'azulVipExpiresAt','') IS NOT NULL
                AND (us.settings->>'azulVipExpiresAt')::timestamptz > NOW())
          ) AS azul_vip_active,
       COALESCE(us.settings->'onboardingProfile', us.settings->'profile'->'onboardingProfile', '{}'::jsonb) AS onboarding_profile,
       COALESCE(
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'job'),''),
         NULLIF(BTRIM(us.settings->'onboardingProfile'->>'work'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'job'),''),
         NULLIF(BTRIM(us.settings->'profile'->'onboardingProfile'->>'work'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'profession'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'occupation'),''),
         NULLIF(BTRIM(us.settings->'profile'->>'job'),''),
         NULLIF(BTRIM(us.settings->>'profession'),''),
         NULLIF(BTRIM(us.settings->>'occupation'),''),
         NULLIF(BTRIM(us.settings->>'job'),''),
         NULLIF(BTRIM(us.settings->>'work'),'')
       ) AS profession,
       p.latitude,p.longitude,
       COALESCE(photo_data.photos, '[]'::jsonb) AS photos,
       CASE WHEN $2::boolean AND p.latitude IS NOT NULL AND p.longitude IS NOT NULL
         THEN 6371 * 2 * ASIN(SQRT(
           POWER(SIN(RADIANS(p.latitude - $3::float8)/2),2) +
           COS(RADIANS($3::float8))*COS(RADIANS(p.latitude))*
           POWER(SIN(RADIANS(p.longitude - $4::float8)/2),2)
         )) ELSE NULL END AS distance_km
     FROM users u JOIN profiles p ON p.user_id=u.id
     LEFT JOIN user_settings us ON us.user_id=u.id
     LEFT JOIN user_activity ua ON ua.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(jsonb_build_object(
         'url',COALESCE(pp.marriage_public_url,pp.public_url),'originalUrl',pp.public_url,'marriageUrl',COALESCE(pp.marriage_public_url,pp.public_url),'position',pp.position,
         'face',CASE WHEN pp.face_detection_status='detected' AND pp.face_x IS NOT NULL
           AND pp.face_y IS NOT NULL AND pp.face_width IS NOT NULL AND pp.face_height IS NOT NULL
           THEN jsonb_build_object('x',pp.face_x,'y',pp.face_y,'width',pp.face_width,'height',pp.face_height,'outline',pp.face_outline) ELSE NULL END,
         'faceStatus',pp.face_detection_status
       ) ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos
       FROM profile_photos pp WHERE pp.user_id=u.id
     ) photo_data ON TRUE
     WHERE u.status='active' AND u.registration_completed=TRUE AND u.id<>$1 AND p.visibility='public' AND p.account_state='active'
       AND ($11::boolean = false OR ua.last_active_at >= now() - interval '6 hours')
       AND NOT (LOWER(COALESCE(u.email,'')) = ANY($7::text[]))
       AND NOT EXISTS(SELECT 1 FROM verification_submissions pending_v WHERE pending_v.user_id=u.id AND pending_v.status='pending')
       AND u.gender=$8
       AND (
         ($9::text IS NOT NULL AND UPPER(COALESCE(
           NULLIF(us.settings->'onboardingProfile'->>'countryCode',''),
           NULLIF(us.settings->'onboardingProfile'->>'country_code',''),
           NULLIF(us.settings->'profile'->'onboardingProfile'->>'countryCode',''),
           NULLIF(us.settings->'profile'->'onboardingProfile'->>'country_code',''),
           CASE WHEN u.country ~ '^[A-Za-z]{2}$' THEN u.country END
         ))=$9)
         OR LOWER(COALESCE(u.country,''))=ANY($10::text[])
         OR LOWER(COALESCE(us.settings->'onboardingProfile'->>'country',''))=ANY($10::text[])
         OR LOWER(COALESCE(us.settings->'onboardingProfile'->>'countryName',''))=ANY($10::text[])
       )
       AND ($5::float8 = 0 OR (p.latitude IS NOT NULL AND p.longitude IS NOT NULL AND
         6371 * 2 * ASIN(SQRT(
           POWER(SIN(RADIANS(p.latitude - $3::float8)/2),2) +
           COS(RADIANS($3::float8))*COS(RADIANS(p.latitude))*
           POWER(SIN(RADIANS(p.longitude - $4::float8)/2),2)
         )) <= $5::float8))
     ORDER BY CASE WHEN $11::boolean THEN ua.last_active_at END DESC NULLS LAST,
       (p.boost_until IS NOT NULL AND p.boost_until > now()) DESC, distance_km ASC NULLS LAST, p.updated_at DESC LIMIT $6`,
    [req.user.id, hasLocation, hasLocation ? own.latitude : 0, hasLocation ? own.longitude : 0,
      radiusKm, limit, Array.from(azulAdminEmails), preferredGender, targetCountryCode || null,
      targetCountryNames, onlineOnly]);
  // The SQL query above already enforces the selected country and opposite gender
  // before LIMIT. Do not re-check every legacy country field here: older accounts
  // may contain stale/conflicting onboarding values, which previously discarded
  // otherwise valid SQL-matched profiles and made the Marriage feed appear empty.
  const countryFilteredRows = result.rows.map(row => ({
    ...row,
    country_code: targetCountryCode || null
  }));
  res.json({ profiles: countryFilteredRows, locationEnabled: hasLocation, radiusKm, countryCode: targetCountryCode || null });
}));

app.post('/api/me/activity', auth, asyncRoute(async (req, res) => {
  await pool.query(
    `INSERT INTO user_activity(user_id,last_active_at) VALUES($1,now())
     ON CONFLICT(user_id) DO UPDATE SET last_active_at=EXCLUDED.last_active_at`,
    [req.user.id]
  );
  res.set('Cache-Control','no-store');
  res.json({ success: true });
}));

app.patch('/api/me/location', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_LOCATION' });
  const { latitude, longitude } = parsed.data;
  const result = await pool.query(
    `UPDATE profiles SET latitude=$2,longitude=$3,location_source='device_gps',location_updated_at=now(),updated_at=now()
     WHERE user_id=$1 RETURNING latitude,longitude,location_updated_at`,
    [req.user.id, latitude, longitude]);
  res.json({ location: result.rows[0] });
}));

app.delete('/api/me/location', auth, asyncRoute(async (req, res) => {
  await pool.query(
    'UPDATE profiles SET latitude=NULL,longitude=NULL,location_source=NULL,location_updated_at=NULL,updated_at=now() WHERE user_id=$1',
    [req.user.id]);
  res.json({ locationRemoved: true });
}));

app.patch('/api/me/profile', auth, asyncRoute(async (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? req.body : {};
  const has = (...keys) => keys.some(key =>
    Object.prototype.hasOwnProperty.call(body, key) && body[key] !== null
  );
  const value = (...keys) => {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== null)
        return body[key];
    }
    return null;
  };
  const asText = v => (typeof v === 'string' || typeof v === 'number')
    ? String(v).trim() : '';

  const errors = {};
  let fullName = null, age = null, gender = null, country = null;

  if (has('fullName', 'name')) {
    fullName = asText(value('fullName', 'name'));
    if (fullName.length < 2 || fullName.length > 80)
      errors.fullName = ['يجب أن يتكون الاسم من 2 إلى 80 حرفاً'];
  }

  if (has('age')) {
    const rawAge = value('age');
    age = typeof rawAge === 'number' || (typeof rawAge === 'string' && rawAge.trim() !== '')
      ? Number(rawAge) : NaN;
    if (!Number.isInteger(age) || age < 18 || age > 100)
      errors.age = ['العمر يجب أن يكون بين 18 و100'];
  }

  if (has('gender')) {
    const rawGender = asText(value('gender')).toLowerCase();
    gender = ['female', 'أنثى', 'انثى', 'woman'].includes(rawGender) ? 'female' :
             ['male', 'ذكر', 'رجل', 'man'].includes(rawGender) ? 'male' : '';
    if (!gender) errors.gender = ['قيمة الجنس غير صحيحة'];
  }

  if (has('country', 'location')) {
    country = asText(value('country', 'location'));
    if (country.length < 2 || country.length > 80)
      errors.country = ['يرجى اختيار بلد صحيح'];
  }

  const onboardingProfile = body.onboardingProfile;
  if (onboardingProfile !== undefined &&
      (!onboardingProfile || typeof onboardingProfile !== 'object' || Array.isArray(onboardingProfile))) {
    return res.status(400).json({ error: 'INVALID_ONBOARDING_PROFILE' });
  }

  const bioProvided = has('bio', 'about', 'marriageBio', 'introduction');
  const cityProvided = has('city');
  const bio = bioProvided ? asText(value('bio', 'about', 'marriageBio', 'introduction')) : null;
  const city = cityProvided ? asText(value('city')) : null;

  if (bio !== null && bio.length > 500)
    errors.bio = ['النبذة لا يجب أن تتجاوز 500 حرف'];
  if (city !== null && city.length > 80)
    errors.city = ['اسم المدينة طويل جداً'];

  if (Object.keys(errors).length)
    return res.status(400).json({ error: 'INVALID_INPUT', details: { fieldErrors: errors } });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const userResult = await client.query(
      `UPDATE users
         SET full_name=COALESCE($2,full_name),
             age=COALESCE($3,age),
             gender=COALESCE($4,gender),
             country=COALESCE($5,country)
       WHERE id=$1
       RETURNING id,full_name,age,gender,country`,
      [req.user.id, fullName, age, gender, country]
    );

    if (!userResult.rowCount) throw new Error('USER_NOT_FOUND');

    const profileResult = await client.query(
      `INSERT INTO profiles(user_id,bio,city)
       VALUES($1,
         CASE WHEN $2::boolean THEN $3::text ELSE NULL END,
         CASE WHEN $4::boolean THEN $5::text ELSE NULL END)
       ON CONFLICT(user_id) DO UPDATE SET
         bio=CASE WHEN $2::boolean THEN $3::text ELSE profiles.bio END,
         city=CASE WHEN $4::boolean THEN $5::text ELSE profiles.city END,
         updated_at=now()
       RETURNING user_id,bio,city,avatar_url,verified`,
      [req.user.id, bioProvided, bio, cityProvided, city]
    );

    if (onboardingProfile) {
      // Persist edit-form preferences in the same transaction as the core profile.
      await client.query(
        `INSERT INTO user_settings(user_id, settings, updated_at)
         VALUES($1, jsonb_build_object('onboardingProfile', $2::jsonb), now())
         ON CONFLICT(user_id) DO UPDATE SET
           settings=jsonb_set(
             COALESCE(user_settings.settings, '{}'::jsonb),
             '{onboardingProfile}',
             COALESCE(user_settings.settings->'onboardingProfile', '{}'::jsonb)
               || EXCLUDED.settings->'onboardingProfile',
             true
           ),
           updated_at=now()`,
        [req.user.id, JSON.stringify(onboardingProfile)]
      );
    }

    await client.query('COMMIT');
    res.json({ user: userResult.rows[0], profile: profileResult.rows[0], settingsSaved: !!onboardingProfile });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));


app.post('/api/me/explore-history/migrate', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    passedProfileIds: z.array(z.string().uuid()).max(100).default([])
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_HISTORY_MIGRATION' });
  const ids = [...new Set(parsed.data.passedProfileIds)].filter(id => id !== req.user.id).sort();
  const client = await pool.connect();
  let migratedPasses = 0;
  try {
    await client.query('BEGIN');
    for (const targetId of ids) {
      const [first, second] = [req.user.id, targetId].sort();
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [first, second]);
      const inserted = await client.query(
        `INSERT INTO profile_actions(actor_id,target_id,action)
         SELECT $1,$2,'pass'
         WHERE NOT EXISTS (
           SELECT 1 FROM likes WHERE from_user_id=$1 AND to_user_id=$2
         )
         ON CONFLICT(actor_id,target_id,action) DO NOTHING`,
        [req.user.id, targetId]
      );
      migratedPasses += inserted.rowCount;
    }
    await client.query('COMMIT');
    res.json({ success: true, migratedPasses });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/me/explore-history', auth, asyncRoute(async (req, res) => {
  const userId = req.user.id;
  const [likedResult, passedResult, complimentResult, likedCountResult, passedCountResult, complimentCountResult] = await Promise.all([
    pool.query(
      `SELECT u.id,u.full_name AS name,u.full_name,u.age,u.gender,u.country,
              p.bio,p.city,p.avatar_url,p.verified,
              l.created_at AS action_at,
              COALESCE(photo_data.photos, '[]'::jsonb) AS photos
       FROM likes l
       JOIN users u ON u.id=l.to_user_id
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(pp.public_url ORDER BY pp.position,pp.created_at) AS photos
         FROM profile_photos pp WHERE pp.user_id=u.id
       ) photo_data ON TRUE
       WHERE l.from_user_id=$1 AND u.status='active' AND u.registration_completed=TRUE
         AND p.visibility='public' AND p.account_state='active'
       ORDER BY l.created_at DESC
       LIMIT 100`,
      [userId]
    ),
    pool.query(
      `SELECT u.id,u.full_name AS name,u.full_name,u.age,u.gender,u.country,
              p.bio,p.city,p.avatar_url,p.verified,
              a.created_at AS action_at,
              COALESCE(photo_data.photos, '[]'::jsonb) AS photos
       FROM profile_actions a
       JOIN users u ON u.id=a.target_id
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(pp.public_url ORDER BY pp.position,pp.created_at) AS photos
         FROM profile_photos pp WHERE pp.user_id=u.id
       ) photo_data ON TRUE
       WHERE a.actor_id=$1 AND a.action='pass' AND u.status='active' AND u.registration_completed=TRUE
         AND p.visibility='public' AND p.account_state='active'
         AND NOT EXISTS (
           SELECT 1 FROM likes l WHERE l.from_user_id=a.actor_id AND l.to_user_id=a.target_id
         )
       ORDER BY a.created_at DESC
       LIMIT 100`,
      [userId]
    ),
    pool.query(
      `SELECT DISTINCT ON (c.receiver_id)
              c.id AS compliment_id,c.receiver_id AS id,c.body,c.status,
              c.created_at AS action_at,c.opened_at,
              EXISTS (
                SELECT 1 FROM compliments opened
                WHERE opened.sender_id=c.sender_id
                  AND opened.receiver_id=c.receiver_id
                  AND opened.opened_at IS NOT NULL
              ) AS any_compliment_opened,
              u.full_name AS name,u.full_name,u.age,u.gender,u.country,
              p.bio,p.city,p.avatar_url,p.verified,
              COALESCE(photo_data.photos, '[]'::jsonb) AS photos
       FROM compliments c
       JOIN users u ON u.id=c.receiver_id
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(pp.public_url ORDER BY pp.position,pp.created_at) AS photos
         FROM profile_photos pp WHERE pp.user_id=u.id
       ) photo_data ON TRUE
       WHERE c.sender_id=$1 AND u.status='active' AND u.registration_completed=TRUE
         AND p.visibility='public' AND p.account_state='active'
       ORDER BY c.receiver_id,c.created_at DESC
       LIMIT 100`,
      [userId]
    ),
    pool.query('SELECT count(*)::int AS count FROM likes WHERE from_user_id=$1', [userId]),
    pool.query(`SELECT count(*)::int AS count FROM profile_actions a
      WHERE a.actor_id=$1 AND a.action='pass'
        AND NOT EXISTS (SELECT 1 FROM likes l WHERE l.from_user_id=a.actor_id AND l.to_user_id=a.target_id)`, [userId]),
    pool.query('SELECT count(DISTINCT receiver_id)::int AS count FROM compliments WHERE sender_id=$1', [userId])
  ]);
  const normalize = rows => rows.map(row => ({
    ...row,
    img: (Array.isArray(row.photos) && row.photos[0]) || row.avatar_url || '',
    photos: Array.isArray(row.photos) ? row.photos : [],
    city: row.city || ''
  }));
  const liked = normalize(likedResult.rows);
  const passed = normalize(passedResult.rows);
  const complimented = normalize(complimentResult.rows).map(row => ({
    ...row,
    complimentId: row.compliment_id,
    profileId: row.id,
    text: row.body || '',
    sentAt: row.action_at,
    openedAt: row.opened_at,
    anyComplimentOpened: row.any_compliment_opened === true || row.status === 'replied',
    responded: row.status === 'replied'
  }));
  res.json({
    liked,
    passed,
    complimented,
    counts: {
      liked: Number(likedCountResult.rows[0]?.count || 0),
      passed: Number(passedCountResult.rows[0]?.count || 0),
      complimented: Number(complimentCountResult.rows[0]?.count || 0)
    }
  });
}));

app.get('/api/me/likes/received', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified,
       l.created_at AS liked_at,
       EXISTS(
         SELECT 1 FROM likes mine
         WHERE mine.from_user_id=$1 AND mine.to_user_id=l.from_user_id
       ) AS liked_back,
       COALESCE(photo_data.photos, '[]'::jsonb) AS photos
     FROM likes l
     JOIN users u ON u.id=l.from_user_id
     JOIN profiles p ON p.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(jsonb_build_object('url',pp.public_url,'position',pp.position)
                        ORDER BY pp.position,pp.created_at) AS photos
       FROM profile_photos pp WHERE pp.user_id=u.id
     ) photo_data ON TRUE
     WHERE l.to_user_id=$1
       AND u.status='active' AND u.registration_completed=TRUE
       AND p.visibility='public'
       AND p.account_state='active'
     ORDER BY l.created_at DESC
     LIMIT 100`,
    [req.user.id]
  );
  res.json({ likes: result.rows });
}));

async function azulGetDailyLikeQuota(db, userId) {
  const account = await db.query(
    `SELECT
       (COALESCE((settings->>'azulVipActive')::boolean,false)
         AND (NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL
               AND (settings->>'azulVipExpiresAt')::timestamptz > NOW())) AS vip_active,
       LOWER(COALESCE(
         settings->>'azulVipPlanKey',
         settings->>'azulVipPlan',
         settings->>'azulSubscriptionPlan',
         settings->>'subscriptionPlan',
         settings->>'membershipPlan',
         ''
       )) AS plan_key
     FROM user_settings WHERE user_id=$1`,
    [userId]
  );
  const vipActive = !!account.rows[0]?.vip_active;
  const planKey = String(account.rows[0]?.plan_key || '').trim();
  const unlimited = vipActive && /diamond|unlimited|masi|ماسي/.test(planKey);
  const limit = unlimited ? null : (vipActive ? 50 : 19);
  const usage = await db.query(
    `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
       FROM likes
      WHERE from_user_id=$1 AND created_at >= NOW() - INTERVAL '24 hours'`,
    [userId]
  );
  const used = Number(usage.rows[0]?.used || 0);
  const remaining = unlimited ? null : Math.max(0, limit - used);
  const oldestAt = usage.rows[0]?.oldest_at || null;
  const resetAt = oldestAt ? new Date(new Date(oldestAt).getTime() + 24 * 60 * 60 * 1000).toISOString() : null;
  return { limit, used, remaining, unlimited, plan: unlimited ? 'diamond' : (vipActive ? (planKey || 'vip') : 'free'), resetAt };
}

app.get('/api/me/likes/quota', auth, asyncRoute(async (req, res) => {
  const quota = await azulGetDailyLikeQuota(pool, req.user.id);
  res.set('Cache-Control', 'no-store');
  res.json(quota);
}));

app.post('/api/likes/:userId', auth, asyncRoute(async (req, res) => {
  const targetId = req.params.userId;
  if (!z.string().uuid().safeParse(targetId).success || targetId === req.user.id)
    return res.status(400).json({ error: 'INVALID_LIKE_TARGET' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query(`SELECT u.id FROM users u JOIN profiles p ON p.user_id=u.id WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'`,[targetId]);
    if (!target.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'PROFILE_NOT_AVAILABLE'}); }
    // Serialize daily quota checks per account so simultaneous taps cannot
    // exceed the daily allowance. Repeated likes of the same profile are free.
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))",
      [req.user.id, 'azul_daily_likes']
    );
    const existingLike = await client.query(
      'SELECT 1 FROM likes WHERE from_user_id=$1 AND to_user_id=$2',
      [req.user.id, targetId]
    );
    if (!existingLike.rowCount) {
      const quotaBefore = await azulGetDailyLikeQuota(client, req.user.id);
      if (!quotaBefore.unlimited && quotaBefore.remaining <= 0) {
        await client.query('ROLLBACK');
        return res.status(429).json({ error: 'DAILY_LIKE_LIMIT_REACHED', likeQuota: quotaBefore });
      }
      await client.query(
        'INSERT INTO likes(from_user_id,to_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [req.user.id, targetId]
      );
    }
    const ids = [req.user.id, targetId].sort();
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', ids);
    await client.query(
      "DELETE FROM profile_actions WHERE actor_id=$1 AND target_id=$2 AND action='pass'",
      [req.user.id, targetId]
    );
    const reciprocal = await client.query(
      'SELECT 1 FROM likes WHERE from_user_id=$1 AND to_user_id=$2',
      [targetId, req.user.id]
    );
    let match = null;
    if (reciprocal.rowCount) {
      const created = await client.query(
        'INSERT INTO matches(user_a,user_b) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id',
        ids
      );
      const found = created.rowCount ? created : await client.query(
        'SELECT id FROM matches WHERE user_a=$1 AND user_b=$2', ids
      );
      match = { id: found.rows[0].id };
      // Persist a marriage chat at the moment the mutual match is confirmed,
      // so both users see the match after refresh or a fresh login.
      await client.query(
        "INSERT INTO chats(user_a,user_b,chat_kind) VALUES($1,$2,'marriage') ON CONFLICT(user_a,user_b,chat_kind) DO NOTHING",
        ids
      );
    }
    const likeQuota = await azulGetDailyLikeQuota(client, req.user.id);
    await client.query('COMMIT');
    res.status(201).json({ liked: true, match, likeQuota });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

// Compliments: persistent delivery, inbox, sent history, and reply-to-chat flow.
const complimentSchema = z.object({
  receiverId: z.string().uuid(),
  body: z.string().trim().min(1).max(1000)
}).strict();

async function azulGetDailyComplimentQuota(db, userId) {
  const account = await db.query(
    `SELECT
       (COALESCE((settings->>'azulVipActive')::boolean,false)
         AND NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL
         AND (settings->>'azulVipExpiresAt')::timestamptz > NOW()) AS vip_active,
       LOWER(COALESCE(
         settings->>'azulVipPlanKey',
         settings->>'azulVipPlan',
         settings->>'azulSubscriptionPlan',
         settings->>'subscriptionPlan',
         settings->>'membershipPlan',
         ''
       )) AS plan_key
     FROM user_settings WHERE user_id=$1`,
    [userId]
  );
  const vipActive = !!account.rows[0]?.vip_active;
  const planKey = String(account.rows[0]?.plan_key || '').trim();
  const diamond = vipActive && /diamond|unlimited|masi|ماسي/.test(planKey);
  const limit = diamond ? 2 : 1;
  const usage = await db.query(
    vipActive
      ? `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
           FROM compliments WHERE sender_id=$1 AND created_at >= NOW() - INTERVAL '24 hours'`
      : `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest_at
           FROM compliments WHERE sender_id=$1 AND created_at >= date_trunc('month', NOW())`,
    [userId]
  );
  const used = Number(usage.rows[0]?.used || 0);
  const remaining = Math.max(0, limit - used);
  const oldestAt = usage.rows[0]?.oldest_at || null;
  const resetAt = vipActive
    ? (oldestAt ? new Date(new Date(oldestAt).getTime() + 24 * 60 * 60 * 1000).toISOString() : null)
    : new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1).toISOString();
  return { limit, used, remaining, unlimited: false, plan: diamond ? 'diamond' : (vipActive ? (planKey || 'vip') : 'free'), resetAt };
}

app.get('/api/me/compliments/quota', auth, asyncRoute(async (req, res) => {
  const quota = await azulGetDailyComplimentQuota(pool, req.user.id);
  res.set('Cache-Control', 'no-store');
  res.json(quota);
}));

app.post('/api/compliments', auth, asyncRoute(async (req, res) => {
  const parsed = complimentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT', details: parsed.error.flatten() });
  const { receiverId, body } = parsed.data;
  if (receiverId === req.user.id) return res.status(400).json({ error: 'CANNOT_COMPLIMENT_SELF' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[req.user.id,'azul_daily_compliments']);
    const receiver = await client.query(
      `SELECT u.id FROM users u JOIN profiles p ON p.user_id=u.id
       WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'`,
      [receiverId]
    );
    if (!receiver.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PROFILE_NOT_AVAILABLE' });
    }
    const quotaBefore = await azulGetDailyComplimentQuota(client, req.user.id);
    if (quotaBefore.remaining <= 0) {
      await client.query('ROLLBACK');
      return res.status(429).json({ error: 'COMPLIMENT_LIMIT_REACHED', complimentQuota: quotaBefore });
    }
    const inserted = await client.query(
      `INSERT INTO compliments(sender_id,receiver_id,body,status)
       VALUES($1,$2,$3,'pending')
       RETURNING id,sender_id,receiver_id,body,status,created_at`,
      [req.user.id, receiverId, body]
    );
    const complimentQuota = await azulGetDailyComplimentQuota(client, req.user.id);
    await client.query('COMMIT');
    res.status(201).json({ success: true, compliment: inserted.rows[0], complimentQuota });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/compliments/inbox', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT c.id,c.sender_id,c.receiver_id,c.body,c.status,c.created_at,c.opened_at,c.reply_body,c.replied_at,
            u.full_name AS sender_name,u.gender AS sender_gender,u.age AS sender_age,
            p.city AS sender_city, COALESCE(p.avatar_url,sphoto.public_url,'') AS sender_avatar_url
     FROM compliments c
     JOIN users u ON u.id=c.sender_id
     LEFT JOIN profiles p ON p.user_id=u.id
     LEFT JOIN LATERAL (SELECT public_url FROM profile_photos WHERE user_id=u.id ORDER BY is_primary DESC,position,created_at LIMIT 1) sphoto ON TRUE
     WHERE c.receiver_id=$1 AND u.status='active' AND u.registration_completed=TRUE ORDER BY c.created_at DESC LIMIT 100`,
    [req.user.id]
  );
  res.json({ compliments: result.rows });
}));

app.get('/api/compliments/sent', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT c.id,c.sender_id,c.receiver_id,c.body,c.status,c.created_at,c.opened_at,c.reply_body,c.replied_at,
            EXISTS (
              SELECT 1 FROM compliments opened
              WHERE opened.sender_id=c.sender_id
                AND opened.receiver_id=c.receiver_id
                AND opened.opened_at IS NOT NULL
            ) AS any_compliment_opened,
            u.full_name AS receiver_name,u.age,p.city,p.avatar_url AS receiver_avatar
     FROM compliments c JOIN users u ON u.id=c.receiver_id
     LEFT JOIN profiles p ON p.user_id=u.id
     WHERE c.sender_id=$1 AND u.status='active' AND u.registration_completed=TRUE ORDER BY c.created_at DESC LIMIT 100`,
    [req.user.id]
  );
  res.json({ compliments: result.rows });
}));

app.delete('/api/compliments/:complimentId', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.complimentId).success)
    return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const result = await pool.query(
    `DELETE FROM compliments
     WHERE id=$1 AND (
       sender_id=$2 OR (receiver_id=$2 AND status='replied')
     )
     RETURNING id`,
    [req.params.complimentId, req.user.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'COMPLIMENT_NOT_FOUND_OR_NOT_DELETABLE' });
  res.json({ success: true, deletedId: result.rows[0].id });
}));

app.post('/api/compliments/:complimentId/open', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.complimentId).success)
    return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const result = await pool.query(
    `UPDATE compliments SET opened_at=COALESCE(opened_at,now())
     WHERE id=$1 AND receiver_id=$2
     RETURNING id,opened_at,status`,
    [req.params.complimentId, req.user.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'COMPLIMENT_NOT_FOUND' });
  res.json({ success: true, compliment: result.rows[0] });
}));

app.post('/api/compliments/:complimentId/reject', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.complimentId).success)
    return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const result = await pool.query(
    `UPDATE compliments
     SET status='rejected', opened_at=COALESCE(opened_at,now())
     WHERE id=$1 AND receiver_id=$2 AND status='pending'
     RETURNING id,opened_at,status`,
    [req.params.complimentId, req.user.id]
  );
  if (result.rowCount) return res.json({ success: true, compliment: result.rows[0] });
  const existing = await pool.query(
    'SELECT id,status FROM compliments WHERE id=$1 AND receiver_id=$2',
    [req.params.complimentId, req.user.id]
  );
  if (!existing.rowCount) return res.status(404).json({ error: 'COMPLIMENT_NOT_FOUND' });
  return res.status(409).json({ error: 'COMPLIMENT_ALREADY_HANDLED', status: existing.rows[0].status });
}));

app.post('/api/compliments/:complimentId/reply', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.complimentId).success)
    return res.status(400).json({ error: 'INVALID_COMPLIMENT_ID' });
  const parsed = z.object({ body: z.string().trim().min(1).max(1000) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT', details: parsed.error.flatten() });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      `SELECT id,sender_id,receiver_id,status FROM compliments
       WHERE id=$1 AND receiver_id=$2 FOR UPDATE`,
      [req.params.complimentId, req.user.id]
    );
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'COMPLIMENT_NOT_FOUND' });
    }
    const compliment = found.rows[0];
    if (compliment.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'COMPLIMENT_ALREADY_HANDLED' });
    }

    const ids = [compliment.sender_id, compliment.receiver_id].sort();
    const chatResult = await client.query(
      `INSERT INTO chats(user_a,user_b,chat_kind) VALUES($1,$2,'marriage')
       ON CONFLICT(user_a,user_b,chat_kind) DO UPDATE SET user_a=EXCLUDED.user_a
       RETURNING id,user_a,user_b,created_at`, ids
    );
    const chat = chatResult.rows[0];
    await client.query(
      `UPDATE compliments SET status='replied',opened_at=COALESCE(opened_at,now()),reply_body=$2,replied_at=now() WHERE id=$1`,
      [compliment.id, parsed.data.body]
    );
    const messageResult = await client.query(
      `INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)
       RETURNING id,sender_id,body,created_at`,
      [chat.id, req.user.id, parsed.data.body]
    );
    await client.query('COMMIT');
    res.status(201).json({ success: true, chat, message: messageResult.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));
app.post('/api/chats', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ partnerId: z.string().uuid() }).safeParse(req.body);
  if (!parsed.success || parsed.data.partnerId === req.user.id) return res.status(400).json({ error: 'INVALID_INPUT' });
  const ids = [req.user.id, parsed.data.partnerId].sort();
  const [mutual, senderOpened, repliedCompliment] = await Promise.all([
    pool.query('SELECT 1 FROM matches WHERE user_a=$1 AND user_b=$2', ids),
    pool.query(`SELECT 1 FROM compliments WHERE sender_id=$1 AND receiver_id=$2
      AND opened_at IS NOT NULL AND status='pending' LIMIT 1`, [req.user.id, parsed.data.partnerId]),
    pool.query(`SELECT 1 FROM compliments WHERE
      ((sender_id=$1 AND receiver_id=$2) OR (sender_id=$2 AND receiver_id=$1))
      AND status='replied' LIMIT 1`, [req.user.id, parsed.data.partnerId])
  ]);
  // Pending opened compliments allow the sender; an actual reply allows both participants.
  if (!mutual.rowCount && !senderOpened.rowCount && !repliedCompliment.rowCount)
    return res.status(403).json({ error: 'MUTUAL_MATCH_OR_OPENED_COMPLIMENT_REQUIRED' });
  const created = await pool.query(`INSERT INTO chats(user_a,user_b,chat_kind) VALUES($1,$2,'marriage') ON CONFLICT(user_a,user_b,chat_kind) DO UPDATE SET user_a=EXCLUDED.user_a RETURNING id,user_a,user_b,chat_kind,created_at`, ids);
  res.status(201).json({ chat: created.rows[0] });
}));

// Unmatch a marriage partner and delete only the marriage chat for this pair.
app.delete('/api/chats/partner/:partnerId', auth, asyncRoute(async (req, res) => {
  const partnerId = req.params.partnerId;
  if (!z.string().uuid().safeParse(partnerId).success || partnerId === req.user.id)
    return res.status(400).json({ error: 'INVALID_PARTNER_ID' });

  const ids = [req.user.id, partnerId].sort();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const chatResult = await client.query(
      "DELETE FROM chats WHERE user_a=$1 AND user_b=$2 AND chat_kind='marriage' RETURNING id",
      ids
    );
    const matchResult = await client.query(
      'DELETE FROM matches WHERE user_a=$1 AND user_b=$2 RETURNING id',
      ids
    );
    const likesResult = await client.query(
      'DELETE FROM likes WHERE (from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)',
      [req.user.id, partnerId]
    );
    await client.query('COMMIT');
    res.json({
      success: true,
      unmatched: true,
      chatDeleted: chatResult.rowCount > 0,
      matchDeleted: matchResult.rowCount > 0,
      relationshipLikesDeleted: likesResult.rowCount
    });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/community/friend-chats', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({partnerId:z.string().uuid()}).strict().safeParse(req.body);
  if (!parsed.success || parsed.data.partnerId===req.user.id) return res.status(400).json({error:'INVALID_INPUT'});
  // Enforce paid publisher messaging on the server using the verified VIP access flag.
  const vipAccess = await pool.query(
    `SELECT (COALESCE((settings->>'azulVipActive')::boolean,false)
       AND (NULLIF(settings->>'azulVipExpiresAt','') IS NOT NULL AND (settings->>'azulVipExpiresAt')::timestamptz > NOW()))) AS active
       FROM user_settings WHERE user_id=$1`,
    [req.user.id]
  );
  if (!vipAccess.rows[0]?.active) return res.status(403).json({error:'VIP_REQUIRED'});
  const target = await pool.query(
    `SELECT COALESCE((us.settings->>'blockJamaaMessages')::boolean,false) AS blocks_jamaa_messages
       FROM users u JOIN profiles p ON p.user_id=u.id
       LEFT JOIN user_settings us ON us.user_id=u.id
      WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'`,
    [parsed.data.partnerId]
  );
  if (!target.rowCount) return res.status(404).json({error:'PROFILE_NOT_FOUND'});
  if (target.rows[0].blocks_jamaa_messages)
    return res.status(403).json({error:'JAMAA_MESSAGES_BLOCKED'});
  const ids=[req.user.id,parsed.data.partnerId].sort();
  const created=await pool.query(
    "INSERT INTO chats(user_a,user_b,chat_kind) VALUES($1,$2,'friends') ON CONFLICT(user_a,user_b,chat_kind) DO UPDATE SET user_a=EXCLUDED.user_a RETURNING id,user_a,user_b,chat_kind,created_at",
    ids
  );
  res.status(201).json({chat:created.rows[0]});
}));

app.post('/api/users/:userId/block', auth, asyncRoute(async (req, res) => {
  const parsed=z.string().uuid().safeParse(req.params.userId);
  if(!parsed.success||parsed.data===req.user.id)return res.status(400).json({error:'INVALID_USER'});
  const targetId=parsed.data;
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const target=await client.query("SELECT id FROM users WHERE id=$1 AND status='active'",[targetId]);
    if(!target.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'USER_NOT_FOUND'});}
    await client.query(
      'INSERT INTO user_blocks(blocker_id,blocked_id) VALUES($1,$2) ON CONFLICT(blocker_id,blocked_id) DO NOTHING',
      [req.user.id,targetId]
    );
    const a=req.user.id<targetId?req.user.id:targetId;
    const b=req.user.id<targetId?targetId:req.user.id;
    await client.query('DELETE FROM chats WHERE user_a=$1 AND user_b=$2',[a,b]);
    await client.query('DELETE FROM matches WHERE user_a=$1 AND user_b=$2',[a,b]);
    await client.query('DELETE FROM likes WHERE (from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)',[req.user.id,targetId]);
    await client.query('DELETE FROM compliments WHERE (sender_id=$1 AND receiver_id=$2) OR (sender_id=$2 AND receiver_id=$1)',[req.user.id,targetId]);
    await client.query('DELETE FROM profile_actions WHERE (actor_id=$1 AND target_id=$2) OR (actor_id=$2 AND target_id=$1)',[req.user.id,targetId]);
    await client.query('COMMIT');
    res.json({success:true,blockedId:targetId});
  }catch(error){
    await client.query('ROLLBACK');
    throw error;
  }finally{client.release();}
}));

app.get('/api/me/blocks', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT u.id,COALESCE(NULLIF(BTRIM(u.full_name),''),NULLIF(split_part(u.email,'@',1),''),'AZUL member') AS name,COALESCE(NULLIF(BTRIM(u.full_name),''),NULLIF(split_part(u.email,'@',1),''),'AZUL member') AS display_name,u.age,u.country,
       COALESCE(p.avatar_url,'') AS avatar,ub.created_at
       FROM user_blocks ub JOIN users u ON u.id=ub.blocked_id
       LEFT JOIN profiles p ON p.user_id=u.id
      WHERE ub.blocker_id=$1 ORDER BY ub.created_at DESC`,
    [req.user.id]
  );
  res.json({blocks:result.rows});
}));
app.delete('/api/me/blocks/:blockedId', auth, asyncRoute(async (req, res) => {
  const parsed=z.string().uuid().safeParse(req.params.blockedId);
  if(!parsed.success||parsed.data===req.user.id)return res.status(400).json({error:'INVALID_INPUT'});
  const result=await pool.query(
    'DELETE FROM user_blocks WHERE blocker_id=$1 AND blocked_id=$2 RETURNING blocked_id',
    [req.user.id,parsed.data]
  );
  if(!result.rowCount)return res.status(404).json({error:'BLOCK_NOT_FOUND'});
  res.json({success:true,unblockedId:result.rows[0].blocked_id});
}));

app.get('/api/community/posts', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT p.id,p.author_id,p.body,COALESCE(meta.category,'نقاش الزواج') AS category,u.full_name AS author,
      COALESCE(pr.avatar_url, photos.avatar, '') AS avatar,
      (SELECT count(*)::int FROM post_likes l WHERE l.post_id=p.id) AS likes_count,
      EXISTS(SELECT 1 FROM post_likes mine WHERE mine.post_id=p.id AND mine.user_id=$1) AS liked_by_me,
      (SELECT count(*)::int FROM post_comments c WHERE c.post_id=p.id) AS comments_count,
      (SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id',c.id,'author',cu.full_name,'body',c.body,'created_at',c.created_at
      ) ORDER BY c.created_at ASC),'[]'::jsonb)
       FROM (SELECT * FROM post_comments WHERE post_id=p.id ORDER BY created_at DESC LIMIT 30) c
       JOIN users cu ON cu.id=c.user_id WHERE cu.status='active' AND cu.registration_completed=TRUE) AS comments,
      (SELECT v.option_id FROM community_poll_votes v
       WHERE v.post_id=p.id AND v.user_id=$1) AS my_vote,
      CASE WHEN cp.post_id IS NULL THEN NULL ELSE jsonb_build_object(
        'totalVotes',(SELECT count(*)::int FROM community_poll_votes v WHERE v.post_id=p.id),
        'options',(SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'id',o.id,'label',o.label,'votes',(SELECT count(*)::int FROM community_poll_votes v WHERE v.post_id=p.id AND v.option_id=o.id)
        ) ORDER BY o.position),'[]'::jsonb) FROM community_poll_options o WHERE o.post_id=p.id)
      ) END AS poll
     FROM community_posts p
     JOIN users u ON u.id=p.author_id
     LEFT JOIN community_post_meta meta ON meta.post_id=p.id
     LEFT JOIN profiles pr ON pr.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT pp.public_url AS avatar FROM profile_photos pp
       WHERE pp.user_id=u.id ORDER BY pp.is_primary DESC,pp.position,pp.created_at LIMIT 1
     ) photos ON TRUE
     LEFT JOIN community_polls cp ON cp.post_id=p.id
     WHERE u.status='active' AND u.registration_completed=TRUE
     ORDER BY p.created_at DESC LIMIT 50`, [req.user.id]);
  res.json({ posts: result.rows });
}));

app.get('/api/community/progress', auth, asyncRoute(async (req, res) => {
  const result = await pool.query('SELECT count(*)::int AS liked_posts FROM post_likes WHERE user_id=$1', [req.user.id]);
  res.json({ likedPosts: result.rows[0].liked_posts, target: 5 });
}));

app.post('/api/community/posts', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    body: z.string().trim().min(1).max(3000),
    category: z.enum(['نقاش الزواج','نصائح وتجارب','استطلاع رأي']).default('نقاش الزواج'),
    pollOptions: z.array(z.string().trim().min(1).max(180)).max(3).optional().default([])
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT', details: parsed.error.flatten() });
  const options = parsed.data.pollOptions;
  if ((parsed.data.category === 'استطلاع رأي' || options.length) && options.length < 2)
    return res.status(400).json({ error: 'POLL_NEEDS_TWO_OPTIONS' });
  const normalizedOptions = options.map(option => option.replace(/[\s\u200e\u200f]+/g, ' ').trim().toLocaleLowerCase());
  if (new Set(normalizedOptions).size !== normalizedOptions.length)
    return res.status(400).json({ error: 'DUPLICATE_POLL_OPTIONS' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const created = await client.query(
      'INSERT INTO community_posts(author_id,body) VALUES($1,$2) RETURNING id,author_id,body,created_at',
      [req.user.id, parsed.data.body]);
    const post = created.rows[0];
    await client.query('INSERT INTO community_post_meta(post_id,category) VALUES($1,$2)', [post.id,parsed.data.category]);

    if (options.length) {
      await client.query('INSERT INTO community_polls(post_id) VALUES($1)', [post.id]);
      for (let i=0;i<options.length;i++)
        await client.query('INSERT INTO community_poll_options(post_id,label,position) VALUES($1,$2,$3)', [post.id,options[i],i]);
    }
    await client.query('COMMIT');
    res.status(201).json({ post });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/api/community/posts/:postId/like', auth, asyncRoute(async (req, res) => {
  const exists = await pool.query('SELECT 1 FROM community_posts WHERE id=$1', [req.params.postId]);
  if (!exists.rowCount) return res.status(404).json({ error: 'POST_NOT_FOUND' });
  const removed = await pool.query('DELETE FROM post_likes WHERE post_id=$1 AND user_id=$2 RETURNING post_id', [req.params.postId,req.user.id]);
  let liked = false;
  if (!removed.rowCount) {
    await pool.query('INSERT INTO post_likes(post_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.params.postId,req.user.id]);
    liked = true;
  }
  const count = await pool.query('SELECT count(*)::int AS count FROM post_likes WHERE post_id=$1', [req.params.postId]);
  res.json({ liked, likes: count.rows[0].count });
}));

app.post('/api/community/posts/:postId/comments', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ body: z.string().trim().min(1).max(1000) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT' });
  const created = await pool.query(
    `INSERT INTO post_comments(post_id,user_id,body)
     SELECT p.id,$2,$3 FROM community_posts p WHERE p.id=$1
     RETURNING id,post_id,user_id,body,created_at`,
    [req.params.postId,req.user.id,parsed.data.body]);
  if (!created.rowCount) return res.status(404).json({ error: 'POST_NOT_FOUND' });
  const user = await pool.query('SELECT full_name FROM users WHERE id=$1',[req.user.id]);
  res.status(201).json({ comment: {...created.rows[0],author:user.rows[0]?.full_name || 'عضو Azul'} });
}));

app.post('/api/community/posts/:postId/vote', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ optionId: z.string().uuid() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT' });
  const option = await pool.query(
    'SELECT 1 FROM community_poll_options WHERE post_id=$1 AND id=$2',
    [req.params.postId,parsed.data.optionId]);
  if (!option.rowCount) return res.status(404).json({ error: 'POLL_OPTION_NOT_FOUND' });
  await pool.query(
    `INSERT INTO community_poll_votes(post_id,option_id,user_id) VALUES($1,$2,$3)
     ON CONFLICT(post_id,user_id) DO UPDATE SET option_id=EXCLUDED.option_id,created_at=now()`,
    [req.params.postId,parsed.data.optionId,req.user.id]);
  res.json({ success: true });
}));

app.get('/api/chats', auth, asyncRoute(async (req, res) => {
  // Backfill chat rows for older mutual matches created before chat persistence
  // was coupled to the mutual-like transaction.
  await pool.query(
    "INSERT INTO chats(user_a,user_b,chat_kind) SELECT user_a,user_b,'marriage' FROM matches WHERE user_a=$1 OR user_b=$1 ON CONFLICT(user_a,user_b,chat_kind) DO NOTHING",
    [req.user.id]
  );
  const result = await pool.query(
    `SELECT c.id,c.created_at,
      partner.id AS partner_id,
      partner.full_name AS partner_name,
      p.city AS partner_city,
      COALESCE(photo_data.primary_photo, p.avatar_url, photo_data.first_photo, '') AS partner_avatar,
      COALESCE(photo_data.photos, '[]'::jsonb) AS partner_photos,
      COALESCE(photo_data.photo_metadata, '[]'::jsonb) AS partner_photo_metadata,
      (SELECT CASE WHEN m.body LIKE 'AZUL_CALL:%' THEN 'مكالمة' WHEN m.body LIKE 'AZUL_VOICE:%' THEN '🎤 رسالة صوتية' ELSE m.body END FROM messages m WHERE m.chat_id=c.id ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS last_message,
      EXISTS (
        SELECT 1 FROM messages incoming
        WHERE incoming.chat_id=c.id AND incoming.sender_id<>$1
          AND incoming.body NOT LIKE 'AZUL_CALL:%' AND incoming.body NOT LIKE 'AZUL_VOICE:%'
      ) AS has_incoming_message,
      (SELECT COUNT(*)::int FROM messages um WHERE um.chat_id=c.id AND um.sender_id<>$1 AND um.body NOT LIKE 'AZUL_CALL:%' AND um.created_at>COALESCE((SELECT rs.last_read_at FROM chat_read_states rs WHERE rs.chat_id=c.id AND rs.user_id=$1),'-infinity'::timestamptz)) AS unread_count
     FROM chats c
     JOIN users partner ON partner.id = CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END
     LEFT JOIN profiles p ON p.user_id=partner.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos,
         (array_agg(pp.public_url ORDER BY pp.position,pp.created_at))[1] AS first_photo,
         (array_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at))[1] AS primary_photo,
         jsonb_agg(jsonb_build_object(
           'url',pp.public_url,
           'face',CASE WHEN pp.face_detection_status='detected' AND pp.face_x IS NOT NULL AND pp.face_y IS NOT NULL
             THEN jsonb_build_object('x',pp.face_x,'y',pp.face_y,'width',pp.face_width,'height',pp.face_height,'outline',COALESCE(pp.face_outline,'[]'::jsonb))
             ELSE NULL END
         ) ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photo_metadata
       FROM profile_photos pp WHERE pp.user_id=partner.id
     ) photo_data ON TRUE
     WHERE partner.status='active' AND partner.registration_completed=TRUE AND c.chat_kind='marriage' AND (c.user_a=$1 OR c.user_b=$1)
       AND (
         EXISTS (
           SELECT 1 FROM matches mt
           WHERE mt.user_a=LEAST(c.user_a,c.user_b)
             AND mt.user_b=GREATEST(c.user_a,c.user_b)
         )
         OR EXISTS (
           SELECT 1 FROM compliments cp
           WHERE cp.sender_id=$1
             AND cp.receiver_id=CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END
             AND cp.opened_at IS NOT NULL
             AND cp.status='pending'
         )
         OR EXISTS (
           SELECT 1 FROM compliments cp
           WHERE cp.status='replied'
             AND (
               (cp.sender_id=c.user_a AND cp.receiver_id=c.user_b)
               OR (cp.sender_id=c.user_b AND cp.receiver_id=c.user_a)
             )
         )
       )
     ORDER BY c.created_at DESC`, [req.user.id]);
  const friends = await pool.query(
    `SELECT c.id,c.created_at,partner.id AS partner_id,partner.full_name AS partner_name,
       p.city AS partner_city,
       COALESCE(photo_data.primary_photo,p.avatar_url,photo_data.first_photo,'') AS partner_avatar,
       COALESCE(photo_data.photos,'[]'::jsonb) AS partner_photos,
       COALESCE(photo_data.photo_metadata,'[]'::jsonb) AS partner_photo_metadata,
       (SELECT CASE WHEN m.body LIKE 'AZUL_CALL:%' THEN 'مكالمة' WHEN m.body LIKE 'AZUL_VOICE:%' THEN '🎤 رسالة صوتية' ELSE m.body END FROM messages m WHERE m.chat_id=c.id ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS last_message,
      (SELECT COUNT(*)::int FROM messages um WHERE um.chat_id=c.id AND um.sender_id<>$1 AND um.body NOT LIKE 'AZUL_CALL:%' AND um.created_at>COALESCE((SELECT rs.last_read_at FROM chat_read_states rs WHERE rs.chat_id=c.id AND rs.user_id=$1),'-infinity'::timestamptz)) AS unread_count
     FROM chats c
     JOIN users partner ON partner.id=CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END
     LEFT JOIN profiles p ON p.user_id=partner.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photos,
         (array_agg(pp.public_url ORDER BY pp.position,pp.created_at))[1] AS first_photo,
         (array_agg(pp.public_url ORDER BY pp.is_primary DESC,pp.position,pp.created_at))[1] AS primary_photo,
         jsonb_agg(jsonb_build_object(
           'url',pp.public_url,
           'face',CASE WHEN pp.face_detection_status='detected' AND pp.face_x IS NOT NULL AND pp.face_y IS NOT NULL
             THEN jsonb_build_object('x',pp.face_x,'y',pp.face_y,'width',pp.face_width,'height',pp.face_height,'outline',COALESCE(pp.face_outline,'[]'::jsonb))
             ELSE NULL END
         ) ORDER BY pp.is_primary DESC,pp.position,pp.created_at) AS photo_metadata
       FROM profile_photos pp WHERE pp.user_id=partner.id
     ) photo_data ON TRUE
     WHERE partner.status='active' AND partner.registration_completed=TRUE AND c.chat_kind='friends' AND (c.user_a=$1 OR c.user_b=$1)
     ORDER BY c.created_at DESC`,[req.user.id]);
  res.json({ chats: result.rows, friendChats: friends.rows });
}));

// AZUL realtime transport: private call events and voice files in DigitalOcean Spaces.
const AZUL_CALL_PREFIX='AZUL_CALL:',AZUL_VOICE_PREFIX='AZUL_VOICE:',AZUL_AUDIO_MAX_BYTES=12*1024*1024;
const AZUL_AUDIO_TYPES=['audio/webm','audio/ogg','audio/mp4','audio/mpeg','audio/aac'];
const azulCallBody=(id,type,payload={})=>AZUL_CALL_PREFIX+JSON.stringify({call_id:id,event_type:type,payload});
async function azulChatForMember(chatId,userId){const r=await pool.query('SELECT id,user_a,user_b FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)',[chatId,userId]);return r.rows[0]||null;}
async function azulInsertCallEvent(chatId,userId,id,type,payload={}){return pool.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3) RETURNING created_at',[chatId,userId,azulCallBody(id,type,payload)]);}
async function azulCallContext(id,userId){
 if(!/^[0-9a-f-]{36}$/i.test(String(id||'')))return null;
 const r=await pool.query('SELECT m.id,m.chat_id,m.sender_id,m.body,m.created_at,c.user_a,c.user_b FROM messages m JOIN chats c ON c.id=m.chat_id WHERE m.body LIKE $1 AND m.body LIKE $2 AND (c.user_a=$3 OR c.user_b=$3) ORDER BY m.created_at ASC,m.id ASC LIMIT 1000',[AZUL_CALL_PREFIX+'%','%'+id+'%',userId]);
 const rows=r.rows.map(row=>{try{return {...row,event:JSON.parse(row.body.slice(AZUL_CALL_PREFIX.length))};}catch{return null;}}).filter(x=>x&&x.event.call_id===id);
 const inv=rows.find(x=>x.event.event_type==='invite');if(!inv)return null;
 return {chatId:inv.chat_id,callerId:inv.event.payload.caller_id,calleeId:inv.event.payload.callee_id,callType:inv.event.payload.call_type,rows};
}
function azulCallState(ctx){
 const t=ctx.rows.map(x=>x.event.event_type);if(t.includes('hangup'))return 'ended';if(t.includes('reject'))return 'rejected';
 const inv=ctx.rows.find(x=>x.event.event_type==='invite'),accepted=t.includes('accept'),last=ctx.rows.reduce((v,x)=>!v||new Date(x.created_at)>new Date(v.created_at)?x:v,null),age=inv?Date.now()-new Date(inv.created_at).getTime():Infinity;
 if(!accepted&&age>90000)return 'missed';if(accepted&&last&&Date.now()-new Date(last.created_at).getTime()>45000)return 'ended';return accepted?'accepted':'ringing';
}
app.post('/api/chats/:chatId/calls',auth,asyncRoute(async(req,res)=>{
 const p=z.object({type:z.enum(['audio','video'])}).strict().safeParse(req.body);if(!p.success)return res.status(400).json({error:'INVALID_CALL_TYPE'});
 const client=await pool.connect();try{await client.query('BEGIN');const cr=await client.query('SELECT id,user_a,user_b FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2) FOR UPDATE',[req.params.chatId,req.user.id]),chat=cr.rows[0];
  if(!chat){await client.query('ROLLBACK');return res.status(404).json({error:'CHAT_NOT_FOUND'});}await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(chat.id)]);
  const recent=await client.query('SELECT body FROM messages WHERE chat_id=$1 AND body LIKE $2 ORDER BY created_at DESC LIMIT 150',[chat.id,AZUL_CALL_PREFIX+'%']);
  for(const row of recent.rows){try{const e=JSON.parse(row.body.slice(AZUL_CALL_PREFIX.length));if(e.event_type!=='invite')continue;const ctx=await azulCallContext(e.call_id,req.user.id);if(ctx&&['ringing','accepted'].includes(azulCallState(ctx))){await client.query('ROLLBACK');return res.status(409).json({error:'CALL_ALREADY_ACTIVE'});}}catch{}}
  const partner=chat.user_a===req.user.id?chat.user_b:chat.user_a,id=crypto.randomUUID();await client.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)',[chat.id,req.user.id,azulCallBody(id,'invite',{caller_id:req.user.id,callee_id:partner,call_type:p.data.type})]);await client.query('COMMIT');azulSendIncomingCallPush(partner,{id,chat_id:chat.id,caller_id:req.user.id,call_type:p.data.type}).catch(error=>console.warn('AZUL_FCM_SEND_FAILED:',error.code||error.message));res.status(201).json({call:{id,chat_id:chat.id,caller_id:req.user.id,callee_id:partner,call_type:p.data.type,status:'ringing'}});
 }catch(e){try{await client.query('ROLLBACK');}catch{}throw e;}finally{client.release();}
}));
app.post('/api/push/register',auth,asyncRoute(async(req,res)=>{
  const parsed=z.object({token:z.string().min(40).max(4096)}).strict().safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:'INVALID_PUSH_TOKEN'});
  await pool.query("INSERT INTO push_devices(user_id,provider,device_token) VALUES($1,'fcm',$2) ON CONFLICT(device_token) DO UPDATE SET user_id=EXCLUDED.user_id,provider='fcm'",[req.user.id,parsed.data.token]);
  res.json({success:true});
}));
app.delete('/api/push/register',auth,asyncRoute(async(req,res)=>{
  const parsed=z.object({token:z.string().min(40).max(4096)}).strict().safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:'INVALID_PUSH_TOKEN'});
  await pool.query("DELETE FROM push_devices WHERE user_id=$1 AND provider='fcm' AND device_token=$2",[req.user.id,parsed.data.token]);
  res.json({success:true});
}));

app.get('/api/calls/incoming',auth,asyncRoute(async(req,res)=>{
 const r=await pool.query(`
  WITH recent_events AS (
   SELECT m.id,m.chat_id,m.sender_id,m.body,m.created_at,
          substring(m.body from length($2)+1)::jsonb AS ev
   FROM messages m JOIN chats c ON c.id=m.chat_id
   WHERE (c.user_a=$1 OR c.user_b=$1) AND m.body LIKE $3
     AND m.created_at > now() - interval '3 minutes'
  ),
  incoming_ids AS (
   SELECT ev->>'call_id' AS call_id,chat_id,
          ev->'payload'->>'caller_id' AS caller_id,
          ev->'payload'->>'call_type' AS call_type,min(created_at) AS invited_at
   FROM recent_events WHERE ev->>'event_type'='invite' AND ev->'payload'->>'callee_id'=$1::text
   GROUP BY ev->>'call_id',chat_id,ev->'payload'->>'caller_id',ev->'payload'->>'call_type'
  ),
  active AS (
   SELECT i.*,e.last_event FROM incoming_ids i
   LEFT JOIN LATERAL (
    SELECT ev->>'event_type' AS last_event FROM recent_events x
    WHERE x.ev->>'call_id'=i.call_id ORDER BY created_at DESC,id DESC LIMIT 1
   ) e ON TRUE
   WHERE i.invited_at > now() - interval '90 seconds'
  )
  SELECT a.call_id AS id,a.chat_id,a.caller_id,a.call_type,
         COALESCE(u.full_name,'عضو AZUL') AS caller_name,COALESCE(ph.public_url,'') AS caller_avatar
  FROM active a LEFT JOIN users u ON u.id=a.caller_id::uuid
  LEFT JOIN LATERAL (SELECT public_url FROM profile_photos WHERE user_id=a.caller_id::uuid ORDER BY is_primary DESC,position,created_at LIMIT 1) ph ON TRUE
  WHERE a.last_event NOT IN ('accept','reject','hangup') ORDER BY a.invited_at DESC LIMIT 5
 `,[req.user.id,AZUL_CALL_PREFIX,AZUL_CALL_PREFIX+'%']);
 res.json({calls:r.rows});
}));
app.post('/api/calls/:callId/accept',auth,asyncRoute(async(req,res)=>{
 const client=await pool.connect();try{
  await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(req.params.callId)]);
  const c=await azulCallContext(req.params.callId,req.user.id);
  if(!c||c.calleeId!==req.user.id){await client.query('ROLLBACK');return res.status(404).json({error:'CALL_NOT_FOUND'});}
  const state=azulCallState(c);
  // Idempotent acceptance: if the server committed but the mobile response
  // was lost, a safe retry must return success instead of rejecting the call.
  if(state==='accepted'){await client.query('COMMIT');return res.json({success:true,alreadyAccepted:true});}
  if(state!=='ringing'){await client.query('ROLLBACK');return res.status(409).json({error:'CALL_NOT_RINGING'});}
  await client.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)',[c.chatId,req.user.id,azulCallBody(req.params.callId,'accept')]);
  await client.query('COMMIT');
  azulSendCallCancellationPush(c.calleeId,req.params.callId).catch(error=>console.warn('AZUL_FCM_CANCEL_FAILED:',error.code||error.message));
  res.json({success:true});
 }catch(e){try{await client.query('ROLLBACK');}catch{}throw e;}finally{client.release();}
}));
app.get('/api/calls/:callId/events',auth,asyncRoute(async(req,res)=>{const c=await azulCallContext(req.params.callId,req.user.id);if(!c)return res.status(404).json({error:'CALL_NOT_FOUND'});const after=String(req.query.after||''),all=c.rows.filter(x=>x.event.event_type!=='invite'),afterIndex=after?all.findIndex(x=>String(x.id)===after):-1,events=all.slice(afterIndex+1).map(x=>({id:String(x.id),sender_id:x.sender_id,event_type:x.event.event_type,payload:x.event.payload||{}}));res.json({events,callStatus:azulCallState(c)});}));
app.post('/api/calls/:callId/events',auth,asyncRoute(async(req,res)=>{
 const p=z.object({type:z.enum(['offer','answer','ice','reject','heartbeat','camera_request','camera_accept','camera_reject']),payload:z.unknown().optional()}).strict().safeParse(req.body);if(!p.success)return res.status(400).json({error:'INVALID_CALL_EVENT'});
 if(p.data.type==='heartbeat'&&(!p.data.payload||JSON.stringify(p.data.payload).length>1000))return res.status(400).json({error:'INVALID_HEARTBEAT'});
 if(p.data.type==='ice'&&(!p.data.payload||JSON.stringify(p.data.payload).length>12000))return res.status(400).json({error:'INVALID_ICE_CANDIDATE'});if(['offer','answer'].includes(p.data.type)&&(!p.data.payload||JSON.stringify(p.data.payload).length>64000))return res.status(400).json({error:'INVALID_SESSION_DESCRIPTION'});
 let c=null;const client=p.data.type==='reject'?await pool.connect():null;
 try{
  if(client){await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(req.params.callId)]);}
  c=await azulCallContext(req.params.callId,req.user.id);if(!c){if(client)await client.query('ROLLBACK');return res.status(404).json({error:'CALL_NOT_FOUND'});}
  const caller=c.callerId===req.user.id,callee=c.calleeId===req.user.id;if(!caller&&!callee){if(client)await client.query('ROLLBACK');return res.status(403).json({error:'CALL_FORBIDDEN'});}
  const state=azulCallState(c);if(['ended','rejected','missed'].includes(state)){if(client)await client.query('ROLLBACK');return res.status(409).json({error:'CALL_ALREADY_ENDED'});}
  if((p.data.type==='offer'&&!caller&&!c.rows.some(x=>x.event.event_type==='camera_accept'))||(p.data.type==='answer'&&!callee&&!c.rows.some(x=>x.event.event_type==='camera_accept'))){if(client)await client.query('ROLLBACK');return res.status(403).json({error:'CALL_EVENT_FORBIDDEN'});}
  if(p.data.type==='heartbeat'&&state!=='accepted'){if(client)await client.query('ROLLBACK');return res.status(409).json({error:'CALL_NOT_ACCEPTED'});}
  if(p.data.type==='reject'&&(!callee||state!=='ringing')){if(client)await client.query('ROLLBACK');return res.status(403).json({error:'CALL_EVENT_FORBIDDEN'});}
  if(client){await client.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)',[c.chatId,req.user.id,azulCallBody(req.params.callId,'reject')]);await client.query('COMMIT');}
  else await azulInsertCallEvent(c.chatId,req.user.id,req.params.callId,p.data.type,p.data.payload||{});
 }catch(error){if(client)try{await client.query('ROLLBACK');}catch{}throw error;}finally{client?.release();}
 if(p.data.type==='reject')azulSendCallCancellationPush(c.callerId,req.params.callId).catch(error=>console.warn('AZUL_FCM_CANCEL_FAILED:',error.code||error.message));
 res.status(201).json({success:true});
}));
app.post('/api/calls/:callId/end',auth,asyncRoute(async(req,res)=>{
 const parsed=z.object({durationSeconds:z.number().int().min(0).max(7200).optional()}).strict().safeParse(req.body||{});
 if(!parsed.success)return res.status(400).json({error:'INVALID_CALL_DURATION'});
 const client=await pool.connect();let c=null;
 try{
  await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[String(req.params.callId)]);
  c=await azulCallContext(req.params.callId,req.user.id);
  if(!c){await client.query('ROLLBACK');return res.status(404).json({error:'CALL_NOT_FOUND'});}
  const hasTerminalEvent=c.rows.some(x=>['hangup','reject'].includes(x.event.event_type));
  if(!hasTerminalEvent)await client.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3)',[c.chatId,req.user.id,azulCallBody(req.params.callId,'hangup',{duration_seconds:parsed.data.durationSeconds??null})]);
  await client.query('COMMIT');
 }catch(error){try{await client.query('ROLLBACK');}catch{}throw error;}finally{client.release();}
 azulSendCallCancellationPush(c.callerId===req.user.id?c.calleeId:c.callerId,req.params.callId).catch(error=>console.warn('AZUL_FCM_CANCEL_FAILED:',error.code||error.message));
 res.json({success:true});
}));
app.get('/api/realtime/turn-credentials',auth,asyncRoute(async(_req,res)=>{const iceServers=[{urls:'stun:stun.l.google.com:19302'}],urls=String(process.env.TURN_URLS||'').split(',').map(x=>x.trim()).filter(Boolean),secret=process.env.TURN_SHARED_SECRET||'';let turnConfigured=false;if(urls.length&&secret){const username=`${Math.floor(Date.now()/1000)+3600}:azul`,credential=crypto.createHmac('sha1',secret).update(username).digest('base64');iceServers.push({urls,username,credential});turnConfigured=true;}res.set('Cache-Control','no-store');res.json({iceServers,turnConfigured});}));
app.post('/api/chats/:chatId/audio/upload-url',auth,asyncRoute(async(req,res)=>{
 if(!spaces||!process.env.SPACES_BUCKET||!cdnBase())return res.status(503).json({error:'AUDIO_STORAGE_NOT_CONFIGURED'});const p=z.object({contentType:z.enum(AZUL_AUDIO_TYPES),size:z.number().int().positive().max(AZUL_AUDIO_MAX_BYTES)}).strict().safeParse(req.body);if(!p.success)return res.status(400).json({error:'INVALID_AUDIO'});
 const chat=await azulChatForMember(req.params.chatId,req.user.id);if(!chat)return res.status(404).json({error:'CHAT_NOT_FOUND'});const ext=({'audio/webm':'webm','audio/ogg':'ogg','audio/mp4':'m4a','audio/mpeg':'mp3','audio/aac':'aac'})[p.data.contentType],key='chats/'+chat.id+'/audio/'+req.user.id+'/'+crypto.randomUUID()+'.'+ext;
 const uploadUrl=await getSignedUrl(spaces,new PutObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:key,ContentType:p.data.contentType}),{expiresIn:300});res.json({uploadUrl,key,contentType:p.data.contentType,size:p.data.size,expiresIn:300});
}));
app.post('/api/chats/:chatId/audio/complete',auth,asyncRoute(async(req,res)=>{
 if(!spaces||!process.env.SPACES_BUCKET||!cdnBase())return res.status(503).json({error:'AUDIO_STORAGE_NOT_CONFIGURED'});const p=z.object({key:z.string().min(1).max(500),contentType:z.enum(AZUL_AUDIO_TYPES),size:z.number().int().positive().max(AZUL_AUDIO_MAX_BYTES),durationSeconds:z.number().int().min(1).max(600)}).strict().safeParse(req.body),chat=await azulChatForMember(req.params.chatId,req.user.id);
 if(!p.success||!chat||!p.data.key.startsWith('chats/'+chat.id+'/audio/'+req.user.id+'/'))return res.status(400).json({error:'INVALID_AUDIO_UPLOAD'});const h=await spaces.send(new HeadObjectCommand({Bucket:process.env.SPACES_BUCKET,Key:p.data.key}));
 if(!h.ContentLength||h.ContentLength!==p.data.size||h.ContentLength>AZUL_AUDIO_MAX_BYTES||h.ContentType!==p.data.contentType)return res.status(400).json({error:'AUDIO_METADATA_MISMATCH'});await spaces.send(new PutObjectAclCommand({Bucket:process.env.SPACES_BUCKET,Key:p.data.key,ACL:'public-read'}));
 const voice={audioUrl:cdnBase()+'/'+p.data.key,duration_seconds:p.data.durationSeconds,content_type:p.data.contentType};
 const existing=await pool.query('SELECT id,sender_id,created_at,body FROM messages WHERE chat_id=$1 AND sender_id=$2 AND body LIKE $3 ORDER BY created_at ASC LIMIT 1',[chat.id,req.user.id,AZUL_VOICE_PREFIX+'%'+p.data.key+'%']);
 if(existing.rowCount){let prior={};try{prior=JSON.parse(existing.rows[0].body.slice(AZUL_VOICE_PREFIX.length));}catch{}return res.status(200).json({message:{id:existing.rows[0].id,sender_id:existing.rows[0].sender_id,created_at:existing.rows[0].created_at,type:'voice',...prior},duplicate:true});}
 const saved=await pool.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3) RETURNING id,sender_id,created_at',[chat.id,req.user.id,AZUL_VOICE_PREFIX+JSON.stringify({...voice,storage_key:p.data.key})]);res.status(201).json({message:{...saved.rows[0],type:'voice',...voice}});

}));

app.post('/api/chats/:chatId/read', auth, asyncRoute(async (req, res) => {
  const member=await pool.query('SELECT 1 FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)',[req.params.chatId,req.user.id]);
  if(!member.rowCount)return res.status(404).json({error:'CHAT_NOT_FOUND'});
  await pool.query(`INSERT INTO chat_read_states(chat_id,user_id,last_read_at) VALUES($1,$2,now()) ON CONFLICT(chat_id,user_id) DO UPDATE SET last_read_at=GREATEST(chat_read_states.last_read_at,EXCLUDED.last_read_at)`,[req.params.chatId,req.user.id]);
  res.json({success:true,unreadCount:0});
}));

app.get('/api/chats/:chatId/messages', auth, asyncRoute(async (req, res) => {
  const member = await pool.query('SELECT 1 FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)', [req.params.chatId, req.user.id]);
  if (!member.rowCount) return res.status(404).json({ error: 'CHAT_NOT_FOUND' });
  const result = await pool.query('SELECT id,sender_id,body,created_at FROM (SELECT id,sender_id,body,created_at FROM messages WHERE chat_id=$1 ORDER BY created_at DESC,id DESC LIMIT 500) recent_messages ORDER BY created_at ASC,id ASC', [req.params.chatId]);
  const groupedCalls=new Map();
  for(const row of result.rows)if(row.body.startsWith(AZUL_CALL_PREFIX)){try{const ev=JSON.parse(row.body.slice(AZUL_CALL_PREFIX.length));if(!groupedCalls.has(ev.call_id))groupedCalls.set(ev.call_id,[]);groupedCalls.get(ev.call_id).push({...ev,sender_id:row.sender_id,created_at:row.created_at});}catch{}}
  const messages=result.rows.filter(row=>!row.body.startsWith(AZUL_CALL_PREFIX)).map(row=>{
    if(!row.body.startsWith(AZUL_VOICE_PREFIX))return {...row,type:'text'};
    try{return {...row,body:'',type:'voice',...JSON.parse(row.body.slice(AZUL_VOICE_PREFIX.length))};}catch{return {...row,body:'',type:'voice',audioUrl:'',duration_seconds:0};}
  });
  for(const [callId,events] of groupedCalls){const invite=events.find(e=>e.event_type==='invite');if(!invite)continue;const accepted=events.find(e=>e.event_type==='accept'),ended=events.find(e=>['hangup','reject'].includes(e.event_type));const start=accepted?.created_at||invite.created_at;const savedDuration=Number(ended?.payload?.duration_seconds);const measuredDuration=accepted&&ended?Math.max(0,Math.floor((new Date(ended.created_at)-new Date(start))/1000)):0;const durationSeconds=accepted&&ended&&Number.isFinite(savedDuration)&&savedDuration>=0?savedDuration:measuredDuration;messages.push({id:'call-'+callId,sender_id:invite.sender_id,created_at:invite.created_at,type:'call',call_type:invite.payload?.call_type||'audio',direction:invite.payload?.caller_id===req.user.id?'outgoing':'incoming',status:ended?(ended.event_type==='reject'?'rejected':'ended'):accepted?'active':'missed',duration_seconds:durationSeconds});}
  messages.sort((a,b)=>new Date(a.created_at)-new Date(b.created_at));res.json({messages});
}));

app.post('/api/chats/:chatId/messages', auth, asyncRoute(async (req, res) => {
let azulModerationSchemaPromise=null;
async function ensureAzulModerationSchema(){if(!azulModerationSchemaPromise)azulModerationSchemaPromise=pool.query("CREATE TABLE IF NOT EXISTS chat_moderation_flags(id BIGSERIAL PRIMARY KEY,chat_id UUID NOT NULL REFERENCES chats(id) ON DELETE CASCADE,message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,reason VARCHAR(40) NOT NULL,matched_terms JSONB NOT NULL DEFAULT '[]'::jsonb,status VARCHAR(20) NOT NULL DEFAULT 'pending',created_at TIMESTAMPTZ NOT NULL DEFAULT now(),reviewed_at TIMESTAMPTZ,reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,UNIQUE(message_id,reason))");return azulModerationSchemaPromise;}
const AZUL_MODERATION_TERMS=['sex','sexy','sexual','nude','naked','porn','porno','xxx','erotic','explicit','blowjob','orgasm','masturbat','fuck','dick','penis','vagina','pussy','boobs','breasts','sexe','nudite','baise','bite','chatte','seins','cul','جنس','جنسية','جنسي','اباحي','إباحية','عاري','عارية','تعري','استمناء','قضيب','مهبل','مؤخرة','طيز','زب','كس','نيك','seks','lucah','bogel','telanjang','pornografi','zakar','faraj','payudara','sexo','desnudo','desnuda','pornografía','pene','tetas','culo','çıplak','cinsel','سکس','سکسی','برهنہ','فحش'];
function azulDetectMessage(body){const text=String(body||'').normalize('NFKC').toLowerCase().replace(/[٠-٩]/g,d=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g,d=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[\u064b-\u065f\u0670ـ]/g,'');const hits=AZUL_MODERATION_TERMS.filter(t=>text.includes(t));const chunks=text.match(/[0-9+(). -]{8,26}/g)||[],phones=chunks.filter(x=>{const n=x.replace(/[^0-9]/g,'').length;return n>=8&&n<=15});return {sexual:[...new Set(hits)].slice(0,12),phones:[...new Set(phones)].slice(0,5)}}
async function flagAzulMessage(message){const found=azulDetectMessage(message.body);if(!found.sexual.length&&!found.phones.length)return;await ensureAzulModerationSchema();const entries=[];if(found.sexual.length)entries.push(['sexual_content',found.sexual]);if(found.phones.length)entries.push(['phone_number',found.phones]);for(const [reason,terms] of entries)await pool.query('INSERT INTO chat_moderation_flags(chat_id,message_id,sender_id,reason,matched_terms) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(message_id,reason) DO NOTHING',[message.chat_id,message.id,message.sender_id,reason,JSON.stringify(terms)])}

  const parsed = z.object({ body: z.string().trim().min(1).max(4000) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT' });
  const member = await pool.query('SELECT chat_kind FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)', [req.params.chatId, req.user.id]);
  if (!member.rowCount) return res.status(404).json({ error: 'CHAT_NOT_FOUND' });
  // Sending messages in publisher friend chats is temporarily free.
  const result = await pool.query('INSERT INTO messages(chat_id,sender_id,body) VALUES($1,$2,$3) RETURNING id,chat_id,sender_id,body,created_at', [req.params.chatId, req.user.id, parsed.data.body]);
  await flagAzulMessage(result.rows[0]).catch(error=>console.error('AZUL_CHAT_MODERATION_SCAN_FAILED',error.message));
  res.status(201).json({ message: result.rows[0] });
}));


// Cloud-first account state and profile actions.
app.get('/api/me/account-state', auth, asyncRoute(async (req, res) => {
  const r = await pool.query('SELECT visibility, account_state FROM profiles WHERE user_id=$1', [req.user.id]);
  res.json({ accountState: r.rows[0] || { visibility: 'public', account_state: 'active' } });
}));

app.patch('/api/me/account-action', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ action: z.enum(['start_again','hide_profile','take_break','met_partner','resume','delete_account']) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_ACTION' });
  const action = parsed.data.action;
  if (action === 'delete_account') {
    const client = await pool.connect();
    let requestedAt;
    try {
      await client.query('BEGIN');
      const result = await client.query(
        "UPDATE users SET status='deleted',deletion_requested_at=now() WHERE id=$1 AND status='active' RETURNING deletion_requested_at",
        [req.user.id]
      );
      if (!result.rowCount) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'ACCOUNT_NOT_ACTIVE' });
      }
      requestedAt = result.rows[0].deletion_requested_at;
      await client.query("UPDATE profiles SET visibility='private',account_state='paused',updated_at=now() WHERE user_id=$1", [req.user.id]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    const deletionDate = new Date(new Date(requestedAt).getTime() + 14 * 24 * 60 * 60 * 1000);
    return res.json({ success: true, deletionScheduledAt: deletionDate.toISOString(), gracePeriodDays: 14 });
  } else if (action === 'start_again') {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM likes WHERE from_user_id=$1', [req.user.id]);
      await client.query('DELETE FROM profile_actions WHERE actor_id=$1', [req.user.id]);
      await client.query('DELETE FROM compliments WHERE sender_id=$1', [req.user.id]);
      await client.query("UPDATE profiles SET visibility='public',account_state='active',updated_at=now() WHERE user_id=$1", [req.user.id]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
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
  const targetId = req.params.targetId;
  const parsed = z.object({ action: z.enum(['pass','compliment']) }).safeParse(req.body);
  if (!parsed.success || !z.string().uuid().safeParse(targetId).success || targetId === req.user.id)
    return res.status(400).json({ error: 'INVALID_ACTION' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query(`SELECT u.id FROM users u JOIN profiles p ON p.user_id=u.id WHERE u.id=$1 AND u.status='active' AND u.registration_completed=TRUE AND p.visibility='public' AND p.account_state='active'`,[targetId]);
    if (!target.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'PROFILE_NOT_AVAILABLE'}); }
    const ids = [req.user.id, targetId].sort();
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', ids);
    if (parsed.data.action === 'pass') {
      await client.query('DELETE FROM likes WHERE from_user_id=$1 AND to_user_id=$2', [req.user.id, targetId]);
    }
    await client.query(
      'INSERT INTO profile_actions(actor_id,target_id,action) VALUES($1,$2,$3) ON CONFLICT(actor_id,target_id,action) DO NOTHING',
      [req.user.id, targetId, parsed.data.action]
    );
    await client.query('COMMIT');
    res.status(201).json({ success: true, action: parsed.data.action });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));
app.delete('/api/me/profile-actions/:targetId', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.targetId).success || req.params.targetId === req.user.id)
    return res.status(400).json({ error: 'INVALID_PROFILE_ID' });
  await pool.query("DELETE FROM profile_actions WHERE actor_id=$1 AND target_id=$2 AND action='pass'", [req.user.id, req.params.targetId]);
  res.json({ success: true });
}));
app.delete('/api/me/profile-actions', auth, asyncRoute(async (req, res) => {
  await pool.query("DELETE FROM profile_actions WHERE actor_id=$1 AND action='pass'", [req.user.id]);
  res.json({ success: true });
}));


// Cloud-persisted onboarding settings. The client merges onboardingProfile into
// the existing JSON object before PUT, so unrelated settings remain intact.
app.get('/api/me/settings', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    'SELECT settings FROM user_settings WHERE user_id=$1', [req.user.id]
  );
  const settings = { ...(result.rows[0]?.settings || {}) };
  const expiresAt = settings.azulVipExpiresAt ? new Date(settings.azulVipExpiresAt) : null;
  settings.azulVipActive = settings.azulVipActive === true &&
    (!!expiresAt && Number.isFinite(expiresAt.getTime()) && expiresAt.getTime() > Date.now());
  res.set('Cache-Control','no-store');
  res.json({ settings });
}));

app.put('/api/me/settings', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ settings: z.record(z.string(), z.unknown()) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_SETTINGS' });
  const incoming = { ...parsed.data.settings };
  delete incoming.passcode;
  // Subscription entitlements are server-owned; ordinary profile/settings updates
  // must never extend, create, or revive a paid membership.
  for (const key of ['azulVipActive','azulVipPlanKey','azulVipStartedAt','azulVipExpiresAt']) delete incoming[key];
  const result = await pool.query(
    `INSERT INTO user_settings(user_id, settings, updated_at)
     VALUES($1, $2::jsonb, now())
     ON CONFLICT(user_id) DO UPDATE
       SET settings=(user_settings.settings - 'passcode') || $2::jsonb, updated_at=now()
     RETURNING settings, updated_at`,
    [req.user.id, JSON.stringify(incoming)]
  );
  res.json({ success: true, ...result.rows[0] });
}));

app.post('/api/me/vip-subscription/activate', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ planKey: z.enum(['weekly','monthly','diamond']) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_SUBSCRIPTION_PLAN' });
  const planKey = parsed.data.planKey;
  const result = await pool.query(
    `INSERT INTO user_settings(user_id,settings,updated_at)
     VALUES(
       $1,
       jsonb_build_object(
         'azulVipActive',true,
         'azulVipPlanKey',$2::text,
         'azulVipStartedAt',NOW(),
         'azulVipExpiresAt',CASE
           WHEN $2='weekly' THEN (NOW()+INTERVAL '7 days')::text
           WHEN $2='monthly' THEN (NOW()+INTERVAL '30 days')::text
           WHEN $2='diamond' THEN (NOW()+INTERVAL '1 year')::text
           ELSE NULL
         END
       ),
       NOW()
     )
     ON CONFLICT(user_id) DO UPDATE SET
       settings=(user_settings.settings - 'azulVipActive' - 'azulVipPlanKey' - 'azulVipStartedAt' - 'azulVipExpiresAt')
         || EXCLUDED.settings,
       updated_at=NOW()
     RETURNING settings`,
    [req.user.id,planKey]
  );
  res.set('Cache-Control','no-store');
  res.status(201).json({ success:true, settings:result.rows[0].settings });
}));

// Return stored face coordinates for a public profile photo.
// The URL must already belong to a registered profile_photos row.
app.get('/api/photos/face', auth, asyncRoute(async (req, res) => {
  const photoUrl = String(req.query.url || '');
  if (!photoUrl || photoUrl.length > 2048)
    return res.status(400).json({ error: 'INVALID_PHOTO_URL' });
  const result = await pool.query(
    `SELECT face_x, face_y, face_width, face_height, face_outline, face_detection_status
       FROM profile_photos WHERE public_url=$1 LIMIT 1`,
    [photoUrl]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'PHOTO_NOT_FOUND' });
  const row = result.rows[0];
  const detected = row.face_detection_status === 'detected' &&
    [row.face_x, row.face_y, row.face_width, row.face_height].every(v => v !== null && Number.isFinite(Number(v)));
  res.set('Cache-Control', 'private, max-age=300');
  res.json({
    detected,
    status: row.face_detection_status,
    face: detected ? {
      x: Number(row.face_x), y: Number(row.face_y),
      width: Number(row.face_width), height: Number(row.face_height), outline: row.face_outline || null
    } : null
  });
}));

// List the signed-in user's public profile photos.
app.get('/api/me/photos', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id, public_url AS url, position, is_primary AS "isPrimary",
            content_type AS "contentType", byte_size AS "byteSize", created_at,
            face_x AS "faceX", face_y AS "faceY", face_width AS "faceWidth",
            face_height AS "faceHeight", face_outline AS "faceOutline",
            face_detection_status AS "faceDetectionStatus"
       FROM profile_photos WHERE user_id=$1 ORDER BY position, created_at`,
    [req.user.id]
  );
  res.json({ photos: result.rows });
}));

// Public profile photo upload: browser uploads directly to Spaces, then /complete
// verifies the object before it is added to the user's album.
app.post('/api/me/photos/upload-url', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET || !cdnBase())
    return res.status(503).json({ error: 'PHOTO_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    contentType: z.enum(PHOTO_TYPES),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_IMAGE' });
  const count = await pool.query(
    'SELECT count(*)::int AS n FROM profile_photos WHERE user_id=$1', [req.user.id]
  );
  if (count.rows[0].n >= PHOTO_MAX_COUNT)
    return res.status(409).json({ error: 'PHOTO_LIMIT_REACHED', maxPhotos: PHOTO_MAX_COUNT });
  const ext = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' })[parsed.data.contentType];
  const key = `users/${req.user.id}/${crypto.randomUUID()}.${ext}`;
  // Upload first; /complete applies public-read server-side.
  // The mobile client does not need to send an x-amz-acl header.
  const command = new PutObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: key,
    ContentType: parsed.data.contentType
  });
  const uploadUrl = await getSignedUrl(spaces, command, { expiresIn: 300 });
  res.json({ uploadUrl, publicUrl: `${cdnBase()}/${key}`, key, contentType: parsed.data.contentType, size: parsed.data.size, expiresIn: 300 });
}));

app.post('/api/me/photos/complete', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET || !cdnBase())
    return res.status(503).json({ error: 'PHOTO_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    key: z.string().min(1).max(500),
    contentType: z.enum(PHOTO_TYPES),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success || !parsed.data.key.startsWith(`users/${req.user.id}/`))
    return res.status(400).json({ error: 'INVALID_PHOTO_UPLOAD' });

  const head = await spaces.send(new HeadObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: parsed.data.key
  }));
  if (!head.ContentLength || head.ContentLength !== parsed.data.size ||
      head.ContentLength > PHOTO_MAX_BYTES || head.ContentType !== parsed.data.contentType)
    return res.status(400).json({ error: 'PHOTO_METADATA_MISMATCH' });

  // Keep the uploaded original immutable. Apply conservative, non-generative sharpening
  // to every profile photo; only enlarge images whose long edge is below 2K.
  const displayPhoto = await prepareProfilePhotoForDisplay(parsed.data.key, parsed.data.contentType);
  // Detect on the final display image so face coordinates match what users see.
  const faceResult = await detectFaceForPhotoObject(displayPhoto.objectKey);
  const face = faceResult.face;
  let marriagePhoto = { objectKey: displayPhoto.objectKey, adjusted: false };
  if (faceResult.status === 'detected' && Number.isFinite(faceResult.foreheadTopRatio)) {
    try {
      marriagePhoto = await createMarriageSafePhoto(displayPhoto.objectKey, faceResult.foreheadTopRatio);
    } catch (marriageError) {
      // Marriage-only preprocessing must never block the user's photo upload or registration.
      console.warn('AZUL marriage photo preprocessing failed; keeping original display photo:', marriageError?.message || marriageError);
    }
  }

  // Profile photos are public in the app. Apply the ACL with server credentials,
  // not from the customer's phone. Verification selfies remain private.
  await spaces.send(new PutObjectAclCommand({
    Bucket: process.env.SPACES_BUCKET,
    Key: displayPhoto.objectKey,
    ACL: 'public-read'
  }));
  if (marriagePhoto.adjusted) await spaces.send(new PutObjectAclCommand({ Bucket: process.env.SPACES_BUCKET, Key: marriagePhoto.objectKey, ACL: 'public-read' }));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [req.user.id]);
    const count = await client.query(
      'SELECT count(*)::int AS n FROM profile_photos WHERE user_id=$1', [req.user.id]
    );
    if (count.rows[0].n >= PHOTO_MAX_COUNT) {
      await client.query('ROLLBACK');
      for (const key of new Set([displayPhoto.objectKey, displayPhoto.originalObjectKey || parsed.data.key])) {
        try { await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: key })); }
        catch (cleanupError) { console.error('AZUL rejected photo cleanup failed:', cleanupError); }
      }
      return res.status(409).json({ error: 'PHOTO_LIMIT_REACHED', maxPhotos: PHOTO_MAX_COUNT });
    }
    const position = count.rows[0].n;
    const isPrimary = position === 0;
    if (isPrimary) await client.query(
      'UPDATE profile_photos SET is_primary=false WHERE user_id=$1', [req.user.id]
    );
    const publicUrl = `${cdnBase()}/${displayPhoto.objectKey}`;
    const inserted = await client.query(
      `INSERT INTO profile_photos
         (user_id, object_key, original_object_key, public_url, content_type, byte_size, position, is_primary,
          face_x, face_y, face_width, face_height, face_outline, face_detection_status, face_model, face_detected_at,
          forehead_top_ratio, marriage_object_key, marriage_public_url, marriage_processing_status)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
              CASE WHEN $16 THEN now() ELSE NULL END,$17,$18,$19,$20)
       RETURNING id, public_url AS url, position, is_primary AS "isPrimary",
                 face_x AS "faceX", face_y AS "faceY",
                 face_width AS "faceWidth", face_height AS "faceHeight",
                 face_detection_status AS "faceDetectionStatus", forehead_top_ratio AS "foreheadTopRatio",
                 marriage_public_url AS "marriageUrl", marriage_processing_status AS "marriageProcessingStatus"`,
      [req.user.id, displayPhoto.objectKey, displayPhoto.originalObjectKey, publicUrl, displayPhoto.contentType, displayPhoto.byteSize,
       position, isPrimary, face?.x ?? null, face?.y ?? null,
       face?.width ?? null, face?.height ?? null, face?.outline ? JSON.stringify(face.outline) : null, faceResult.status,
       faceResult.status === 'detected' ? 'mediapipe_face_landmarker' : null,
       faceResult.status === 'detected', faceResult.foreheadTopRatio ?? null, marriagePhoto.objectKey,
       `${cdnBase()}/${marriagePhoto.objectKey}`, marriagePhoto.adjusted ? 'ready' : 'unchanged']
    );
    if (isPrimary) await client.query(
      'UPDATE profiles SET avatar_url=$2, updated_at=now() WHERE user_id=$1',
      [req.user.id, publicUrl]
    );
    await client.query('COMMIT');
    res.status(201).json({ photo: inserted.rows[0], faceDetection: faceResult.status, image: { width: displayPhoto.width, height: displayPhoto.height, format: displayPhoto.format, byteSize: displayPhoto.byteSize, maxEdge: displayPhoto.enhanced ? PHOTO_MAX_EDGE : Math.max(displayPhoto.width, displayPhoto.height), aiUpscaled: false, naturallyEnhanced: displayPhoto.enhanced, originalPreserved: Boolean(displayPhoto.originalObjectKey) } });
  } catch (error) {
    await client.query('ROLLBACK');
    if (displayPhoto.originalObjectKey) {
      try { await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: displayPhoto.objectKey })); }
      catch (cleanupError) { console.error('AZUL failed derivative cleanup:', cleanupError); }
    }
    throw error;
  } finally {
    client.release();
  }
}));

// Change the primary photo using a database transaction and keep profiles.avatar_url in sync.
app.patch('/api/me/photos/:photoId/primary', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.photoId).success)
    return res.status(400).json({ error: 'INVALID_PHOTO_ID' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query(
      'SELECT id, public_url FROM profile_photos WHERE id=$1 AND user_id=$2 FOR UPDATE',
      [req.params.photoId, req.user.id]
    );
    if (!selected.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PHOTO_NOT_FOUND' });
    }
    await client.query('UPDATE profile_photos SET is_primary=false WHERE user_id=$1', [req.user.id]);
    await client.query('UPDATE profile_photos SET is_primary=true WHERE id=$1 AND user_id=$2', [req.params.photoId, req.user.id]);
    await client.query(
      'UPDATE profiles SET avatar_url=$2, updated_at=now() WHERE user_id=$1',
      [req.user.id, selected.rows[0].public_url]
    );
    await client.query('COMMIT');
    res.json({ success: true, photoId: req.params.photoId, avatarUrl: selected.rows[0].public_url });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}));

// Delete only a photo owned by the signed-in user; promote the next photo if needed.
app.delete('/api/me/photos/:photoId', auth, asyncRoute(async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.photoId).success)
    return res.status(400).json({ error: 'INVALID_PHOTO_ID' });
  const client = await pool.connect();
  let removed;
  let nextPrimary;
  try {
    await client.query('BEGIN');
    const found = await client.query(
      'SELECT id, object_key, original_object_key, is_primary FROM profile_photos WHERE id=$1 AND user_id=$2 FOR UPDATE',
      [req.params.photoId, req.user.id]
    );
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'PHOTO_NOT_FOUND' });
    }
    removed = found.rows[0];
    await client.query('DELETE FROM profile_photos WHERE id=$1 AND user_id=$2', [req.params.photoId, req.user.id]);
    const remaining = await client.query(
      'SELECT id, object_key, public_url FROM profile_photos WHERE user_id=$1 ORDER BY position, created_at FOR UPDATE',
      [req.user.id]
    );
    if (removed.is_primary && remaining.rowCount) {
      nextPrimary = remaining.rows[0];
      await client.query('UPDATE profile_photos SET is_primary=false WHERE user_id=$1', [req.user.id]);
      await client.query('UPDATE profile_photos SET is_primary=true, position=0 WHERE id=$1', [nextPrimary.id]);
      await client.query('UPDATE profiles SET avatar_url=$2, updated_at=now() WHERE user_id=$1', [req.user.id, nextPrimary.public_url]);
    } else if (removed.is_primary) {
      await client.query('UPDATE profiles SET avatar_url=NULL, updated_at=now() WHERE user_id=$1', [req.user.id]);
    }
    // Compact positions without changing image bytes or quality.
    await client.query(
      `WITH ordered AS (SELECT id, row_number() OVER (ORDER BY is_primary DESC, position, created_at)-1 AS new_position
                        FROM profile_photos WHERE user_id=$1)
       UPDATE profile_photos p SET position=ordered.new_position FROM ordered WHERE p.id=ordered.id`,
      [req.user.id]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
  if (spaces && process.env.SPACES_BUCKET && removed?.object_key) {
    for (const key of new Set([removed.object_key, removed.original_object_key].filter(Boolean))) {
      try { await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: key })); }
      catch (error) { console.error('AZUL photo object cleanup failed:', error); }
    }
  }
  res.json({ success: true, deletedPhotoId: req.params.photoId, primaryPhoto: nextPrimary ? { id: nextPrimary.id, url: nextPrimary.public_url } : null });
}));

// Private selfie verification upload. The object is deliberately NOT public-read
// and no CDN/public URL is returned to the app.
app.post('/api/me/verification/selfie-upload-url', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET)
    return res.status(503).json({ error: 'VERIFICATION_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    contentType: z.enum(PHOTO_TYPES),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_SELFIE' });
  const ext = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' })[parsed.data.contentType];
  const key = `verification/${req.user.id}/${crypto.randomUUID()}.${ext}`;
  const uploadUrl = await getSignedUrl(spaces, new PutObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: key, ContentType: parsed.data.contentType
  }), { expiresIn: 300 });
  res.json({ uploadUrl, key, contentType: parsed.data.contentType, size: parsed.data.size, expiresIn: 300 });
}));

app.post('/api/me/verification/selfie-complete', auth, asyncRoute(async (req, res) => {
  if (!spaces || !process.env.SPACES_BUCKET)
    return res.status(503).json({ error: 'VERIFICATION_STORAGE_NOT_CONFIGURED' });
  const parsed = z.object({
    key: z.string().min(1).max(500),
    contentType: z.enum(PHOTO_TYPES),
    size: z.number().int().positive().max(PHOTO_MAX_BYTES)
  }).strict().safeParse(req.body);
  if (!parsed.success || !parsed.data.key.startsWith(`verification/${req.user.id}/`))
    return res.status(400).json({ error: 'INVALID_SELFIE_UPLOAD' });

  const head = await spaces.send(new HeadObjectCommand({
    Bucket: process.env.SPACES_BUCKET, Key: parsed.data.key
  }));
  if (!head.ContentLength || head.ContentLength !== parsed.data.size ||
      head.ContentLength > PHOTO_MAX_BYTES || head.ContentType !== parsed.data.contentType)
    return res.status(400).json({ error: 'SELFIE_METADATA_MISMATCH' });

  await pool.query(
    `INSERT INTO verification_submissions
       (user_id, selfie_object_key, content_type, byte_size, status, submitted_at, reviewed_at, updated_at)
     VALUES($1,$2,$3,$4,'pending',now(),NULL,now())
     ON CONFLICT(user_id) DO UPDATE SET
       selfie_object_key=EXCLUDED.selfie_object_key,
       content_type=EXCLUDED.content_type,
       byte_size=EXCLUDED.byte_size,
       status='pending', submitted_at=now(), reviewed_at=NULL, updated_at=now()`,
    [req.user.id, parsed.data.key, head.ContentType, head.ContentLength]
  );
  res.status(201).json({ success: true, status: 'pending' });
}));

app.use((err, _req, res, _next) => {
  console.error(err);
  if (err && err.message === 'Origin not allowed') return res.status(403).json({ error: 'CORS_ORIGIN_NOT_ALLOWED' });
  res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
});
async function repairExistingProfilePhotoPermissions() {
  if (!spaces || !process.env.SPACES_BUCKET) return;
  const result = await pool.query('SELECT object_key FROM profile_photos ORDER BY created_at');
  let repaired = 0;
  for (const row of result.rows) {
    try {
      await spaces.send(new PutObjectAclCommand({
        Bucket: process.env.SPACES_BUCKET,
        Key: row.object_key,
        ACL: 'public-read'
      }));
      repaired++;
    } catch (error) {
      // Do not prevent the API from starting if an old object cannot be updated.
      console.error('Could not make profile photo public:', row.object_key, error.name, error.message);
    }
  }
  console.log(`Profile photo permissions checked: ${repaired}/${result.rows.length}`);
}

ensureOnboardingTables()
  .then(async () => {
    await purgeExpiredAzulAccounts();
    await purgeExpiredIncompleteRegistrations();
    const incompleteSweep=setInterval(()=>purgeExpiredIncompleteRegistrations().catch(error=>
      console.error('AZUL incomplete registration sweep failed:',error.message)
    ),5*60*1000);
    incompleteSweep.unref?.();
    const deletionSweep=setInterval(()=>purgeExpiredAzulAccounts().catch(error=>
      console.error('AZUL account deletion sweep failed:',error.message)
    ),60*60*1000);
    deletionSweep.unref?.();
    app.listen(port, () => {
      console.log(`AZUL API listening on ${port}`);
      repairExistingProfilePhotoPermissions().catch(error =>
        console.error('Profile photo permission repair failed:', error.message)
      );
      // Existing profiles are scanned gradually after the API is online.
      const legacyFaceSweep = setInterval(backfillLegacyProfilePhotoFaces, 30000);
      legacyFaceSweep.unref?.();
      backfillLegacyProfilePhotoFaces().catch(error =>
        console.error('Initial legacy face scan failed:', error.message)
      );
    });
  })
  .catch(error => { console.error('AZUL database initialization failed:', error); process.exit(1); });
