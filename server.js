const express = require("express");
const helmet = require("helmet");
const morgan = require("morgan");
const path = require("path");
const fs = require("fs");
const fsp = require("fs/promises");
const crypto = require("crypto");
const dns = require("dns").promises;
const { spawn } = require("child_process");

const app = express();
const PORT = Number(process.env.PORT || 4000);

const ROOT = __dirname;
const DOWNLOAD_DIR = path.join(ROOT, "downloads");
const TEMP_DIR = path.join(ROOT, "temp");
const COOKIES_PATH = path.join(ROOT, "cookies.txt");

if (process.env.YOUTUBE_COOKIES) {
  fs.writeFileSync(COOKIES_PATH, process.env.YOUTUBE_COOKIES);
}

fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
fs.mkdirSync(TEMP_DIR, { recursive: true });

app.disable("x-powered-by");
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "blob:"],
      mediaSrc: ["'self'", "blob:"],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"]
    }
  },
  crossOriginResourcePolicy: { policy: "same-origin" }
}));
app.use(morgan("tiny"));
app.use(express.json({ limit: "32kb" }));
app.use(express.static(path.join(ROOT, "public"), { extensions: ["html"] }));

const jobs = new Map();
const history = [];
const MAX_HISTORY = 50;
const MAX_CONCURRENT = 2;
let activeJobs = 0;

const YTDLP = process.env.YTDLP_PATH || (process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const DEFAULT_UA =
  process.env.YTDLP_USER_AGENT ||
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function id() {
  return crypto.randomBytes(8).toString("hex");
}

function cleanName(value) {
  return String(value || "media")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 150) || "media";
}

function formatYtdlpError(stderr, fallback) {
  const raw = String(stderr || "").trim();
  if (!raw) return fallback;

  if (/Unexpected response from webpage request/i.test(raw)) {
    return "The platform blocked or altered the page response (often caused by an outdated yt-dlp build or bot/region protection). Update yt-dlp or retry with fresh browser cookies.";
  }
  if (/Sign in to confirm|cookies|login required|Private video/i.test(raw)) {
    return "This video requires authentication or is private. Provide valid cookies or try a public link.";
  }
  if (/HTTP Error 429|Too Many Requests|rate limit/i.test(raw)) {
    return "Rate limited by the platform. Wait a moment and try again.";
  }
  if (/Video unavailable|not available in your country|geo/i.test(raw)) {
    return "This video is unavailable or restricted in your server's region.";
  }

  const lines = raw
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  const errorLine = lines.find(l => l.startsWith("ERROR:")) || lines.slice(-2).join(" ");
  return errorLine.replace(/^ERROR:\s*/i, "").replace(/;\s*
