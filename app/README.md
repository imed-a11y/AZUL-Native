# AZUL Android package (original HTML in standalone Android app)

This package wraps the supplied AZUL HTML app in an Android APK using Android WebView. It does **not** replace the original interface with a new Compose mockup.

## What is preserved
- The supplied `AZUL-pro-auth-greek-couple-v2 (1).html` is copied unchanged to `android/app/src/main/assets/index.html`.
- The app opens that HTML inside its own Android window, without showing Google Chrome's address bar or browser UI.
- JavaScript and DOM storage are enabled so the existing page scripts and localStorage can run.
- External HTTPS resources (fonts, icons, sample photos, and the page's online translation request) need an internet connection.
- Image selection from the device is supported. Microphone/camera web permissions are requested if the page asks for them.
- Android Back navigates within the web page when possible.

## Important functional limitation
This preserves the supplied HTML's current behavior; it does not invent a server. Any demo/sample profiles, local-only state, or features that require a real API/backend remain as they are in the source HTML. This package does not add real multi-user accounts, server chat, push notifications, or cloud photo storage.

## Build APK with GitHub Actions
The repository workflow can unzip `AZUL-Native-Starter.zip` and run:

```bash
gradle :android:app:assembleDebug
```

The APK output is:

`android/app/build/outputs/apk/debug/app-debug.apk`

The debug APK is for testing, not Play Store release signing.

## App identity
- Application ID: `com.azul.app`
- Version: `1.0.0`
- Minimum Android: API 26 (Android 8.0)

Launcher icon uses the exact supplied purple rounded-square artwork as a single bitmap; white heart and rays remain opaque. Adaptive foreground scaling is disabled.


## Distance-based partner discovery

The native WebView now requests location permission only after the user taps **تفعيل موقعي**.
The advanced discovery filters include a radius selector (5–500 km), and profile cards calculate
and display the distance only when both the current user's GPS coordinates and the other
profile's coordinates are available. The app does not infer distance from city names or use
the old demo distance labels.

### Backend location API

Run the updated `backend/db/schema.sql` against the PostgreSQL database (it includes safe
`ALTER TABLE ... ADD COLUMN IF NOT EXISTS` statements for existing installations).

- `PATCH /api/me/location` (authenticated): JSON `{ "latitude": 0, "longitude": 0 }`
- `DELETE /api/me/location` (authenticated): removes the user's saved coordinates.
- `GET /api/profiles?radiusKm=50` (authenticated): returns public profiles ordered by
  `distance_km` when the requesting user has shared a location. The radius is optional;
  `0` means no radius limit. Profiles without coordinates are not included when a radius
  is applied.

Coordinates are private profile data and are not returned as a street address. Ask for
location permission in context, allow users to revoke it, and do not expose exact coordinates
in the client-facing profile UI. The API returns `distance_km`; do not expose another user's
raw coordinates in the UI.


## Cloud-first backend (deployment required)

This revision removes persistent localStorage writes for the main application state. Profile/account state is held in memory; the session token is held in sessionStorage and is cleared when the WebView session ends. The language preference and online translation cache remain local preferences/cache.

The registration and login forms now call the API and the API validates email/password (minimum 10 characters). The API also includes account lifecycle actions, pass/compliment persistence, and presigned DigitalOcean Spaces image-upload URL support. The demo profile seeding call is disabled.

### Required before app testing
1. Create a PostgreSQL database for AZUL and run `backend/db/schema.sql`.
2. Configure `backend/.env` from `.env.example` with DATABASE_URL, a random JWT_SECRET (32+ chars), NODE_ENV=production, CORS_ORIGINS, and Spaces credentials.
3. Deploy the Node API behind HTTPS and set `window.AZUL_API_BASE` in `android/app/src/main/assets/index.html` to its real HTTPS URL. Do not use the Droplet IP over plain HTTP in the Android app.
4. Build and test registration/login and `/health`.

### Current integration boundary
This is a cloud-first foundation, not yet a complete migration of every feature. Explore cards/actions, full profile editing, feed, chat media/voice, notifications, and every settings control still need individual API wiring. Until those are wired, do not treat local demo UI actions as server-saved user data. The image upload API is present but the current photo-picker handler still needs to call it before uploaded photos become cloud-only.
