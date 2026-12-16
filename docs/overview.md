# VideoDrapingTool — what it is, how it works, how it fits MapEvolution

## 1. What it does

Drone and aircraft video can be **draped onto a map**: the video is projected as a texture onto the terrain
at the place the camera was actually looking, while the aircraft icon and the camera's view frustum move
along the flight path. To do that a viewer needs three things per flight:

1. a video file small enough to stream,
2. the sensor's position, orientation and field of view at every moment, and
3. a way to line the two up in time.

Those facts exist in the source recordings, but in formats a map viewer should not have to parse:
telemetry buried in a binary KLV track inside an MPEG-TS file, or a vendor-specific flight-log CSV.

**VideoDrapingTool is the converter.** It reads a source recording and writes one **canonical, source-
independent bundle**: `video.mp4` + `telemetry.csv` + `video.json`. The viewer then has exactly one
format to read, whatever produced the flight.

It is a standalone command-line tool. It does not render anything and does not know about any viewer.

## 2. Supported inputs

| Source | Entry point | What you provide | Video handling |
|---|---|---|---|
| **STANAG 4609 / MISB ST 0601** | [src/cli.ts](../src/cli.ts) | One MPEG-TS video (`.mpg`, `.ts`) with an embedded KLV **data** stream | Re-encoded to a small H.264 mp4 |
| **DJI** | [src/cliDji.ts](../src/cliDji.ts) | A [Flight Reader](https://www.flightreader.com/) CSV export, plus an already-existing mp4 | None — the mp4 is left untouched and only referenced |

**STANAG input check.** `ffmpeg -i <file>` must show a line like `Stream #0:1[0x1f1]: Data: klv`. The tool reads
the *first* data stream (`0:d:0`). If there is none it fails with a message saying so. Only ST 0601 is
decoded; other KLV standards in the same stream are ignored.

**DJI input.** The CSV must contain these Flight Reader columns: `time(millisecond)`, `datetime(utc)`,
`longitude`, `latitude`, `ascent(feet)`, `gimbal_heading(degrees)`, `gimbal_pitch(degrees)`,
`gimbal_roll(degrees)`. It is not a generic CSV importer.

**Requirements:** Node.js 18+, and `ffmpeg` on `PATH` (STANAG path only; used for extraction and re-encode).

## 3. How it works

### 3.1 STANAG pipeline

```
 source.mpg (MPEG-TS)
      │
      ├─ ffmpeg -map 0:d:0 -codec copy -f data ─▶ klv.bin (temp)         extractKlv.ts
      │                                              │
      │                                    @vidterra/misb.js               klv.ts
      │                                    scans for the ST 0601 key,
      │                                    decodes tag/length/value
      │                                              │
      │                                              ▼
      │                               buildTelemetryRows                  telemetry.ts
      │                               · drop non-positional packets
      │                               · derive absolute yaw / pitch / roll
      │                                              │
      │                               smoothAngles   (median filter, yaw/pitch only)
      │                               collapseHeldPosition (drop repeated positions)
      │                                              │
      │                                              ▼
      │                                        telemetry.csv               csv.ts
      │
      └─ ffmpeg -c:v libx264 -crf 28 -preset slow -r 30 -an ─▶ video.mp4   transcode.ts

                                                       video.json          manifest.ts
```

**Step by step**

1. **Extract.** `ffmpeg` copies the raw KLV bytes out of the container into a temp file (deleted afterwards).
2. **Decode.** `@vidterra/misb.js` finds each ST 0601 packet by its 16-byte universal key, reads the BER
   length, and decodes every tag into a named, scaled value (e.g. *Sensor Latitude*, in degrees).
3. **Filter.** A packet with no `Sensor Latitude/Longitude` is an auxiliary packet (mission ID, security
   set…), not a sample, and is skipped. Every remaining packet must carry `Precision Time Stamp` (tag 2), or
   the run fails — there is no time column to fall back on.
4. **Derive pointing.** `yaw`/`pitch` are **absolute** camera angles, computed from geometry rather than by
   adding MISB's platform and gimbal angles (that was tried and proven wrong against the sensor's own
   on-screen HUD). In order of preference, the bearing and depression angle from the sensor to:
   1. `Target Location` lat/lon/elevation,
   2. else `Frame Center` lat/lon/elevation,
   3. else (last resort) `Platform Heading + Sensor Relative Azimuth` and `Platform Pitch + Sensor Relative Elevation`.

   `roll` is `Platform Roll + Sensor Relative Roll`, wrapped to 0–360°.
