# Field-force reliability audit — 1 December 2026

Status: **in progress; not release-ready or production-verified**. Work is confined to D:\Enterprise-Suite-Pro. No push, deployment, production database change, APK installation, data clearing, permission change, force-stop, or reboot performed.

Latest continuation: **Stage 34 (3 December 2026)** makes batch acknowledgements strict/atomic, isolates current shift receipts and retains bounded local point-upload evidence with an employee view. **111 specific source fixes; 27 source-covered / 13 open broad items out of 40.** Use the [progress ledger](FIELD_FORCE_PROGRESS.md) and [specific fix ledger](FIELD_FORCE_FIX_LEDGER.md) for current status. Earlier stage snapshots are historical; none establishes production readiness.

## Repository and baseline

- Verified Git root D:/Enterprise-Suite-Pro; branch main; starting commit d1303b55ba54df076ea1115aa6f1cfeedf9c63aa.
- Original user edits: EmployeeAccessPanel, attendance-api, tracking-policy.routes, users.routes, employee-access tests, tracking-policy tests. Original deletion server/services/hgvh remains untouched.
- Original binary diff, file hashes, status and command results are preserved locally under .audit/2026-12-01 (ignored artifact directory).
- No AGENTS.md found in repository (including hidden search) or D:\AGENTS.md.
- Installed versions: Node 22.23.1, npm 10.9.8, Expo 58.0.21, React 19.3.0, React Native 0.88.1, Router 58.0.28, Location 58.0.20, TaskManager 58.0.12, SQLite 58.0.14, Express 5.2.1, mysql2 3.18.2, TypeScript 6.0.3.
- Baseline: 49/49 tests; typecheck passed; server bundle 453.4 KiB; Android Hermes export passed (about 5.7 MB).
- Original whole-tree lint inspected generated bundles and reported 18,194 errors. Excluding generated outputs exposed 19 actual source errors. Source errors were addressed rather than disabling rules.
- README was stale (SDK 57 and claims that tracking/visits were removed).

## Verified architecture

```mermaid
flowchart TD
    Attendance[Fresh attendance GPS + identity evidence] --> CheckIn[Server check-in transaction]
    Preflight[Admin tracking policy + permission preflight] --> Attendance
    CheckIn --> Start[Tracker startup / registration confirmation]
    Start --> Native[Expo Location foreground service + TaskManager]
    Native --> Callback[Global background task / foreground fallback]
    Callback --> Capture[Serialized capture: validation + adaptive retention]
    Capture --> SQLite[SQLite WAL transaction: point + sequence]
    Capture --> Diagnostics[Bounded coordinate-free capture counters]
    SQLite --> Outbox[Account-scoped ordered outbox]
    Outbox --> Upload[Authenticated batch + retries]
    Upload --> Validate[Server ownership / workspace / point validation]
    Validate --> MySQL[MySQL point transaction + acknowledgements]
    MySQL --> Daily[Roster / daily / calendar APIs]
    Daily --> Map[Admin request ownership gate + segmented map]
    Native --> Heartbeat[Separate health heartbeat]
    Heartbeat --> Daily
    Native --> Geofence[Attendance exit verification]
    Geofence --> Checkout[Idempotent checkout + source / audit]
    Checkout --> Stop[Tracker stop / final fix / queue drain]
    Visit[Visit navigation watch + arrival evidence] --> Native
    Scheduler[Workspace shift server scheduler] --> Reminder[Employee push + local reminder backup]
```

Task registration is imported at module scope by app/_layout.tsx. Attendance lifecycle is role-independent and does not require a visit. The geofence module suspends its duplicate location watch when the field tracker owns capture. Attendance action verification remains a fresh GPS check. JavaScript timers are opportunistic work, not background execution guarantees.

## Defect register and implemented changes

| ID | Priority / confidence | Reproduction and evidence | Change / verification |
|---|---|---|---|
| A1 | P0 confirmed | Edit workspace for B, save/refresh A: EmployeeAccessPanel.load overwrote B's draft; untouched roles did not rehydrate | Explicit drafts, server-derived untouched fields, verified-row-only clearing, visible unsaved/saved/error states; draft tests |
| A2 | P0 confirmed | Approved request-only user with no workspace disappears from all-company roster | Admin all-company roster retains unassigned approved users; HTTP test failed before fix, passes after |
| A3 | P0 confirmed | Stale account ID resolves to caller after initial self-update check | Recheck canonical identity before mutations; failing-before/passing-after HTTP regression |
| T1 | P0 confirmed | Offline A queue, sign in as B in same workspace: unscoped sync selects A and uses B token | Scope queue reads, strict per-user token lookup, expected owner validation, sign-out stop; actual orchestration adapter tests |
| T2 | P0 confirmed | Revoke background/precise permission then Retry: restore returned successfully and UI cleared error | Reject unavailable permissions/services; confirm native registration; retain valid check-in/session for retry; failure/retry tests |
| T3 | P0 confirmed | Empty successful upload poll advanced apparent sync health | Acknowledgement/upload timestamps updated only on actual response; network success no longer declares native recovery |
| T4 | P0 confirmed | Invalid first timestamp or negative accuracy can bypass filter or poison upload batch | Validate initial timestamp/accuracy, reject malformed/future coordinates/times before queue, nullable optional-field sanitization; filter/counter tests |
| T5 | P0 confirmed | Uniform daily point thinning can lose short sessions/turns and gap endpoints | Display-only geometric simplification preserves session/gap endpoints, turns over 2m and time anchors; soft threshold, no raw evidence deletion; route tests |
| T6 | P0 confirmed | Healthy heartbeat can coexist with runtime permission/error state | Admin status considers runtime errors/state; request gate rejects stale workspace/selection completions; tests |
| T7 | P0 confirmed | RouteMap gap handling previously depended on caller enabling a prop | Split multiple raw segments even outside admin view; preserve Nominatim/Valhalla integrations |
| N1 | P1 confirmed | Logout/account switch while reminder HTTP/native scheduling is pending | Serialized owner/revision lifecycle, cancellation before/after shutdown, authenticated notification intent; adapter tests |
| N2 | P1 confirmed | After-midnight overnight check-in schedules local checkout one day late | Align reminder anchor to server's overnight/early check-in window; overnight regression |
| U1 | P2 confirmed | React purity lint errors in navigation, bottom sheet, admin/map | Render-derived/ref handling corrected; navigation regressions retained |

Existing user work already provided the transactional role/workspace/tracking/auto-checkout save path and stale-ID fallback. These changes extend it. Tests use local mocked adapters/in-memory HTTP servers; they do not certify MySQL transactions or Android lifecycle behavior.

## Diagnostics and gap classification

Current local diagnostics retain one current-session JSON snapshot, without coordinates or credentials: received fixes, native callback count/time, accepted/stored/rejected/coalesced counts, rejection reason/accuracy, last usable fix, write failures. Action GPS fixes do not count as native callbacks. Account setup exposes an expandable diagnostics panel, oldest pending fix, registration, permissions and server acknowledgement.

- A: No observed native callback after startup — inspect callback timestamp alongside actual device service/process state. Process death cannot log its own cause.
- B: Callbacks present but rejected/coalesced — inspect counters/reason/accuracy. Stationary coalescing is separate from interruption.
- C: Durable pending points with increasing oldest age — inspect queue and connectivity.
- D: Upload attempts without acknowledgements — inspect sync error and server rejection. Account mismatch retains original queued data.
- E: Server evidence differs from daily/map output — compare point IDs/counts and segmentation; production query comparison remains pending.

Counters are best-effort when SQLite itself fails. They are not a complete historical telemetry system. Per-user/session historical diagnostics on the admin server, first-point latency and end-to-end correlation remain open. Existing sync-event retention must still be audited. No GPS cadence reduction was made (5-second/8m native requests remain requests, not delivery promises).

## Physical Android log

Initial ADB list was empty; subsequent read-only check found authorized OPPO CPH2823 (CPH2823IN), Android 16/API 36.

| Observation | Result |
|---|---|
| Installed package | com.luminafieldforce |
| Version | 1.0.3, code 11; target SDK 36 |
| APK update | Device reports 20 November 2026 |
| Fine/coarse/background location | Granted; fine/coarse app-op allow |
| Notifications | Granted |
| Location mode / battery saver | 3 (enabled) / 0 (off) |
| Process / location foreground service | None observed |
| Android stopped flag | false (not currently marked force-stopped) |
| Battery | 82%, USB charging, 36.8°C |
| Device idle allowlist | No matching package entry observed; OEM restrictions not fully observable |
| Memory | No app process, so no PSS baseline |
| Recent log inspection | One relevant match in last 2,000 lines; contents withheld; no route/credential dump |

No inference that attendance was active is justified from these observations. Installed APK predates source fixes. App launch was not used to trigger reconciliation against an unidentified live account.

### Device matrix — not yet executed

Check-in to first usable point; known moving/stationary route; screen locked/background/swiped away; process kill separately from force-stop; offline recovery/server outage; GPS off/on; approximate/precise/background permission changes; OEM/battery restrictions; reboot; manual/geofence checkout; admin save/reload; reassignment; full-shift soak. Include non-admin and no-visit test users. Destructive/device setting and APK replacement steps require approval; attendance writes require approved test accounts/workspace.

## Before/after evidence and acceptance targets

| Measure | Before | Current / target |
|---|---|---|
| Automated suite | 49 pass | 89 pass, 0 failed/skipped at current full run |
| Typecheck | Pass | Pass, including final gesture-state fix |
| Server bundle | 453.4 KiB | 456.5 KiB |
| Android JS/Hermes export | Pass; 5,676,709 bytes | Pass; initial after-change bundle 5,698,937 bytes (+22,228); final export also passed |
| Device CPU/memory/battery per hour | Not measured | Requires running test APK and unplugged controlled run |
| Screen/map latency, upload latency | Not measured | Measure p50/p95 with test backend; don't substitute test runner time |
| APK size | Existing arm64 file 41,470,881 bytes | No newly built/installed native APK yet |

Provisional acceptance targets to validate on this device: actionable startup failure on rejected registration; first usable point within 30s under outdoor precise GPS; online pending age below 60s at p95; interrupted status within 2–5 minutes where heartbeat/callback evidence is available; zero cross-account uploads; zero unlabelled joins across >5-minute gaps/session changes; original offline timestamps and IDs retained across retries. These are engineering targets, not Android guarantees. Movement coverage must compare against a known reference route, not point count.

## UX review (source-level, phone validation pending)

- Access rows: selected workspace checks, accessible selected states and 44px controls; Save persists draft set; unsaved/saving/saved/failure states.
- Tracking setup: concise setup checks plus expandable diagnostics; registration explicitly does not prove callbacks or foreground service health.
- Admin: stale requests cannot publish another workspace/employee's data; interrupted/permission/GPS/upload health labels replace misleading LIVE.
- Route map: halt selection derived from current data; gap splitting enforced.
- Existing active-attendance banner and notification checkout intent remain. Different text scales, screenshots and actual taps still need the updated phone build.

## Still open (release blockers / next stages)

1. Build a native test APK with reproducible configuration and review signing: current native release configuration uses the debug keystore. No signing/dependency changes made.
2. With approval, install the reviewed APK; use identified test accounts/workspace. Establish active attendance truth before testing recovery.
3. Production-like isolated MySQL integration: rollback, canonical IDs across account creation, reassignment/multiple workspaces, no-workspace users and concurrent save/checkout. Identity policy migration and legacy email-local-part matching remain risks.
4. Shift storage create/edit/reopen integration and reassignment while an old-workspace shift remains active. Scheduler currently derives shifts from current roster workspace.
5. Shared server/local reminder deduplication and receipt monitoring. Local and push can still both notify. Expo ticket acceptance is not device delivery.
6. End-to-end admin diagnostics, query plans/index use, pagination/truncation (daily 30,000 / calendar 120,000 limits), retention and authorization review beyond tested routes.
7. Profile redundant attendance GPS requests (~15s), empty queue work (~10s), admin polling (~15s), dashboard subscriptions, roster virtualization and startup assets. Do not lower capture frequency to hide costs.
8. EmployeeTrackingScreen appears dead (only definition; default route renders AdminScreen or redirects); removal deferred, future mapping code preserved.
9. Audit auto-close/payroll attribution and production concurrency; no fake midnight checkout added.
10. Complete device matrix and full-shift measurements before release. No claim that reported hours-long gaps are fixed without captured evidence.

## Official platform references checked

