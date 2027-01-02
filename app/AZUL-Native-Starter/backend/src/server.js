import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { S3Client, PutObjectCommand, HeadObjectCommand, PutObjectAclCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import crypto from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';

const { Pool } = pg;
const app = express();
const googleOAuthClient = new OAuth2Client();
const googleWebClientId = process.env.GOOGLE_WEB_CLIENT_ID || '234125472754-t2dciqpudc7o2caj9ou1v79d6m6ka7a0.apps.googleusercontent.com';
const port = Number(process.env.PORT || 8080);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters.');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: true } : false });
const spaces = process.env.SPACES_ENDPOINT && process.env.SPACES_BUCKET ? new S3Client({
  endpoint: process.env.SPACES_ENDPOINT, region: process.env.SPACES_REGION || 'us-east-1',
  credentials: { accessKeyId: process.env.SPACES_KEY || '', secretAccessKey: process.env.SPACES_SECRET || '' },
  forcePathStyle: false
}) : null;

const PHOTO_MAX_BYTES = 12 * 1024 * 1024;
const PHOTO_MAX_COUNT = 5;
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const cdnBase = () => (process.env.SPACES_CDN_BASE || '').replace(/\/$/, '');

const azulCityGeoCache = new Map();
function azulLocationText(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ');
}
function azulProfileCityCountry(row) {
  const onboarding = row?.onboarding_profile && typeof row.onboarding_profile === 'object'
    ? row.onboarding_profile : {};
  const rowCountry = azulLocationText(row?.country);
  const onboardingCountry = azulLocationText(
    onboarding.countryName || onboarding.country_name || onboarding.country || onboarding.nationality || onboarding.residenceCountry || onboarding.residence_country
  );
  const explicitCountryCode = azulLocationText(
    row?.country_code || onboarding.countryCode || onboarding.country_code ||
    onboarding.iso2 || onboarding.iso_code
  ).toUpperCase();
  // Some legacy AZUL accounts store users.country as ISO-2 (for example BH),
  // not as a country name. Treat that value as a country code, and prefer the
  // full onboarding country name for display/geocoder fallbacks when available.
  const rowCountryIsCode = /^[A-Z]{2}$/i.test(rowCountry);
  const country = rowCountryIsCode
    ? (onboardingCountry && !/^[A-Z]{2}$/i.test(onboardingCountry) ? onboardingCountry : rowCountry)
    : (rowCountry || onboardingCountry);
  const countryCode = (explicitCountryCode || (rowCountryIsCode ? rowCountry : '')).toUpperCase();

  // Legacy /api/me/profile writes the selected COUNTRY into profiles.city.
  // Prefer the actual registration city when that legacy value is just the country.
  const profileCity = azulLocationText(row?.city);
  const registrationCity = azulLocationText(
    onboarding.city || onboarding.cityName || onboarding.city_name ||
    onboarding.registeredCity || onboarding.registered_city ||
    onboarding.residenceCity || onboarding.residence_city ||
    onboarding.currentCity || onboarding.current_city ||
    onboarding.cityOfResidence || onboarding.city_of_residence ||
    onboarding.locationCity || onboarding.location_city || onboarding.location
  );
  const same = (a, b) => a.normalize('NFKC').toLocaleLowerCase() === b.normalize('NFKC').toLocaleLowerCase();
  const profileCityIsCountry = !!profileCity && !!country && same(profileCity, country);
  const rawCity = profileCityIsCountry
    ? (registrationCity || '')
    : (profileCity || registrationCity);

  // Some records store "City, Country" as one string.
  const cityParts = rawCity.split(',').map(value => value.trim()).filter(Boolean);
  const city = cityParts.length > 1 && country &&
    same(cityParts[cityParts.length - 1], country)
      ? cityParts.slice(0, -1).join(', ') : rawCity;
  return {
    city,
    country,
    countryCode: /^[A-Z]{2}$/.test(countryCode) ? countryCode : ''
  };
}
// City-centre geocoding for registered cities. Open-Meteo is the primary
// provider; Nominatim is a strict-match fallback for smaller towns/villages.
let azulNominatimQueue = Promise.resolve();
let azulNominatimLastRequestAt = 0;
function azulCityNameMatches(candidate, wantedNames, norm) {
  const value = norm(candidate);
  if (!value) return false;
  if (wantedNames.has(value)) return true;
  // Allow a single transliteration typo (e.g. "Muharaq" vs "Muharraq"),
  // but only for locality names and only after the country has matched.
  if (value.length < 6) return false;
  for (const wanted of wantedNames) {
    if (wanted.length < 6 || Math.abs(value.length - wanted.length) > 1) continue;
    let i = 0, j = 0, edits = 0;
    while (i < value.length && j < wanted.length) {
      if (value[i] === wanted[j]) { i++; j++; continue; }
      if (++edits > 1) break;
      if (value.length > wanted.length) i++;
      else if (wanted.length > value.length) j++;
      else { i++; j++; }
    }
    if (i < value.length || j < wanted.length) edits++;
    if (edits <= 1) return true;
  }
  return false;
}

async function azulPhotonCityLookup(city, country, countryCode, wantedCities, norm) {
  const params = new URLSearchParams({ q: city + ', ' + (country || countryCode), limit: '10', lang: 'en' });
  const response = await fetch('https://photon.komoot.io/api/?' + params.toString(), {
    headers: { 'Accept': 'application/json', 'User-Agent': 'AZUL-city-distance/1.0' },
    signal: AbortSignal.timeout(9000)
  });
  if (!response.ok) throw new Error('CITY_PHOTON_GEOCODING_UNAVAILABLE');
  const payload = await response.json();
  const wantedCountry = norm(country);
  const match = (Array.isArray(payload?.features) ? payload.features : []).find(feature => {
    const properties = feature?.properties || {};
    const countryOk = countryCode
      ? String(properties.countrycode || '').toUpperCase() === countryCode
      : norm(properties.country || '') === wantedCountry;
    if (!countryOk) return false;
    const names = [properties.name, properties.city, properties.locality, properties.district, properties.county]
      .filter(Boolean);
    return names.some(name => azulCityNameMatches(name, wantedCities, norm));
  });
  const coordinates = match?.geometry?.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length < 2) return null;
  const longitude = Number(coordinates[0]), latitude = Number(coordinates[1]);
  return Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } : null;
}

