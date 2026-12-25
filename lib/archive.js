// Moves chats you haven't used for a while into encrypted storage, and brings
// them back. The rules that keep them safe:
//   - A chat is encrypted here, before the storage sees it. The key stays here.
//   - The original is deleted only after a test restore matched it, the storage
//     confirmed the copy, and the chat is still closed and unchanged.
//   - The index is saved before anything is deleted.
// An archive is an ordinary .tar.zst.gpg file, so it opens without this app:
//   gpg --decrypt FILE | zstd -d | tar -x
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { sha256File, StorageError } from './storage.js';
import { displayTitle, encodeProjectDir, summarizeTranscript } from './transcripts.js';
import { isInside } from './folders.js';
import { HttpError } from './util.js';

const DAY = 86_400_000;
const RESTORED_MS = 2 * DAY; // a restored chat you don't use goes back after this
const CHAT_FILE = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i;
const CHAT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SPARE_BYTES = 500e6; // left free while making the encrypted copy and testing it
const LOW_DISK_BYTES = 3e9;
const INFO = 'session-dock.json';
const BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // no I, L, O or U, which are easy to misread

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const plainKey = (s) => String(s || '').toUpperCase().replace(/[^0-9A-Z]/g, '');

/** 260 random bits, in groups that can be copied by hand. */
function newKey() {
  const chars = Array.from({ length: 52 }, () => BASE32[crypto.randomInt(32)]).join('');
  return chars.match(/.{4}/g).join('-');
}

