# Huya web player

A standalone Node server and responsive player for public Huya live rooms. The resolver ports the signing logic from [Streamlink's Huya plugin](https://github.com/streamlink/streamlink/blob/master/src/streamlink/plugins/huya.py). Streamlink and Python are not required at runtime.

## Run

Requires Node 22+ and FFmpeg on PATH for the FLV fallback. There are no npm dependencies to install. On macOS, install FFmpeg with `brew install ffmpeg` if needed.

```sh
cd /Users/tuogengchen/dev/huya-web
npm start
```

Open [http://localhost:3000](http://localhost:3000), enter a Huya room URL or ID and select **Watch best quality**. Loading any room, including a saved room, automatically selects its best available browser-compatible stream and starts playback. Source quality ranks above numbered bitrates, matching Streamlink’s `best` selection; otherwise the highest bitrate is chosen. CDN order breaks ties. You can still choose a different CDN/quality and select **Start watching** to reconnect.

To connect from an iPhone on the same Wi-Fi:

```sh
HOST=0.0.0.0 npm start
```

Open `http://<computer-LAN-IP>:3000` in Safari. Keep the computer awake and the server running. This is a local server, not an Internet deployment.

## Saved rooms

Enter a Huya room URL or ID and select **Save room**. Saved entries appear below the URL field; select a room to load it, or **Remove** to delete it. Duplicate room links are normalized, and up to 100 rooms can be kept. Saved entries show the streamer’s name when Huya can resolve the room. Saved rooms show Online, Offline, Replay, Checking, or Unknown indicators from Huya’s room-status API. Names and statuses refresh in the background once per minute while the page is visible, including for offline rooms. Failed checks show Unknown, and status older than two minutes is treated as stale. The server caches successful metadata checks for 30 seconds. Previously saved room-number entries update automatically in the background, and loading a saved room refreshes its name. If the room is unavailable, its existing label and URL are kept. Saved rooms use browser local storage and survive page reloads and server restarts on the same browser/device and server address. They do not sync between devices; clearing browser data removes them.

## Playback

- **Automatic:** try HLS on the selected CDN and up to two others at the same quality before attempting FLV conversion on those CDNs. For short live windows, the server checks for at least three segments, an advancing playlist and a downloadable new segment within the 12-second HLS startup budget. The player shows each attempt and selects the working CDN.
- **Direct HLS:** relay Huya playlists, segments, encryption keys, and initialization data through this server. All playlist references are rewritten to the same origin.
- **Convert FLV to HLS:** FFmpeg copies H.264 video and encodes audio to AAC. It does not transcode video. Startup can take up to 35 seconds while a full live playback window is produced. HEVC-only/HDR-only qualities are excluded.

iPhone Safari uses its native HLS player. Compatible desktop browsers use bundled HLS.js 1.6.15. If the browser blocks autoplay with sound, the player retries muted and shows **Turn on sound**. If autoplay is still blocked, tap the native video play control. Quality selection resets to the best stream every time a room is loaded, even after a previous manual lower-quality selection. Actual on-device playback still needs verification; HTTP media delivery and FFmpeg output are tested separately.

For HLS, the server uses the public room’s CDN URL, stream name, suffix and web signature. It omits the optional `ratio` parameter for source quality and sets it for numbered bitrates. No iOS account credentials or native SDK are used.

During playback the server prepares a replacement URL about 45 seconds before signature expiry. It checks that the broadcast, CDN and quality still match and validates the replacement playlist before switching. Playback can continue on the current URL during this check. A playlist that returns HTTP 403 before the renewal window gets one brief retry on the current URL. Persistent rejection triggers a refresh when available. The player also watches for unexpected end/error events and video that stops advancing. The server rejects playlists already marked as ended during startup. Automatic recovery refreshes the room and skips the failed HLS feed when checking alternatives. If conversion disconnects, it tries a different CDN at the same quality first when available. Healthy manual pauses and Stop stream are respected. Recovery is capped at three reconnects in two minutes; if refresh or reconnection fails, start playback again or try another CDN. Direct HLS starts on the selected CDN. On interruption it checks up to two other CDNs at the same quality before retrying the original CDN. It verifies a media segment for ordinary live media playlists and never starts conversion. Huya streams can be offline, geo-restricted, or rejected by a CDN. Load the room again to refresh signatures. Room selections expire after five minutes; recovery obtains a fresh selection, and playing sessions remain active while media is requested.

### Diagnosing interruptions

Use `docker compose logs --timestamps --since 10m` to compare playback starts, HLS renewals, failed media requests and conversion exits. The random `trace` value groups events for one session. Logs omit room names, signed URLs and playback IDs. If a renewed playlist changes its numbering, the relay can align it using at least two matching, unencrypted segment paths. An ambiguous rewind leaves the existing URL in place.

## Read-only live chat

Loading a room connects its live chat independently of video playback. The chat panel shows usernames and plain-text messages, supports auto-scroll and clearing, and can be collapsed on iPhone or desktop. Scrolling up pauses auto-scroll. It retains at most 200 messages in the page and does not save chat to disk or browser storage. Chat follows real time and may appear ahead of HLS video.

The Node server subscribes anonymously to Huya's public WebSocket room groups and relays text messages through same-origin Server-Sent Events (`GET /api/chat?room=<room-ID>`). No Huya login is required for this read-only subscription, and the UI has no send-message function. Existing `AUTH_TOKEN` protection also applies to chat.

One upstream connection is shared per room. The server allows up to eight chat rooms and 24 viewer connections, limits forwarded messages to 30 per second per room, disconnects slow viewers, and closes room connections when the last viewer leaves. Connections retry automatically with capped backoff. Collapsing the panel disconnects its viewer; reopening reconnects. Reconnection resumes new messages without backfilling missed messages.

A reverse proxy must allow streaming responses and disable buffering for `/api/chat` (the app sends `X-Accel-Buffering: no` and 15-second keepalives). Outbound HTTPS/WebSocket access to Huya is required. Huya's public chat protocol can change independently of the player. Protocol field references: [huya-danmu](https://github.com/BacooTang/huya-danmu) and [danmaku](https://github.com/IsoaSFlus/danmaku); no upstream generated client code is bundled.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Listening interface; use `0.0.0.0` for LAN access |
| `PORT` | `3000` | HTTP port |
| `FFMPEG_PATH` | `ffmpeg` | FFmpeg executable |
| `AUTH_TOKEN` | unset | Optional HTTP Basic password; use any username |

Use `AUTH_TOKEN` and an HTTPS reverse proxy for an Internet-facing deployment. HTTP Basic authentication on plain HTTP does not encrypt credentials. Runtime secrets belong in environment variables, not source files.

Each server supports up to four active playback sessions. Sessions idle for two minutes are stopped automatically; FFmpeg processes and temporary HLS files are removed. Closing a page also attempts to stop its session. Restarting the server invalidates in-memory sessions.

## Docker

```sh
docker build -t huya-web .
docker run --rm --init -p 3000:3000 huya-web
```

Set `-e AUTH_TOKEN` when supplying a password through your shell environment. Hosting must support a long-running Node process, outbound HTTPS, temporary storage, and FFmpeg child processes. The retained `.openai/hosting.json` identifies an unpublished earlier scaffold; this Node/FFmpeg server cannot run on Sites' Cloudflare Worker runtime and has not been published there.

## Docker Compose

Compose deploys `ghcr.io/thallium/huya-web:latest` by default and always checks GHCR for the current image. It does not build locally. The image must first be published by the GitHub Actions workflow.

Copy `compose.yaml` and `.env.example` to the deployment machine, then run from that directory:

```sh
cp .env.example .env
docker compose up -d
```

Open [http://localhost:3000](http://localhost:3000) or `http://<server-IP>:3000` from another device. If port 3000 is already used, set `HUYA_PORT=3001` in `.env` and open port 3001 instead. Set `AUTH_TOKEN` in `.env` to enable password protection; use any username when prompted. Set `HUYA_IMAGE` to another GHCR release tag or commit image if needed.

Private GHCR images require `docker login ghcr.io` first, as described below. To update the running deployment, run `docker compose up -d` again; Compose pulls the image and recreates the service when it changes. The remote machine does not need the source code or Dockerfile. Publishing to GHCR does not update an already running container until Compose is run on that machine. After updating the container, reload the page on your phone. HTML and assets require cache revalidation, and JavaScript/CSS URLs include a content hash to pick up changed frontend code. Saved rooms remain in browser local storage.

Useful commands:

```sh
docker compose logs -f
docker compose ps
docker compose down
```

Compose includes automatic restart, an init process for FFmpeg cleanup, and a health check that also works when password protection is enabled. No data volume is required: playback files are temporary, and saved rooms live in your browser.

## GitHub Container Registry

The workflow in `.github/workflows/docker-publish.yml` runs tests for pull requests and publishes a multi-platform image after successful tests on pushes to `main`, tags matching `v*`, and manual runs on `main` or version tags. Images support `linux/amd64` and `linux/arm64`.

Push this project to a GitHub repository with Actions enabled. Publishing uses the automatic `GITHUB_TOKEN` with `packages: write`; no registry password secret is needed. Organization policies must permit Actions and package creation. The image name is `ghcr.io/<owner>/<repository>` in lowercase.

Published tags:

- `latest` and `main` on the `main` branch.
- `1.2.3` for a Git tag such as `v1.2.3` (semantic version tags only).
- `sha-<full-commit-sha>` for each published commit.

Version-tag builds do not change `latest`. To publish a version, push its tag after the source commit is pushed:

```sh
git tag v1.0.0
git push origin v1.0.0
```

You can also select **Actions → Build and publish container → Run workflow** on GitHub. A manual run on a branch other than `main` tests the application but does not publish.

On the destination machine, replace `owner/repository` below with your lowercase GitHub repository name:

```sh
docker pull ghcr.io/owner/repository:latest
docker run -d --name huya-web --init --restart unless-stopped \
  -p 3000:3000 ghcr.io/owner/repository:latest
```

New GHCR packages are private by default. For a private package, log in on the destination using a personal access token (classic) with `read:packages` before pulling:

```sh
printf '%s' "$GHCR_TOKEN" | docker login ghcr.io -u YOUR_GITHUB_USERNAME --password-stdin
```

Alternatively, change the package visibility to public in GitHub Packages if you want anonymous pulls. This workflow preserves package visibility. The publishing workflow has not been executed until it is pushed to a configured GitHub remote.

## API

All routes are same-origin. Mutations reject cross-site browser requests.

1. `POST /api/resolve` with `{"room":"660000"}` returns metadata, CDN/quality choices, and an opaque resolution ID. Signed upstream URLs stay on the server.
2. `POST /api/sessions` with `{"resolution":"<id>","stream":"al_500k","mode":"auto"}` returns a session ID, chosen mode, and HLS playback path.
3. `GET /hls/<session>/index.m3u8` begins playback; referenced resources use opaque server-generated paths.
4. `DELETE /api/sessions/<id>` stops playback and releases resources.
5. `GET /api/health` returns `{"ok":true}`.

No route accepts arbitrary upstream media URLs. Initial CDN URLs and every redirect/playlist reference must use HTTPS on allowed Huya CDN domains. FFmpeg receives FLV bytes over stdin, never user-supplied URLs or shell commands. Session IDs are random capabilities: treat playback paths as private.

## Verification

```sh
npm test
```

Tests cover a signature vector computed independently in Python, JSON/base64 parsing, URL validation, HLS playlist rewriting, API behavior, password protection, limits/cleanup, and actual FFmpeg FLV-to-HLS conversion with H.264/AAC verification. The FFmpeg test skips when FFmpeg is absent. HTTP tests require permission to bind local ports.

Streamlink's BSD-2-Clause license is retained in `LICENSE`. HLS.js is distributed under Apache-2.0; its notice is in `public/hls-LICENSE.txt`.