async function azulNominatimCityLookup(city, country, countryCode, norm) {
  const run = async () => {
    const waitMs = Math.max(0, 1100 - (Date.now() - azulNominatimLastRequestAt));
    if (waitMs) await new Promise(resolve => setTimeout(resolve, waitMs));
    azulNominatimLastRequestAt = Date.now();
    const params = new URLSearchParams({
      city, country: country || '', countrycodes: /^[A-Z]{2}$/.test(countryCode) ? countryCode.toLowerCase() : '',
      format: 'jsonv2', addressdetails: '1', limit: '10'
    });
    const response = await fetch('https://nominatim.openstreetmap.org/search?' + params.toString(), {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'AZUL-city-distance/1.0 (https://github.com/imed-a11y/AZUL-Native)'
      },
      signal: AbortSignal.timeout(9000)
    });
    if (!response.ok) throw new Error('CITY_FALLBACK_GEOCODING_UNAVAILABLE');
    const rows = await response.json();
    const wantedCities = new Set([norm(city), norm(String(city || '').replace(/^al[\s-]+/i, ''))]);
    const wantedCountry = norm(country);
    const match = (Array.isArray(rows) ? rows : []).find(item => {
      const address = item?.address || {};
      const countryOk = countryCode
        ? String(address.country_code || '').toUpperCase() === countryCode
        : norm(address.country || '') === wantedCountry;
      if (!countryOk) return false;
      const localityNames = [
        item?.name, address.city, address.town, address.village,
        address.municipality, address.hamlet, address.suburb
      ].filter(Boolean).map(norm);
      return localityNames.some(name => azulCityNameMatches(name, wantedCities, norm));
    });
    if (!match) return null;
    const latitude = Number(match.lat), longitude = Number(match.lon);
    return Number.isFinite(latitude) && Number.isFinite(longitude)
      ? { latitude, longitude } : null;
  };
  const pending = azulNominatimQueue.then(run, run);
  azulNominatimQueue = pending.then(() => undefined, () => undefined);
  return pending;
}