/** Runs programs joined by pipes. Every one of them has to succeed. */
function runPipe(commands) {
  const procs = commands.map(([cmd, ...args], i) => spawn(cmd, args, {
    stdio: [i ? 'pipe' : 'ignore', i < commands.length - 1 ? 'pipe' : 'ignore', 'pipe'],
  }));
  return Promise.all(procs.map((p, i) => new Promise((resolve, reject) => {
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-300); });
    if (p.stdin) p.stdin.on('error', () => {}); // the next program stopped; its exit code says why
    if (p.stdout && procs[i + 1]) p.stdout.pipe(procs[i + 1].stdin);
    p.on('error', (e) => {
      procs.forEach((x) => x.kill());
      reject(new Error(e.code === 'ENOENT' ? `${commands[i][0]} is not installed.` : e.message));
    });
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${commands[i][0]} failed (${code}): ${err.trim().split('\n').pop()}`))));
  })));
}

/** A chat's files: <id>.jsonl, and everything in <id>/ (helper agents, saved tool output). */
function listFiles(base, id) {
  const files = [`${id}.jsonl`];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(base, rel), { withFileTypes: true })) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) files.push(r);
      else throw new Error('This chat has a link or special file in its folder, so it is left alone.');
    }
  };
  if (fs.existsSync(path.join(base, id))) walk(id);
  return files.sort();
}

/** Changes whenever one of the files does. Cheap, so it can run right before deleting. */
const signature = (base, id) => listFiles(base, id).map((f) => {
  const st = fs.statSync(path.join(base, f));
  return `${f}:${st.size}:${st.mtimeMs}`;
}).join('\n');

/** Identifies the contents of a chat's files. */
async function contents(base, id) {
  let size = 0;
  const parts = [];
  for (const f of listFiles(base, id)) {
    const file = path.join(base, f);
    size += (await fsp.stat(file)).size;
    parts.push(`${await sha256File(file)} ${f}`);
  }
  return { size, digest: sha256(parts.join('\n')) };
}

/** Moves a file or folder, also between disks. The destination only ever appears complete. */
function move(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    const part = `${to}.sd-part`;
    fs.cpSync(from, part, { recursive: true });
    fs.renameSync(part, to);
    fs.rmSync(from, { recursive: true });
  }
}

/**
 * @param storage  see storage.js, or null if none is set up
 * @param inUse    (id) => true if a Claude has that chat open or is opening it
 */
export function createArchiver({
  projectsDir, dataDir, storage = null, days = 60, inUse, now = () => Date.now(), log = () => {},
  isAllowed = () => true, // chats whose folder is outside it are never touched or listed
  freeBytes = (dir) => { const s = fs.statfsSync(dir); return s.bavail * s.bsize; },
}) {
  const keyFile = path.join(dataDir, 'key');
  const indexFile = path.join(dataDir, 'index.json');
  const tmpDir = path.join(dataDir, 'tmp');
  const gpgHome = path.join(dataDir, 'gnupg');
  const busy = new Set();
  let queue = Promise.resolve();
  let running = null;

  const index = loadIndex();
  if (storage) {
    fs.rmSync(tmpDir, { recursive: true, force: true }); // left by a crash; the originals are still in place
    for (const d of [dataDir, tmpDir, gpgHome]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  function loadIndex() {
    const empty = { storageId: null, keyHash: null, keySaved: false, auto: false, never: [], chats: {}, lastRun: null };
    try {
      return { ...empty, ...JSON.parse(fs.readFileSync(indexFile, 'utf8')) };
    } catch (e) {
      if (e.code === 'ENOENT') return empty;
      throw e; // never start again with an empty index: it knows where your chats are
    }
  }

  function save() {
    const tmp = `${indexFile}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(index, null, 1));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, indexFile);
  }

  function chatId(id) {
    if (!CHAT_ID.test(String(id))) throw new HttpError(400, 'Invalid session id.');
    return id;
  }

  /** One at a time: they share the disk's free space. */
  function inTurn(id, fn) {
    if (id && busy.has(id)) throw new HttpError(409, 'That chat is already being archived or restored.');
    if (id) busy.add(id);
    const result = queue.then(fn).finally(async () => {
      busy.delete(id);
      // gpg leaves a helper process running for its folder.
      if (storage) await runPipe([['gpgconf', '--homedir', gpgHome, '--kill', 'gpg-agent']]).catch(() => {});
    });
    queue = result.catch(() => {});
    return result;
  }

  // ---------- key ----------
  function key() {
    let k = null;
    try {
      k = fs.readFileSync(keyFile, 'utf8').trim();
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    if (k && (!index.keyHash || sha256(k) === index.keyHash)) return k;
    // Never replace a key that archives may depend on.
    if (index.keyHash) throw new HttpError(500, `The archive key is ${k ? 'damaged' : 'missing'}. Put your saved copy back in ${keyFile}.`);
    k = newKey();
    fs.writeFileSync(keyFile, `${k}\n`, { mode: 0o600, flag: 'wx' });
    return k;
  }

  const gpg = (...args) => ['gpg', '--homedir', gpgHome, '--batch', '--quiet', '--no-tty', '--no-symkey-cache',
    '--pinentry-mode', 'loopback', '--passphrase-file', keyFile, ...args];

  const encrypt = (tarArgs, out) => runPipe([
    ['tar', '-cf', '-', ...tarArgs], ['zstd', '-q', '-10', '-c'],
    gpg('--symmetric', '--cipher-algo', 'AES256', '--compress-algo', 'none', '--output', out),
  ]);
  const decrypt = (file, dir) => runPipe([gpg('--decrypt', file), ['zstd', '-q', '-d', '-c'], ['tar', '-xf', '-', '-C', dir]]);

  // ---------- finding chats ----------
  const isNever = (project, cwd) => index.never.some((f) => isInside(f, cwd) || project === encodeProjectDir(f));

  async function describe(project, id) {
    const s = await summarizeTranscript(path.join(projectsDir, project, `${id}.jsonl`));
    // Opening a chat changes its file's date, so go by its last message. The newest
    // message is at the end; if none is found there, the file's date is the safe choice.
    const last = Date.parse(s.lastTimestamp || '');
    return { id, project, cwd: s.cwd, title: displayTitle(s), lastPrompt: s.lastPrompt, firstPrompt: s.firstPrompt,
      prompts: s.prompts, automated: s.automated, other: s.other, lastUsed: last || s.mtime, size: s.size };
  }

  async function find(id) {
    for (const project of await fsp.readdir(projectsDir).catch(() => [])) {
      if (fs.existsSync(path.join(projectsDir, project, `${id}.jsonl`))) return project;
    }
    return null;
  }

  /** Chats unused for longer than the limit, oldest first. */
  async function due() {
    const out = [];
    for (const project of await fsp.readdir(projectsDir).catch(() => [])) {
      for (const name of await fsp.readdir(path.join(projectsDir, project)).catch(() => [])) {
        const id = CHAT_FILE.exec(name)?.[1];
        if (!id) continue;
        const c = await describe(project, id).catch(() => null);
        if (!c || !c.cwd || !isAllowed(c.cwd) || isNever(project, c.cwd) || now() - c.lastUsed < days * DAY) continue;
        if (index.chats[id]?.state === 'restored' || busy.has(id) || inUse(id)) continue;
        out.push(c);
      }
    }
    return out.sort((a, b) => a.lastUsed - b.lastUsed);
  }

  // ---------- archive ----------
  async function ready() {
    if (!storage) throw new HttpError(409, 'No archive folder is set up yet.');
    if (!index.keySaved) throw new HttpError(409, 'Save the archive key first, in Settings.');
    key();
    await storage.check(index.storageId);
  }

  function checkSpace(bytes) {
    if (freeBytes(dataDir) < bytes + SPARE_BYTES) throw new HttpError(507, 'Not enough free disk space to do this safely.');
  }

  /** Deletes a chat's files, if it's still closed and exactly as it was. No waiting in between. */
  function removeLocal(project, id, expected) {
    const base = path.join(projectsDir, project);
    if (inUse(id)) throw new HttpError(409, 'This chat is open. Close it first.');
    if (signature(base, id) !== expected) throw new HttpError(409, 'This chat changed in the meantime, so it was left alone.');
    const bin = fs.mkdtempSync(path.join(tmpDir, 'old-'));
    return () => {
      move(path.join(base, `${id}.jsonl`), path.join(bin, 'chat'));
      if (fs.existsSync(path.join(base, id))) move(path.join(base, id), path.join(bin, 'files'));
      fs.rmSync(bin, { recursive: true, force: true });
    };
  }

  async function archiveNow(id) {
    const project = await find(id);
    if (!project) throw new HttpError(404, 'Saved session not found.');
    if (inUse(id)) throw new HttpError(409, 'This chat is open. Close it first.');
    const base = path.join(projectsDir, project);
    const chat = await describe(project, id);
    if (!chat.cwd || !isAllowed(chat.cwd)) throw new HttpError(404, 'Saved session not found.');
    const before = signature(base, id);
    const { size, digest } = await contents(base, id);
    checkSpace(size * 1.5);

    const work = fs.mkdtempSync(path.join(tmpDir, 'new-'));
    const name = `${crypto.randomBytes(16).toString('hex')}.tar.zst.gpg`;
    const packed = path.join(work, name);
    try {
      fs.writeFileSync(path.join(work, INFO), JSON.stringify({ ...chat, archivedAt: now() }, null, 1), { mode: 0o600 });
      const names = fs.existsSync(path.join(base, id)) ? [`${id}.jsonl`, id] : [`${id}.jsonl`];
      await encrypt(['-C', work, INFO, '-C', base, '--', ...names], packed);

      const test = path.join(work, 'test');
      fs.mkdirSync(test);
      await decrypt(packed, test);
      if ((await contents(test, id)).digest !== digest) throw new Error('The test restore did not match the chat.');
      fs.rmSync(test, { recursive: true });

      const packedSha = await sha256File(packed);
      const packedSize = fs.statSync(packed).size;
      await storage.put(packed, name);

      const old = index.chats[id];
      try {
        const remove = removeLocal(project, id, before);
        index.chats[id] = { ...chat, size, digest, file: name, sha256: packedSha, packedSize, archivedAt: now(), state: 'archived' };
        try {
          save();
        } catch (e) {
          if (old) index.chats[id] = old;
          else delete index.chats[id];
          throw e;
        }
        remove();
      } catch (e) {
        if (index.chats[id]?.file !== name) await storage.remove(name).catch(() => {});
        throw e;
      }
      if (old) await storage.remove(old.file).catch((e) => log(`could not remove the older archive of ${id}: ${e.message}`));
      log(`archived ${id}`);
      return index.chats[id];
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  // ---------- restore ----------
  async function restoreNow(id) {
    const chat = index.chats[id];
    if (!chat || chat.state !== 'archived' || !isAllowed(chat.cwd)) throw new HttpError(404, 'That chat is not archived.');
    await ready();
    checkSpace(chat.size * 1.2 + chat.packedSize);
    const base = path.join(projectsDir, chat.project);
    if (fs.existsSync(path.join(base, `${id}.jsonl`))) throw new HttpError(409, 'That chat is already on this computer.');
    const work = fs.mkdtempSync(path.join(tmpDir, 'back-'));
    try {
      const packed = path.join(work, 'packed');
      await storage.get(chat.file, packed);
      if ((await sha256File(packed)) !== chat.sha256) throw new StorageError('The archive was changed or damaged in storage, so it was not restored.');
      const out = path.join(work, 'out');
      fs.mkdirSync(out);
      await decrypt(packed, out);
      if ((await contents(out, id)).digest !== chat.digest) throw new Error('The restored chat does not match the original.');
      // Claude deletes old chats by itself. A fresh file date keeps it from taking
      // this one; the app shows the date of the last message.
      const t = new Date(now());
      for (const f of listFiles(out, id)) fs.utimesSync(path.join(out, f), t, t);

      fs.mkdirSync(base, { recursive: true, mode: 0o700 });
      const side = path.join(base, id);
      // Only a crash while archiving leaves these behind, and the archive has them all.
      if (fs.existsSync(side)) move(side, path.join(work, 'leftover'));
      if (fs.existsSync(path.join(out, id))) move(path.join(out, id), side);
      move(path.join(out, `${id}.jsonl`), path.join(base, `${id}.jsonl`));
      Object.assign(chat, { state: 'restored', restoredAt: now() });
      save();
      log(`restored ${id}`);
      return chat;
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  /** Restored chats: used ones are ordinary again, the rest go back when their time is up. */
  async function returnRestored(id) {
    const chat = index.chats[id];
    const base = path.join(projectsDir, chat.project);
    if (!fs.existsSync(path.join(base, `${id}.jsonl`))) {
      // Deleted by someone or by Claude's own cleanup. The archive is still there.
      chat.state = 'archived';
      save();
      return false;
    }
    if ((await describe(chat.project, id)).lastUsed > chat.lastUsed) {
      chat.state = 'active'; // its older archive stays until a newer one replaces it
      save();
      return false;
    }
    if (now() - chat.restoredAt < RESTORED_MS || inUse(id) || isNever(chat.project, chat.cwd)) return false;
    const before = signature(base, id);
    const same = (await contents(base, id)).digest === chat.digest;
    // Opened without a new message still changes the file; archive it afresh. Same if its archive is gone.
    if (!same || !(await storage.has(chat.file, chat.sha256))) {
      await archiveNow(id);
      return true;
    }
    const remove = removeLocal(chat.project, id, before);
    chat.state = 'archived';
    save();
    remove();
    log(`put back ${id}`);
    return true;
  }

  // A crash between saving the index and deleting the original leaves the chat in
  // both places. Nothing was lost: treat it as restored, and it goes back by itself.
  function reconcile() {
    let changed = false;
    for (const [id, c] of Object.entries(index.chats)) {
      if (c.state !== 'archived' || busy.has(id) || !fs.existsSync(path.join(projectsDir, c.project, `${id}.jsonl`))) continue;
      Object.assign(c, { state: 'restored', restoredAt: now() });
      changed = true;
    }
    if (changed) save();
  }

  async function run() {
    const result = { at: now(), archived: 0, returned: 0, failed: 0, error: null };
    const restored = Object.keys(index.chats).filter((id) => index.chats[id].state === 'restored');
    if (!storage || !index.keySaved || (!index.auto && !restored.length)) return null;
    const attempt = async (id, counter, fn) => {
      if (result.error) return;
      try {
        if (await inTurn(id, fn)) result[counter]++;
      } catch (e) {
        if (e instanceof HttpError && e.status === 409) return; // opened or changed just now: next time
        result.failed++;
        log(`archive: ${id}: ${e.message}`);
        if (e instanceof StorageError || e.status === 507) result.error = e.message;
        else result.lastFailure = e.message;
      }
    };
    try {
      await ready();
      for (const id of restored) await attempt(id, 'returned', () => returnRestored(id));
      if (index.auto) for (const c of await due()) await attempt(c.id, 'archived', () => archiveNow(c.id));
    } catch (e) {
      result.error = e.message;
      log(`archive: ${e.message}`);
    }
    index.lastRun = result;
    save();
    return result;
  }

  if (storage) reconcile();

  const pub = ({ id, project, cwd, title, lastPrompt, firstPrompt, prompts, automated, other, lastUsed, size, packedSize, archivedAt }) => (
    { id, project, cwd, title, lastPrompt, firstPrompt, prompts, automated, other, mtime: lastUsed, size, packedSize, archivedAt });
  const archivedChats = () => Object.values(index.chats).filter((c) => c.state === 'archived' && isAllowed(c.cwd));

  return {
    days,
    configured: !!storage,
    get ready() { return !!storage && index.keySaved; },
    /** One run at a time: a slow upload can outlast the hour between them. */
    run() {
      running ??= run().finally(() => { running = null; });
      return running;
    },
    due,
    isArchived: (id) => index.chats[id]?.state === 'archived',
    isBusy: (id) => busy.has(id),
    archive: async (id) => inTurn(chatId(id), async () => { await ready(); return pub(await archiveNow(id)); }),
    restore: async (id) => inTurn(chatId(id), async () => pub(await restoreNow(id))),

    /** When a restored chat goes back, or null if it has been used since or was never archived. */
    returnsAt(id, lastUsed) {
      const c = index.chats[id];
      return c?.state === 'restored' && !(lastUsed > c.lastUsed) ? c.restoredAt + RESTORED_MS : null;
    },

    /** Archived chats to list for this folder, by the same rule as saved ones (see transcripts.js). */
    inFolder: (folder) => archivedChats()
      .filter((c) => c.project === encodeProjectDir(folder) && (c.cwd === folder || encodeProjectDir(c.cwd) !== c.project))
      .map(pub).sort((a, b) => b.mtime - a.mtime),
    all: () => archivedChats().map(pub).sort((a, b) => b.mtime - a.mtime),

    isNever: (folder) => index.never.some((f) => isInside(f, folder)),
    /** The folder the rule was set on: this one, or one above it. */
    neverFrom: (folder) => index.never.find((f) => isInside(f, folder)) || null,
    setNever(folder, on) {
      index.never = index.never.filter((f) => f !== folder);
      if (on) index.never.push(folder);
      save();
    },

    showKey() {
      if (!storage) throw new HttpError(409, 'No archive folder is set up yet.');
      return key();
    },
    /** Nothing can be archived before this: typing the end of the key shows there is a second copy. */
    async confirmKey(ending) {
      const k = this.showKey();
      if (plainKey(ending) !== plainKey(k).slice(-8)) throw new HttpError(400, 'That does not match the last 8 characters of the key.');
      index.storageId ??= crypto.randomUUID();
      await storage.setup(index.storageId);
      Object.assign(index, { keyHash: sha256(k), keySaved: true });
      save();
    },
    setAuto(on) {
      if (on && !this.ready) throw new HttpError(409, 'Save the archive key first.');
      index.auto = on;
      save();
    },

    async status() {
      const chats = archivedChats();
      let problem = null;
      if (storage) await storage.check(index.storageId).catch((e) => { problem = e.message; });
      const sum = (f) => chats.reduce((n, c) => n + f(c), 0);
      return { configured: !!storage, where: storage?.where || null, problem, days, keySaved: index.keySaved, auto: index.auto,
        never: index.never, count: chats.length, size: sum((c) => c.size), packedSize: sum((c) => c.packedSize),
        free: freeBytes(storage ? dataDir : projectsDir), lastRun: index.lastRun };
    },

    /** Something you should know without opening Settings, or null. */
    warning() {
      if (!storage || !index.keySaved) return null;
      const r = index.lastRun;
      if (r?.error) return `Archiving old chats stopped: ${r.error}`;
      if (r?.failed) return `${r.failed === 1 ? 'A chat' : `${r.failed} chats`} could not be archived: ${r.lastFailure}`;
      if (index.auto && freeBytes(dataDir) < LOW_DISK_BYTES) return 'This computer is running low on disk space.';
      return null;
    },
  };
}
