#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const TIME_EPSILON_SECONDS = 0.000001;

function usage() {
  return [
    "Usage:",
    "  node build_breakdown.mjs --project <directory>",
    "",
    "Reads source.mp4 and shots.input.json, then builds the complete synchronized breakdown.",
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

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    ...options,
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
    "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,r_frame_rate,duration",
    "-of", "json",
    source,
  ]));
  const video = payload.streams?.find((stream) => stream.codec_type === "video");
  const audio = payload.streams?.find((stream) => stream.codec_type === "audio");
  const streamDuration = Number(video?.duration);
  const formatDuration = Number(payload.format?.duration);
  const duration = Number.isFinite(streamDuration) && streamDuration > 0 ? streamDuration : formatDuration;
  if (!video) throw new Error("source.mp4 does not contain a video stream.");
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("source.mp4 has an invalid duration.");
  return {
    duration: Number(duration.toFixed(3)),
    width: Number(video.width),
    height: Number(video.height),
    frameRate: video.r_frame_rate,
    hasAudio: Boolean(audio),
  };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read JSON ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function roundTime(value) {
  return Number(Number(value).toFixed(3));
}

function compact(value, maxChars) {
  const normalized = String(value ?? "").replace(/\s+/g, " ").trim();
  const chars = Array.from(normalized);
  return chars.length <= maxChars ? normalized : `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`;
}

