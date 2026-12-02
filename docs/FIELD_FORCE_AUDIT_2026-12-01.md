# Field-force reliability audit — 1 December 2026

Status: **in progress; not release-ready or production-verified**. Work is confined to D:\Enterprise-Suite-Pro. No push, deployment, production database change, APK installation, data clearing, permission change, force-stop, or reboot performed.

Latest continuation: **Stage 9 (2 December 2026)** fixes further historical identity paths, real MySQL business-flow failures, dashboard publication races, redundant roster loading, and simplifies the dashboard. The current count remains **27 source-covered items and 13 open items out of 40 defined work items**, mapped to the original request in [the progress ledger](FIELD_FORCE_PROGRESS.md). Fixes within a bundle do not close its remaining requirements. All nine broad product areas still need end-to-end release evidence. Earlier stage counts and open lists are historical snapshots; use Stage 9 and the ledger for current priorities.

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
