# Docker Deployment Guide for `face-inference`

This guide explains how to build, run, configure, and maintain `face-inference` in containerized environments using Docker and Docker Compose.

---

## 1. Overview & Image Architecture

The `face-inference` container image is built using a multi-stage `python:3.12-slim` base:

- **Stage 1 (Builder):** Installs `hatchling` and packages the project into a wheel using `pip wheel`.
- **Stage 2 (Runtime):** Installs the generated wheel and runtime dependencies (`cryptography`), configures a non-root system user (`faceapp`, UID `10001`), creates a persistent `/data` volume mount point, and configures healthchecks.
- **Security:** Runs as non-root user UID `10001` with minimal filesystem privileges.
- **Host Binding:** Sets `ENV FACE_INFERENCE_HOST=0.0.0.0` inside the container so the HTTP server listens on all container network interfaces.
- **Port:** Exposes private listener port `6122`.
- **Models:** Model weights and ONNX runtime WASM assets are stored under `/data/models`. On startup the entrypoint runs `face-inference models verify`; only if that fails does it run `face-inference models fetch` into `/data/models`. While the wheel still bundles the model files, a normal start finds them and downloads nothing; `fetch` (from the published `models-v1` release) only runs if the files are missing or damaged.

---

## 2. Building the Image

Each tagged release publishes a prebuilt multi-arch (`amd64`, `arm64`) image: `docker pull ghcr.io/linkmeaman/face-inference:X.Y.Z` (or `:latest`), then use that name in place of `face-inference:latest` below. Until the first release is tagged, build it yourself:

```bash
docker build -t face-inference:latest .
```

---

## 3. Running with Docker

Run the container with a named volume for persistent storage and bind the port to loopback (`127.0.0.1`) by default:

```bash
docker run -d \
  --name face-inference \
  -p 127.0.0.1:6122:6122 \
  -v face-data:/data \
  face-inference:latest
```

### Checking Status and Health

Check container health status:

```bash
docker inspect --format='{{json .State.Health}}' face-inference
```

Run status check inside the container:

```bash
docker run --rm -v face-data:/data face-inference:latest check
```

Retrieve the API bearer token:

```bash
docker run --rm -v face-data:/data face-inference:latest token
```

---

## 4. Running with Docker Compose

A pre-configured `compose.yaml` is provided for running `face-inference`:

```bash
# Start service in background and wait until it is healthy
docker compose up -d --wait

# Print the private API token to paste into http://127.0.0.1:6122
docker compose exec face face-inference token

# View service logs
docker compose logs -f face

# Stop service (keeps your data volume; never add -v unless you mean to delete all faces)
docker compose down
```

Run any other command the same way, for example `docker compose exec face face-inference check`. Compose names the volume `<project>_face-data` (for example `face_inference_face-data`), so the `face-data` volume used by the plain `docker run` commands above is a different, separate volume.

To use another port, set `FACE_INFERENCE_PORT` before starting: `FACE_INFERENCE_PORT=8080 docker compose up -d`. The server listens on the same port inside the container, because it only trusts browser origins on its own port.

`tools/docker_smoke.sh` runs this whole guide (start, token, backup, restore onto a wiped volume) against a live Docker daemon; CI runs it on every change.

### Network and Host Binding

By default, `compose.yaml` binds port `6122` to `127.0.0.1:6122:6122` on the host to adhere to the project's privacy-by-default standard. The container sets `ENV FACE_INFERENCE_HOST=0.0.0.0` so traffic forwarded from the host loopback is accepted by the server.

### Allowed Origins Configuration

You can configure CORS allowed origins via the environment variable `FACE_INFERENCE_ALLOWED_ORIGINS`:

```bash
FACE_INFERENCE_ALLOWED_ORIGINS="http://localhost:3000,https://app.example.com" docker compose up -d
```

---

## 5. Offline / Air-Gapped Deployment

In air-gapped or restricted network environments where the container cannot reach GitHub Releases to download model weights, you can provide the 6 required assets (`ORT-LICENSE`, `ort-wasm-simd-threaded.mjs`, `ort-wasm-simd-threaded.wasm`, `ort.wasm.min.mjs`, `sface.onnx`, `yunet.onnx`) offline using either of two methods:

### Method A: Host Directory Mount

Mount a directory from the host containing the 6 model files directly into the container's `/data/models` directory:

```bash
docker run -d \
  --name face-inference \
  -p 127.0.0.1:6122:6122 \
  -v face-data:/data \
  -v /path/to/host/models:/data/models:ro \
  face-inference:latest
```

When the container launches `serve`, the entrypoint runs `face-inference models fetch`. Because all required files are already present and match their recorded SHA-256 checksums, `fetch` succeeds idempotently without making any outbound network requests.

### Method B: Pre-Seeded Container Image Build

You can build a self-contained offline container image by copying model assets from `src/face_inference/web/vendor/browser-face` (or any local directory) into a build-time directory, and fetching them locally using `--from-dir`:

