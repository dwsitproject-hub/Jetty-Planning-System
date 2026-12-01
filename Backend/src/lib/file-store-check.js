/**
 * Readiness check for the shared upload folder (the Synology mount on every backend node).
 *
 * Off by default (today's behaviour). Set UPLOAD_MOUNT_REQUIRED=true to make /health/ready fail
 * when the folder is missing or not writable. Set UPLOAD_MOUNT_MARKER to a file name that exists only
 * on the real share (create it once on the share): an unmounted, empty folder then fails too.
 */
import fs from 'fs';
import path from 'path';

/**
 * @param {{ root: string, marker?: string }} opts
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
export function checkFileStore({ root, marker = '' }) {
  try {
    fs.accessSync(root, fs.constants.W_OK);
  } catch (err) {
    return { ok: false, error: `upload folder ${root} is not writable: ${err.code || err.message}` };
  }
  if (marker) {
    try {
      fs.accessSync(path.join(root, marker), fs.constants.R_OK);
    } catch {
      return { ok: false, error: `mount marker ${marker} not found in ${root} (share not mounted?)` };
    }
  }
  return { ok: true };
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} root
 * @returns {Array<{ name: string, run: () => { ok: boolean, error?: string } }>}
 */
export function fileStoreReadyChecks(env, root) {
  if (String(env.UPLOAD_MOUNT_REQUIRED || '').trim().toLowerCase() !== 'true') return [];
  const marker = String(env.UPLOAD_MOUNT_MARKER || '').trim();
  return [{ name: 'file-store', run: () => checkFileStore({ root, marker }) }];
}