function requireText(shot, keys, label, index) {
  for (const key of keys) {
    const value = shot[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  throw new Error(`Shot ${index + 1} is missing ${label} (${keys.join(" or ")}).`);
}

function validateShots(payload, sourceDuration) {
  const input = Array.isArray(payload) ? payload : payload?.shots;
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error("shots.input.json must be a non-empty array or an object with a non-empty shots array.");
  }

  const ordered = input.map((shot, index) => {
    if (!shot || typeof shot !== "object" || Array.isArray(shot)) {
      throw new Error(`Shot ${index + 1} must be an object.`);
    }
    const start = Number(shot.start ?? shot.source_start);
    const end = Number(shot.end ?? shot.source_end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      throw new Error(`Shot ${index + 1} has an invalid range: ${shot.start ?? shot.source_start}-${shot.end ?? shot.source_end}`);
    }
    return { shot, originalIndex: index, start, end };
  }).sort((left, right) => left.start - right.start);

  if (Math.abs(ordered[0].start) > TIME_EPSILON_SECONDS) {
    throw new Error(`Timeline must start at 0.000s; first shot starts at ${ordered[0].start.toFixed(3)}s.`);
  }

  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    const current = ordered[index];
    const delta = current.start - previous.end;
    if (Math.abs(delta) > TIME_EPSILON_SECONDS) {
      const kind = delta > 0 ? "gap" : "overlap";
      throw new Error(`Timeline ${kind} before shot ${index + 1}: ${previous.end.toFixed(3)}s to ${current.start.toFixed(3)}s.`);
    }
  }

  const last = ordered.at(-1);
  if (Math.abs(last.end - sourceDuration) > TIME_EPSILON_SECONDS) {
    throw new Error(`Timeline must end at the source duration ${sourceDuration.toFixed(3)}s; last shot ends at ${last.end.toFixed(3)}s.`);
  }

  const fileDigits = Math.max(3, String(ordered.length).length);
  return ordered.map(({ shot, start, end }, index) => {
    const visual = requireText(shot, ["image", "visual_description", "visual", "description"], "visual description", index);
    const shotSize = requireText(shot, ["shotSize", "shot_size", "size"], "shot size", index);
    const cameraMotion = requireText(shot, ["camera", "camera_motion", "motion"], "camera motion", index);
    const dramaticFunction = requireText(shot, ["dramaturgy", "dramatic_function", "drama", "story_function"], "dramatic function", index);
    const promptFull = requireText(shot, ["prompt_full", "prompt_cn", "prompt"], "generation prompt", index);
    const duration = end - start;
    if (duration <= 0) throw new Error(`Shot ${index + 1} has no duration.`);
    if (shot.duration !== undefined) {
      const declaredDuration = Number(shot.duration);
      if (!Number.isFinite(declaredDuration) || Math.abs(declaredDuration - duration) > TIME_EPSILON_SECONDS) {
        throw new Error(`Shot ${index + 1} duration does not equal end - start.`);
      }
    }
    const requestedThumbnailTime = shot.thumbnailTime ?? shot.thumbnail_time;
    const defaultThumbnailTime = start + Math.min(0.5, duration / 2);
    const thumbnailTime = requestedThumbnailTime === undefined ? defaultThumbnailTime : Number(requestedThumbnailTime);
    if (!Number.isFinite(thumbnailTime) || thumbnailTime < start || thumbnailTime >= end) {
      throw new Error(`Shot ${index + 1} thumbnailTime must fall inside [start, end).`);
    }

    return {
      id: index + 1,
      source_id: String(shot.source_id ?? shot.shot_id ?? shot.id ?? `S${String(index + 1).padStart(fileDigits, "0")}`),
      source_start: roundTime(start),
      source_end: roundTime(end),
      source_duration: roundTime(duration),
      start: roundTime(start),
      end: roundTime(end),
      duration: roundTime(duration),
      thumbnail_time: roundTime(thumbnailTime),
      thumbnail: `assets/thumbs/shot-${String(index + 1).padStart(fileDigits, "0")}.jpg`,
      shot_size: compact(shotSize, 18),
      camera_motion: compact(cameraMotion, 34),
      visual_description: visual,
      prompt_display: compact(shot.prompt_display || promptFull, 90),
      prompt_full: promptFull,
      dramatic_function: compact(dramaticFunction, 78),
      transition: String(shot.transition ?? "").trim(),
      confidence: String(shot.confidence ?? "manual-confirmed").trim(),
    };
  });
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function safeJson(value) {
  return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
}

function renderThumbnails(source, project, shots) {
  const outputDir = path.join(project, "assets", "thumbs");
  fs.mkdirSync(outputDir, { recursive: true });

  for (const [index, shot] of shots.entries()) {
    const time = shot.thumbnail_time;
    const output = path.join(project, shot.thumbnail);
    run("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel", "error",
      "-ss", String(time),
      "-i", source,
      "-map", "0:v:0",
      "-frames:v", "1",
      "-vf", "scale=240:135:force_original_aspect_ratio=increase,crop=240:135",
      "-q:v", "2",
      output,
    ]);
    if (!fs.existsSync(output) || fs.statSync(output).size === 0) {
      throw new Error(`Thumbnail extraction failed for shot ${index + 1}.`);
    }
  }

  const expected = new Set(shots.map((shot) => path.basename(shot.thumbnail).toLowerCase()));
  for (const name of fs.readdirSync(outputDir)) {
    if (/^shot-\d+\.jpg$/i.test(name) && !expected.has(name.toLowerCase())) {
      fs.rmSync(path.join(outputDir, name));
    }
  }
}

