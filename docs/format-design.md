# Bundle format: design review and a proposed version 2

Status: proposal. Nothing here is implemented.

## 1. Verdict

The three-file bundle (`video.json` + `video.mp4` + `telemetry.csv`) is the right shape, and I would keep
it. Its weaknesses are not in the choice of file types. They are in what the files **don't say**: the
format has no version, it cannot say how much to trust its own time anchor, it does not describe what was
done to the data, and it drops source metadata that someone may be obliged to keep.

So the proposal is an additive version 2, not a new format: the same three files, with a richer manifest
and a slightly stricter CSV. Existing bundles stay valid.

## 2. What the current design gets right

| Decision | Why it should stay |
|---|---|
| Plain H.264 mp4 | Plays in every browser and every desktop player; streams and seeks over HTTP range requests (measured, see [video-streaming.md](video-streaming.md)) |
| Telemetry beside the video, not inside it | A browser can read a CSV with `fetch`. It cannot read a metadata track inside an mp4 without a demuxer |
| CSV | Compact, readable, diffable, opens in a spreadsheet. Columns are resolved by name, so adding columns is safe |
| Absolute time per row (`unixMs`) | One clock for every bundle, which is what makes several videos play in sync |
| One anchor in the manifest (`videoStartUtc`) | A sync error is fixed by editing one value, without regenerating anything |
| Relative URLs | The bundle can be moved or hosted as a unit |
| Fixing source quirks offline | The viewer has one reader; KLV parsing, smoothing and held positions are handled once, where they can be checked |

## 3. Weaknesses, most important first

### 3.1 The time anchor is a guess, and the format cannot say so

`videoStartUtc` is the only link between video time and world time. By default it is "the first telemetry
sample", which is an assumption. The manifest gives a reader no way to tell an assumed value from a
measured or hand-corrected one. Evidence that the assumption can be wrong: `day-flight` has 194.9 s of
video and 210.3 s of telemetry.

I tried one way to measure the anchor instead. The KLV packets have no timestamps, but they do have a byte
position in the transport stream, and so do the video packets around them. Interpolating gives a video time
for each KLV packet:

| Sample | KLV packets | Implied anchor, relative to "first sample" |
|---|---|---|
| `flyaway` | 27,915 | median +0.48 s; 90% of packets between +0.14 s and +0.72 s |
| `night-flight-ir` | 18 | scattered from -10.0 s to +4.5 s |
| `day-flight` | 6 | scattered from -9.8 s to +15.7 s |

On the dense file the estimate is tight and says the default is about half a second off. On the two sparse
files it is useless. This was a quick experiment, not a validated method (the packet counts from the two
tools I used differed by 30 on `flyaway`), but it shows a measured anchor is possible for some sources, and
the format should be able to record which kind of anchor it holds.

### 3.2 No version and no schema

Nothing in `video.json` says which revision of the format it follows. The format has already changed once
(`syncOffsetMs` was replaced by `videoStartUtc`), and a reader had to learn that from the code. The rules
for the manifest and the CSV exist only as prose in two repositories.

### 3.3 The files don't describe themselves

A reader needs outside knowledge for all of these:

- **Height datum.** `height` comes from ST 0601 tag 15, "Sensor True Altitude", which is height above mean
  sea level. The file doesn't say so, and a viewer that treats it as ellipsoid height is off by the local
  geoid separation (tens of metres in many places).
- **Angle conventions.** Yaw clockwise from north, pitch negative downward, roll 0–360.
- **Where the angles came from.** The tool derives yaw and pitch from the target point, else the frame
  centre, else platform plus sensor angles. These differ in quality, and the last one is unverified.
- **What was done to the data.** Smoothing and the collapse of held positions change the rows. On
  `flyaway`, 27,802 source packets become 2,863 rows.

### 3.4 The conversion is lossy and drops metadata that may matter

The CSV holds derived, smoothed values. The original samples are gone, so a better algorithm later means
going back to the source recording. The tool also discards source fields entirely. I listed the tags in
the samples:

- **Security Local Set (tag 48)** is present in `flyaway`. This is the classification marking of the
  footage. The bundle carries no trace of it. For real STANAG deliveries this is the most serious gap.
- **Mission ID (3) and Platform Designation (10)** are present in `flyaway` and dropped.
- **Slant Range (21) and Target Width (22)** are present in both samples and unused. Target width is a
  direct measurement of the footprint size on the ground.

### 3.5 A viewer must download everything to learn anything

The manifest has no duration, time span, area or size. To list twenty flights, or to place one on a time
slider, a client has to fetch each CSV and open each video. This matters more with one server and many
clients than it does in a demo.

### 3.6 One video, no poster

There is a single rendition and no still image. A client on a poor link has no smaller video to choose,
and a catalog has nothing to show before loading the video.

### 3.7 CSV details

- Values are written at full floating-point precision: `1245257585099.653`, `-110.1685597701783`. That is
  about 168 bytes per row. Seven decimals of a degree is already about 1 cm.
- At `flyaway`'s density a 2 h flight would be roughly 5 MB of CSV (extrapolated from 481 KB for 650 s).
  That is fine to load whole, so chunking or indexing the telemetry is not worth doing.

### 3.8 Geometry

The viewer reconstructs the footprint from position, angles and field of view. ST 0601 can also carry the
four image corner coordinates, which would be more direct. Neither sample has them (I checked), so there
is nothing to gain today; the format should only leave room for them.

## 4. Proposed version 2

### 4.1 Manifest

All existing keys keep their name, place and meaning. Everything new is optional. Values below are
illustrative.

