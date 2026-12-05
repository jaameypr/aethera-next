'use strict';
/**
 * backup-worker.js — a process of its own for the heavy disk work of backups.
 *
 * This is host code: it works on the directories of the machine it runs on
 * and knows nothing of the panel's database. Whoever starts it writes down
 * what came of the job.
 *
 *   node /path/to/backup-worker.js
 *
 * Standard input, one JSON document:
 *
 *   { "dirs": { "data": "/abs/run", "backup": "/abs/backup" },
 *     "job":  { "type": "backup:create",  "server": { id, projectKey, identifier },
 *               "filename": "x.tar.gz", "components": ["world"] }
 *           | { "type": "backup:restore", "server": {...},
 *               "location": "<server id>/x.tar.gz", "components": ["world"] }
 *           | { "type": "backup:import",  "staged": "imports/upload-<id>.tmp",
 *               "filename": "x.zip" } }
 *
 * A job names a server and paths relative to the backup directory, never an
 * absolute path. Where the server's folder is, is worked out here, and
 * anything outside the two directories is refused.
 *
 * Standard output, one JSON document per line:
 *
 *   {"t":"progress","percent":40,"message":"Packing… (200 files)"}
 *   {"t":"result","result":{...}}        once, at the end, exit code 0
 *   {"t":"error","message":"..."}        once, at the end, exit code 1
 */

const path = require('node:path');
const { createReadStream, createWriteStream } = require('node:fs');
const { mkdir, rm, rename, stat, open: fsOpen, readdir } = require('node:fs/promises');
const { createGzip, createGunzip } = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const tar = require('tar-stream');
const yauzl = require('yauzl');

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Talking to whoever started the worker
// ---------------------------------------------------------------------------

function say(line) {
  process.stdout.write(JSON.stringify(line) + '\n');
}