```dockerfile
# Example Offline Dockerfile
FROM face-inference:latest

USER root
COPY src/face_inference/web/vendor/browser-face /opt/models-seed
RUN mkdir -p /data/models && \
    face-inference models fetch --from-dir /opt/models-seed && \
    rm -rf /opt/models-seed && \
    chown -R 10001:10001 /data
USER 10001:10001
```

Alternatively, pass `FACE_INFERENCE_MODELS_FROM_DIR` at runtime if you mount a directory at a custom path:

```bash
docker run -d \
  -p 127.0.0.1:6122:6122 \
  -v face-data:/data \
  -v /path/to/host/models:/seed:ro \
  -e FACE_INFERENCE_MODELS_FROM_DIR=/seed \
  face-inference:latest
```

---

## 6. HTTPS Reverse Proxy (Camera Access Requirement)

Modern web browsers enforce strict security policies on media devices: **camera access (`navigator.mediaDevices.getUserMedia`) is restricted to secure contexts (`https://`) or `localhost`/`127.0.0.1`**.

If hosting `face-inference` on a remote server or domain name, you must terminate TLS in front of the container. `compose.yaml` includes a commented Caddy reverse-proxy service block:

```yaml
# caddy:
#   image: caddy:2-alpine
#   restart: unless-stopped
#   ports:
#     - "80:80"
#     - "443:443"
#   volumes:
#     - ./Caddyfile:/etc/caddy/Caddyfile:ro
#     - caddy-data:/data
#     - caddy-config:/config
#   depends_on:
#     - face
```

An example `Caddyfile`:

```caddy
face.example.com {
    reverse_proxy face:6122
}
```

If you set FACE_INFERENCE_PORT, use that port here instead of 6122.

---

## 7. Data Volume & Critical Key-Loss Warning

All persistent runtime data is stored in the volume mounted at `/data` (`ENV FACE_INFERENCE_HOME=/data`), including:

- `/data/config.json`: Configuration file containing `api_token` and `encryption_key`.
- `/data/faces.sqlite3`: SQLite database holding enrolled face metadata and encrypted feature embeddings.
- `/data/models/`: Model assets (YuNet, SFace, ONNX Runtime WASM).

> [!CAUTION]
> **CRITICAL KEY-LOSS WARNING:**
> All facial template embeddings in `faces.sqlite3` are encrypted using Fernet with the symmetric key stored in `/data/config.json` (`encryption_key`).
>
> If `/data/config.json` is lost, deleted, or replaced, **all existing enrolled face templates become permanently undecryptable and irrecoverable**.
> Always backup `/data/config.json` together with `/data/faces.sqlite3`. Never delete the persistent volume when upgrading containers.

### Backing Up

Use the built-in `backup` command. It uses SQLite's online backup API, so it is consistent while the server runs, and it verifies integrity and the encryption-key binding (see [backup.md](backup.md)). Do not `tar` the live volume: a copy taken mid-write can be inconsistent.

Do not run `rotate-key` while taking a backup; rotation is offline only (see [key-rotation.md](key-rotation.md)).

```bash
stamp=$(date +%Y%m%d)
docker compose cp face:/data/config.json /mnt/key-vault/face-config-$stamp.json
docker compose exec face face-inference backup --output /data/backup.sqlite3
docker compose cp face:/data/backup.sqlite3 /mnt/backup-disk/faces-$stamp.sqlite3
docker compose exec -T face cat /data/config.json | cmp - /mnt/key-vault/face-config-$stamp.json
docker compose exec face rm /data/backup.sqlite3
```

If `cmp` reports a difference, the key changed during the backup (`rotate-key` ran); delete both copies and repeat the backup.

The two locations must be mount points of different secure disks, hosts, or vaults, not two folders on one disk: the snapshot is useless without the key in `config.json`, and the pair together exposes the faces.

### Restoring

Restore with the server stopped, replacing `YYYYMMDD` with the date of the matching backup files. The commands move the current database and configuration to a new `/data/old-<timestamp>/` directory (nothing is deleted or overwritten, even if you repeat the steps), copy in the saved `config.json`, then restore, verify, and purge expired records. This also works on a brand-new machine or a wiped volume.

```bash
docker compose stop face
docker compose run --rm -T face sh -c 'umask 077; old=/data/old-$(date +%Y%m%d%H%M%S); mkdir "$old" && for f in /data/config.json /data/faces.sqlite3*; do [ ! -e "$f" ] || mv "$f" "$old/"; done && cat > /data/config.json' < /mnt/key-vault/face-config-YYYYMMDD.json
docker compose run --rm -T face sh -c 'umask 077; cat > /data/restore.sqlite3' < /mnt/backup-disk/faces-YYYYMMDD.sqlite3
docker compose run --rm -T face restore --input /data/restore.sqlite3
docker compose run --rm -T face check
docker compose run --rm -T face purge
docker compose run --rm -T face rm /data/restore.sqlite3
docker compose up -d --wait
```

`restore` refuses to overwrite an existing database and refuses a snapshot that does not match the key in `config.json`. Once the restored service works, delete the `/data/old-<timestamp>/` directory (`docker compose exec face sh -c 'rm -r /data/old-*'`).