```json
{
  "type": "videopanorama",
  "formatVersion": 2,
  "variant": "stanag-4609",
  "videoUrl": "./video.mp4",
  "telemetryUrl": "./telemetry.csv",
  "videoStartUtc": "2009-06-17T16:53:05.099Z",

  "timing": {
    "videoStartSource": "assumed-first-sample",
    "videoDurationS": 194.9,
    "telemetryStartUtc": "2009-06-17T16:53:05.099Z",
    "telemetryEndUtc": "2009-06-17T16:56:35.399Z"
  },

  "video": {
    "codec": "avc1.64001f",
    "width": 1280, "height": 720, "fps": 30,
    "keyframeIntervalS": 4,
    "bytes": 22242378,
    "posterUrl": "./poster.jpg"
  },

  "extent": {
    "bbox": [-110.17, 54.67, -110.04, 54.75],
    "minHeight": 1530.1, "maxHeight": 1532.3
  },

  "telemetry": {
    "rows": 6,
    "heightDatum": "MSL",
    "angleSource": "target",
    "smoothing": { "method": "windowed-median", "applied": true },
    "heldPositionsCollapsed": true,
    "sourcePackets": 6
  },

  "source": {
    "file": "day-flight.mpg",
    "sha256": "…",
    "tool": "video-draping-tool 1.1.0",
    "convertedUtc": "2026-12-15T10:00:00Z",
    "missionId": "…",
    "platform": "…",
    "security": { "classification": "UNCLASSIFIED", "raw": "…" }
  }
}
```

What each block buys:

| Block | Answers | Fixes |
|---|---|---|
| `formatVersion` | "Which rules does this file follow?" | 3.2 |
| `timing.videoStartSource` | "Can I trust the sync?" Values: `assumed-first-sample`, `measured`, `user`. A viewer can show a badge or refuse to sync an assumed anchor with other videos | 3.1 |
| `timing` spans, `extent`, `video` | "When, where, how big, can I play it?" without fetching the CSV or the video | 3.5 |
| `telemetry` | "What do the numbers mean and what was done to them?" | 3.3 |
| `source` | "Where did this come from, and what marking does it carry?" | 3.4 |
| `video.posterUrl` | A still for lists and for the moment before the video loads | 3.6 |

A JSON Schema for the manifest would live in this repository and be the single written contract.

### 4.2 CSV

- Keep the current columns and names.
- Round to physical precision: `unixMs` to whole milliseconds, degrees to 7 decimals, metres to 2. By my
  estimate that makes the file about 40% smaller; I have not measured it.
- Reserve optional column names for later, added only when the source has the data: `targetWidth`,
  `slantRange`, and eight corner columns (`cornerLon1` … `cornerLat4`).

### 4.3 Optional raw sidecar

Write the untouched KLV stream as `telemetry.klv` and name it in the manifest (`source.rawTelemetryUrl`).
It is small (it is already extracted during conversion) and makes the conversion repeatable without the
original recording. It also preserves every tag the CSV drops. If the footage is classified, this file
needs the same handling as the source.

### 4.4 Later, and only if needed

- **Renditions.** `videoRenditions: [{ url, height, bytes }]`, so a client can pick a smaller mp4. This is
  the plain-mp4 answer to adaptive quality, with no new decoder.
- **Catalog.** One `index.json` on the server listing bundles with their `timing` and `extent`, so a
  client can find flights by time and place.

## 5. Alternatives considered and not chosen

| Alternative | Attraction | Why not |
|---|---|---|
| Telemetry as a metadata track inside the mp4 | One file, nothing to lose | Browsers expose no API to read it; needs a demuxer in the viewer. Editing the sync means rewriting the video |
| WebVTT metadata cues (the idea behind WebVMT) | The browser fires cues in step with the video for free | Cues are keyed to video time, not world time, which is the wrong way round for map-clock sync; the anchor would be baked into every cue |
| JSON or GeoJSON telemetry | Self-describing | Several times larger than CSV for the same rows, no benefit to a viewer that already reads columns by name |
| Binary columns (Parquet, Arrow) | Smaller, typed | Needs a decoder library in the browser, not human-readable. The CSV is only megabytes |
| CZML, OGC Moving Features | Existing standards for moving objects | Neither models a camera footprint with a video drape; we would still need our own extension, plus a mapping layer |
| Keep the MPEG-TS and decode KLV in the browser | No conversion step | Browsers don't play MPEG-TS natively; brings back per-source decoders in the viewer |
| HLS | Adaptive bitrate | Needs a library outside Safari; loses "one file any player opens". Already decided in [video-streaming.md](video-streaming.md) |

I named the standards from memory and did not re-read their specifications for this paper.

## 6. Compatibility and rollout

**Phase 1, no viewer change intended.** `formatVersion`, `timing`, `video`, `extent`, `telemetry`,
`source` including the security marking, CSV rounding, the JSON Schema. All additive. The CSV side is
safe: MapEvolution resolves columns by name and ignores extras. For the manifest I have not confirmed that
MapEvolution ignores unknown keys; that needs one check before shipping.

**Phase 2, needs viewer work to be useful.** Using `videoStartSource`, the poster, renditions and the
catalog. The tool can write them earlier at no risk.

**Phase 3, research.** A measured time anchor. The byte-position method worked on one dense sample and
failed on two sparse ones. It needs more sources, and a check against a recording whose true offset is
known, before `measured` can be written honestly.

## 7. Open questions

1. Are deliveries classified in practice? If so, the security marking in the manifest moves from "nice to
   have" to required, and the raw sidecar needs a handling rule.
2. Should a viewer refuse, or only warn, when asked to sync two videos whose anchors are both assumed?
3. Is mean sea level acceptable as the stored height, or should the tool convert to ellipsoid height so
   that every bundle is unambiguous?
4. Is a catalog wanted, or will clients always be handed a manifest URL directly?
