# Streaming the output video: decisions, requirements and evidence

How the `video.mp4` this tool writes is delivered to a web viewer, and why. The evidence comes
from a set of measurements run on a 2-hour, 789 MB file (§4).

## 1. Decision

**Deliver one plain H.264 mp4 over HTTP. No HLS, no DASH, no special player.**

A browser's `<video>` element streams an mp4 with HTTP range requests. It fetches only the bytes it needs, and
a seek fetches only the bytes around the new position. A user can scrub or jump anywhere in a 2-hour video
without the file being downloaded in full. The file also stays a single file that any browser or desktop
player opens.

HLS was considered and not adopted: nothing in the measurements showed a problem it would solve, and it
costs more (hls.js on Firefox, many segment files, a second playback path). §6 lists what would change that.

## 2. What the viewer needs from the server (hosting requirements)

| Requirement | Why | What happens without it |
|---|---|---|
| **HTTP range requests** (`Accept-Ranges: bytes`, `206 Partial Content`) | This is the whole mechanism | Chrome made one request and downloaded the entire file (100%). Seeks to unbuffered positions did not complete in 20 s. For 2 h that means ~0.8 GB before seeking works |
| Correct `Content-Type: video/mp4` | Browsers refuse or mis-sniff otherwise | Playback errors |
| Same origin as the app, **or** CORS headers if different | The viewer drapes the video as a WebGL texture | Not tested; reasoned from how the viewer builds its `<video>`. Serving from the app's own origin avoids the question |
| No transparent whole-file buffering or compression of `video/mp4` by a proxy or CDN | Defeats range requests | Not tested |

A plain static file server (nginx, Vite dev server, S3-style storage) normally satisfies the first two.

## 3. What this tool writes (encoder settings)

| Setting | What the tool does | Why |
|---|---|---|
| `-movflags +faststart` | Always on | Moves the index (2.5 MB at 2 h) to the front. **Costs no size.** Small measured gain in Chrome (about 0.1–0.2 s at open); expected to help more on slow links and other players |
| Keyframe interval | **4 s default**, `--keyint <seconds>` to change; 2 s as the fast-seek option | The only setting that trades size for seek speed (table below) |
| `-pix_fmt yuv420p`, H.264 High profile | Always set explicitly | Both test sources already used these, so nothing changes today; it stops an unusual source (4:2:2, 10-bit) from producing a file some browsers refuse |
| `crf 28`, `preset slow`, `30 fps` | Unchanged defaults | Already the tool's defaults, tuned for size |

**Keyframe interval trade-off** (same encoder settings, `crf 28`, `preset slow`, 30 fps):

| Keyframe interval | Size change: `day-flight` / `flyaway` | Median seek, 8 Mbit/s and 150 ms latency |
|---|---|---|
| default (~7 s) | 0% / 0% | 621 ms |
| 4 s | +4.6% / +2.0% | 425 ms |
| 2 s | +13.1% / +5.4% | 299 ms |
| 1 s | +28.7% / +14.0% | 246 ms |

Seek gains flatten below 2 s, because the network round trip becomes the floor. Picture quality is not
affected: SSIM against the current output is at least 0.978 for every variant. A closed GOP is no cheaper.

## 4. Evidence

All figures are from throttled links; unthrottled loopback numbers are misleading, because Chrome reads ahead
as fast as the pipe allows (it pulled the whole 789 MB and re-read hundreds of MB per seek).

**Test media:** the tool's own `day-flight` output (real footage, 195 s) looped to 7212 s / 789 MB by stream
copy, so the picture repeats. Frame correctness was checked from the presented frame's time, not by reading
the picture. **Browser:** Google Chrome 159.

**Plain `<video>`, 2 h file, range-capable server:**

| Link | Opening | Median seek | Slowest | 10 random seeks, total transferred |
|---|---|---|---|---|
| 40 Mbit/s, 40 ms | 3.1 MB (0.4%), 0.56 s | 157 ms | 243 ms | 11.7 MB (1.5% of file) |
| 8 Mbit/s, 150 ms | 2.8 MB (0.4%), 2.7 s | 691 ms | 1145 ms | 11.4 MB (1.4% of file) |

Every seek landed within 1 frame (33 ms) of its target.

**Inside the real MapEvolution demo, same 2 h file, layer following the map clock** (telemetry was synthetic):

| Step | Result |
|---|---|
| Add the layer | 162–204 ms, 3.7 MB of video (0.47%), 1 request |
| 8 jumps on the map clock | median ~385 ms; shown frame within 3–33 ms of the clock; 0.5–1.8 MB each |
| Play 1× for 20 s | clock advanced 20 s; 2.8 MB |
| Play 8× for 15 s | clock advanced 119 s (120 expected); video played natively at 8.3×; 11.5 MB |
| Play 30× for 15 s | clock advanced 447 s (450 expected); video followed frame by frame; 34 MB |
| Whole session | 61 MB transferred, **7.8% of the file**, 95 requests |

**File size depends heavily on the footage.** `day-flight` costs ~0.1 MB per second of video; `flyaway`
costs ~0.4 MB per second. Two hours of `flyaway`-like footage would be ~2.9 GB, not 0.8 GB.

**Observed, not explained:** while painting the layer, Chrome logged `copyExternalImageToTexture … Failed to
import texture from video element`. A control run with the 21 MB sample produced the same error, so the file
size is not the cause. It was not investigated.

## 5. What was not tested

- **Firefox and Safari** (not installed). Safari's range handling is the strictest.
- **Two or more videos playing at once** (decoder and memory limits).
- **Authenticated hosting, cross-origin hosting, and a real CDN or proxy.**
- **A real 2 h flight.** The video was a real clip looped; the telemetry was synthetic.

## 6. When to revisit HLS

Reconsider it only if one of these becomes true:

1. **Authentication:** the videos sit behind a login that cannot use cookies or signed URLs. A plain
   `<video src>` cannot send an `Authorization` header; hls.js can.
2. **Adaptive quality** is needed for viewers on poor connections (mp4 serves one quality).
3. **Real hosting fails the range-request requirement** in §2 and cannot be fixed.
4. **Safari or Firefox** turns out to handle mp4 range requests badly.

The cost to weigh: hls.js and Media Source Extensions on Firefox (no native HLS), a second playback path to
maintain, many segment files instead of one, and segments that start on keyframes, which costs about the
same size as a shorter keyframe interval.
