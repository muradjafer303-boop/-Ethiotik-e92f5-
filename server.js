import express from "express";
import cors from "cors";
import multer from "multer";
import fs from "fs";
import path from "path";
import os from "os";
import { execFile } from "child_process";
import { promisify } from "util";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

const execFileAsync = promisify(execFile);
const app = express();
app.use(cors());

const STORJ_BUCKET = process.env.STORJ_BUCKET || "ethiotik-videos";
const STORJ_ENDPOINT = process.env.STORJ_ENDPOINT || "https://gateway.storjshare.io";
const STORJ_REGION = process.env.STORJ_REGION || "us-east-1";

const hasStorjCreds = Boolean(
  process.env.STORJ_ACCESS_KEY && process.env.STORJ_SECRET_KEY
);

const s3 = new S3Client({
  region: STORJ_REGION,
  endpoint: STORJ_ENDPOINT,
  forcePathStyle: true,
  credentials: hasStorjCreds
    ? {
        accessKeyId: process.env.STORJ_ACCESS_KEY,
        secretAccessKey: process.env.STORJ_SECRET_KEY
      }
    : undefined
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 80 * 1024 * 1024 }
});

function pickFile(files, names) {
  for (const name of names) {
    const found = files?.[name]?.[0];
    if (found) return found;
  }
  return null;
}

function buildKey(folder, ext) {
  return `${folder}/${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
}

async function putBufferToStorj(buffer, mimeType, folder, ext) {
  if (!hasStorjCreds) {
    throw new Error("Storj credentials are not configured yet");
  }
  const key = buildKey(folder, ext);
  await s3.send(new PutObjectCommand({
    Bucket: STORJ_BUCKET,
    Key: key,
    Body: buffer,
    ContentType: mimeType,
    CacheControl: "public, max-age=31536000"
  }));
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  return { key, url: `${STORJ_ENDPOINT}/${STORJ_BUCKET}/${encodedKey}` };
}

async function hasAudioStream(filePath) {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_type", "-of", "csv=p=0", filePath],
      { timeout: 15000 }
    );
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

app.get("/", (req, res) => {
  res.json({ ok: true, service: "EthioTik Storj + FFmpeg Server", storjConfigured: hasStorjCreds });
});

app.get("/ffmpeg-check", async (req, res) => {
  try {
    const { stdout } = await execFileAsync("ffmpeg", ["-version"], { timeout: 10000 });
    res.json({ ok: true, ffmpeg: stdout.split("\n")[0] });
  } catch (e) {
    res.status(500).json({ ok: false, error: e?.message || "ffmpeg not found" });
  }
});

app.post("/upload", (req, res) => {
  upload.fields([
    { name: "media", maxCount: 1 },
    { name: "video", maxCount: 1 },
    { name: "file", maxCount: 6 },
    { name: "audio", maxCount: 1 }
  ])(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ethiotik-"));
    try {
      const files = req.files || {};
      const audioFile = pickFile(files, ["audio"]);
      const mediaFile = pickFile(files, ["media", "video"]);
      const photoList = (files.file || []).filter((f) => f.mimetype?.startsWith("image/"));

      if (photoList.length > 1) {
        const uploaded = [];
        for (const p of photoList) {
          const ext = p.mimetype === "image/png" ? "png" : "jpg";
          const out = await putBufferToStorj(p.buffer, p.mimetype, "photos", ext);
          uploaded.push(out.url);
        }
        return res.json({ ok: true, mediaType: "photos", urls: uploaded });
      }

      const singleMedia = mediaFile || photoList[0];
      if (!singleMedia) {
        return res.status(400).json({ ok: false, error: "No media file provided" });
      }

      if (singleMedia.mimetype?.startsWith("image/")) {
        const ext = singleMedia.mimetype === "image/png" ? "png" : "jpg";
        const out = await putBufferToStorj(singleMedia.buffer, singleMedia.mimetype, "photos", ext);
        return res.json({ ok: true, mediaType: "image", url: out.url, key: out.key });
      }

      const inExt = singleMedia.mimetype?.includes("webm") ? "webm" : "mp4";
      const inPath = path.join(tmpDir, `input.${inExt}`);
      const outPath = path.join(tmpDir, "output.mp4");
      fs.writeFileSync(inPath, singleMedia.buffer);

      const trimStart = Math.max(0, Number(req.body?.trimStart) || 0);
      const trimEnd = Number(req.body?.trimEnd) || 0;
      const muteOriginal = ["true", "1", "yes"].includes(String(req.body?.muteOriginal ?? "").toLowerCase());

      const videoHasAudio = await hasAudioStream(inPath);
      const args = ["-y"];

      if (trimStart > 0) args.push("-ss", String(trimStart));
      args.push("-i", inPath);

      let hasAudioFile = false;
      if (audioFile) {
        const aExt = audioFile.mimetype?.includes("wav") ? "wav" : "mp3";
        const audioPath = path.join(tmpDir, `audio.${aExt}`);
        fs.writeFileSync(audioPath, audioFile.buffer);
        args.push("-i", audioPath);
        hasAudioFile = true;
      }

      if (trimEnd > trimStart) {
        args.push("-t", String(trimEnd - trimStart));
      }

      args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p");

      if (hasAudioFile && muteOriginal) {
        args.push("-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-shortest");
      } else if (hasAudioFile && videoHasAudio) {
        args.push(
          "-filter_complex",
          "[0:a][1:a]amix=inputs=2:duration=first:dropout_transition=2[aout]",
          "-map",
          "0:v:0",
          "-map",
          "[aout]",
          "-c:a",
          "aac"
        );
      } else if (hasAudioFile) {
        args.push("-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-shortest");
      } else if (muteOriginal || !videoHasAudio) {
        args.push("-an");
      } else {
        args.push("-c:a", "aac");
      }

      args.push("-movflags", "+faststart", outPath);

      await execFileAsync("ffmpeg", args, { timeout: 120000 });
      const outBuffer = fs.readFileSync(outPath);
      const out = await putBufferToStorj(outBuffer, "video/mp4", "videos", "mp4");

      return res.json({ ok: true, mediaType: "video", url: out.url, key: out.key });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e?.message || "Processing failed" });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`EthioTik Storj + FFmpeg Server running on port ${PORT}`);
});