async function azulGeocodeRegisteredCity(city, country, countryCode = '') {
  const cleanCity = azulLocationText(city), cleanCountry = azulLocationText(country);
  if (!cleanCity || (!cleanCountry && !countryCode)) return null;
  const cacheKey = (cleanCity + '|' + (countryCode || cleanCountry)).toLocaleLowerCase();
  const cached = azulCityGeoCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const hasArabic = /[\u0600-\u06FF]/.test(cleanCity);
  const params = new URLSearchParams({
    name: cleanCity, count: '10', language: hasArabic ? 'ar' : 'en', format: 'json'
  });
  if (/^[A-Z]{2}$/.test(countryCode)) params.set('countryCode', countryCode);
  const norm = value => String(value || '').normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const aliases = {
    'الأردن':'jordan','الاردن':'jordan','yordania':'jordan','jordan':'jordan',
    'ماليزيا':'malaysia','malaysia':'malaysia',
    'إندونيسيا':'indonesia','اندونيسيا':'indonesia','indonesia':'indonesia',
    'الجزائر':'algeria','الجزاير':'algeria','algeria':'algeria',
    'تونس':'tunisia','tunisia':'tunisia','المغرب':'morocco','morocco':'morocco',
    'مصر':'egypt','egypt':'egypt','لبنان':'lebanon','lebanon':'lebanon',
    'العراق':'iraq','iraq':'iraq','سوريا':'syria','syria':'syria',
    'فلسطين':'palestine','palestine':'palestine','تركيا':'turkey','turkey':'turkey',
    'البحرين':'bahrain','bahrain':'bahrain',
    'الكويت':'kuwait','kuwait':'kuwait',
    'قطر':'qatar','qatar':'qatar',
    'عمان':'oman','سلطنة عمان':'oman','oman':'oman',
    'الإمارات':'united arab emirates','الامارات':'united arab emirates',
    'الإمارات العربية المتحدة':'united arab emirates','united arab emirates':'united arab emirates',
    'السعودية':'saudi arabia','المملكة العربية السعودية':'saudi arabia','saudi arabia':'saudi arabia',
    'اليمن':'yemen','yemen':'yemen',
    'لبنان':'lebanon','lebanon':'lebanon',
    'الأردن':'jordan','الاردن':'jordan','jordan':'jordan',
    'السويد':'sweden','sweden':'sweden',
    'النرويج':'norway','norway':'norway',
    'الدنمارك':'denmark','denmark':'denmark',
    'فنلندا':'finland','finland':'finland',
    'آيسلندا':'iceland','ايسلندا':'iceland','iceland':'iceland',
    'ألمانيا':'germany','المانيا':'germany','germany':'germany',
    'فرنسا':'france','france':'france',
    'بريطانيا':'united kingdom','المملكة المتحدة':'united kingdom','united kingdom':'united kingdom',
    'هولندا':'netherlands','netherlands':'netherlands',
    'بلجيكا':'belgium','belgium':'belgium',
    'سويسرا':'switzerland','switzerland':'switzerland',
    'النمسا':'austria','austria':'austria',
    'إيطاليا':'italy','ايطاليا':'italy','italy':'italy',
    'إسبانيا':'spain','اسبانيا':'spain','spain':'spain',
    'البرتغال':'portugal','portugal':'portugal',
    'اليونان':'greece','greece':'greece',
    'بولندا':'poland','poland':'poland',
    'أوكرانيا':'ukraine','اوكرانيا':'ukraine','ukraine':'ukraine',
    'روسيا':'russia','russia':'russia',
    'الولايات المتحدة':'united states','أمريكا':'united states','امريكا':'united states','united states':'united states',
    'كندا':'canada','canada':'canada',
    'أستراليا':'australia','استراليا':'australia','australia':'australia',
    'نيوزيلندا':'new zealand','new zealand':'new zealand',
    'اليابان':'japan','japan':'japan',
    'الصين':'china','china':'china',
    'كوريا الجنوبية':'south korea','south korea':'south korea',
    'سنغافورة':'singapore','singapore':'singapore',
    'تايلاند':'thailand','thailand':'thailand',
    'فيتنام':'vietnam','vietnam':'vietnam',
    'الفلبين':'philippines','philippines':'philippines',
    'باكستان':'pakistan','pakistan':'pakistan',
    'الهند':'india','india':'india',
    'بنغلاديش':'bangladesh','بنجلاديش':'bangladesh','bangladesh':'bangladesh',
    'نيبال':'nepal','nepal':'nepal',
    'جنوب أفريقيا':'south africa','south africa':'south africa',
    'نيجيريا':'nigeria','nigeria':'nigeria',
    'كينيا':'kenya','kenya':'kenya',
    'إثيوبيا':'ethiopia','اثيوبيا':'ethiopia','ethiopia':'ethiopia',
    'غانا':'ghana','ghana':'ghana'
  };
  const canonicalCountry = value => aliases[String(value || '').toLocaleLowerCase()] || value;
  const cityNames = new Set([norm(cleanCity)]);
  // Many gazetteers omit the article "Al" from Arabic/English locality names.
  const plainCity = cleanCity.replace(/^al[\s-]+/i, '').trim();
  if (plainCity && plainCity !== cleanCity) cityNames.add(norm(plainCity));
  const wantedCountry = norm(canonicalCountry(cleanCountry));
  const countryMatches = item => countryCode
    ? String(item.country_code || '').toUpperCase() === countryCode
    : (norm(canonicalCountry(item.country)) === wantedCountry ||
       norm(canonicalCountry(item.country)).includes(wantedCountry) ||
       wantedCountry.includes(norm(canonicalCountry(item.country))));
  let value = null;
  try {
    const response = await fetch('https://geocoding-api.open-meteo.com/v1/search?' + params.toString(), {
      headers: { 'Accept': 'application/json', 'User-Agent': 'AZUL-app/1.0 (registered-city distance)' },
      signal: AbortSignal.timeout(7000)
    });
    if (response.ok) {
      const payload = await response.json();
      const results = Array.isArray(payload?.results) ? payload.results : [];
      const selected = results.find(item => azulCityNameMatches(item.name, cityNames, norm) && countryMatches(item));
      if (selected && Number.isFinite(Number(selected.latitude)) && Number.isFinite(Number(selected.longitude))) {
        value = { latitude: Number(selected.latitude), longitude: Number(selected.longitude) };
      }
    }
  } catch (error) {
    console.warn('AZUL primary city geocoding unavailable:', error?.message || error);
  }

  // Small towns are sometimes absent from the primary gazetteer. The fallback
  // accepts only an exact locality-name + country match; it never picks a nearby
  // result merely because it is first in the provider response.
  if (!value) {
    try {
      value = await azulNominatimCityLookup(cleanCity, canonicalCountry(cleanCountry), countryCode, norm);
    } catch (error) {
      console.warn('AZUL fallback city geocoding unavailable:', error?.message || error);
    }
  }
  if (!value) {
    try {
      value = await azulPhotonCityLookup(cleanCity, canonicalCountry(cleanCountry), countryCode, cityNames, norm);
    } catch (error) {
      console.warn('AZUL Photon city geocoding unavailable:', error?.message || error);
    }
  }

  azulCityGeoCache.set(cacheKey, {
    value,
    expiresAt: Date.now() + (value ? 30 : 30 / 86400) * 24 * 60 * 60 * 1000
  });
  return value;
}
async function azulEnsureRegisteredCityCoordinates(row) {
  const { city, country, countryCode } = azulProfileCityCountry(row);
  if (!city || (!country && !countryCode)) return null;

  // Re-validate the saved point against the exact registered city/country.
  // Older builds could persist a same-country but different-city geocoder result;
  // trusting that point would silently display an incorrect distance.
  const coords = await azulGeocodeRegisteredCity(city, country, countryCode);
  if (!coords) return null;
  const savedLat = Number(row.latitude), savedLon = Number(row.longitude);
  const savedIsValid = row.location_source === 'registration_city' &&
    row.latitude !== null && row.latitude !== undefined &&
    row.longitude !== null && row.longitude !== undefined &&
    Number.isFinite(savedLat) && Number.isFinite(savedLon);
  if (savedIsValid && Math.abs(savedLat - coords.latitude) < 0.00001 &&
      Math.abs(savedLon - coords.longitude) < 0.00001) {
    return { latitude: savedLat, longitude: savedLon };
  }
  await pool.query(
    "UPDATE profiles SET latitude=$2,longitude=$3,location_source='registration_city',location_updated_at=now(),updated_at=now() WHERE user_id=$1",
    [row.id, coords.latitude, coords.longitude]
  );
  return coords;
}


function azulCityDistanceKm(a, b) {
  if (!a || !b) return null;
  const rad = value => value * Math.PI / 180;
  const dLat = rad(Number(b.latitude) - Number(a.latitude));
  const dLon = rad(Number(b.longitude) - Number(a.longitude));
  const lat1 = rad(Number(a.latitude)), lat2 = rad(Number(b.latitude));
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 6371.0088 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
}

// City-centre coordinates are stored separately from device GPS coordinates.
// This keeps the city-distance feature independent from location permission.
async function azulEnsureCityCoordinates(row) {
  const { city, country, countryCode } = azulProfileCityCountry(row);
  if (!city || (!country && !countryCode)) return null;
  const norm = value => String(value || '').normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const locationKey = norm(city) + '|' + (countryCode || norm(country));
  const savedLat = row.city_latitude === null || row.city_latitude === undefined ? NaN : Number(row.city_latitude);
  const savedLon = row.city_longitude === null || row.city_longitude === undefined ? NaN : Number(row.city_longitude);
  if (row.city_location_key === locationKey &&
      Number.isFinite(savedLat) && Number.isFinite(savedLon) &&
      savedLat >= -90 && savedLat <= 90 && savedLon >= -180 && savedLon <= 180) {
    return { latitude: savedLat, longitude: savedLon };
  }
  const coords = await azulGeocodeRegisteredCity(city, country, countryCode);
  if (!coords) return null;
  await pool.query(
    'UPDATE profiles SET city_latitude=$2,city_longitude=$3,city_location_key=$4,city_location_updated_at=now() WHERE user_id=$1',
    [row.id, coords.latitude, coords.longitude, locationKey]
  );
  row.city_latitude = coords.latitude;
  row.city_longitude = coords.longitude;
  row.city_location_key = locationKey;
  return coords;
}