5. **Smooth angles** (`--smooth-angles`, default 120 ms). Sensor and frame-centre positions are updated by
   independent subsystems out of phase, so the derived bearing "beats" at ~5 Hz. A windowed median (circular
   for yaw) removes it. Yaw/pitch only.
6. **Collapse held positions** (on by default). Some sources update position at ~4 Hz inside a 50 Hz packet
   stream, repeating the last value in between. Repeats are dropped so a viewer interpolating between rows
   sees real update boundaries, not "frozen, then teleport".
7. **Re-encode.** Video only (audio dropped), H.264 High `yuv420p`, default `crf 28`, `preset slow`, 30 fps,
   a keyframe at least every 4 s (`--keyint`) and the index at the front of the file (`+faststart`) so a browser
   can stream and seek it over HTTP range requests. The 102 MB `day-flight.mpg` sample becomes ~22 MB.
8. **Write** `telemetry.csv` and `video.json`.

### 3.2 DJI pipeline

Read the CSV → reconstruct absolute time → convert units → write the same two files. No video work.

The subtle part is **time**. Flight Reader gives a precise offset (`time(millisecond)`, no date) and a date
at whole-second resolution (`datetime(utc)`; ten 10 Hz rows share one value). Using the date per row would
quantise the track to 1 Hz. Instead, at each row where `datetime(utc)` ticks over the tool computes
`wholeSecond − time(millisecond)`, takes the **median** of those anchors (robust to dropped samples), and
sets `unixMs = anchor + time(millisecond)`. Height is converted from feet to metres. FOV and target columns
are left blank, because DJI logs do not report them. Smoothing and held-position collapsing are not applied.

## 4. Outputs

For `-o out/flight`:

| File | Content |
|---|---|
| `video.mp4` | The video to drape (STANAG: re-encoded; DJI: your existing file, not written by this tool) |
| `telemetry.csv` | One row per telemetry sample |
| `video.json` | Manifest: the single address a consumer is given |

### 4.1 `video.json`

```json
{
  "type": "videopanorama",
  "variant": "stanag-4609",
  "videoUrl": "./video.mp4",
  "telemetryUrl": "./telemetry.csv",
  "videoStartUtc": "2009-06-17T16:53:05.099Z"
}
```

`variant` is provenance (`stanag-4609` by default for the STANAG tool, `dji` for the DJI tool).
`iconMeshUrl` is written only if `--icon-mesh` is given (DJI tool). URLs are relative to the manifest.

### 4.2 `telemetry.csv`

```
unixMs,lon,lat,height,yaw,pitch,roll,fovX,fovY,targetLon,targetLat,targetElevation
```

| Column | Unit | Notes |
|---|---|---|
| `unixMs` | ms since epoch, UTC, fractional | When the sample was measured. Ascending. The **only** time column |
| `lon`, `lat` | WGS84 degrees | Sensor position |
| `height` | metres | Sensor altitude |
| `yaw` | degrees, 0–360 | Absolute camera bearing |
| `pitch` | degrees, negative = looking down | Absolute camera depression |
| `roll` | degrees, 0–360 | Absolute camera roll |
| `fovX`, `fovY` | degrees | Per-sample field of view (zoom). Blank if unreported |
| `targetLon`, `targetLat`, `targetElevation` | degrees / metres | Ground point the camera is aimed at. Blank if unreported |

A blank cell means "absent", never a sentinel value. If an optional column is empty for the whole file the
CLI says so in its summary.

### 4.3 Time model: one column, one anchor

Absolute time lives per row (`unixMs`); the relationship to the video lives once, in the manifest
(`videoStartUtc`). A viewer can then drive playback from the video clock
(`videoStartUtc + currentTime`) or from a world clock, from the same data.

