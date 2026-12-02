# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Added beginner onboarding documentation including the complete step-by-step walkthrough in [docs/START-HERE.md](docs/START-HERE.md), beginner troubleshooting guide in [docs/common-problems.md](docs/common-problems.md), and terminology definitions in [docs/glossary.md](docs/glossary.md).
- Added offline, crash-recoverable `rotate-key` with a verified pre-rotation snapshot; see `docs/key-rotation.md`.

- Added the `src/face_inference/` package layout and `face-inference` CLI with `serve`, `init`, `check`, `token`, `purge`, `export`, and `models` commands.
- Added `face-inference models fetch|verify|path` with a checksum-pinned asset manifest for YuNet, SFace, and onnxruntime-web browser assets.
- Added per-OS default data directories with `FACE_INFERENCE_HOME` override and legacy `./.face-inference` fallback.
- Added environment and CLI overrides for `FACE_INFERENCE_HOST`, `FACE_INFERENCE_PORT`, `FACE_INFERENCE_ALLOWED_ORIGINS`, `FACE_INFERENCE_RATE_LIMIT`, `FACE_INFERENCE_TRUSTED_PROXIES`, and `--host`/`--port`.
- Added CORS, preflight handling, and embeddable `frame-ancestors` policy for allowed origins.
- Added scoped short-lived session tokens via `POST /api/v1/session-tokens`, with per-route authorization and atomic secret migration.
- Added a token-bucket rate limiter with trusted-proxy client IP resolution.
- Added a typed stdlib Python client for the REST API.
- Added the `<face-capture>` web component package with npm packaging, export, and browser end-to-end coverage.
- Added an OpenAPI 3.1 specification with route and runtime contract coverage tests.
- Added a Docker image and compose configuration, plus deployment and air-gapped setup documentation.
- Added CI, release, and models-release workflows, along with maintainer release guidance.
- Added an opt-in, default-off cache of decrypted templates (`gallery_cache_enabled`), keyed by each template's ciphertext so deleted, expired or re-enrolled records are never served stale; plaintext stays in memory for at most 5 seconds. At 1,000 templates a recognition measured about 142 ms without it and about 44 ms with it. See `docs/guide.md` and `PRIVACY.md`.
- Added `face-inference backup --output PATH` and `restore --input PATH`: consistent SQLite snapshots that verify integrity and the encryption key, never overwrite, and write files at 0600. A snapshot is unusable without its `config.json` key, so back up both and store them separately (`docs/backup.md`).
- Added `FACE_INFERENCE_LOG_LEVEL` and `serve --log-level` to control redacted request logging.
- The `<face-capture>` component is now accessible (labelled region, live status, labelled progress, keyboard-operable controls), has overridable text via a typed `strings` property, and a `retry()` that re-sends an unconfirmed save with its original idempotency key so a retry cannot create a duplicate.
- CI now compiles a TypeScript consumer against the packed `<face-capture>` typings (`npm run test:types`, TypeScript 5.7.3 pinned as a dev dependency), so a typing regression fails the build.
- Added transactional SQLite schema migrations to v2 with indexes and deferred transactions for pure collection and event reads.
- Added an optional fail-closed PAD provider contract with no liveness model.
- Added documentation for architecture, troubleshooting, deployment, privacy, security, compliance templates, export safety, deletion, API versioning, browser performance, and performance baselines.
- Added ControlFace10K subset dataset attribution in `THIRD_PARTY_NOTICES.md`.

- Added `FaceClient.create_session_token(collection_id, scope, ttl=300, person_id=None)` so a Python backend can mint browser tokens without raw HTTP.
- Added a multi-arch (`linux/amd64`, `linux/arm64`) container image published to `ghcr.io/linkmeaman/face-inference` on each tagged release.
- Added `tools/docker_smoke.sh` and CI jobs that run the browser end-to-end suite and the Docker Compose start, token, backup and restore procedure on every change. Docker Compose is now verified on a live daemon.

### Fixed

- `<face-capture>` now works with a session token: `GET /api/v1/config` accepts a valid, unexpired session token (it exposes only the public model contract and thresholds). Previously the component's first request was refused with `TOKEN_SCOPE`, so the documented secure embed path could not start.
- The page served by `face-inference serve` and Docker no longer tells users to press Enter in a demo terminal: it leads with the API key and `face-inference token`, and its consent text says faces are stored on the face server. `GET /health` now reports `launcher` (`serve` or `demo`). The `demo` page is unchanged.
- The startup message now prints a browsable URL instead of `http://0.0.0.0:…` (not a secure context, so no camera) and the right token command, including `--config` and `docker exec` inside a container.
- The Docker entrypoint now runs `backup`, `restore` and `rotate-key`; `docs/docker.md` replaces the live-volume `tar` backup with the built-in consistent `backup`/`restore` procedure. The healthcheck answers within seconds of start (`--start-interval`), and `FACE_INFERENCE_PORT` selects the port in `compose.yaml` (same port inside and outside, so browser origins match).
- The Python quickstart and README embed steps now work as written (same data directory for server and token; create the collection and allow the origin before minting a session token).

### Changed

- Model assets can now be downloaded and checksum-verified on first run (`face-inference models fetch`), with offline install from a local directory. The `models-v1` release is published (six files plus `SHA256SUMS`), so `models fetch` works; the binaries are still bundled in the wheel for now, so a normal install never needs to download them.
- The web app and the `<face-capture>` component now derive the camera label with one shared helper (hash key `deviceId`), so the same camera gets the same label from both. Labels already stored by the previous app keep their old value and cannot be correlated with new ones.
- Changed Python client behavior to align response models and lighting parameters with the server contract.

### Security

- Validated asset manifest paths and rejected unsafe manifest entries before fetch or copy.
- Stopped forwarding `Authorization` headers across redirect origins in the Python client and refused `https` to `http` redirects.
- Bound recognition session tokens to their subject and returned HTTP 400 for over-deep JSON payloads.
- Enabled SQLite `secure_delete` and WAL checkpointing after purge and delete operations to reduce retained biometric data exposure.
- Ensured the face-capture component never loads executable code from `model-base-url`: the capture module and ONNX Runtime's JavaScript glue come from the shipped package, and that attribute only selects model and WASM asset locations (verified in a browser against a hostile origin).
- The browser worker now verifies the SHA-256 of the YuNet and SFace model bytes and of the ONNX Runtime WASM binary against pins shipped with the package before creating inference sessions (SEC-8); a mismatch is fatal.
- Known limitations: no liveness/PAD is provided, and the system is not intended for unattended security gates.

### Removed

- Removed the legacy PHP code, old tests and snapshots from the working tree. Git history was not rewritten; the previous state is available at tag `legacy-ccc-final`.

### Documentation

- Documented the server boundary, distribution evaluation, PAD integration decision, and security audit findings and status.
