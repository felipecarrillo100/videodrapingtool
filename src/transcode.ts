/**
 * Size-optimized re-encode, via the same real `ffmpeg` binary `extractKlv.ts` already requires — not a
 * second dependency. Three knobs matter, not two: `-crf`/`-preset` are the usual H.264 size-vs-quality
 * pair, but the source's own framerate matters just as much here and is easy to miss, since re-encoding
 * "the same codec, just smaller" sounds like it should shrink things on its own — it doesn't. The
 * `samples/day-flight.mpg` source is ALREADY H.264 (confirmed via `ffmpeg -i`), so a same-fps re-encode
 * at conservative settings only saves what the bitrate/CRF difference buys, which isn't much (measured:
 * 102 MB source -> 57.5 MB at `crf 23, preset medium, source's native 60fps`). Slowly-panning aerial
 * footage viewed as a map texture doesn't benefit at all from 60fps; dropping to 30fps roughly halves the
 * encoded frame count for content that doesn't need the extra smoothness. Measured with all three levers
 * together (`crf 28, preset slow, 30fps`): 21.3 MB — a fifth of the source, not half. That's the new
 * default; all three stay CLI-overridable for anyone who wants to trade back up for quality.
 *
 * ## Making the file streamable
 *
 * The output is played by a plain `<video>` over HTTP range requests, so it has to be cheap to open and to
 * seek in, still as one ordinary mp4 that any browser or player opens (measured on a 2 h, 789 MB file in
 * `docs/video-streaming.md`):
 *
 *  - `-movflags +faststart` moves the index (`moov`) to the front, so playback and seeking start from the
 *    first request instead of after a read at the end of the file. Costs no size.
 *  - `keyint` caps the time between keyframes (`-g`, in frames, so seconds x fps). A seek decodes from the
 *    keyframe before the target, so closer keyframes mean faster seeks, at a cost in size: +2-5% at 4 s,
 *    +5-13% at 2 s, +14-29% at 1 s (measured). 4 s is the default.
 *  - `-pix_fmt yuv420p -profile:v high` pins what browsers can play. The sources seen so far already produce
 *    exactly this, so their output does not change; it only stops an unusual source (4:2:2, 10-bit) from
 *    producing a file some browsers refuse.
 */
import { spawnSync } from "node:child_process";

export interface TranscodeOptions {
  readonly crf: number;
  readonly preset: string;
  readonly fps: number;
  /** Maximum seconds between keyframes. */
  readonly keyint: number;
}

export function transcodeToOptimizedMp4(inputPath: string, outputPath: string, options: TranscodeOptions): void {
  const result = spawnSync("ffmpeg", [
    "-y",
    "-i",
    inputPath,
    "-map",
    "0:v:0",
    "-r",
    String(options.fps),
    "-c:v",
    "libx264",
    "-crf",
    String(options.crf),
    "-preset",
    options.preset,
    "-g",
    String(Math.max(1, Math.round(options.keyint * options.fps))),
    "-pix_fmt",
    "yuv420p",
    "-profile:v",
    "high",
    "-movflags",
    "+faststart",
    "-an",
    outputPath,
  ]);
  if (result.status !== 0) {
    throw new Error(`ffmpeg failed transcoding the video (exit ${result.status}):\n${(result.stderr?.toString() ?? "").slice(-2000)}`);
  }
}