> **Caveat.** `videoStartUtc` defaults to the *first telemetry sample's instant*. That is an assumption,
> not a measurement: the KLV track in an MPEG-TS carries no presentation timestamps, so the offset between
> packet 0 and video t=0 cannot be read from the file. Override it with `--video-start <iso>`; because it
> is a single value in the manifest, fixing it never requires regenerating the CSV.

## 5. Command reference

```sh
# STANAG / MISB
npx tsx src/cli.ts <input-video> -o <dir> \
    [--variant <name>] [--video-start <iso>] \
    [--crf <n>] [--preset <name>] [--fps <n>] [--keyint <seconds>] \
    [--smooth-angles <ms>] [--no-collapse-held-position]

# DJI
npx tsx src/cliDji.ts <flight-reader.csv> -o <dir> --video <filename> \
    [--variant <name>] [--icon-mesh <filename>] [--video-start <iso>]
```

Defaults: `--crf 28`, `--preset slow`, `--fps 30`, `--keyint 4`, `--smooth-angles 120`, collapse on. See the
[README](../README.md) for the reasoning behind each default.

## 6. How it interworks with MapEvolution

[MapEvolution](../../../hackaton/MapEvolution) (`~/hackaton/MapEvolution`) is the viewer. VideoDrapingTool
is its **upstream data producer**; the two are connected by nothing but the file bundle above.

```
  source recording                    VideoDrapingTool                      MapEvolution
  ─────────────────                   ────────────────                      ────────────
  STANAG .mpg  ──┐                                                    fetchVideoPanoramaManifest(video.json)
                 ├─▶  video.mp4 + telemetry.csv + video.json  ─────▶  parse CSV → VideoTelemetryTrack
  DJI mp4 + CSV ─┘     (one canonical format)                         createVideoPanoramaModel(<video>)
                                                                      painter: drape + frustum + icon
```

**The contract.** The manifest and the CSV schema are the interface. MapEvolution documents its side in
[`docs/video-panorama-design.md`](../../../hackaton/MapEvolution/docs/video-panorama-design.md) (§1 manifest,
§3 CSV); the implementation is `packages/ria/src/core/sources/videopanorama.ts`. Both sides must agree on:

| Concern | Agreement |
|---|---|
| Manifest `type` | `"videopanorama"` (required) |
| Manifest `variant` | `"stanag-4609"` or `"dji"`; validated, but **provenance only** — it no longer selects a parser |
| Paths | `videoUrl` / `telemetryUrl` / `iconMeshUrl` resolve against the manifest's own URL, so the bundle can be moved or hosted as a unit |
| CSV columns | Resolved **by name**, so order does not matter and extra columns are ignored. Required: `unixMs, lon, lat, height, yaw, pitch, roll`. Optional: `fovX, fovY, targetLon, targetLat, targetElevation` |
| Time | `unixMs` is absolute UTC; `videoStartUtc` is the video's t=0 instant. In its own-clock mode MapEvolution samples telemetry via `track.sampleAtUtc(videoStartUtc + video.currentTime·1000)`; in map-clock mode (§6.1) the map's clock supplies the instant and `videoStartUtc` is used the other way round, to decide which video time to show |

**Why the converter exists.** MapEvolution used to carry one runtime decoder per `variant`. Those were
replaced by this tool so the viewer has a single CSV reader, and so source-specific problems (KLV parsing,
Flight Reader time quantisation, held positions, yaw beating) are fixed once, offline, where they can be
checked against the real data.

**Why the target columns matter.** MapEvolution interpolates between samples. With `target*` present it
interpolates the sensor position *and* the target position, then re-derives yaw/pitch from the two. That is
the correct behaviour for an aircraft orbiting a fixed point with packets many seconds apart (the sample
data has gaps of up to 98 s); interpolating stored angles would sweep the frustum across the scene while
the footage stays on the same building. Without target columns MapEvolution falls back to interpolating
the angles, which is right for dense tracks (e.g. a 20 ms stream). That is why the STANAG tool writes the
target columns whenever the source has them.

