#!/usr/bin/env node
import { Command } from "commander";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { probeDurationSeconds, requireFfmpeg } from "./ffmpegBinary.js";
import { extractKlvTrack, assertNonEmpty } from "./extractKlv.js";
import { decodeSt0601Packets } from "./klv.js";
import { buildTelemetryRows, collapseHeldPosition, findAllEmptyColumns, smoothAngles } from "./telemetry.js";
import { writeTelemetryCsv } from "./csv.js";
import { transcodeToOptimizedMp4 } from "./transcode.js";
import { writeManifest } from "./manifest.js";

const VIDEO_FILENAME = "video.mp4";
const TELEMETRY_FILENAME = "telemetry.csv";
const MANIFEST_FILENAME = "video.json";
/** A video/telemetry length difference above this is worth saying out loud; below it is rounding and padding. */
const DURATION_MISMATCH_SECONDS = 2;

const program = new Command();

program
  .name("videodrapingtool")
  .description(
    "Converts STANAG 4609 / MISB ST 0601 KLV drone footage into a video.json + telemetry.csv + " +
      "size-optimized mp4 — the three assets a video-panorama app loads for one flight.",
  )
  .argument("<input-video>", "path to the source video (an MPEG-TS file with an embedded KLV data track)")
  .requiredOption("-o, --output <dir>", "output directory — created if it doesn't exist")
  .option("--variant <name>", "the video.json \"variant\" field", "stanag-4609")
  .option(
    "--video-start <iso>",
    "the video.json \"videoStartUtc\" field — the UTC instant of video t=0. Defaults to the first " +
      "telemetry sample's own instant, which assumes the video begins where the telemetry does; override " +
      "when it does not (the KLV track carries no presentation timestamps, so this cannot be measured)",
  )
  .option("--crf <n>", "ffmpeg -crf for the re-encode (lower = higher quality, larger file)", "28")
  .option("--preset <name>", "ffmpeg -preset for the re-encode (slower = smaller file at the same -crf)", "slow")
  .option(
    "--fps <n>",
    "frame rate for the re-encode — most source drone footage is 60fps, which buys nothing for slowly-panning aerial footage viewed as a map texture",
    "30",
  )
  .option(
    "--keyint <seconds>",
    "maximum seconds between keyframes — shorter makes seeking in the video faster, at a cost in file size (+2-5% at 4s, +5-13% at 2s, +14-29% at 1s)",
    "4",
  )
  .option(
    "--smooth-angles <ms>",
    "smooths yaw/pitch to remove sensor-update artifacts (\"beating\") — raise if beating persists, set to 0 to disable",
    "120",
  )
  .option(
    "--no-collapse-held-position",
    "keep one row per decoded packet even when position hasn't changed (disables the fix for a freeze-then-teleport artifact, for comparison/debugging)",
  )
  .addHelpText(
    "after",
    "\nExamples:\n" +
      "  $ videodrapingtool samples/day-flight.mpg -o out/day-flight\n" +
      "  $ videodrapingtool samples/internal.ts -o out/internal --keyint 2           # faster seeking, ~5-13% larger video\n" +
      "  $ videodrapingtool samples/internal.ts -o out/internal --smooth-angles 200   # stronger smoothing if beating persists\n" +
      "  $ videodrapingtool samples/internal.ts -o out/internal --smooth-angles 0     # disable, compare against raw values\n" +
      "  $ videodrapingtool samples/internal.ts -o out/internal --no-collapse-held-position   # keep raw per-packet position rows\n\n" +
      `Produces, in the given output directory:\n  ${VIDEO_FILENAME}        size-optimized re-encode of the source video\n` +
      `  ${TELEMETRY_FILENAME}    one row per decoded KLV packet: unixMs,lon,lat,height,yaw,pitch,roll,fovX,fovY,targetLon,targetLat,targetElevation\n` +
      `  ${MANIFEST_FILENAME}       manifest pointing at the two files above\n`,
  )
  .action((inputVideo: string, opts) => {
    run(inputVideo, opts).catch((e) => {
      console.error(`\nError: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    });
  });

async function run(
  inputVideoArg: string,
  opts: {
    output: string;
    variant: string;
    videoStart?: string;
    crf: string;
    preset: string;
    fps: string;
    keyint: string;
    smoothAngles: string;
    collapseHeldPosition: boolean;
  },
): Promise<void> {
  const keyintSeconds = Number(opts.keyint);
  if (!Number.isFinite(keyintSeconds) || keyintSeconds <= 0) {
    throw new Error(`--keyint must be a number of seconds greater than 0 (got "${opts.keyint}").`);
  }

  const inputVideo = resolve(inputVideoArg);
  const outputDir = resolve(opts.output);
  mkdirSync(outputDir, { recursive: true });

  console.log("Checking for ffmpeg...");
  requireFfmpeg();

  const tempDir = mkdtempSync(join(tmpdir(), "videodrapingtool-"));
  try {
    console.log("Extracting KLV metadata track...");
    const klvPath = join(tempDir, "klv.bin");
    extractKlvTrack(inputVideo, klvPath);
    const klvBytes = readFileSync(klvPath);
    assertNonEmpty(inputVideo, klvBytes);

    console.log("Decoding ST 0601 packets...");
    const packets = decodeSt0601Packets(klvBytes);
    if (packets.length === 0) {
      throw new Error(
        `Extracted a KLV track from "${inputVideo}" but decoded zero ST 0601 packets from it — ` +
          "is this really MISB ST 0601 telemetry, or a different KLV standard?",
      );
    }

    const rows = buildTelemetryRows(packets);
    const skippedCount = packets.length - rows.length;
    const emptyColumns = findAllEmptyColumns(rows);

    const smoothWindowMs = Number(opts.smoothAngles);
    const { rows: smoothedRows, windowSamples, nominalSpacingMs } = smoothAngles(rows, smoothWindowMs);

    const { rows: finalRows, droppedCount: heldPositionCount } = opts.collapseHeldPosition
      ? collapseHeldPosition(smoothedRows)
      : { rows: smoothedRows, droppedCount: 0 };

    console.log("Writing telemetry.csv...");
    writeTelemetryCsv(join(outputDir, TELEMETRY_FILENAME), finalRows);

    console.log(`Transcoding video (crf=${opts.crf}, preset=${opts.preset}, fps=${opts.fps}, keyint=${keyintSeconds}s)...`);
    transcodeToOptimizedMp4(inputVideo, join(outputDir, VIDEO_FILENAME), {
      crf: Number(opts.crf),
      preset: opts.preset,
      fps: Number(opts.fps),
      keyint: keyintSeconds,
    });

    console.log("Writing video.json...");
    // Defaults to the first sample's own instant — the same "the video starts where the telemetry starts"
    // assumption the relative timestamps used to bake into every row, now stated once where it can be
    // corrected without regenerating anything.
    const videoStartUtc = opts.videoStart ?? new Date(finalRows[0]!.unixMs).toISOString();
    writeManifest(join(outputDir, MANIFEST_FILENAME), {
      variant: opts.variant,
      videoFilename: VIDEO_FILENAME,
      telemetryFilename: TELEMETRY_FILENAME,
      videoStartUtc,
    });

    const videoSize = statSync(join(outputDir, VIDEO_FILENAME)).size;
    const spanMs = finalRows.length > 1 ? finalRows.at(-1)!.unixMs - finalRows[0]!.unixMs : 0;
    console.log(`\nDone. ${finalRows.length} telemetry samples decoded, spanning ${spanMs / 1000}s.`);
    console.log(`  ${new Date(finalRows[0]!.unixMs).toISOString()} -> ${new Date(finalRows.at(-1)!.unixMs).toISOString()}`);
    console.log(`  videoStartUtc: ${videoStartUtc}${opts.videoStart ? " (from --video-start)" : " (assumed: first sample)"}`);
    console.log(`  ${VIDEO_FILENAME}: ${(videoSize / 1024 / 1024).toFixed(1)} MB`);
    if (!opts.videoStart) {
      console.log(
        "  Warning: videoStartUtc is an assumption, not a measurement — the KLV track carries no presentation timestamps, so " +
          "where the video starts on the telemetry's clock cannot be read from the file. It decides how this video lines up with " +
          "others on a shared map clock; pass --video-start <iso> if you know it.",
      );
    }
    const videoSeconds = probeDurationSeconds(join(outputDir, VIDEO_FILENAME));
    const telemetrySeconds = spanMs / 1000;
    if (videoSeconds !== undefined && Math.abs(videoSeconds - telemetrySeconds) > DURATION_MISMATCH_SECONDS) {
      const longer = videoSeconds > telemetrySeconds ? "video is longer" : "telemetry is longer";
      console.log(
        `  Warning: video is ${videoSeconds.toFixed(1)} s but telemetry spans ${telemetrySeconds.toFixed(1)} s (${longer} by ` +
          `${Math.abs(videoSeconds - telemetrySeconds).toFixed(1)} s). A trimmed video, or a sensor clock running at a different rate than the video, ` +
          "would look like this; check the alignment in the viewer.",
      );
    }
    if (skippedCount > 0) {
      console.log(`  Skipped ${skippedCount} non-positional packet(s) (no Sensor Latitude/Longitude) sharing a timestamp with a real sample.`);
    }
    if (smoothWindowMs > 0) {
      console.log(`  Smoothed yaw/pitch: window=${smoothWindowMs}ms (~${windowSamples} samples at this file's ~${nominalSpacingMs.toFixed(1)}ms spacing).`);
    } else {
      console.log(`  Yaw/pitch smoothing disabled (--smooth-angles 0).`);
    }
    if (heldPositionCount > 0) {
      const avgSpacingMs = finalRows.length > 1 ? spanMs / finalRows.length : 0;
      console.log(`  Collapsed ${heldPositionCount} held-position packet(s) into their real update boundaries (~${avgSpacingMs.toFixed(0)}ms avg spacing).`);
    } else if (!opts.collapseHeldPosition) {
      console.log(`  Held-position collapsing disabled (--no-collapse-held-position).`);
    }
    if (emptyColumns.length > 0) {
      console.log(`  Note: these columns were empty across every packet: ${emptyColumns.join(", ")}`);
    }
    console.log(`Output: ${outputDir}`);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

program.parseAsync(process.argv);