// Create only the storage tables used by the onboarding API. This is safe to run
// on every deployment and does not modify existing user/profile records.
async function ensureOnboardingTables() {
  await pool.query(`
    ALTER TABLE community_posts ADD COLUMN IF NOT EXISTS category VARCHAR(40) NOT NULL DEFAULT 'نقاش الزواج';

    CREATE TABLE IF NOT EXISTS community_polls (post_id UUID PRIMARY KEY REFERENCES community_posts(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS community_poll_options (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), poll_post_id UUID NOT NULL REFERENCES community_polls(post_id) ON DELETE CASCADE, label VARCHAR(160) NOT NULL, position SMALLINT NOT NULL DEFAULT 0, UNIQUE(poll_post_id, position));
    CREATE TABLE IF NOT EXISTS community_poll_votes (post_id UUID NOT NULL REFERENCES community_polls(post_id) ON DELETE CASCADE, option_id UUID NOT NULL REFERENCES community_poll_options(id) ON DELETE CASCADE, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(post_id,user_id));
    CREATE INDEX IF NOT EXISTS idx_community_poll_options_post ON community_poll_options(poll_post_id,position);
    CREATE INDEX IF NOT EXISTS idx_community_poll_votes_option ON community_poll_votes(option_id);

    ALTER TABLE profiles ADD COLUMN IF NOT EXISTS location_source VARCHAR(30);
    ALTER TABLE profiles ADD COLUMN IF NOT EXISTS city_latitude DOUBLE PRECISION;
    ALTER TABLE profiles ADD COLUMN IF NOT EXISTS city_longitude DOUBLE PRECISION;
    ALTER TABLE profiles ADD COLUMN IF NOT EXISTS city_location_key VARCHAR(220);
    ALTER TABLE profiles ADD COLUMN IF NOT EXISTS city_location_updated_at TIMESTAMPTZ;

    CREATE TABLE IF NOT EXISTS user_settings (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      settings JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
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
    CREATE UNIQUE INDEX IF NOT EXISTS idx_profile_photos_one_primary
      ON profile_photos(user_id) WHERE is_primary = TRUE;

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
}

app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin: (origin, cb) => {
  const allowed = (process.env.CORS_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
  if (!origin || allowed.length === 0 || allowed.includes(origin)) return cb(null, true);
  return cb(new Error('Origin not allowed'));
} }));
app.use(express.json({ limit: '1mb' }));
// Allow normal polling across users behind shared mobile-carrier IPs while retaining abuse protection.
app.use('/api/', rateLimit({ windowMs: 15 * 60 * 1000, limit: 1200, standardHeaders: 'draft-7', legacyHeaders: false }));
app.use('/api/auth/', rateLimit({ windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false }));

const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const tokenFor = user => jwt.sign({ sub: user.id, email: user.email }, jwtSecret, { expiresIn: '7d', issuer: 'azul-api', audience: 'azul-android' });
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
  age: z.number().int().min(18).max(100),
  gender: z.enum(['male', 'female']),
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

app.post('/api/auth/google', asyncRoute(async (req, res) => {
  const parsed = z.object({ idToken: z.string().min(100).max(10000) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_GOOGLE_CREDENTIAL' });

  let payload;
  try {
    const ticket = await googleOAuthClient.verifyIdToken({
      idToken: parsed.data.idToken,
      audience: googleWebClientId
    });
    payload = ticket.getPayload();
  } catch (error) {
    console.warn('Google ID token verification failed:', error.message);
    return res.status(401).json({ error: 'INVALID_GOOGLE_CREDENTIAL' });
  }

  const email = String(payload?.email || '').trim().toLowerCase();
  if (!email || payload?.email_verified !== true) {
    return res.status(401).json({ error: 'GOOGLE_EMAIL_NOT_VERIFIED' });
  }

  const result = await pool.query(
    'SELECT id,full_name,email,age,gender,country,created_at FROM users WHERE email=$1 AND status=$2',
    [email, 'active']
  );
  const user = result.rows[0];
  if (!user) return res.status(404).json({ error: 'GOOGLE_ACCOUNT_NOT_FOUND' });

  res.json({ token: tokenFor(user), user });
}));

app.get('/api/me', auth, asyncRoute(async (req, res) => {
  const result = await pool.query('SELECT u.id,u.full_name,u.email,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified FROM users u LEFT JOIN profiles p ON p.user_id=u.id WHERE u.id=$1', [req.user.id]);
  res.json({ user: result.rows[0] });
}));

app.post('/api/me/location/city', auth, asyncRoute(async (req, res) => {
  const ownResult = await pool.query(
    `SELECT u.id,u.country,p.city,p.city_latitude,p.city_longitude,p.city_location_key,
       COALESCE(
         us.settings->'onboardingProfile',
         us.settings->'onboarding_profile',
         us.settings->'registration',
         us.settings->'onboarding',
         us.settings->'profile'->'onboardingProfile',
         us.settings->'profile',
         '{}'::jsonb
       ) AS onboarding_profile
     FROM users u JOIN profiles p ON p.user_id=u.id
     LEFT JOIN user_settings us ON us.user_id=u.id
     WHERE u.id=$1`, [req.user.id]
  );
  if (!ownResult.rowCount) return res.status(404).json({ error: 'PROFILE_NOT_FOUND' });
  const own = ownResult.rows[0];
  const parts = azulProfileCityCountry(own);
  if (!parts.city || (!parts.country && !parts.countryCode))
    return res.status(422).json({ error: 'REGISTRATION_CITY_REQUIRED' });
  const coords = await azulEnsureCityCoordinates(own);
  if (!coords) return res.status(422).json({ error: 'REGISTRATION_CITY_NOT_FOUND' });
  res.json({ location: coords, city: parts.city, country: parts.country, source: 'registration_city' });
}));

app.get('/api/profiles', auth, asyncRoute(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);
  const radiusKm = Math.min(Math.max(Number(req.query.radiusKm) || 0, 0), 20000);

  // Resolve the signed-in member's registered country and city. Discovery defaults
  // to that country; an explicitly selected country (VIP travel/search) overrides it.
  const ownResult = await pool.query(
    `SELECT u.id,u.country,u.gender,p.city,p.city_latitude,p.city_longitude,p.city_location_key,
       COALESCE(
         us.settings->'onboardingProfile',
         us.settings->'onboarding_profile',
         us.settings->'registration',
         us.settings->'onboarding',
         us.settings->'profile'->'onboardingProfile',
         us.settings->'profile',
         '{}'::jsonb
       ) AS onboarding_profile
     FROM users u JOIN profiles p ON p.user_id=u.id
     LEFT JOIN user_settings us ON us.user_id=u.id
     WHERE u.id=$1`, [req.user.id]
  );
  const own = ownResult.rows[0] || null;
  const ownLocation = azulProfileCityCountry(own || {});
  const normalizeCountry = value => String(value || '').normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\u0600-\u06ff]+/gi, ' ').trim().toLocaleLowerCase();
  const countryLocales = ['en', 'ar', 'ms', 'id'];
  const countryNameForCode = (code, locale = 'en') => {
    const value = String(code || '').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(value)) return '';
    try { return new Intl.DisplayNames([locale], {type:'region', fallback:'code'}).of(value) || ''; }
    catch (_) { return ''; }
  };
  const countryCodeForName = name => {
    const value = String(name || '').trim();
    if (/^[A-Za-z]{2}$/.test(value)) return value.toUpperCase();
    if (!value) return '';
    const wanted = normalizeCountry(value);
    for (const locale of countryLocales) {
      try {
        const names = new Intl.DisplayNames([locale], {type:'region', fallback:'code'});
        for (let first=65; first<=90; first++) for (let second=65; second<=90; second++) {
          const code = String.fromCharCode(first,second);
          const label = names.of(code);
          if (label && label.toUpperCase() !== code && normalizeCountry(label) === wanted) return code;
        }
      } catch (_) {}
    }
    const legacyAliases = {
      algeria:'DZ', 'الجزائر':'DZ', 'الجزاير':'DZ', 'الجمهورية الجزائرية':'DZ',
      'czech republic':'CZ', 'ivory coast':'CI', 'cote d ivoire':'CI',
      swaziland:'SZ', eswatini:'SZ', turkiye:'TR', turkey:'TR',
      'republic of korea':'KR', 'south korea':'KR', 'north korea':'KP',
      russia:'RU', 'russian federation':'RU', iran:'IR', 'viet nam':'VN'
    };
    return legacyAliases[wanted] || '';
  };
  const countryAliasesForCode = code => {
    const value = String(code || '').trim().toUpperCase();
    const aliases = new Set();
    if (!/^[A-Z]{2}$/.test(value)) return [];
    aliases.add(value.toLowerCase());
    for (const locale of countryLocales) {
      const label = countryNameForCode(value, locale);
      if (label) aliases.add(String(label).trim().toLocaleLowerCase());
    }
    const legacy = {
      DZ:['algeria','الجزائر','الجزاير','الجمهورية الجزائرية'],
      CZ:['czech republic'], CI:['ivory coast',"côte d'ivoire",'cote d ivoire'],
      SZ:['swaziland'], TR:['turkey','türkiye'], KR:['south korea','republic of korea'],
      KP:['north korea'], RU:['russia','russian federation'], IR:['iran'], VN:['viet nam']
    };
    for (const label of legacy[value] || []) aliases.add(label.toLocaleLowerCase());
    return Array.from(aliases);
  };
  const requestedCountryCode = String(req.query.countryCode || req.query.travelCountryCode || '').trim().toUpperCase();
  const targetCountryCode = /^[A-Z]{2}$/.test(requestedCountryCode)
    ? requestedCountryCode
    : (ownLocation.countryCode || countryCodeForName(ownLocation.country));
  const targetCountryName = countryNameForCode(targetCountryCode, 'en') || ownLocation.country;
  const targetCountryAliases = countryAliasesForCode(targetCountryCode);
  let ownCityCoords = null;
  if (own) {
    try { ownCityCoords = await azulEnsureCityCoordinates(own); }
    catch (error) { console.warn('AZUL own registered-city coordinates unavailable:', error?.message || error); }
  }

  // Filter by country and opposite gender in SQL BEFORE LIMIT. The previous
  // implementation fetched a small mixed-country pool and filtered it on-device,
  // which could return an empty Marriage page even when matching members existed.
  const result = await pool.query(
    `SELECT u.id,u.full_name,u.age,u.gender,u.country,p.bio,p.avatar_url,p.city,p.verified,
       p.city_latitude,p.city_longitude,p.city_location_key,p.updated_at,
       COALESCE(
         us.settings->'onboardingProfile',
         us.settings->'onboarding_profile',
         us.settings->'registration',
         us.settings->'onboarding',
         us.settings->'profile'->'onboardingProfile',
         us.settings->'profile',
         '{}'::jsonb
       ) AS onboarding_profile,
       COALESCE(photo_data.photos, '[]'::jsonb) AS photos
     FROM users u
     JOIN profiles p ON p.user_id=u.id
     LEFT JOIN user_settings us ON us.user_id=u.id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(jsonb_build_object('url',pp.public_url,'position',pp.position)
                        ORDER BY pp.position,pp.created_at) AS photos
       FROM profile_photos pp WHERE pp.user_id=u.id
     ) photo_data ON TRUE
     WHERE u.status='active' AND u.id<>$1 AND p.visibility='public' AND p.account_state='active'
       AND lower(trim(u.gender)) = lower($2)
       AND (
         upper(trim(COALESCE(u.country,'')))=$3
         OR lower(trim(COALESCE(u.country,''))) = ANY($5::text[])
         OR upper(trim(COALESCE(
             us.settings->'onboardingProfile'->>'countryCode',
             us.settings->'onboarding_profile'->>'countryCode',
             us.settings->'registration'->>'countryCode',
             us.settings->'onboarding'->>'countryCode',
             us.settings->'profile'->>'countryCode','')))= $3
         OR lower(trim(COALESCE(
             us.settings->'onboardingProfile'->>'countryName',
             us.settings->'onboardingProfile'->>'country',
             us.settings->'onboarding_profile'->>'countryName',
             us.settings->'onboarding_profile'->>'country',
             us.settings->'registration'->>'country',
             us.settings->'onboarding'->>'country',
             us.settings->'profile'->>'country',''))) = ANY($5::text[])
       )
     ORDER BY p.updated_at DESC
     LIMIT $6`,
    [req.user.id, String(own?.gender || '').toLowerCase() === 'female' ? 'male' : (String(own?.gender || '').toLowerCase() === 'male' ? 'female' : '__NO_GENDER__'),
      targetCountryCode || '__NO_COUNTRY__', targetCountryName || '__NO_COUNTRY__', targetCountryAliases, limit]
  );

  const withDistances = await Promise.all(result.rows.map(async profile => {
    let cityCoords = null;
    try { cityCoords = await azulEnsureCityCoordinates(profile); }
    catch (error) { console.warn('AZUL member city coordinates unavailable:', profile.id, error?.message || error); }
    const distanceKm = ownCityCoords && cityCoords
      ? azulCityDistanceKm(ownCityCoords, cityCoords) : null;
    const location = azulProfileCityCountry(profile);
    const profileCountryCode = location.countryCode || countryCodeForName(location.country) ||
      (targetCountryCode && normalizeCountry(location.country) === normalizeCountry(targetCountryName) ? targetCountryCode : '');
    return {
      ...profile,
      country_code: profileCountryCode,
      country_name: location.country,
      city_latitude: cityCoords?.latitude ?? null,
      city_longitude: cityCoords?.longitude ?? null,
      distance_km: Number.isFinite(distanceKm) ? Math.round(distanceKm * 10) / 10 : null
    };
  }));

  const filtered = withDistances
    .filter(profile => radiusKm === 0 || (profile.distance_km !== null && profile.distance_km <= radiusKm))
    .sort((a, b) => {
      if (a.distance_km === null && b.distance_km === null) return 0;
      if (a.distance_km === null) return 1;
      if (b.distance_km === null) return -1;
      return a.distance_km - b.distance_km;
    });

  res.json({
    profiles: filtered,
    countryCode: targetCountryCode,
    country: targetCountryName,
    locationEnabled: !!ownCityCoords,
    locationSource: 'registration_city',
    radiusKm
  });
}));

app.patch('/api/me/location', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_LOCATION' });
  const { latitude, longitude } = parsed.data;
  const result = await pool.query(
    `UPDATE profiles SET latitude=$2,longitude=$3,location_source='device_gps',
       location_updated_at=now(),updated_at=now()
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
  // Accept the current app's camelCase payload and common legacy aliases.
  // Normalize values before validation so Android WebView string values do not
  // cause a false INVALID_INPUT response.
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  // Partial profile edits are valid: fill omitted core fields from the current
  // database record instead of rejecting an otherwise valid bio/preferences save.
  const currentResult = await pool.query(
    'SELECT full_name, age, gender, country FROM users WHERE id=$1', [req.user.id]
  );
  const currentUser = currentResult.rows[0] || {};
  const fullName = String(body.fullName ?? body.name ?? currentUser.full_name ?? '').trim();
  const ageRaw = body.age ?? currentUser.age;
  const age = Number(ageRaw);
  const genderRaw = String(body.gender ?? currentUser.gender ?? '').trim().toLowerCase();
  const gender = ['female', 'أنثى', 'انثى', 'woman'].includes(genderRaw) ? 'female' :
                 ['male', 'ذكر', 'رجل', 'man'].includes(genderRaw) ? 'male' : '';
  const country = String(body.country ?? body.city ?? body.location ?? currentUser.country ?? '').trim();
  const bioValue = body.bio ?? body.about ?? body.marriageBio ?? body.introduction;
  const bio = bioValue == null ? null : String(bioValue).trim();
  const onboardingProfile = body.onboardingProfile;
  if (onboardingProfile !== undefined &&
      (!onboardingProfile || typeof onboardingProfile !== 'object' || Array.isArray(onboardingProfile))) {
    return res.status(400).json({ error: 'INVALID_ONBOARDING_PROFILE' });
  }

  const errors = {};
  if (fullName.length < 2 || fullName.length > 80) errors.fullName = ['يجب أن يتكون الاسم من 2 إلى 80 حرفاً'];
  if (!Number.isInteger(age) || age < 18 || age > 100) errors.age = ['العمر يجب أن يكون بين 18 و100'];
  if (!gender) errors.gender = ['قيمة الجنس غير صحيحة'];
  if (country.length < 2 || country.length > 80) errors.country = ['يرجى اختيار بلد صحيح'];
  if (bio !== null && bio.length > 500) errors.bio = ['النبذة لا يجب أن تتجاوز 500 حرف'];
  if (Object.keys(errors).length) return res.status(400).json({ error: 'INVALID_INPUT', details: { fieldErrors: errors } });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const userResult = await client.query(
      `UPDATE users
         SET full_name=$2, age=$3, gender=$4, country=$5
       WHERE id=$1
       RETURNING id,full_name,age,gender,country`,
      [req.user.id, fullName, age, gender, country]
    );
    if (!userResult.rowCount) throw new Error('USER_NOT_FOUND');
    const profileResult = await client.query(
      `INSERT INTO profiles(user_id,bio,city)
       VALUES($1,$2,$3)
       ON CONFLICT(user_id) DO UPDATE SET
         bio=COALESCE(EXCLUDED.bio,profiles.bio),
         city=COALESCE(EXCLUDED.city,profiles.city),
         updated_at=now()
       RETURNING user_id,bio,city,avatar_url,verified`,
      [req.user.id, bio, country]
    );
    if (onboardingProfile) {
      // Merge only supplied onboarding fields, preserving unrelated settings and
      // existing verification/gallery metadata without a client-side read-before-write.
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
       AND u.status='active'
       AND p.visibility='public'
       AND p.account_state='active'
     ORDER BY l.created_at DESC
     LIMIT 100`,
    [req.user.id]
  );
  res.json({ likes: result.rows });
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
  const parsed = z.object({ partnerId: z.string().uuid() }).safeParse(req.body);
  if (!parsed.success || parsed.data.partnerId === req.user.id) return res.status(400).json({ error: 'INVALID_INPUT' });
  const ids = [req.user.id, parsed.data.partnerId].sort();
  const mutual = await pool.query('SELECT 1 FROM matches WHERE user_a=$1 AND user_b=$2', ids);
  if (!mutual.rowCount) return res.status(403).json({ error: 'MUTUAL_MATCH_REQUIRED' });
  const created = await pool.query('INSERT INTO chats(user_a,user_b) VALUES($1,$2) ON CONFLICT(user_a,user_b) DO UPDATE SET user_a=EXCLUDED.user_a RETURNING id,user_a,user_b,created_at', ids);
  res.status(201).json({ chat: created.rows[0] });
}));

// Unmatch a partner and remove only the relationship data shared by these two users.
// Deleting the chat cascades its messages; all operations commit atomically.
app.delete('/api/chats/partner/:partnerId', auth, asyncRoute(async (req, res) => {
  const partnerId = req.params.partnerId;
  if (!z.string().uuid().safeParse(partnerId).success || partnerId === req.user.id)
    return res.status(400).json({ error: 'INVALID_PARTNER_ID' });

  const ids = [req.user.id, partnerId].sort();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const chatResult = await client.query(
      'DELETE FROM chats WHERE user_a=$1 AND user_b=$2 RETURNING id',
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
    const complimentResult = await client.query(
      "DELETE FROM profile_actions WHERE action='compliment' AND ((actor_id=$1 AND target_id=$2) OR (actor_id=$2 AND target_id=$1))",
      [req.user.id, partnerId]
    );

    await client.query('COMMIT');
    res.json({
      unmatched: true,
      chatDeleted: chatResult.rowCount > 0,
      matchDeleted: matchResult.rowCount > 0,
      relationshipLikesDeleted: likesResult.rowCount,
      relatedComplimentsDeleted: complimentResult.rowCount
    });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/community/posts', auth, asyncRoute(async (req, res) => {
  const category = typeof req.query.category === 'string' ? req.query.category : null;
  const result = await pool.query(
    `SELECT p.id,p.author_id,u.full_name AS author,pr.avatar_url AS avatar,p.body,p.category,p.created_at,
      (SELECT count(*)::int FROM post_likes l WHERE l.post_id=p.id) AS likes_count,
      EXISTS(SELECT 1 FROM post_likes l WHERE l.post_id=p.id AND l.user_id=$1) AS liked_by_me,
      (SELECT count(*)::int FROM post_comments c WHERE c.post_id=p.id) AS comments_count,
      COALESCE((SELECT json_agg(json_build_object('id',c.id,'body',c.body,'author',cu.full_name,'created_at',c.created_at) ORDER BY c.created_at ASC)
        FROM post_comments c JOIN users cu ON cu.id=c.user_id WHERE c.post_id=p.id),'[]'::json) AS comments,
      CASE WHEN cp.post_id IS NULL THEN NULL ELSE json_build_object(
        'totalVotes',(SELECT count(*)::int FROM community_poll_votes v WHERE v.post_id=p.id),
        'options',(SELECT COALESCE(json_agg(json_build_object('id',o.id,'label',o.label,'votes',(SELECT count(*)::int FROM community_poll_votes v WHERE v.option_id=o.id)) ORDER BY o.position),'[]'::json) FROM community_poll_options o WHERE o.poll_post_id=p.id)
      ) END AS poll,
      (SELECT v.option_id FROM community_poll_votes v WHERE v.post_id=p.id AND v.user_id=$1) AS my_vote
     FROM community_posts p JOIN users u ON u.id=p.author_id
     LEFT JOIN profiles pr ON pr.user_id=p.author_id
     LEFT JOIN community_polls cp ON cp.post_id=p.id
     WHERE ($2::varchar IS NULL OR p.category=$2)
     ORDER BY p.created_at DESC LIMIT 50`, [req.user.id, category]);
  res.json({ posts: result.rows });
}));

app.post('/api/community/posts', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ body:z.string().trim().min(1).max(3000), category:z.string().trim().max(40).optional().default('نقاش الزواج'), pollOptions:z.array(z.string().trim().min(1).max(160)).max(3).optional().default([]) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error:'INVALID_INPUT' });
  const {body,category,pollOptions}=parsed.data; const isPoll=category==='استطلاع رأي';
  if (isPoll && pollOptions.length<2) return res.status(400).json({error:'POLL_NEEDS_TWO_OPTIONS'});
  if (!isPoll && pollOptions.length) return res.status(400).json({error:'POLL_CATEGORY_REQUIRED'});
  if (new Set(pollOptions.map(x=>x.replace(/\\s+/g,' ').toLocaleLowerCase())).size!==pollOptions.length) return res.status(400).json({error:'DUPLICATE_POLL_OPTIONS'});
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    const created=await client.query('INSERT INTO community_posts(author_id,body,category) VALUES($1,$2,$3) RETURNING id,author_id,body,category,created_at',[req.user.id,body,category]);
    if(isPoll){const postId=created.rows[0].id; await client.query('INSERT INTO community_polls(post_id) VALUES($1)',[postId]); for(let i=0;i<pollOptions.length;i++) await client.query('INSERT INTO community_poll_options(poll_post_id,label,position) VALUES($1,$2,$3)',[postId,pollOptions[i],i]);}
    await client.query('COMMIT'); res.status(201).json({post:created.rows[0]});
  } catch(error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
}));

app.post('/api/community/posts/:postId/vote', auth, asyncRoute(async (req,res)=>{
  const parsed=z.object({optionId:z.string().uuid()}).safeParse(req.body); if(!parsed.success)return res.status(400).json({error:'INVALID_INPUT'});
  const option=await pool.query('SELECT 1 FROM community_poll_options WHERE id=$1 AND poll_post_id=$2',[parsed.data.optionId,req.params.postId]);
  if(!option.rowCount)return res.status(400).json({error:'INVALID_POLL_OPTION'});
  await pool.query('INSERT INTO community_poll_votes(post_id,option_id,user_id) VALUES($1,$2,$3) ON CONFLICT(post_id,user_id) DO UPDATE SET option_id=EXCLUDED.option_id,created_at=now()',[req.params.postId,parsed.data.optionId,req.user.id]);
  res.json({success:true});
}));
app.get('/api/community/progress', auth, asyncRoute(async (req,res)=>{
  const result=await pool.query('SELECT count(*)::int AS "likedPosts" FROM post_likes WHERE user_id=$1',[req.user.id]);
  res.json({likedPosts:result.rows[0]?.likedPosts||0});
}));

app.post('/api/community/posts/:postId/like', auth, asyncRoute(async (req,res)=>{
  const exists=await pool.query('SELECT 1 FROM community_posts WHERE id=$1',[req.params.postId]);
  if(!exists.rowCount)return res.status(404).json({error:'POST_NOT_FOUND'});
  const result=await pool.query(
    `WITH removed AS (DELETE FROM post_likes WHERE post_id=$1 AND user_id=$2 RETURNING post_id)
     INSERT INTO post_likes(post_id,user_id)
     SELECT $1,$2 WHERE NOT EXISTS(SELECT 1 FROM removed)
     ON CONFLICT(post_id,user_id) DO NOTHING
     RETURNING post_id`,[req.params.postId,req.user.id]);
  const liked=!!result.rowCount;
  res.json({liked});
}));

app.post('/api/community/posts/:postId/comments', auth, asyncRoute(async (req,res)=>{
  const parsed=z.object({body:z.string().trim().min(1).max(1000)}).safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:'INVALID_INPUT'});
  const result=await pool.query(
    `INSERT INTO post_comments(post_id,user_id,body)
     SELECT p.id,$2,$3 FROM community_posts p WHERE p.id=$1
     RETURNING id,post_id,user_id,body,created_at`,[req.params.postId,req.user.id,parsed.data.body]);
  if(!result.rowCount)return res.status(404).json({error:'POST_NOT_FOUND'});
  res.status(201).json({comment:result.rows[0]});
}));

app.get('/api/chats', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT c.id,c.created_at,
      CASE WHEN c.user_a=$1 THEN c.user_b ELSE c.user_a END AS partner_id,
      (SELECT body FROM messages m WHERE m.chat_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS last_message,
     FROM chats c WHERE c.user_a=$1 OR c.user_b=$1 ORDER BY c.created_at DESC`, [req.user.id]);
  res.json({ chats: result.rows });
}));