**Why collapsing held positions matters.** MapEvolution interpolates linearly between rows, so repeated
rows look like real updates and cause the freeze-then-jump artifact. Collapsing makes the rows match real
update boundaries, so its interpolation is correct.

**Manifest keys this tool does not write.** MapEvolution also reads optional `videoSrc` (`"video"` default,
`"none"` for a trajectory with no footage, `"emulate"` reserved), `iconScale`,
`iconTranslation`, `sensorFovX`/`sensorFovY` (fallback FOV when a sample has none), `reference`,
`showFrustum`, `showIcon` and `showVideoDrape`. This tool does not emit them; add them to `video.json` by
hand if a flight needs them. The old `syncOffsetMs` is gone on both sides — MapEvolution accepts and ignores it.

**Loading a bundle in MapEvolution.** Serve the output folder (MapEvolution's own samples live under
`demo-react/public/videopanorama/`), then use *Add a layer → Video Panorama* with the URL of `video.json`, or
drop that URL on the map. The manifest is re-fetched on every build and on workspace restore, so editing
`video.json` (for example `videoStartUtc`) takes effect on reload.

### 6.1 Several videos in sync (map-clock mode)

MapEvolution (commit `8abe6019`, "video panorama on the map clock") lets each video panorama window switch
from its own transport to the **map clock**. The layer then becomes a time-controlled layer whose extent is
taken from its own files, the map clock is fitted to the flight at real time, and several videos play in
step on that one clock. Its commit message reports two videos of one flight landing a median 0.09 m apart.
Mechanically: telemetry extrapolates between the clock's 10 Hz reports, the `<video>` plays natively with a
`playbackRate` nudge up to 12×, above that it shows one frame per position, jumps become coalesced seeks, and
the drape is hidden when the clock is outside the video's span ("No video at this time").

This turns the bundle's time fields from convenience into contract:

- **`videoStartUtc` is now the sync mechanism.** Two videos stay aligned only if each manifest states the
  true world instant of its own `t=0`. An error that was a cosmetic offset for one video becomes visible
  disagreement between two. The tool's default (first telemetry sample) is only an assumption, so for
  multi-video use **pass `--video-start` for every clip** rather than relying on it (the tool prints a warning
  whenever it falls back to the default).
- **Each bundle carries its own telemetry.** A STANAG video embeds its telemetry, so every conversion yields a
  `telemetry.csv` matched to its own `video.mp4`; nothing is shared between clips.
- **The layer's time extent comes from the files**: telemetry span and `videoStartUtc` + video duration.
  Wrong anchors therefore also mis-place the layer on the map's time slider.
- **Seeking gets heavier, so the mp4 is written to seek well.** Fast playback and time-slider jumps produce
  many seeks. The tool now writes the `moov` index at the front of the file (`+faststart`) and a keyframe at
  least every 4 s (`--keyint`, default 4; it was ~6.7 s before). Measured on a slow link (8 Mbit/s, 150 ms),
  the median seek fell from 621 ms to 425 ms at a cost of +2–5% file size; 2 s gives 299 ms for +5–13%. See
  [video-streaming.md](video-streaming.md).
- **Format-compatible, no MapEvolution change required.** The CSV schema and manifest keys are unchanged, so
  existing bundles work, and MapEvolution only builds a `<video>` from `videoUrl` — it does not read anything
  inside the mp4.

## 7. Known limits

- **Only ST 0601** is decoded, and only the first data stream is read.
- **Video/telemetry alignment is assumed**, not measured (see §4.3). MapEvolution's design doc also notes
  an open question: `day-flight`'s video is 194.9 s but its telemetry spans 210.3 s. If sensor and video
  clocks run at different rates, one anchor cannot describe it and a rate field would be needed.
- **Angle fallback is unverified.** The "no ground point" yaw/pitch fallback (plain addition of platform and
  sensor angles) is a known source of error when roll is non-trivial, and no real dataset exercises it.
- **Spherical geometry.** Bearing and distance use a spherical Earth (haversine). Checked to within <1% of
  MISB's own ground range at 2–11 km; not suitable for survey-grade work.
- **The README is slightly stale** on one point: it says the output "isn't consumable by any app yet".
  MapEvolution now consumes it.
