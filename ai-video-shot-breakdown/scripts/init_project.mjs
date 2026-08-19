#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const HYPERFRAMES_VERSION = "0.8.3";

function usage() {
  return [
    "Usage:",
    "  node init_project.mjs --source <video> --project <directory> [--name <name>]",
    "",
    "Creates a minimal HyperFrames project and copies the input video to source.mp4.",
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
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected argument: ${token}`);
    }
    const key = token.slice(2);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for ${token}`);
    }
    args[key] = value;
    index += 1;
  }
  return args;
}

function run(command, commandArgs) {
  const result = spawnSync(command, commandArgs, {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} failed: ${(result.stderr || result.stdout || "unknown error").trim()}`);
  }
  return result.stdout;
}

function probeSource(source) {
  const payload = JSON.parse(run("ffprobe", [
    "-v", "error",
    "-show_entries", "format=format_name,duration:stream=codec_type,codec_name,width,height,duration",
    "-of", "json",
    source,
  ]));
  const video = payload.streams?.find((stream) => stream.codec_type === "video");
  const audio = payload.streams?.find((stream) => stream.codec_type === "audio");
  const streamDuration = Number(video?.duration);
  const formatDuration = Number(payload.format?.duration);
  const duration = Number.isFinite(streamDuration) && streamDuration > 0 ? streamDuration : formatDuration;
  const formatName = String(payload.format?.format_name || "");
  if (!video) throw new Error("The source does not contain a video stream.");
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("The source duration is invalid.");
  if (!formatName.split(",").includes("mp4")) throw new Error(`The source container is not MP4 (${formatName || "unknown"}).`);
  return {
    duration: Number(duration.toFixed(3)),
    width: Number(video.width),
    height: Number(video.height),
    codec: video.codec_name,
    container: "mp4",
    hasAudio: Boolean(audio),
  };
}

function toProjectId(value) {
  const normalized = String(value)
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  return normalized || "ai-video-shot-breakdown";
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  if (!args.source || !args.project) {
    throw new Error(`Both --source and --project are required.\n\n${usage()}`);
  }

  const source = path.resolve(args.source);
  const project = path.resolve(args.project);
  if (!fs.existsSync(source) || !fs.statSync(source).isFile()) {
    throw new Error(`Source video not found: ${source}`);
  }
  if (path.extname(source).toLowerCase() !== ".mp4") {
    throw new Error(`Source must be a real local MP4 file; got: ${source}`);
  }

  const sourceInfo = probeSource(source);
  const displayName = String(args.name || path.basename(project)).trim() || "AI Video Shot Breakdown";
  const projectId = toProjectId(displayName);
  const destination = path.join(project, "source.mp4");

  fs.mkdirSync(path.join(project, "assets", "thumbs"), { recursive: true });
  if (path.normalize(source).toLowerCase() !== path.normalize(destination).toLowerCase()) {
    fs.copyFileSync(source, destination);
  }

  writeJson(path.join(project, "hyperframes.json"), {
    $schema: "https://hyperframes.heygen.com/schema/hyperframes.json",
    registry: "https://raw.githubusercontent.com/heygen-com/hyperframes/main/registry",
    paths: {
      blocks: "compositions",
      components: "compositions/components",
      assets: "assets",
    },
    media: { autoProxy: true },
    authoringSkill: "general-video",
  });

  writeJson(path.join(project, "meta.json"), {
    id: projectId,
    name: displayName,
    createdAt: new Date().toISOString(),
    source: {
      file: "source.mp4",
      ...sourceInfo,
    },
  });

  writeJson(path.join(project, "package.json"), {
    name: projectId,
    private: true,
    type: "module",
    scripts: {
      dev: `npx --yes hyperframes@${HYPERFRAMES_VERSION} preview`,
      lint: `npx --yes hyperframes@${HYPERFRAMES_VERSION} lint`,
      check: `npx --yes hyperframes@${HYPERFRAMES_VERSION} check`,
      render: `npx --yes hyperframes@${HYPERFRAMES_VERSION} render`,
    },
  });

  console.log(JSON.stringify({
    project,
    name: displayName,
    id: projectId,
    source: destination,
    ...sourceInfo,
    next: `Create ${path.join(project, "shots.input.json")} and run build_breakdown.mjs --project ${JSON.stringify(project)}`,
  }, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
