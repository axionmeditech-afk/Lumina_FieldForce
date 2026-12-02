# Specific fix ledger — 2 December 2026

This ledger starts at Stage 10, using the saved evidence in the audit. It does not retroactively count all earlier work or every test. Each row is one distinct source correction/improvement; several rows can advance the same broader product item. Source verification is not Android, external payroll or production verification.

| Stage | Added | Cumulative source fixes/improvements | Broad work items source-covered / open |
|---|---:|---:|---|
| 10 | 8 | 8 | 27 / 13 |
| 11 | 10 | 18 | 27 / 13 |
| 12 | 7 | 25 | 27 / 13 |
| 13 | 6 | 31 | 27 / 13 |
| 14 | 6 | 37 | 27 / 13 |
| 15 | 7 | 44 | 27 / 13 |
| 16 | 8 | **52** | **27 / 13** |

| ID | Stage | Specific correction | Evidence |
|---|---|---|---|
| D001 | 10 | Restore attendance belonging to a verified historical identity | Native restoration/orchestration tests |
| D002 | 10 | Cancel delayed restoration across logout/account changes | Native ownership/race tests |
| D003 | 10 | Recheck durable workspace access before check-in | Actual HTTP/MySQL access/check-in race |
| D004 | 10 | Replace unsupported MySQL attendance audit migration syntax | MySQL additive migration test |
| D005 | 10 | Coalesce policy/resume reconciliation and dispose old account effects | AppShell effect operation-count tests |
| D006 | 10 | Remove startup heartbeat/policy-stop deadlock | Policy-off heartbeat regression |
| D007 | 10 | Stop an orphan native producer after confirmed checkout | Native runtime adapter regression |
| D008 | 10 | Preserve safe bound offline continuation when screen reopening lacks a status response | Offline binding and explicit-null regressions |
| D009 | 11 | Replace unsupported scheduler-event migration syntax | Existing-table MySQL upgrade test |
| D010 | 11 | Prevent stale attendance imports overwriting review/audit evidence | Immutable insert and stale import MySQL test |
| D011 | 11 | Serialize review decisions with attendance transitions | Competing approval/rejection MySQL test |
| D012 | 11 | Refuse review using revoked workspace access from stale auth cache | HR role/workspace MySQL test |
| D013 | 11 | Reject unreviewed system closes at the external sync boundary | No-request/no-log-mutation regression |
| D014 | 11 | Keep distinct accounts with the same email separate in roster | Roster regression |
| D015 | 11 | Prevent access drafts following reused IDs or conflicting owners | Draft identity regressions |
| D016 | 11 | Verify saved access by canonical ID instead of another same-email row | Save/readback regression |
| D017 | 11 | Label rejected/provisional system-close time accurately | Attendance review/display regressions |
| D018 | 11 | Stop loading photos and audit metadata for scheduler state | MySQL payload comparison: 1,049,152 → 74 bytes for one synthetic photo row |
| D019 | 12 | Commit approved attendance/review and payroll delivery job atomically | Actual write path plus MySQL review/enqueue rollback and success |
| D020 | 12 | Claim delivery across workers and hold unknown outcomes instead of automatic duplicate sends | Parallel MySQL workers, missing config, lost response and expired-claim checks; bounded fake HTTP tests |
| D021 | 12 | Re-read and lock workspace schedule through cutoff commit; publish only after commit | MySQL stale schedule/edit blocking; failed commit publication regression |
| D022 | 12 | Merge concurrent partial workspace edits under a row lock | Actual production helpers on MySQL preserve new schedule and concurrent name edit |
| D023 | 12 | Resolve payroll config through verified identity; preserve disabled canonical config | Config identity/conflict/disabled/fallback regressions |
| D024 | 12 | Expose scoped payroll delivery status with explicit refresh and stale/error states | MySQL status/role checks, typecheck and source UI review; phone layout remains unverified |
| D025 | 12 | Revalidate queued reminder schedule, assignment and attendance before delivery | Actual scheduler adapter tests: moved start/end, disabled/day removal, reassignment, checkout and edits/check-in during scan-to-delivery handoff |
| D026 | 13 | Add audited payroll reconciliation and explicitly verified retry, with stale-decision and idempotency protection | Real MySQL HTTP races, role/scope checks, approval/owner guards, request replay and audit/write rollback |
| D027 | 13 | Provide a clear reconciliation form, exact-ID delivery lookup, history and safe UI retries | Actual panel callback tests: no mount fetch, double-tap coalescing, stable decision ID after lost response, scoped-unmount guard; MySQL search/history checks |
| D028 | 13 | Hold jobs whose current verified identity conflicts with their queued owner and expose a precise reason | Config guard unit test and MySQL worker test with zero remote requests |
| D029 | 13 | Separate reminder cancellation from sending, revive only unsent events and guard stale delivery acknowledgements | Scheduler claim/cancellation adapters; MySQL additive schema and cancelled-versus-accepted revival checks |
| D030 | 13 | Commit cutoff attendance and its notice together | MySQL rollback/failure and single committed notice checks; production uses the attendance transaction connection |
| D031 | 13 | Bound reminder lifetime in the provider payload and local presentation gate | Actual push transport with fake HTTP, expiry/dedup gate tests and existing local scheduling tests; closed-app Android behavior remains unverified |
| D032 | 14 | Add an audited historical-identity review workflow with evidence invalidation, namespace guards and atomic decisions | Actual MySQL HTTP concurrency, replay/remap, audit rollback and attendance-lock tests; panel confirmation, double-tap/lost-response and unmount regressions |
| D033 | 14 | Keep direct current accounts usable and isolated when their email is shared, while unresolved historical aliases require review | Single/bulk identity and directory regressions; MySQL same-email isolation and deleted-candidate checks |
| D034 | 14 | Retain Expo ticket IDs and check provider receipts with claimed retries, expiry and honest admin status | Actual MySQL with fake provider responses: acceptance/rejection, outage, competing workers, expired leases and stale acknowledgements |
| D035 | 14 | Prevent an old push rejection disabling a refreshed or reassigned device registration | Before-send registration snapshot, monotonic registration timestamp, conditional retirement; immediate-ticket and later-receipt MySQL races |
| D036 | 14 | Keep accepted push tickets accepted if receipt storage subsequently fails | Transport regression: one send, one accepted result, zero failed count despite a receipt-store failure |
| D037 | 14 | Check current administrator authority for new identity-review and receipt-status endpoints | MySQL stale-JWT denial for reads/writes; identity commit rechecks and holds the current role row through commit |
| D038 | 15 | Replace always-expanded access editors with searchable summaries and preserve unsaved edits across collapse and workspace-save refresh | Actual JSX/callback harness, 25-row initial page, one open editor, draft retention and refresh-token tests |
| D039 | 15 | Load office assignments only when requested; surface failures and block stale assignment edits | Fixture first access load: 10 geofence requests to 0; lazy-load/failure and disposal tests |
| D040 | 15 | Simplify workspace entry and reject stale edit/geofence/GPS results | Add/resume form, explicit loading/error state, delayed A/B edit, cancelled edit, read-failure and late-GPS tests |
| D041 | 15 | Retain a created workspace ID through partial office failure and prevent double-submit/old-session continuation | Failed office write then retry performs one create plus one update; disposal stops subsequent office writes |
| D042 | 15 | Put visits first, bound/search assignees and reuse a scoped roster between refreshes | Collapsed assignment form, 25 initial assignees, search beyond first page, scoped five-minute roster cache and forced-refresh tests |
| D043 | 15 | Fence visit refresh/assignment responses by account/workspace and stop hidden/background presentation timers | Delayed old-scope response, retained-data error, double-tap and app-state/focus timer tests |
| D044 | 15 | Remove shared-email assumptions from access self-filter and persistence; honor reviewed historical aliases | Actual MySQL Save Access through numeric and reviewed historical ID; selected app/request updated, unrelated same-email rows unchanged, own-account protection retained |
| D045 | 16 | Replace delete/reset OR-email/login selection and broad cleanup with verified account IDs/aliases and current admin authorization | Actual HTTP/MySQL stale/missing/self/role checks, app/request-only targets and shared-email numeric isolation |
| D046 | 16 | Make deactivation/session cleanup, per-workspace close and immutable audit one attendance-locked transaction | MySQL injected audit failure rolls back all writes; independent-runtime repeated deactivation creates one close per workspace |
| D047 | 16 | Preserve historical identity evidence while durably disabling verified aliases and tracking policies | MySQL recovery survives deactivation; later live attendance/login/access lock rejects disabled identities; account roster hides marked IDs |
| D048 | 16 | Make reset retries idempotent without revoking a newer session; guard confirmation double taps | MySQL operation replay retains newly active session; real panel callback test retains request ID after response failure and renews it after success |
| D049 | 16 | Enforce stored session/device/token state on protected HTTP calls and check WebSocket sessions; serialize login and randomize token IDs | MySQL active/revoked/wrong-device/hash cases; middleware invalid/revoked/DB-outage tests; socket recheck implementation remains integration/load-unverified |
| D050 | 16 | Keep deactivation closes visibly system-generated and reviewable without prematurely delivering payroll | Pending/review-required/source/audit fields checked in MySQL; explicit review remains available after disablement and alone enqueues payroll; direct sync gate regression |
| D051 | 16 | Remove blue canvas gradients/orbs, login gradient and navy drawer background; use neutral light/dark surfaces | Source/JSX review, typecheck; AppCanvas decoration/wrapper elements 5 to 1; no native screenshots/performance claim |
| D052 | 16 | Compact login/account/dashboard/visits headings and remove repeated account cards while preserving readable text and increasing small action targets | Source values: login header 230 to 150, login/visit title 28/27 to 22, account avatar 58 to 48; changed reset/deactivate/edit actions minimum 44; phone text-scale check remains open |


