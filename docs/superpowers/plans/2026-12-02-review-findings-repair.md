# Review Findings Repair Plan

> **For agentic workers:** Use subagent-driven-development to implement this plan task-by-task, with regression tests and independent specification then quality reviews.

**Goal:** Fix the confirmed startup and mobile pairing regressions in d907c4d and bd7eddb.

**Architecture:** Preserve the existing services and UI. Verify managed process identity before stopping, require successful ComfyUI HTTP readiness, separate external-link consent from intentional QR scanning, reset workspace state at pairing boundaries, and refresh camera permissions without repeated prompts.

**Tech Stack:** PowerShell 5.1, Python/pytest, Expo/React Native, TypeScript/Vitest.

**Execution:** Sequential subagents, all gpt-6.1-terra with high reasoning. Work in the existing checkout on codex/fix-review-findings. Preserve .workbuddy/. Do not push, build APKs, launch real services, or kill real processes. Maximum three attempts for long-running/download/permission failures; use domestic mirrors if downloading is necessary. No dependency installation unless needed.

## 1. Managed process identity (P1)
- [x] Add behavioral regression tests in server/tests/test_startup_scripts.py (or focused companion) that intercept process termination.
- [x] Fix scripts/start-all.ps1 so startup cleanup, -Stop, and final cleanup cannot stop a process using only a recycled PID. Persist creation time, executable path, and command line; fail closed on missing, mismatched, inaccessible, or legacy identity. Normal matching managed processes must still stop. Never stop a real unrelated process in tests.
- [x] Run python -m pytest tests/test_startup_scripts.py from server and parse PowerShell syntax; review specification then quality.

## 2. ComfyUI readiness (P2)
- [x] Add failing behavioral tests for 200, 404 and 500 HTTP responses using a local disposable fixture.
- [x] Update Test-HttpReady in scripts/start-all.ps1 to accept a successful status code and reject HTTP errors. Preserve proxy bypass; support or explicitly handle the existing HTTPS parameter safely.
- [x] Run startup tests and PowerShell syntax check; review specification then quality.

## 3. External pairing-link consent (P2)
- [x] Add regression coverage proving an external link cannot auto-persist pairing without target confirmation.
- [x] Update apps/mobile/App.tsx so external initial/runtime links require explicit confirmation of the destination before pairing. App-initiated QR scanning remains automatic. Existing paired-device confirmation and partial link prefilling remain usable.
- [x] Run mobile tests and npm run typecheck; review specification then quality.

## 4. Gateway workspace isolation (P2)
- [x] Add regression coverage for changing the Gateway with an existing prompt/reference draft.
- [x] Update apps/mobile/App.tsx and focused helpers as necessary: remount/reset the workspace at every pairing boundary so old in-memory references, jobs, draft hydration and authExpired do not survive. Clear pending persistence work on unmount. Prevent in-flight old loads/saves contaminating the new Gateway; prefer minimal existing lifecycle mechanisms.
- [x] Run mobile tests and typecheck; review specification then quality.

## 5. Camera permission lifecycle (P2)
- [x] Add regression coverage for one denial not immediately causing another request, reopening permission flow, and granting in system settings then returning.
- [x] Update apps/mobile/src/components/QrScannerModal.tsx and any focused helper: refresh on opening/foreground, auto-request no more than once per opening, allow explicit retry, keep scanning lock independent of permission refresh. Clean up listeners/timers.
- [x] Run mobile tests and typecheck; review specification then quality.

## Final verification
- [x] Run all server, mobile and admin tests; mobile typecheck, admin build, and PowerShell syntax parsing. Verify the final diff and conduct a final regression review. Report exact evidence and remaining device/APK limits.

## Verification results
- Server: 209 tests passed.
- Mobile: 54 tests passed; TypeScript typecheck passed.
- Windows admin: 14 tests passed; production build passed.
- PowerShell AST syntax and git diff whitespace checks passed.
- Parent React lifecycle harnesses with native services mocked passed pairing/draft failure recovery and camera lifecycle checks.
- Every repair passed specification and quality review; final integration review approved.
- At the repair handoff, real-device QR and APK builds had not been verified, and changes were uncommitted on codex/fix-review-findings. Subsequent release verification is recorded in docs/releases/v0.1.1.md.
