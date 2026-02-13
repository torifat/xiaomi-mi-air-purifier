#!/usr/bin/env node
/**
 * Postinstall hook for the plugin.
 *
 * Why this exists:
 * - The upstream project uses Husky for git hooks.
 * - When the plugin is installed as a dependency (npm i, Homebridge UI, etc.),
 *   there is usually **no .git directory**, so running `husky install` is pointless
 *   and can break installs.
 *
 * This script only installs Husky hooks when:
 * - The package lives inside a git working tree (i.e. .git exists), and
 * - `husky` is available.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

/**
 * Returns true if the provided path exists.
 * @param {string} p
 */
function exists(p) {
  try {
    fs.accessSync(p, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

(function main() {
  // Workdir: the package root (where package.json sits.
  const pkgRoot = path.resolve(__dirname, '..');

  // If we're not in a git checkout, skip.
  if (!exists(path.join(pkgRoot, '.git'))) {
    return;
  }

  // If husky is not installed, skip.
  const huskyBin = path.join(pkgRoot, 'node_modules', '.bin', 'husky');
  if (!exists(huskyBin)) {
    return;
  }

  // Run husky install (best-effort; do not fail install).
  try {
    const res = spawnSync(huskyBin, ['install'], {
      cwd: pkgRoot,
      stdio: 'inherit',
    });

    // Non-zero exit code: ignore (we don't want to break npm install).
    if (typeof res.status === 'number' && res.status !== 0) {
      // eslint-disable-next-line no-console
      console.warn(`[postinstall] husky install exited with code ${res.status}, ignoring.`);
    }
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn(`[postinstall] Failed to run husky install, ignoring.`, e);
  }
})();
