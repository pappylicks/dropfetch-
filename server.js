
const express = require("express");
const helmet = require("helmet");
const morgan = require("morgan");
const path = require("path");
const fs = require("fs");
const fsp = require("fs/promises");
const crypto = require("crypto");
const dns = require("dns").promises;
const net = require("net");
const { spawn } = require("child_process");

const app = express();

const PORT = Number(process.env.PORT || 4000);
const ROOT = __dirname;

const DOWNLOAD_DIR = path.join(ROOT, "downloads");
const TEMP_DIR = path.join(ROOT, "temp");
const PUBLIC_DIR = path.join(ROOT, "public");
const COOKIES_PATH = path.join(ROOT, "cookies.txt");

const YTDLP =
  process.env.YTDLP_PATH ||
  (process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";

const MAX_CONCURRENT = 2;
const MAX_HISTORY = 50;
const MAX_DURATION = 60 * 60 * 3;
const JOB_TIMEOUT = 15 * 60 * 1000;

let activeJobs = 0;

const jobs = new Map();
const history = [];

fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
fs.mkdirSync(TEMP_DIR, { recursive: true });
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

// Store cookies only when supplied through the environment.
if (process.env.YOUTUBE_COOKIES) {
  fs.writeFileSync(
    COOKIES_PATH,
    process.env.YOUTUBE_COOKIES,
    { mode: 0o600 }
  );
}

// Security configuration
app.disable("x-powered-by");

app.use(
  helmet({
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
    crossOriginResourcePolicy: {
      policy: "same-origin"
    }
  })
);

app.use(morgan("tiny"));
app.use(express.json({ limit: "32kb" }));

app.use(
  express.static(PUBLIC_DIR, {
    extensions: ["html"]
  })
);

// Helpers

function createId() {
  return crypto.randomBytes(16).toString("hex");
}

function cleanName(value) {
  return String(value || "media")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || "media";
}

function formatYtdlpError(stderr, fallback) {
  const raw = String(stderr || "").trim();

  if (!raw) return fallback;

  if (/Unexpected response from webpage request/i.test(raw)) {
    return "The video platform returned an unexpected response. Update yt-dlp and try again.";
  }

  if (/Sign in to confirm|login required|Private video|cookies/i.test(raw)) {
    return "This video requires authentication or is private. Check your authorized cookies or try a public video.";
  }

  if (/HTTP Error 429|Too Many Requests|rate limit/i.test(raw)) {
    return "The platform is temporarily rate-limiting downloads. Please wait and try again.";
  }

  if (/Video unavailable|not available in your country|geo/i.test(raw)) {
    return "This video is unavailable or restricted in your server's region.";
  }

  if (/ffmpeg.*not found|ffmpeg.*not installed/i.test(raw)) {
    return "FFmpeg is missing. Install FFmpeg and make sure it is available in PATH.";
  }

  const lines = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);

  const errorLine =
    lines.find(line => line.startsWith("ERROR:")) ||
    lines.slice(-2).join(" ");

  return errorLine
    .replace(/^ERROR:\s*/i, "")
    .slice(0, 500) || fallback;
}

function sendError(res, status, message) {
  if (res.headersSent) return;

  res.status(status).json({
    success: false,
    error: message
  });
}

// URL validation.
// This application intentionally supports YouTube URLs only.
async function validateVideoUrl(input) {
  let url;

  try {
    url = new URL(input);
  } catch {
    throw new Error("Please enter a valid video URL.");
  }

  const allowedHosts = [
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "www.youtube-nocookie.com"
  ];

  if (
    url.protocol !== "https:" ||
    !allowedHosts.includes(url.hostname.toLowerCase())
  ) {
    throw new Error("Only supported HTTPS YouTube links are allowed.");
  }

  if (url.username || url.password || url.port) {
    throw new Error("Invalid video URL.");
  }

  const hostname = url.hostname.toLowerCase();

  const addresses = await dns.lookup(hostname, {
    all: true,
    verbatim: true
  });

  if (!addresses.length) {
    throw new Error("Could not resolve the video platform.");
  }

  for (const address of addresses) {
    const ip = address.address;
    const type = net.isIP(ip);

    // Reject private and special-use addresses.
    if (
      !type ||
      ip === "::1" ||
      ip.startsWith("127.") ||
      ip.startsWith("10.") ||
      ip.startsWith("192.168.") ||
      ip.startsWith("169.254.") ||
      ip.startsWith("fc") ||
      ip.startsWith("fd") ||
      ip.startsWith("fe80:")
    ) {
      throw new Error("The video URL resolved to a restricted address.");
    }

    if (type === 4) {
      const parts = ip.split(".").map(Number);

      if (
        parts[0] === 0 ||
        parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127 ||
        parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31 ||
        parts[0] >= 224
      ) {
        throw new Error("The video URL resolved to a restricted address.");
      }
    }
  }

  return url.toString();
}

