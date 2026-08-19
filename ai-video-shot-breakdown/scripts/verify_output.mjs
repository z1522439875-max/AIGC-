#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

function usage() {
  return [
    "Usage:",
    "  node verify_output.mjs --input <rendered.mp4> [--project <directory> | --source <source.mp4>]",
    "",
    "Validates 720x960, 30 fps, H.264, AAC, duration, and frame count.",
  ].join("\n");
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--help" || token === "-h") {
      args.help = true;
      continue;
    }
    if (!token.startsWith("--")) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${token}`);
    args[key] = value;
    index += 1;
  }
  return args;
}

function probe(file, countFrames = false) {
  const args = ["-v", "error"];
  if (countFrames) args.push("-count_frames");
  args.push(
    "-show_entries",
    "format=duration,size:stream=index,codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,nb_frames,nb_read_frames,duration,channels,sample_rate",
    "-of", "json",
    file,
  );
  const result = spawnSync("ffprobe", args, {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`ffprobe failed for ${file}: ${(result.stderr || result.stdout || "unknown error").trim()}`);
  }
  return JSON.parse(result.stdout);
}

function rational(value) {
  const [numerator, denominator = "1"] = String(value || "0/1").split("/").map(Number);
  return denominator ? numerator / denominator : 0;
}

function numericFrameCount(stream) {
  for (const value of [stream.nb_read_frames, stream.nb_frames]) {
    const count = Number(value);
    if (Number.isFinite(count) && count > 0) return count;
  }
  return 0;
}

function mediaDuration(payload) {
  const video = payload.streams?.find((stream) => stream.codec_type === "video");
  const streamDuration = Number(video?.duration);
  const formatDuration = Number(payload.format?.duration);
  return Number.isFinite(streamDuration) && streamDuration > 0 ? streamDuration : formatDuration;
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  if (!args.input) throw new Error(`--input is required.\n\n${usage()}`);
  if (args.project && args.source) throw new Error("Use either --project or --source, not both.");

  const input = path.resolve(args.input);
  if (!fs.existsSync(input) || !fs.statSync(input).isFile()) {
    throw new Error(`Rendered MP4 not found: ${input}`);
  }
  if (path.extname(input).toLowerCase() !== ".mp4") {
    throw new Error(`Rendered output must be an MP4 file: ${input}`);
  }

  const expectedSource = args.source
    ? path.resolve(args.source)
    : args.project
      ? path.join(path.resolve(args.project), "source.mp4")
      : null;
  if (expectedSource && (!fs.existsSync(expectedSource) || !fs.statSync(expectedSource).isFile())) {
    throw new Error(`Expected source video not found: ${expectedSource}`);
  }

  const outputProbe = probe(input, true);
  const sourceProbe = expectedSource ? probe(expectedSource, false) : null;
  const video = outputProbe.streams?.find((stream) => stream.codec_type === "video");
  const audio = outputProbe.streams?.find((stream) => stream.codec_type === "audio");
  const sourceAudio = sourceProbe?.streams?.find((stream) => stream.codec_type === "audio");
  const duration = mediaDuration(outputProbe);
  const expectedDuration = sourceProbe ? mediaDuration(sourceProbe) : duration;
  const fps = video ? rational(video.avg_frame_rate || video.r_frame_rate) : 0;
  const frameCount = video ? numericFrameCount(video) : 0;
  const expectedFrames = Number.isFinite(expectedDuration) ? Math.round(expectedDuration * 30) : 0;
  const errors = [];

  if (!video) errors.push("missing video stream");
  if (sourceProbe && sourceAudio && !audio) errors.push("source has audio but output is missing the audio stream");
  if (sourceProbe && !sourceAudio && audio) errors.push("source has no audio but output contains an unexpected audio stream");
  if (video && (Number(video.width) !== 720 || Number(video.height) !== 960)) {
    errors.push(`expected 720x960, got ${video.width}x${video.height}`);
  }
  if (video && String(video.codec_name).toLowerCase() !== "h264") {
    errors.push(`expected H.264 video, got ${video.codec_name || "unknown"}`);
  }
  if (audio && String(audio.codec_name).toLowerCase() !== "aac") {
    errors.push(`expected AAC audio, got ${audio.codec_name || "unknown"}`);
  }
  if (!Number.isFinite(fps) || Math.abs(fps - 30) > 0.01) {
    errors.push(`expected 30 fps, got ${Number.isFinite(fps) ? fps : "unknown"}`);
  }
  if (!Number.isFinite(duration) || duration <= 0) {
    errors.push("invalid output duration");
  }
  if (Number.isFinite(duration) && Number.isFinite(expectedDuration) && Math.abs(duration - expectedDuration) > 0.08) {
    errors.push(`duration differs from source: expected ${expectedDuration.toFixed(3)}s, got ${duration.toFixed(3)}s`);
  }
  if (!frameCount) {
    errors.push("ffprobe could not count output frames");
  } else if (expectedFrames && Math.abs(frameCount - expectedFrames) > 1) {
    errors.push(`frame count differs from expected: expected ${expectedFrames}, got ${frameCount}`);
  }

  const report = {
    ok: errors.length === 0,
    input,
    expectedSource,
    video: video ? {
      codec: video.codec_name,
      width: Number(video.width),
      height: Number(video.height),
      fps: Number(fps.toFixed(3)),
      frames: frameCount,
    } : null,
    audio: audio ? {
      codec: audio.codec_name,
      channels: Number(audio.channels),
      sampleRate: Number(audio.sample_rate),
    } : null,
    duration: Number.isFinite(duration) ? Number(duration.toFixed(3)) : null,
    expectedDuration: Number.isFinite(expectedDuration) ? Number(expectedDuration.toFixed(3)) : null,
    expectedFrames: expectedFrames || null,
    fileSize: Number(outputProbe.format?.size || fs.statSync(input).size),
    errors,
  };

  console.log(JSON.stringify(report, null, 2));
  if (errors.length > 0) process.exit(1);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
