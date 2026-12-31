import "dotenv/config";
import express from "express";
import multer from "multer";
import cors from "cors";
import { nanoid } from "nanoid";
import { mkdirSync, createReadStream, rm, statfsSync } from 'node:fs';
import path from "path"
import { create, globSource } from 'kubo-rpc-client'
import { randomUUID } from 'node:crypto';

const pin = process.env.PIN || false;
// Keep every upload for this many days, so the garbage collector can't remove it before it is pinned elsewhere.
const pinDays = Number(process.env.PIN_DAYS) || 0;
// Above this total the oldest uploads are released early, except those of the last hour.
const pinMaxBytes = (Number(process.env.PIN_MAX_GB) || 20) * 1e9;
const port = process.env.PORT || 4444;
const app = express();

app.use(cors());

// Reject any path segment that is empty, `.`, or `..` to prevent traversal.
const sanitizeUploadPath = (p) =>
  p.replace(/\\/g, '/')
   .split('/')
   .filter(part => part !== '' && part !== '.' && part !== '..')
   .join('/');

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    let path = './data/' + req.dest + '/';
    file.path = path;
    try {
      mkdirSync(path, { recursive: true });
      cb(null, path);
    } catch (err) {
      cb(err);
    }
  },
  filename: function (req, file, cb) {
    const safeName = sanitizeUploadPath(file.originalname);
    if (!safeName) {
      return cb(new Error('Invalid filename'));
    }
    const parsed = path.parse(safeName);
    const dest = './data/' + req.dest + '/' + parsed.dir;
    try {
      mkdirSync(dest, { recursive: true });
      cb(null, safeName);
    } catch (err) {
      cb(err);
    }
  }
})

const upload = multer({
  storage,
  preservePath: true,
  limits: {
    fileSize: Number(process.env.FILE_SIZE_LIMIT) || 100000000, // 100MB, ignored unless it is a number
  },
});

const handle_error = (res, req, error, status = 500) => {
  const id = nanoid();
  console.error(`ERROR from ${req.hostname}@${req.ip} | ${id} -> ${error}`);
  if (res.headersSent) return;
  res.status(status).type('text').send(`${id} | ${error}`);
};

const kuboClient = await create({
  host: process.env.IPFS_SERVER || '127.0.0.1',
  port: 5001,
  protocol: 'http',
})

const HOUR = 60 * 60 * 1000;

// The pin name holds the upload time and size, which releaseOldPins needs. Uploading a file again renews its pin.
const pinOptions = (bytes) => (pinDays > 0 ? { pin: true, 'pin-name': `upload-${Date.now()}-${bytes}` } : { pin });

const releaseOldPins = async () => {
  const uploads = [];
  for await (const { cid, name } of kuboClient.pin.ls({ type: 'recursive', names: true })) {
    const match = /^upload-(\d+)-(\d+)$/.exec(name ?? '');
    if (match) uploads.push({ cid, time: Number(match[1]), bytes: Number(match[2]) });
  }
  uploads.sort((a, b) => b.time - a.time);

  let total = 0;
  let released = 0;
  for (const { cid, time, bytes } of uploads) {
    const age = Date.now() - time;
    total += bytes;
    if (age > pinDays * 24 * HOUR || (total > pinMaxBytes && age > HOUR)) {
      await kuboClient.pin.rm(cid);
      released++;
    }
  }
  console.log(`upload pins: ${uploads.length - released} kept, ${released} released`);
};

if (pinDays > 0) {
  const run = () => releaseOldPins().catch((err) => console.error(`ERROR releasing old pins: ${err}`));
  run();
  setInterval(run, HOUR);
}

mkdirSync('./data', { recursive: true });
const minFreeBytes = (Number(process.env.MIN_FREE_GB) || 10) * 1e9;

const preuploadMiddleware = (req, res, next) => {
  const { bavail, bsize } = statfsSync('./data');
  if (bavail * bsize - (Number(req.headers['content-length']) || 0) < minFreeBytes) {
    return handle_error(res, req, 'Not enough disk space.', 507);
  }
  req.dest = randomUUID();
  // Also runs for failed and aborted uploads
  res.on('close', () => rm('./data/' + req.dest, { recursive: true, force: true }, () => {}));
  next();
};

app.post("/single", preuploadMiddleware, upload.single("asset"), async function (req, res) {
  try {
    if (req.file == null) {
      return handle_error(res, req, "Invalid request: 'file' is missing.", 400);
    }

    const { cid } = await kuboClient.add(createReadStream(req.file.path), { cidVersion: 0, rawLeaves: false, wrapWithDirectory: false, ...pinOptions(req.file.size) })
    await kuboClient.routing.provide(cid, {recursive: true})
    res.json({ cid: cid.toString() });
  } catch (err) {
    handle_error(res, req, `unexpected error calling /single endpoint: ${err}${err?.cause ? ` (caused by: ${err.cause})` : ''}`);
  }
});

app.post("/multiple", preuploadMiddleware, upload.array("assets", 2000), async function (req, res) {
  try {
    if (req.files == null || req.files.length == 0) {
      return handle_error(res, req, "Invalid request: 'files' is missing or empty.", 400);
    }

    const bytes = req.files.reduce((sum, file) => sum + file.size, 0)
    let cid
    for await (const file of kuboClient.addAll(globSource("./data/" + req.dest + "/", "**/*"), { cidVersion: 1, hidden: true, wrapWithDirectory: true, ...pinOptions(bytes) })) {
      cid = file.cid
    }
    await kuboClient.routing.provide(cid, {recursive: true})
    res.json({ cid: cid.toString() });
  } catch (err) {
    handle_error(res, req, `unexpected error calling /multiple endpoint: ${err}${err?.cause ? ` (caused by: ${err.cause})` : ''}`);
  }
});

app.use((err, req, res, next) => {
  handle_error(res, req, err, err.code === 'LIMIT_FILE_SIZE' ? 413 : 400);
});

app.listen(port);