function createJob(url, format) {
  const job = {
    id: createId(),
    url,
    format,
    status: "queued",
    progress: 0,
    title: "Processing video",
    error: null,
    filename: null,
    createdAt: Date.now()
  };

  jobs.set(job.id, job);

  return job;
}

function addHistory(job) {
  history.unshift({
    id: job.id,
    title: job.title,
    format: job.format,
    status: job.status,
    createdAt: job.createdAt
  });

  if (history.length > MAX_HISTORY) {
    history.pop();
  }
}

// Execute yt-dlp.
// Arguments are passed separately to prevent shell injection.
function executeDownload(job) {
  return new Promise((resolve, reject) => {
    const outputTemplate = path.join(
      TEMP_DIR,
      `${job.id}.%(ext)s`
    );

    const args = [
      "--no-playlist",
      "--no-warnings",
      "--newline",
      "--restrict-filenames",
      "--max-filesize", "500M",
      "--match-filter", `duration <= ${MAX_DURATION}`,
      "--ffmpeg-location", FFMPEG,
      "--progress",
      "--output", outputTemplate
    ];

    if (fs.existsSync(COOKIES_PATH)) {
      args.push("--cookies", COOKIES_PATH);
    }

    if (job.format === "mp3") {
      args.push(
        "-x",
        "--audio-format", "mp3",
        "--audio-quality", "192K"
      );
    } else {
      args.push(
        "-f", "bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b",
        "--merge-output-format", "mp4"
      );
    }

    args.push(job.url);

    const child = spawn(YTDLP, args, {
      shell: false,
      windowsHide: true
    });

    let stderr = "";
    let stdout = "";
    let settled = false;

    const timeout = setTimeout(() => {
      child.kill("SIGTERM");

      setTimeout(() => {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
      }, 3000).unref();

      finish(new Error("Download timed out. Please try again."));
    }, JOB_TIMEOUT);

    function finish(error, result) {
      if (settled) return;

      settled = true;
      clearTimeout(timeout);

      if (error) reject(error);
      else resolve(result);
    }

    child.stdout.on("data", data => {
      const text = data.toString();
      stdout += text;

      const match = text.match(
        /\[download\]\s+([\d.]+)%/
      );

      if (match) {
        job.progress = Math.min(
          99,
          Math.round(Number(match[1]))
        );
      }

      const titleMatch = text.match(
        /\[download\] Destination: (.+)/
      );

      if (titleMatch) {
        job.title = path.basename(titleMatch[1]);
      }
    });

    child.stderr.on("data", data => {
      stderr += data.toString();

      if (stderr.length > 20000) {
        stderr = stderr.slice(-20000);
      }
    });

    child.on("error", error => {
      finish(
        new Error(
          error.code === "ENOENT"
            ? "yt-dlp was not found. Install it or configure YTDLP_PATH."
            : "Unable to start the download process."
        )
      );
    });

    child.on("close", async code => {
      if (settled) return;

      if (code !== 0) {
        finish(
          new Error(
            formatYtdlpError(
              stderr || stdout,
              `Download failed with exit code ${code}.`
            )
          )
        );
        return;
      }

      try {
        const files = await fsp.readdir(TEMP_DIR);

        const candidates = files.filter(file =>
          file.startsWith(job.id + ".") &&
          !file.endsWith(".part") &&
          !file.endsWith(".ytdl")
        );

        if (!candidates.length) {
          finish(
            new Error("yt-dlp finished but no output file was found.")
          );
          return;
        }

        const filename = candidates[0];
        const filePath = path.join(TEMP_DIR, filename);

        const stat = await fsp.stat(filePath);

        if (!stat.isFile() || stat.size === 0) {
          finish(new Error("The downloaded file is empty."));
          return;
        }

        finish(null, {
          filename,
          filePath,
          size: stat.size
        });
      } catch {
        finish(new Error("Could not locate the downloaded file."));
      }
    });
  });
}

// Job processing queue
async function processJob(job) {
  if (activeJobs >= MAX_CONCURRENT) {
    job.status = "queued";
    return;
  }

  activeJobs++;

  try {
    job.status = "processing";

    const result = await executeDownload(job);

    job.status = "completed";
    job.progress = 100;
    job.filename = result.filename;
    job.filePath = result.filePath;
    job.size = result.size;

    job.title = path.basename(
      result.filename,
      path.extname(result.filename)
    );
  } catch (error) {
    job.status = "failed";
    job.error = error.message;
  } finally {
    activeJobs--;
    addHistory(job);
    processQueue();
  }
}

