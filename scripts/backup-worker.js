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
 *     "progressEveryMs": 30000   (optional: at most one line per this while reading)
 *     "folder": "<the server's folder in the data directory, when it is not
 *                <project>-<identifier> but the older <identifier>>",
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
const { createReadStream, createWriteStream, constants: fsConstants, existsSync } = require('node:fs');
const {
  lstat, mkdir, rm, rename, stat, open: fsOpen, readdir, readlink, realpath, unlink,
} = require('node:fs/promises');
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

let lastProgress = { percent: 0, message: 'Starting…' };
let lastProgressAt = Date.now();
let bytesRead = 0;
/** At most one line per this many ms while bytes are read (see sawBytes). */
let progressEveryMs = 30_000;

function setProgress(percent, message) {
  lastProgress = { percent, message };
  lastProgressAt = Date.now();
  say({ t: 'progress', percent, message });
}

/**
 * Counts bytes read from the server's files or an archive. While bytes keep
 * coming, a line is said at least every progressEveryMs, so a large file on
 * a slow disk does not look like a worker that hangs. A worker that reads
 * nothing says nothing, and whoever started it may end it.
 */
function sawBytes(count) {
  bytesRead += count;
  if (Date.now() - lastProgressAt < progressEveryMs) return;
  const base = lastProgress.message.replace(/ \(\d+ MB read\)$/, '');
  setProgress(lastProgress.percent, `${base} (${Math.floor(bytesRead / 1024 / 1024)} MB read)`);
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
    !isPlainName(server.identifier) ||
    // No server's folder starts with a dot (the host's own names do).
    server.projectKey.startsWith('.') ||
    server.identifier.startsWith('.')
  ) {
    throw new Error('Not a valid server reference');
  }
}

/**
 * A server's folder: `<project>-<identifier>`, or the folder of the older
 * naming, `<identifier>`, when whoever started the worker names it as the
 * server's (only the panel knows whether another server could claim it).
 */
