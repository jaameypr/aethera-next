'use strict';
/**
 * backup-worker.js — starts the backup worker, a process of its own for the
 * heavy disk work of backups.
 *
 * The worker is host code: src/host/worker/backup-worker.ts, built from the
 * same code the host uses to reach a server's folder (it never follows a link
 * and, on Linux, goes down through open folder handles). What it is told and
 * what it answers is described at the head of that file.
 *
 * In the image the worker is built into one file next to this one
 * (backup-worker.bundle.cjs, see scripts/build-runtime.mjs). In a checkout,
 * for development and the tests, its source is loaded as it is.
 */

const { existsSync } = require('node:fs');
const path = require('node:path');

const BUILT = path.join(__dirname, 'backup-worker.bundle.cjs');

function load() {
  if (existsSync(BUILT)) return require('./backup-worker.bundle.cjs');
  require('tsx/cjs');
  return require('../src/host/worker/backup-worker.ts');
}

const worker = load();

if (require.main === module) worker.main();

module.exports = worker;
