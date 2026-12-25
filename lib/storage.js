// Where archived chats are kept. Storage only ever receives files that are
// already encrypted, under random names. The archiver needs just these calls, so
// another kind of storage can be added by writing one more function like this:
//   check(id)            throws unless this is the storage set up as `id`
//   setup(id)            marks it as ours
//   put(file, name)      saves a copy, and throws unless it is confirmed
//   get(name, file)      fetches it
//   has(name, sha256)    true if it is there and unchanged
//   remove(name)
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { sleep } from './util.js';

const MARKER = 'session-dock-archive.json';
const CHECK_MS = 15_000; // a network drive that hangs must not hang the app
const VERIFY_MS = 10 * 60_000;
const TRIES = 3; // a network drive can drop one upload and accept the next

export async function sha256File(file) {
  const h = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), h);
  return h.digest('hex');
}

/** A failure of the storage itself, so trying the next chat is pointless. */
export class StorageError extends Error {}

function within(ms, promise) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new StorageError('The archive folder is not responding.')), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * A folder: a disk, a mounted network drive or a synced one. On some of those, a
 * finished save isn't yet on the other side. `verifyCommand` can then confirm it:
 * {local} and {remote} are filled in, no shell is involved, exit code 0 means saved.
 */
export function folderStorage({ dir, verifyCommand = '', retryMs = 5000 }) {
  const at = (name) => {
    if (!/^[\w-]+(\.[\w-]+)*$/.test(name)) throw new Error('Bad archive name.');
    return path.join(dir, name);
  };
  const marker = path.join(dir, MARKER);

  async function readMarker() {
    let st = null;
    try {
      st = await fsp.stat(dir);
    } catch {
      /* reported below */
    }
    if (!st?.isDirectory()) throw new StorageError('The archive folder does not exist, or its drive is not mounted.');
    try {
      return JSON.parse(await fsp.readFile(marker, 'utf8')).id;
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw new StorageError(`The archive folder cannot be read (${e.code || 'damaged marker file'}).`);
    }
  }

  async function confirm(file, name) {
    const [command, ...args] = verifyCommand.trim().split(/\s+/);
    if (!command) return;
    const fill = (a) => a.replaceAll('{local}', file).replaceAll('{remote}', at(name));
    await new Promise((resolve, reject) => {
      execFile(command, args.map(fill), { timeout: VERIFY_MS }, (e) => (e
        ? reject(new StorageError(`The upload could not be confirmed (${e.code === 'ENOENT' ? 'the check command was not found' : `the check command failed, ${e.killed ? 'timed out' : `code ${e.code}`}`}).`))
        : resolve()));
    });
  }

  return {
    where: dir,

    /** An unmounted drive leaves an ordinary empty folder behind; the marker tells them apart. */
    async check(id) {
      const found = await within(CHECK_MS, readMarker());
      if (id && found !== id) {
        throw new StorageError(found ? 'The archive folder belongs to another Session Dock.'
          : 'The archive folder is missing its marker file. Its drive may not be mounted.');
      }
    },

    async setup(id) {
      const found = await within(CHECK_MS, readMarker());
      if (found && found !== id) throw new StorageError('The archive folder already belongs to another Session Dock. Choose an empty one.');
      if (!found) await fsp.writeFile(marker, `${JSON.stringify({ app: 'session-dock', id })}\n`, { flag: 'wx' });
    },

    async put(file, name, attempt = 1) {
      const dest = at(name);
      try {
        await fsp.copyFile(file, dest);
        const fh = await fsp.open(dest, 'r+');
        try {
          await fh.sync();
        } finally {
          await fh.close();
        }
        if ((await sha256File(dest)) !== (await sha256File(file))) throw new StorageError('The saved archive does not match the original.');
        await confirm(file, name);
      } catch (e) {
        await fsp.rm(dest, { force: true }).catch(() => {});
        if (attempt < TRIES && e.code !== 'ENOSPC') {
          await sleep(retryMs * attempt);
          return this.put(file, name, attempt + 1);
        }
        throw e instanceof StorageError ? e : new StorageError(`Saving to the archive folder failed (${e.code || e.message}).`);
      }
    },

    async get(name, file) {
      try {
        await fsp.copyFile(at(name), file);
      } catch (e) {
        throw new StorageError(e.code === 'ENOENT' ? 'The archive is missing from the archive folder.' : `Reading from the archive folder failed (${e.code || e.message}).`);
      }
    },

    async has(name, sha) {
      try {
        return (await sha256File(at(name))) === sha;
      } catch {
        return false;
      }
    },

    remove: (name) => fsp.rm(at(name), { force: true }),
  };
}