function processQueue() {
  if (activeJobs >= MAX_CONCURRENT) return;

  const queued = Array.from(jobs.values()).find(
    job => job.status === "queued"
  );

  if (queued) {
    processJob(queued);
  }
}

// API: Health check
app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    service: "DropFetch",
    activeJobs,
    maxConcurrent: MAX_CONCURRENT
  });
});

// API: Start download
app.post("/api/download", async (req, res) => {
  try {
    const { url, format } = req.body || {};

    if (!url) {
      return sendError(res, 400, "Please provide a video URL.");
    }

    if (!["mp4", "mp3"].includes(format)) {
      return sendError(res, 400, "Choose MP4 or MP3 format.");
    }

    if (jobs.size > 100) {
      return sendError(
        res,
        429,
        "Too many pending jobs. Please try again later."
      );
    }

    const validatedUrl = await validateVideoUrl(url);
    const job = createJob(validatedUrl, format);

    processQueue();

    res.status(202).json({
      success: true,
      message: "Download job created.",
      jobId: job.id,
      status: job.status
    });
  } catch (error) {
    sendError(res, 400, error.message);
  }
});

// API: Job status
app.get("/api/status/:id", (req, res) => {
  const job = jobs.get(req.params.id);

  if (!job) {
    return sendError(res, 404, "Download job not found.");
  }

  res.json({
    success: true,
    id: job.id,
    title: job.title,
    status: job.status,
    progress: job.progress,
    error: job.error,
    downloadUrl:
      job.status === "completed"
        ? `/api/file/${job.id}`
        : null
  });
});

// API: Download completed file
app.get("/api/file/:id", async (req, res) => {
  const job = jobs.get(req.params.id);

  if (!job) {
    return sendError(res, 404, "Download not found.");
  }

  if (job.status !== "completed" || !job.filePath) {
    return sendError(
      res,
      409,
      "Your file is not ready yet."
    );
  }

  try {
    const stat = await fsp.stat(job.filePath);

    const extension = path.extname(job.filename);
    const contentType =
      extension === ".mp3"
        ? "audio/mpeg"
        : "video/mp4";

    const downloadName =
      cleanName(job.title) + extension;

    res.setHeader("Content-Type", contentType);
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${downloadName}"`
    );
    res.setHeader("Content-Length", stat.size);
    res.setHeader("X-Content-Type-Options", "nosniff");

    const stream = fs.createReadStream(job.filePath);

    stream.on("error", error => {
      console.error("File stream error:", error.message);

      if (!res.headersSent) {
        sendError(res, 500, "Could not read the downloaded file.");
      } else {
        res.destroy(error);
      }
    });

    stream.pipe(res);
  } catch {
    sendError(res, 404, "The downloaded file no longer exists.");
  }
});

// API: Download history
app.get("/api/history", (req, res) => {
  res.json({
    success: true,
    history
  });
});

// API: Remove job
app.delete("/api/jobs/:id", async (req, res) => {
  const job = jobs.get(req.params.id);

  if (!job) {
    return sendError(res, 404, "Job not found.");
  }

  if (
    job.status === "processing" ||
    job.status === "queued"
  ) {
    return sendError(
      res,
      409,
      "Cannot delete a running or queued job."
    );
  }

  if (job.filePath) {
    await fsp.rm(job.filePath, { force: true }).catch(() => {});
  }

  jobs.delete(job.id);

  res.json({
    success: true,
    message: "Job removed."
  });
});

// Global error handler
app.use((error, req, res, next) => {
  console.error("Server error:", error);

  sendError(
    res,
    500,
    "An unexpected server error occurred."
  );
});

// Handle invalid API routes
app.use("/api", (req, res) => {
  sendError(res, 404, "API endpoint not found.");
});

// Cleanup old files periodically
async function cleanupFiles() {
  try {
    const files = await fsp.readdir(TEMP_DIR);

    for (const file of files) {
      const filePath = path.join(TEMP_DIR, file);
      const stat = await fsp.stat(filePath);

      if (Date.now() - stat.mtimeMs > 60 * 60 * 1000) {
        await fsp.rm(filePath, { force: true });
      }
    }
  } catch (error) {
    console.error("Cleanup error:", error.message);
  }
}

setInterval(cleanupFiles, 15 * 60 * 1000).unref();

// Start server
app.listen(PORT, () => {
  console.log("--------------------------------");
  console.log("DropFetch server started");
  console.log(`Port: ${PORT}`);
  console.log(`URL: http://localhost:${PORT}`);
  console.log(`yt-dlp: ${YTDLP}`);
  console.log(`FFmpeg: ${FFMPEG}`);
  console.log("--------------------------------");
});
