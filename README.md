# VOGU: zero-trust, zero-retention interview coaching

React app + Node 22 server (no server dependencies). Candidates and company staff use **one** sign-in page; the server decides who is who from the signed token.

## Run it (development)
```
npm run build:web      # once: installs and builds the React app into web/dist
npm start              # http://localhost:8080
```
Open http://localhost:8080 and choose a persona on the built-in dev sign-in (candidate, company member, company admin, another company's admin/member). Needs Node 22+. No key is needed: a rule-based brain runs without an AI provider. Add provider keys (see `.env.example`) for natural conversation and for semantic grading.

## Tests
`npm test` runs: engine, core, orchestrator, realtime (media path under 20 ms/frame), security unit tests (JWT attacks, envelope encryption, PII, audit chain, peer review), and the end-to-end zero-trust test against the real server. `npm run eval` runs the conversation-quality checks.

## What it does
- **Sign-in (BFF):** OIDC code + PKCE handled by the server. The browser holds only an opaque HttpOnly cookie. No tokens in localStorage/sessionStorage/JS-readable cookies. CSRF token + Origin check on every change. Silent refresh happens server-side; if it fails the app shows a re-authenticate screen.
- **Every API call and the live socket** re-verify the token (signature, `iss`, `aud`, `exp`) and take the tenant only from the signed claim.
- **Tenant console (`/admin`, tenant admins):** upload competency frameworks once (encrypted at rest with envelope encryption); their rules are added to the interviewer's prompt at runtime for that company's staff only.
- **`POST /api/evaluate`:** STAR/Pyramid rubric retrieval + telemetry (WPM, filler rate, pauses, time-to-first-thought) -> `content, structure, delivery, stress_resilience`. Answers without a thesis or conclusion are capped as incomplete.
- **`POST /api/meta-coach` + live freeze:** two failed structured answers in a row, a thinking-time spike, or a curveball collapse freezes the interview, shows a 4-step diagnosis and one 20-30 s drill, then resumes.
- **`POST /api/peer-review`:** anonymised text only, no self-review, blind grading by two other people in the same company, calibration-weighted consensus (0.85x-1.15x), in memory for 30 minutes.
- **Zero retention:** interview content lives in memory only, is PII-redacted before it reaches any AI provider, and is never written to disk. Audit logs are hash-chained and contain no personal data.

## Deliberately not built
- `dataset.jsonl` / training flywheel: you chose strict zero retention, so peer-review datapoints are not persisted anywhere.
- The old human-review queue, persisted traces, `/api/llm`, `/api/feedback` and admin-token routes are removed. The old plain HTML UI is no longer served.

## Production
See `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `docs/RUNBOOK.md`, `docs/CONTRACT.md`, `infra/terraform`, `infra/k8s`, `.github/workflows`. **The infrastructure files are written but have not been applied or validated against a real cloud account.** Production requires real OIDC, a secrets manager, AWS KMS, and `ZDR_ATTESTED_PROVIDERS`.

## Known limits
Without an AI provider, grading of content is rule-based (keyword/structure) and only roughly semantic. Browser speech recognition (Chrome) sends audio to Google; use the Deepgram/AssemblyAI path for a stricter setup. SOC 2 / HIPAA: the design supports the controls, it is not a certification.