function setProgress(percent, message) {
  say({ t: 'progress', percent, message });
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const COMPONENT_DIRS = {
  world:     ['world', 'world_nether', 'world_the_end'],
  config:    ['server.properties', 'bukkit.yml', 'spigot.yml', 'paper.yml', 'config'],
  mods:      ['mods'],
  plugins:   ['plugins'],
  datapacks: ['world/datapacks'],
};

const IMPORT_FOLDER = 'imports';

// ---------------------------------------------------------------------------
// Path safety
//
// Copies of the helpers in src/host/paths.ts and src/host/local/storage.ts,
// which this script cannot import. Keep them in step;
// src/__tests__/lib/backup-paths.test.ts and
// src/__tests__/host/backup-worker.test.ts hold both to the same cases.
// ---------------------------------------------------------------------------

const FALLBACK_FILENAME = 'upload.tar.gz';
const MAX_FILENAME_LENGTH = 150;
const ARCHIVE_EXTENSION = /(\.tar\.gz|\.tgz|\.zip)$/i;

/** Reduce an archive name that came from outside to a plain file name. */
function sanitizeBackupFilename(input) {
  if (typeof input !== 'string') return FALLBACK_FILENAME;

  const base = input.replace(/\\/g, '/').split('/').pop() ?? '';
  let name = base
    .replace(/[^\p{L}\p{N}._ -]/gu, '_')
    .replace(/^[.\s]+/, '')
    .trim();
  if (!name) return FALLBACK_FILENAME;

  if (name.length > MAX_FILENAME_LENGTH) {
    const extension = name.match(ARCHIVE_EXTENSION)?.[0] ?? '';
    const stem = extension ? name.slice(0, -extension.length) : name;
    name = stem.slice(0, MAX_FILENAME_LENGTH - extension.length) + extension;
  }
  return name;
}

/** True when `candidate` is `root` itself or lies below it. */
function isInsideDir(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  if (relative === '') return true;
  if (path.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

/** True for a name that is exactly one path segment. */
function isPlainName(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !/[/\\\0]/.test(name)
  );
}

/** Where a path given relative to `root` is on disk. Refuses what leaves `root`. */
function resolveInside(root, relative, message) {
  if (typeof relative !== 'string' || relative.includes('\0') || path.isAbsolute(relative)) {
    throw new Error(message);
  }
  const resolved = path.resolve(root, relative);
  if (!isInsideDir(root, resolved)) throw new Error(message);
  return resolved;
}

function assertServerRef(server) {
  if (
    !server ||
    typeof server !== 'object' ||
    !isPlainName(server.id) ||
    !isPlainName(server.projectKey) ||
    !isPlainName(server.identifier)
  ) {
    throw new Error('Not a valid server reference');
  }
}

/** A server's folder: `<project>-<identifier>`, or the older `<identifier>` if only that exists. */
async function resolveServerDir(dataDir, server) {
  assertServerRef(server);
  const current = path.resolve(dataDir, `${server.projectKey}-${server.identifier}`);
  try {
    await stat(current);
    return current;
  } catch {
    const legacy = path.resolve(dataDir, server.identifier);
    try {
      await stat(legacy);
      return legacy;
    } catch {
      return current;
    }
  }
}

function assertDirs(dirs) {
  if (
    !dirs ||
    typeof dirs.data !== 'string' ||
    typeof dirs.backup !== 'string' ||
    !path.isAbsolute(dirs.data) ||
    !path.isAbsolute(dirs.backup)
  ) {
    throw new Error('The data and backup directories are missing');
  }
}

function assertComponents(components) {
  if (
    !Array.isArray(components) ||
    components.some((c) => !Object.prototype.hasOwnProperty.call(COMPONENT_DIRS, c))
  ) {
    throw new Error('Not a list of backup components');
  }
}

/** A location with forward slashes, whatever the system's separator is. */
function locationOf(backupDir, file) {
  return path.relative(backupDir, file).split(path.sep).join('/');
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function fixOwnership(dirPath) {
  await rm(path.join(dirPath, 'world', 'session.lock'), { force: true }).catch(() => {});
  try {
    await execFileAsync('chown', ['-R', '1000:1000', dirPath]);
  } catch { /* chown not available on Windows dev */ }
}

function addFileToTar(pack, fullPath, archivePath, size, mtime) {
  return new Promise((resolve, reject) => {
    const e = pack.entry(
      { name: archivePath, size, mtime },
      (err) => (err ? reject(err) : resolve()),
    );
    createReadStream(fullPath).pipe(e);
  });
}

async function addDirectoryToTar(pack, dirPath, prefix, onFile) {
  let totalSize = 0;
  let entries;
  try { entries = await readdir(dirPath, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const fullPath    = path.join(dirPath, entry.name);
    const archivePath = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) {
      totalSize += await addDirectoryToTar(pack, fullPath, archivePath, onFile);
    } else {
      try {
        const s = await stat(fullPath);
        totalSize += s.size;
        onFile?.();
        await addFileToTar(pack, fullPath, archivePath, s.size, s.mtime);
      } catch { /* file removed mid-operation */ }
    }
  }
  return totalSize;
}

/** Adds what a component names: a folder with all that is in it, or a single file. */
async function addToTar(pack, fullPath, archivePath, onFile) {
  let s;
  try { s = await stat(fullPath); } catch { return 0; }
  if (s.isDirectory()) return addDirectoryToTar(pack, fullPath, archivePath, onFile);
  if (!s.isFile()) return 0;
  try {
    onFile?.();
    await addFileToTar(pack, fullPath, archivePath, s.size, s.mtime);
    return s.size;
  } catch { return 0; /* file removed mid-operation */ }
}

function detectComponents(paths) {
  const found = new Set();
  for (const p of paths) {
    for (const [comp, dirs] of Object.entries(COMPONENT_DIRS)) {
      if (dirs.some((d) => p === d || p.startsWith(d + '/'))) { found.add(comp); break; }
    }
  }
  return [...found];
}

async function isZipFile(filePath) {
  const fh = await fsOpen(filePath, 'r');
  try {
    const buf = Buffer.alloc(4);
    await fh.read(buf, 0, 4, 0);
    return buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
  } finally { await fh.close(); }
}

async function convertZipToTarGz(zipPath, tarGzPath, onEntry) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (err, zipfile) => {
      if (err || !zipfile) return reject(err ?? new Error('Failed to open ZIP'));
      const entryPaths = [];
      const pack = tar.pack();
      const gzip = createGzip();
      const output = createWriteStream(tarGzPath);
      pack.pipe(gzip).pipe(output);
      pack.on('error', reject);
      gzip.on('error', reject);
      output.on('error', reject);
      output.on('finish', () => resolve(entryPaths));
      zipfile.readEntry();
      zipfile.on('entry', (entry) => {
        const name = entry.fileName.replace(/\\/g, '/');
        if (/\/$/.test(name)) { zipfile.readEntry(); return; }
        entryPaths.push(name);
        onEntry?.();
        zipfile.openReadStream(entry, (err2, readStream) => {
          if (err2 || !readStream) return reject(err2 ?? new Error('Failed to read ZIP entry'));
          const tarEntry = pack.entry(
            { name, size: entry.uncompressedSize, mtime: entry.getLastModDate() },
            (err3) => { if (err3) return reject(err3); zipfile.readEntry(); },
          );
          readStream.pipe(tarEntry);
        });
      });
      zipfile.on('end', () => pack.finalize());
      zipfile.on('error', reject);
    });
  });
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