app.get('/api/chats/:chatId/messages', auth, asyncRoute(async (req, res) => {
  const member = await pool.query('SELECT 1 FROM chats WHERE id=$1 AND (user_a=$2 OR user_b=$2)', [req.params.chatId, req.user.id]);
  if (!member.rowCount) return res.status(404).json({ error: 'CHAT_NOT_FOUND' });
  const result = await pool.query('SELECT id,sender_id,body,created_at FROM messages WHERE chat_id=$1 ORDER BY created_at ASC LIMIT 200', [req.params.chatId]);
  res.json({ messages: result.rows });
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

// Cloud-persisted onboarding settings. The client merges onboardingProfile into
// the existing JSON object before PUT, so unrelated settings remain intact.
app.get('/api/me/settings', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    'SELECT settings FROM user_settings WHERE user_id=$1', [req.user.id]
  );
  res.json({ settings: result.rows[0]?.settings || {} });
}));

app.put('/api/me/settings', auth, asyncRoute(async (req, res) => {
  const parsed = z.object({ settings: z.record(z.string(), z.unknown()) }).strict().safeParse(req.body);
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

// List the signed-in user's public profile photos.
app.get('/api/me/photos', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id, public_url AS url, position, is_primary AS "isPrimary",
            content_type AS "contentType", byte_size AS "byteSize", created_at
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

  // Profile photos are public in the app. Apply the ACL with server credentials,
  // not from the customer's phone. Verification selfies remain private.
  await spaces.send(new PutObjectAclCommand({
    Bucket: process.env.SPACES_BUCKET,
    Key: parsed.data.key,
    ACL: 'public-read'
  }));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [req.user.id]);
    const count = await client.query(
      'SELECT count(*)::int AS n FROM profile_photos WHERE user_id=$1', [req.user.id]
    );
    if (count.rows[0].n >= PHOTO_MAX_COUNT) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'PHOTO_LIMIT_REACHED', maxPhotos: PHOTO_MAX_COUNT });
    }
    const position = count.rows[0].n;
    const isPrimary = position === 0;
    if (isPrimary) await client.query(
      'UPDATE profile_photos SET is_primary=false WHERE user_id=$1', [req.user.id]
    );
    const publicUrl = `${cdnBase()}/${parsed.data.key}`;
    const inserted = await client.query(
      `INSERT INTO profile_photos
         (user_id, object_key, public_url, content_type, byte_size, position, is_primary)
       VALUES($1,$2,$3,$4,$5,$6,$7)
       RETURNING id, public_url AS url, position, is_primary AS "isPrimary"`,
      [req.user.id, parsed.data.key, publicUrl, head.ContentType, head.ContentLength, position, isPrimary]
    );
    if (isPrimary) await client.query(
      'UPDATE profiles SET avatar_url=$2, updated_at=now() WHERE user_id=$1',
      [req.user.id, publicUrl]
    );
    await client.query('COMMIT');
    res.status(201).json({ photo: inserted.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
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
      'SELECT id, object_key, is_primary FROM profile_photos WHERE id=$1 AND user_id=$2 FOR UPDATE',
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
    try { await spaces.send(new DeleteObjectCommand({ Bucket: process.env.SPACES_BUCKET, Key: removed.object_key })); }
    catch (error) { console.error('AZUL photo object cleanup failed:', error); }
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
  .then(() => {
    app.listen(port, () => {
      console.log(`AZUL API listening on ${port}`);
      repairExistingProfilePhotoPermissions().catch(error =>
        console.error('Profile photo permission repair failed:', error.message)
      );
    });
  })
  .catch(error => { console.error('AZUL database initialization failed:', error); process.exit(1); });