function resolveServerDir(dataDir, server, folder) {
  assertServerRef(server);
  const own = `${server.projectKey}-${server.identifier}`;
  if (folder !== undefined && folder !== own && folder !== server.identifier) {
    throw new Error('Not the folder of this server');
  }
  return path.resolve(dataDir, folder ?? own);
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
// Files in a server's folder, without ever following a link
//
// What is in a server's folder is written by the game and by its mods and
// plugins. Any name in there may be a link to somewhere else on the host.
// A link is left out of a backup, a restore removes it rather than write
// through it, and an archive's own links are never made.
//
// Copies of the helpers in src/host/local/contained-file.ts, which this
// script cannot import. Keep them in step;
// src/__tests__/host/backup-worker.test.ts and
// src/__tests__/host/local-backups.test.ts hold both to the same cases.
// ---------------------------------------------------------------------------

const NOT_PLAIN = "Not a plain file in the server's folder";

// Unknown to Windows, where this only runs for development.
const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
// A pipe with a file's name must not hold the worker up, nor a terminal
// become its own (the same flags as the host's own code).
const NONBLOCK = fsConstants.O_NONBLOCK ?? 0;
const NOCTTY = fsConstants.O_NOCTTY ?? 0;
// Where an open file is, by its handle (Linux).
const PROC_FD = process.platform === 'linux' && existsSync('/proc/self/fd') ? '/proc/self/fd' : null;

function isMissing(err) {
  return err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
}

async function lstatOrNull(file, options) {
  try {
    return await lstat(file, options);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

async function realOrNull(file) {
  try {
    return await realpath(file);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/** What `segments` name in `root`, looked at without following it. Null if nothing has that name. */
async function lookInside(root, segments) {
  const base = await realOrNull(root);
  if (!base) return null;
  const file = path.join(base, ...segments);

  if (segments.length > 0) {
    const parent = path.dirname(file);
    const real = await realOrNull(parent);
    if (!real) return null;
    // With a link among the folders on the way, the real path is another one.
    if (real !== parent) throw new Error(NOT_PLAIN);
  }

  const stats = await lstatOrNull(file);
  if (!stats) return null;
  const kind = stats.isSymbolicLink() ? 'link'
    : stats.isDirectory() ? 'folder'
    : stats.isFile() ? 'file'
    : 'other';
  return { file, kind };
}

/**
 * Every plain file below the folder `segments` lead to. Links are left out,
 * and nothing behind one is looked at. A folder that cannot be read is left
 * out as well.
 */
async function* walkInside(root, segments) {
  let entries;
  try {
    const seen = await lookInside(root, segments);
    if (seen?.kind !== 'folder') return;
    entries = await readdir(seen.file, { withFileTypes: true });
    // It was read through its name: make sure the name still is that folder.
    if ((await realpath(seen.file)) !== seen.file) return;
  } catch (err) {
    // Gone, or a link: left out. A folder that is there and cannot be read
    // ends the backup.
    if (isLeftOut(err)) return;
    throw new Error(`Could not read ${segments.join('/')}: ${err?.message ?? String(err)}`);
  }

  for (const entry of entries) {
    const child = [...segments, entry.name];
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) yield* walkInside(root, child);
    else if (entry.isFile()) yield child;
  }
}

/** The open file is the plain file that has this name, where the name looks to be. */
async function assertOpenedIs(handle, file, seen) {
  const opened = await handle.stat({ bigint: true });
  const named = seen ?? (await lstat(file, { bigint: true }));
  // Windows names no device for a path (0), only for an open file.
  const sameDevice = named.dev === 0n || opened.dev === named.dev;
  if (
    !opened.isFile() ||
    !named.isFile() ||
    opened.ino !== named.ino ||
    !sameDevice ||
    (await realpath(file)) !== file
  ) {
    throw new Error(NOT_PLAIN);
  }
  // The checks above go by name, and a name can be pointed elsewhere and back
  // between them. Where the open file itself is, Linux says through its
  // handle: that no swap of a name can change.
  if (PROC_FD) {
    const actual = await readlink(`${PROC_FD}/${handle.fd}`).catch(() => null);
    if (actual !== file) throw new Error(NOT_PLAIN);
  }
}

/**
 * Opens the plain file `segments` lead to in `root`, without following a
 * link. Null if there is no such file. The caller closes the handle.
 */
async function openInside(root, segments, access) {
  const base = await realOrNull(root);
  if (!base) return null;
  const file = path.join(base, ...segments);

  const seen = await lstatOrNull(file, { bigint: true });
  if (!seen) return null;
  if (!seen.isFile()) throw new Error(NOT_PLAIN);
  if ((await realpath(file)) !== file) throw new Error(NOT_PLAIN);

  let handle;
  try {
    // Not truncated here: it is not known yet to be the file that was checked.
    handle = await fsOpen(
      file,
      (access === 'read' ? fsConstants.O_RDONLY : fsConstants.O_WRONLY) | NOFOLLOW | NONBLOCK | NOCTTY,
    );
  } catch (err) {
    if (isMissing(err)) return null;
    // A link took the file's place since it was looked at.
    if (err?.code === 'ELOOP') throw new Error(NOT_PLAIN);
    throw err;
  }

  try {
    await assertOpenedIs(handle, file, seen);
    return handle;
  } catch (err) {
    await handle.close();
    throw err;
  }
}

/**
 * Makes sure `segments` name a folder in `root`, creating what is missing.
 * A link on the way is removed (the link, never what it points to) and a
 * real folder takes its place.
 */
async function ensureFolderInside(root, segments) {
  await mkdir(root, { recursive: true });
  let current = await realpath(root);

  for (const segment of segments) {
    current = path.join(current, segment);

    for (let attempt = 0; ; attempt++) {
      const seen = await lstatOrNull(current);
      if (seen?.isDirectory()) break;
      if (seen?.isSymbolicLink() && attempt < 3) {
        // The link and nothing else; a folder by now is looked at again.
        await unlinkName(current);
        continue;
      }
      if (seen) throw new Error(NOT_PLAIN);

      try {
        await mkdir(current);
        break;
      } catch (err) {
        // Something took the name in between: look at it again.
        if (err?.code !== 'EEXIST' || attempt >= 3) throw err;
      }
    }
  }

  // A folder on the way was pointed elsewhere while this was going on.
  if ((await realpath(current)) !== current) throw new Error(NOT_PLAIN);
  return current;
}

/**
 * Opens the file `segments` name in `root` to write all of it anew, creating
 * it and the folders on the way if they are missing. A link in its place or
 * on the way makes way for a real file or folder; nothing is written through
 * one. The caller closes the handle.
 */
async function openForReplaceInside(root, segments) {
  if (segments.length === 0) throw new Error(NOT_PLAIN);
  const folder = await ensureFolderInside(root, segments.slice(0, -1));
  const file = path.join(folder, segments[segments.length - 1]);

  for (let attempt = 0; attempt < 4; attempt++) {
    let seen = await lstatOrNull(file);

    if (seen?.isSymbolicLink()) {
      // The link and nothing else; a folder by now is looked at again.
      if (!(await unlinkName(file))) continue;
      seen = null;
    }

    if (!seen) {
      let handle;
      try {
        // Only if nothing has the name, and never where a link leads.
        handle = await fsOpen(
          file,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW | NOCTTY,
        );
      } catch (err) {
        // Something took the name in between: look at it again.
        if (err?.code === 'EEXIST') continue;
        throw err;
      }
      try {
        await assertOpenedIs(handle, file);
        return handle;
      } catch (err) {
        await handle.close();
        throw err;
      }
    }

    // Checked to be a plain file inside the folder before anything is cut off.
    const handle = await openInside(root, segments, 'write');
    if (!handle) continue;
    try {
      await handle.truncate(0);
      return handle;
    } catch (err) {
      await handle.close();
      throw err;
    }
  }

  throw new Error(NOT_PLAIN);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Removes the one name `file` (a file, a link, never what it points to).
 * Never a folder: false if the name is one by now. Not rm(): it checks and
 * removes in two steps by path, and would empty a folder swapped in between.
 */
async function unlinkName(file) {
  try {
    await unlink(file);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return true;
    if (err?.code === 'EISDIR') return false;
    if (err?.code === 'EPERM' && (await lstatOrNull(file))?.isDirectory()) return false;
    throw err;
  }
}

async function fixOwnership(dirPath) {
  const lock = await lookInside(dirPath, ['world', 'session.lock']).catch(() => null);
  if (lock) await unlinkName(lock.file).catch(() => {});
  try {
    await execFileAsync('chown', ['-R', '1000:1000', dirPath]);
  } catch { /* chown not available on Windows dev */ }
}

/**
 * Adds one plain file of the server's folder. What is not one (a link, or a
 * file that is gone by now) is left out.
 */
async function addFileToTar(pack, serverDir, segments, onFile) {
  let handle;
  try {
    handle = await openInside(serverDir, segments, 'read');
  } catch (err) {
    // A link, a pipe, or a file that is gone by now is left out; a file that
    // is there and cannot be opened ends the backup.
    if (isLeftOut(err)) return 0;
    throw new Error(`Could not read ${segments.join('/')}: ${err?.message ?? String(err)}`);
  }
  if (!handle) return 0;

  // A file that cannot be read to the end ends the backup: an archive with
  // half a file in it is no backup.
  try {
    const { size, mtime } = await handle.stat();
    onFile?.();

    await new Promise((resolve, reject) => {
      // Names in an archive have forward slashes, on every system.
      const e = pack.entry(
        { name: segments.join('/'), size, mtime },
        (err) => (err ? reject(err) : resolve()),
      );
      // Read through the file that was checked, not through its name again.
      const source = handle.createReadStream();
      source.on('data', (chunk) => sawBytes(chunk.length));
      // The backup ends with the message below (see runCreate), not this one.
      source.on('error', reject);
      source.pipe(e);
    });
    return size;
  } catch (err) {
    throw new Error(`Could not read ${segments.join('/')}: ${err?.message ?? String(err)}`);
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Adds what a component names: a folder with all that is in it, or a single
 * file. A link is not followed, neither in place of the folder or file nor
 * anywhere below.
 */
/** What a backup leaves out without a word: a name that is gone, a link, anything but a plain file. */
function isLeftOut(err) {
  return err?.message === NOT_PLAIN || err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
}

async function addToTar(pack, serverDir, segments, onFile) {
  const seen = await lookInside(serverDir, segments).catch((err) => {
    if (isLeftOut(err)) return null;
    throw new Error(`Could not read ${segments.join('/')}: ${err?.message ?? String(err)}`);
  });
  if (seen?.kind === 'file') return addFileToTar(pack, serverDir, segments, onFile);
  if (seen?.kind !== 'folder') return 0;

  let totalSize = 0;
  for await (const file of walkInside(serverDir, segments)) {
    totalSize += await addFileToTar(pack, serverDir, file, onFile);
  }
  return totalSize;
}

/**
 * Where an archive entry's name leads, inside the server's folder, with
 * forward slashes: "./world/a" and "world/./a" are "world/a", and
 * "world/../plugins/x" is "plugins/x". Null for a name that leads out of the
 * folder or to the folder itself. (The same as entryName in the host's
 * backups.)
 */
function entryName(raw) {
  if (typeof raw !== 'string') return null;
  const name = path.posix.normalize(raw.replace(/\\/g, '/')).replace(/\/+$/, '');
  if (name === '.' || name === '..' || name.startsWith('../') || path.posix.isAbsolute(name)) {
    return null;
  }
  return name;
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
  return new Promise((resolve, settleWithError) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (err, zipfile) => {
      if (err || !zipfile) return settleWithError(err ?? new Error('Failed to open ZIP'));
      const entryPaths = [];
      const pack = tar.pack();
      const gzip = createGzip();
      const output = createWriteStream(tarGzPath);
      // Whatever fails first ends the conversion, and every stream with it.
      let failed = false;
      const reject = (cause) => {
        if (failed) return;
        failed = true;
        zipfile.close();
        pack.destroy();
        gzip.destroy();
        output.destroy();
        settleWithError(cause);
      };
      pack.pipe(gzip).pipe(output);
      pack.on('error', reject);
      gzip.on('error', reject);
      output.on('error', reject);
      output.on('finish', () => { if (!failed) resolve(entryPaths); });
      zipfile.readEntry();
      zipfile.on('entry', (entry) => {
        // Folders come with their files; a name that leads out is left out.
        const name = /[\\/]$/.test(entry.fileName) ? null : entryName(entry.fileName);
        if (name === null) { zipfile.readEntry(); return; }
        entryPaths.push(name);
        onEntry?.();
        zipfile.openReadStream(entry, (err2, readStream) => {
          if (failed) return;
          if (err2 || !readStream) return reject(err2 ?? new Error('Failed to read ZIP entry'));
          const tarEntry = pack.entry(
            { name, size: entry.uncompressedSize, mtime: entry.getLastModDate() },
            (err3) => { if (err3) return reject(err3); if (!failed) zipfile.readEntry(); },
          );
          readStream.on('error', reject);
          readStream.on('data', (chunk) => sawBytes(chunk.length));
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
  const storedFilename = isZip ? filename.replace(/\.zip$/i, '.tar.gz') : filename;
  const finalPath = path.join(importDir, `${Date.now()}-${storedFilename}`);
  // A .zip is converted into this file first; it gets its name once whole.
  const converted = `${finalPath}.part`;
  const entryPaths = [];

  // The archive is read whole before it gets its name. One that cannot be
  // read is not kept, and neither is the upload it came from.
  try {
    if (isZip) {
      setProgress(10, 'Converting ZIP to tar.gz…');
      let count = 0;
      entryPaths.push(...await convertZipToTarGz(tempFilePath, converted, () => {
        count++;
        if (count % 50 === 0) {
          setProgress(Math.min(88, 10 + Math.floor(count / 10)), `Converting… (${count} files)`);
        }
      }));
    } else {
      setProgress(20, 'Scanning archive contents…');
      let count = 0;
      await new Promise((resolve, reject) => {
        const extract = tar.extract();
        extract.on('entry', (header, stream, next) => {
          const name = entryName(header.name);
          if (header.type === 'file' && name !== null) { entryPaths.push(name); count++; }
          stream.resume();
          next();
        });
        extract.on('finish', resolve);
        extract.on('error', reject);
        const source = createReadStream(tempFilePath);
        source.on('data', (chunk) => sawBytes(chunk.length));
        const gunzip = createGunzip();
        source.on('error', reject);
        gunzip.on('error', reject);
        source.pipe(gunzip).pipe(extract);
      });
      setProgress(85, `Scanned ${count} files`);
    }
  } catch (err) {
    await rm(converted, { force: true });
    await rm(tempFilePath, { force: true });
    throw new Error(
      `The uploaded file is not a backup archive that can be read (${err?.message ?? String(err)})`,
    );
  }

  if (isZip) {
    await rename(converted, finalPath);
    await rm(tempFilePath, { force: true });
  } else {
    await rename(tempFilePath, finalPath);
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

async function runRestore(dirs, job, folder) {
  assertComponents(job.components);
  const serverDir = resolveServerDir(dirs.data, job.server, folder);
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
      // Which component an entry belongs to, and where it goes, is decided by
      // where its name leads, never by how the name starts.
      const filePath = entryName(header.name);
      if (filePath === null) { stream.resume(); next(); return; }
      const matches = allowedPrefixes.some(
        (p) => filePath === p || filePath.startsWith(p.endsWith('/') ? p : p + '/'),
      );
      if (!matches) { stream.resume(); next(); return; }

      const destPath = path.resolve(serverDir, ...filePath.split('/'));
      if (!isInsideDir(serverDir, destPath) || destPath === path.resolve(serverDir)) {
        stream.resume(); next(); return;
      }

      // Only files and folders: a link in an archive is never made.
      const isFolder = header.type === 'directory';
      const isFile = header.type === 'file' || header.type === 'contiguous-file';
      if (!isFolder && !isFile) { stream.resume(); next(); return; }

      count++;
      if (count % 200 === 0) {
        setProgress(Math.min(85, 5 + Math.floor(count / 50)), `Extracting… (${count} files)`);
      }

      const segments = path.relative(serverDir, destPath).split(path.sep).filter(Boolean);

      if (isFolder) {
        ensureFolderInside(serverDir, segments).then(() => { stream.resume(); next(); }, reject);
      } else {
        openForReplaceInside(serverDir, segments).then((handle) => {
          const ws = handle.createWriteStream();
          stream.pipe(ws);
          ws.on('finish', next);
          ws.on('error', reject);
        }, reject);
      }
    });
    extract.on('finish', resolve);
    extract.on('error', reject);
    const source = createReadStream(backupPath);
    source.on('data', (chunk) => sawBytes(chunk.length));
    source.on('error', reject);
    const gunzip = createGunzip();
    gunzip.on('error', reject);
    source.pipe(gunzip).pipe(extract);
  });

  setProgress(92, 'Fixing file ownership…');
  await fixOwnership(serverDir);
  return { type: 'backup:restore' };
}

async function runCreate(dirs, job, folder) {
  assertComponents(job.components);
  if (!isPlainName(job.filename)) throw new Error('Backup file name must be a plain file name');
  const serverDir = resolveServerDir(dirs.data, job.server, folder);
  const destDir = path.join(dirs.backup, job.server.id);
  await mkdir(destDir, { recursive: true });
  const filePath = path.join(destDir, job.filename);

  setProgress(5, 'Building archive…');
  const pack = tar.pack();
  let fileCount = 0;

  const addAll = async () => {
    for (const component of job.components) {
      for (const rel of COMPONENT_DIRS[component]) {
        await addToTar(pack, serverDir, rel.split('/'), () => {
          fileCount++;
          if (fileCount % 200 === 0) {
            setProgress(Math.min(85, 5 + Math.floor(fileCount / 20)), `Packing… (${fileCount} files)`);
          }
        });
      }
    }
    pack.finalize();
  };

  const written = pipeline(pack, createGzip(), createWriteStream(filePath));
  try {
    await Promise.all([addAll(), written]);
  } catch (err) {
    // Half an archive is none: it goes, and so does what still writes it.
    // (Without the error: the pack's open entry would throw it again.)
    pack.destroy();
    await written.catch(() => {});
    await rm(filePath, { force: true });
    throw err;
  }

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
  const { dirs, job, folder, progressEveryMs: every } = JSON.parse(input) ?? {};
  if (Number.isFinite(every) && every > 0) progressEveryMs = every;
  if (!job || typeof job !== 'object') throw new Error('No job given');
  assertDirs(dirs);
  const where = { data: path.resolve(dirs.data), backup: path.resolve(dirs.backup) };

  if (job.type === 'backup:import')  return runImport(where, job);
  if (job.type === 'backup:restore') return runRestore(where, job, folder);
  if (job.type === 'backup:create')  return runCreate(where, job, folder);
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

module.exports = { sanitizeBackupFilename, isInsideDir, isPlainName, resolveInside, assertOpenedIs };