Stage 12 does not complete remote receipt reconciliation, a safe audited retry workflow, scheduler reminder/edit races, administrator identity-conflict resolution, or phone/performance acceptance. Those remain inside the 13 open items listed in FIELD_FORCE_PROGRESS.md. No previously open broad item has been silently removed or reclassified to inflate progress.

Stage 13 adds the reviewed retry workflow and closes the specific notice/cancellation gaps above. Automated remote receipt validation, real payroll acceptance, ambiguous identity resolution, remaining post-check reminder races and physical acceptance are still open. The user-authorized removal of a concurrent stray `ggggg` token is not counted as a product fix.

Stage 14 implements reviewed linking for surviving approved non-numeric app/request aliases and provider receipt monitoring. It does not authorize numeric-owner remapping, reconstruct deleted evidence, resolve identical-ID recreation without generation evidence, prove device receipt, or complete the broad UI/performance audit. The new panel is included in D032/D034, not counted again as an extra fix. Open broad items remain explicitly listed in the progress record.

Stage 15 advances UI structure and measured JS/request work, not physical frame time, battery or a complete app redesign. Seven entries include related UI and race corrections without counting each assertion separately. Newly confirmed delete/reset broad-identity matching and deletion-close audit problems remain release blockers inside open items 23/26/36; they are not included in the solved ledger.


Stage 16 addresses the specific delete/reset/deactivation blockers discovered in Stage 15. It does not reconstruct deleted identity evidence, establish identical-ID account generations, certify every authorization consumer, cancel every in-flight request/provider message or prove a complete professional UI on the phone. Eight source fixes are grouped above; test assertions and neutral color replacements are not counted separately. Broad count remains 27 source-covered / 13 open. See the Stage 16 audit for migration and validation boundaries.
