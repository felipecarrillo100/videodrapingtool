# Streaming spikes — can a large mp4 be streamed and seeked without downloading it?

**Question.** Can MapEvolution play a very long mp4 (2 h) and jump anywhere in it without downloading the
whole file, while the file stays a single plain H.264 mp4 that any browser or desktop player opens?

**Answer.** Yes. Measured on a 2 h, 789 MB file in Google Chrome and in the real MapEvolution demo, opening
reads under 0.5% of the file and ten random jumps read about 1.5%. No HLS is needed. Two small encoder
changes help seeking, and one server requirement (HTTP range support) is mandatory.

Scripts are in [spikes/](../spikes/) (throwaway, nothing in `src/` changed).

## Setup and honesty about limits

- **Test media.** `out/day-flight/video.mp4` (real footage, 195 s) looped 37× with stream copy into a
  7212 s / 789 MB file, with and without `+faststart`. Looping means picture content repeats, so frame
  correctness was checked by the presented frame's `mediaTime`, not by reading the picture.
- **Browser.** Google Chrome 159, driven by Playwright. **Firefox and Safari were not tested** (not
  installed here).
- **Network.** A local Node server that counts the bytes it actually writes to sockets, with optional
  throttle and latency. Unthrottled loopback numbers are *not* meaningful for bytes: Chrome reads ahead as
  fast as the pipe allows (it pulled the whole 789 MB and re-read hundreds of MB per seek). All figures below
  are from throttled links.
- **Telemetry for the MapEvolution run is synthetic** (36,061 rows, 5 Hz, a circular orbit), not decoded
  from a real 2 h flight.

## Spike 1 — what keyframes and `+faststart` cost in size

Same ffmpeg settings the tool uses (`crf 28`, `preset slow`, 30 fps), 720p H.264.

| Variant | `day-flight` 195 s | vs baseline | `flyaway` 650 s | vs baseline |
|---|---|---|---|---|
| baseline (current output) | 21.32 MB | — | 261.4 MB | — |
| `+faststart` | 21.33 MB | +0.1% (encoder noise) | 261.4 MB | 0.0% |
| `+faststart`, keyframe every 4 s (`-g 120`) | 22.30 MB | **+4.6%** | 266.5 MB | **+2.0%** |
| `+faststart`, keyframe every 2 s (`-g 60`) | 24.11 MB | **+13.1%** | 275.5 MB | **+5.4%** |
| `+faststart`, keyframe every 1 s (`-g 30`) | 27.45 MB | **+28.7%** | 298.0 MB | **+14.0%** |
| 2 s, closed GOP | 24.11 MB | +13.1% | 275.5 MB | +5.4% |

- `+faststart` is size-neutral. Remuxing the 2 h file with stream copy gave a byte-identical size
  (788,872,719 B); it only moves the index (2.5 MB at 2 h) to the front.
- Keyframes cost more on low-bitrate footage (`day-flight`) than on high-bitrate footage (`flyaway`), where
  the picture dominates.
- A closed GOP is no cheaper than the default open GOP.
- **Picture quality is unaffected:** SSIM against the current output is 0.978–0.980 for every variant.
- Encode time did not change (30–34 s for `day-flight`, ~140 s for `flyaway`).
- Side finding: `flyaway` costs ~0.4 MB per second of video (261 MB for 650 s). At that rate a 2 h file
  would be ~2.9 GB, not 0.8 GB; size per hour depends heavily on the footage.

## Spike 2/3 — plain `<video>` against a range-capable server (Chrome)

2 h, 789 MB file. "At frame" is bytes the server had sent when the target frame was presented. Frame
error was within 1 frame (33 ms) of the target on every seek.

| Link | Opening | Median seek | Slowest seek | 10 random seeks, total transferred |
|---|---|---|---|---|
| 40 Mbit/s, 40 ms | 3.1 MB (0.4%), 0.56 s | 157 ms | 243 ms | 11.7 MB (1.5% of file) |
| 8 Mbit/s, 150 ms | 2.8 MB (0.4%), 2.7 s | 691 ms | 1145 ms | 11.4 MB (1.4% of file) |

