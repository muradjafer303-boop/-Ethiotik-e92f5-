import express from "express";
import cors from "cors";
import multer from "multer";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

const app = express();
app.use(cors());

const ALLOWED_MIME_TYPES = new Set([
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "image/jpeg",
  "image/png",
  "image/webp"
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 60 * 1024 * 1024 // Faayilii tokkoof max 60MB (25GB eeguuf)
  },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_MIME_TYPES.has(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error("Gosti faayilii kun hin hayyamamu (video/photo qofa)."));
    }
  }
});

const STORJ_BUCKET = process.env.STORJ_BUCKET || "ethiotik-videos";
const STORJ_ENDPOINT = process.env.STORJ_ENDPOINT || "https://gateway.storjshare.io";
const STORJ_REGION = process.env.STORJ_REGION || "us-east-1";

const s3 = new S3Client({
  region: STORJ_REGION,
  endpoint: STORJ_ENDPOINT,
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.STORJ_ACCESS_KEY || "",
    secretAccessKey: process.env.STORJ_SECRET_KEY || ""
  }
});

app.get("/", (req, res) => {
  res.json({
    ok: true,
    service: "EthioTik Storj Media Server",
    bucket: STORJ_BUCKET,
    maxFileSizeMB: 60
  });
});

app.post("/upload", (req, res) => {
  upload.single("media")(req, res, async (multerErr) => {
    if (multerErr) {
      return res.status(400).json({
        ok: false,
        error: multerErr.message || "Faayilli seera upload hin guunne."
      });
    }

    try {
      const file = req.file;
      if (!file) {
        return res.status(400).json({ ok: false, error: "Faayilli video ykn photo hin argamne." });
      }

      const isImage = file.mimetype.startsWith("image/");
      const defaultFolder = isImage ? "photos" : "videos";
      const folder = String(req.body.folder || defaultFolder).replace(/[^a-zA-Z0-9_-]/g, "") || defaultFolder;
      const safeName = String(file.originalname || (isImage ? "ethiotik_photo.jpg" : "ethiotik_clip.mp4")).replace(/[^a-zA-Z0-9._-]/g, "_");
      const key = `${folder}/${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${safeName}`;

      await s3.send(
        new PutObjectCommand({
          Bucket: STORJ_BUCKET,
          Key: key,
          Body: file.buffer,
          ContentType: file.mimetype,
          CacheControl: "public, max-age=31536000"
        })
      );

      const encodedKey = key.split("/").map(encodeURIComponent).join("/");
      const mediaUrl = `${STORJ_ENDPOINT}/${STORJ_BUCKET}/${encodedKey}`;

      return res.json({
        ok: true,
        mediaType: isImage ? "image" : "video",
        bucket: STORJ_BUCKET,
        key,
        url: mediaUrl
      });
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: err?.message || "Storj upload dadhabe."
      });
    }
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`EthioTik Storj Media Server running on port ${PORT}`);
});