function buildHtml(shots, duration, compositionId, hasAudio) {
  function slotMarkup(name, extra = "") {
    const transparentPixel = "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=";
    const initialThumbnail = name === "current"
      ? shots[0].thumbnail
      : name === "previous"
        ? (shots.length > 1 ? shots.at(-1).thumbnail : `${transparentPixel}#previous`)
        : (shots.length > 1 ? shots[1].thumbnail : `${transparentPixel}#next`);
    const initialSource = ` src="${escapeHtml(initialThumbnail)}"`;
    return `<div id="slot-${name}" class="shot-slot ${name}" ${extra}><div class="slot-highlight"></div><div class="cell shot-number"><strong id="${name}-number"></strong><small id="${name}-duration"></small></div><div class="cell frame-cell"><img id="${name}-thumb"${initialSource} alt="${name}镜头代表帧" /></div><div id="${name}-size" class="cell compact-cell"></div><div id="${name}-motion" class="cell compact-cell motion-cell"></div><div id="${name}-prompt" class="cell analysis-cell"></div><div id="${name}-drama" class="cell analysis-cell drama-cell"></div>${name === "current" ? '<div class="row-progress"><div id="current-progress" class="row-progress-fill"></div></div>' : ""}</div>`;
  }

  const preload = shots.map((shot) => `<link rel="preload" as="image" href="${escapeHtml(shot.thumbnail)}" />`).join("");
  const timelineData = shots.map(({ id, start, end, duration: shotDuration, thumbnail, shot_size, camera_motion, prompt_display, dramatic_function }) => ({
    id,
    start,
    end,
    duration: shotDuration,
    thumbnail,
    shot_size,
    camera_motion,
    prompt_display,
    dramatic_function,
  }));

  const audioMarkup = hasAudio
    ? `<audio id="source-audio" class="clip" src="source.mp4" data-start="0" data-duration="${duration}" data-track-index="10" data-volume="1"></audio>`
    : "";

  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=720, height=960" />
    ${preload}
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script>
    <style>
      @font-face { font-family: "Microsoft YaHei UI"; src: local("Microsoft YaHei UI"); font-style: normal; font-weight: 100 900; }
      @font-face { font-family: "Microsoft YaHei"; src: local("Microsoft YaHei"); font-style: normal; font-weight: 100 900; }
      * { box-sizing: border-box; }
      html, body { margin: 0; width: 720px; height: 960px; overflow: hidden; background: #0b0e10; }
      body { font-family: "Microsoft YaHei UI", "Microsoft YaHei", sans-serif; color: #edf1f2; letter-spacing: 0; }
      #root { position: relative; width: 720px; height: 960px; overflow: hidden; }
      .frame-bg { position: absolute; inset: 0; background: #0b0e10; }
      .video-zone { position: absolute; inset: 0 0 auto 0; width: 720px; height: 624px; overflow: hidden; background: #050607; }
      #source-video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: center center; }
      .video-separator { position: absolute; left: 0; top: 622px; width: 720px; height: 2px; background: #343a3e; }
      .table-header { position: absolute; left: 0; top: 624px; width: 720px; height: 40px; display: grid; grid-template-columns: 78px 118px 82px 82px 180px 180px; background: #171b1e; border-bottom: 1px solid #343a3e; color: #b7bec2; font-size: 15px; font-weight: 700; line-height: 40px; text-align: center; }
      .table-header > div { height: 40px; border-right: 1px solid #30363b; white-space: nowrap; }
      .table-header > div:last-child { border-right: 0; }
      .table-viewport { position: absolute; left: 0; top: 664px; width: 720px; height: 296px; overflow: hidden; background: #0b0e10; }
      #slot-stack { position: absolute; left: 0; top: 0; width: 720px; height: 296px; will-change: transform; }
      .shot-slot { position: absolute; left: 0; width: 720px; height: 190px; display: grid; grid-template-columns: 78px 118px 82px 82px 180px 180px; background: #0d1012; border-bottom: 1px solid #30363b; overflow: hidden; }
      .shot-slot.previous { top: -172px; opacity: 0.5; }
      .shot-slot.current { top: 18px; opacity: 1; }
      .shot-slot.next { top: 208px; opacity: 0.5; }
      .slot-highlight { position: absolute; inset: 0; z-index: 0; background: #21455a; opacity: 0; }
      .current .slot-highlight { opacity: 1; }
      .cell { position: relative; z-index: 2; min-width: 0; height: 190px; padding: 11px 8px; border-right: 1px solid #30363b; overflow: hidden; color: #f2f5f6; }
      .shot-number { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 7px; font-variant-numeric: tabular-nums; }
      .shot-number strong { font-size: 18px; line-height: 1; font-weight: 700; }
      .shot-number small { font-size: 11px; line-height: 1; color: #d6dde0; font-weight: 400; }
      .frame-cell { display: flex; align-items: center; justify-content: center; padding: 9px; }
      .frame-cell img { display: block; width: 100px; height: 56px; object-fit: cover; border: 1px solid #71808a; }
      .compact-cell { display: flex; align-items: center; justify-content: center; text-align: center; font-size: 14px; line-height: 1.46; font-weight: 700; word-break: break-all; }
      .motion-cell { color: #eef6fa; }
      .analysis-cell { display: flex; align-items: flex-start; justify-content: flex-start; font-size: 13.2px; line-height: 1.48; font-weight: 400; word-break: break-all; color: #f0f3f4; }
      .drama-cell { color: #f4f5f5; border-right: 0; }
      .row-progress { position: absolute; z-index: 3; left: 0; bottom: 0; width: 720px; height: 3px; background: rgba(255,255,255,0.08); overflow: hidden; }
      .row-progress-fill { display: block; width: 100%; height: 100%; background: #67c2ec; transform: scaleX(0); transform-origin: left center; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="${escapeHtml(compositionId)}" data-start="0" data-duration="${duration}" data-width="720" data-height="960">
      <div class="frame-bg"></div>
      <div class="video-zone"><video id="source-video" class="clip" src="source.mp4" muted playsinline data-start="0" data-duration="${duration}" data-track-index="0"></video></div>
      <div class="video-separator"></div>
      <div class="table-header"><div>镜号</div><div>画面</div><div>景别</div><div>运镜</div><div>提示词拆解</div><div>剧作分析</div></div>
      <div class="table-viewport"><div id="slot-stack">${slotMarkup("previous", 'data-layout-ignore="true"')}${slotMarkup("current")}${slotMarkup("next", 'data-layout-ignore="true"')}</div></div>
      ${audioMarkup}
    </div>
    <script>
      window.__timelines = window.__timelines || {};
      const SHOTS = ${safeJson(timelineData)};

      function fillSlot(name, shot) {
        const visible = Boolean(shot);
        const slot = document.getElementById(\`slot-\${name}\`);
        slot.style.opacity = visible ? (name === "current" ? "1" : "0.5") : "0";
        if (!visible) return;
        document.getElementById(\`\${name}-number\`).textContent = String(shot.id).padStart(2, "0");
        document.getElementById(\`\${name}-duration\`).textContent = \`\${shot.duration.toFixed(1)}s\`;
        const image = document.getElementById(\`\${name}-thumb\`);
        image.src = shot.thumbnail;
        image.alt = \`镜头\${shot.id}代表帧\`;
        document.getElementById(\`\${name}-size\`).textContent = shot.shot_size;
        document.getElementById(\`\${name}-motion\`).textContent = shot.camera_motion;
        document.getElementById(\`\${name}-prompt\`).textContent = shot.prompt_display;
        document.getElementById(\`\${name}-drama\`).textContent = shot.dramatic_function;
      }

      function showIndex(index) {
        fillSlot("previous", SHOTS[index - 1]);
        fillSlot("current", SHOTS[index]);
        fillSlot("next", SHOTS[index + 1]);
      }

      function findShotIndex(time) {
        let low = 0;
        let high = SHOTS.length - 1;
        while (low <= high) {
          const middle = Math.floor((low + high) / 2);
          const shot = SHOTS[middle];
          if (time < shot.start) high = middle - 1;
          else if (time >= shot.end) low = middle + 1;
          else return middle;
        }
        return Math.min(SHOTS.length - 1, Math.max(0, low));
      }

      showIndex(0);
      let lastIndex = 0;
      const driver = { time: 0 };
      const tl = gsap.timeline({ paused: true });
      tl.to(driver, {
        time: ${duration},
        duration: ${duration},
        ease: "none",
        onUpdate: () => {
          const index = findShotIndex(driver.time + 0.000001);
          if (index !== lastIndex) {
            showIndex(index);
            lastIndex = index;
          }
        },
      }, 0);

      SHOTS.forEach((shot, index) => {
        tl.fromTo("#slot-stack", { y: index === 0 ? 0 : 34 }, { y: 0, duration: index === 0 ? 0 : 0.16, ease: "power2.out", immediateRender: false }, shot.start);
        tl.fromTo("#current-progress", { scaleX: 0 }, { scaleX: 1, duration: shot.duration, ease: "none", immediateRender: false }, shot.start);
      });

      window.__timelines[${safeJson(compositionId)}] = tl;
    </script>
  </body>
</html>
`;
}

function buildBrief(name, duration, shotCount, hasAudio) {
  return `---
workflow: general-video
flow: automation
storyboard: no
message: "完整播放原片并同步生成逐镜镜头语言、提示词和剧作拆解"
destination: douyin
aspect: 720x960
language: zh-CN
audience: "学习AI短片镜头语言、运镜和提示词写法的创作者"
length: ${duration}s
angle: "上方完整播放原片，下方按真实镜头时间同步滚动六列拆镜表格"
---

## Intent

项目“${name}”完整保留${duration}秒原片，不截取、不加速。${shotCount}个镜头按各自真实起止时间显示，当前行的停留时长严格等于对应镜头时长。

## Assets

- \`source.mp4\`：完整原片${hasAudio ? "和原声音轨" : "；源文件没有音轨"}。
- \`shots.json\`：${shotCount}条已校验镜头数据与完整提示词。
- \`assets/thumbs/\`：逐镜代表帧缩略图。

## Layout

- 画布为720x960。
- 上方连续播放原片；下方固定六列表头：镜号、画面、景别、运镜、提示词拆解、剧作分析。
- 当前镜头使用蓝灰色高亮和真实时长进度线。
- 不增加蒙太奇、倍速、片头、口播、广告或关注引导。
`;
}

function buildStoryboard(duration) {
  return `# Shot Breakdown

## Frame 1

- status: complete
- src: index.html
- duration: ${duration}s
- motion: dynamic-content-sequencing + stat-bars-and-fills
- beat: 原片从0秒完整连续播放至结尾；每到真实镜头边界，表格通过时间二分查找同步定位，高亮行按该镜头实际时长填充进度。
`;
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  if (!args.project) throw new Error(`--project is required.\n\n${usage()}`);

  const project = path.resolve(args.project);
  const source = path.join(project, "source.mp4");
  const inputFile = path.join(project, "shots.input.json");
  if (!fs.existsSync(source)) throw new Error(`Missing source video: ${source}`);
  if (!fs.existsSync(inputFile)) throw new Error(`Missing shot analysis: ${inputFile}`);

  const sourceInfo = probeSource(source);
  const shots = validateShots(readJson(inputFile), sourceInfo.duration);
  const metaFile = path.join(project, "meta.json");
  const meta = fs.existsSync(metaFile) ? readJson(metaFile) : {};
  const compositionId = String(meta.id || "ai-video-shot-breakdown");
  const displayName = String(meta.name || path.basename(project));

  fs.mkdirSync(path.join(project, "assets", "thumbs"), { recursive: true });
  writeJson(path.join(project, "shots.json"), shots);
  renderThumbnails(source, project, shots);
  fs.writeFileSync(path.join(project, "index.html"), buildHtml(shots, sourceInfo.duration, compositionId, sourceInfo.hasAudio), "utf8");
  writeJson(path.join(project, "index.motion.json"), {
    duration: sourceInfo.duration,
    assertions: [
      { kind: "appearsBy", selector: "#source-video", bySec: 0.1 },
      { kind: "appearsBy", selector: "#slot-current", bySec: 0.1 },
    ],
  });
  fs.writeFileSync(path.join(project, "BRIEF.md"), buildBrief(displayName, sourceInfo.duration, shots.length, sourceInfo.hasAudio), "utf8");
  fs.writeFileSync(path.join(project, "STORYBOARD.md"), buildStoryboard(sourceInfo.duration), "utf8");

  console.log(JSON.stringify({
    project,
    source: { file: source, ...sourceInfo },
    shots: shots.length,
    duration: sourceInfo.duration,
    thumbnails: shots.length,
    completeSourcePlayback: true,
    fixedSegmentDuration: false,
    files: ["shots.json", "index.html", "index.motion.json", "BRIEF.md", "STORYBOARD.md"],
  }, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
