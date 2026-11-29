# Huya web player

A standalone Node server and responsive player for public Huya live rooms. The resolver ports the signing logic from [Streamlink's Huya plugin](https://github.com/streamlink/streamlink/blob/master/src/streamlink/plugins/huya.py). Streamlink and Python are not required at runtime.

## Run

Requires Node 22+ and FFmpeg on PATH for the FLV fallback. There are no npm dependencies to install. On macOS, install FFmpeg with `brew install ffmpeg` if needed.

```sh
cd /Users/tuogengchen/dev/huya-web
npm start
```

Open [http://localhost:3000](http://localhost:3000), load a Huya room URL or ID, choose a CDN and quality, and select **Start watching**.

To connect from an iPhone on the same Wi-Fi:

```sh
HOST=0.0.0.0 npm start
```

Open `http://<computer-LAN-IP>:3000` in Safari. Keep the computer awake and the server running. This is a local server, not an Internet deployment.

## Saved rooms

Enter a Huya room URL or ID and select **Save room**. Saved entries appear below the URL field; select a room to load it, or **Remove** to delete it. Duplicate room links are normalized, and up to 100 rooms can be kept. Saved rooms use browser local storage and survive page reloads and server restarts on the same browser/device and server address. They do not sync between devices; clearing browser data removes them.

## Playback

- **Automatic:** probe the chosen CDN's signed HLS URL; if unavailable, remux its FLV into HLS with FFmpeg.
- **Direct HLS:** relay Huya playlists, segments, encryption keys, and initialization data through this server. All playlist references are rewritten to the same origin.
- **Convert FLV to HLS:** FFmpeg copies H.264 video and encodes audio to AAC. It does not transcode video. Startup can take up to 35 seconds while segments are produced. HEVC-only/HDR-only qualities are excluded.

iPhone Safari uses its native HLS player. Compatible desktop browsers use bundled HLS.js 1.6.15. iPhone autoplay restrictions may require tapping the video play control after startup. Actual on-device playback still needs verification; HTTP media delivery and FFmpeg output are tested separately.

Automatic fallback handles failed HLS startup; it does not switch a running stream after a later segment failure. Try another CDN or conversion mode if playback fails. Huya streams can be offline, geo-restricted, or rejected by a CDN. Load the room again to refresh signatures. Room selections expire after five minutes; playing sessions remain active while media is requested.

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
