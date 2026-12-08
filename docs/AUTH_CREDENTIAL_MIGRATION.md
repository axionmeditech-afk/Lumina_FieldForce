# Account credentials and approval transactions

Status: implemented locally, not deployed. No production schema or account was changed. Native/phone acceptance is pending.

## Additive schema

Readiness helpers create `lff_account_credentials`, `lff_credential_audit`, `lff_auth_request_accounts` and `lff_auth_flow_audit`; the access-request compatibility migration adds nullable `password_hash VARCHAR(512)` if absent. Existing rows/tables remain intact. Readiness runs before business transactions so DDL cannot implicitly commit a partially completed approval. Each password belongs to an exact canonical account ID and its observed `rowid + datec` generation. Credentials use the existing salted scrypt format; no dependency or password algorithm change is introduced.

## Committed behavior

- Pending signup commits a disabled account, request, account/request binding, credential and audit together. Same-email retries retain the first committed request and password. A rejected account may resubmit using its verified existing account password; an unknown password cannot overwrite its credential. Historical rejected accounts without provable owned credentials require administrator review.
- Provisioning retains recovered workspace decisions, their ordering, explicit empty access and audit metadata. Removed-workspace IDs remain stored as historical evidence but do not appear as currently active workspace access. Only a previously absent access row is initialized from an unambiguous stored workspace; a typed company name does not create a workspace.
- Initial bootstrap has a global cross-instance lock as well as the email lock. Account, policy migration, credential and native administrator rights commit together. A concurrent second bootstrap cannot create a second initial administrator. Session creation is separate: failure reports that the account exists and the user should sign in again.
- Approval/rejection locks and rechecks the request and owner. Approval includes role, account activation, access-request decision, saved workspaces, geofence membership, required rights and audit in one transaction. The same reviewer/decision retry returns the committed result; a different decision gets a conflict. A rejected request cannot silently deactivate an already active account.
- Account-owned credentials win over every older password source. Unique legacy credentials migrate only after successful password verification and a locked ownership check. A shared email never distributes one legacy secret to several accounts. Use the unique username, then an administrator's exact-account recovery when needed.
- Recovery requires a fresh account preview, unchanged generation/version, reason, confirmation and current administrator authority. Recovering another admin requires the existing primary/system administrator policy. Password, verified-alias session revocation and audit commit together. The request digest is keyed and domain-separated; neither plaintext passwords nor an unkeyed password fingerprint enter the audit. A retry cannot revoke a session created after the original recovery. A superseded retry reports that a newer password exists.
- Token issuance rechecks the verified credential version under the same canonical attendance lock as recovery, before replacing a device session. A password verified before recovery cannot mint a session afterward.

## Authorization

Admin reviewers retain the existing global review capability. HR/managers see and review only requests tied to their current saved workspaces. Unassigned registration names, duplicate workspace names and approved requests with no remaining workspace are administrator-only. Both source and destination workspaces are checked; a guessed request ID cannot be pulled into the reviewer's office. Database failures do not fall back to a global in-memory request list. Provision the canonical reviewer account first; nonnumeric IDs must never be coerced by MySQL into a numeric account.

## Release sequence (requires separate approval)

1. Inspect the actual schema, grants, backups and representative duplicate-email/rejected-request cases in a safe staging copy. Run the disposable MySQL suite and a staging migration twice; verify existing data remains unchanged.
2. Apply the additive readiness migration through the approved release process, before enabling business writes on the new code. These local changes have not been applied to production.
3. Drain older API instances before allowing account-owned credential migration or recovery writes. **Mixed old/new authentication writers are unsafe:** old instances read email-keyed passwords and do not honor owned credential versions. Use a coordinated cutover; no blind rolling compatibility claim.
4. Keep one stable server JWT secret across replicas for recovery idempotency digests and sessions. Do not log request bodies for credential endpoints.
5. Verify signup, rejection/resubmission, approval, bootstrap retry, role/access reload, shared-email username recovery and session replacement using test users/workspaces. Confirm rollback/error messages, audit records and geofence membership.
6. Roll forward on a credential-related failure. Reverting to an old binary after recovery could accept an obsolete email/native password; do not roll back authentication traffic without an explicit credential compatibility plan. Do not copy newly owned secrets back into a shared email row.

## Boundaries still open

Stage 46 supersedes both mandatory cutover gates. Normal authentication is enabled when deployment flags are absent, including on Render/production. LFF_CREDENTIAL_CUTOVER no longer controls availability. Only an explicit LFF_AUTH_MAINTENANCE=true temporarily blocks credential mutations/sign-in; remove it to resume. The health response exposes authMaintenance. Account-owned password verification, identity/version checks, transaction boundaries and approval authorization are unchanged. Operational migration/backup and avoiding legacy writers remain release responsibilities; an environment acknowledgement never proved them.

For the first incompatible transition, use a maintenance window: stop/drain old authentication writers and in-flight requests across all replicas, complete the approved migration, then start only the new version with this acknowledgement. Validate test-account authentication/recovery/access before reopening traffic. A pre-deploy migration alone does not stop old writers; no live cutover was performed. See [Render deployment behavior](https://render.com/docs/deploys).

`datec` is observed evidence, not a new immutable generation identifier. A deleted/recreated row with the same ID and identical or missing creation timestamp cannot be distinguished reliably. JWT/attendance/history generation binding across every legacy consumer is not solved by this credential change. Old app/request-only accounts need verified canonical provisioning for new administrative actions. Unknown or destroyed ownership evidence is never reconstructed by guessing. External Dolibarr password changes do not override an owned FieldForce credential. New-generation/profile behavior, staged rollout and phone layout/large-text acceptance remain release gates.

Notifications after registration are a separate best-effort step; a notification failure does not undo a valid signup or falsely report a failed database save. This is not a new guarantee of notification delivery.