async function runImport(dirs, job) {
  const importDir = path.join(dirs.backup, IMPORT_FOLDER);
  const tempFilePath = resolveInside(dirs.backup, job.staged, 'Import source is outside the import directory');
  if (!isInsideDir(importDir, tempFilePath) || tempFilePath === path.resolve(importDir)) {
    throw new Error('Import source is outside the import directory');
  }
  // The name becomes part of the stored path below.
  const filename = sanitizeBackupFilename(job.filename);
  await mkdir(importDir, { recursive: true });

  setProgress(5, 'Detecting archive format…');
  const isZip = await isZipFile(tempFilePath);
  let finalPath, storedFilename, entryPaths;

  if (isZip) {
    storedFilename = filename.replace(/\.zip$/i, '.tar.gz');
    finalPath = path.join(importDir, `${Date.now()}-${storedFilename}`);
    setProgress(10, 'Converting ZIP to tar.gz…');
    let count = 0;
    entryPaths = await convertZipToTarGz(tempFilePath, finalPath, () => {
      count++;
      if (count % 50 === 0) {
        setProgress(Math.min(88, 10 + Math.floor(count / 10)), `Converting… (${count} files)`);
      }
    });
    await rm(tempFilePath, { force: true });
  } else {
    storedFilename = filename;
    finalPath = path.join(importDir, `${Date.now()}-${storedFilename}`);
    await rename(tempFilePath, finalPath);
    setProgress(20, 'Scanning archive contents…');
    entryPaths = [];
    let count = 0;
    await new Promise((resolve, reject) => {
      const extract = tar.extract();
      extract.on('entry', (header, stream, next) => {
        if (header.type === 'file') { entryPaths.push(header.name); count++; }
        stream.resume();
        next();
      });
      extract.on('finish', resolve);
      extract.on('error', reject);
      createReadStream(finalPath).pipe(createGunzip()).pipe(extract);
    });
    setProgress(85, `Scanned ${count} files`);
  }

  setProgress(90, 'Detecting components…');
  const fileStat = await stat(finalPath);

  return {
    type:           'backup:import',
    location:       locationOf(dirs.backup, finalPath),
    size:           fileStat.size,
    storedFilename,
    components:     detectComponents(entryPaths),
  };
}