**`+faststart` made little difference in Chrome here**: opening was 0.56 s vs 0.66 s (40 Mbit/s) and
2.7 s vs 2.9 s (8 Mbit/s), because without it Chrome makes one or two extra range requests to the end of
the file. I had expected a larger effect. It would matter more for high-latency links, servers or
clients that handle tail requests badly, and for Safari and older players (**not tested**). It is free in
size, so keeping it is still reasonable.

**Keyframe spacing does change seeks.** 195 s files, 8 Mbit/s with 150 ms latency, ten seeks each:

| Keyframe interval | File size | Median seek | Slowest | Total for 10 seeks |
|---|---|---|---|---|
| default (~7 s) | +0% | 621 ms | 767 ms | 8.2 MB |
| 4 s | +4.6% | 425 ms | 502 ms | 6.6 MB |
| 2 s | +13.1% | 299 ms | 435 ms | 6.1 MB |
| 1 s | +28.7% | 246 ms | 304 ms | 5.9 MB |

Gains flatten below 2 s because the 150 ms round trip becomes the floor.

**Range support is mandatory.** With a server that ignores `Range` (replies `200` with the whole body), Chrome
made one request and transferred the whole file (21.3 MB, 100%). Seeks to unbuffered positions did not
complete in 20 s in the test. For a 2 h file that would mean downloading ~0.8 GB before seeking works.
(One unexplained detail: that transfer finished, yet two seeks still timed out.)

## Spike 4 — the real MapEvolution demo, 2 h bundle, map-clock mode

The layer was added through the app's own workspace API, the "follow map clock" toggle was switched on,
and the video request's bytes were counted from Chrome's network events. The dev server (Vite) serves range
requests correctly (`206`).

| Step | Result |
|---|---|
| Add the layer (manifest + telemetry + first frame) | 162–204 ms, 3.7 MB of video (0.47%), 1 request |
| 8 jumps on the map clock | median ~385 ms, range 347–396 ms; shown frame within 3–33 ms of the clock; 0.5–1.8 MB each |
| Play 1× for 20 s | clock advanced 20 s, video rate ~1.0 (nudged 0.97–1.02), 2.8 MB |
| Play 8× for 15 s | clock advanced 119 s of 120 expected, video played natively at 8.3×, 11.5 MB |
| Play 30× for 15 s | clock advanced 447 s of 450 expected, video followed frame by frame, 34 MB |
| Whole session | 61 MB transferred = **7.8% of the file**, 95 requests, JS heap 168 MB |

**Observed, not explained.**
- Chrome logged `copyExternalImageToTexture … Failed to import texture from video element` while painting the
  layer. A control run with the 21 MB sample produced the same error (6 times), so it is **not** caused by
  file size. I did not investigate it; it may relate to headless GPU or to painting while a seek is in
  flight.
- In the control run, jumps beyond the video's end (telemetry is 210 s, video 195 s) waited the full 30 s
  timeout, as expected when there is no frame at that time.

## What was NOT tested

- **Firefox and Safari.** Safari's range handling is the strictest and most worth checking.
- **Two or more videos at once** on the map clock (decoder and memory limits). Not run.
- **Authenticated or cross-origin hosting.** A plain `<video src>` cannot send an `Authorization` header, and
  MapEvolution's `loadVideoElement` sets no `crossOrigin`, so a CDN on another origin would need CORS headers
  and probably `crossOrigin="anonymous"` for the WebGL texture. Reasoned from the code, never tried.
- **A real 2 h flight**, a real CDN, and real-world latency.
- **HLS.** Not needed given the results, so not built.

## Recommendation

1. Keep a single plain H.264 mp4. No HLS.
2. Add `-movflags +faststart` (size-neutral; small measured gain in Chrome; likely larger elsewhere).
3. Add a `--keyint <seconds>` option. A default of **4 s costs +2–5%** and cuts median seeks by about a third
   on a slow link; **2 s costs +5–13%** and cuts them by about half. I would default to 4 s and offer 2 s.
4. Pin `-pix_fmt yuv420p` and an H.264 profile so no source can produce a file some browsers refuse.
5. Require range support on whatever hosts the files; document it. Check hosting and CORS early.
6. Remux user-supplied mp4s (the DJI path) with `-c copy -movflags +faststart`: it is lossless and instant.
