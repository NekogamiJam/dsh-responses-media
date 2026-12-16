# dsh-responses-media

[中文](README.md) · [Releases](https://github.com/NekogamiJam/dsh-responses-media/releases)

Send native audio to OpenAI Responses models in DeepSeek Harness. Let the model choose the time range, frame rate and crop for video inspection.

## Installation

Use DSH Standard mode on **Windows x64**, with pi-ai HTTP Responses streaming. The provider needs `input_audio.audio_url`, and video also needs function calling and `input_image`. Install `dsh-responses-media@0.3.0` from the plugin manager or run the following command.

```sh
dsh plugin add dsh-responses-media@0.3.0
```

The [release archive](https://github.com/NekogamiJam/dsh-responses-media/releases/latest/download/dsh-responses-media.tgz) includes the same plugin files as npm. Both installations fetch the pinned FFmpeg and FFprobe dependencies separately, using about 145 MB of disk space.

## Usage and access

In Settings → Models, edit a saved OpenAI Responses provider, expand the model and enable Audio or Video under Input types. In Standard mode, enabled models always get `read_media`, including in an empty chat. The model can select local media anywhere on the device using an absolute or session-relative `path`. Pass a path alone for metadata, or supply `modalities` to receive a segment. The tool also accepts a session `media_id`. Attachments and @ mentions remain optional shortcuts. Switching to an unconfigured model hides the tool and rejects stale calls. Both flags default off. Video requires Image and includes its own audio. Short supported audio is sent byte for byte. For video and long audio the model receives metadata, then requests timestamped frames and sound with `read_media`. Each request can incur provider charges. Use HTTP streaming and a local Windows x64 attachment store. The plugin scopes its fetch wrapper to matching Responses requests. The model editor and media preferences save in separate steps. Review the draft if saving fails.

An `end_seconds` beyond EOF is clipped to the file duration. The tool reports the actual interval and applies the audio and frame limits to it. The start must be inside the file and the end must follow it. Audio-only reads ignore frame settings. Empty path or ID strings count as omitted.

For example, ask the model to check the last five seconds of a recording. Selected frames and audio are sent to the configured provider. Each read supports up to 64 frames at up to 8 fps and 300 seconds of mono audio. The plugin retains up to 128 local file IDs per active session and route. Reopen a path after a model change or a restart.

The plugin uses the provider card slot, a React portal, and a scoped wrapper around the host fetch function. Local file access follows the DSH host filesystem. Use the native tool executor and a local attachment store. The plugin uses the [MIT license](LICENSE).

## Bounded replay (0.3.0)

On follow-ups, previously sent uploads and `read_media` selections can be **sent again** at their original positions in the same session and model route. This can improve prompt prefix stability, not guarantee cache hits. Network transfer, context and billing still apply.

- Only confirmed HTTP and stream successes qualify. Replay reuses bytes in memory rather than decoding again. Tool calls, receipts, identities and original positions must still match. Uploaded files remain subject to normal verification.
- **Overwriting is not revocation.** Confirmed local path reads and `@` mentions can replay the version originally sent, even after the same path is overwritten. Replay rechecks the original location and read access without reading the replacement. Request an explicit path read for the new version; old IDs cannot read it. Removal, revoked access, a change to the resolved target, or pruning stops replay. This does not recall data already sent to the provider.
- Replay payload limits: 8 MiB, 32 groups and 32 frames per session, 64 MiB globally, 15 minutes idle. These are not total process memory or cumulative transfer limits. Temporary decode buffers are separate and released on idle. No replay data is persisted. Snapshots are not inherited by other routes, new branches, or restarted hosts.
- Same-turn reads of the same version and effective selection can reference the first media block instead of duplicating it, but only if that block is still present in the outgoing request. Use `repeat: true` to request another playback.
- New selections take priority. Unavailable or over-budget media is omitted locally with guidance to reread the path or request a shorter interval, lower frame rate or smaller frame size. Evicted history is not silently decoded or restored.

Tested offline with DSH `0.3.0-rc.1` and `0.3.0-rc.2` host SDKs and pi-ai adapters.

## Related project

[Responses Persistent](https://github.com/NekogamiJam/dsh-responses-persistent) adds a Persistent reasoning option so Responses models can track time and the remaining budget between tool calls. Responses Media handles audio and video input. Neither plugin requires the other.

## Decoder packages

The plugin invokes standalone Windows x64 binaries installed by npm. Package integrity is recorded in the lockfile. Binary SHA-256 values for the tested builds follow.

- [@ffmpeg-installer/win32-x64 4.1.0](https://www.npmjs.com/package/@ffmpeg-installer/win32-x64/v/4.1.0) · GPLv3 · `20181217-f22fcd4` · `C8ABC49E7BE62DDE8E12972AF373959E0076A7B8DC8040EB45978E0608F8781E`
- [@ffprobe-installer/win32-x64 5.1.0](https://www.npmjs.com/package/@ffprobe-installer/win32-x64/v/5.1.0) · GPL-3.0 · `20230213-2296078` · `F28C4751E7367205267025AAF0FCFC921E34D9B7EDAA46BD9C8ABAF367FC9051`
