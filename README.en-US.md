# dsh-responses-media

[中文](README.md) · [Releases](https://github.com/NekogamiJam/dsh-responses-media/releases)

Send native audio to OpenAI Responses models in DeepSeek Harness and inspect local media on demand. With Audio or Video enabled, the model gets the `read_media` tool: Audio sends native audio bytes and reads timestamped frames and sound for chosen ranges; hosted video (a separate 0.4.0 opt-in) uploads whole MP4s to the Files endpoint of the current route for server-side video_read.

## Installation

Use DSH Standard mode on **Windows x64**, with pi-ai HTTP Responses streaming. The provider needs `input_audio.audio_url`; local frame extraction also needs function calling and `input_image`.

Install `dsh-responses-media@0.4.4` in the DSH plugin manager, or download `dsh-responses-media-0.4.4.tgz` from [GitHub Releases](https://github.com/NekogamiJam/dsh-responses-media/releases/tag/v0.4.4) and install it locally. CLI: `dsh plugin add dsh-responses-media@0.4.4`. Installation fetches the pinned FFmpeg and FFprobe dependencies separately, using about 145 MB of disk space. The plugin code uses the [MIT license](LICENSE).

## Usage and access

### Audio and local reading

In Settings → Models on Windows x64 Desktop, edit a saved OpenAI Responses provider, expand a model and enable Audio or Video under Input types, then save. Flags apply per provider, model and base URL; a newly created route must be saved once first.

With Audio or Video on, `read_media` joins the model's tool list. With Audio on, short supported audio is sent byte for byte. The model can locate files with its existing file tools and pass an absolute or session-relative path, including files outside the workspace; with only Video on, audio files ask for Audio first. Switching to an unconfigured model hides the tool and rejects stale calls.

Frame extraction additionally requires image input on the model and Video turned off: with Image off, combined frame-and-audio requests send the sound track only, and a frames-only request errors. A video's own soundtrack follows the Audio switch and needs no separate option.

- Pass a path alone for metadata (media ID, duration, dimensions, frame rate, audio track); with Video on, videos answer metadata only. Supply `modalities` to receive a segment, for example `{"path":"clips/demo.mp4","start_seconds":1,"end_seconds":4,"modalities":["frames","audio"]}`; segments of a video require Video off. A session `media_id` can replace the path; up to 128 path-opened media IDs per model remain usable for follow-ups.
- An `end_seconds` beyond EOF is clipped to the file duration and the actual interval is reported. The start must be inside the file and the end must follow it. Audio and frame limits apply to the actual interval; audio-only reads ignore frame settings; empty path or ID strings count as omitted.
- Attachments and @ mentions remain optional shortcuts. Quoted paths preserve spaces, for example `@"C:\Media\screen recording 1.mp4"`. When reading through the model tool, pass the file name itself as `path`. Local files only.
- Audio is recognized by content as WAV, MP3, M4A, audio WebM and Ogg. Direct-send audio uses a data URL limited to 20 minutes, 50 MiB per data URL and 64 MiB of audio files per request. Other decodable audio is read in segments by the model.
- With Video off and image input enabled, videos first expose name, duration, dimensions, frame rate and audio track; `read_media` then decodes locally with FFmpeg into timestamped JPEG frames and 24 kHz mono WAV. Each request allows up to 300 seconds of audio and 64 frames, default 1 fps and long edge 1024, at most 8 fps and 2048, with normalized-crop support. Older clips are dropped newest-first when the request budget runs out.
- Attachments recover references from session-visible file records; DSH attachment size limits apply to uploads. Local videos are decoded in place on demand. Selected frames and audio are sent to the currently enabled route.
- Each read can incur provider charges. The upstream needs `input_audio.audio_url`; local frame extraction also needs function calling and `input_image`.
- The plugin uses the provider card slot and a local React portal. Unknown model rows get a separate media settings save on the same card. The native provider save and media preferences save are separate steps; if you see "Media settings were not saved", retry or reopen the card to review the draft.
- Requests still use the pi-ai HTTP Responses stream. The plugin wraps `fetch` on the Host and verifies session, route, model, base URL and request type through the async context. Disabling the plugin removes the controls and tool and unwraps the transport. PTC nested calls, remote file backends and WebSocket transport are out of scope.

### Hosted video (0.4.0)

Video is a 0.4.0 opt-in separate from Audio (`nativeVideo`). It is never migrated from the legacy Video flag, which no longer acts on its own. With Video on, videos are no longer decoded or extracted locally:

- The upload target follows the configured route: any configured HTTP(S) openai-responses route and model can enable it (tick Video on the model card and save); no domain or model allowlist applies. Uploads POST to the `/files` endpoint that shares the origin and API path prefix of the Responses request (`…/responses` → `…/files`), following the official [Files API](https://developers.openai.com/api/reference/resources/files/methods/create) semantics with the standard `purpose=user_data` and a requested one-hour expiry; actual expiry is up to the provider or gateway. Responses receives an `input_video_reference` at the original position plus the server-side [`video_read`](https://developers.openai.com/api/docs/guides/tools-video-understanding) tool.
- Whole MP4s (`.mp4` only, at most 64 MiB each) reach the upload from three sources: explicit chat attachments, current-user `@` references, and local files the model picks itself via `read_media({path, upload_video:true})`. Model-picked paths go through DSH file permissions with no extra per-file confirmation; selecting `upload_video` is an explicit model action, incompatible with segment options, and omitting it returns metadata only. The actual upload happens only when the matching successful tool receipt enters the next outbound request, and the receipt still belongs to the latest turn.
- Uploads carry only credential headers present on the route (authorization, api-key, x-api-key, openai-organization, openai-project) plus user-configured non-framing headers; cookies and framing or security headers such as Content-Type, Host, Origin, Referer and sec-* are never forwarded. Uploads and inference requests refuse redirects.
- A Files or Responses error at any stage is passed through and aborts the request: no fallback, no downgrade, and the original file or credentials are never sent to another destination; video references in older turns are omitted or replaced with an in-place notice.
- One upload may be in progress globally, and up to 16 references are kept per session. References live only in Host memory, scoped to the same session, project (credential fingerprint), source and replay anchor; old items are never re-uploaded automatically. Local revocation (a missing reference, route change or session disposal) clears local records only and does not delete the provider-side file; expiry is handled by the provider as requested at upload.
- With Video off, the plugin never uploads the original video file.

With Video on, uploads are the only video path and local frame extraction is unavailable. To extract frames by segment on any route (relays such as Muze included), enable Audio and Image and leave Video off, which keeps the local FFmpeg route.

## Bounded replay (0.3.0)

On follow-ups, previously sent uploads and `read_media` selections can be **sent again** at their original positions in the same session and model route. This can improve prompt prefix stability, not guarantee cache hits. Network transfer, context and billing still apply.

- Only confirmed HTTP and stream successes qualify. Replay reuses bytes in memory rather than decoding again. Tool calls, receipts, identities and original positions must still match. Uploaded files remain subject to normal verification.
- **Overwriting is not revocation.** Confirmed local path reads and `@` mentions can replay the version originally sent, even after the same path is overwritten. Replay rechecks the original location and read access without reading the replacement. Request an explicit path read for the new version; old IDs cannot read it. Removal, revoked access, a change to the resolved target, or pruning stops replay. This does not recall data already sent to the provider.
- Replay payload limits: 8 MiB, 32 groups and 32 frames per session, 64 MiB globally, 15 minutes idle. These are not total process memory or cumulative transfer limits. Temporary decode buffers are separate and released on idle. No replay data is persisted. Snapshots are not inherited by other routes, new branches, or restarted hosts.
- Same-turn reads of the same version and effective selection can reference the first media block instead of duplicating it, but only if that block is still present in the outgoing request. Use `repeat: true` to request another playback.
- New selections take priority. Unavailable or over-budget media is omitted locally with guidance to reread the path or request a shorter interval, lower frame rate or smaller frame size. Evicted history is not silently decoded or restored.
- Hosted video references reuse the same `file_id` in place within the session instead of uploading again; when the provider-side file expires, the project headers change or the source is gone, an in-place notice replaces the reference.

Version 0.4.4 requires DSH `>=0.3.0-0 <0.5.0-0` and drops DSH 0.2. All 12 DSH npm versions in that range at release time passed offline SDK checks. Use the direct-tool `standard` session mode; if your host calls it Legacy mode and hides it by default, enable it in the session-mode settings first. No live provider or Desktop settings interaction was tested. See the [testing notes](TESTING.zh-CN.md).

## Related project

[Responses Persistent](https://github.com/NekogamiJam/dsh-responses-persistent) adds a Persistent reasoning option so Responses models can track time and the remaining budget between tool calls. Responses Media handles audio and video input. Neither plugin requires the other.

## Decoder packages

The plugin invokes standalone Windows x64 binaries installed by npm. Package integrity is recorded in the lockfile. Binary SHA-256 values for the tested builds follow.

- [@ffmpeg-installer/win32-x64 4.1.0](https://www.npmjs.com/package/@ffmpeg-installer/win32-x64/v/4.1.0) · GPLv3 · `20181217-f22fcd4` · `C8ABC49E7BE62DDE8E12972AF373959E0076A7B8DC8040EB45978E0608F8781E`
- [@ffprobe-installer/win32-x64 5.1.0](https://www.npmjs.com/package/@ffprobe-installer/win32-x64/v/5.1.0) · GPL-3.0 · `20230213-2296078` · `F28C4751E7367205267025AAF0FCFC921E34D9B7EDAA46BD9C8ABAF367FC9051`