async function runRestore(dirs, job) {
  assertComponents(job.components);
  const serverDir = await resolveServerDir(dirs.data, job.server);
  const backupPath = resolveInside(dirs.backup, job.location, 'Backup is outside the backup directory');

  const allowedPrefixes = [];
  for (const comp of job.components) {
    for (const d of COMPONENT_DIRS[comp]) {
      allowedPrefixes.push(d + '/');
      allowedPrefixes.push(d);
    }
  }

  setProgress(5, 'Extracting backup…');
  let count = 0;

  await new Promise((resolve, reject) => {
    const extract = tar.extract();
    extract.on('entry', (header, stream, next) => {
      const filePath = header.name;
      const matches = allowedPrefixes.some(
        (p) => filePath === p || filePath.startsWith(p.endsWith('/') ? p : p + '/'),
      );
      if (!matches) { stream.resume(); next(); return; }

      const destPath = path.resolve(serverDir, filePath);
      if (!isInsideDir(serverDir, destPath)) { stream.resume(); next(); return; }

      count++;
      if (count % 200 === 0) {
        setProgress(Math.min(85, 5 + Math.floor(count / 50)), `Extracting… (${count} files)`);
      }

      if (header.type === 'directory') {
        mkdir(destPath, { recursive: true }).then(() => { stream.resume(); next(); }, reject);
      } else {
        mkdir(path.dirname(destPath), { recursive: true }).then(() => {
          const ws = createWriteStream(destPath);
          stream.pipe(ws);
          ws.on('finish', next);
          ws.on('error', reject);
        }, reject);
      }
    });
    extract.on('finish', resolve);
    extract.on('error', reject);
    const source = createReadStream(backupPath);
    source.on('error', reject);
    const gunzip = createGunzip();
    gunzip.on('error', reject);
    source.pipe(gunzip).pipe(extract);
  });

  setProgress(92, 'Fixing file ownership…');
  await fixOwnership(serverDir);
  return { type: 'backup:restore' };
}

async function runCreate(dirs, job) {
  assertComponents(job.components);
  if (!isPlainName(job.filename)) throw new Error('Backup file name must be a plain file name');
  const serverDir = await resolveServerDir(dirs.data, job.server);
  const destDir = path.join(dirs.backup, job.server.id);
  await mkdir(destDir, { recursive: true });
  const filePath = path.join(destDir, job.filename);

  setProgress(5, 'Building archive…');
  const pack = tar.pack();
  let fileCount = 0;

  const addAll = async () => {
    for (const component of job.components) {
      for (const rel of COMPONENT_DIRS[component]) {
        await addToTar(pack, path.join(serverDir, rel), rel, () => {
          fileCount++;
          if (fileCount % 200 === 0) {
            setProgress(Math.min(85, 5 + Math.floor(fileCount / 20)), `Packing… (${fileCount} files)`);
          }
        });
      }
    }
    pack.finalize();
  };

  await Promise.all([
    addAll(),
    pipeline(pack, createGzip(), createWriteStream(filePath)),
  ]);

  const archiveStat = await stat(filePath);
  return {
    type:     'backup:create',
    location: locationOf(dirs.backup, filePath),
    size:     archiveStat.size,
  };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function readInput() {
  return new Promise((resolve, reject) => {
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { text += chunk; });
    process.stdin.on('end', () => resolve(text));
    process.stdin.on('error', reject);
  });
}

async function run(input) {
  const { dirs, job } = JSON.parse(input) ?? {};
  if (!job || typeof job !== 'object') throw new Error('No job given');
  assertDirs(dirs);
  const where = { data: path.resolve(dirs.data), backup: path.resolve(dirs.backup) };

  if (job.type === 'backup:import')  return runImport(where, job);
  if (job.type === 'backup:restore') return runRestore(where, job);
  if (job.type === 'backup:create')  return runCreate(where, job);
  throw new Error(`Unknown job type: ${job.type}`);
}

async function main() {
  let code = 0;
  try {
    say({ t: 'result', result: await run(await readInput()) });
  } catch (err) {
    say({ t: 'error', message: err?.message ?? String(err) });
    code = 1;
  }
  // Leave once the last line is out; a pipe is written to asynchronously.
  process.stdout.write('', () => process.exit(code));
}

// Run only when started as a script; the tests load this file for its helpers.
if (require.main === module) main();

module.exports = { sanitizeBackupFilename, isInsideDir, isPlainName, resolveInside };
