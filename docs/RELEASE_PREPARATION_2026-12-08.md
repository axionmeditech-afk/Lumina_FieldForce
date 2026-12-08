# Release preparation — 8 December 2026

No native build, install, deployment, production migration or store submission performed.

- iOS static build number: 19 → 20. Codemagic offset: 18 → 19; actual build remains offset + PROJECT_BUILD_NUMBER. Store's latest number has not been checked. See [Codemagic versioning](https://docs.codemagic.io/building/build-versioning/).
- Codemagic retains App Store signing and now runs typecheck and focused release/visit tests before prebuild.
- Android native directories are ignored. The tracked Expo plugin therefore removes release debug-signing fallback on prebuild and validates the final signing configuration after CI injection. The existing ignored local Gradle file received the same transformation without regenerating native projects.
- Local signing accepts LFF_ANDROID_STORE_FILE, LFF_ANDROID_STORE_PASSWORD, LFF_ANDROID_KEY_ALIAS and LFF_ANDROID_KEY_PASSWORD from secret environment variables. Use the existing release key; no key was generated/rotated. Missing, unsigned or debug signing fails release tasks. Debug builds retain debug signing. Actual Gradle/EAS integration and certificate continuity require a later authorized build. See [Android signing](https://developer.android.com/studio/publish/app-signing.html).
- Stage 46 removes default credential denial as well as the earlier startup blocker. Missing/old cutover flags do not disable login/signup. Only explicit LFF_AUTH_MAINTENANCE=true enables planned authentication maintenance. Credential ownership/version and approval authorization checks remain enforced. Follow AUTH_CREDENTIAL_MIGRATION.md for actual migration and compatibility responsibilities; a flag never proved that old writers stopped.

Existing visit assignment identity/navigation/cancellation tests were rerun. Further inspection found that assignment creation verifies the supervisor workspace and employee identity but does not verify target workspace membership within its insert transaction; queue order uses an unlocked MAX. These remain open under items 23/35/36. Visit assignment is not certified end-to-end.

Validation: 15/15 focused release/visit tests pass; after correcting the environment-fixture types, 3/3 release tests and final whole-project typecheck pass. Changed-file lint has 0 errors / 0 warnings. Codemagic YAML parses and its offset is validated. Server-only compilation passes (628.3 KiB); diff check passes. Signing and operational cutover remain unverified. Initial typecheck failures were test-fixture typing errors and were corrected, not disabled.

Counter remains 123 previously recorded product fixes, 28 major items source-covered / 12 open. Release guard/config preparation does not close the broader release item 39.


Stage 44 follow-up: target-workspace validation and queue allocation now execute under one canonical account lock/transaction. See Stage 44 audit for final verification; this does not certify the full visit/native lifecycle or authorize release.
