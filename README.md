# Lumina FieldForce

Expo SDK 58 / React Native Android field-force app with attendance, geofencing, shift tracking, visits/navigation, admin route history and Account & Access. Express/MySQL provides the backend.

See [the current reliability audit](docs/FIELD_FORCE_AUDIT_2026-12-01.md) for verified changes, device observations and outstanding release work. Automated checks do not certify production or background Android behavior.

## Run

This project uses Expo SDK 58. Use Node 22.13 or newer in the Node 22 line (`.nvmrc` selects Node 22). Install with `npm install`, then configure `.env` using `.env.example` and your attendance backend/database settings.

```text
npm run server:dev
npm run start:expo
```

Run those commands in separate terminals. A physical device needs an API address it can reach. Existing `.env` connection values are preserved; copying or editing this project does not create a new database or deploy the backend.

## Render deployment

Connect the existing service to this repository's `main` branch. Use `npm ci && npm run build` as the build command and `npm start` as the start command, with Node 22. Keep database credentials and `JWT_SECRET` in the Render environment settings; `.env` is intentionally excluded from Git. No database reset is needed for this update.

After deploying, `/api/health` reports `edition: "attendance-geofencing"` and the deployed Render commit. The phone app's `EXPO_PUBLIC_API_URL` must point to the service's HTTPS URL. Pushing backend changes does not replace an APK already installed on a phone.

## Verify

```text
npm run typecheck
npm run test:attendance
npm run server:build
```

Tests use an in-memory backend and cover geofence enforcement, GPS/identity evidence, duplicate check-ins, checkout, and removal of feature endpoints.

SDK and native permission changes require a new Android/iOS build. Verify GPS, biometric prompts, and the office map on a device before distributing a new APK.

## Attendance reliability and background operation

Attendance success is returned after the database write succeeds. Requests for one employee are serialized across server instances using a MySQL connection-scoped lock, and a repeated request ID returns its saved record. The UI reads confirmed server status and preserves the last confirmed view with an error when refresh fails. Admin updates use WebSocket events plus a 30-second fallback while visible. Roster reads are cached for two minutes; monthly attendance is fetched in one date-range query. Successful actions do not upload the full attendance history.

GPS evidence requires fresh, distinct samples, positive accuracy, no mock-location flag and stable positions. Check-in requires the accuracy circle to fit inside the office radius; an uncertain boundary is not treated as definitely inside. Checkout timestamps remain actual server timestamps across overnight shifts.

For locked-phone auto-checkout, install a new native development/release build, check in, then use **Account & Access ? Enable background auto-checkout** and grant Always / Allow all the time location. Expo Go is not supported. Only the active office is registered. An OS exit event triggers fresh GPS verification; the server checks the active session, device and distance beyond the office boundary. A pending exit can be retried on the next event or app resume. Network loss, disabled GPS, permission denial, Android force-stop and OS/vendor background restrictions can delay or prevent automatic checkout. It is not an exact-time guarantee, and no successful offline checkout is fabricated.

Before production distribution, verify on real Android/iOS devices: locked-screen exits, battery restrictions, permission denial/revocation, weak GPS near the boundary, interrupted network, midnight shifts and employee-to-admin updates. Automated tests do not emulate OS geofence delivery or production database concurrency.