- [Expo SDK 58 Location](https://docs.expo.dev/versions/v58.0.0/sdk/location/): foreground/background permission requirements, native builds, task registration and termination limits. Current app uses this API; no migration to experimental/next behavior was assumed.
- [Expo SDK 58 TaskManager](https://docs.expo.dev/versions/v58.0.0/sdk/task-manager/): define tasks globally. Installed native manifest includes boot receiver, but boot recovery still requires device evidence.
- [Android foreground service restrictions](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start): background-start and while-in-use restrictions apply; registration alone is not proof of a running service.
- [Android 15 stopped-state changes](https://developer.android.com/about/versions/15/behavior-changes-all#stopped-state): true force-stop requires user interaction to leave stopped state and cancels pending intents.
- [Expo SDK 58 Notifications](https://docs.expo.dev/versions/v58.0.0/sdk/notifications/): categories/actions and native build requirements.
- [Expo push delivery FAQ](https://docs.expo.dev/push-notifications/faq/): service/provider acceptance does not guarantee receipt on the device.

Required setup is precise location, Allow all the time, device GPS and notification permission; OEM battery/autostart restrictions need user review. Battery exemption alone does not guarantee survival. Continuous GPS and guaranteed push delivery are not promised.

Latest verification: final focused lint for TrackingHealthSetup and VisitNavigationContext passed; final typecheck passed. Post-callback-source tracking regressions: 15/15 passed. Final full-tree lint rerun result is in .audit/2026-12-01/lint-verified.txt. Earlier full-tree output had one now-corrected gesture-state error and 55 warnings.

Final full-tree lint: exit 0, zero errors, 55 warnings. Warnings remain open; no lint rules disabled. Final typecheck: exit 0.

## Stage 2 — tracking health, idle work and simpler primary actions

User direction: continue source-level fixes end to end; do not package or install the app yet. Native release/test packaging and installation are deferred. This is still not a production-ready handoff.

### Implemented and tested

- Background location batches no longer erase a SQLite capture failure just because another fix in the same batch was saved. Successfully stored points still upload; the next clean batch can recover the state. Poor-accuracy diagnostic points alone no longer declare tracking healthy.
- Heartbeat health now rejects mock/invalid/poor fixes and invalid/future timestamps, preserves permission/storage error visibility, and distinguishes stationary evidence from missing evidence. It no longer fabricates a current capture timestamp for invalid data.
- Upload acknowledgements must belong to the requested batch and carry a valid commit timestamp. A mismatched server acknowledgement cannot mark another account's queued point synced.
- Empty outboxes return before network probes, history pruning or health writes, while pending session completions still sync. GPS cadence and the separate heartbeat schedule are unchanged.

Reproduced before fixing: 360 empty sync calls made 360 network-state probes, 360 history-pruning passes and 360 state writes. The regression harness now measures zero of each. Local queue/identity reads remain. This is an operation-count measurement, not measured phone battery savings or an HTTP request count.

Tests: full suite 97/97 passed, no disabled/skipped tests. Includes mixed native batch failure/recovery, degraded fixes, empty queues, pending completion, bad server acknowledgement and heartbeat timestamps. Full-tree lint passed with warnings; final UI-focused lint/typecheck results are recorded in local stage2 logs.

### UI changes (source-level; visual verification pending)

- Attendance now has one primary Check out action beside the active-shift time, using the same availability conditions as the previous main action.
- Check in is a flat button before secondary statistics and office details. Shortened technical/promotional wording; larger checkout target.
- Tracking setup uses a simpler bordered panel, readable check labels and 44px setup controls; technical counters remain expandable.
- Admin employee selection has name search and a virtualized list, with distinct no-match/loading/empty/error states and stable employee/workspace keys. Device frame timings and large-text behavior remain unmeasured.

### Next source stages before packaging

1. Resolve identity policy migration and ambiguous legacy account mappings with integration regressions.
2. Complete workspace-shift persistence/reassignment and reminder deduplication/receipt handling.
3. Audit query truncation, route completeness metadata and index plans against an isolated database.
4. Consolidate dashboard/attendance polling and action GPS work using measured subscriptions; preserve fresh attendance evidence.
5. Continue the same simple visual structure across dashboard, visits, access and setup; verify navigation and accessibility.
6. Only after source/review gates, request approval for native test packaging/installation as appropriate, then execute the device matrix using test accounts. Device evidence remains required for release.

Stage 2 final typecheck passed after correcting FlatList footer typing. Focused changed-source lint: zero errors. No APK/app bundle was built or installed in stage 2, per user instruction.

## Stage 3 — account identity, workspace shifts and reminders

Scope requested: account identity first, then workspace shifts/reminders. No native APK/app bundle was built or installed. Backend bundling only; no backend process, production database mutation, deployment or push. Existing user changes and the deleted server/services/hgvh remain intact.

### Confirmed defects and changes

| Priority | Reproduction / evidence | Fix and affected source | Confidence / verification |
|---|---|---|---|
| P0 | Registration/upsert selected the first email OR login match; equal local parts across different domains could update the wrong account. Both employee roster implementations also inferred identity from the email prefix. | Full normalized email matching in account-identity.ts, users.routes.ts and routes.ts; preserve the matched account login; reject ambiguous matches. | Confirmed code path; helper and access-route regression coverage. Actual SQL/auth creation still needs isolated MySQL integration. |
| P0 | Approved app/request fallback accepted an ID OR email row without verifying they described the same person. | Validate selected app/request email and ID; return 409 before writes on conflict. Resolve approved request to the new app identity on a legitimate full-email match. | HTTP regression: conflicting request email leaves both switches unchanged; valid transition still saves. |
| P0 | Saved policies under request/app IDs were not copied during canonical account creation. | account-policy-migration.ts copies tracking, auto-checkout and workspace decisions in one transaction after upsert; existing canonical decisions win; original rows stay available for audit. | Mocked transaction tests cover OFF values, retry protection, rollback and release. Account creation and policy copy remain separate commits; an error is surfaced and retry can recover. Existing historical transitions need a reviewed backfill/reconciliation plan. |
| P1 | Shared employee source used legacy state/request assignments, omitting directly created accounts and allowing old workspaces to survive Save Access. | workspace-roster.ts reconciles approved app and active canonical accounts against saved access; preserves saved workspace order, excludes removed/deleted workspaces, and rejects conflicting legacy numeric IDs. routes.ts uses it for the employee source consumed by scheduler/policies. | Pure regressions cover direct accounts, reassignment, multiple workspaces, no workspace, inactive accounts and same-prefix different-domain accounts. Real directory/database checks pending. |
| P1 | Scheduler derived only current roster workspaces, potentially losing an open shift after reassignment. | workspace-shift-roster.ts overlays active attendance workspace and identity, including missing-roster open sessions. | Reassignment/overnight and deduplication regressions pass. Query plans and historic identity aliases remain open. |
| P1 | Explicit null/false shift payload bypassed truthy validation and could reset settings. | companies.routes.ts validates property presence; omitted edit still preserves settings. | HTTP create/edit/reopen test with serialized storage adapter; rejects invalid shifts and non-admin writes. This is not real MySQL durability verification. |
| P1 | Scheduler attendance lookup compared exact IDs; canonical check-ins could be missed for a prefixed identity. Recipient aliases were also one-way. | attendance-shifts.ts reads both numeric/prefixed aliases and sends only to that employee's registered devices. Payload carries owner, workspace, event ID, logical shift date and checkout action. | Actual scheduler executed with isolated clock/database/push adapters; no external push sent. |
| P1 | Changing numeric identity representation generated two reminders for the same shift. | Canonical event keys and compatibility lookup/cancellation for legacy aliases. Current-version concurrent schedulers share the existing unique key. | Reproduced before: two sends/events. After: one send/event. Rolling old/new scheduler concurrency still needs integration validation. |
| P1 | Local and server reminders had unrelated identities; aliases could reject valid notification taps/local scheduling. | Shared shift-reminder-key.ts; owner-scoped, serialized presentation gate with bounded 64-key history; alias-aware taps and local schedule checks. | Concurrent duplicate/reload/logout/storage failure and matching-account tests pass. Foreground handler only; native background presentation can still duplicate. |

### Checks and evidence

- Full automated suite: **114 passed, zero failures/skips** in stage3-tests-verified.txt. Timing is test-runner time, not app responsiveness.
- Typecheck/lint final results recorded below after completion. Backend bundle: **466.9 KiB**, successful. No native build or phone installation.
- Added actual scheduler regressions for timing, failed ticket retry, repeated ticks, employee-only recipients, canonical check-in suppression, completed checkout, checkout action and identity-change duplicate prevention.
- Local notifications retain offline backup and logout/in-flight scheduling regression coverage from earlier stages.
- No production records, real push messages or attendance actions were created.
- Existing phone observations in the device log remain baseline only; its installed APK does not contain these changes.

### Behavior and UX

Save Access remains a draft-and-save flow. Ambiguous/mismatched accounts now receive a conflict explaining that the account identity must be refreshed, instead of updating the wrong person or falsely reporting success. Approved unassigned users remain visible for assignment. Saved chips and policy switches are preserved by earlier access changes.

Workspace create/edit still uses the saved server profile and a fresh read to check persistence. Invalid submitted shift values cannot silently disable the schedule. An active old-workspace session uses its original workspace schedule; ordinary future reminders use the assigned workspace order. Existing Asia/Kolkata interpretation is preserved; arbitrary workspace timezones are not implemented.

The notification's Check out action only navigates a matching signed-in account to the existing checkout flow. It does not manufacture a checkout record. No visual phone verification was performed for these source changes.

### Remaining release blockers and next source work

1. Isolated MySQL integration for account creation + policy migration, duplicate/legacy email identities, transaction rollback, table compatibility and simultaneous saves. Add an explicit historical migration/backfill preview before any production change. Password/account provisioning is not one transaction with policy copy.
2. Active-attendance SQL and attendance locks still need a full alias/concurrency audit. The new scheduler day-state reads are alias-aware, but the shared findActiveAttendanceInMySql and active-roster anti-join use exact IDs. Do not claim arbitrary historic identity transitions are fully recovered.
3. Persist Expo ticket IDs and monitor receipts; distinguish ticket acceptance, provider receipt and device observation. Check native closed-app duplicate presentation and stale scheduled local backups after remote workspace/shift changes. Existing scheduler timers run on the server, not as a claim of mobile background execution.
4. Verify workspace readback against actual MySQL and UI hydration across restart/reassignment. Profile roster/active-attendance queries with realistic size and EXPLAIN before adding indexes/migrations.
5. Continue tracking completeness, authorization/query limits, redundant polling and remaining simple UI work from Stage 2. Unmeasured moving-route gaps and device performance remain release blockers.
6. When source gates are ready and APK work is authorized, use approved test accounts/workspace to run the complete physical-device matrix. No APK creation/installation until the user lifts the current restriction.

Platform reference rechecked: [Expo SDK 58 Notifications](https://docs.expo.dev/versions/v58.0.0/sdk/notifications/) describes the notification handler and platform background limits; a handler-based gate cannot guarantee suppression when app JavaScript does not run. [Expo push delivery FAQ](https://docs.expo.dev/push-notifications/faq/) distinguishes provider handoff/receipts from device delivery and documents possible duplicates or nondelivery. Neither continuous GPS nor guaranteed push delivery is claimed.

Stage 3 final verification: full suite 114/114 passed, zero failures/skips; typecheck exit 0; full-tree lint exit 0 with zero errors and 55 warnings; backend bundle passed (466.9 KiB); git diff --check passed. No native APK/app bundle built or installed.

## Stage 4 — historical identity recovery, attendance races, tracking and polling

Scope: continue source fixes in D:/Enterprise-Suite-Pro only. No APK build, app export, installation, device setting change, database mutation, push message, deployment or Git push. Backend bundling is a local compile check. User-owned edits and deletion of server/services/hgvh are preserved.

### Confirmed defects, fixes and evidence

| Priority | Confirmed evidence / reproduction | Implemented change | Verification boundary |
|---|---|---|---|
| P0 | Attendance history and active-session SQL matched exact user IDs; old approved app/request IDs could become invisible after canonical account creation. | identity-recovery.ts resolves current numeric/prefixed IDs, approved app/request IDs and retired numeric IDs with surviving full-email evidence. Attendance today/date/history/active reads use verified alias sets. No historical attendance row is rewritten. | Resolver tests pass for shared ownership, retired numeric IDs, missing evidence, ambiguity, occupied aliases and DB failure. Actual historic production data has not been queried. |
| P0 | Lock regression before fix entered manual and geofence work simultaneously for 51 vs dolibarr_51. | attendance-lock.ts resolves one owner before process/DB locking and carries the verified alias set through AsyncLocalStorage. Failed work releases the next waiter. | Reproduced before; serialized after in actual lock-module test with isolated dependencies. Multi-process MySQL GET_LOCK behavior still needs integration testing. |
| P0 | Workspace-change check-in wrote an approved close before checking the new office geofence; failed replacement insert could leave only the close. | Validate the replacement first, then commit both records using the existing locked DB connection and one transaction. Broadcast only after commit. | HTTP regressions: rejected geofence leaves old shift open; failed second insert rolls back both; successful replacement records reviewable system close and new check-in. Test transaction adapter, not real MySQL. |
| P0 | Retry record IDs contained the former user ID, so a post-transition retry could miss the original success. | Look for the request ID under all verified historical aliases inside the attendance lock. | Retry returns original record with no new write in HTTP regression. |
| P0 | Save Access could close attendance independently of the attendance lock and label that close approved/manual. | Access transaction now shares the canonical attendance lock and borrows its DB connection; attendance lookup uses only verified account aliases, not email/login strings. Cross-alias checkout prevents duplicate close. | Existing Save Access success/failure/rollback tests pass. Real simultaneous access-save/manual/geofence/shift-cutoff tests remain required. |
| P0 | System closes due to workspace changes were indistinguishable from an employee checkout in review/display. | actionSource=workspace_change, eventStatus=auto_closed_needs_review, pending approval, requiresReview and closeReason; HR/admin review gates and attendance display recognize the source. No automatic external payroll sync before review. | Source/HTTP regression; payroll and actual reviewer UI integration still pending. Existing auto-close business trigger retained; no fake midnight checkout added. |
| P1 | Scheduler could keep a false open session when a later checkout used a different historical identity. | Revalidate active candidates against recovered owner, preserve active workspace, pass verified aliases to shift-day reads and legacy reminder event lookup/cancellation. | Scheduler regressions still pass. Query cost increased by identity verification; realistic roster/query-plan profiling remains open. |
| P0 | Tracker restore racing sign-out could finish after sign-out and leave native location registered. | Serialize start/restore/stop/sign-out operations in tracker.ts; internal calls avoid recursive queue waits. | Reproduced registration remaining true before fix, false after; no real native startup/stop timing tested yet. Serialization is within this JS runtime, not a cross-process Android guarantee. |
| P2 | Attendance passive preview requested fresh verified GPS on each visible refresh despite an active tracker. | preview.ts accepts a fresh usable fix from the exact user's active session; rejects other owner/session, stale, mock, poor-accuracy and impossible-jump points. Passive preview never supplies submission-grade evidence. | 240 fresh-preview iterations require zero new GPS acquisitions in harness. Strict check-in/out still invokes fresh multi-sample evidence. Phone CPU/battery savings unmeasured. |
| P2 | Admin route polling continued on mounted hidden/background screens; manual refresh reused a five-minute roster cache. | Visibility/app-state gate, immediate resume refresh, and manual roster-cache bypass. | 240 inactive polling ticks produce zero refresh calls; foreground resume and tick refresh normally. GPS capture cadence unchanged. |

### Updated coordination flow

```mermaid
flowchart LR
  A[Authenticated attendance request] --> I[Read-only verified identity aliases]
  I --> L[One canonical attendance lock]
  B[Admin Save Access] --> L
  C[Shift cutoff scheduler] --> L
  L --> V[Re-read workspace and attendance state]
  V --> T[Validate evidence and commit transition]
  T --> P[Publish committed state]
  D[Tracker start / restore / checkout / sign-out] --> Q[Serialized lifecycle]
  Q --> N[Native registration / stop]
  N --> F[Captured fixes and SQLite]
  F --> U[Queue upload and health]
  F --> R[Fresh passive attendance preview]
  R -. strict submission collects fresh evidence .-> A
```

### Measurements and checks

- Before/after race evidence is saved in .audit/2026-12-01/stage4-identity-before.txt and stage4-tracker-before.txt; corrected focused runs pass.
- Full-suite run during this stage passed 123/123, then one retired-numeric identity regression was added; final verification result recorded below when completed.
- Backend bundle compiled at **475.4 KiB**. This increase is code size, not a measured startup slowdown.
- Full-tree lint after fixes: zero errors, 55 warnings. The initial polling import/ref issues were corrected without disabling rules.
- No new phone tracking, battery, route accuracy, screen latency or notification measurements. Existing APK lacks these source changes.

### Remaining priorities and release boundaries

1. Isolated MySQL integration: verify alias SQL, cross-process locks, transaction rollback, simultaneous Save Access/manual/geofence/shift-cutoff, connection loss, identity changes during an in-flight request, and locked connection release. New identity lookups intentionally fail on DB errors rather than invent ownership; query plans and large-roster cost must be measured.
2. Historical recovery requires surviving approved records with an unambiguous full email. Deleted evidence, changed/reused email, merged identities, multiple old concurrent sessions or conflicting IDs require administrator review. No automatic destructive backfill/rewrite has been run. Existing historical policy recovery/backfill and route/visit identity coverage remain incomplete beyond the attendance/scheduler paths changed here.
3. Native stop failure and separate JS/runtime/background-task races still need deeper audit and device tests. This stage fixes the reproduced pending-start/sign-out ordering, not every Android lifecycle.
4. Tracking APIs still need pagination/truncation completeness metadata, query-plan work, and historical identity review. Dashboard polling and broader simple UI refinements remain open.
5. Confirm workspace-change pending closes in the admin/HR review UI and external payroll integration. They must remain visibly system-generated. No production payroll data was changed.
6. Run source gates first; APK creation and installation remain deferred at the user's request. Later physical-device validation must use approved test accounts/workspace and the full matrix in this report.

Official references rechecked: [Expo SDK 58 Location](https://docs.expo.dev/versions/v58.0.0/sdk/location/) describes permission/native-build requirements and termination limitations. [Android foreground service background-start restrictions](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start) explains background and while-in-use permission restrictions. The lifecycle queue cannot override those OS rules; no continuous GPS guarantee is claimed.

Stage 4 final verification: 124/124 tests passed, zero failures/skips; typecheck exit 0; full-tree lint exit 0 with zero errors and 55 warnings, plus final changed identity-file lint exit 0; backend compile passed at 475.4 KiB; git diff --check passed. No APK built or installed. The application is not yet production-verified.

## Stage 5 — historical policy and route recovery (continued 2 December 2026)

Work stayed in D:/Enterprise-Suite-Pro. No APK/app export, install, deployment, Git push, production database action or phone setting change. Backend compilation only. The existing audit directory remains .audit/2026-12-01 because this is the continuation of that audit.

### Implemented

- **Historical admin policies:** tracking and auto-checkout reads now resolve verified identity aliases. A canonical account's explicit setting wins. If none exists, the latest timestamped historical decision applies; conflicting tied/undated decisions produce an actionable review error. Missing policies retain the existing default-ON behavior. A lookup failure is an error, not an invented ON result.
- **Consistent policy writes/lists:** saving through an old app/request ID targets the verified canonical account, preserving old policy rows. Admin lists project the same effective decision to verified aliases, so the displayed switch and employee policy endpoint agree.
- **Bulk identity lookup:** roster-sized policy lists load canonical users, approved app accounts and approved requests once per request. Indexes are in-memory for that request only; no stale cross-request policy cache. Regression with 500 accounts used three identity queries and produced the expected 1,500 alias entries.
- **Historical routes:** daily/calendar point, attendance and visit-overlay queries use verified aliases and retain workspace predicates. Identity failure returns 503 instead of an honest-looking empty route. Numeric column expressions were replaced by parameterized IN lists; actual query-plan benefit is not yet measured.
- **Route completeness:** daily/calendar limits remain 30,000/120,000 raw points. A one-row lookahead now distinguishes exactly-at-limit results from truncation, with explicit coverage metadata. The map/status panel shows Partial data and labels totals as partial; later omitted points are not presented as a completed travelled route. No increase/decrease to GPS cadence.
- **Calendar CPU work:** points are grouped once by local date before daily summaries. The 120,000-point/30-day regression confirms 120,000 date classifications rather than rescanning the whole point set for every day. Session boundaries and point order remain intact.

### Defect register additions

| Priority | Evidence | Fix | Status |
|---|---|---|---|
| P0 | Old-ID OFF row was invisible to canonical policy lookup, which defaulted to ON. | Verified identity-aware policy resolution, current decision precedence, readback and list projection. | Tested with isolated DB adapter; real MySQL integration pending. |
| P1 | History queries only removed a dolibarr_ prefix, omitting approved request/app/retired numeric identities. | Shared verified recovery and workspace-scoped alias queries. | Route-handler regressions cover recovered sessions, attendance, overlays, authorization and DB lookup failure. Actual historical data not queried. |
| P1 | Daily/monthly LIMIT had no response completeness indicator. | Sentinel row and visible partial-data state. | Boundary tests pass. Pagination/incremental retrieval beyond the caps remains open. |
| P2 | Calendar summary filtered the entire month separately for each date. | One grouping pass, then per-day summaries. | Operation-count regression; no production CPU/latency benchmark. |

### Regression coverage and limitations

New policy tests cover OFF preservation across IDs, canonical precedence, new save/reload, list/read agreement, conflicting old decisions, database failure and bounded query count. Bulk and single-account identity results are compared on representative verified identities; duplicate request-only identities without a stable account are rejected for review.

New route tests execute the actual daily/calendar handler with isolated adapters: workspace authorization, historical alias parameters, zero inter-session invented distance, completeness metadata and invalid identity lookup. Test adapters were updated to implement the newly required identity query method; an initially failing heartbeat test was corrected at the adapter boundary rather than weakening production error handling.

UI verification is source/type/lint only. No updated-phone screenshots or live route measurements. Existing unknown-ID upload ownership guards remain strict; historical recovery of an old local upload queue is not implemented by these history-read changes. Visit assignment creation/transition identity resolution and legacy explicit policy endpoints still need a broader review.

### Next priorities

1. Add stable, authorized pagination/incremental route retrieval and client loading states; preserve late offline uploads and accurate aggregate totals. Do not call the current partial-data warning a pagination fix.
2. Isolated MySQL verification for recovery, policy precedence, access transactions, query plans and mixed server-version rollout. No automatic production backfill or destructive account merge.
3. Review historical IDs in local queues, session completion, heartbeats, admin live directory and visit transitions. Avoid relaxing cross-account ownership checks.
4. Continue dashboard/attendance polling consolidation and simple UI improvements, followed by the approved test-account device matrix only after APK authorization.
5. Complete real route coverage, latency, battery and whole-shift evidence before any production-ready claim.


Stage 5 final verification: 132/132 tests passed, no failures or skips; typecheck passed; full-tree lint passed with zero errors and 55 warnings; backend compile passed at 482.0 KiB; git diff --check passed. No APK built or installed.

## Stage 6 — independent route loading and honest failure states (2 December 2026)

Repository rechecked as D:/Enterprise-Suite-Pro. Existing modifications remain in place, including Account & Access and the user-owned deletion of server/services/hgvh. ADB read-only check returned an empty device list. No installed-app interaction or device mutation took place.

### Evidence and changes

| Priority | Reproduction / evidence | Change | Verification |
|---|---|---|---|
| P1 | Hold the calendar request unresolved while daily history succeeds: the actual hook withheld the daily route. Calendar rejection also discarded a successful daily result. | Publish daily and monthly results independently while retaining the request gate until both settle. Each has its own error state and retry through Refresh. | Actual-hook transport/hook-adapter tests demonstrate daily publication before calendar resolution, independent failures, retry and obsolete-selection protection. |
| P1 | Reject the first assigned-roster request: the hook silently substituted an empty roster, used live-directory users and reported live. | Initial roster failures are explicit. A cached roster remains available with a visible stale-list warning. Invalid roster/directory response shapes no longer become an empty successful list. | Failed-before/passed-after tests; cached roster recovery clears its warning. |
| P1 | Initial history loading and errors used the same empty text as a successful no-record result. | Separate loading, unavailable, retained older data and confirmed empty states for route, attendance and calendar. Partial calendar coverage cannot prove an omitted date had no route. | Source/type/lint review; phone layout and text scaling still unverified. |
| P2 | Selecting another date forced roster and calendar network reloads despite fresh caches. | Selection changes reuse valid caches; manual Refresh still bypasses them. Successful cache reads preserve their original age. | Initial load plus one same-month date change: roster calls 2 to 1 and calendar calls 2 to 1; daily calls remain 2. These are deterministic test request counts, not device network timings. |

Changed files: lib/field-tracking/admin/useLiveRoute.ts, lib/field-tracking/admin/AdminScreen.tsx, tests/field-history-loading.test.ts. No GPS capture cadence, filtering policy, backend schema or attendance/payroll behavior changed in this stage.

### Regression and UX notes

- Nine new tests execute the actual useLiveRoute implementation using isolated React-hook storage and network adapters. They cover independent success/failure, pending calendar, retries, stale employee responses, cache expiration, late offline evidence, retained data after outage, separate daily/monthly coverage warnings, and roster failures/recovery. They do not emulate native React rendering, mount/unmount or Android networking.
- Daily maps can display before a slow monthly response. The request gate still prevents overlapping periodic refreshes; selected employee/date changes continue to invalidate previous responses.
- A failed daily refresh retains the last route and totals with Refresh failed plus an actionable message. A calendar-only failure leaves the day usable and puts the warning in the calendar section. Initial roster failure shows Could not load employees instead of No assigned users.
- Historical caches are still refreshed after 60 seconds and live daily routes on regular polling. No cross-request backend caching or GPS sampling reduction.
- Before-fix evidence: .audit/2026-12-01/stage6-history-before.txt and stage6-roster-before.txt. The obsolete-response test initially also failed because the new calendarError field did not exist; that alone was not evidence of an existing overwrite race.
- Full suite: 141/141 passed, no failures/skips. Backend source compile: 482.0 KiB. Final source-gate results recorded below.

### Still open / next work

1. Stable authorized route pagination/incremental retrieval beyond the existing daily/monthly caps, including late offline arrivals and aggregate completeness. This stage improves loading and truthfulness; it does not implement pagination.
2. Historical IDs in offline upload queues, session completion, heartbeats and visit transitions; retain strict account ownership while recovering verified aliases.
3. Isolated MySQL concurrency, transaction rollback and query-plan validation; production historical data has not been queried or changed.
4. Broader dashboard/polling/UI work, then approved APK/device validation. No current device is visible to ADB; APK creation/installation remain explicitly deferred.
5. Production release still requires known-movement route accuracy, locked/background/process-death cases, real push delivery, text-scale layout, latency and battery measurements. Tests alone do not establish these.

Stage 6 final verification: 141/141 tests passed, no failures/skips; typecheck passed, including a repeat after the final calendar-label change; Expo lint passed (0 errors, 23 warnings); full-repository ESLint passed (0 errors, 55 warnings, same total as Stage 5); final changed-UI lint passed; backend compile passed at 482.0 KiB; git diff --check passed. The different lint warning counts reflect different scopes, not a claimed warning reduction. No APK/app export, installation, deployment, production DB write or device-state change. Source improvements are not yet phone- or production-verified.

## Stage 7 — route pagination and historical offline queue recovery (2 December 2026)

Work remained in D:/Enterprise-Suite-Pro. User changes and the deletion of server/services/hgvh were preserved. No APK/app export, installation, deployment, production database action, permission/settings change or live attendance record. Read-only ADB recheck returned no connected devices.

### Route pagination

- Confirmed the old daily query stopped at 30,000 raw points; monthly summaries stopped at 120,000. New clients first request the existing compact daily result. A complete ordinary day still uses one compact request. Only a truncated day triggers raw evidence pages (2,000 per request; server accepts 1–5,000). Existing clients retain their old bounded endpoint behavior.
- The cursor orders by captured timestamp, session ID and sequence number, avoiding offset pagination and preserving ties. Every request repeats role, workspace and verified identity checks. Cursor scope binds the workspace, identity aliases and date bounds; cursors are positions, not authorization credentials.
- Each page uses an InnoDB repeatable-read transaction for its count and rows. A database-time cutoff excludes later inserts until the next refresh. A late commit into the earlier cutoff changes the count and causes a restart; the client restarts once, then reports an error on continued churn. This relies on the application's immutable INSERT/INSERT IGNORE point-write model; it is not a permanent database snapshot across HTTP requests.
- The client publishes the day only after all pages account for the snapshot total. Failed, duplicate, repeated, mixed-version or obsolete pages do not replace the last completed route with a falsely complete partial result. Unknown completeness from an older backend is explicitly labelled as unverified.
- Existing pure daily metric calculations moved to lib/field-tracking/history-metrics.ts and are shared with the client. Raw stationary evidence and rejection classifications survive page transport. Totals/stops are recomputed from the whole day, not added from independent page totals. Display simplification runs afterwards with the existing session/gap rules. Nominatim and Valhalla remain intact.
- Continuation pages skip attendance, visit and KPI recalculation queries. The first page provides those metadata.
- Calendar availability groups records into dates rather than loading monthly geometry. It includes GPS, attendance and visit dates without the 120,000-point cutoff. Selected-date distance, time, shift count and visits come from its daily result, preserving those UI capabilities.

### Historical offline queue recovery

- Confirmed strict current-ID queue selection left old approved-account/request IDs stranded. A new authenticated outbox identity endpoint returns only the signed-in account's verified aliases. Local discovery reads pending owner IDs, not another account's coordinates.
- Current-ID work drains first. Historical recovery selects server-proven aliases, preserves original session/point IDs, sequence and capture timestamps, and authenticates with the current account's scoped token. A proof is cached for at most 60 seconds in memory; the backend independently verifies each recovery upload.
- SQLite pending-point and session-end queries use parameterized owner lists; empty lists are rejected. Another account's queue remains untouched. No local identity/session rewrite or destructive historical backfill.
- Server batches verify the queue owner and the locked existing session owner. An already owned server session can authorize its original workspace after reassignment. An entirely unsynced former workspace without an established server session stays queued for review. A client-supplied workspace alone cannot grant access.
- Current admin tracking-OFF policy continues to block uploads and retain pending evidence. No historical-policy exception is invented. Ambiguous identity, expired credentials, unavailable backend and denied workspace recovery retain data instead of acknowledging it.
- Session completion resolves verified aliases, waits for point acknowledgements, and retains failed ends for retry. Repeated completion preserves the first tracking-session end. These are tracking-session writes, not attendance/payroll writes or fabricated employee checkout records.
- Uploads no longer refresh heartbeat, clear runtime errors or claim healthy native capture. Last-location time cannot move backwards. Historical movement does not trigger a fresh movement alert.
- Live directory selection chooses the most recently started active session before update time. A late recovered old session previously could win the subquery and hide today's session.

### Updated data flow

~~~mermaid
flowchart LR
  Token[Current account token] --> Proof[Server verified aliases]
  Proof --> Queue[SQLite owner-scoped points and ends]
  Queue --> Batch[Original IDs and capture times]
  Batch --> Check[Recheck owner and workspace; lock session]
  Check --> Commit[Idempotent MySQL commit]
  Commit --> Ack[Acknowledge requested local points]
  Commit --> History[Compact daily response]
  History -->|truncated| Pages[Scoped keyset pages and count checks]
  Pages --> Metrics[Shared full-day metrics]
  Metrics --> Map[Gap-aware display simplification]
  Commit --> Calendar[Grouped calendar dates]
~~~

### Defect register and evidence

| Severity | Confirmed defect | Fix / evidence | Remaining evidence |
|---|---|---|---|
| P1 | Daily cap omitted later movement. | 30,003-point test traverses 16 pages with timestamp ties, no loss or duplication; cursor scope and late commits tested. | Real MySQL isolation/query plans and phone memory/network. |
| P1 | Monthly cap could omit dates and performed unnecessary geometry work. | 150,000-point aggregate fixture returns availability in three scoped queries without a raw-point limit. | Actual query cost and large rosters. |
| P0 | Account ID changes stranded local evidence. | Actual sync tests recover verified IDs with current token; isolate other accounts; retain data on outages/account changes. | Updated APK and approved workspace identity transition. |
| P1 | Current-ID-only completion stranded old session ends. | Alias completion, point-before-end ordering, retries and first-end preservation tested. | MySQL/device transaction and process-death runs. |
| P1 | Uploads could imply healthy capture and regress last fix. | SQL no longer changes heartbeat/runtime/error; original timestamp and acknowledgement tests pass. | Phone health observations. |
| P1 | Recently updated old session could hide a newer active session. | Actual directory SQL executed on isolated SQLite selects current session despite later old-session update. | MySQL query plan; broader live-directory historical identity expansion. |

### Verification and measured limits

- Full suite: **160/160 passed**, no failures/skips. Typecheck passed. Backend source compile: **490.1 KiB**, versus 482.0 KiB in Stage 6; this is not APK size or startup timing.
- Queue SQL ran on a real in-memory SQLite engine (Node's experimental adapter). This verifies filtering/order and acknowledgements, not Expo's Android bridge, native locks, process death or phone persistence.
- Regressions cover timestamp ties, snapshot changes, cross-page halts, page failures/duplicates, stale selections, old servers, account switches, policy OFF, unrelated owners, session collisions, former workspaces, completion retries and original timestamps.
- Normal complete days retain one compact request. Overflow uses bounded responses and avoids repeated attendance/visit metadata queries. No GPS cadence, native-task or permission-policy changes.
- These are test operation counts, not phone battery/CPU/RAM/network or full-shift accuracy measurements. No updated-phone screenshots. Source UX review confirms date selection/dots, selected-day totals and distinct loading/error/partial states.
- Artifacts: .audit/2026-12-01/stage7-*.txt. Final full-tree lint/whitespace results are recorded below.

### Release boundaries and next priorities

1. Isolated MySQL verification: repeatable-read behavior, UTC session/storage assumptions, concurrent commits, connection release, rollback and authorization. Run EXPLAIN for alias/date ranges. No schema/index migration applied; any composite index needs an additive migration and measured rollout.
2. Profile large routes on the phone. Overflow assembly retains one day's raw evidence in JS memory. Repeated overflow loads and per-page count scans still need incremental revision-based refresh. This implements pagination, not incremental live deltas. Continual backfill can deliberately fail/retry instead of presenting incomplete data.
3. Identity recovery requires surviving, unambiguous approved records. Deleted/reused/ambiguous evidence, policy-OFF uploads and entirely unsynced former workspaces remain retained for review. Never automatically merge accounts or bypass policy. Native session restoration/heartbeat aliases, historical pending counters and visit-transition identity handling need further review.
4. Validate mixed server rollout before a new APK release. Older servers may lack alias recovery/completeness metadata; records stay queued and unknown/partial history is labelled. Nothing was deployed.
5. Continue dashboard/polling/UI work and then the approved test-account phone matrix, full-shift coverage, actual push delivery and text-scale checks. APK building/installation remain deferred.

Official references checked: [MySQL consistent nonlocking reads](https://dev.mysql.com/doc/refman/8.4/en/innodb-consistent-read.html) explains repeatable-read snapshots within a transaction; separate HTTP requests still need the cutoff/count protocol. [Expo SQLite](https://docs.expo.dev/versions/latest/sdk/sqlite/) documents durable databases and transaction APIs; desktop SQLite tests do not replace Android verification.

Stage 7 final verification: 160/160 tests passed; typecheck exit 0; full-repository lint exit 0 with zero errors and 55 warnings (unchanged total); backend compile passed at 490.1 KiB; git diff --check passed. ADB listed no connected devices. No APK/app export built, no APK installed, no deployment or production database action. Source/test verification does not establish physical-device or production reliability.

## Stage 8 — incremental refresh, remaining historical paths and MySQL (2 December 2026)

Current progress count: **27 source-covered / 13 open / 40 defined work items**, fully enumerated in [FIELD_FORCE_PROGRESS.md](FIELD_FORCE_PROGRESS.md). All nine broad product requirements remain short of end-to-end production verification. Counts describe scoped work items, not test cases or all possible undiscovered bugs.

### Defects and implemented changes

| Priority / confidence | Reproduction / evidence | Change | Verification boundary |
|---|---|---|---|
| P1 confirmed | Repeated overflow refresh re-downloaded all historical pages; unchanged compact routes returned full geometry again. | Scoped short-lived revisions. Compact unchanged days omit geometry and reuse the prior array while refreshing attendance/KPIs. Overflow days request points by server storage time, merge by capture time, and recalculate full-day metrics. | Client delta/unchanged/retry/scope tests; real MySQL cutoff and late-commit checks. Database still counts/scans scoped evidence; no DB latency claim. |
| P1 confirmed | A captured-time-only increment would miss late offline points whose capture time precedes the last displayed point. | Delta predicate uses created_at between snapshot cutoffs. Original capture timestamps, session IDs and sequences remain intact. | Real MySQL test inserts a later-stored, earlier-captured fix and receives it in the delta. |
| P0 confirmed | Visit startup initialization rewrote legacy ownership through an unqualified email join. Visit actions/list/eligibility and session access otherwise matched exact IDs. | Removed that startup ownership rewrite. Verified approved alias sets apply to employee reads, arrival/start/completion, sequencing, eligibility and session access; new assignment uses canonical owner. Workspace, status, lock and fresh-GPS predicates remain. | HTTP adapter tests cover canonical/request users, unrelated users, wrong workspaces, identity lookup failure, mocked GPS, repeat transitions and unchanged stored owner. These tests are not concurrent real-MySQL visit tests. |
| P1 confirmed | An old local session heartbeat requested a token for its obsolete ID; server exact-ID lookup rejected the session. | Client verifies current-account aliases before reading/sending historical fix metadata and uses the current scoped token. Server independently resolves aliases while retaining workspace/policy checks. | Actual heartbeat module with isolated adapters covers offline proof/retry, logout, unrelated identity and account switch during proof. No native restore claim. |
| P1 confirmed | Heartbeat COALESCE assignment could replace a newer last fix/accuracy with an older callback. | Monotonic last-location update; accuracy changes only with an equally new/newer timestamp. | SQL and liveness checks added to disposable MySQL runner. Final runner result below. |

### Refresh protocol and UX

~~~mermaid
flowchart LR
  Cache[Complete selected-day evidence + revision] --> Poll[Authorized scoped refresh]
  Poll --> Compact[Compact day: changed route or unchanged geometry marker]
  Poll --> Delta[Overflow day: newly stored raw points in pages]
  Delta --> Validate[Verify cutoff/count/page scope]
  Validate --> Merge[Merge original captured times and identities]
  Merge --> Metrics[Recompute full-day metrics; simplify only changed geometry]
  Compact --> Map[Publish current metadata and gap-aware map]
  Metrics --> Map
  Validate -->|late commit / expired revision| Restart[One complete snapshot restart]
  Restart -->|repeated failure| Prior[Keep prior route with refresh error]
~~~

- Cache lifetime follows the hook's current daily object through a WeakMap; no persistent route cache or global employee-route list. Employee/date/workspace change cannot reuse another cache key. Manual refresh requests a full refresh.
- A revision is a position, not an authorization credential. Each page rechecks role/workspace and verified account aliases. Revision/cursor maximum age is 30 minutes; invalid or expired state triggers one full reload, then an explicit error if still inconsistent.
- Count consistency assumes the application's append-only point insertion model. It is not a durable snapshot across HTTP requests or support for arbitrary in-place historical edits.
- Source UX: unchanged refresh retains map geometry; attendance and health metadata still update. A failed/obsolete/mixed response cannot replace the last complete route with a falsely complete partial day. No new UI controls or decorative redesign in this stage. Phone visuals remain unverified.
- No native sampling reduction, maps-provider replacement, schema/index migration or production backfill. Nominatim/Valhalla remain intact.

### Isolated database checks

`npm run test:mysql` starts a generated local Docker container on loopback with random test credentials, a tmpfs database and an ownership label; it refuses remote Docker contexts and removes only its own labelled container. It does not load .env or accept a database URL. The official MySQL 8.4 image is pinned to the digest observed in this run. Fixtures use fake users/workspaces. No production records, credentials or routes are used.

The first run passed seven groups on **MySQL 8.4.13**, session timezone **+00:00**: approved aliases and policy readback; timestamp-tie pagination and scope; late offline delta and unchanged revision; late transaction commit forcing restart; workspace/policy rollback; attendance transition rollback/commit; independent module runtimes sharing a canonical MySQL lock and releasing it after failure. These exercise actual SQL/services, but do not boot the full production app or reproduce all account-provisioning/shift-storage flows.

The initial tiny-fixture EXPLAIN used `idx_lff_tracking_points_company_time` with range access and filesort, estimated five rows. This establishes syntax/index eligibility on the fixture, not production query cost or proof of an optimal plan. Large-roster/count-scan profiling and safe index migrations remain open.

After adding the heartbeat SQL check, one rerun timed out during database startup while other local checks were running. It removed its owned container. The timeout is retained in stage8-mysql-verified.txt; it is not recorded as a passed SQL check. Final rerun results are recorded below.

MySQL documents that [consistent reads share a snapshot within a repeatable-read transaction](https://dev.mysql.com/doc/refman/8.4/en/innodb-consistent-read.html); separate HTTP pages require the additional cutoff/count protocol used here. The test image comes from the [official MySQL Docker image](https://hub.docker.com/_/mysql). This runner does not modify deployment infrastructure.

### Current source checks and limits

- Automated suite: **169/169 passed**, zero failures/skips, up from 160 in Stage 7. Nine additional regressions cover incremental refresh, historical actions and heartbeat ownership.
- Typecheck passed. Full-repository ESLint passed with **0 errors, 55 warnings**, unchanged warning count. No rules disabled. Backend compile passed at **493.5 KiB**, versus 490.1 KiB; not an APK-size or startup-time measurement.
- Existing 30,003-point traversal verifies complete pagination; delta fixtures verify transfer of newly stored rows only and zero repeated raw rows when unchanged. These are protocol/operation counts, not measured mobile bytes, RAM, CPU or battery savings.
- ADB read-only recheck returned **no connected devices**. No phone actions, screenshots or new physical tracking results. No APK/app export built or installed; no push, deploy, production database change, data reset or permission change.
- All work remains in D:/Enterprise-Suite-Pro; existing edits and deleted server/services/hgvh preserved.

### Exact next source/release work

1. Finish remaining historical consumers: live directory projection, native active-session restoration with attendance proof, pending counters, explicit legacy endpoints, and an administrator review path for ambiguous/deleted evidence. Never silently rebind another person's session.
2. Extend isolated MySQL coverage to actual account provisioning/policy migration, shift create/edit/reopen, multiple/no-workspace saves, simultaneous save/manual/geofence/cutoff and connection loss. The eight fixture groups do not cover all those flows.
3. Profile representative query plans/count scans and remaining dashboard/subscription work; simplify remaining dashboard/visits/access/setup flows based on observable behavior. Keep GPS cadence and action-grade attendance evidence intact.
4. Before release, resolve signing/configuration and compatibility gates. Only with APK authorization and approved test accounts/workspace, run the physical matrix, known reference route/full shift, push delivery/action, text scales, latency and unplugged battery measurements. The actual cause of reported hours-long gaps remains unproven until correlated device evidence is collected.

Stage 8 final database result: **8/8 integration groups passed** on the pinned MySQL 8.4.13 image. Heartbeat last-fix time and accuracy survived stale/null updates; unrelated identity and workspace updates affected zero rows. Container cleanup completed. Evidence: .audit/2026-12-01/stage8-mysql-final.txt. The earlier startup timeout was resolved by allowing more local initialization time and rerunning after competing source checks; logs showed slow initialization, not a failed SQL assertion. This is not an application performance result.

## Stage 9 — historical identities, MySQL business flows and dashboard (2 December 2026)

Work remains in D:/Enterprise-Suite-Pro; existing edits and the deletion of server/services/hgvh are preserved. No APK/app export, installation, deployment, Git push, production database change or device setting/action. The integration runner creates and deletes only its own labelled local fixture database. Its connection-loss test kills only a connection it opened in that disposable database.

The 40-item progress count remains **27 source-covered / 13 open**. This stage advances items 26, 32, 33 and 35; it does not close their remaining native restoration, review workflow, UI/device and concurrent business-flow requirements. Test counts and individual defects are not used to inflate the completed-item count.

### Defect register and changes

| ID / priority | Confirmed evidence and reproduction | Fix | Verification / remaining boundary |
|---|---|---|---|
| S9-1 / P0 | Check in under an approved app ID, check out under the canonical ID: live directory's numeric-prefix grouping treated them separately. Historical sessions could also miss the canonical roster row. | Request-scoped verified identity index projects attendance/session ownership without rewriting history. Latest session wins by start/update/id across aliases, with workspace separation. Ambiguous identity returns an actionable unavailable state. | Projection regressions cover old/request/current IDs, checkout, two workspaces, unrelated users, ambiguity, old late-updated sessions and query-count bounds. Existing real SQLite live SQL test passes. Overnight directory semantics and production-size query limits still need review. |
| S9-2 / P0 | Real MySQL account creation reached migration and failed: column lff_tracking_policy.user_id in field list is ambiguous in INSERT…SELECT…ON DUPLICATE KEY UPDATE. | Explicit source-table alias distinguishes historical source from canonical target. | Reproduced on MySQL 8.4.13 before fix; provisioning and idempotent retry pass afterwards. Mock-only tests had missed this. |
| S9-3 / P0 | Policy migration selected arbitrary tied historical decisions although normal reads reject conflicting ties. Supplied previous ID was also accepted without verified ownership. | Lock candidate rows, preserve canonical decisions, reject conflicting tied/undated policies/access, and resolve aliases through shared approved-identity evidence. Unverified previous-owner policy rows require review; occupied numeric aliases fail closed. | Unit and real MySQL conflict/rollback/retry coverage. Legacy rows retained. Account creation and policy copy remain separate commits; errors surface for retry, not a false fully atomic provisioning claim. |
| S9-4 / P1 | Workspace initialization used ADD COLUMN IF NOT EXISTS, rejected by MySQL 8.4. | Query information_schema and add only missing known columns; ignore only a concurrent duplicate-column error. Other schema failures remain visible. | Former syntax explicitly rejected in disposable MySQL; actual company HTTP create/edit/reopen, invalid shifts, non-admin rejection, legacy-state readback and concurrent initialization pass. |
| S9-5 / P1 | Health counters selected only current-ID queues and could retain the previous account's displayed snapshot/global health. | Server-proven historical alias scopes for counts/oldest age; no unrelated queue reads. Snapshot ownership and request generations reject stale responses. Without an owned session, global runtime data is not displayed as this employee's health. | Real SQLite count/min queries and actual health-loader adapter tests cover unrelated active sessions, proof failure, malformed proof and account changes. Native restore remains open. |
| S9-6 / P1 | Dashboard had a shared busy flag but no account/workspace response ownership. Slow old success/error/finalizer could publish after a switch; slow cache hydration could overwrite a newer server response. | Scope-bound generation/ticket gate, immediate new-scope loading, hidden old snapshot, and server-first cache publication. Obsolete requests cannot release the new request. | Actual dashboard hooks/loading code executed with UI/platform adapters; old success/error, late cache and hidden-screen behavior covered. Not native React rendering evidence. |
| S9-7 / P2 | Every supervisor poll downloaded the full roster even when unchanged. | Five-minute per-scope in-memory roster cache, manual bypass, expiry and scope/logout invalidation. Tracking-health reads pause when hidden/backgrounded. | Harness: seven 45-second polls require one roster load instead of seven; expiry, manual refresh, failure and in-flight invalidation covered. No battery/CPU/RAM savings claimed. |
| S9-8 / P1 | Legacy explicit policy endpoints saved canonically through services but responded with the submitted stale identity. | Resolve canonical identity before target validation/save/response. Admin policy authority unchanged. | Existing access/policy regressions plus real HTTP/MySQL approved-request/app/prefixed aliases and employee mutation rejection. Authentication itself is supplied by a test adapter. |

### Database business-flow harness and boundaries

The runner compiles explicitly selected production helper functions from the routes.ts AST into an isolated VM and passes only the disposable MySQL pool. It does not evaluate application module startup, environment files, production connectors or schedulers. The actual company/policy HTTP handlers and real storage/normalization/provisioning SQL run against this pool. Legacy company-state mirroring is also read back from fixture storage. This avoids copying the implementation into a SQL mock, but does not exercise JWT issuance, an external Dolibarr deployment, every production table variant or Android networking.

Added coverage: shift create/edit/reopen with an overnight schedule, omitted field preservation, invalid payloads, authorization, concurrent additive columns, new account/request policy and multi-workspace access copy, canonical decision precedence on retry, no-workspace account creation, same-login/different-email collision recovery, all-table rollback on policy conflict, connection loss after a write, and retry using a fresh connection. Source comparisons retain original legacy records.

One rerun returned no paged fixture rows before business-flow checks. Inspection found an unsafe fixture assumption: created_at used the Windows client's clock while pagination cutoff used MySQL's clock. The fixture now generates storage timestamps with UTC_TIMESTAMP(3), as production inserts do, and logs client/server clock offset. The successful final run observed a 5 ms offset; the offset at the earlier failure was not captured, so clock skew is a likely fixture cause, not a proven diagnosis of that particular failure. The failed log remains stage9-mysql-complete.txt and is not counted as a pass. Final acceptance results are recorded below.

Migration compatibility: company-schema.ts repairs the existing additive migration; no new business field or historical-data rewrite. Existing shift JSON stays untouched. Older tables gain a nullable attendance_shift_json field and the existing weekend default only if absent. Rollback should leave those additive columns in place; do not drop stored shift data. Validate on a representative non-production schema and confirm DDL permissions before deployment. No production migration was executed. MySQL's [ALTER TABLE syntax](https://dev.mysql.com/doc/refman/8.4/en/alter-table.html) documents ADD COLUMN without MariaDB's IF NOT EXISTS form; its [online DDL guidance](https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-operations.html) explains that locking/rebuild behavior depends on the specific table and operation.

### Source UX and measured operation changes

- Dashboard retains all attendance metrics, account navigation and other capabilities. Removed layered gradient decoration, reduced the oversized profile area, used theme text/surface colors, shortened attendance wording and added an accessible account-button label. Error retry explicitly bypasses caches.
- Dashboard published state belongs to the selected account/workspace. Initial/refresh failures remain visible; an unchanged roster cache is not labelled as fresh attendance evidence.
- Tracking setup shows only the active account's verified queue scope; failures prevent a misleading setup-ready label. Hidden tabs and background app state do not trigger its SQLite/permission refresh work.
- Roster reduction is an operation-count result, not actual mobile bandwidth or screen latency. No reference-route, battery/hour, large-text, screen-reader, frame-time or phone screenshot result yet. No GPS capture policy reduction.

### Still open and next actions

1. Item 26: native active-attendance/session restoration after identity change, missing/reused/ambiguous historical evidence and a concrete administrator review workflow. Do not restore a session based only on a matching name/email, or assume alias proof alone establishes an active shift.
2. Item 35: simultaneous full Save Access/manual/geofence/cutoff routes, real reassignment races, scheduler/notification interactions and deployed-schema compatibility. MySQL lock and connection-loss checks do not complete that entire business matrix.
3. Items 32/33/36: remaining visits/access/workspace flows, dashboard/subscription profiling, large-roster query plans, diagnostics/retention and backend authorization review. The current count is intentionally unchanged while these remain incomplete.
4. Release gates remain: approved APK work later, approved test users/workspace, physical-device matrix, actual hours-long gap diagnosis, full shift/reference route, notification delivery/actions, text-scale and measured performance. ADB's latest read-only check again listed no devices.

Stage 9 final MySQL acceptance: **16/16 integration groups passed**, fixture container removed, no production database used. Includes the occupied-numeric-ID and unverified-previous-owner rejection regressions. Artifact: .audit/2026-12-01/stage9-mysql-acceptance.txt. The successful 14-group run before final ownership tightening remains separately recorded; neither is treated as full production verification.

Stage 9 final source verification: **184/184 tests passed**, zero failures/skips; final typecheck passed; full-tree lint passed with **0 errors / 55 existing warnings**, and the final migration/runner changes also passed focused lint. Backend compile passed at **496.9 KiB** (Stage 8: 493.5 KiB). Logs: stage9-tests-final.txt, stage9-typecheck-verified.txt, stage9-lint.txt, stage9-final-changed-lint.txt and stage9-server-build-final.txt under .audit/2026-12-01. Test-runner elapsed time is not app responsiveness. No native build or physical verification was substituted for these checks. Progress remains **27 covered / 13 open**, with current remaining work explicitly listed in FIELD_FORCE_PROGRESS.md.

## Stage 10 — Native identity restoration and concurrent attendance/access (2 December 2026)

Status: this stage's source fixes and regression/MySQL/type/lint/backend checks passed; device/release verification remains open. Count remains **27 source-covered / 13 open**, not production verification.

### Confirmed defects and fixes

- **P0, historical restoration (high confidence):** attendance-lifecycle compared `active.userId !== user.id` and treated a verified historical check-in as checkout. Restoration now requests a minimal authenticated `/field-tracking/restoration` snapshot: verified aliases, admin policy, active attendance ID/workspace/time. The server reads this under the canonical attendance lock. Native reconciliation binds each capture segment to an attendance ID; mismatched historical-owner, workspace or shift segments are completed locally and retained for upload, then a current-owner segment starts. Attendance is never checked out by this rotation. Unrelated owners are retained, not adopted. No name/email-prefix inference.
- **P0, delayed restoration (high confidence):** policy/network work before the lifecycle queue could finish after sign-out. Reconciliation now runs inside the native lifecycle queue, checks the current account, and uses a revision invalidated by checkout/sign-out/new reconciliation. A changed account during native registration stops the producer before reporting success. Checkout stops a historical producer before attempting identity proof; proof failure preserves the segment/queue.
- **P0, lifecycle deadlock (confirmed by regression):** native startup awaited a heartbeat; a policy-off heartbeat awaited a stop queued behind startup. Startup now dispatches the heartbeat without holding its completion inside the lifecycle queue. The policy-off regression verifies restoration rejects its superseded result and the queued stop completes. A server-confirmed checkout also stops an orphan native registration when no local active segment remains.
- **P0, workspace authorization race (confirmed source path; MySQL acceptance below):** hydrated auth state could retain the old workspace while Save Access committed a reassignment. Check-in now reads durable workspace assignment while holding the same canonical lock. Removed access returns a retry/reload response. Save Access rejects a canonical identity that changed between initial resolution and lock acquisition. The lock itself re-resolves identity after acquiring the database lock and refuses a changed canonical owner.
- **P0, MySQL attendance initialization (high confidence):** four `ADD COLUMN IF NOT EXISTS` audit migrations are invalid on MySQL 8. They now inspect information_schema, add only missing known columns, tolerate only the duplicate-column race, and preserve existing audit fields. This is additive and runs before attendance/access transactions; no production migration executed.
- **P2, overlapping reconciliation (high confidence):** the policy timer did not set the shared in-flight flag, so an app-resume event could overlap it. It now shares that flag and ignores disposed account effects after awaited work. Tests execute the actual first AppShell effect and count status/restore work.

### Native behavior and evidence boundary

```mermaid
flowchart LR
  A[Saved check-in or app resume] --> B[Authenticated restoration snapshot]
  B --> C[Canonical attendance lock: identity, policy, active shift]
  C --> D[Serialized native reconciliation and account revision check]
  D --> E[Permissions read and native registration]
  E --> F[Android callback / registered background task]
  F --> G[Filter and capture diagnostics]
  G --> H[SQLite session and durable outbox]
  H --> I[Verified owner upload / retry]
  I --> J[Server validation and MySQL]
  J --> K[Scoped incremental admin route and gap rendering]
  L[Checkout / sign-out] --> D
  M[Admin access save] --> C
  E --> N[Attendance watchdog handoff]
  F --> O[Attendance geofence exit evaluation]
  P[Visit navigation] -. independent of shift eligibility .-> F
```

Restoration reads permissions without requesting them. A recovered session starts its native stream without waiting for a second high-accuracy watch; the first native callback supplies the next route point. A supplied check-in fix is reused only for the same server-confirmed attendance and a recent capture. Original historical point IDs/timestamps remain unchanged. Offline continuation requires an already bound current-owner segment, matching attendance/workspace and cached enabled policy. A screen without an attendance response can reuse only its previously server-confirmed binding while the account-scoped local checked-in flag remains true; an explicit null attendance response cannot use this fallback. An unverified historical owner stays queued and receives an actionable reconnect/retry error. Registration success is not proof of continuing native callbacks.

Server snapshots cannot hold a database lock across Android execution. A later checkout/policy change still needs subsequent reconciliation/heartbeat. No claim of instantaneous cross-device policy enforcement or continuous capture under process death/force-stop is made. New clients require the new restoration endpoint; coordinated backend/client rollout must precede release. On an old backend, restoration fails visibly rather than silently claiming healthy tracking.

Current official references consulted: [Expo SDK 58 Location](https://docs.expo.dev/versions/latest/sdk/location/) describes background/task/build and termination limitations; [Android foreground-service start restrictions](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start) documents background-start and while-in-use permission constraints. Permission presence alone does not guarantee Android permits a service start.

### UI and performance

Tracking setup now states how many route points wait to upload, rather than exposing the sampling-profile implementation in the main summary. Refresh has a named accessible button and a minimum 44-by-44 touch target. Detailed diagnostics remain available. Screen/text-scale validation is pending an authorized updated APK. Reconciliation tests verify two sequential cycles produce two status reads/two restores while overlapping resume/timer events produce no extra work. These are operation counts, not device latency, CPU or battery measurements.

### Validation / device log

- ADB read-only `devices -l`: no connected device in this stage. No APK/app export/build/install, phone setting change, force-stop, data clearing, production records, push or deployment.
- Expanded regression suite: **195/195 passing**, no skips or failures. After the last native guard changes, **32/32 focused tests pass**, including four additional tests for orphan native registration, identity change before an access write, policy-off heartbeat deadlock, and offline screen reopening. Together these cover 199 distinct test cases; the final four were run in the focused suite, not represented as part of the earlier 195-test run. Evidence: `stage10-tests-final.txt` and `stage10-focused-final.txt` under `.audit/2026-12-01/`.
- MySQL acceptance: **20/20 groups pass** on isolated MySQL 8.4.13. Actual Save Access blocks both queued checkout and stale-workspace check-in under independent server runtimes; one reviewable workspace close is stored. Manual-first/retry and concurrent manual/geofence flows store exactly one close with the correct source. First failed attempts exposed test harness response-body handling and a missing Dolibarr `job` fixture column; these fixture defects were corrected, with production SQL unchanged for that failure. Final runner removes its own disposable container. Evidence: `.audit/2026-12-01/stage10-mysql-verified.txt`.
- Host paging-memory exhaustion interrupted parallel validation processes. Subsequent checks use sequential execution and bounded Node heap. Interrupted runs do not count as passes. Only owned, label-verified disposable containers are removed.
- Whole-tree ESLint passed: **0 errors, 55 warnings**, unchanged warning count from Stage 9. Reduced-heap runs (whole tree and batches) exhausted their Node heaps; an isolated 2048 MiB run completed without disabling rules. Backend compilation passed: **499.2 KiB** versus Stage 9 **496.9 KiB**; this is not APK size or runtime-performance evidence. Final offline-fallback edits passed **32 focused tests**, **focused lint with 0 errors/warnings**, and a refreshed **typecheck** (`stage10-typecheck-verified.txt`, exit 0). Evidence: `stage10-lint-verified.txt`, `stage10-server-build.txt`.

Remaining within open items: administrator ambiguity-resolution workflow; deleted/reused identity evidence handling; full shift-cutoff/payroll/reviewer and multi-workspace concurrency matrix; physical native-restoration/known-movement trace; broad UI/back navigation/text-scale review; representative profiling, security/retention/release checks. No broad requirement or production readiness is marked complete.

## Stage 11 — Shift cutoff, review races, identity drafts and scheduler reads (2 December 2026)

**27 source-covered / 13 open; not production-ready.** No broad bundle is closed by this stage. Work stayed in `D:\Enterprise-Suite-Pro`; existing changes and deleted `server/services/hgvh` remain preserved. No APK/app build/install/export, push, deployment, production database write, device change or external payroll request.

### Confirmed defects and implementation

| Priority | Evidence / reproduction | Change | Boundary |
|---|---|---|---|
| P0 | Scheduler initialization used three unsupported MySQL 8 `ADD COLUMN IF NOT EXISTS` clauses; real server fixture exercises initialization. | Inspect information_schema, add only missing known reminder columns, tolerate only duplicate-column races. | Additive compatibility; no production migration executed. |
| P0 | `insertAttendanceInMySql` overwrote every field on duplicate ID, allowing delayed legacy hydration/import to erase an HR decision and system-close provenance. | Existing event IDs are now immutable on insert/retry; explicit review endpoint owns approval-field updates. | Legacy hydration still adds missing events. Corrections to existing evidence must use an explicit audited workflow, not bulk import. |
| P0 | Review authorization/status was read before an uncoordinated update; reviewer workspace cache could outlive Save Access. | Canonical attendance lock, reread target under lock, pending-status compare-and-set, durable reviewer workspace check. | Access revocation occurring after authorization and external payroll delivery remain separate concerns. |
| P0 | Cutoff logic existed only as an inline scheduler callback, without direct full-business race coverage. | Extract actual callback into `closeAttendanceAtShiftCutoff`; preserve lock/source/audit behavior, reject future/invalid cutoff, stale check-in ID, changed workspace, disabled policy and invalid timestamps. | Scheduler schedule-edit timing and automatic-close notification atomicity still need work. |
| P0 | External sync had no independent guard against an unapproved system close. | Refuse pending/rejected/requires-review system closes at Dolibarr write boundary. | Does not make external delivery durable or exactly once. No external endpoint called in tests. |
| P1 | Account roster coalesced different canonical IDs by shared email and unioned their workspace chips. Drafts survived same-ID email replacement or could cross numeric owners. Save readback accepted any same-email row. | Coalesce only identical/numeric-equivalent account IDs; isolate reused/changed owners and ambiguous predecessor drafts; verify saved canonical ID exactly. | Explicit administrator ambiguity-resolution workflow is still open. No account/history is automatically merged or deleted. |
| P2 | Scheduler state queries used `SELECT *`, loading photos and audit metadata it never consumed. | Select only event ID, type and timestamp; unchanged ordering/filtering. | Synthetic MySQL serialized-size comparison below; not a device battery/CPU or production query-plan claim. |

### Review and UI behavior

Competing cutoff instances, manual/geofence checkout, and HR decisions retain one close/one review result. Reviewable system closes retain their original historical user ID, cutoff time, server processing time, source, reason and audit fields. Rejection leaves the system close distinct; it does not fabricate a new manual checkout or reopen a shift. The attendance screen now says `HR rejected` for rejected system closes. Its time card displays `Needs HR review` or `Review rejected` instead of presenting that provisional interval as confirmed worked time. This is a display guard, not a new payroll calculation rule. Ordinary employee checkout display is unchanged.

Account & Access shows an account ID below each card to distinguish same-email accounts. Valid request-to-account draft continuity remains tested when both rosters have one unambiguous full-email match. Changed/reused numeric ownership does not inherit the previous person's draft. Physical layout, accessibility at larger text scales, and screenshots are still pending an authorized updated build.

### Verified data flow / concurrency

```mermaid
flowchart LR
  S[Workspace shift scheduler] --> C[Canonical attendance lock]
  M[Manual or geofence checkout] --> C
  A[Save Access / workspace removal] --> C
  R[HR review] --> C
  C --> V[Re-read active attendance or review target]
  V --> D[Immutable attendance event / pending-status review update]
  D --> U[Attendance UI: source and review state]
  D --> G[External-sync approval guard]
  G --> X[External delivery still requires durable reconciliation]
```

### Validation and remaining risks

- First expanded MySQL run: 24/24 groups passed. Actual production route/helper SQL executes only against a generated loopback Docker MySQL 8.4 database with fixture users/workspaces. It covers cutoff/manual concurrency, independent review instances, rejection/approval winner and audit retention, denied manager review, stale HR workspace access, and earlier access/identity/pagination flows.
- Regression suite: **205/205 pass**, no skipped/disabled tests. Final focused rerun after the scheduler query/display adjustments: **13/13 pass** (`stage11-last-focused.txt`). New unit/orchestration coverage includes invalid/future/stale cutoff, failed-write publication, provisional-time display, external sync guard, reused draft IDs and same-email roster isolation.
- Initial typecheck found nullable review status; fixed helper accepts null and treats it as pending review. Final **typecheck passed**, whole-tree **lint passed with 0 errors / 55 warnings**, and **backend compilation passed (500.0 KiB)**. No rules disabled; no APK built. Evidence: `stage11-typecheck-final.txt`, `stage11-lint.txt`, `stage11-server-build.txt` under `.audit/2026-12-01/`.
- Scheduler fixture: one row with a generated one-MiB photo shrank from **1,049,152 to 74 serialized bytes**, preserving ID/type/timestamp. The final **25/25 MySQL groups pass**, including upgrading an older scheduler-event table while preserving its existing JSON data, null delivery timestamp and zero initial retry count. The owned fixture container was removed. Evidence: `stage11-mysql-upgrade-verified.txt`. This measures payload size, not production latency or device battery.
- Read-only ADB now detects the phone: CPH2823, Android **16 / API 36**, installed `com.luminafieldforce` **1.0.3 / versionCode 11**, targetSdk 36. Precise/background location and notification permissions are granted. Process present; package service query returned no service entry at the snapshot. Attendance state is unknown, so this is not classified as a native tracking failure. `dumpsys meminfo`: **87,609 KiB PSS**, **115,216 KiB RSS**, **75,362 KiB swap PSS**. Existing installed build only; no before/after claim or current-source verification. No attendance records or settings changed.

Still open: durable outbox/reconciliation for approved external payroll sync (current route's post-save call can be lost on process exit); remote exactly-once semantics/receipt verification; rejected-close correction/HR payroll treatment; schedule edits during a scheduler pass; transactional auto-close notification enqueue; identity-conflict resolution with audited ownership evidence; full UI/text-scale/navigation and real performance matrix. These are not counted as solved by passing local tests.

Official SQL references: MySQL documents duplicate-key updates as writes to an existing row in [INSERT ON DUPLICATE KEY UPDATE](https://dev.mysql.com/doc/refman/8.4/en/insert-on-duplicate.html). The supported additive syntax is documented in [ALTER TABLE](https://dev.mysql.com/doc/refman/8.4/en/alter-table.html); compatibility is also exercised against the actual MySQL 8 fixture. Prior Expo/Android platform references remain applicable; this stage changes no native platform configuration.

## Stage 12 — Durable payroll delivery and schedule edits (2 December 2026)

Seven specific source fixes/improvements added: **18 → 25 since Stage 10**. The numbered ledger is `FIELD_FORCE_FIX_LEDGER.md`. Broad product coverage remains **27 source-covered / 13 open**; this is not a production-ready claim. Reporting only that broad count obscured completed sub-fixes, so both counters are now maintained.

### Defect register and verification

| ID / severity | Confirmed cause and reproduction | Change / evidence | Remaining boundary |
|---|---|---|---|
| D019 / P0 | Attendance/review committed before a fire-and-forget payroll call. Exit the server between these steps and no durable retry existed. | New MySQL `lff_attendance_delivery` job is inserted in the same transaction as approved attendance or approval. Injected enqueue failure rolls review back; successful approval commits one canonical-owner job. Main mobile action uses the same transaction for ordinary attendance and workspace transitions. | New writes/reviews only; no automatic historical replay. Actual remote system not contacted. |
| D020 / P0 | Blind retry after lost response can repeat an already accepted remote write. | Compare-and-set claims, bounded request, stable event key, lease ownership recheck. Lost response/non-2xx/expired worker claim become `uncertain`; they are not automatically resent. Independent worker MySQL test observes one fake send. Known pre-send configuration failures remain queued for retry. | A header does not prove remote idempotency. Reconciliation/requeue needs a separately audited workflow. |
| D021 / P0 | Scheduler used a schedule snapshot while an admin could commit a different end time or disable it. | Re-read company shift with `FOR UPDATE` through cutoff commit, after canonical attendance lock. Recompute date/day/cutoff and refuse stale schedule. Concurrent company edit waits; edited-first schedule prevents cutoff. Broadcast occurs after commit; failed commit emits no success. | Reminder creation/delivery and system-close notification enqueue still need their own edit/transaction boundary work. |
| D022 / P1 | Partial company edits merged with an unlocked snapshot could overwrite another request's schedule. | Merge the patch with the current row inside one transaction. Actual production helpers on MySQL preserve both concurrent schedule and name edits. | Full stale-form updates still use last-write semantics; no version-conflict UI yet. Legacy state mirror is separate from authoritative company transaction. |
| D023 / P0 | Previous config resolver could fall back to the latest unrelated account's payroll config. | Delivery configuration requires successful identity recovery, uses canonical/verified historical owner config, honors an explicit disabled config, then only deployment config. Ambiguous identity does not select credentials or send. Unit tests cover these cases. | Historical ownership conflict resolution remains open. Per-user config durability and deployment-wide fallback suitability need release review. |
| D024 / P1 | Admin had no durable delivery status after attendance saved. | New admin/HR endpoint returns scoped counts and at most 50 outstanding jobs. Employee role is denied in MySQL HTTP tests. Attendance panel fetches only on request, shows loading/error/previous-result states and up to eight records with stable IDs. | Read-only status, no resend action; changed native UI is not phone-verified. |
| D025 / P1 | Pending push retries reused saved reminder text/expiry without checking a later schedule edit, disable or reassignment. | Before delivering a batch, refresh resolved shifts; for each reminder re-read attendance and recompute due time/text/expiry. Hold not-yet-due jobs without consuming their daily key. Actual scheduler adapter tests cover moved start/end, disabled/non-working-day/reassigned users, completed attendance and changes between scan and delivery. | Point-in-time revalidation, not an atomic lock across network delivery; subsequent edits, already accepted pushes, local backup expiry and cancelled-event reactivation remain open. |

### Delivery and race design

```mermaid
flowchart LR
  A[Approved employee attendance / HR approval] --> L[Canonical attendance lock]
  L --> T[One MySQL transaction]
  T --> E[Attendance evidence / review audit]
  T --> Q[Durable delivery job]
  Q --> W[Worker claims job]
  W --> I[Verified owner and integration config]
  I --> R[One bounded remote request]
  R --> OK[2xx transport acknowledgement]
  R --> U[Unknown outcome: hold for reconciliation]
  I --> P[Known pre-send issue: retain for retry]
  Q --> UI[Scoped on-demand admin status]
  S[Shift cutoff] --> L
  L --> C[Company schedule row lock]
  C --> V[Validate current schedule and active attendance]
  V --> SC[Commit reviewable system close]
  SC --> B[Broadcast after commit]
  CE[Workspace edit] --> C
```

Jobs are unique by attendance ID, contain references/status rather than duplicated route data, and store generic error reasons without credentials or remote response bodies. Worker checks run every 30 seconds and scan at most 25 eligible jobs per pass. Requests have a 15-second timeout and no automatic redirects. Pending configuration problems retry after five minutes. An earlier undelivered job for the same queued canonical owner holds later queued jobs. This is ordering among already queued records, not a guarantee that delayed HR approvals or later identity changes preserve global payroll chronology.

`delivered` means HTTP 2xx transport acknowledgement only. It is not verified payroll acceptance. An interrupted worker may have transmitted already, so expired claims become `uncertain`. This conservative choice avoids assuming an external endpoint implements idempotency. It can require human reconciliation even when a request was never sent; safety and visibility take priority over speculative automatic replay.

### Schema and rollout boundaries

The new table is additive, InnoDB, with explicit `utf8mb4_unicode_ci` matching the attendance table, primary key on attendance ID and due-status index. Initialization runs before attendance transactions to avoid DDL implicit commits. First disposable MySQL run caught a collation mismatch from relying on its default; final isolated runs use the explicit collation successfully. No production schema or database was changed.

Before release: validate the deployed attendance collation/schema and privileges; stage the additive table; validate payroll payload, identity mapping, endpoint scope and remote receipt/idempotency behavior in a test workspace. Coordinate all attendance-writing server instances. Old instances do not enqueue jobs, and mixed-version old writers can still use the old direct-send path. Retain the table on rollback and pause workers as part of the release runbook; do not drop queued evidence or blindly backfill/replay historical attendance. An audited reconciliation and retry operation is still required before describing the full payroll lifecycle as complete. Non-MySQL mode retains its existing direct-send fallback and does not gain durability from this work.

The transaction design follows [AWS transactional outbox guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html): persist the event with the business write and account for duplicate delivery. Schedule/edit exclusion uses [MySQL 8.4 locking reads](https://dev.mysql.com/doc/refman/8.4/en/innodb-locking-reads.html); `FOR UPDATE` locks remain until transaction completion. Those sources support the design, while the repository-specific behavior is exercised by the tests above. [Expo push delivery documentation](https://docs.expo.dev/push-notifications/sending-notifications/) distinguishes accepted tickets from downstream receipts; neither is proof the employee saw the reminder. Provider receipt storage/monitoring remains open.

### UX and measurable results

Attendance adds a compact **Payroll sync** panel for admin/HR: **View status / Refresh**, waiting/sending/review counts, and account/attendance IDs for reconciliation. The button has a 44-point minimum height and a named accessible action. Failed refresh retains prior data with an explicit warning. Account/workspace key changes remount the panel so old responses cannot populate a new scope. It introduces **zero automatic status requests**, caps displayed rows at eight and returns at most 50 outstanding records. These are source bounds, not measured frame times or battery improvements. No phone screenshots, changed-code device tests, APK size or before/after native performance measurements were produced this stage.

### Validation and next work

- Full regression suite before the reminder extension: **209/209 pass** (`stage12-tests-final.txt`). Final sequential run after the extension: **213/213 pass**, zero failures/skips (`stage12-tests-sequential.txt`). Includes send/config/identity, post-commit broadcast and queued reminder revalidation. An intervening parallel rerun failed three test subprocesses with host allocation failures while typecheck ran; those failures are retained in `stage12-tests-verified.txt` and do not count as passes. Initial reminder tests also needed to distinguish an intentionally rejected push-ticket warning from a scheduler error; assertions were corrected without disabling coverage.
- Final isolated MySQL acceptance: **29/29 groups pass** (`stage12-mysql-final.txt`), including concurrent partial company edits. Only generated users/workspaces and mocked external sends; owned disposable container removed. No production DB or external payroll endpoint used.
- Final typecheck passed (`stage12-typecheck-verified.txt`). Whole-tree lint passed with **0 errors / 55 warnings**, unchanged warning count from Stage 11 (`stage12-lint-verified.txt`). The first lint run found two duplicate-import warnings introduced in the integration script; imports were consolidated, without disabling rules. Backend compilation passed at **512.9 KiB**, versus Stage 11's 500.0 KiB (`stage12-server-build.txt`); this is backend bundle size, not APK size or runtime performance. Git whitespace check passed with Windows CRLF handling. No native build/export/install.
- Existing worktree changes, including the user-owned deletion of `server/services/hgvh`, remain preserved. No push, deployment, phone settings or attendance records on a live system.

Still open: remote receipt lookup and audited reconciliation/requeue; historical replay decisions; reminder enqueue versus schedule changes and local backup expiry; system-close notification atomicity; rejected-close payroll correction; administrator identity-conflict workflow; remaining UI/navigation/text-scale acceptance; production-like query plans and device performance. Hours-long GPS-gap causes remain unproven by a known-movement phone trace. The previous stage's installed-phone snapshot is not evidence for this changed source.

## Stage 13 — Reviewed payroll retry and remaining reminder races (2 December 2026)

This stage implements six additional source corrections/improvements. Final validation is recorded below; none is an external-payroll, changed-APK or production verification claim. All work remains in `D:\Enterprise-Suite-Pro`.

### Evidence-backed changes

| ID / priority | Confirmed gap and reproduction | Implemented behavior | Evidence boundary |
|---|---|---|---|
| D026 / P0 | An uncertain delivery had no audited decision path. Blindly setting it pending could duplicate an accepted remote event; competing reviewers could disagree. | Admin/HR records received confirmation or a verified nonreceipt retry, with an evidence reference, reason, expected attempt count and request ID. Attendance approval, queued owner, job status and current HR workspace are checked. One transaction writes the audit and changes delivery state. Replaying the same decision returns its prior result without repeating its effect. | Real MySQL HTTP concurrency, stale attempt, role/scope, active-send, unapproved attendance, changed owner and rollback tests. Evidence is a reviewer's explicit attestation, not automatic remote receipt verification. |
| D027 / P1 | The status panel could neither perform reconciliation nor locate older/acknowledged deliveries hidden beyond its first page. | An explicit review form, selected decision, evidence/reference fields and confirmation; exact attendance-ID search; accessible audit history; eight more rows per local expansion. Unknown-response retry retains its request ID. Saved decisions remain visibly saved even when status refresh fails. | Actual panel callbacks tested through React/native adapters: no mount polling, double-tap coalescing, request-ID reuse and no late publication after unmount. Phone layout/text scales remain unverified. |
| D028 / P0 | A queued historical owner could resolve to a different canonical account later, selecting that replacement account's integration config. | Compare the resolved identity with the queue's original canonical owner before config lookup. Hold conflicts with a distinct reason, surface administrator review in the panel, and return a conflict response for ambiguous reconciliation identity. No route/history/account IDs are rewritten. | Unit and MySQL worker tests verify no remote send on a conflict. A full audited account-identity resolution workflow is still open. |
| D029 / P1 | Cancellation wrote `sent_at`, consuming an unsent event's daily deduplication key. Stale delivery workers could acknowledge a replacement attempt. | Separate cancellation timestamp; revive only cancelled, unsent events when a schedule is valid again. A unique claim token is checked before send and acknowledgement; cancellation invalidates the claim. Already accepted events stay deduplicated. | Scheduler adapter tests cover cancellation/revival, accepted-event preservation, cancellation before send and a replaced claim before acknowledgement. MySQL checks cover additive columns and revival SQL. Provider duplicates and changes after the final check remain possible. |
| D030 / P1 | A server exit after cutoff commit but before notice enqueue could permanently lose the auto-close notice. | Production cutoff insertion now queues its notification on the same connection and transaction. Failed enqueue rolls back the close; broadcast follows commit. The scheduler's compatibility enqueue is idempotent. | MySQL failure injection observes no checkout or success broadcast, then one committed close/notice on retry. No old notice backlog is automatically replayed. |
| D031 / P1 | Reminder expiry was enforced only before the server send. Provider redelivery or local presentation could occur after its useful window. | Pass the applicable end/cutoff as Expo `expiration` and notification data. Transport refuses already expired messages. Local backups include expiry; the foreground presentation gate rejects expired/malformed windows without consuming the deduplication key. | Actual transport with fake HTTP and presentation-gate tests. Native OS presentation while the app is closed is not proven; local scheduling metadata does not remotely cancel already scheduled Android notifications. |

### Payroll flow and decision safety

```mermaid
flowchart LR
  U[Unknown remote outcome] --> H[Hold delivery]
  H --> R[Admin / HR verifies remote system]
  R --> E[Reference + reason + explicit decision]
  E --> L[Canonical attendance lock]
  L --> J[Lock delivery row and current HR workspace access]
  J --> V[Check attempt, approval and verified owner]
  V --> T[Commit audit and delivery state together]
  T --> D[Received confirmation saved]
  T --> Q[Verified nonreceipt retry queued]
  Q --> W[Existing claimed delivery worker]
  W --> H
  W --> A[Transport acknowledgement]
```

Reconciliation does not submit a remote request in the HTTP handler or alter attendance/worked-time/payroll amounts. Retry re-enters the existing durable queue; disabled/missing configuration still prevents transmission. A request ID is bound to the actor, attendance record, attempt, decision and evidence. It cannot be reused with different content. A recorded replay is distinguished in the UI from a newly saved decision. Reconciliation of a still-active send or a changed attempt returns a refresh conflict.

The remote endpoint has no documented receipt-lookup contract in this repository. The implementation deliberately asks the reviewer to verify the attendance ID in the external system and provide a receipt/support-case reference. A claimed nonreceipt can still be wrong, or a remote system can process a delayed request after the check. Before release, validate the real endpoint's identity mapping, receipt lookup, idempotency and eventual-processing behavior using approved test accounts. Do not describe this human workflow as remote exactly-once delivery.

The API uses `POST /api/attendance/delivery/:id/reconcile`, scoped `GET /api/attendance/delivery/:id/history`, and an optional exact `attendanceId` filter on the status endpoint. A missing durable HR assignment denies a reconciliation decision, even if the cached request user still lists that workspace. The workspace row is locked through commit. Full retention/rate-limit review and large-table query plans remain item 36.

### Reminder races, migration and compatibility

Additive schema: `lff_attendance_delivery_audit` stores request/attendance/actor IDs, decision, expected attempt, before/after state, evidence reference, reason and creation time. It contains no copied route or credentials. The shift-event table gains nullable `cancelled_at` and `claim_token` via the existing information-schema migration path. Initialization runs before transactions. No production migration was executed.

Existing `sent_at` values are preserved. Older versions used that field for both cancellation and acceptance; the new code cannot safely distinguish those historical cases, so it does not blindly reopen them. Deploy compatible scheduler instances together: old workers ignore the new cancellation/claim columns. A schema rollback should retain audit and queued evidence. Existing expired-worker and post-network ambiguity limits still apply; the claim check cannot retract a request already in transit or a notification already shown.

Auto-close notice enqueue now shares the cutoff transaction. This covers new closes through the updated production scheduler, not historical missing notices. Notification provider acceptance remains distinct from delivery to the employee. [Expo's message format](https://docs.expo.dev/push-notifications/sending-notifications/#message-request-format) supports expiry on queued delivery; its [delivery-guarantee description](https://docs.expo.dev/push-notifications/sending-notifications/#delivery-guarantees) still allows failed or duplicate delivery. Provider receipt monitoring remains open. No GPS sampling policy, native permission, geofence setting, or Nominatim/Valhalla integration was changed.

### UX/performance evidence and verification log

The payroll panel remains opt-in: zero fetches on mount, one request for a double-tapped decision, no network request merely for typing a search or expanding local rows. Exact-ID lookup can retrieve acknowledged records and their audit history; default results prioritize uncertain deliveries and cap at 50. Counts are scoped to the same search. These are source and operation-count improvements, not measured phone latency or battery savings. The expanded form uses named fields, visible selected states, explicit confirmation and at least 44-point buttons. UI screenshots and large-text/native interaction remain pending an authorized updated APK.

Initial evidence: 219/219 regression tests passed and two additional panel tests passed. The first MySQL expansion passed 33 groups. A later rerun found Docker Desktop unavailable; it was started again for the isolated fixture, and the 33-group rerun passed, including the final search/scoping and cancellation-revival SQL checks. The owned generated containers were removed. A subsequent identity-conflict worker group and final checks are recorded below when complete.

Final regression run: **221/221 pass**, no skips or failures (`stage13-tests-final.txt`). Final MySQL run: **35/35 groups pass** (`stage13-mysql-final-scope.txt`), including the identity hold and a real concurrent HR workspace revocation that blocks until the decision commits. Generated fixture container removed. Final **typecheck passes** (`stage13-typecheck-verified.txt`); whitespace check passes with CRLF handling. Whole-tree **lint passes: 0 errors / 55 warnings**, unchanged warning count (`stage13-lint.txt`). **Backend compilation passes: 524.0 KiB** (`stage13-server-build.txt`), versus 512.9 KiB in Stage 12. This is backend bundle size, not an APK or runtime-performance measurement. These checks exercise local source and isolated fixtures, not production or Android.

Typecheck caught a concurrent user edit appending `ggggg` to `server/services/field-geospatial.ts:38`. It was not overwritten without consent. The user explicitly authorized removing only that stray token; only the token was removed and typecheck then passed. That incidental edit is not counted as a new product fix. The user-owned deletion of `server/services/hgvh` and other prior edits remain preserved. No APK build/export/install, push, deploy, production attendance/payroll record or production schema change occurred.

Remaining priorities: real payroll receipt/idempotency acceptance and reconciliation operations; audited identity-conflict resolution; push receipts and closed-app/local-backup behavior; reminder edits after the final pre-send check; rejected-close correction/payroll rules; broad UI/navigation/text-scale work; and representative backend/device profiling. The reported hours-long GPS gaps still require a known-movement phone trace to establish their actual cause.

## Stage 14 — reviewed identities and push receipts (2 December 2026)

The specific-fix ledger advances **31 → 37 (+6)**; the original 40-item checklist remains **27 source-covered / 13 open**. These counters answer different questions. This stage completes six bounded source corrections, including the admin review and receipt-monitoring workflows, but does not finish every identity consumer, native notification behavior, UI flow or performance measurement in their parent items. No open item was removed to increase the count. This is not production acceptance.

### Confirmed defects and corrections

| Ledger | Severity | Reproduction / observed cause | Change and evidence |
|---|---|---|---|
| D032 | P1 | Approved historical aliases with conflicting canonical candidates had no reviewed recovery path. A review without version checks would also race account activity and other administrators. | `identity-resolution.ts`, its routes and `AccountRecoveryPanel.tsx` add explicit target/evidence/impact confirmation, immutable audit plus current mapping in one transaction, stable request IDs, expected prior decision, fingerprint validation and canonical attendance locks. MySQL covers competing decisions, lost-response replay, reassignment, rollback, stale evidence and namespace collisions. |
| D033 | P1 | Recovery rejected a current numeric account merely because another current account shared its email; directory isolation alone did not make individual recovery usable. | Individual/bulk recovery keeps current numeric accounts separate. Only specifically reviewed non-numeric aliases attach to a chosen account; unreviewed aliases fail closed. MySQL and directory tests verify parity, isolation and candidate removal. |
| D034 | P1 | Push transport counted Expo tickets but discarded their IDs, so later provider rejection could not be observed. | `push-receipts.ts` persists tickets and checks receipts using bounded claimed batches, backoff, lease recovery and expiry. Admin status exposes aggregate outcomes, not device tokens. MySQL uses fake provider responses, not real notifications. |
| D035 | P1 | A token rejection could disable a registration that had refreshed or changed owner after transmission. | Capture registration identity before sending; retirement compares token, user, device and registration timestamp. Re-registration advances its timestamp even within the same millisecond. Both immediate-ticket and delayed-receipt paths use the conditional update. |
| D036 | P1 | A post-send receipt-store error must not convert an already accepted push into a failed send and trigger replay. | Acceptance counting is separate from receipt persistence. The fault-injection test returns one accepted result and zero failures after one transmission even when receipt storage fails. This does not eliminate transport-timeout ambiguity. |
| D037 | P1 | The existing auth middleware reads role from JWT; using that alone for the new review endpoints would allow revoked administrators until token expiry. | New identity-preview/decision and receipt-status routes verify current durable admin authority. Identity commit rechecks under a shared role-row lock. MySQL denies a stale admin claim after durable revocation. This does not claim a completed audit of every older endpoint. |

Root causes above are confirmed in source and regression fixtures. None establishes the cause of the reported hours-long GPS gaps; that still needs a known-movement trace through callback, filter, queue, upload, API and map.

### Identity decisions, limits and compatibility

The review form accepts approved historical app IDs and `access_…` request IDs. It does not permit current or retired numeric owners to be reassigned. The reviewer selects a current candidate supported by the same approved full-email group, records an external evidence/case reference and reason, and explicitly acknowledges the historical-data effect. The fingerprint detects changed candidate/source evidence; it is a version guard, not proof of the human's identity judgment. Raw attendance, route, access and policy records are not rewritten by the decision.

`lff_identity_resolutions` holds the current reviewed association; `lff_identity_resolution_audit` retains decisions, actor, prior/selected target, reference and reason. Initialization is additive and happens before transactions. Both tables use InnoDB. The decision locks the source review and sorted candidate attendance locks, then rechecks the group inside the transaction. Existing attendance operations already re-resolve their owner after obtaining that same canonical lock. Failed mapping writes roll the audit back. Concurrent decisions yield one success and one refresh conflict. A replay with the same ID and content does not insert another audit row; changed content is rejected.

Approved app IDs and access-request IDs can collide in the shared historical namespace, including across different emails. Reviewed evidence includes those cross-email collisions and refuses that alias rather than guessing. Individual and batched reads use equivalent evidence. A changed or deleted candidate invalidates the prior review; the remaining account cannot silently inherit its aliases. A stale sibling decision also blocks both the account and its reviewed alias consistently.

Still open: missing/deleted approval evidence, changed-email ownership that cannot be proven by this workflow, numeric remapping, identically recreated IDs with identical metadata, and consumers such as account provisioning/policy migration that have independent conflict rules. There is no account merge or login/authentication reassignment here. Do not describe this as recovery of arbitrary deleted histories. Canonical saved policies retain their existing precedence over historical policies.

Deployment requires compatible identity readers on **all** backend instances before enabling reviewed decisions. Older instances do not understand the mapping table. Retain mappings and audit on rollback; do not return traffic to readers that ignore committed reviews without an explicit compatibility plan. No production schema change or rollout occurred. Existing optional-table reads tolerate an absent mapping table during source rollout; permission/connectivity errors still propagate.

### Push receipts and delivery boundaries

```mermaid
flowchart LR
  A[Employee reminder or alert] --> B[Snapshot device registration]
  B --> C[Expo push send]
  C --> D[Persist accepted ticket ID or rejection]
  D --> E[Claim due receipt rows]
  E --> F[Expo receipt lookup]
  F --> G[Provider handoff, rejection or pending]
  G --> H[Admin aggregate status]
  G --> I[Conditional retirement of the original registration]
  E --> J[Lookup retry or 24-hour unconfirmed status]
```

The worker starts on the MySQL backend, checks once per minute, and claims at most 100 due tickets per pass. First lookup is delayed 15 minutes; unsuccessful/missing results back off from five minutes to one hour. Pending/checking tickets older than 24 hours become **unconfirmed**, not delivered. Expired leases are reclaimable; old workers cannot overwrite the new claim or deactivate a device. Provider errors are reduced to a known error code; raw provider error payloads are not exposed in the admin response.

These intervals follow [Expo's official receipt guidance](https://docs.expo.dev/push-notifications/sending-notifications/): check receipts around 15 minutes after sending, before their 24-hour retention window. A successful receipt means handoff to FCM/APNs, not arrival on the phone or a read acknowledgement. Expo also documents `DeviceNotRegistered` handling and delivery limitations on that page. The legacy internal `delivered` send-result field still counts accepted Expo tickets for compatibility; the new UI calls the later success a **provider handoff**.

The private receipt table stores ticket/token and registration identifiers needed to diagnose outcomes and safely retire registrations. Admin UI receives only seven-day aggregate counts. It contains no copied route coordinates, attendance photos or credentials. Retention/rate limits and representative database query plans remain item 36; seven-day display scope is not automatic deletion of older records.

Limits: a process crash or database outage between provider acceptance and saving its ticket can still lose receipt visibility. Such sends must not be blindly replayed; the implementation logs a bounded warning. Receipt polling never resends the notification. A lost send response, mixed accepted/rejected recipients, queued notification already in transit, force-stop, OEM restrictions and closed-app local backups remain separate delivery/dedup boundaries. The worker's bounded throughput and provider behavior still need production-volume acceptance. No live Expo/FCM/APNs service was exercised here.

### UX and measured operation counts

The admin Account & Access screen adds one collapsed **Account recovery and notification status** section. Its expanded flow is: historical ID → load evidence → select a clearly marked account → reference/reason → impact confirmation → save. It shows conflicts and errors, previous decisions, and a success message directing the admin to refresh dependent views. There is no preselected owner. Current numeric IDs cannot be reassigned in this form. Receipt counts load only on **Refresh receipt status**, with explicit wording that handoff is not employee receipt/read confirmation.

Callback tests observe **zero mount or typing requests**, **one mutation for a double tap**, the same decision ID after a lost response, and ignored late results after account/workspace unmount. The form provides named inputs, radio/checkbox states and minimum 44-point buttons. This is a source/callback UX review, not a screenshot or native accessibility acceptance test. The broader simplification of access, visits and workspace setup remains open; no decorative redesign was performed.

Before/after operation evidence: roster policy recovery used three batched evidence queries; with reviewed mappings it uses **four total for 500 accounts**, still not one lookup per employee. Review-specific cross-namespace probes are limited to the relevant group's source IDs. Ordinary individual recovery adds a mapping lookup; duplicate-email review paths require additional evidence queries. These are correctness costs, not claimed speed gains. The new panel adds no polling. No phone frame-time, CPU, RAM, network, battery or APK-size improvement was measured.

### Verification and handoff

The first Stage 14 full run had 11 failures: existing fake databases did not recognize the new resolution query, and the old direct-account ambiguity expectation needed replacement with explicit isolation plus unresolved-alias rejection. Those tests were repaired without weakening the historical ownership guards. Focused rerun: 41/41. Final full run: **230/230**, zero failures/skips (`stage14-tests-final.txt`).

Final disposable MySQL run: **44/44 groups**, up from 35 in Stage 13 (`stage14-mysql-final.txt`). New groups cover review concurrency/replay/remap, audit rollback/attendance locks, revoked admin claims, deleted candidates, cross-email namespace collisions, receipt outcomes/registration races, worker failure/expiry, lease reclamation/stale acknowledgements and admin-only aggregates. The runner creates only its own loopback MySQL 8 fixture and removes the owned container. It does not load production environment/database URLs. Provider HTTP and payroll requests are fake.

Final typecheck passes (`stage14-typecheck-final.txt`). Whole-tree lint passes with **0 errors / 54 warnings** (`stage14-lint.txt`), and targeted lint passes on the final identity/receipt/panel changes (`stage14-lint-final-changes.txt`). Backend compilation passes at **547.7 KiB** (`stage14-server-build.txt`), versus 524.0 KiB in Stage 13. Whitespace checking passes with CRLF handling. Backend bundle size is not APK size or runtime performance. No native APK build/export/install, phone setting change, force-stop, data clear, production attendance/payroll write, push or deployment occurred. There was no updated-phone validation in this stage. Existing user work, the user-owned `server/services/hgvh` deletion, and Nominatim/Valhalla integrations remain preserved. GPS capture frequency was not reduced.

Next implementation priorities are calmer access/visits/workspace flows with render/request measurements, remaining provisioning and migration identity paths, post-check/partial-send reminder boundaries, and query/retention/security review. Release still requires approved test accounts/workspaces, an authorized updated APK later, the physical-device matrix and known-movement/full-shift evidence, real payroll/provider test acceptance, schema compatibility and rollout/signing checks. A true force-stop cannot be promised continuous capture or guaranteed notification delivery.

## Stage 15 — access, visits, workspace UX and remaining identity writes (2 December 2026)

Specific fixes/improvements advance **37 → 44 (+7)**. Broad checklist remains **27 source-covered / 13 open**. This stage improves three critical screens and fixes measured work and identity-write defects; it does not certify a production-ready UI or device performance. The open bundles still include native UI acceptance, remaining destructive identity paths, tracking evidence and release checks.

### Baseline and measured comparison

Root reconfirmed: `D:/Enterprise-Suite-Pro`. Starting dirty status is retained in `.audit/2026-12-01/stage15-status-before.txt`; the user-owned `server/services/hgvh` deletion remains. No applicable AGENTS instructions were found in the repository scan. Earlier package/device baseline remains historical evidence; no updated APK or device behavior was tested in this stage.

A deterministic harness executes the actual screen JSX and callbacks with fake React hooks, APIs and native adapters. The baseline used 200 employees and 10 workspaces. The counts below are constructed JS host elements/Pressable controls, not native views measured on a phone, elapsed screen latency, or battery usage. Nested imported components are treated consistently as opaque nodes in both runs.

| Initial view / work | Before | After |
|---|---:|---:|
| Access constructed elements | 12,626 | 302 |
| Access Pressable controls | 4,001 | 28 |
| Access eager geofence requests | 10 | 0 |
| Workspace constructed elements | 131 | 82 |
| Workspace Pressable controls | 22 | 12 |
| Workspace text inputs | 10 | 0 until Add/Edit |
| Supervisor visits constructed elements | 447 | 15 |
| Supervisor visits Pressable controls | 207 | 3 |
| Supervisor visits text inputs | 4 | 0 until Assign visit |

Evidence: `stage15-baseline.txt`, `stage15-after.txt`, and `tests/screen-workflows.test.ts`. Access's five core reads remain; the removed startup requests are the ten per-workspace geofence reads. Opening office assignments still requests the relevant offices. Visit reload tests observe one roster fetch across two ordinary same-scope reloads, a second fetch on explicit refresh and another after scope change. Assignments themselves still refresh each time. The five-minute roster cache is bounded to one account/role/workspace scope and manual refresh bypasses it.

### Implemented changes and UX descriptions

**Access (D038/D039).** People appear as summaries with name, saved role/workspaces, account ID and an Edit access action. Search covers the complete loaded roster by name, account, email or workspace; initially 25 matches render, with Show more. One editor opens at a time. Its existing role choices, workspace selected chips, Live Tracking, Auto-checkout, Save Access, session reset and delete capability remain. Collapsing/filtering does not delete drafts; unsaved markers remain on visible summaries. Saving a workspace now signals a roster refresh instead of remounting the access panel and discarding drafts. Changing account/workspace still remounts the scoped panels.

Office assignments are collapsed and requested only on demand. An unloaded count is not shown as zero. Loading and failure are explicit; failed refresh cannot enable stale assignment edits or masquerade as an empty office list. In-flight loads are invalidated on disposal. Pending registrations and large expanded geofence membership lists are not fully virtualized in this stage.

**Workspaces (D040/D041).** The initial view lists existing workspaces and Add workspace. The form opens for Add/Edit, with Close/Resume draft behavior and an explicit cancel for an edit. Existing office/shift settings remain available. Edit waits for both fresh workspace and geofence evidence before enabling the form. An earlier A edit, cancelled edit or late GPS result cannot replace workspace B's data. A failed geofence read no longer silently becomes an empty office that could be recreated. Search/GPS results are fenced by the edit context; the Nominatim fallback remains in place.

Save has an immediate in-flight guard. When the workspace write succeeds but office setup/readback fails, its returned ID is retained and the UI reports the partial state. Retry updates that workspace instead of creating another. If office setup succeeded but session refresh failed, the message says the workspace and office were saved. Disposing the account panel prevents later steps of the old save from starting under a new session. This is not a cross-API transaction: a lost create response, app termination or logout between the two writes can still leave a workspace needing office repair. Existing geofence recovery behavior and raw server records are retained.

**Visits (D042/D043).** The visit list is primary. Supervisors open Assign visit only when needed; Close/Resume retains the local draft. The assignee picker is searchable, renders 25 matches initially, shows selected state and offers Show more. Dates, notes, map picking, scheduling, navigation, start/complete and cancellation remain. Employee screens do not gain an admin assignment form.

The screen is keyed by account, role and workspace. Async refresh/assignment responses are fenced to that scope. Refresh errors appear inline and retain same-scope previously loaded visits rather than reporting a false empty list or treating failed attendance lookup as a successful checkout. Explicit refresh bypasses the roster cache. A double-tapped assignment sends once. The presentation clock pauses when the screen is hidden or the app is backgrounded; this timer is not a tracking/background-execution mechanism. Native navigation, large-text layout and actual provider behavior still need phone checks.

### Identity correction and remaining release blockers

**D044 — confirmed shared-email write defect fixed.** `EmployeeAccessPanel` previously hid a distinct current account sharing the admin's email. Server Save Access also used email-wide updates for `lff_users`, `lff_employees` and approval requests, and mixed email/login values into geofence identity lists. A correct canonical read did not make those writes isolated.

Save Access now resolves reviewed historical IDs before selecting the current account, rechecks identity under the attendance lock, and updates only verified aliases. Approval-request IDs are derived from verified `access_…` aliases. Unreviewed same-email sources are not granted role/workspace changes. Own-account protection remains, including the verified alias set; a distinct numeric account is not treated as self solely by email. The actual MySQL HTTP test saves through both numeric and reviewed historical ID, confirms the chosen app/request changes, confirms unrelated same-email rows retain their role/workspace, and confirms self-demotion remains denied. This is a transaction-boundary and identity correction, not merely suppression of an error message.

The next identity audit uncovered the following **confirmed unsafe source paths**, which are not counted as solved and must block release until fixed/tested:

| Open defect | Severity / confidence | Evidence and reproduction scenario | Next correction |
|---|---|---|---|
| Delete/reset can select or affect another same-email account | P0; high confidence from SQL, production occurrence not established | `server/routes/users.routes.ts` delete and reset endpoints still select with `id OR email OR login LIMIT 1`. Delete performs email/name-wide cleanup; reset includes email in session revocation. Two non-admin accounts sharing an email demonstrate the ambiguity. No real account deletion/reset was executed. | Resolve explicit/verified aliases, check current actor/self/protected-account authority, scope every mutation and audit by those IDs, and test unrelated same-email accounts plus stale IDs. Do not apply a broad email cleanup as a recovery shortcut. |
| Deactivation's attendance close lacks truthful review metadata and shared transition serialization | P0; high confidence from source, race not reproduced on a live system | The delete path reads latest attendance then inserts a checkout marked `source='manual'`, `approval_status='approved'`, with a system-deletion explanation only in notes. The multi-step path also swallows several write failures and does not share the verified Save Access transaction/attendance lock. | Move deactivation and its system close into a scoped, audited transaction/attendance lock, distinguish source/reason/review status, preserve payroll review, and test manual/geofence/deactivation races and failure rollback. |

These defects stay inside open work items 23/26/36; the broad count is not an exhaustive count of individual bugs. The controls were not newly introduced here, and neither hiding them nor reporting all identity work finished would fix the cause. No production mutation was used to investigate them. Also still open: remaining provisioning/migration consumers, missing/recreated historical evidence, auth/session ambiguity beyond this Save Access path, and representative query/retention/security review.

### Validation, preservation and release boundary

The new screen suite covers bounded rendering/search, lazy offices and read errors, draft retention across collapse/refresh, current-ID self filtering, disposal, competing/cancelled workspace edits, partial-save retry/double taps, post-disposal write prevention, late GPS, scoped visit caching/refresh errors, visibility timers and assignment double taps/old-scope completion. Initial typecheck caught a nullable AppState value; it was corrected. Lint caught a render-time ref assignment and synchronous scope-reset effect; these were replaced by a keyed screen and a commit-phase lifetime guard, without disabling rules or tests.

MySQL: **45/45 groups passed** (`stage15-mysql.txt`), including the new shared-email Save Access acceptance group. The disposable loopback fixture was removed by its owning runner. No production database URL or real provider/payroll action was used. Final full regression: **241/241 pass**, no skips/failures (`stage15-tests-final.txt`); **11/11 new UI/callback tests** also pass in isolation (`stage15-ui-final.txt`). Final typecheck passes (`stage15-typecheck-final.txt`); whole-tree lint passes with **0 errors / 54 warnings**, matching Stage 14 warning debt (`stage15-lint-final.txt`). Backend compilation passes at **548.1 KiB**, compared with 547.7 KiB in Stage 14 (`stage15-server-build.txt`). This bundle size is not APK size. Final whitespace check passes with CRLF handling (`stage15-whitespace.txt`).

No APK build/export/install, deploy, push, permission/settings change, phone data erasure or device reboot occurred. No updated-phone screenshots or text-scale acceptance is claimed; the descriptions above are source/JSX review. Existing user edits and the deleted `server/services/hgvh` remain preserved. Capture frequency and attendance GPS-evidence rules were not reduced. Existing Nominatim and Valhalla integrations remain available. Broad item 03—the actual cause of known-movement GPS gaps—still requires its device trace.

## Stage 16 — exact account actions, deactivation audit and quieter UI (2 December 2026)

Scope stays in `D:\Enterprise-Suite-Pro`. The prior dirty worktree, including Account & Access work and the user-owned deletion of `server/services/hgvh`, is retained. No APK/native export/build/install, production write, deployment, push or phone-setting change was performed.

### Confirmed defects and corrections

| Priority | Evidence / reproduction | Correction and boundary |
|---|---|---|
| P0 | Delete/reset selected the first numeric account matching ID **or** email **or** login, then cleaned up by shared email/name. A stale ID or shared email could affect a different account. | Both HTTP actions now require an account ID, recover only verified historical aliases, check supplied email/login against that account, and recheck durable administrator authority. Unknown IDs and stale metadata fail explicitly. Current same-email accounts stay separate. |
| P0 | Deactivation independently updated/deleted several tables, swallowed failures and inserted an approved manual checkout outside the attendance lock. | One canonical attendance lock and transaction cover sessions, disable markers, policies, office membership, system closes and immutable operation audit. Injected audit failure rolls everything back. Concurrent repeats produce one close per open workspace. |
| P0 | Removing/rejecting approved identity evidence would break later historical ownership recovery. | Approved app/request source rows remain. Additive `lff_account_controls` markers disable verified aliases; the current numeric account is disabled. Account & Access excludes these IDs. Login, live attendance and access mutations check disable state under the attendance lock. Historical HR review/reconciliation explicitly remain permitted. |
| P0 | JWT middleware previously checked signature/expiry only; a reset session could still call protected APIs. Tokens issued in the same second could also be identical. | MySQL-backed HTTP authentication checks exact-ID active session, device and stored token hash, plus deactivation. DB failure returns retryable 503. New tokens have a random nonce. Login issuance shares the attendance lock. WebSockets check on connection and nominally every 15 seconds; this is not instantaneous revocation of an existing stream or cancellation of in-flight requests. |
| P1 | A lost reset response and repeated confirmation could revoke a subsequently renewed session. | Stable operation IDs, payload/actor/target-bound audit replay and immediate UI double-tap guard. A confirmed new reset gets a new ID. In-memory pending IDs survive retry within the mounted panel; remount/restart recovery of an uncertain UI action remains a limitation. |
| P1 | System deactivation needed a distinct attendance/payroll interpretation. | Checkout uses `action_source=account_deactivation`, actual server close time, `auto_closed_needs_review`, pending approval, reason and audit link. No invented GPS fix or midnight checkout. Legacy transport enum uses `synced`, never `manual`; `action_source` carries the reason. HR/admin-only review and direct payroll sync gates include this source. No payroll delivery job exists before approval. |
| P2 | Shared blue gradients/orbs, a tall login header, repeated account workspace cards and oversized titles increased visual weight. | Neutral light/dark canvas, flat sign-in button, compact headers and account profile, one display of workspace/office information, restrained title weights. Account, workspace and attendance action touch areas are at least 44 where changed. System font scaling is preserved. Map/navigation capability and selected-state accents remain. |

Control flow added in this stage:

```mermaid
flowchart LR
  UI[Confirm deactivate / reset + operation ID] --> ID[Verified ID and historical aliases]
  ID --> Lock[Canonical attendance lock]
  Lock --> Tx[Transaction: current admin + exact target]
  Tx --> Session[Revoke exact sessions / push registrations]
  Tx --> Disable[Deactivation: retain evidence + disable aliases / policies]
  Tx --> Close[Close open workspace attendance for review]
  Tx --> Audit[Immutable action audit]
  Audit --> Commit[Commit or rollback together]
  Commit --> Gate[HTTP session gate / login and attendance lock checks]
  Close --> HR[Explicit HR review]
  HR --> Delivery[Existing durable payroll delivery queue]
```

### UX and measurement boundary

Source review covers login, dashboard, account/access, workspace setup, attendance, visits, tracking/admin map and drawer. Loading/not-found surfaces inherit the neutral theme. Map layers and route capture policy are unchanged. This is a first consistent density/theme pass, not acceptance of every screen at all text scales.

| Source-level observation | Before | After |
|---|---:|---:|
| AppCanvas wrapper/decorative JSX elements, excluding children | 5 | 1 |
| Login header minimum height | 230 | 150 |
| Login brand / visits title font size | 28 / 27 | 22 / 22 |
| Account avatar dimensions | 58 × 58 | 48 × 48 |
| Duplicate workspace/office cards below account identity | 2 | 0; information retained in profile |
| Access reset/deactivate touch minimum height | 36 | 44 |
| Workspace edit touch minimum height | 34 | 44 |

These are code/JSX measurements, **not native frame time, screen latency, battery consumption, APK size or screenshots of the updated app**. Authentication now adds an indexed session lookup per protected MySQL-backed request; representative load/latency measurement remains open. The existing tracking data path and Nominatim/Valhalla integrations are retained.

### MySQL, migration and release limits

The generated loopback Docker MySQL 8 run passed **53/53 groups** (45 previously). Eight new groups cover alias/session isolation and replay, invalid/self/stale-admin requests, actual HTTP routes, rollback on audit failure, concurrent deactivation, app/request-only accounts, HR review after deactivation and shared-email numeric accounts. External payroll/push delivery is not invoked. The owned fixture container was removed. The first attempt exposed mixed legacy/new table collations in the session join; independent indexed parameter lookups now support that fixture without altering legacy table collations. Optional office-table absence is supported; other read/write errors remain fatal to the transaction.

`lff_account_controls` and `lff_account_action_audit` are additive InnoDB tables, initialized before business transactions. No historical ID/source/attendance row is deleted. Existing attendance audit columns are ensured before the transaction. Production migration was **not** run. Rollout requires DDL permission checks, a representative schema copy, backup and coordinated replacement of old servers: old code does not understand disable markers and must not serve alongside or replace the new code after deactivation actions occur. Do not drop the control/audit tables during rollback. Existing sessions without a matching device/token hash will need sign-in again. Legacy clients may omit requestId and remain API-compatible, but separate legacy reset requests cannot share replay protection; the updated client supplies it. A dedicated account-reactivation workflow is not supplied by Save Access.

Final regression: **243/243 pass**, zero skips/failures (`stage16-tests.txt`). Typecheck passes (`stage16-typecheck.txt`). Whole-tree lint: **0 errors / 52 warnings**, down from 54 (`stage16-lint.txt`). Backend compilation passes at **547.9 KiB**, versus 548.1 KiB in Stage 15 (`stage16-server-build.txt`); this is not APK size. Whitespace check exits successfully with existing CRLF conversion warnings (`stage16-whitespace.txt`). An initial screen-harness failure came from Windows line endings; normalizing CRLF in the harness fixed it without disabling assertions. Real-phone visual/text-scale checks, native tracking gap correlation, production-like load and deployed-schema acceptance remain outstanding. Existing broad open IDs remain 03, 08, 19, 22, 23, 26, 32, 33, 35, 36, 38, 39 and 40.

## Stage 17 — reported Account error and tracking restoration warnings (2 December 2026)

### Account rendering — confirmed cause

After the user reopened Account & Access, the phone's LogBox displayed **“Encountered two children with the same key”**. Both adjacent panels in `app/(tabs)/account.tsx` used the identical user/workspace key introduced in earlier UI work. The blank terminal errors were React key warnings. They did not establish that EmployeeAccessPanel's API request itself crashed.

The panels now use distinct `workspace:` and `access:` key prefixes. Keys remain stable when refreshToken changes, preserving drafts, and change on account/workspace changes, preventing old-scope state reuse. A regression executes the real Account JSX and checks uniqueness, refresh stability and workspace reset.

Additional snapshot validation rejects malformed/non-array remote data and duplicate registration/workspace IDs before committing panel state. Tests preserve the previous roster and unsaved edits. Malformed server data is a separately reproduced defensive case, **not** the observed cause of this user's warning.

### Tracking reconciliation — corrections and evidence limits

The restoration catch converted all server/network failures into the same connectivity message and considered cached offline continuation even after a definitive authentication/access/identity rejection. Field transport now preserves HTTP status in a typed error. Restoration stores one bounded, non-identifying reason code and shows distinct guidance for 401, 403, 404, 409 and server failures without exposing response bodies, credentials or employee identity. Definitive rejection stops the native producer and retains the local session/queue. Transient failures retain the existing strictly bound same-owner offline continuation rules.

When attendance is explicitly checked out, local checked-in state is false and no active local segment exists, reconciliation returns stopped without calling restoration. Expo Go with tracking to restore reports its unsupported background runtime before a misleading server error. It does not start capture or erase points. Successful server proof clears the reason code. Capture frequency, manual/geofence checkout and historical queue evidence remain unchanged.

Official boundary: [Expo Location documentation](https://docs.expo.dev/versions/latest/sdk/location/) states that Android foreground/background services are unavailable in Expo Go and background location requires a development build. Expo preview can validate Account rendering but cannot certify the Android background tracking matrix.

Unauthenticated GET checks from this workstation to both configured public services' restoration/policy/attendance-status paths timed out at 15 seconds. Buffered phone logs also contained a prior 35-second backend timeout. This does **not** establish server outage versus network reachability, cold start, endpoint rollout or session configuration. No authenticated business action, production mutation or deployment was attempted. Backend restoration availability remains unverified.

### Verification and phone boundary

Targeted screen/transport/native-orchestration adapters: **50/50 pass**. Full regression: **250/250 pass**, zero skipped/failing tests (`stage17-tests.txt`). Typecheck passes (`stage17-typecheck.txt`). No SQL/backend implementation changed; Stage 16's 53 isolated MySQL groups remain the latest MySQL evidence.

ADB confirmed the connected OPPO CPH2823 running Expo Go, not the installed `com.luminafieldforce` APK. The duplicate-key LogBox was observed directly. A read-only Hermes check showed the phone still running the pre-fix Account implementation. A normal Expo JavaScript reload was requested through React Native DevSettings; it is not a force-stop, data clear, phone reboot or APK installation. The preview then had no debugging target and Expo reported ErrorActivity. Fresh loaded-screen acceptance is **not** claimed; preview reconnection remains needed. Early brief inspector attempts returned zero events because of a mismatched local origin: these are **not** evidence of an error-free app. The matching origin subsequently exposed the buffered warnings.

Progress: **52 to 56 specific source fixes/improvements**, same **27 source-covered / 13 open** broad work items. Existing user changes and the user-owned `server/services/hgvh` deletion remain intact. No APK build/install, settings/permissions change, push or deployment occurred.

Stage 17 final checks: whole-tree lint **0 errors / 52 warnings** (`stage17-lint.txt`); backend compilation **547.9 KiB** (`stage17-server-build.txt`). Final Metro discovery still reported zero preview targets. Next device step is reopening the Expo preview and checking the fixed keys in the loaded runtime. Real background tests remain deferred to a later authorized installed build.

## Stage 18 — connected preview acceptance and restoration timeout recovery (2 December 2026)

### Phone inspection

ADB confirmed the authorized OPPO CPH2823 (Android 16/API 36), running Expo Go 58.0.5 (466). The local packages are Expo 58.0.21, React Native 0.88.1, React 19.3.0, expo-crypto 58.0.7 and expo-modules-core 58.0.28. The user subsequently reported that startup succeeded and requested inspection of the running app instead of continued investigation of the transient missing-ExpoCrypto error. Both connected Hermes runtimes reported ExpoCrypto present. No crypto shim, package replacement or native build was introduced. [Expo Crypto is included in Expo Go](https://docs.expo.dev/versions/v58.0.0/sdk/crypto/); the earlier missing-module cause is not established by its later recovery.

The Account & Access screen was observed on the phone with the profile, workspace list and People & access section rendered. Read-only traversal of the active React fiber tree found **one `workspace:` key and one `access:` key**, confirming that the Stage 17 correction is actually mounted, rather than merely present on disk. Both inspector targets reported zero duplicate-key, missing-ExpoCrypto, ErrorBoundary and other console error events during the short observation windows. This is bounded screen acceptance, not proof of absence of all errors. An initial function-to-string probe returned false because Hermes function stringification did not expose implementation source; it was replaced with actual mounted-tree inspection, not treated as evidence of stale code.

Tracking roster and historical route/timeline screens also rendered; no route coordinates or employee identities are copied into this report. Screenshots are private, ignored `.audit/2026-12-01/stage18-*.png` evidence. One attempted follow-up capture was black after the display went off and is not used as UX evidence. Read-only display checks reported 720x1570 pixels, density 320, font scale 1.0. Other text scales remain untested. Account's workspace block still occupies much of the first viewport; compact hierarchy and the full access-editor tap/save/reload flow remain UI acceptance work. No access, attendance or payroll record was changed during inspection.

### Backend evidence and fixes

Earlier unauthenticated requests to both configured restoration endpoints established TCP/TLS but returned no HTTP response within 20 seconds. Later both health checks returned 200, and restoration/attendance endpoints returned the expected unauthenticated 401. The latest primary checks were **health 200 in 0.437 seconds** and **restoration 401 in 0.282 seconds** from this workstation. These observations establish recovery of public reachability; they do not establish a cold start, database fault, authenticated restoration correctness or phone network latency. No production credentials or business mutations were used. A preliminary environment URL lookup was too broad and also printed public API-key fields to tool output; subsequent probes used explicit public endpoint URLs only. No key values are copied into the report.

Confirmed source defects and corrections:

| ID | Severity / evidence | Reproduction and cause | Correction / boundary |
|---|---|---|---|
| D057 | P1, confirmed transport fixture | First host stalls for the entire eight-second restoration budget, so a healthy secondary host is never attempted. Field transport also ignored the successful host already remembered by attendance reads. | Divide the remaining total deadline across remaining candidates, race both fetch and body read, and share the configured successful-host ordering. Removed configured hosts are excluded. Mutation requests without explicit retry permission remain single-host. |
| D058 | P0, confirmed transport fixture | A 200 response containing malformed JSON became null; an otherwise plausible restoration object with missing `active` passed the old truthiness guard and could be interpreted as checkout. | Reject malformed transport bodies. Restoration additionally requires boolean policy, valid aliases including the requester, and explicit null or complete attendance with matching owner, workspace and valid timestamp. Retry an eligible host within the budget; never return incomplete proof. Unrelated endpoints retain their own validation responsibility. |
| D059 | P0, confirmed route fixture | Restoration collapsed identity conflicts and stored account-disable rejections into HTTP 503, allowing the client to classify a definitive rejection as a temporary outage. | Return typed 409 identity conflict / 403 account disabled; retain 503 for infrastructure failures. Client regression verifies that definitive failures cannot authorize cached offline continuation. Account-disable checking still uses the same stored marker and lock. |

Deterministic transport measurements: a stalled fetch or stalled body followed by a healthy second host resolves after **4,000 simulated milliseconds**, versus the former exhausted 8,000 ms budget without failover. Two stalled hosts still stop at 8,000 ms. A mutation with no retry permission still attempts only one host. These are controlled clock measurements, not observed cellular upload latency. Source queue data, timestamps, sampling frequency and Nominatim/Valhalla integration are unchanged.

### Validation and remaining boundaries

The initial nine targeted transport/host-preference/restoration/account-disable checks passed. A subsequent missing-attendance regression failed before the endpoint validator was added (`stage18-restoration-before.txt`); the final full regression is **258/258 pass**, zero failed or skipped (`stage18-tests.txt`). Isolated MySQL **53/53 groups pass**, `productionDatabaseUsed:false`, and the owned disposable container was removed. Backend compilation passes at **548.4 KiB**. Whole-tree lint passes with **0 errors / 52 existing warnings**. Final typecheck and changed-file lint after the last validation edit are recorded below when finished. No APK build/install, production migration, push, deployment, app-data erasure, force-stop, reboot or device setting/permission change occurred. USB forwarding and normal preview opening were used for the authorized reconnection.

Broad open items are unchanged: native tracking across a real shift, known-movement gap classification, authenticated backend and notification delivery, identity/review/release and full UI/performance acceptance are still open. Expo preview does not verify Android background tracking; the [Expo Location runtime restrictions](https://docs.expo.dev/versions/latest/sdk/location/) still apply.

### Read-only Render evidence after workspace confirmation

The user confirmed APPALLA's workspace for the newly available Render connector. Both matching services are **Free web-service instances**, one instance each in Singapore. Both had successfully auto-deployed commit `bc61c9f2597dc98ffd5c972f31445e39d516ea51` at approximately 17:25 IST; these were existing deployments, not triggered by this work. The primary has no configured HTTP health path (default TCP health checking); the secondary uses `/api/health`. That local endpoint reports application/configuration availability and does not query MySQL, so its 200 response does not prove database readiness.

Observed runtime logs show repeated starts without another deployment: the primary at 17:30, 17:54, 20:03 and 20:57 IST; the secondary at 17:30, 17:54, 18:43 and 20:04 IST. For matched start/listening entries, process startup to listening took approximately 2.2–4.5 seconds. Five-minute metrics contain four distinct instance IDs per service with gaps between samples. Available memory samples peaked at approximately 126.4 MiB primary / 123.8 MiB secondary against a 512 MiB limit; sampled CPU was low. These sparse samples do not rule out short spikes or prove uninterrupted availability. HTTP latency and instance-count metrics were empty, not zero. The queried events showed deployment/build success and no recorded server-failure event in the requested window.

[Render's Free instance documentation](https://render.com/docs/free) states that idle services spin down after 15 minutes and waking typically takes about a minute, and advises against Free instances for production. The observed repeated starts and gaps are **consistent with idle spin-down/wake-up and make it a likely timeout contributor**, but no specific spin-down event or complete request trace established every timeout's cause. Two sleeping fallback services cannot provide always-on availability merely because the client retries. In-process reminder/payroll/receipt workers also cannot execute while the instance is asleep. This is a concrete release blocker within existing items 19/23/35/39, not a newly solved item. No keep-alive workaround, paid-plan change or service mutation was made.

A log at 21:11:47 IST reported an attendance-shift scheduler tick failure with `ECONNRESET`. Source catches the failure and releases its running guard for a later scheduled tick; this single log does not identify the remote connection failure's cause or prove subsequent delivery. Error-level-only log queries returned no entries, while a plain-text search found this console warning labelled `info` by the provider, so empty error-level results are not evidence of error-free execution. No raw logs, credentials, routes or employee records are copied into this report.

Release follow-up: approve an always-on hosting/scheduling configuration, align HTTP readiness checks with the intended dependency policy, investigate scheduler connection resets and verify worker retry/delivery on that deployment. [Render health-check behavior](https://render.com/docs/health-checks) and [deployment behavior](https://render.com/docs/deploys) were checked against current official documentation. Remote work in this stage remained read-only.

Progress: **56 to 59 specific source fixes/improvements (+3)**; **27 source-covered / 13 open** broad items. Account rendering now has bounded physical-preview acceptance, but this does not close the full UI or native tracking matrix.

Final Stage 18 validation: typecheck passes after the restoration validator edit (`stage18-typecheck.txt`); lint of all newly changed transport/test files passes with zero warnings (`stage18-changed-lint.txt`). Combined with the preceding whole-tree lint, the existing 52-warning baseline is unchanged. `git diff --check` passes. The backend and MySQL sources did not change after their successful compilation/integration runs.

## Stage 19 — simpler access/tracking UI and bounded foreground work (2 December 2026)

### Confirmed defects and changes

| ID | Evidence and cause | Change / boundary |
|---|---|---|
| D060 | Actual hook regression: the initial employee picker automatically selected a user and requested a daily route, monthly availability and map-provider health even though none was visible. Every picker poll could repeat hidden daily history work. Reading `latest` also copied/reversed the entire route array on each render. | Admin starts in directory-only mode; selecting a person explicitly enables history. Returning to the picker invalidates delayed results and stops additional route/calendar/provider work. Roster health polling continues. Latest-point lookup scans backward without copying. Existing pagination, incremental refresh and saved evidence stay intact. Admin requests now also prefer the configured backend already proven by attendance reads. |
| D061 | Phone screenshots: expanded workspace rows, a separate refresh row, recovery controls, empty-registration card and multi-line technical account IDs pushed ordinary access editing far down the page. | Workspace count/header expands the list on demand; draft/forms remain mounted independently. Compact Account header and People refresh action, inline empty state, shorter employee summaries, and advanced recovery below the list. Account ID remains selectable inside the editor. Existing roles, selected workspace chips, policies, Save Access, resets, deactivation and office assignment capabilities remain. |
| D062 | Phone screenshot: tall menu/header padding consumed route-list space; initial list row was partly obscured. Normal checked-out roster members displayed red offline badges. | Compact aligned menu/title, explicitly bounded FlatList and search spacing, 44-point Refresh target, neutral "Not checked in" / policy-off states, and removal of empty GPS/battery placeholders for roster-only users. Genuine active tracking failures retain warning treatment. No system font/display scale was changed. |
| D063 | Actual hook regression failed: one invalid `captured_at`/heartbeat timestamp caused `toISOString()` to throw, failing the whole assigned roster. | Validate timestamps before ISO conversion. Retain the affected user with an explicit unverified-timestamp runtime warning and absent health timestamps; keep other users usable. Missing normal timestamps still represent waiting/no-data. This fixture reproduces a robustness defect, not the established cause of employees' hours-long GPS gaps. |
| D064 | Source showed an always-running screen clock plus individual activity-row timers; currentTime rebuilt the halt array every 30 seconds. A real-component fixture further proved that fresh default empty arrays invalidated the full WebView payload on every unchanged parent render. | One visible-screen clock drives age/duration labels and stops on blur/background/disposal. Activity rows share it. Ongoing map halts derive duration from original timestamps; map list defaults are stable constants. These changes preserve geometry/payload between real data updates. This clock is display-only, never a background GPS mechanism. |
| D065 | Two actual-component regressions failed: unloaded/error metrics labelled any non-null employee "Live" and "Active", and showed current GPS under a selected historical date. | Last GPS now shows actual age or Not received; tracking reflects attendance, policy and runtime warning/status. Speed is labelled Last speed, and non-finite values are absent. Historical loading/error placeholders show no current-day metric cards. This is source/fixture acceptance; no live outage was induced on the phone. |

### Reproduction and measurable checks

Before D060, the new directory-mode tests failed (**9 passed / 2 failed**); after the change the history tests passed. Before D063, the invalid-timestamp regression failed (**11 passed / 1 failed**). These failure artifacts are `stage19-history-before.txt` and `stage19-clock-before.txt` (the latter refers to malformed device timestamps, not the display timer).

The actual hook fixture measures initial request work including map-provider health: **5 eager requests to 2 directory requests (60% fewer)**. Subsequent picker refresh uses the cached roster and fetches the tracking directory, with zero daily/calendar/provider requests until selection. Selection requests only that person's history; returning to the picker prevents a late response from publishing or restarting hidden history. These are operation counts, not phone network latency or battery measurements.

The route fixture contains 50,001 points. Two latest-point reads use zero full-array iterator visits instead of copying 100,002 point references through the old spread/reverse expression; source now checks from the last point backward without an extra array. The display-clock fixture verifies one timer while focused/active, zero when hidden/backgrounded/disposed, and no duplicate timer after repeated active events. Existing tests preserve drafts across workspace collapse, reject stale workspace/identity responses, and retain pagination/offline queue behavior.

Final review reproduced both misleading metric-preview cases before fixing them (`stage19-preview-before.txt`, 0/2 pass before). Lint also caught a synchronous state update in the newly added scope-reset effect; it was moved into the existing scheduled reset callback, without disabling the rule or changing the reset semantics. Final check results below supersede these deliberate failing reproduction/intermediate artifacts.

The actual RouteMap fixture uses dependency-aware memoization and a WebView transport adapter. Before stable empty defaults, an initial render plus five unchanged parent renders sent **6 full map-state messages**. After the fix, the same sequence sends **1**, and adding a real GPS point sends the second message with its new position. This is measured JavaScript bridge/message work, not a phone frame-rate benchmark. The before artifact is `stage19-map-before.txt`; the final affected suite contains **32 passing tests**.

### Physical preview and UX acceptance

ADB remained connected to the same OPPO/Expo Go preview. Account screenshots show the collapsed workspace count, compact summaries and expanded employee editor with selected-role/workspace controls. No live access/attendance/payroll mutation was submitted. One intended workspace-header tap occurred after the visible screen changed and opened an employee editor instead; no switch or Save action was invoked. Workspace expand/collapse and draft preservation are therefore claimed from the actual component harness, not as a fully observed phone tap sequence.

After the user explicitly opened Team Tracking, the phone screenshot shows the compact header, search and a fully visible first employee row. Seven roster entries fit in the observed viewport; the previous screenshot had a taller header and a partially obscured row. This is an observed layout improvement, not proof of general responsiveness. Screenshot evidence is private/ignored under `.audit/2026-12-01/stage19-*.png`; no employee identities or movement coordinates are copied here. A bounded runtime inspection reported no duplicate-key, missing-crypto, ErrorBoundary or other console errors during its observation window. It is not a whole-session crash guarantee.

Font scale 1.0 is the previously read device baseline. Larger text scales, keyboard/back behavior across all screens, real production APK frame/memory/battery performance and full-shift tracking remain open. GPS capture frequency, original queue timestamps, attendance semantics, Nominatim and Valhalla code were not changed.

### Validation

Whole regression suite: **264/264 pass**, no skipped/failing tests. After the final UI/health-request edits, the affected hook/screen/clock suite was rerun; its results and final typecheck/lint are recorded below. Backend/MySQL sources are unchanged in this stage; Stage 18 remains the integration baseline at 53/53 isolated groups. No APK build/install, production database mutation, push or deploy occurred.

Stage 19 final reconciliation (3 December 2026): **267/267 whole-suite tests pass**, **32/32 affected tests pass**, final typecheck and changed-file lint pass with no output/errors (`stage19-final-lint.txt`). The earlier whole-tree lint identified one new effect-state error, which was fixed and rechecked, plus 52 existing warnings elsewhere. Backend compilation passes at 548.4 KiB. Counts: **65 specific source fixes (+6)**, **27 source-covered / 13 open**. No broader native/production acceptance is implied.

## Stage 20 — Today/history rollover reconciliation (3 December 2026)

**D066, P1, confirmed by actual-hook regressions:** `useLiveRoute` retained its initially selected day indefinitely. When the app stayed open across midnight, the view previously selected as Today kept requesting the old date. A month/year boundary also left the calendar on the previous month. The refreshed directory could contain current device health while the day data remained yesterday's. This is a display/selection defect, not a demonstrated native capture gap.

The hook now tracks whether the date selection follows Today or is explicit history. A visible foreground refresh/resume compares the selected day with the existing IST date resolver. On rollover, it invalidates the old request generation, updates day/month, clears old day metrics/route and date-specific caches, and requests the new day. No JavaScript midnight timer is needed. An explicitly selected historical day stays pinned, including a tap that keeps yesterday selected before the next refresh. Choosing Today or another employee resumes following the current day. Directory-only mode still does not download hidden routes, calendars or provider health.

Five new regressions cover month/year rollover and cleared metrics, explicit history and reselecting Today, a late old-day response, explicitly retaining yesterday, and background-to-foreground rollover without background requests. The first four tests produced **3 failures before the fix** (`stage20-before.txt`, 14/17 passed) and then **17/17 passed**. The final background-resume case is included in the full-suite run recorded below.

No attendance, shift-cutoff/payroll, GPS capture, timestamp storage or server policy semantics changed. This was tested with controlled dates in the hook harness; the phone clock/timezone was not changed, and no actual midnight phone session is claimed. Full-shift/native validation remains open. ADB still detects the same connected phone. No APK build/install, push, deploy or production database mutation occurred.

Final Stage 20 validation: **272/272 whole-suite tests pass**, with zero failures or skipped tests (`stage20-tests.txt`). Typecheck passes (`stage20-typecheck.txt`); lint of the changed hook and regression file passes with exit code 0 and no warnings. `git diff --check` passes (Git reports only line-ending normalization notices). The 52 existing whole-tree lint warnings remain debt; no new full-tree lint run is claimed for this stage. Backend code is unchanged; the latest compilation is the Stage 19 548.4 KiB result, and the latest MySQL integration baseline remains Stage 18's 53/53 isolated groups. Counts: **66 specific source fixes (+1 this stage; +7 across Stages 19–20), 27 source-covered / 13 open** broad items. Source coverage is not production verification.

## Stage 21 — employee route detail UX and honest refresh state (3 December 2026)

Repository root and dirty status were rechecked before editing; work stayed in `D:\Enterprise-Suite-Pro`. ADB detects the same authorized phone, with Expo Go foregrounded. Existing uncommitted edits were retained. No native capture policy, attendance record, backend data, schema or deployment was changed.

| ID / priority | Confirmed evidence and reproduction | Fix and verification boundary |
|---|---|---|
| D067 / P1 | Select employee A, remove A from the fresh assigned directory/roster, then refresh. The hook's fallback selected B and downloaded B's history automatically. The new regression failed before the fix (18/19 passed). | Clear A's route, attendance, totals and date caches; return to the roster with an explicit selection-loss message. Do not fetch B until explicitly selected. Tests also cover an empty roster, the same ID in a different workspace, later selection/recovery and late old-history replies. This does not recover missing identity evidence or certify every provisioning path. |
| D068 / P2 | Phone screenshot shows employee name repeated in large map/sheet headers and a calendar occupying the first detail area, with attendance and useful totals below it. The timeline eagerly mapped every activity; the gap list permanently displayed only the first five. | Compact name/back/refresh header; Today/Yesterday/Date controls; map and a distance/moving/stops summary; attendance and GPS coverage before secondary detail. Calendar opens on demand. Current device diagnostics are explicitly separate from historical day evidence and collapse by default. Timeline starts with 20 entries, then adds 20 per request; all entries remain reachable. Gaps show an explicit remaining count and additional batches. Empty GPS evidence uses dashes, not a zero-movement conclusion. Times use IST consistently with the selected-day API. |
| D069 / P1 | Device status and server-supplied age fields were stored at the last successful directory response. During failed refresh, the screen clock updated some text but cached Live/healthy status could remain unchanged. | Recompute detail, roster and fallback-preview status from original timestamps on the existing visible-only clock. Device health is distinct from selected-day totals and request connectivity. Admin tracking OFF takes precedence over Reporting. This improves truthful detection in the UI, not native callback continuity. |

### UI and performance evidence

Before/after screenshots are private, ignored evidence under `.audit/2026-12-01/stage21-*.png`; they contain employee details and are not published. On the phone, the compact collapsed screen displays the employee once, quick dates, the map and three summary metrics without first opening the calendar. After the user's explicit ready reply, More details expanded and the Date control opened the monthly calendar; a Yesterday control was also invoked without a business-data mutation. A notification briefly overlapped one screenshot; no notification content or unrelated app was opened. Earlier snapshots changed employee while the user was navigating, so those are not treated as controlled interaction acceptance.

The actual JSX fixture constructs 20 activity rows initially for 101 activities, compared with the previous unbounded `activity.map`; successive requests expose all 101. Collapsed diagnostics do not mount their children. A 16-gap fixture starts at five and exposes all 16 through two additional requests. These are construction/mount counts, not frame-rate, startup-time or battery results. The map still receives captured route geometry and gap segmentation; movement sampling frequency was not reduced. Nominatim/Valhalla remain intact.

The shared sheet supports an optional controlled expansion state for the date selector, retains existing uncontrolled behavior, and caps its height to the actual map container. Tests cover expansion/collapse and a smaller available height. Physical rotation, larger system text, Android hardware Back, complete visit-navigation acceptance and native full-shift tests remain open. Expo preview does not verify installed-APK background tracking.

Counts: **69 specific source fixes (+3 this stage), 27 source-covered / 13 broad items open**. Items 03/08/22/38/40 still require native/device evidence; UI/performance bundles 32/33 remain open. No APK build/install, production database mutation, push or deploy occurred.

Final verification: **286/286 whole-suite tests pass**, zero skipped/failing; **34/34 final affected tests pass** after the last UI wiring edits. Typecheck passes. Whole-tree lint completes with **0 errors / 52 existing warnings**; final lint of the last edited screen/test passes with no warnings. `git diff --check` passes with line-ending notices only. Typecheck caught an intermediate misplaced sheet-height prop on RouteMap; it was moved to BottomSheet and the actual JSX fixture now checks that wiring. No rule was disabled and no test was skipped. Backend/SQL did not change in Stage 21, so the existing Stage 19 compilation and Stage 18 isolated-MySQL results remain historical baselines, not new executions.

The short Hermes inspection reported zero duplicate-key, crypto, ErrorBoundary, tracking-reconciliation or other console errors during its window. Read-only `dumpsys meminfo` reported Expo Go TOTAL PSS 504,733 KB, RSS 418,164 KB and swap PSS 214,989 KB, with four activities in that host process. This is a single development-host snapshot, not this screen's retained memory, a release-APK measurement or a before/after improvement. Battery drain, frame times and startup latency remain unmeasured. Evidence: `stage21-tests.txt`, `stage21-final-targeted.txt`, `stage21-typecheck.txt`, `stage21-lint.txt`, `stage21-final-lint.txt`, `stage21-runtime.txt`, and `stage21-device-metrics.txt` in the ignored audit directory.

## Stage 22 — bounded history reads, access rejection and Android Back (3 December 2026)

Work stayed in the verified repository; existing dirty changes were preserved. No repository AGENTS.md was found. ADB again detected the authorized phone. This stage changes admin read/presentation paths only: no GPS sampling, local employee queue, attendance/payroll mutation, backend/schema, native package, permissions or deployment changes.

| ID / severity | Evidence and reproduction | Change / boundary |
|---|---|---|
| D070 / P1 | `useLiveRoute` used only `bases[0]`, although other field API reads already supported configured fallback hosts. Its local fetch helper also discarded HTTP status required to distinguish access rejection. | New GET-only history reader uses one total deadline including body parsing, reserves time for each remaining configured host, and reuses a successful host for later requests within that refresh. It rejects foreign URL prefixes before attaching credentials, retains history-cursor error codes and does not retry deterministic 4xx responses. Network/408/429/5xx/invalid JSON may fall back. Production outage recovery has not been induced or verified. |
| D071 / P1 | With an already loaded route, inject 401/403 into daily, calendar or roster refresh. Prior cache remained visible; the roster catch could mask a denial with cached members. Three new regressions failed before the fix (21/24 passed). | Explicit session/access rejection clears route, attendance, totals, roster and day/month caches, invalidates pending sibling publications and returns an actionable roster error. Missing token takes the same path before authenticated history requests. Transient outages retain last-loaded evidence with warnings. Native local points are untouched. This is not a full authorization or provisioning audit. |
| D072 / P1 | A successful HTTP response with missing/non-array days, null rows, malformed availability or object-valued summary fields could replace usable state and later break calendar rendering. The new malformed-calendar test failed before validation. | Validate presentation shape before caching/publishing. Preserve the old calendar with an explicit invalid-response warning; daily route loading remains independent. Optional legacy summary fields remain compatible. No malformed body is interpreted as an empty day. |
| D073 / P2 | Detail/calendar expansion are local state rather than navigator screens; no focused Android Back handler existed. The screen regression failed before adding the handler. | Focus-scoped Back first closes the calendar, then collapses details, then returns to the roster. Remove the handler on blur; leave normal navigation untouched on the roster. No new dependency. |

### Measurements, device evidence and design boundaries

The transport clock fixture gives a stalled first fetch or stalled response body **4,000 ms of an 8,000 ms total budget**, then succeeds on the healthy fixture fallback; two stalled hosts stop at 8,000 ms. Earlier admin reads could not reach the second host at all. These are deterministic transport measurements, not real internet latency. Directory/calendar/day integration uses the actual hook and reader with fake configured hosts. Cursor consistency and late-selection guards remain in the existing history loader. Host preference in this reader lasts only for the current refresh; the shared attendance preference still supplies initial host order. Always-on hosting and scheduler availability remain release dependencies.

After the user replied ready, the phone was observed on an employee detail screen in Expo Go. Date opened the calendar. Three separate ADB Back key events were captured: calendar closed with details still expanded; details collapsed with the map visible; then Team Tracking roster appeared. This verifies that preview navigation sequence on the connected phone, not every predictive-back gesture/OS variant, text scale or installed production APK. Private screenshots are `stage22-phone-before.png`, `stage22-calendar.png`, and `stage22-back1.png` through `stage22-back3.png` in the ignored audit directory. No attendance/access record was saved.

Implementation follows the current official [Expo focus lifecycle](https://docs.expo.dev/router/reference/focus-handling/) for subscription cleanup and [React Native BackHandler](https://reactnative.dev/docs/backhandler) for consumed events and listener removal. Modal-specific behavior and other navigator screens remain outside this bounded check.

Counts: **73 specific source fixes (+4), 27 source-covered / 13 broad open**. The hours-long native GPS gap cause, historical diagnostics, complete device/performance matrix and production deployment acceptance remain unresolved. No APK build/install, push, deploy or production database change occurred.

Final Stage 22 checks: **298/298 whole-suite tests pass**, with zero failures/skips (`stage22-tests.txt`); typecheck and lint of every changed Stage 22 source/test pass with no warnings (`stage22-typecheck.txt`, `stage22-lint.txt`). The earlier targeted set was 38/38 before adding the two actual-hook host/session checks. An intermediate typecheck error in a test's error-code assertion was corrected by explicitly narrowing the property; no check was disabled. `git diff --check` passes, with existing line-ending notices only. The short runtime inspector window reported zero duplicate-key, missing-crypto, ErrorBoundary, tracking-reconciliation or other console errors (`stage22-runtime.txt`). This is bounded preview evidence, not a crash-free guarantee. Stage 21 remains the latest whole-tree lint baseline at 0 errors / 52 pre-existing warnings; no full-tree Stage 22 lint or new backend/MySQL execution is claimed. Backend/SQL files were untouched this stage.

## Stage 23 — employee capture recovery, evidence-based health and Expo runtime detection (3 December 2026)

Verified repository root and preserved existing dirty edits. The authorized Android phone remained connected. This stage changes the shared capture/queue/heartbeat path and employee Account/attendance health; it applies to all admin-enabled tracked roles without a visit requirement. Admin-only roster/calendar UI does not automatically become an employee screen. GPS requests remain 5 seconds / 8 metres; no movement sampling reduction, route timestamp rewrite, new location watch, attendance mutation, Nominatim/Valhalla replacement or backend/schema change was introduced.

| ID / severity | Reproduction / confidence | Fix and remaining boundary |
|---|---|---|
| D074 / P1 | Confirmed task-adapter failures: a callback that adds no new geometry skipped upload of existing pending evidence; native task errors only saved a message; slow upload delayed heartbeat execution. | Every callback gets the existing throttled, owner-scoped queue-drain opportunity, even when stationary/poor fixes coalesce. Native errors mark degraded runtime and attempt sync/heartbeat. After capture and attendance processing, upload and heartbeat run independently. No callback or native execution opportunity can be guaranteed. |
| D075 / P1 | Actual capture module: failed optional profile metadata prevented durable insert; throwing screen listener rejected an already committed point and skipped later listeners. Two new tests fail before the fix. | Optional metadata is best effort; isolate each post-commit subscriber. Queue insert failure still rejects and increments storage-failure diagnostics. No assertion that these failures occurred in the reported real shifts. |
| D076 / P1 | Registered engine plus empty queue was sufficient for a reassuring employee card despite absent/stale callbacks. Attendance only read stored runtime state, and kept polling while backgrounded. | Shared pure health classification separates absent callbacks, callback gaps and poor usable fixes. Account reports observed evidence and links to attendance review. Existing attendance retry banner now detects stale/missing evidence with first-callback grace. Policy OFF clears the warning. Health uses the snapshot observation time; account ownership and session diagnostics checks remain intact. Background attendance health effect performs zero reads/intervals in the fixture. |
| D077 / P1 | Two clock fixtures fail before the fix: after wall-clock correction backward, previous attempt timestamps remain in the future and suppress uploads/heartbeats until time catches up. | Negative elapsed time permits retry while ordinary rate limiting remains. Original point times/order/account ownership remain unchanged. No phone clock setting changed; this is a proven conditional defect, not the established cause of real hours-long gaps. |
| D078 / P1 | **Observed on phone:** Expo Go inspector target, native ExpoGo module present, executionEnvironment `bare`, application isExpoGo flag false. Account incorrectly showed setup ready. | Use Expo's dedicated isRunningInExpoGo API. After Fast Refresh the same inspector shows true and Account explicitly says background tracking is unavailable in Expo Go. Preview hides settings controls that cannot enable that unsupported runtime. Native app still keeps permission/OEM controls. Native/release build behavior remains fixture-verified only. |

### Device and UX evidence

The user opened a non-admin test account. Read-only navigation went from dashboard through Account & Access, opened diagnostics, and observed the idle health state; no check-in, checkout, policy/access save or settings change was performed. Initial and corrected screenshots are private ignored evidence (`stage23-account-top.png`, `stage23-diag.png`, `stage23-account-final.png`). The final compact card fits on screen, explains the preview limitation and shows Last GPS/Heartbeat as Not received, with optional diagnostics. No active session was created to force the interruption/retry UI. That branch is tested in component/effect fixtures, not physically verified. Dashboard still has large cards/truncated summary text on this phone; broader employee dashboard simplification and text-scale acceptance remain open.

The inspector evidence (`stage23-environment-before.txt`, `stage23-environment-after.txt`) contains runtime booleans/environment only, not tokens or employee routes. Both bounded six-second windows reported zero console error categories. This is not a crash-free or background-execution guarantee. ADB screenshots include account identity and stay private under the ignored audit folder.

### Platform sources and performance boundaries

Current official [Expo runtime API](https://docs.expo.dev/versions/latest/sdk/expo/#isrunninginexpogo) exposes a direct Expo Go check. [Constants documentation](https://docs.expo.dev/versions/latest/sdk/constants/) describes execution environments; a broad environment label is not a reliable substitute for this runtime capability check. [Expo Location](https://docs.expo.dev/versions/latest/sdk/location/) documents Android Expo Go background limitations and vendor-dependent termination behavior. [Android background location limits](https://developer.android.com/about/versions/oreo/background-location-limits) and [location foreground-service requirements](https://developer.android.com/about/versions/14/changes/fgs-types-required) still apply to a real native build. Force-stop/reboot/process-death and OEM battery restrictions are not solved by a JavaScript timer.

Existing empty-queue regression performs 360 forced polls with zero network reads, pruning or state writes; the new callback retry preserves that fast path. Hidden attendance health polling goes from recurring work to zero reads/intervals in the effect fixture. No battery/hour, frame-time, online upload-latency, real route coverage or release-memory improvement is claimed. Native known-movement/full-shift evidence is still needed to establish the reported hours-long gap cause and distinguish investigation classes A through E.

Counts: **78 specific source fixes (+5), 27 source-covered / 13 broad open**. This adds tested corrections within open work bundles, not five completed production requirements. No APK build/install, push, deploy or production database mutation occurred. Backend compilation and isolated MySQL results remain the prior Stage 19/18 baselines; neither is rerun or claimed new for this mobile-only stage.

Regression evidence before the fixes: callback/error recovery 0/2 passed; capture fixtures 7/9 passed; backward-clock fixtures 0/2 passed. Initial combined suite passed 313/313 before the two runtime/UI capability cases were added. The final whole suite passes **315/315, zero failures/skips**, including those cases (`stage23-final-tests.txt`). Intermediate checks exposed a fake-clock constructor type mismatch, render-time Date.now purity error, and missing environment adapter in the config fixture. These were corrected using a constructible clock type, snapshot observation time and an empty fixture environment respectively; no test/rule was disabled. Final phone diagnostics expansion is also captured in `stage23-diagnostics-expanded.png`; the panel was then collapsed without any data/settings mutation.

Final Stage 23 typecheck passes (`stage23-typecheck.txt`, exit 0). Lint of all Stage 23 source/test files passes with **0 errors / 18 existing warnings** in attendance/health components (`stage23-lint.txt`, exit 0); warnings remain debt and are not suppressed. `git diff --check` passes, with line-ending notices only. The last targeted run before fixing its missing environment adapter was 56/57; the subsequent 315/315 whole-suite result supersedes it and includes the corrected test. No failed targeted result is presented as a passing run.

Next priorities: compact the observed employee dashboard cards/status summaries; extend historical A–E diagnostic correlation; then exercise active-shift interruption/recovery and full movement coverage in a supported native build only after build/install/device-action authorization. Preserve existing test account state and avoid creating attendance/payroll records merely to render a UI state.

## Stage 24 — compact employee dashboard and historical gap evidence (3 December 2026)

Root/status were rechecked in `D:\Enterprise-Suite-Pro`; no repository AGENTS.md was found. All earlier dirty edits were preserved. ADB detected the authorized OPPO phone, with the employee test account still in Expo preview. Work follows the user's requested sequence: dashboard first, then historical gap diagnostics. No APK build/install, push, deploy, production data mutation or device settings change was performed.

| ID / priority | Evidence / reproduction | Implemented correction and boundary |
|---|---|---|
| D079 / P2 | Prior phone screenshot shows office/status/update values ellipsized in a three-column one-line pill; 180-point card bases wrap into tall single-column metric cards, pushing attendance actions below the first viewport. | Employee-only horizontal profile and one attendance overview replace the pill/three metric cards. Full office/status/update labels can wrap; a 48-point primary action opens the existing attendance flow. Account remains reachable through avatar and a compact row; timeline remains available. Supervisor metric branches remain in place. |
| D080 / P1 | Employee Sync Health was Live whenever no error existed, including before a successful read; cached records were labelled confirmed server records; an empty/loading timeline said no attendance yet. | Attendance snapshot labels now distinguish not updated, saved on phone, last update and refresh needed. Loading/failure has its own empty state. Cached records are explicitly provisional. Existing request cancellation/scope protections remain; new actual-dashboard test changes identity and sees loading instead of the old person's summary. No GPS-liveness claim is made from an attendance response. |
| D081 / P1 | Historical gaps were computed only from simplified eligible geometry and labelled minutes missing. Stored excluded/stationary fixes were omitted from this explanation, so a route gap could be mistaken for total absence of GPS evidence. | Shared pure diagnostics derive intervals from raw stored points per session and describe counts of excluded and stationary fixes. Reasons use bounded human-readable labels. No stored interior evidence means cause unknown. API uses the already authorized daily point query; paginated client assembly computes over the complete snapshot, including page boundaries and late offline arrivals. Empty deltas reuse diagnostic results. |

### Historical evidence flow and interpretation

```mermaid
flowchart LR
  A[Existing captured fixes in database] --> B[Authorized daily history query]
  B --> C[Raw points for selected workspace/day]
  C --> D[Shared gap diagnostics]
  C --> E[Existing route simplification]
  B --> F[Raw history pages or delta]
  F --> G[Complete client snapshot assembly]
  G --> D
  D --> H[GPS coverage: intervals and available evidence]
  E --> I[Map segments with no invented gap path]
```

The daily API adds optional `kpis.gapDiagnostics`, without a schema migration or extra query. Existing consumers can ignore it. New clients with older servers use geometry-only intervals and explicitly unknown causes. Invalid diagnostic shapes also fall back safely. A partial history warning still applies to all displayed totals/evidence. Session boundaries are kept separate; raw inputs are not mutated. A stored stationary fix is not proof of an entire stationary interval, and an excluded fix's reason is not proof of the entire gap's cause. The wording explicitly states this limitation.

This advances historical class B evidence for fixes that actually reached server storage. It does not reconstruct missing native callbacks (A), points retained only on the phone (C), failed/rejected upload attempts (D), or all API/render omissions (E). No current heartbeat is used to diagnose yesterday's gap. First-point/last-point edges and shifts without route anchors remain unverified and are labelled accordingly. The reported real hours-long GPS gap root cause remains open. No GPS frequency/filtering, queue timestamps, map segmentation, attendance geofence, visit-navigation or future map-provider integration changed.

### Phone UX and performance evidence

Private ignored screenshots: Stage 23 `stage23-employee.png` provides the earlier dashboard; Stage 24 `stage24-dashboard-first.png` and `stage24-dashboard-final.png` show the compact result. The profile/header ends at approximately screen y=386 versus y=680 previously on the same 720×1570 screenshot size. The current first viewport includes attendance status, office, primary attendance action, complete update time, Account and recent attendance. This is a visual comparison, not a frame-time or battery benchmark. The phone's current font scale was read as 1.0; it was not changed. Long-name/label wrapping and preserved font scaling are covered structurally in fixtures; physical enlarged-text acceptance remains open.

Tapped only Open attendance, observed the existing Attendance screen, then Android Back returned to the dashboard (`stage24-attendance-navigation.png`). No Check in/Check out action was submitted. Checked-in CTA and cache/error/loading branches are fixture-verified, not physical-shift verified. Screenshots contain private account/location information and remain in the ignored audit folder, not public artifacts.

Daily handler fixture still performs three data queries for its response; diagnostic computation uses existing rows. Normal complete days retain compact geometry and do not download extra raw points. Paged/delta paths already hold raw evidence, and an empty delta retains the same diagnostic array. Employee dashboard refresh intervals/network orchestration are unchanged; no extra location watcher or hidden polling was added. Native CPU/memory/frame-time/battery and real-network comparisons remain open.

Counts: **81 specific source fixes (+3), 27 source-covered / 13 broad open**. Item 08 progresses but remains open for full historical A–E correlation. This is not a production-ready certification. New server response support has not been deployed; API/source tests do not prove live backend behavior.

Validation so far: full suite **325/325 passes**, zero failures/skips (`stage24-tests.txt`), and typecheck passed before final lint corrections. The initial targeted suite was 26/26. Lint found two newly introduced issues (an unescaped JSX apostrophe and a memo dependency inferred too broadly); both were corrected without disabling rules, followed by final affected checks. A host-only diagnostic benchmark over 30,000 synthetic points, one warm-up plus five measured runs, reports 11.6 ms median and 5.2–49.1 ms range (`stage24-benchmark.txt`). This measures added computation for that fixture, not Android latency or a before/after speedup; it is not a release acceptance threshold.

Final Stage 24 verification: **34/34 affected tests pass** after the final memo/JSX edits and unchanged-delta reuse assertion; final typecheck passes; changed-file lint passes with **0 errors / 3 existing warnings**; server compilation passes at **551.0 KiB** (`stage24-final-targeted.txt`, `stage24-typecheck.txt`, `stage24-lint.txt`, `stage24-server-build.txt`). No test/rule was skipped or disabled. `git diff --check` passes with existing line-ending notices. No schema/SQL statement changed, so the earlier isolated MySQL integration baseline remains historical; no new MySQL run or live backend verification is claimed. Employee phone verification covers the checked-out dashboard and navigation at existing font scale only. Historical diagnostic rendering and checked-in/cache/error UI are automated-fixture verified, not deployed/phone-verified.

## Stage 25 — explicit native recovery and employee Attendance refinement (3 December 2026)

Work remained in `D:\Enterprise-Suite-Pro`, preserving earlier uncommitted changes. ADB still detected the connected OPPO phone in Expo preview. No APK build/install, deploy, push, production database mutation, attendance submission or device settings change was performed.

| ID / priority | Confirmed evidence and reproduction | Correction / confidence boundary |
|---|---|---|
| D082 / P1 | Native startup returned immediately when `hasStartedLocationUpdatesAsync` was true. The employee Retry action called this same passive restoration. In a registered-but-silent fixture, Retry therefore never replaced the producer. Two new reproductions failed before the correction (0/2). | Only explicit Retry requests native restart, behind existing account/policy/attendance proof and lifecycle serialization. Stop must succeed and registration must become false before replacement. This is a confirmed source defect, not a confirmed cause of the reported real hours-long gaps. |
| D083 / P2 | Employee Attendance exposed persistent GPS evidence among its primary controls and used a tall shadowed primary button; dashboard summary lacked visual grouping after the neutral-theme simplification. | Compact Attendance heading, restrained shield/stat icons, themed summary surface, 52-point attendance action and 44-point disclosure target. Precise GPS details collapse by default; required warnings and action-grade location verification remain. Dashboard gets a small attendance icon accent and grouped snapshot values. Historical empty log says no records for the selected date. |

### Tracking recovery decisions and regression evidence

The path is now employee Retry → attendance lifecycle with `restartNative: true` → serialized reconciliation with current identity/attendance/policy proof → visible-app check → stop registered task → verify stopped → repeat current-context/visibility checks → start and verify registration. Existing same-shift session ID, binding, timestamps and queue are retained. Passive resume/policy reconciliation omits the restart flag, avoiding repeated service churn. New-session retry also checks visibility. A failed or no-op stop is reported instead of blindly starting another producer. Attendance watchdog fallback resumes only when the restart helper knows the field producer is unregistered; an unknown registration state is conservatively treated as still registered there. Sign-out revision cancellation prevents an obsolete retry from starting a replacement after its deferred stop.

Regression coverage includes successful explicit restart versus passive no-op, startup rejection retaining session/queue ownership, failed stop, successful-but-no-op stop, retry while backgrounded, new-session background retry, sign-out during stop and actual lifecycle option forwarding. Native registration is not evidence of a usable callback; existing callback/permission/upload health diagnostics remain separate. The requested 5-second / 8-metre capture profile and existing 10-second batching are unchanged. No filter, route segmentation, offline point timestamp, geofence policy, visit navigation or Nominatim/Valhalla integration was changed.

Official references consulted: [Expo Location APIs and background limitations](https://docs.expo.dev/versions/latest/sdk/location/), [Android restrictions on starting foreground services from the background](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start), and [Android location foreground-service requirements](https://developer.android.com/about/versions/14/changes/fgs-types-required). The foreground-only explicit retry follows these constraints; it cannot promise capture after a true force-stop or overcome permissions/OEM process restrictions. Expo preview does not validate native background recovery.

### Employee UI and performance check

`AttendanceLocationDetails` is a presentation-only disclosure with no network, location watcher or timer. It retains evidence/fresh-verification copy when expanded, shows an honest waiting state when evidence is missing, and resets on account/workspace change. Component tests exercise collapse/expand and missing evidence. The primary action loses its large shadow and excess height; no dependency, image asset, GPS frequency reduction or hidden loading state was introduced. Working-hours calculation is unchanged.

Private ignored phone evidence: `stage25-prompt-dismissed.png` shows the compact checked-out Attendance screen; `stage25-location-details.png` shows the actual expanded evidence; `stage25-dashboard.png` shows the dashboard accent, full update label and grouped summary. Expansion, collapse and drawer navigation were inspected at the existing text scale. Hot reload re-triggered the existing arrival prompt; only Later was tapped, never Check In. Some earlier screenshots named details/menu still contain that prompt and are not expansion/navigation evidence. All screenshots remain private because they contain account/location information. Checked-in presentation, enlarged text and dark mode were not physically verified. Other app pages still require the broader UI acceptance work.

There is no new screen request or subscription in these UI changes. This is source/operation evidence, not a measured Android CPU, frame-time, network or battery improvement. First usable callback latency, online upload latency, reference-route coverage, native recovery and full-shift battery comparison remain pending. Historical gap diagnostics from Stage 24 remain in place; missing A–E evidence is not inferred from today's heartbeat.

Validation: **332/332 full tests pass**, followed by **54/54 final affected tests** after the stop-verification/background-retry additions; zero failures/skips. Final typecheck passes. Changed-file lint passes with **0 errors / 20 existing warnings**; no rule was disabled. Logs: `stage25-retry-before.txt`, `stage25-tests.txt`, `stage25-final-targeted.txt`, `stage25-typecheck.txt`, `stage25-lint.txt` in the ignored audit directory. `git diff --check` passes with existing line-ending notices. Backend/SQL are unchanged this stage: Stage 24 compilation (551.0 KiB) and Stage 18 isolated MySQL checks (53 groups) remain historical baselines, not new runs.

Counts: **83 specific source fixes (+2), 27 source-covered / 13 broad open**. Native full-shift acceptance and observed hours-long gap root cause remain release-critical; neither this repair nor the Expo UI check establishes production readiness. Next: complete historical A–E coverage and remaining recovery boundaries, broader employee UI/text-scale/runtime profiling, then the supported-native matrix after explicit APK/device-action authorization.

## Stage 26 — capture recovery, truthful shutdown and employee visit queue (3 December 2026)

Repository root and dirty status were rechecked in `D:\Enterprise-Suite-Pro`; no AGENTS.md was found. Earlier changes remain intact. Package declarations still use Expo 58 / React Native 0.88.1; no dependency or lockfile update was made. The authorized OPPO phone remained connected over ADB. No APK build/install, deploy, push, production database write, device setting change or attendance/visit submission was performed.

| ID / priority | Reproduction / confidence | Implemented correction |
|---|---|---|
| D084 / P1 | Classifier already tolerated a legacy future anchor, but adaptive sampling clamped its negative elapsed time to zero. A stationary/poor-accuracy callback could therefore be coalesced until that future date. A failing fixture reproduces this deterministic source defect. No such corrupt anchor has been established on this phone. | Sampling uses receipt time, matching classification, to ignore invalid or more-than-five-minute-future historical anchors. Current evidence is retained with its original timestamp; old rows are not rewritten. A valid newer anchor in a delayed batch is not automatically considered corrupt. Actual capture/filter/sampling regression proves durable recovery followed by normal coalescing. |
| D085 / P1 hardening | Task processed an array in supplied order. An out-of-order deferred batch places a later anchor before earlier fixes, which the existing classifier rejects as out of order. The task fixture reproduced [3,1,2] capture order. Actual provider batch disorder is unproven. | Copy and sort the batch by capture timestamp before capture, attendance handling and heartbeat selection. Do not mutate native input, rewrite timestamps, loosen jump/accuracy validation or draw missing paths. Invalid timestamps still reach capture validation. This does not recover late points delivered in a separate already-obsolete batch or recreate absent callbacks. |
| D086 / P1 | Stop swallowed registration-query and native-stop errors. Normal shutdown could mark stopped/complete and resume another watchdog even if native registration remained. Sign-out always overwrote status with stopped. Three reproductions failed before correction. | Stop now requires successful lookup and post-stop confirmation, records degraded state/error on failure, and always cleans up foreground JS watch/timer work. Normal failure retains the session for retry and does not start a competing watchdog. Sign-out closes local capture ownership even on stop failure, but keeps the native failure visible. Startup cleanup resumes the watchdog only when shutdown succeeds. |
| D087 / P2 | Visit queue constructed every pending/in-progress row inside ScrollView. Header/title were separate; queue had no search. | Initial rows bounded to 25 with explicit load more; local place/address/note search covers the whole loaded queue. Compact header, restrained accent, themed queue surfaces, wrapped text, clearer empty state and accessible search/row controls. Existing assignment/navigation/geofence actions remain. |

### Runtime and platform boundary

Explicit Retry from Stage 25 and shutdown from Stage 26 use the existing serialized lifecycle. Stop failures propagate to callers rather than being mistaken for native success. Sign-out's existing caller logs the error and continues session cleanup; completing a local tracking segment does not create an attendance checkout. Current tracking permission, identity, session and original queue evidence are preserved. A still-registered native service after a failed sign-out stop may remain present on Android; without a local active session the capture function returns without saving a point. No claim of guaranteed OS shutdown is made.

These changes do not alter the requested 5-second / 8-metre capture cadence, stationary/degraded intervals, 10-second batching, offline ordering/idempotency protocol, geofence business rules, visit assignment eligibility or future Nominatim/Valhalla integration. Invalid future fixes remain rejected; a retained poor-accuracy recovery fix remains route-ineligible. Historical A–E gap attribution and the reported hours-long gaps still require correlated real native evidence.

Current references rechecked: [Expo Location](https://docs.expo.dev/versions/latest/sdk/location/) documents native task registration/start/stop and background limitations; [Android foreground-service start restrictions](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start) restrict background starts and while-in-use permission access. Neither task registration nor automated adapters prove continuous Android callbacks. Expo preview cannot validate closed-app/reboot recovery. Force-stop/OEM restrictions remain release limitations.

### Employee UX and measured work

The actual 200-row screen fixture now constructs **25 initial visit rows instead of 200** (87.5% fewer row controls); Show more reaches 50, a note search finds row 200, clearing search resets to 25, and an offline refresh retains usable rows with an error. The employee fixture performs zero roster requests and zero GPS requests for list rendering/search. Assignment data is still loaded as before; this is bounded presentation, not server pagination or a native memory/CPU/battery benchmark. Repeated Show more can still grow the rendered list. Native large-list profiling remains open.

Physical Expo preview: user opened My Visits after a concurrent navigation change. `stage26-visits-final.png` shows the compact title/refresh row, workspace and active count, actual assigned place/address, readable overdue timing and direction affordance at the existing phone text scale. No row was opened or visit started. The screenshot contains private identity/location information and remains in the ignored audit directory. Empty/search/large-roster/offline branches are fixture-verified; enlarged text, dark mode, map/navigation and active-shift recovery were not exercised on the phone. Remaining pages still need full UI acceptance.

### Validation and counts

Before corrections: first two capture tests **0/2**, shutdown tests **0/3**. Final affected suite **80/80 pass**. The first full run included the new shutdown reproductions before their correction and reported 337/340; its only failures were those three. A clean final full run and typecheck/lint follow the final patch, with results appended below. No test or lint rule was disabled. Backend/schema/SQL are unchanged; Stage 24 server build (551.0 KiB) and Stage 18 isolated MySQL (53 groups) remain historical baselines, not new validations.

Counts: **87 specific source fixes/improvements (+4); 27 source-covered / 13 broad open**. Items 03/08/22/32/33/38/40 still need actual gap causes, complete historical evidence, native recovery, broader UI acceptance and measured device performance. Full production readiness is not claimed.

Final Stage 26 verification: **340/340 full tests pass**, zero failures/skips; **80/80 final affected tests pass**; typecheck passes; changed-file lint passes with **0 errors / 0 warnings**. `git diff --check` passes. Evidence is in ignored `stage26-final-tests.txt`, `stage26-final-targeted.txt`, `stage26-typecheck.txt`, `stage26-lint.txt`; failing reproductions remain in `stage26-before.txt` and `stage26-stop-before.txt`. Whole-repository existing lint debt was not reclassified as resolved. No backend/native compilation was run this stage because those sources/configurations are unchanged and APK work is explicitly deferred. Next release evidence remains a supported-native controlled recovery/known-movement/full-shift matrix after authorization; broader employee UI/text-scale and on-device performance acceptance also remain open.

## Stage 27 — unblock foreground recovery and clarify employee health (3 December 2026)

Root/status were rechecked in `D:\Enterprise-Suite-Pro`, with no AGENTS.md found. All earlier uncommitted work remains preserved; no dependency/schema/native configuration changed. No APK build/install, deploy, push, production database mutation, attendance/visit submission or device settings change occurred.

| ID / priority | Evidence / reproduction | Fix and boundary |
|---|---|---|
| D088 / P1 | AppShell awaited attendance upload, then geofence reconciliation, then a separate attendance-status request before invoking tracker restoration. Failure in these prerequisites bypassed the tracker's existing verified offline path. Actual effect fixture reproduces no restoration on upload/geofence failure. | Upload failure is reported; geofence, tracker and reminder restoration then run independently. The shell passes no attendance hint so tracker reconciliation obtains server proof or its tightly bound offline context. The redundant shell status fetch is removed, including the policy timer. Shared-flight/disposal guards remain; visibility is checked again after permission/queue waits. |
| D089 / P1 | Initial health render claimed setup needed fixing before reading it; failed native registration lookup became false/not registered; an unexpected registered task without a local session could still show setup ready. Combined fixture failed before correction. | Explicit checking state, nullable unknown native registration and unexpected-registration warning. Unknown never means stopped/healthy. An orphan registration offers attendance review, where existing reconciliation can safely confirm attendance and stop/recover. No settings or native mutation occurs during health reads. |
| D090 / P2 | Every refresh could overlap slow health/identity reads. Background replies could still update the snapshot. Idle Account always displayed unused GPS/heartbeat telemetry and clipped name/email/workspace labels. | One health refresh per account at a time; visibility cleanup invalidates old replies and permits a fresh resume read. Idle telemetry stays behind diagnostics; active-shift telemetry/warnings remain visible. Account uses the shorter employee title, wrapping identity labels and selectable email. Admin access panels and saving remain unchanged. |

### Recovery flow and constraints

```mermaid
flowchart TD
  A[Visible app resume] --> B[Permission sequence and attendance queue attempt]
  B --> C[Independent geofence reconciliation]
  B --> D[Tracker reconciliation without an assumed attendance hint]
  B --> E[Local reminder refresh]
  D --> F[Server identity / policy / active attendance proof]
  F --> G[Serialized native restore or confirmed stop]
  F -->|Retryable outage only| H[Existing current-owner session plus explicit attendance binding and cached policy]
  H --> G
  F -->|Definitive rejection| I[Retain saved points; do not resume using cache]
```

This is foreground recovery orchestration, not a background JavaScript timer guarantee. Existing tracker tests retain account-switch, denied permission, explicit checkout, policy OFF, unknown historical identity, server rejection and bounded offline safeguards. No role/visit gate, requested GPS cadence, filtering, local queue schema, point timestamp, geofence business rule or Nominatim/Valhalla integration changed. The removed status request belongs specifically to AppShell; other attendance/geofence screens still make their required requests. Attendance saving and payroll behavior are not changed.

Official docs rechecked: [Expo Location background behavior](https://docs.expo.dev/versions/latest/sdk/location/) and [Expo TaskManager registration](https://docs.expo.dev/versions/latest/sdk/task-manager/) require supported native runtime/permissions and module-level task registration. Existing root imports remain intact. Expo preview cannot certify background capture, force-stop recovery or an Android full shift. The reported hours-long gap cause and complete historical A–E correlation remain open.

### UI / performance evidence and phone boundary

The effect harness shows zero duplicate shell attendance-status requests versus one per prior full reconciliation; the authoritative tracker proof request remains. Eight additional refresh attempts during one pending employee health read produce only one owned-health read. Backgrounded replies are discarded and returning active reads again. These are request/concurrency counts, not native latency, CPU, memory or battery benchmarks.

Employee fixtures cover checking/unknown/orphan states, recent/stale callback evidence, unknown registration recovery, idle disclosure and full name/email wrapping. Settings/review actions remain accessible. ADB initially saw the connected phone, then disconnected during screenshot capture; it later reconnected, but the captured screen contained no visible app content (`stage27-current.png`). Accordingly this stage's Account layout, dark mode and enlarged-text checks remain phone-unverified. The user then asked to proceed from code instead of repeatedly requesting phone checks; further UI/device checks are deferred for this stage. The previous stage's Visits screenshot does not verify these changes.

Before-fix reproductions: **0/2 pass** (`stage27-before.txt`). Initial affected suite after fixes: **76/76 pass**; additional refresh/disclosure cases were subsequently added to the full run. Final whole-suite/typecheck/lint results follow below. No test/rule was disabled. Backend and SQL unchanged: Stage 24 server compilation (551.0 KiB) and Stage 18 isolated MySQL (53 groups) remain historical baselines.

Counts: **90 specific fixes/improvements (+3); 27 source-covered / 13 broad open**. Full native recovery/known-movement acceptance, historical gap attribution, remaining identity/integration paths and broad UI/device-performance acceptance still require work. Production readiness is not claimed.

Next source investigations, not counted as fixed: `readOwnedTrackingHealth` still needs remote alias proof when other queued owners exist, so an outage may obscure otherwise readable current-owner health; verify a safe scoped fallback without exposing unverified history. Also verify session rotation against global last-capture/heartbeat/acknowledgement timestamps (diagnostic counters already validate session ID). These are source risks for further reproduction, not established causes of the reported physical route gaps. Native/background release evidence still requires the approved supported-build matrix.

Final Stage 27 checks: **345/345 full tests pass**, zero failures/skips; **78/78 final affected tests pass** after cleanup changes; final typecheck passes; changed-file lint passes with **0 errors / 0 warnings**. The initial lint run reported one ref-cleanup warning and three existing import/unused-catch warnings in touched files; all four were corrected without disabling rules. Logs: `stage27-tests.txt`, `stage27-final-targeted.txt`, `stage27-typecheck.txt`, `stage27-lint.txt` under the ignored audit directory. `git diff --check` passes. No full-tree lint-debt resolution, native recovery, physical UI or production verification is claimed. No APK build/install or deployment occurred.

## Stage 28 — offline ownership, session telemetry, geofence ordering and map pointers (3 December 2026)

Root/status were rechecked in `D:\Enterprise-Suite-Pro`; earlier dirty changes were preserved. This stage follows the user's code-based preference: no phone actions/check requests, APK build/install, deploy, push, production database changes or attendance/payroll/visit submissions. Dependencies and native configuration remain unchanged.

| ID / priority | Confirmed source reproduction | Correction and limits |
|---|---|---|
| D091 / P1 | A queued historical/unrelated owner forced remote alias proof even for current-owner local health. A proof outage rejected the whole health read (failing fixture). | Known-offline connectivity skips the endpoint; retryable failure limits reads to the signed-in current ID and returns `historyPending`. Reconnect verifies aliases again. Invalid proof, definitive rejection and account changes still fail closed. Employee UI explicitly warns that historical verification/count coverage is incomplete. No unverified historical owner is adopted. |
| D092 / P1 | GPS/heartbeat/acknowledgement fields were global, surviving session creation; delayed heartbeat responses could mutate runtime/policy after session rotation. | GPS is read from the selected session's last point. Heartbeat and acknowledgement receipts carry session IDs; legacy/unmatched receipts display unknown rather than another shift's time. Session creation atomically clears current presentation counters/errors. Heartbeat state commits transactionally only while its originating session is active. A policy-OFF stop rechecks session/account inside the serialized lifecycle before changing policy or stopping. Account discards a mid-read session rotation. |
| D093 / P1 | Actual watchdog fixture observed one checkout attempt when two older outside fixes arrived after a newer inside fix; expected zero. Conversely an older inside delivery cleared a newer outside sample. | Persist a trustworthy inside timestamp in the existing attendance session JSON. Outside evidence must be newer; an inside fix only removes evidence at/before its timestamp. Handle inside-only batches through the same chronology and preserve the marker across same-shift restarts. Confirmed exit payload/retry behavior remains immutable. |
| D094 / P1 | Actual map fixture allowed an invalid/mock/poor-accuracy trailing fix to move the pointer (failure). Matched-only geometry could be presented when fewer than two usable raw anchors remained. | Validate coordinates, mock flag and route-display accuracy before pointer/route selection. WebView coordinate validation includes range checks. Fewer than two raw anchors cannot be replaced by a matched travelled path. Stored raw evidence is untouched; planned navigation and future Nominatim/Valhalla integration remain available. |

### Data flow and race decisions

```mermaid
flowchart LR
  A[Native location delivery] --> B[Existing capture filter and SQLite queue]
  A --> C[Attendance evidence ordered by capture timestamp]
  C --> D[Persist latest trustworthy inside timestamp]
  D --> E[Only newer outside evidence may confirm exit]
  B --> F[Current session last point]
  B --> G[Upload receipt with originating session ID]
  H[Heartbeat response] --> I[Atomic active-session state guard]
  H --> J[Queued session/account guard for policy stop]
  F --> K[Employee health]
  G --> K
  I --> K
  L[Current ID plus server-verified aliases] --> K
  L -->|Offline proof unavailable| M[Current-ID health plus incomplete-history warning]
```

Two bounded receipt records are used rather than an unbounded telemetry log. They describe the most recently observed receipt and are only displayed when their session ID matches; a later receipt for another historical session can make the current receipt unknown. They are not a complete per-shift acknowledgement archive. Legacy timestamp strings are deliberately not retroactively assigned to a session. Original route points, pending timestamps, server acknowledgements and historical session IDs are retained. Real SQLite tests check resets and rejected late writes without losing other-owner pending records. `setActiveSessionStates` uses the existing transaction/table; no schema migration is needed.

The added `lastInsideAt` attendance JSON field is optional and starts absent for older saved sessions. It resets with a new attendance session and survives same-shift restoration. Older app code ignores it but does not gain the ordering protection; no old APK was replaced. Fixes still require fresh, accurate, non-mocked coordinates. Radius, grace period, sample-count policy, admin policy and manual checkout are unchanged. A confirmed exit remains a confirmed historical event even after return inside. This correction does not claim that Android always delivers callbacks/geofence events or that a device clock change can reconstruct missing history.

Current official references: [Android geofence setup and platform behavior](https://developer.android.com/develop/sensors-and-location/location/geofencing) and [Expo Location permissions/background limitations](https://docs.expo.dev/versions/latest/sdk/location/). Required permissions and platform delivery limits still apply. No GPS request frequency was lowered, and no force-stop/reboot guarantee is made.

### Employee UX / performance and verification boundary

Known-offline fixture: **zero identity endpoint calls**, current-owner count retained, other/history owners excluded; reconnect performs proof and restores verified historical counts. This avoids waiting for identity-network timeout when the connectivity state already says offline. The UI uses a concise partial-history warning and `Not recorded` for unavailable session evidence. It retains active diagnostics and existing compact layout. A current-session query/readback is added to prevent stale display; extra inside-watermark persistence is required for chronology across process restarts. No native CPU, battery, frame-time or visual performance claim is made. Receipt storage is constant in key count; no new polling, dependency, asset or location subscriber was added.

Before fixes: offline health **0/1**, geofence ordering **0/1**, map pointer **0/1** reproductions passed. Initial affected suite **80/80 pass**. Full intermediate suite **351/351 pass**. After final atomic state and queued policy-stop guards, final affected suite **87/87 pass** including actual SQLite and watchdog tests. Final full/typecheck/lint results follow below. No tests/rules were skipped or disabled. Backend/schema unchanged; earlier server compilation and isolated MySQL baselines remain historical. No updated-native, production or physical UI verification is claimed.

Counts: **94 specific fixes/improvements (+4); 27 source-covered / 13 broad open**. The Stage 27 offline-health/session-telemetry source risks are addressed here within the documented scope. Still open: full historical A–E correlation and actual hours-long gap cause; supported-native known-movement/full-shift and geofence acceptance; broader identity/integration/security and UI/performance work. Same-shift office-geometry edits and clock-change evidence boundaries need further policy review/testing; they were not silently redesigned.

Final Stage 28 verification: **352/352 full tests pass**, zero failures/skips (175.46 seconds); **87/87 final affected tests pass**. `tsc --noEmit` passes; changed-file ESLint exits 0 with no errors/warnings. `git diff --check` passes (Git emits existing LF/CRLF conversion notices). Private run logs are under `.audit/2026-12-01/stage28-final-tests.txt`, `stage28-final-targeted.txt`, `stage28-typecheck.txt` and `stage28-lint.txt`. No app build, installation, deployment, production write or phone test was performed.

## Stage 29 — background batch ownership, truthful heartbeat rejection and employee storage health (3 December 2026)

Repository root reverified as `D:\Enterprise-Suite-Pro`; existing uncommitted work retained. No repository AGENTS.md was found by the scoped file search. Package manifest remains Expo ~58.0.21, expo-location ~58.0.20, React Native 0.88.1; no dependency change. The user's code-only/no APK build/install/deploy constraints remain in force. No ADB or external service mutation was performed.

### Confirmed defects and fixes

| Ledger / severity | Reproduction and root cause | Change and verification boundary |
|---|---|---|
| D095 / P1 | Actual background-task adapter: rotate active shift during first capture in a two-fix batch; owners were `session`, `replacement`. Late task status could also overwrite state after attendance processing closed/switched the shift. A heartbeat carrying an old session point still sent one request against the active session. | Snapshot the session once per task delivery, pass its ID into capture, reject a different active session before classification/queue work, and commit presentation state through the existing atomic active-session guard. Bind callback heartbeat input to its originating session. Capture profile/diagnostics share one guarded metadata transaction. Regression checks retain the replacement state and prevent cross-session queue/heartbeat assignment. Field SQLite lookup failure still permits the independent attendance location path and outbox retry. |
| D096 / P1 | Actual heartbeat adapter: a saved impossible-jump/out-of-order fix plus its raw callback reported healthy, because heartbeat classified coordinates with no previous route anchor and discarded the known rejection. | When saved point and callback timestamp match, preserve that point's rejection. Valid movement and stationary evidence remain healthy; an older rejection does not attach to a different newer fix. No filter thresholds, capture cadence or route geometry changed. |
| D097 / P1 | Health model and mounted employee screen fixture: recent accepted GPS followed by a queue write failure remained healthy. Historical cumulative failure count could not distinguish unresolved failure from recovery. | Add bounded `lastStorageOutcome` to existing diagnostics JSON. A failed save displays a specific local-save warning and attendance recovery action; coalesced/invalid fixes cannot clear it. A later durable save clears the outstanding warning, retaining the failure count. Older JSON remains readable with unknown outcome. Pending-upload count replaces the low-priority device name in the compact summary; device information stays in expandable diagnostics. |

The failures were reproduced before changing implementation: background/heartbeat **0/3 pass** (`stage29-before.txt`), storage health/screen **0/2 pass** (`stage29-storage-before.txt`). These identify source defects, not the established cause of the user's reported hours-long route gaps. A callback received only after a shift has already changed has no native session token; this patch prevents reassignment during processing and does not claim to reconstruct historical ownership from absent evidence. Deferred points are not reassigned to a new shift merely to avoid missing data.

### Updated flow and design decisions

```mermaid
flowchart LR
  A[Native background delivery] --> B[Snapshot local session ID]
  B --> C[Capture checks expected active session]
  C --> D[Existing validated SQLite point transaction]
  D --> E[Guarded profile and diagnostic state transaction]
  A --> F[Independent attendance/geofence processing]
  E --> G[Task state update only for originating active session]
  G --> H[Session-bound heartbeat]
  D --> I[Existing upload and acknowledgement]
  H --> J[Admin health preserves known fix rejection]
  E --> K[Employee distinguishes queue write failure from GPS failure]
  I --> L[Existing API and segmented map]
```

The existing SQLite insert still verifies the target session is active inside its transaction. The new guard adds no schema/table/migration. Diagnostic JSON remains bounded and contains no route coordinates or credentials. Profile and diagnostic writes are grouped to avoid two separate guarded metadata transactions per fix. The additional active-session checks have a cost; no measured CPU/battery improvement is claimed. No new timer, subscription, network request, dependency or GPS-frequency reduction was introduced. If storage is so unavailable that diagnostic state also cannot be written, the new durable warning cannot be guaranteed; the existing task error path attempts to report failure. The UI does not promise that retry can repair arbitrary storage corruption.

UI code/fixture review: active employee summary shows Last GPS, Heartbeat and Pending upload; historical-verification uncertainty remains visible. Device details remain available via Show diagnostics. Queue-save failure uses “Route points could not be saved” and an attendance review action, with storage/retry guidance and protection against clearing app data. No phone screenshot, text-scale or frame-time claim is made.

Official documentation reviewed: [Expo Location](https://docs.expo.dev/versions/latest/sdk/location/) describes required background configuration and native/runtime limitations; [Android background location permissions](https://developer.android.com/develop/sensors-and-location/location/permissions/background) documents background permission and approximate-location behavior. This code correction does not remove those restrictions, automatically restart a force-stopped app or establish reboot/full-shift reliability.

### Validation and remaining work

Initial affected capture/heartbeat/runtime suite: **70/70 pass**; expanded affected suite: **87/87 pass**. Final full suite: **361/361 pass**, zero failures/skips, 69.90 seconds. Typecheck initially caught a too-narrow inferred test-helper type; its explicit `CaptureDiagnostics` return type was corrected. Final `tsc --noEmit` passes; changed-file ESLint is **0 errors / 0 warnings**; final employee health suite **12/12 pass** after that type-only correction. `git diff --check` passes. Logs: `.audit/2026-12-01/stage29-tests.txt`, `stage29-typecheck.txt`, `stage29-lint.txt`, `stage29-health-final.txt`. Tests include the existing real in-memory SQLite guard checks. Backend is unchanged; previous server/MySQL runs remain historical evidence, not new checks.

Count: **97 specific fixes (+3), 27 source-covered / 13 broad open**. Stage 29 advances items 08/22/32 and related source-covered capture/health items. The progress record now lists all 13 closure gates, separating remaining code work from missing native/provider/release evidence. Historical A–E persistence/correlation, native delivery-batch counts versus per-fix counters, actual hours-long gap diagnosis, full recovery/device matrix, identity/integration/security and broader UI/performance remain unfinished. No APK, installation, deploy, production data change or full-shift verification occurred.

## Stage 30 — delivery evidence, outbox recovery races and idle employee health work (3 December 2026)

Root and dirty Git status reverified in `D:\Enterprise-Suite-Pro`; no AGENTS.md found in the scoped repository file search. User changes retained. The task remains code-only: no APK build/install/deploy, ADB action, production write, settings change or new dependency. This stage targets open items 08/22/33 and related source-covered queue/health behavior.

### Defects, reproductions and decisions

| Ledger / priority | Confirmed evidence before fix | Implementation and boundary |
|---|---|---|
| D098 / P1 | Actual outbox fixture: delayed upload success cleared a replacement shift's `last_sync_error`. Upload failure combined with failed diagnostic storage rejected the promise instead of returning a handled failure. Two regressions failed before the patch. | Scope offline/error/attempt/success-clear presentation to the operation's originating session using the existing atomic active-session guard and current-account check. Remove outbox-driven global `stopped` writes; network success does not establish capture health. New sessions clear old sync error/attempt metadata atomically. Error reporting is best-effort so SQLite diagnostic failure cannot escape the outbox catch. Valid acknowledgements still drain only their original queued points; failed/unacknowledged points retain original IDs/timestamps. |
| D099 / P1 | Deferred capture fixture received fixes ten minutes earlier, but stored `lastCallbackAt` as current processing time. The task fixture recorded no distinct delivery marker; each fix was previously counted under a misleading callback label. Two regressions failed before the patch. | Capture receipt time at task entry, serialize one session-guarded delivery marker through the existing capture queue, and pass that receipt time to each fix. Count native task deliveries separately from native fixes, including empty/error callbacks. Bound batch processing does not rewrite the latest delivery timestamp, so interleaving cannot move it backward. An action-grade attendance fix is not a native delivery. |
| D100 / P2 | Mounted employee health fixture scheduled a 15-second interval while checked out, with no pending queue, no historical uncertainty and no native registration. The proposed 60-second idle criterion failed before the patch. | Verified idle state uses 60 seconds; active, pending, unknown/history/error conditions retain 15 seconds. Initial/focus/resume/manual refresh paths remain. The interval effect is separate from the session/focus cleanup effect, so changing cadence does not restart listeners or cancel an unrelated current read. Disclosure labels distinguish Deliveries, Native fixes and the counting start. |

Outbox regressions cover late success/failure after account change and same-account shift rotation, a current-shift failure followed by success, unavailable diagnostic storage, and actual SQLite new-session reset/late-write guards. Successful upload never clears a native capture degradation merely because the network worked. Receipt records still follow the previously documented bounded latest-receipt design; this does not create a full historical per-shift acknowledgement archive.

Delivery markers and fix updates share the capture serialization queue; the existing atomic active-session check rejects markers for a replaced session. A delivery is evidence that the task callback ran, not proof that a usable point was saved. Empty deliveries retain missing-fix health; error deliveries retain the native error path. Metadata failure cannot gate later point capture. If the local store cannot persist the marker, its delivery evidence is unavailable rather than fabricated. The old `callbacks` field remains a native-fix count for compatibility, with an accurate UI label. Legacy JSON without delivery fields reads as unknown; new counts start from the first observed delivery and show their start time. No historical delivery count is inferred from stored point counts.

### Flow, UI and performance

```mermaid
flowchart LR
  A[Native task entry: record receipt time] --> B[Session-bound serialized delivery marker]
  B --> C[Ordered fixes use original receipt time]
  C --> D[Existing filter and durable SQLite queue]
  D --> E[Upload with original owner/session]
  E --> F[Validate and persist point acknowledgements]
  E --> G[Health write only for same account and active source session]
  B --> H[Employee delivery count and callback age]
  D --> H
  H --> I[15-second active or uncertain health / 60-second verified idle health]
```

UI review by code and mounted fixture: diagnostics use separate Deliveries and Native fixes, plus the time counting began, so an upgraded partial count is not presented as an entire-shift total. Pending-upload summary and recovery controls from Stage 29 remain. No visual screenshot or enlarged-text acceptance is claimed in this code-only stage.

Measured scheduling configuration in the actual screen fixture changes stable idle polling from **four scheduled checks/minute to one** (75% fewer scheduled idle checks). Active/uncertain polling remains four/minute; blur removes the interval. This is not a measured phone CPU/battery/frame-time improvement. One bounded diagnostic transaction is added per native delivery; per-fix route persistence/cadence is unchanged. No network polling or location subscription was added, and no GPS frequency reduction was used.

Official references reviewed: [Expo Location background behavior](https://docs.expo.dev/versions/latest/sdk/location/) and [Android background location/battery and batching](https://developer.android.com/develop/sensors-and-location/location/battery). Android can batch location deliveries, which is why delivery and fix timestamps must remain distinct. Required native permissions/service configuration and OEM/process restrictions still apply; this stage does not certify force-stop, reboot or full-shift recovery.

### Final verification and open gates

Before-fix runs: outbox **0/2**, callback evidence **0/2**, idle scheduling **0/1** passing. Affected suite before final additional regression cases: **87/87 pass**. Final full suite **369/369 pass**, zero failures/skips, 101.19 seconds. `tsc --noEmit` passes; changed-file ESLint exits 0 with **0 errors / 0 warnings**. `git diff --check` passes. Private evidence: `.audit/2026-12-01/stage30-sync-before.txt`, `stage30-callback-before.txt`, `stage30-idle-before.txt`, `stage30-targeted.txt`, `stage30-tests.txt`, `stage30-typecheck.txt`, `stage30-lint.txt`. Backend and SQL schema unchanged; no server build or MySQL run is newly claimed.

Count: **100 specific source fixes/improvements (+3); 27 source-covered / 13 broad open**. The current-session delivery-count distinction is source-covered now. Remaining item 08 work is retained historical callback/upload evidence and end-to-end A–E correlation, not relabeling current counters. The reported hours-long gap cause, supported-native recovery/device matrix, external/provider acceptance, identity/security and full-app UI/performance gates remain open. Current diagnostic counters cannot reconstruct past periods with missing evidence. No APK build/install/deploy or production verification occurred.

## Stage 31 — durable startup binding, historical attendance boundaries and post-checkout queue visibility (3 December 2026)

Repository root and dirty status reverified in `D:\Enterprise-Suite-Pro`; user edits retained. No repository AGENTS.md found by the scoped search. Code-only scope continued: no APK build/install, deploy/push, phone action or production write. Server compilation below is a local backend build, not an APK or deployment.

### Reproduced defects and design choices

| Ledger / priority | Before-fix evidence | Correction |
|---|---|---|
| D101 / P1 | Actual reconciliation/native adapter: a verified new attendance produced a local segment, then native startup threw. `tracking_attendance:<segment>` was absent because binding was written only after startup completed; later safe offline continuation could not prove the attendance link. Reproduction **0/1 pass**. | `createSession` accepts a validated attendance binding and stores the ID/context inside the same SQLite transaction as the new segment, before native startup. Reconciliation supplies server-verified context using the current authenticated owner. The ordinary native-failure retry fixture now resumes the same segment with an unavailable server and previously cached enabled policy. Existing definitive-denial/owner/permission protections remain. |
| D102 / P1 | A closed attendance interval with points only in its middle returned no head/tail gap; an entire closed shift with zero points returned no diagnostic interval. Reproduction **0/1 pass**. | Shared diagnostics add explicit unverified start/end/zero-usable-fix intervals for supplied closed, unambiguous attendance pairs. Labels distinguish them from gaps between route points. Historical tracking policy and cause remain unknown, so the UI does not claim that the tracker was enabled, the employee was stationary, or particular work occurred. |
| D103 / P2 | Mounted checked-out employee health screen hid pending-upload telemetry and its main description only said tracking starts at check-in. Reproduction **0/1 pass**. | Show pending count and oldest queued-point age without opening diagnostics after checkout, using already loaded data. When the queue empties the compact idle display returns. Pending health retains 15-second polling; verified empty idle state returns to 60 seconds. |

The recovery fix is an atomic local persistence change, not an attendance submission or automatic checkout. Real in-memory SQLite tests cover successful binding, mismatched-owner rejection, rollback when the context write fails after the ID write, preservation of the previous active segment on transaction failure, and retry after rollback. A native startup failure after a successful commit retains both route ownership and binding. If the binding transaction itself cannot commit, no offline proof is fabricated. Historical identity review, permission requirements and true process-death/reboot behavior still require their separate acceptance evidence.

Historical boundary diagnostics use the attendance rows already returned by the daily API: **three fixture queries before and after**, with no extra query/schema/index/migration. The algorithm sorts a copy of timestamp-valid points and advances through ordered, disjoint attendance windows; it does not scan the whole point set separately for each window. Stationary evidence can bound an interval without being presented as movement. Poor-accuracy/excluded fixes are counted as limited stored evidence. Exact five-minute boundaries do not create a gap; input points are not reordered in place. Repeated/invalid/open attendance events are not paired into invented shifts, and no midnight checkout is introduced. Cross-day attendance bounds are not supplied by this endpoint and remain unverified.

Full paginated assembly calculates boundaries only after all raw pages arrive. A zero-point delta reuses geometry, but now compares attendance metadata before reusing diagnostics; a later checkout can therefore extend a tail interval even when no GPS points changed. The backend returns new boundary kinds only when the client requests `attendanceCoverage=1` and the point snapshot is complete/non-delta. Existing clients retain route-point-only diagnostics. Updated clients receiving older server responses keep the old-boundary limitation visible; assembled complete raw pages can compute boundaries locally. This opt-in plan avoids requiring an immediate coordinated release. The API field is additive; no database migration or production action occurred.

### Updated flow and UX evidence

```mermaid
flowchart LR
  A[Server-verified active attendance and tracking policy] --> B[Atomic local segment plus attendance binding]
  B --> C[Native startup]
  C -->|Startup fails after commit| D[Same bound segment available for permitted offline retry]
  C --> E[Capture and local route queue]
  E --> F[Existing upload and server storage]
  F --> G[Complete day points plus recorded attendance pairs]
  G --> H[Between-point gaps and unverified attendance boundaries]
  H --> I[Labelled admin intervals; map geometry unchanged]
  E --> J[Employee pending count and oldest age remain visible after checkout]
```

Code/mounted-fixture UI review: historical rows say “before first usable fix”, “after last usable fix” or “attendance window without usable fixes”; policy/cause uncertainty stays explicit. The list remains limited to five initial rows with Show more for all remaining intervals. Employee Account retains queue visibility after checkout and removes the summary when empty; no extra reads, timer or location watch were added. Existing map segmentation and future Nominatim/Valhalla integration are untouched. No screenshot, text-scale, battery or frame-time verification is claimed.

Official references reviewed: [Expo TaskManager](https://docs.expo.dev/versions/latest/sdk/task-manager/) documents module-scope task definition/background runtime behavior; [Expo Location](https://docs.expo.dev/versions/latest/sdk/location/) documents background runtime/configuration constraints. This persistence fix does not guarantee that Android/OEM policies deliver callbacks after process termination or force-stop, and a code fixture is not reboot/full-shift evidence.

### Validation and remaining gates

Affected suite **125/125 pass**. The first full run found one existing query-order assertion after adding the capability flag; it was changed to validate actual `incremental`, `revision` and `attendanceCoverage` values. Final full suite **375/375 pass**, zero failures/skips, 64.07 seconds. `tsc --noEmit` passes. Changed-file ESLint: **0 errors / 2 pre-existing array-style warnings** in `types.ts` and `field-tracking.routes.ts`; no rule/test disabled. Local server compilation passes, bundle **553.9 KiB**. `git diff --check` passes. Logs: `.audit/2026-12-01/stage31-recovery-before.txt`, `stage31-gaps-before.txt`, `stage31-employee-before.txt`, `stage31-targeted.txt`, `stage31-tests.txt`, `stage31-typecheck.txt`, `stage31-lint.txt`, `stage31-server-build.txt`.

Count: **103 specific fixes (+3), 27 source-covered / 13 broad open**. This advances items 08/22/32 without closing the broad native/history/UX acceptance gates. Still missing: retained historical callback/upload-failure evidence for complete A–E causality, observed cause of actual hours-long gaps, open/ambiguous/overnight attendance correlation, supported-native process/reboot/full-shift verification and broader identity/security/integration/UI performance acceptance. No APK was built or installed; nothing was deployed or claimed fixed in production.


## Stage 32 — Overnight history, consistent gap evidence and employee queue age (3 December 2026)

### Confirmed defects and corrections

| Fix | Priority / confidence | Reproduction and cause | Correction / regression |
|---|---|---|---|
| D104 | P1 / confirmed source limitation | A 21:00 check-in on the preceding day and 06:00 checkout on the selected day produced no closed attendance pair because the daily query only read that day's events | New opt-in `attendanceCoverage=2` adds neighboring events, scoped by authorized workspace and verified raw identity aliases. Diagnostic windows clip to the selected day; the fixture produces the missing 360-minute interval. Same-day attendance events are unchanged |
| D105 | P1 / confirmed | A stored route-eligible latitude of 95 split a ten-minute gap and was included in route output/activity. A poor-accuracy stationary flag could also appear as usable evidence | Shared historical validation now controls route geometry, latest usable coordinates, activity metrics and gap diagnostics. Original stored points are retained; rejected evidence is counted with bounded reason labels. Fixture output goes from three rendered anchors to two and retains one ten-minute gap |
| D106 | P2 / confirmed | A future oldest-pending timestamp rendered as `0s ago`; a multi-day backlog only showed hours | Employee health labels `Future timestamp` and `1d 2h ago` for a 26-hour backlog. Mounted employee screen regression reproduces the old text and verifies the new display |

D104 affects `server/routes/field-tracking.routes.ts`, shared `gap-diagnostics.ts`, `admin/history-loader.ts`, types and the admin detail note. D105 additionally updates `history-metrics.ts` and both daily/session map-output filters. D106 changes `components/TrackingHealthSetup.tsx`. Regressions cover shared algorithms, the real route handler with database adapters, paginated/incremental assembly and the mounted employee screen. No capture frequency, attendance business rule, source attendance record, database schema or map provider changed.

### Overnight bounds, compatibility and performance

The neighboring-event query covers the selected day plus 24 hours on either side, ordered by timestamp and ID, with a 2,001-row lookahead and a 2,000-event supported limit. Truncation returns `complete:false` with no misleading partial context; complete same-day attendance remains available. Open, repeated-check-in/ambiguous pairs and pairs outside the bounded context remain unverified. This is evidence coverage, not proof that historical tracking policy was enabled. No midnight checkout, worked-hours credit or payroll event is synthesized.

Old clients retain their existing behavior: version 1 requests same-day boundaries, missing capability requests point-to-point diagnostics. The new field is additive and requires no migration. Complete raw-page assembly uses the full bounded context; an attendance-context-only delta invalidates diagnostic reuse while retaining the same geometry object. Old server responses retain their more limited coverage note.

Measured fixture operation counts: opt-in unpaged daily metadata changes from **3 to 4 scoped data queries**, trading one bounded query for overnight context; legacy requests remain at three. Continuation pages return before attendance queries. Empty GPS deltas retain geometry identity even when neighboring checkout changes diagnostics. Employee age formatting adds **zero polling timers, location watches or database reads**. These are source/fixture measurements, not phone latency, battery or production MySQL query-plan results. No speculative index migration or dependency was added.

### Background recovery and UI evidence

`isCheckedIn` uses a current-user presence flag, not calendar-day equality. An explicit previous-day (25-hour-old) verified active shift test now removes native registration, makes restoration unavailable, and confirms permitted offline recovery reuses the original session/binding. A subsequent authoritative `active:null` stops registration and completes the local segment. Existing tests also cover explicit checkout, startup failure, account switches and permission failures. This is additional regression evidence for prior recovery work, **not another counted code fix** and not a native reboot/process-death test.

Employee UI remains compact: existing oldest-pending text now communicates multi-day age or clock inconsistency accurately. Admin history uses a short note that overnight context is included while open/ambiguous attendance is unverified. No new card, modal, timer or GPS request. Source/mounted-fixture review only; no new phone screenshot or text-scale acceptance this stage.

Current official guidance reviewed: [Expo Location](https://docs.expo.dev/versions/latest/sdk/location/) documents background runtime/native configuration and termination limits; [Android background location permissions](https://developer.android.com/develop/sensors-and-location/location/permissions/background) documents background grants and the effect of approximate foreground permission. A JS recovery path cannot guarantee OS callback delivery or execution after a true force-stop. The device/OEM and supported-native test matrix remains open.

### Validation, count and next actions

- Targeted suite **101/101 pass**. Full suite **383/383 pass**, zero failures/skips, 99.36 seconds. Final route regressions after preserving excluded-only history date selection: **11/11 pass**.
- `tsc --noEmit` passes. Whole-repository ESLint: **0 errors / 48 warnings**; existing array-style warnings remain in touched metrics/types/server files. No test or rule disabled. Whole-tree warning count is a fresh observation, not a claimed Stage 32 cleanup.
- Local backend compilation passes: **555.4 KiB**, versus Stage 31's 553.9 KiB. This is a server bundle, not an APK-size measurement. No APK build/install, Expo export, deploy, push, phone action or production write.
- Evidence logs: `.audit/2026-12-01/stage32-before.txt`, `stage32-ui-before.txt`, `stage32-route-before.txt`, `stage32-targeted.txt`, `stage32-tests.txt`, `stage32-final-route-tests.txt`, `stage32-typecheck.txt`, `stage32-lint.txt`, `stage32-server-build.txt`. The initial development combined run exposed a misplaced context block; it was corrected before the final passing checks.

Count: **103 → 106 specific fixes (+3)**; **27 source-covered / 13 broad open**. No broad item was reclassified merely because new unit tests pass. Next code priority remains retained, session-bound historical callback/filter/storage/upload diagnostics so unknown intervals can be distinguished with actual A–E evidence; open/ambiguous or longer attendance windows must not be guessed. The actual hours-long gap cause, installed-native process/reboot/full-shift behavior, production-like MySQL query plans, remaining identity/payroll/provider boundaries and complete employee UI/performance acceptance remain open. Later release requires explicit APK/deploy authorization and the approved test-user/device matrix.


## Stage 33 — Retained capture summaries and native-error ownership (3 December 2026)

### Evidence-backed changes

| Fix | Severity / confidence | Reproduction / cause | Result |
|---|---|---|---|
| D107 | P1 / confirmed | `createSession` cleared the single `capture_diagnostics` state. A completed overnight shift's callback/save/rejection evidence disappeared on the next shift despite its route queue remaining | Capture summary archived at completion or replacement, before clearing presentation state, inside the existing ownership transaction. Up to 32 recent summaries remain inspectable on this phone |
| D108 | P1 / confirmed | Native error callback captured an old session, awaited diagnostic recording, then invoked `maybeSendFieldHeartbeat()` without the original ID. Replacement during that await allowed heartbeat selection from the new active session | Error retry now passes the originating ID; heartbeat's existing guard rejects a mismatching active session. If SQLite cannot establish ownership, it sends no heartbeat. Scoped queue sync still runs independently |

D107 changes `tracking/database.ts`, new pure `tracking/capture-archive.ts`, and `components/TrackingHealthSetup.tsx`. D108 changes `background-task.ts`. Actual orchestration and real in-memory SQLite regressions cover the changes. Prior dirty work was preserved; no source files or local route points were removed.

### Storage, privacy and compatibility design

The archive uses reserved `capture_archive:<sessionId>` keys in the existing `app_state` table; no schema migration is needed. Older clients ignore these additive keys. Each summary contains only the session identifier, archival time and an explicitly picked capture-diagnostics structure. Unknown rejection text becomes `other`; arbitrary coordinates, tokens and exception payloads are excluded. Lookup joins the corresponding completed local session and requires an exact employee owner. It does not infer historical aliases, share another user's archive or transfer it to an admin/server.

Archival runs only at completion/replacement boundaries, not every location callback. The 32-summary retention cap is global to this app installation; insertion order prevents wall-clock corrections from controlling eviction. Cleanup deletes only archive keys. Location points, attendance, session-end retries and identity bindings remain intact. Reads first select at most 32 archive candidates before joining ownership, rather than scanning all historical sessions. Corrupt summaries are skipped so a valid prior summary can still be read.

An inner savepoint isolates optional archival writes: their failure rolls back only the archival attempt and allows checkout/replacement to proceed. The outer ownership transaction still controls commit, so a failed attendance-binding write rolls back the provisional archive along with the replacement session. No fake attendance event or payroll change is involved. This does not promise successful archive persistence when storage itself fails.

Official references reviewed: [Expo SQLite](https://docs.expo.dev/versions/latest/sdk/sqlite/) documents persistence and exclusive transaction APIs; [SQLite savepoints](https://www.sqlite.org/lang_savepoint.html) documents nested rollback/release and outer-transaction durability. Real SQLite tests validate the SQL/savepoint behavior; the installed Expo Android binary still needs native crash/durability acceptance.

### Employee UX and measured source work

Expanded tracking diagnostics now has a 44-point minimum-height **Previous shift summary** action. It shows a loading state, retryable generic failure, honest empty state, or saved capture counts and last callback age. The UI explicitly says the local capture summary does not establish a gap cause or confirm upload. It remains hidden until requested, and account/focus/panel scope changes invalidate stale results. No raw private error message appears in the UI.

Mounted-screen operation checks: **0 archive reads before the employee taps**, one read per requested load/retry, no new interval or GPS watch. Existing capture-state update retains its **one metadata write**; archival adds work only at shift boundaries. Six real SQLite tests cover retention, owner isolation/privacy, replacement/checkout failures, transaction rollback, corrupt archives and operation counts. Three mounted-screen tests cover lazy loading, failure/retry, account changes and panel-close cancellation. These are code/fixture measurements, not frame-time/battery evidence; there was no phone inspection this stage.

```mermaid
flowchart LR
  A[Native batch or error] --> B[Bind original local session]
  B --> C[Current capture counters and durable point queue]
  B --> D[Heartbeat uses same session ID]
  C --> E[Local segment closes or is replaced]
  E --> F[Sanitized capture snapshot in ownership transaction]
  F --> G[At most 32 local summaries]
  G --> H[Exact-owner employee read on tap]
  D --> I[Replacement or unknown session cannot inherit error heartbeat]
```

### Validation and limits

- Full suite **393/393 pass**, zero failures/skips, 131.82 seconds. Final affected suite after UI memoization adjustment **86/86 pass**. Final bounded-lookup SQLite regressions **8/8 pass**.
- Final `tsc --noEmit` passes. Changed-file ESLint **0 errors / 0 warnings**; no rule disabled. Lint initially caught an effect-driven extra render and mismatched memo dependencies; both were corrected before final checks. Stage 32 whole-tree lint remains **0 errors / 48 warnings** as existing debt.
- Backend code is unchanged in Stage 33; prior local compilation baseline remains **555.4 KiB**. No app/native build, install, export or deploy. No MySQL or production data mutation, device action or provider call.
- Logs: `.audit/2026-12-01/stage33-background-before.txt`, `stage33-archive-before.txt`, `stage33-targeted.txt`, `stage33-tests.txt`, `stage33-final-sqlite.txt`, `stage33-typecheck.txt`, `stage33-lint.txt`, `stage33-diff-check.txt`.

Count: **106 → 108 specific fixes (+2)**, **27 source-covered / 13 broad open**. Archive and its employee UI are counted together. The new summary is local, bounded end-of-segment evidence, not historical interval telemetry: missing callbacks cannot be reconstructed, old pre-update losses cannot be recovered, upload/ack/failure history is not retained here, and admins cannot yet query these local summaries. End-to-end A–E historical correlation, actual hours-long-gap causality, approved supported-native process/reboot/full-shift tests and the other broad identity/provider/payroll/security/UI/performance gates remain open. Next code work should retain bounded upload outcomes and historical interval evidence with session ownership, retry and server compatibility tests, then connect only verified evidence to admin gap explanations.

## Stage 34 — Queue acknowledgement integrity and retained upload evidence (3 December 2026)

### Confirmed defects and implementation

| Fix | Severity / confidence | Before evidence | Implemented result |
|---|---|---|---|
| D109 | P1 / confirmed | Duplicate accepted IDs or IDs in both accepted/rejected lists passed the subset-only check. The lists used separate local transactions | Strict validation rejects malformed, duplicate, contradictory or foreign IDs before queue mutation. One transaction handles both lists and counts only newly acknowledged rows |
| D110 | P1 / confirmed | Recovering an old queued segment replaced the acknowledgement belonging to a replacement shift; the UI discarded that mismatched receipt | Current presentation receipts use active-session/current-account guards. Original-segment acknowledgement history lives separately |
| D111 | P1 / confirmed evidence limitation | Point-upload attempts and failures were current presentation state only, lost across checkout/rotation | Bounded local summaries retain attempts, offline observations, safe failure categories and acknowledged point counts; employee historical view reads them on demand |

The initial runtime regressions reproduced D109/D110: **0/2 pass before fix**. Real SQLite now verifies that an injected second-row failure rolls back both acknowledgement lists, leaving the batch pending. Replaying a committed acknowledgement changes zero rows and does not add duplicate point counts. Partial server replies retry omitted points in original order with original capture times. Unknown or contradictory replies do not silently drain evidence.

Files: `tracking/sync.ts`, `tracking/database.ts`, new `tracking/upload-diagnostics.ts`, `tracking/capture-archive.ts`, `components/TrackingHealthSetup.tsx` and runtime/SQLite/screen tests. No capture policy, attendance/geofence/payroll rule, backend endpoint or map provider changed.

### Persistence and performance decisions

Upload metadata uses additive `upload_diagnostics:<sessionId>` keys in the existing SQLite `app_state` table. No schema/server migration is needed; older clients ignore the keys. Retention is bounded to 32 recently updated upload summaries across the installation, independently of 32 capture summaries. Explicit fields and enumerated failure codes exclude arbitrary credentials, URLs, response bodies, coordinates and exception messages. Reads join the original local session owner; historical aliases are not guessed.

Attempts, failures and offline observations use a short exclusive transaction. Repeated unchanged offline observations within 60 seconds cause **zero additional writes**; backwards clock changes do not indefinitely suppress observations. The existing 360-call empty-queue regression still verifies **zero network probes, pruning or health writes**. Metadata adds work per nonempty upload attempt, not per GPS fix, and adds no timer/network request. The employee previous-shift read joins capture and optional upload metadata in one bounded query with no eager read/polling.

Acknowledgement metadata is written within the queue transaction under a savepoint. Optional metadata failure can roll back the observation without blocking successfully acknowledged queue rows. Actual SQLite row-change counts prevent double-counting replayed points while the metadata is retained. Attempt/batch counters represent recorded operations, not globally unique network calls; eviction or corruption restarts the displayed observation window. The mixed accepted/rejected path now uses one acknowledgement transaction instead of two. No phone latency/battery improvement is claimed.

These choices follow [Expo SQLite exclusive transactions](https://docs.expo.dev/versions/latest/sdk/sqlite/) and [SQLite savepoint semantics](https://www.sqlite.org/lang_savepoint.html), reviewed in Stage 33. Node SQLite tests validate SQL/rollback behavior, not Android process-death durability.

### Employee UI and data flow

The existing **Previous shift summary** action now distinguishes **Attempt started; outcome not recorded**, **Offline when last checked**, categorized failure (including local acknowledgement failure), and **Server acknowledgement recorded**. Accepted and rejected point counts remain separate. Missing metadata says upload history was not recorded. Capture counts alone are not presented as upload proof or a gap cause. Source/mounted-fixture UX evidence only; no new phone screenshot or text-scale acceptance.

```mermaid
flowchart LR
  A[Owned pending batch with original timestamps] --> B[Record bounded attempt]
  B --> C[Authenticated upload]
  C -->|Failure| D[Safe failure category on original segment]
  C --> E[Validate response lists, IDs and timestamp]
  E -->|Invalid| F[Keep queue for retry]
  E -->|Valid| G[Atomic accepted and rejected acknowledgement]
  G --> H[Optional bounded upload receipt]
  G --> I[Current receipt only if session and account match]
  H --> J[Exact-owner historical summary on tap]
```

### Validation and remaining work

- First affected run **97/97 pass**. Full suite **406/406 pass**, zero failures/skips, **108.92 seconds**, including final partial-response and employee outcome-display tests.
- Final `tsc --noEmit` passes. Changed-file ESLint **0 errors / 0 warnings**; diff check passes. No test/rule disabled. Stage 32 whole-tree debt remains 48 warnings.
- Backend source is unchanged; last local compilation remains Stage 32 **555.4 KiB**. No APK/app build, install, deploy, push, phone action, MySQL mutation or production write.
- Logs: `.audit/2026-12-01/stage34-before.txt`, `stage34-targeted.txt`, `stage34-tests.txt`, `stage34-typecheck.txt`, `stage34-lint.txt`, `stage34-diff-check.txt`.

Count: **108 → 111 specific fixes (+3)**; **27 source-covered / 13 broad open**. Parser/atomic queue correction is counted together, as are upload retention and its employee UI. These remain local bounded summaries, not per-interval callback/filter/upload telemetry, a server/admin diagnostics endpoint, session-end delivery history or proof of admin map completeness. Optional metadata failures and pre-update losses cannot be reconstructed. Actual hours-long gap causes and supported-native full-shift/process/reboot/OEM behavior remain unverified. Next source work: bounded time-window correlation and safe server/admin ingestion, with session ownership, retry and mixed-version tests. Wider reminder/provider, identity, payroll, security and UI/performance release gates remain in the 13-item register.

## Stage 35 — Historical diagnostics as one complete source bundle (3 December 2026)

This stage addresses major item **08**, rather than counting each internal change as another completed product requirement. D112 comprises the local observation/outbox, authenticated ingestion, historical read and gap inspection, admin UI, compatibility plan and regression/integration coverage together. **The reported hours-long GPS gaps have not been reproduced or explained on a phone.** Item 03 retains that requirement; items 22/38/40 retain native recovery, full-shift and measured device acceptance. Source coverage of diagnostics is not continuous collection, route accuracy or production verification.

### Evidence, design and scope

| Finding | Severity / confidence | Reproduction / evidence | Implemented result |
|---|---|---|---|
| Historical native/upload observations did not reach the admin selected-day view | P1 / confirmed source limitation | Stage 34 retained only local segment summaries; historical API had stored-point exclusion evidence but no device observation timeline | Immutable, coordinate-free observations flow through a bounded SQLite outbox to scoped MySQL/API history and an on-demand admin view |
| Missing data could not identify which stage needed inspection | P1 / confirmed evidence limitation, not the original GPS root cause | Local pending counts, callback/rejection counters and upload outcomes were disconnected from historical gaps | A–D observations correlate only to matching sessions and observed intervals; E has an independent bounded stored-point check. Missing evidence stays unknown |
| Late commits can invalidate a cursor based on auto-increment alone | P1 / confirmed integration race in the new path | A lower ID commits after page one while a higher ID was already visible | Repeatable-read pages with immutable snapshot and total validation reject changed coverage rather than silently skip it |
| Optional diagnostics must not corrupt core queues or block healthy heartbeat delivery | P1 / tested failure boundary | Lost successful response, malformed acknowledgements, identity switches, corrupt local optional payload and diagnostic write failure fixtures | Idempotent retry, original ownership, explicit loss count and independent delivery; heartbeat starts without waiting for platform probes, but task completion awaits local observation |

`diagnostic-history.ts` is the shared strict contract. Payloads contain only IDs, timestamps, counters, enumerated rejection/upload codes, accuracy and observable environment states. No coordinates, arbitrary exception text, URLs, token or employee movement geometry are added to diagnostic payloads/logs. Capture count validation prevents malformed or another session's state becoming a fabricated zero-callback observation. First usable-fix time remains unknown for older counters that already had accepted fixes. Rejection time is its receipt time, so a stale fix does not misdate the rejection.

### Actual flow and interactions

```mermaid
flowchart LR
  A[Android location delivery] --> B[Module-registered background task]
  B --> C[Filter, original timestamp and owner checks]
  C --> D[SQLite location points and upload queue]
  D --> E[Authenticated point upload and retry]
  E --> F[Server validation and MySQL points]
  F --> G[Daily API snapshot and incremental pages]
  G --> H[Segmented map, gaps and activity]
  B --> I[Independent attendance geofence processing]
  C --> J[Session capture counters]
  E --> K[Session upload outcomes]
  J --> L[Bounded device observation]
  K --> L
  D --> L
  M[Permission, provider and registration reads] --> L
  L --> N[Separate immutable SQLite diagnostic outbox]
  N --> O[Verified-alias batch ingestion and transaction]
  O --> P[Diagnostic MySQL history]
  P --> Q[Admin opens historical diagnostics]
  Q --> R[Session and interval correlation with honest unknowns]
  F --> S[Explicit stored-point inspection, counts only]
  S --> R
  T[Attendance check-in and checkout] --> U[Bound session and final capture archive]
  U --> L
  V[Visit navigation] --> C
```

Visits do not enable or gate this path. No role restriction was added to employee collection/upload. Manual checkout, attendance geofence handling, movement capture frequency, original route timestamps, Nominatim and Valhalla remain unchanged. Observations on retained historical owners require a verified alias and retain the original ID. A changed account cancels pending publication; delivery independently revalidates ownership server-side.

### Bounds and measurable source behavior

| Operation | Bound / observed fixture behavior |
|---|---|
| Observation frequency | At most once per five minutes per active segment, plus best-effort final segment observation; no change to GPS sampling |
| Native probes | Four read-only permission/provider/registration reads only when an observation is due; concurrent two-second deadlines return unknown on unavailable/hung native APIs. No settings prompts |
| SQLite footprint | 4,096 optional observations across the installation; retention/corruption loss disclosed in later observations. Tests confirm route/session rows are not evicted |
| Diagnostic delivery | Empty queue: zero network requests. Nonempty retry no more than once/minute; up to four batches of 24; unsupported HTTP 404/405 backs off ten minutes and retains the queue |
| Admin history | Zero requests while collapsed; explicit opening/focus/refresh only, no periodic diagnostic polling. Up to 200 samples/page, 32 pages; larger history is labelled partial |
| UI work | Eight gap explanations initially, eight more per tap; no extra directory or route reload to expand explanations |
| Independent gap inspection | Explicit tap; duplicate taps coalesced; at most 500 records inspected plus one sentinel. Returns counts, completeness and check time only |
| Server storage | Immutable ID/payload comparison and atomic batches; actor/workspace/original-session checks; 30 accepted upload requests/actor/minute per process |

These are source/fixture bounds, not measured Android CPU, network latency, movement coverage or battery savings. Historical snapshots describe observed moments, not everything between them. A server acknowledgement, heartbeat or large point count is never presented as proof that a continuous path was captured/rendered. Stored-point inspection says when newly uploaded evidence or an API/map omission needs further checking; it cannot distinguish those without refreshing/comparing the route.

### Admin UX and compatibility

Within selected-employee details, **Historical gap diagnostics** is collapsed by default, separate from **Current device diagnostics**. Opening it shows the selected date, observation count and retained/partial coverage, available first-fix latency, last observed registration/permissions/provider state, session counters and gap explanations. **Check stored points** is an explicit per-gap action. Missing/error/unsupported states offer refresh without clearing the actual route. Account, employee, workspace/date changes and blur discard obsolete responses. Touch actions retain 44-point minimum height. This is JSX/callback fixture validation and source screen description; no new phone screenshot or large-text visual acceptance was performed.

Schema plan: `server/sql/2026-12-03-tracking-diagnostics.sql` is an additive, reviewable table/index definition, tested against the runtime DDL. Existing route, attendance, payroll and identity schemas are not rewritten. New clients create the separate local SQLite table using the existing initialization path. Backend code lazily ensures its optional table; creation/permission/DB failure returns an explicit unavailable response and does not block point uploads. For a later approved rollout, pre-create and inspect this table on a disposable/staging copy, check app/server mixed versions, then approve production migration/deployment separately. Rollback can return to the older application/server while leaving optional tables intact; do not drop route or attendance data. **No production migration was run.**

The history API restricts visibility to the last 30 days even before physical cleanup. Each successful ingestion deletes at most 1,000 expired diagnostic rows; expiry cleanup is ingestion-driven, so inactive-service physical retention can exceed 30 days until another ingestion. Operational scheduled retention, backups and the wider movement-data privacy audit remain item 36. Existing endpoint authentication/role/workspace policies apply; this stage's fixture checks are not a complete stale-authority audit of every location endpoint.

### Platform and verification boundary

Current official [Expo Location documentation](https://docs.expo.dev/versions/latest/sdk/location/) and [Android background location guidance](https://developer.android.com/develop/sensors-and-location/location/background) retain permission, background-execution and device-policy limitations. Observations run only when the app/task executes; no JavaScript timer guarantees a callback or recovery after termination/force-stop. Registration is observed through the available Expo API; actual foreground-service execution and battery-optimization state are explicitly **unobserved**, not inferred healthy. Installed supported-native validation remains required. [Expo SQLite documentation](https://docs.expo.dev/versions/latest/sdk/sqlite/) describes persistence and exclusive transaction behavior; real SQLite adapter tests verify SQL/rollback here but do not establish native process-death durability.

Validation checkpoints: **417/417** complete-suite tests passed before the final migration/paging/task-completion additions; **59/59** disposable MySQL groups passed, followed by **14/14** final baseline/diagnostic MySQL checks including mock-fix exclusion and read retention. Both generated containers were removed after ownership verification. Final full-suite, typecheck and lint results are recorded in the handoff below. Local server compilation: **570.3 KiB** (Stage 32: 555.4 KiB); this is a server artifact, not an APK or mobile performance measurement. No APK/app export, install, deploy, push, production DB write, phone setting or attendance record action occurred.

### Final handoff and count

- **Implemented and source/integration verified:** the complete item-08 bundle. Final full suite **420/420 pass**, zero failed/skipped tests, **210.07 seconds** under concurrent static checking. After lint identified a new ref write during render, the write moved into the focus effect; the final component rerun passes **3/3**, with no rule disabled. This timing is test-run duration, not app performance.
- Final `tsc --noEmit` passes. Final whole-repository ESLint: **0 errors / 48 pre-existing warnings**, matching the Stage 32 warning baseline. New diagnostic source/test targeted lint: **0 errors / 0 warnings**. `git diff --check` passes. Original uncommitted work and the reported `hgvh` ownership boundary remain preserved.
- **Not phone-verified:** the new historical panel, text scales, native callback timing, observation durability under process death, offline drain latency, first-fix latency, provider/battery state and actual map display on a supported installed binary. No device action was taken in this stage.
- **Still open:** the original 12 IDs **03, 19, 22, 23, 26, 32, 33, 35, 36, 38, 39, 40**. No actual employee route was used to establish an hours-long gap cause, and no provider/payroll/production acceptance is inferred from these tests.
- **Next source bundle:** remaining background/overnight recovery and current identity/authorization boundaries, using the new diagnostic evidence path rather than changing capture frequency without a reproduction. For release: review/preflight the additive migration on staging, verify old/new app-server combinations, obtain separate authorization for native build/install/deployment, then run the approved non-admin/no-visit/known-movement/offline/termination/overnight matrix and compare coverage/latency/battery. A true force-stop cannot be advertised as uninterrupted tracking.

**Major count: 27 source-covered / 13 open → 28 source-covered / 12 open. Specific ledger: 111 → 112 (D112 counts the entire coherent bundle once).** All 40 original rows remain; item 08 moved to source-covered, while its real-world acceptance remains explicitly in the existing device/root-cause gates. This follows the same source-covered standard as items 01/02/06/10, not a claim of production completion.

Final artifacts: `.audit/2026-12-01/stage35-full-tests-final.log`, `stage35-ui-final.log`, `stage35-typecheck-final.log`, `stage35-lint-full-final.log`, `stage35-lint-final.log`, `stage35-mysql.log`, `stage35-mysql-final.log`, `stage35-server-build-final.log`, `stage35-diff-check.log`. These contain fixture outcomes/static-check results; no employee routes or credentials were added.

## Stage 36 — Background recovery and overnight tracking bundle (4 December 2026)

D113 groups the related recovery changes together. **Major count remains 28 source-covered / 12 open; specific ledger 112 → 113.** Item 22 is advanced in source but remains open under its existing installed-native process-death/reboot/OEM acceptance gate. This stage does not reclassify that gate to inflate the count. The reported hours-long movement gaps remain unproven (03), and the broader manual/geofence/payroll lifecycle remains open (23).

### Confirmed defects and implemented behavior

| Area | Evidence and correction | Confidence / reproduction |
|---|---|---|
| Checkout lock inversion | A serialized attendance event awaited tracker stop; tracker stop awaited the same attendance queue to hand back the watchdog. Native event wrappers now finish their attendance queue operation before awaiting tracker cleanup. | Confirmed source lock cycle; the actual attendance module test awaits a stop adapter that re-enters the actual watchdog handoff and completes. Not an observed cause of the reported employee GPS gaps. |
| Cleanup lost on JS restart | Confirmed geofence checkout now persists an owner/attendance-scoped stop intent before removing its submission queue entry. The intent is retried outside the attendance queue, retained on failure, and removed only if the stored intent still matches. | Actual module with retained AsyncStorage adapter across two JS runtimes: failed stop retries without submitting another checkout. Android storage/process durability still needs device evidence. |
| Stale checkout stops newer activity | Delayed cleanup checks the local attendance binding inside the tracker lifecycle queue. A different shift is skipped without cancelling its restoration or visit navigation. Missing/historical ownership requires authoritative proof; an orphan producer is stopped only after current checkout evidence. | Tests cover replacement attendance, offline unknown ownership, concurrent restore, orphan registration and retry after local segment completion. |
| Queued checkout cleanup failure | The offline queue passes the original attendance ID to cleanup and retains its idempotent submission until cleanup succeeds. A replacement-shift result does not change its checked-in flag or publish a stale checkout notification. | Actual mobile API with adapters covers native-stop failure/retry using the same request ID, queue retention and replacement-shift isolation. Legacy manual entries without an attendance ID and the broader simultaneous screen/business-flow matrix remain under 23. |
| Registered but silent producer | Foreground reconciliation uses native callback evidence, not movement or upload success. Five minutes of silence permits bounded native re-registration of the same local session. Attempts survive JS reload: two automatic attempts per unchanged callback episode, five-minute cooldown; an explicitly successful registration that disappears permits one immediate repair. An explicit visible Retry remains available. | Decision/runtime regressions cover no callbacks, fresh stationary callbacks, future clock, outage, failed startup, missing registration, repeated reload/reconciliation and fresh-callback recovery. These thresholds are foreground repair policy, not a guaranteed background detection deadline. |
| Misleading startup health | A new/restarted registration, or a retained registration with no callback evidence, stays `starting`. Mere registration and upload success do not certify GPS capture. Waiting/exhausted recovery remains actionable and degraded. | Runtime regression covers passive repeated refresh before the first callback. |
| Competing native producers / unsafe start | Unreadable registration is not treated as OFF. Watchdog handoff verifies that stop actually succeeded. New/restarted field producers require visible app state, rechecked after native awaits; failed handoff cannot silently start another producer. Unknown Android precision is not treated as fine permission. | Permission, failed/no-op native stop, unknown registration, visibility and cancellation tests. GPS request frequency and existing Nominatim/Valhalla integration remain unchanged. |
| Overnight state | Offline continuation requires the local checked-in flag plus the existing verified owner/workspace/attendance binding and cached enabled policy. A stale caller hint cannot revive a locally checked-out shift. Midnight does not rotate a route or fabricate attendance. | Actual SQLite queries through a fresh database module preserve the binding, points on both sides of IST midnight, original timestamps/order and recovery budget. Actual MySQL active-attendance lookup in a reopened server runtime recovers a historical-ID overnight check-in, ignores another workspace's checkout and honors the correct geofence checkout source. |

### Recovery and checkout interactions

```mermaid
flowchart TD
  OS[Android persisted task / location callback] --> Capture[Capture and filter]
  Capture --> Queue[SQLite original session and ordered queue]
  Queue --> Upload[Retry and authenticated upload]
  Upload --> API[Server storage / historical admin route]
  OS --> Attendance[Serialized attendance geofence verification]
  Attendance --> Receipt[Confirmed checkout + durable scoped stop intent]
  Receipt --> Released[Release attendance queue]
  Released --> Stop[Serialized tracker cleanup; verify attendance binding]
  Stop --> Handoff[Attendance watchdog handoff]
  Foreground[Visible app reconciliation] --> Proof[Verify current identity, attendance and policy]
  Proof --> Repair[Inspect callback and registration; bounded recovery]
  Repair --> Queue
```

Queue handoff now has a single direction when a native event awaits completion. Recovery retains the original route segment and pending points; it does not mark missing intervals as travelled. Visit navigation is notified only when scoped checkout cleanup applies. A system or geofence checkout remains distinct from a manual action; no payroll calculation or cutoff business rule was changed.

### Native evidence and employee UI boundary

Global background task imports remain at app startup. The installed Expo SDK source includes persisted task restoration and a boot/package-replaced receiver; its location consumer attempts foreground-service promotion on host resume and refuses promotion while the app is backgrounded. Registration alone therefore cannot prove an executing foreground service. No native source or manifest was modified in this stage.

The employee tracking setup adds a concise active-shift reminder to reopen Attendance after a phone restart and explains that force-stop may prevent recovery until reopening. Existing permission, provider and OEM battery guidance remains. No new permission prompt, phone setting change or physical UI verification was performed.

Current official documentation was checked on 4 December 2026: [Expo Location](https://docs.expo.dev/versions/latest/sdk/location/) describes background permissions and termination/OEM limits; [Expo TaskManager](https://docs.expo.dev/versions/latest/sdk/task-manager/) requires global task definition and distinguishes persistent registration from task execution; [Android foreground-service start restrictions](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start) restrict background service starts, including location permission considerations. The conservative visible-app repair path follows these constraints. It cannot guarantee capture after force-stop, reboot, OEM termination or loss of permissions/providers.

### Verification record

Final full regression: **436/436 pass**, zero failures/cancellations/skips (384.59 seconds). Final typecheck passes. Whole-tree ESLint completed with **0 errors / 48 existing warnings**; after the last queue changes, final lint of all Stage 36 source/tests completed with **0 errors / 3 existing attendance-api warnings**. Final diff check passes. MySQL **60/60 groups passed** against an owned disposable local MySQL 8.4 container, which was removed; no production database was used. The new overnight integration check is part of this total. The existing backend compiles locally to **570.3 KiB**. Initial full regression passed **434/434** before the final queue cleanup expansion; it is not substituted for the final rerun. An intermediate checkout regression correctly caught a fixture still returning `void` after the lifecycle contract became a boolean; the fixture now returns the real successful contract, with separate false/rejection tests retained. No test was skipped or disabled.

Before/after source-level observations: stale registration now has at most two automatic repair attempts per unchanged callback episode instead of no passive repair; unknown/ineffective handoff causes zero replacement starts; old checkout cleanup leaves replacement navigation untouched; pending stop survives simulated JS restart; overnight points keep their original IDs, times and order. These are deterministic operation/state checks, not measured battery, route accuracy, time-to-first-fix or phone responsiveness. Phone/full-shift acceptance remains 03/22/38/40. No APK/app export, installation, deployment, push or production mutation was performed.

Final run logs (local, ignored): `.audit/2026-12-01/stage36-full-final.log`, `stage36-mysql.log`, `stage36-typecheck-complete.log`, `stage36-lint.log`, `stage36-lint-complete.log`, `stage36-server-build.log` and `stage36-diff-final.log`. Next source priority: remaining legacy/unbound manual attendance and visit/checkout races (23), then identity/authorization boundaries (26/36). Broad recovery acceptance stays open until the approved native matrix is actually executed.

## Stage 37 — Manual checkout/visit races, then account-session isolation (4 December 2026)

Two source bundles are grouped as **D114 and D115**, taking the specific ledger **113 → 115**. The broad count remains **28 source-covered / 12 open**. Item 23 also includes external payroll/rejected-close business acceptance and the native race matrix; item 26 also includes unresolved historical identity/provisioning paths. Those requirements have not disappeared simply because these source bundles pass tests. No APK build/install, app export, deploy, push, production mutation or phone action was performed.

### D114: manual checkout and visit lifecycle

| Confirmed defect | Implemented correction and evidence |
|---|---|
| P0: Manual checkout did not validate its intended attendance ID. A delayed request could target a replacement shift. | The screen captures the expected shift before asynchronous biometric/GPS work. The server checks the supplied ID under the canonical attendance lock; legacy evidence predating the current check-in is rejected. Committed retries still return the original receipt. Actual HTTP tests cover stale binding, legacy evidence and replay after a new check-in. |
| P0: Checkout cleanup was durable only on the background geofence path; an older receipt could stop newer activity. | Shared serialized cleanup storage now records confirmed bound manual, foreground and background checkouts before success returns. It retains multiple owner/shift intents, reads the old single-intent format, and removes only completed intents. Legacy unbound receipts require server-confirmed current closure before native/navigation cleanup. Offline uncertainty retains the retry instead of stopping a potentially new shift. |
| P1: Late permission/watch startup, GPS callback, hydration or arrival response could resurrect or change a stopped/replaced navigator. | Provider operations capture a generation before awaits; obsolete subscriptions remove themselves and stale callbacks/arrival responses have no side effects. Persistence writes are ordered. Saved active navigation must match the current attendance; unbound legacy saves are previews. Screen directions and visit actions also use scope/revision guards and immediate double-tap exclusion. Actual hook/callback tests cover checkout, unmount, workspace changes, replacement visit and late completion. |
| P1: Starting directions attached a watcher, then the active-state effect attached another. | The effect now attaches only a hydrated active navigator with no existing watcher. A successful start has **one** watcher in the runtime harness. GPS cadence is unchanged. This is a source operation count, not battery/frame-time measurement. |
| P0: Visit arrival/start/completion checked attendance outside the checkout/Save Access lock. | All three mutations now share the canonical attendance lock, then resolve current attendance and identity. Existing start/completion transactions reuse the held connection and row locks. Optional expected-attendance IDs reject shifted contexts; missing/different attendance workspaces fail closed. Real MySQL tests exercise checkout-first, visit-first and concurrent starts across independent runtimes. |
| P1: Cancellation between arrival read and update could still return successful arrival. | Arrival requires an affected row before returning success. A real MySQL barrier test cancels after the read and verifies HTTP 409, cancelled status and no arrival timestamp. |
| P1: A false result from tracking reconciliation conflated disabled tracking with ended attendance. | Navigation checkout notification now follows verified absence of attendance, rather than the capture-enabled flag. The regression preserves directions when admin tracking is OFF while attendance remains active, then signals checkout when attendance actually ends. |

Manual/foreground response handling now checks the current account and replacement local attendance before changing its UI/checked-in state. Checkout retry keys include the attendance ID, so an uncertain request from an old shift cannot be reused for a newly selected shift. The local checked-in writer accepts an expected owner. Historical attendance fallback uses matching-workspace checkout evidence. No payroll/worked-hours formula, visit schedule rule, geofence accuracy threshold or GPS sampling interval was changed.

### D115: account/session ownership

Confirmed source risks: a selected account with no own token could fall back to another stored/global token; issuing a new login overwrote the previously selected account's token before `/auth/me` verified the new account; late auth/status responses could clear a new token or write attendance state into the replacement account.

The selected account now uses only its own token. Signed-out bootstrap retains the explicit global pending token, but never chooses an arbitrary sole saved-account token. Sign-in issuance stores a pending token without replacing the selected account bearer. `/auth/me` explicitly uses that issued token; hydration binds the verified token before publishing the selected user and rejects changed account/proof. Token removal no longer promotes another account into the global slot. Stale invalidation rechecks the expected token at removal. Attendance requests check both expected owner and token before send/after response, and status reads spanning an attendance mutation cannot update the local flag.

Tests execute the actual storage functions with explicit storage adapters and the actual attendance API transport: fresh sign-in, account switch, preserved previous token, missing token, superseded login, stale invalidation, explicit bearer selection, delayed attendance response and attendance-scoped retry IDs. These checks do not certify every historical migration/provisioning consumer or native AsyncStorage behavior under process death. Identical-ID recreation, missing identity evidence and broader authorization remain open under 26/36; no guessed account linking was added.

### Data flow and compatibility

```mermaid
flowchart LR
  Tap[Manual checkout / visit action] --> Binding[Capture owner and expected attendance]
  Binding --> Evidence[Fresh action GPS / required identity check]
  Evidence --> Lock[Canonical server attendance lock]
  Lock --> Commit[Attendance receipt or visit row transaction]
  Commit -->|Checkout only| Receipt[Durable scoped checkout cleanup]
  Receipt --> Tracker[Serialized tracker stop]
  Tracker --> Nav[Invalidate the matching navigator]
  Login[Issued login token] --> Verify[Explicit-token auth/me]
  Verify --> Owner[Bind token to verified user before selection]
```

The new visit attendance field is optional, and the existing manual attendance field is now enforced. No schema migration or dependency is added. Older servers ignore the new binding, so deployment ordering/mixed-version acceptance remains a release gate: server validation must be present before claiming the new stale-shift protection on a deployed client. Existing Nominatim/Valhalla work is retained.

Employee UX changes are behavioral: double taps coalesce; cancelled/changed flows stop showing busy state; late responses do not reopen another visit or announce an obsolete arrival; valid active directions survive the Live Tracking policy being switched off. No physical layout, large-text, voice, permission or navigation acceptance is claimed in this stage.

### Verification and remaining gates

Actual disposable MySQL **64/64 groups pass**, including four new visit/attendance/cancellation groups; the owned container was removed. Initial whole regression passed 448/448, then 452/452 after token changes; the final rerun includes the final legacy-cleanup/policy-off regressions and is recorded below. Backend compilation passes at **572.2 KiB**. Logs remain local under `.audit/2026-12-01/stage37-*`; no secrets or employee routes are included in this report.

Still open: real manual/geofence/native process races and full-shift device evidence; external payroll receipt/rejected-close acceptance; remaining provisioning/identity-generation and authorization consumers; representative phone performance/large-text testing. Source test passes do not prove deployed behavior or production readiness.

Final Stage 37 verification: **454/454 complete regressions pass**, zero skipped/cancelled/failing (105.60 seconds); **64/64 disposable MySQL groups pass**. Final typecheck passes. Whole-tree lint passes with **0 errors / 48 existing warnings**, followed by clean final tracker/lifecycle/test lint after the last changes. `git diff --check` passes. New helpers and tests add no package dependency or schema change. Final logs: `stage37-release-checks.log`, `stage37-mysql-final.log`, `stage37-typecheck-release.log`, `stage37-lint-final.log`, `stage37-last-lint.log`, `stage37-server-build.log` and `stage37-diff-check.log` under `.audit/2026-12-01/`.

Counter handoff: **115 specific source fixes/improvements; 28 source-covered / 12 open broad work items**. D114 and D115 count whole related bundles, not individual assertions. Next source work is the remaining identity/provisioning and authorization consumers, including ambiguous/recreated identity evidence and authoritative workspace/role boundaries; remaining payroll acceptance and approved native/full-shift tests still have their own gates.


## Stage 38 — identity namespace and authenticated workspace isolation (4 December 2026)

Priority: remaining identity/provisioning and authorization consumers after Stage 37's attendance/visit race bundle. Repository root reconfirmed as `D:/Enterprise-Suite-Pro`; existing changes preserved. No native build, install, export, deployment, production database or device action.

### Confirmed defects and corrections

| ID | Severity / evidence | Reproduction and affected files | Correction / confidence |
|---|---|---|---|
| D116 | P0 cross-owner historical identity risk; three new regressions failed before the correction | Give an approved request `req` to account A and an approved app user `access_req` to B; both email groups previously emitted the same alias. A current numeric/prefixed ID occupied by an app account with another email had a similar problem. Separately, an approved `access_` app user without its request row remained isolated despite surviving approved evidence. `server/services/identity-recovery.ts` | Individual and indexed roster recovery validate every emitted app/request alias against occupied IDs. Numeric prefix case is normalized in the bulk index. Reviewed output receives the same check. Missing request can fall back to the exact approved app row; conflicts require review. High confidence from reproduced source failures; no assertion that a production employee suffered this collision. |
| D117 | P0 authenticated profile/workspace isolation risk; actual handler/function tests | A token for account A and an email cache returning account B previously allowed `/auth/me`, request workspace and WebSocket workspace lookup to consume B's profile. Missing cache also assigned a default workspace. `server/services/auth-subject.ts`, `server/routes/auth.routes.ts`, `server/routes.ts` | Candidate profile must match token subject directly/numerically or through mutually verified surviving historical aliases. Conflicts return no profile; `/auth/me` distinguishes 409 identity conflict from 503 unavailable verification and does not revoke either session. HTTP/WebSocket workspace resolution rejects mismatches; synchronous cache lookup grants no fallback workspace. High confidence for these consumers; full login/provisioning and authorization audit remains open. |

### Design and compatibility

Historical records are not rewritten, numeric owners are not remapped, and no schema/dependency change is introduced. Normal SQL recovery adds bounded ID lookups for occupied app/request namespaces; roster recovery uses already-loaded request-local maps without per-person network queries. This is a correctness change, not a measured performance improvement. No GPS frequency, queue, geofence, map geometry or Nominatim/Valhalla behavior was changed.

```mermaid
flowchart LR
  Token[Authenticated token subject] --> Proof[Exact ID or mutual historical proof]
  Candidate[Email-selected profile candidate] --> Proof
  Proof -->|Verified| Profile[Profile / HTTP workspace / WebSocket workspace]
  Proof -->|Conflict or unavailable| Refuse[No replacement profile or default workspace]
  Evidence[Approved surviving identity evidence] --> Aliases[Proposed aliases]
  Aliases --> Occupancy[Check occupied app and request IDs]
  Occupancy -->|Consistent| Consumers[History / tracking policy / roster consumers]
  Occupancy -->|Conflicting| Review[Explicit administrator review required]
```

UX is behavioral in this stage: explicit identity-review/retry errors replace wrong profile/workspace responses; a missing request no longer prevents recovery from an exact approved app record. No visual or phone acceptance is claimed.

### Verification and open gates

Full regression: **461/461 pass**, no failures/skips/cancellations (262.76 seconds on this run). Final focused identity/auth tests: **16/16 pass**, including reviewed collisions and uppercase numeric prefix. Initial and final typecheck pass. Backend compilation passes at **575.5 KiB**. Diff check passes before documentation updates. Logs: `.audit/2026-12-01/stage38-*`.

Three disposable MySQL groups were added for cross-owner policy-write prevention, SQL/bulk numeric collision parity, and surviving approved-app recovery/policy readback/profile proof. Initial execution could not connect to the local Docker engine. Docker Desktop was started through its CLI and a bounded rerun was initiated; its final outcome and lint result are recorded below. No live database configuration was loaded.

Remaining item 26 gates: ambiguous credential lookup/provisioning and migration consumers, numeric remapping, missing/changed evidence, identical-ID recreation and physical acceptance. D117 prevents a mismatched candidate from escaping these selected consumers; it does not claim a complete replacement of email-keyed authentication/cache storage. Item 36 remains open for authoritative role/workspace audit across other endpoints, retention/rate limits, representative query plans and rollout evidence. Native, payroll and complete UI/performance acceptance gates remain separately listed in the progress record.

Counter: **117 grouped/specific source fixes (+2); 28 source-covered / 12 open broad items (40 total)**. Source-covered does not mean production-verified. Next priority remains authenticated subject-first provisioning/profile loading and the remaining workspace/role authorization consumers, then the pending payroll/native/performance gates.

Final Stage 38 verification: Docker recovered and **67/67 groups passed on isolated MySQL 8.4.13**, including all three new namespace/policy groups. The generated container was removed after ownership verification; productionDatabaseUsed=false. Whole-tree lint finished with **0 errors / 48 existing warnings**. Final typecheck, backend compilation and diff check pass. Full regression remains **461/461**, followed by **16/16 final focused identity/auth regressions** after the last normalization/namespace changes. The initial Docker connection failure is retained in `stage38-mysql.log`; successful rerun and cleanup are in `stage38-mysql-retry.log`. Other final logs: `stage38-full-tests.log`, `stage38-focused-final.log`, `stage38-typecheck-final.log`, `stage38-lint.log`, `stage38-server-build.log`, `stage38-diff-final.log`. No unresolved relevant automated test failure is being hidden or disabled. Phone, deployed-service and full-shift verification remain unperformed in this stage.


## Stage 39 — login/profile identity, workspace authorization and atomic provisioning (4–5 December 2026)

Repository root and dirty status reconfirmed in `D:/Enterprise-Suite-Pro`; no user work reset/replaced. This stage continues open items 26/36. Counter: **117 → 119 grouped source fixes; 28 source-covered / 12 open major items**. The broader identity/authorization bundle is not declared complete.

### Evidence-backed defect register

| Group | Severity / confirmed source cause | Fix and reproduction coverage |
|---|---|---|
| D118 | P0 identity/access isolation: cached lookup derived a username from any email prefix; SQL selected the first email/login match; profile hydration followed email instead of token subject; password/database errors could fall back to cached credentials. JWT role and workspace cache could outlive Save Access. | `auth-identity.ts`, `current-account-auth.ts`, `auth-profile-snapshot.ts`, `routes.ts`, `auth.routes.ts`: complete-identifier lookup, duplicate/shared-email credential rejection, subject-first profile lookup, approved surviving historical identity recovery, current per-request authorization snapshot and explicit outage/conflict responses. Tests cover wrong domains, duplicate email, changed email, no legacy password hash, username-only credentials, old numeric/app/request subjects, revoked role, changed/empty workspace and storage outage. |
| D118 | P1 inconsistent hydration: concurrent role/workspace writes could be read from different committed states; empty access retained stale assignment; deleted workspaces could return through legacy company state; stored HR/manager job could be misread as employee. | A repeatable-read snapshot uses one connection for the profile and its access evidence. Indexed requested-company lookup stays on that connection, with no legacy fallback. Actual MySQL barriers verify old role + old workspace together, then fresh role + fresh workspace on the next request. Empty access stays empty. |
| D119 | P0 provisioning/privilege isolation: same-email creation was not serialized, base account writes could survive failed policy migration, callers retained pre-provisioning IDs, and rights delivery selected/updated accounts by email or login rather than exact ID. | Same-email hashed MySQL lock and one account/policy transaction; no nested pool acquisition in policy migration; canonical ID published only after commit and restored on rollback. Exact active-admin row is locked during rights delivery; no late admin/status replay can reactivate a disabled or demoted account. Real MySQL tests cover two runtimes, failed create/update, retained policy, missing current ID, retries, shared-email neighbors and demotion/deactivation. |
| D119 | P1 approval hydration/schema compatibility: request cache could substitute stale evidence; approved request fields lacked owner verification; assignment migration used unsupported MySQL `ADD COLUMN IF NOT EXISTS`. | Approval reads current request/account candidates, resets local cache on failed persistence, and excludes email/login from geofence ownership aliases. Only verified approved request aliases hydrate access. Nullable stockist columns use information-schema checks and tolerate a concurrent duplicate-column addition. Existing data is preserved. |

These are source/integration findings, not evidence that a specific production employee experienced them. No employee coordinates, passwords or tokens are included in this report.

### Current flow and design boundaries

```mermaid
flowchart LR
  Token[Bearer / stored active session] --> Subject[Token subject and proven historical ownership]
  Subject --> Snapshot[One consistent profile / role / workspace snapshot]
  Snapshot --> Request[Request-local verified profile]
  Request --> Routes[Current role and workspace authorization]
  Snapshot --> WS[WebSocket role + workspace check]
  WS --> Recheck[Recheck every 15 seconds]
  Provision[Provision or retry] --> Lock[Same-email hashed MySQL lock]
  Lock --> Transaction[Account row + policy migration transaction]
  Transaction --> Commit[Commit then return canonical ID]
  Commit --> Rights[Separate exact active-admin rights transaction]
```

Normal requests use a fresh snapshot, not a cross-request authorization cache. An already authorized in-flight request is not automatically cancelled by later revocation; existing sensitive business transactions still need their own authoritative row/lock checks. WebSocket revocation detection is bounded by the existing 15-second check interval and execution/network availability, not instantaneous.

Numeric subjects first use exact current IDs; a missing retired numeric ID can recover only through the existing approved evidence resolver. Approved app/request-only subjects retain their own profile for an already valid stored session. This does not invent a new credential or silently provision those accounts. Historical token subjects are not overwritten: verified canonical attendance IDs are accepted through the request's proven owner while token/session revocation remains bound to the original stored session.

Provisioning uses the same held connection for account writes and policy copying. Table readiness finishes before BEGIN because MySQL DDL commits transactions. Failed account/policy work rolls back together and does not publish an uncommitted ID. The new assignment-column migration is additive and backward compatible; there is no destructive migration or credential reassignment. Nominatim/Valhalla, GPS frequency, geofence capture, local queues and route rendering were not changed.

### Validation and performance evidence

Initial full regression passed 468/468, then 470/470; final full regression **472/472** passed (172.58 seconds), followed by **19/19 final auth/attendance checks** including the last historical-token guard. Final isolated **73/73 MySQL groups** passed and the owned disposable container was removed. Earlier new-fixture failures (missing `legal_name`, then `requested_at`) were corrected in the fixture and rerun; no failing test was disabled. A test-only TypeScript inference error was corrected with an explicit fetch response type. Whole-tree lint has **0 errors / 48 existing warnings**. Final typecheck/build/lint evidence is appended below.

No phone, production service, full-shift tracking, APK size, battery, frame-time or production latency measurements were taken. Backend bundle was approximately **586.5 KiB** before the last small attendance-owner guard. Request tests confirm one loaded authorization profile per request; this is not a claim that additional fresh MySQL reads are free. Representative API latency/query-volume profiling remains open. Logs are under `.audit/2026-12-01/stage39-*`.

### Explicitly remaining

- Legacy secure credentials remain email-keyed. When ownership is ambiguous, login fails closed with review guidance; existing secrets are not copied to both accounts. Safe account-owned credential migration/reset needs its own reviewable implementation and acceptance.
- Account + policy provisioning is atomic. Bootstrap credential writes and the entire access-request review workflow are not yet one atomic unit with it. Concurrent approval/rejection, credential reservation and partial review/retry still need an end-to-end transaction/idempotency audit. This stage does not label that work complete.
- Same-email provisioning calls serialize each other; races with other account writers still need authoritative business-version/lock checks where appropriate. Exact grant checks prevent stale privilege replay but do not constitute a full audit of every writer.
- Identity evidence cannot reconstruct deleted history or distinguish identical-ID generations without trustworthy generation evidence. Numeric remapping remains review-only.
- Broad role/workspace endpoint audit, mid-request revocation boundaries, retention/rate limits, representative query plans, physical/native and deployed acceptance remain open under the original items.

Next priority: credential reservation/account ownership and approval-review transaction/idempotency, then the remaining authorization writers. No APK build/install/export, deploy, push, production write or phone setting change was performed.

Final handoff checks (5 December 2026): typecheck passes (`stage39-typecheck-handoff.log`); final changed-file lint passes with zero errors (`stage39-lint-handoff.log`), following whole-tree lint at 0 errors / 48 existing warnings. Backend compile passes at **586.7 KiB** (`stage39-build-handoff.log`). Final diff check passes (`stage39-diff-handoff.log`). Final code coverage is the 472-test full run plus the 19-test final auth/attendance run; actual isolated MySQL is 73/73 with owned-container cleanup (`stage39-mysql-atomic.log`). No relevant test remains failing or disabled. Counter: **119 source fixes; 28 source-covered / 12 open**. Remaining scope above is unchanged; no production/native verification is claimed.


## Stages 40–41 — Approval/bootstrap credentials, recovery and request authorization (5 December 2026)

Repository root reverified as `D:/Enterprise-Suite-Pro`; existing dirty files retained. No APK build/install/export, deployment, push, production data, phone settings or app data changes. No device verification was attempted, per the code-only instruction.

### Confirmed defects and fixes

| ID / severity | Reproduction and evidence | Cause confidence / implemented change |
| --- | --- | --- |
| D120 / P1 | Old signup/bootstrap wrote an email secret before the account transaction; review wrote account, rights, request and geofences separately. A failure could leave partial activation or a changed password. | Confirmed from the real call graph and MySQL failure injection. One owned transaction now includes the mandatory writes; cache publishes after commit, same-email/global-bootstrap locks serialize competing operations, review audit identifies the committed decision. |
| D121 / P1 | Two canonical accounts sharing an email could not safely own the email-keyed secret; a reset between password verification and token issuance could permit a stale credential to obtain a session. | Confirmed code boundary. Exact account/generation-owned scrypt credentials, uniquely verified legacy migration, administrator preview/confirmation/recovery, version guard inside the issuance lock and atomic exact-alias revocation. |
| D122 / P1 | GET access requests returned the entire DB list to HR/managers and fell back to an unscoped cache on outage; destination-only approval could claim a foreign source request. Explicit employee/app-admin jobs did not reliably survive fresh profile hydration. | Confirmed handlers/helpers. Current source/destination scope checks, snapshot-scoped list, fail-closed outage handling, no nonnumeric-to-numeric SQL coercion, and explicit app-role hydration while retaining separate Dolibarr system-admin rights. |

```mermaid
flowchart LR
    Signup[Signup / bootstrap / review] --> Lock[Email lock; global lock for initial bootstrap]
    Lock --> Tx[MySQL transaction]
    Tx --> Account[Account + policy / workspace access]
    Tx --> Owned[Account-owned password + generation]
    Tx --> Request[Request binding + decision audit]
    Tx --> Rights[Required rights + approval geofences]
    Tx --> Commit[Commit, then publish response/cache]
    Login[Verify password] --> Version[Remember verified credential version]
    Version --> SessionLock[Canonical attendance lock]
    Recovery[Confirmed exact-account recovery] --> SessionLock
    SessionLock --> Guard[Recheck version before session replacement]
    SessionLock --> RecoveryTx[Recovery transaction: password + revocation + audit]
```

Legacy email secrets remain in place for a reversible additive schema transition, but owned credentials always win in the new code. Shared secrets are never copied to two owners. A rejected request can be resubmitted using the verified existing owned password; wrong-password resubmission cannot change it. An older request without adequate ownership evidence remains review-only. Bootstrap session creation is a separate step with an explicit account-created/session-failed response; the committed account is not erased. Notification delivery after signup remains separately fallible.

The approval transaction locks the pending owner and checks its generation/binding, avoids reactivating an already active changed account, validates actual stored workspaces and commits office/geofence membership rather than swallowing a sync error. Same decision retries return the audited decision; conflicting decisions return 409. HR/manager requests without an unambiguous assigned/source workspace stay in the administrator queue. An application administrator is distinct from native Dolibarr system privileges; role reload must preserve that distinction.

### UX and boundaries

Expanded Account & Access contains a collapsed **Recover sign-in password** action for a different current numeric account. It loads current ID/login/email evidence, uses a masked password field, asks for ownership evidence/reason and confirmation, and provides explicit save/cancel/busy/error/success states. Controls have a minimum 44-unit touch height. Password drafts are not persisted or logged and clear on completion/cancel/unmount. A network retry reuses the decision ID; later conflicting changes require a fresh preview. Superseded replay reports that a newer password exists without revoking a newer login. This was inspected through the actual JSX/callback harness, not a phone screenshot or native accessibility run.

The observed generation is `rowid + datec`, not immutable identity history. Missing/reused creation timestamps, generation claims across every legacy token/history consumer, staging schema compatibility, unsupported app-only administrator provisioning and real device acceptance remain open. Mixed old/new credential writers are not safe: see `AUTH_CREDENTIAL_MIGRATION.md` for the additive migration and coordinated cutover/rollback constraints. No deployment is authorized by this report.

### Validation so far

Stage 40 full regression passed **481/481**; focused HTTP/component checks passed **8/8**. The Stage 40 final isolated MySQL run passed **85/85 groups** and removed its owned local container. Stage 41 initial focused regression passed **22/22**, and the first scoped MySQL run passed **86/86** before the final rejected-resubmission/role cases. Whole-tree ESLint initially exhausted a deliberately capped 1 GiB heap; rerun at 3 GiB finished with **0 errors / 50 warnings**, including two newly introduced warnings subsequently corrected. No test was skipped or disabled. Final expanded verification is appended below. Initial server-only compilation was 617.4 KiB; that is not APK size or runtime memory. No native capture, route accuracy, battery or device speed claim is made.

Counter: **122 grouped/specific source fixes; 28 source-covered / 12 open broad work items**. Original 40-item denominator is unchanged. D120–D122 advance items 26/35/36; those major items still include explicit legacy/native/release and broader-audit work, so they are not falsely marked complete.


### Resume verification — 8 December 2026

The interrupted final command had not applied the proposed workspace-preservation patch. Four new regression cases reproduced its overwrite of recovered multi-workspace ordering, explicit empty access, removed-workspace evidence and invalid saved access. The implementation now retains an existing access row and its original reviewer/timestamp; it initializes access only when no saved row exists. Removed offices are filtered from the returned active profile without destroying saved evidence. All four standalone regressions pass (`stage41-workspace-repro.log` contains the original failures; `stage41-workspace-fixed.log` records the successful correction). The MySQL matrix also now checks actual migrated multi-workspace and empty access with retained reviewer metadata. This completes a correction within D120/D122, not an extra inflated fix count.

Previous expanded verification was 484/484 full regressions and 88/88 MySQL groups, with owned-container removal. Those runs preceded the final workspace patch and boolean native-privilege input check. On resume, typecheck failed with a fatal memory allocation error; the concurrent focused run passed 24 checks but one test-file process exited with Windows code 3221226505 instead of completing its four tests. These are failed/incomplete runs, not green validation. Host free physical memory was approximately 249 MiB at the time. Validation is being rerun sequentially; no assertion was disabled, and no unrelated user process or service was stopped. Docker Desktop was started locally for disposable-only MySQL checks. No production database, APK, app data or device setting was changed.


## Stage 42 — Supervisor push recipient isolation (8 December 2026)

A disposable MySQL run reproduced an `Illegal mix of collations` error in the supervisor-recipient query. Inspection confirmed that the previous query joined app-user roles through a shared email, accepted a device's stored company without rechecking current workspace access, and used a less restrictive Dolibarr query after any lookup failure. These were confirmed authorization defects in the query, not proof that a real employee received a wrong notification.

The supervisor sender now selects candidate registrations by workspace, then verifies each batch using an authoritative database snapshot before handing it to the provider. The account resolver retains exact current/historically verified ownership; active role comes from that owner, never another same-email row. Explicit canonical workspace access wins, including empty access. Where only verified legacy access rows survive, they must agree. Missing access proof, removed workspace, ambiguous ownership, deactivation and non-supervisor role exclude the recipient. SQL lookups bind IDs as parameters and avoid cross-collation email joins. Unexpected database failures propagate to the existing notification caller instead of using an unscoped compatibility fallback.

The registration's owner, device and registration timestamp are compared against its candidate snapshot. Rotation, sign-out or account replacement before that check excludes the old candidate; only the approved registrations are passed to receipt persistence. Authorization results are reused per owner within a batch and batches remain capped at 100. The transaction ends before network I/O. This does not promise to retract a message if authorization changes after the final snapshot or the provider has already accepted it. Representative large-roster latency remains unmeasured; extra authoritative reads are not claimed as a performance improvement.

Tests added cover role/substrings, transport recipient filtering, receipt ownership, database failure without fallback, actual mixed-collation MySQL, shared-email manager/employee separation, foreign/empty workspace access, ambiguous historical IDs, token-owner changes, registration refresh, role revocation and deactivation. Provider requests are mocked; integration checks never contact Expo. Employee shift reminders still use their employee-targeted path; this change is for supervisor operational alerts.

Expo documents that a ticket reports acceptance by Expo and a receipt reports handoff to the underlying push service; neither establishes that an employee saw/read a notification. See [Expo sending notifications](https://docs.expo.dev/push-notifications/sending-notifications/) and [Expo push delivery FAQ](https://docs.expo.dev/push-notifications/faq/) (checked 8 December 2026). No native/provider delivery or closed-app acceptance is claimed. Items 19/36 remain open for broader delivery and authorization work.

Final test/build/lint outcomes and the D123 counter entry are recorded below and in the fix ledger. No APK, deploy, production mutation or phone setting change is part of this stage.


### Completed resumed checks and final follow-up

The sequential full regression passed **491/491**, zero failures, cancellations or skips (`stage42-full.log`, 123.20 seconds). This includes the new four-case workspace test, boolean system-privilege input guard, all credential/recovery tests and supervisor transport/role checks. The expanded isolated MySQL matrix passed **91/91 groups** (`stage42-mysql.log`), including actual migrated multi-workspace and explicit-empty decisions with original reviewer metadata, and the three supervisor scope/registration/outage groups. The generated local container was removed after ownership verification; `productionDatabaseUsed=false`. Sequential typecheck passed after the memory-pressure failure (`stage41-typecheck-sequential.log`, then `stage42-typecheck.log`). Earlier failures remain recorded rather than being relabeled green.

The final follow-up sanitizes the supervisor sender's externally logged failure: MySQL driver errors may contain SQL/token lists, so callers receive only the recipient-verification error category without a sensitive cause object. Provider ticket/receipt storage behavior is retained. A focused transport regression checks this final change; its outcome and final lint/backend compilation appear below.

Counter is now **123 grouped/specific source fixes; 28 source-covered / 12 open**. Broad items remain open because their native/remote acceptance and remaining audited source scope have not been proven. Source completeness for these narrow bundles is not production readiness. No APK build/install/export, deploy, Git push, external provider send or live attendance/payroll mutation was performed. During this work the user-owned repository HEAD advanced to `81d2a53`; no commit/reset/revert was issued by this agent, and the new changes remain on top of that current worktree.


### Final Stage 42 verification

After the sanitized-error follow-up, **17/17 affected tests pass**, with no skips or cancellations (`stage42-final-focused.log`, 8.50 seconds). Final whole-project typecheck exits successfully (`stage42-typecheck-final.log`). Whole-tree lint completes with **0 errors / 48 existing warnings** (`stage42-lint.log`); these warnings remain debt, not disabled checks. Server-only compilation succeeds at **627.8 KiB** (`stage42-server-build.log`). No Android bundle or APK was built. The final whitespace/diff check passes.

The full 491-test suite and 91-group MySQL run preceded only the narrow error-message sanitization; its final affected tests and typecheck ran afterward. This distinguishes the evidence without claiming that all 491 tests were rerun after that last change. No relevant failing assertion remains from this stage. Native background recovery, actual device/provider delivery, credential cutover with legacy server writers, remaining identity-generation ambiguities and broader UI/performance acceptance remain open in the 12-item register. Next work should continue the remaining identity/authorization consumers before release acceptance; no broad item was closed just because these narrower regressions pass.


## Stage 44 — Atomic visit assignment workspace and queue validation (8 December 2026)

Confirmed: assignment creation checked supervisor workspace and target identity, but did not check target saved workspace membership. Its MAX(queue_order)+1 and insert were separate autocommit operations. Concurrent requests could allocate the same position, including requests using different verified aliases of the same employee.

D124 introduces withVisitAssignment. It acquires the same canonical MySQL advisory lock used by Save Access/deactivation, re-resolves identity after acquisition, then locks the active account and saved access rows inside one transaction. Existing workspace proof is required; explicit canonical empty/foreign access overrides legacy grants. Legacy-only access requires agreeing verified aliases; absent/malformed/conflicting evidence fails closed. Approved app/request owners remain supported. Deactivated accounts and removed workspaces are rejected. The queue reads every verified alias and allocates/inserts before committing; completed/cancelled positions are retained rather than reused. Inbox/push work happens only after commit and lock release. Error responses avoid raw database details and advise reload before retry when commit outcome is uncertain.

No schema migration, account/visit history rewrite, phone action, build, install or deployment. This does not add client request-key idempotency after a lost successful response, repair historical duplicate positions, or protect against an older server binary still using the previous unlocked writer. The documented coordinated cutover remains necessary.

Validation evidence is saved in stage44-focused.log, stage44-mysql-final.log, stage44-typecheck.log, stage44-lint.log and stage44-full.log. Final totals are recorded below after checks finish. The first disposable run passed 97 groups including eight simultaneous canonical/alias creates, revoked access, rollback/retry and deactivation; the final run adds actual assignment HTTP denial/no-notification verification.

Counter: 123 → 124 specific source fixes (one combined atomic-assignment bundle); 28 major source-covered / 12 open. Broader visit/payroll/native acceptance and release gates remain open.


Stage 44 final verification: **496/496 full regression tests pass**, zero skipped/cancelled/failed (193.83 seconds); **14/14 focused visit tests pass**; **98/98 disposable MySQL groups pass**, including the actual HTTP rejection check. The owned container was removed and productionDatabaseUsed=false. Whole-project typecheck passes. Changed-file lint has **0 errors / 1 existing array-type warning** in the tracking route. Final diff check passes. No builds were run this stage at the user's request; native/device verification remains pending. Both requested assignment gaps are source/MySQL verified, not phone/production certified.


## Stage 45 — Correct introduced Render startup failure

The supplied deployment logs show successful compilation then assertCredentialRollout throwing before listen. This was an overly broad startup gate introduced in Stage 43, not an Android signing, npm audit or PORT failure. Removed the process-level throw. Middleware before business routes now returns HTTP 503/CREDENTIAL_CUTOVER_PENDING only for login/token, signup/bootstrap, approval, admin creation and credential recovery mutations while hosted cutover is pending. Responses are no-store with Retry-After. Existing-session reads/logout and unrelated routes are outside this gate; ordinary authentication remains unchanged. OPTIONS is allowed.

Actual loopback HTTP regression verifies the port can listen with RENDER=true and no flag, mutation handlers are not reached, case/trailing-slash matching, unrelated routes, and acknowledgement transition. This is a middleware test, not a full deployed-backend availability or phone-login test. Missing-cutover new login remains unavailable; operator acknowledgement still requires the documented migration rehearsal and legacy-writer drain. No remote configuration, migration, push, deploy or native build performed.

Initial typecheck failed with fatal native out-of-memory; lint could not launch under memory pressure and a larger shell command reported stack overflow. These were not green checks. A sequential lower-memory auth/recovery/release run passes 36/36 with zero skips/cancellations. Final compiler/lint results follow. Counter remains 124 specific product fixes / 28 source-covered / 12 open; fixing an introduced regression is not counted as another product feature.

Official deployment/port documentation checked: https://render.com/docs/deploys and https://render.com/docs/web-services#port-binding. No claim that a flag proves older writers are drained.

Stage 45 final checks: sequential whole-project typecheck passes; changed-file lint passes with no warnings/errors; diff check passes. 36/36 focused auth/recovery/release tests pass. Changes remain uncommitted on local main; no push/deployment or production smoke test was performed.


## Stage 46 — Restore default authentication and tolerate delayed Render requests

User reported login/signup HTTP 503 with the exact cutover middleware message. Stage 45 removed startup failure but retained an unacceptable default denial of new authentication. Stage 46 changes maintenance to explicit LFF_AUTH_MAINTENANCE=true only; absent/legacy cutover flags do not block any auth path. Native signing is unrelated. Existing credential ownership/version/approval/transaction security remains unchanged. Health now exposes only the non-secret authMaintenance boolean.

Confirmed client deadlines: Expo token request 4200ms and signup 3500ms; API helper defaults were shorter. Interactive token/signup now receive a hard 90000ms deadline, and post-login profile verification 30000ms. Passive refresh/logout remain bounded by their existing caller budgets. Token request is attempted once per login; no automatic mutation replay or case-switched identity retries. Explicit token errors propagate to the screen; transport failures are not labeled bad credentials. Profile-load failure after successful token issuance is identified separately. An authoritative JSON 503 message is shown directly instead of raw API-base diagnostics. Login/signup UI explains the longer wait. This does not change background GPS frequency or retry attendance/payroll mutations.

Read-only GET /api/health: primary lumina-fieldforce-api.onrender.com returned 200 in 0.7s; secondary lumina-fieldforce.onrender.com returned 200 in 37.6s; both reported commit 338cd41d286279002438bc6ab684fba5249d55d3. No login/signup production writes were made. Delay is measured; cold-start attribution remains unproven. Render documents about one minute startup on free instances; actual service plan is not verified: https://render.com/docs/free#spinning-down-on-idle .

39/39 focused auth/recovery/release tests pass, including default-enabled HTTP auth handlers, explicit maintenance, timed request abort/cleanup, unchanged single attempt and surfaced errors. Final compiler/lint/full totals follow. APK attempt had already exited with daemon communication failure; no new APK/native or server build, installation, push or deployment was started for this stage. App versionCode 12 from the preceding authorized build preparation is preserved. Changes remain local until explicitly released; live login recovery is not claimed.


Stage 46 final: **501/501 full regressions pass**, zero failures/skips/cancellations (131.19s), **39/39 initial focused checks pass**, final whole-project typecheck passes. Final changed-file lint passes with **0 errors / 4 existing warnings**; the 768-MiB lint attempt exhausted heap and the 1536-MiB sequential retry passed. Initial full-suite launch failed at PowerShell/native memory allocation before executing tests; successful retry is recorded separately. Final diff check passes. No tests were disabled. General attendance/read-host fallback is preserved; direct concise authoritative 503 handling is restricted to authentication. Source correction is ready locally, not deployed. Existing APK benefits from backend guard removal only after backend deployment; longer client deadlines require Expo reload or a later authorized client build. No APK/server build, Git commit/push, cloud setting change, migration, or deployment performed in this stage.
