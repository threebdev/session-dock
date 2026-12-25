import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createArchiver } from '../lib/archive.js';
import { folderStorage } from '../lib/storage.js';
import { conversationInUse } from '../lib/active.js';
import { summarizeRecords } from '../lib/transcripts.js';

const DAY = 86_400_000;
const START = Date.parse('2026-06-01T00:00:00Z');
const hasTools = ['gpg', 'zstd', 'tar'].every((c) => spawnSync(c, ['--version']).status === 0);
const opts = { skip: hasTools ? false : 'needs gpg, zstd and tar' };

/** A made-up Claude folder, an archive folder and an archiver with a clock that can be moved. */
async function setup({ ready = true, ...extra } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sd-arch-')));
  const t = { root, now: START, open: new Set(), logs: [], projects: path.join(root, 'projects'), store: path.join(root, 'store'), data: path.join(root, 'data') };
  fs.mkdirSync(t.projects);
  fs.mkdirSync(t.store);
  t.storage = folderStorage({ dir: t.store });
  t.make = (more = {}) => createArchiver({
    projectsDir: t.projects, dataDir: t.data, storage: t.storage, days: 60, inUse: (id) => t.open.has(id),
    now: () => t.now, log: (m) => t.logs.push(m), ...extra, ...more,
  });
  t.a = t.make();
  t.chat = (daysAgo, { cwd = '/w/app', text = 'hello' } = {}) => {
    const id = crypto.randomUUID();
    const dir = path.join(t.projects, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    const file = path.join(dir, `${id}.jsonl`);
    fs.mkdirSync(path.join(dir, id, 'subagents'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'memory', 'MEMORY.md'), 'keep me');
    fs.writeFileSync(path.join(dir, id, 'subagents', 'agent-1.jsonl'), 'helper\n');
    const say = (msg, at) => fs.appendFileSync(file, `${JSON.stringify({ type: 'user', cwd, entrypoint: 'cli', timestamp: new Date(at).toISOString(), message: { role: 'user', content: msg } })}\n`);
    say(text, t.now - daysAgo * DAY);
    return { id, dir, file, side: path.join(dir, id), say, raw: fs.readFileSync(file, 'utf8') };
  };
  t.stored = () => fs.readdirSync(t.store).filter((f) => f.endsWith('.gpg'));
  t.saveKey = (a = t.a) => a.confirmKey(a.showKey().slice(-9));
  if (ready) await t.saveKey();
  return t;
}

test('archive and restore: everything comes back, and storage sees only encrypted data', opts, async () => {
  const t = await setup();
  const c = t.chat(70, { text: 'my secret plan' });
  await t.a.archive(c.id);
  assert.equal(fs.existsSync(c.file), false);
  assert.equal(fs.existsSync(c.side), false);
  assert.equal(fs.existsSync(path.join(c.dir, 'memory', 'MEMORY.md')), true, 'memory is left alone');
  const [name] = t.stored();
  assert.match(name, /^[0-9a-f]{32}\.tar\.zst\.gpg$/, 'the name gives nothing away');
  assert.equal(name.includes(c.id.slice(0, 8)), false);
  const listed = t.a.inFolder('/w/app');
  assert.equal(listed[0].title, 'my secret plan');
  assert.equal(listed[0].mtime, START - 70 * DAY);
  assert.deepEqual(t.a.inFolder('/w/other'), []);
  assert.ok(t.a.isArchived(c.id));

  // The documented way to open one without this app.
  const out = path.join(t.root, 'by-hand');
  fs.mkdirSync(out);
  const r = spawnSync('bash', ['-c', 'gpg --homedir "$4" --batch --pinentry-mode loopback --passphrase-file "$1" --decrypt "$2" | zstd -d | tar -x -C "$3"', 'x',
    path.join(t.data, 'key'), path.join(t.store, name), out, path.join(t.data, 'gnupg')]);
  spawnSync('gpgconf', ['--homedir', path.join(t.data, 'gnupg'), '--kill', 'gpg-agent']);
  assert.equal(r.status, 0);
  assert.equal(fs.readFileSync(path.join(out, `${c.id}.jsonl`), 'utf8'), c.raw);

  await t.a.restore(c.id);
  assert.equal(fs.readFileSync(c.file, 'utf8'), c.raw);
  assert.equal(fs.readFileSync(path.join(c.side, 'subagents', 'agent-1.jsonl'), 'utf8'), 'helper\n');
  assert.equal(fs.statSync(c.file).mtimeMs, START, 'a fresh file date, so Claude does not delete it as old');
  assert.equal(t.a.returnsAt(c.id), START + 2 * DAY);
  assert.deepEqual(fs.readdirSync(path.join(t.data, 'tmp')), [], 'no unencrypted copies left behind');
  assert.equal(t.logs.join('\n').includes('secret plan'), false);
});

test('nothing is archived until the key is saved, and a key in use is never replaced', opts, async () => {
  const t = await setup({ ready: false });
  const c = t.chat(70);
  await assert.rejects(t.a.archive(c.id), { status: 409 });
  assert.throws(() => t.a.setAuto(true), { status: 409 });
  await assert.rejects(t.a.confirmKey('AAAA-AAAA'), { status: 400 });
  const key = t.a.showKey();
  assert.match(key, /^([0-9A-Z]{4}-){12}[0-9A-Z]{4}$/);
  assert.equal(fs.statSync(path.join(t.data, 'key')).mode & 0o777, 0o600);
  await t.a.confirmKey(key.slice(-9).toLowerCase());
  await t.a.archive(c.id);

  for (const bad of ['WRONG\n', null]) {
    if (bad) fs.writeFileSync(path.join(t.data, 'key'), bad);
    else fs.rmSync(path.join(t.data, 'key'));
    await assert.rejects(t.a.restore(c.id), /archive key is (damaged|missing)/);
    assert.throws(() => t.a.showKey(), /archive key is/);
  }
  fs.writeFileSync(path.join(t.data, 'key'), key);
  await t.a.restore(c.id);
  assert.equal(fs.readFileSync(c.file, 'utf8'), c.raw);
});

test('automatic runs go by the last message, and skip open chats and "never" folders', opts, async () => {
  const t = await setup();
  const old = t.chat(61);
  const recent = t.chat(59);
  const open = t.chat(90);
  const never = t.chat(90, { cwd: '/w/keep/inner' });
  fs.utimesSync(recent.file, 1, 1); // an old file date doesn't matter if its last message is recent
  t.open.add(open.id);
  t.a.setNever('/w/keep', true);
  assert.deepEqual((await t.a.due()).map((c) => c.id), [old.id]);
  assert.equal(await t.a.run(), null, 'off by default');
  assert.ok(fs.existsSync(old.file));
  t.a.setAuto(true);
  const r = await t.a.run();
  assert.equal(r.archived, 1);
  assert.equal(r.error, null);
  assert.deepEqual([old, recent, open, never].map((c) => fs.existsSync(c.file)), [false, true, true, true]);
  await assert.rejects(t.a.archive(open.id), /open/);
  assert.ok(t.a.isNever('/w/keep/inner'));
  t.a.setNever('/w/keep', false);
  assert.deepEqual((await t.a.due()).map((c) => c.id), [never.id]);
});

test('a restored chat goes back after 2 days unless it is used', opts, async () => {
  const t = await setup();
  const [unused, opened, used] = [t.chat(70), t.chat(70), t.chat(70)];
  for (const c of [unused, opened, used]) await t.a.archive(c.id);
  const before = t.stored();
  for (const c of [unused, opened, used]) await t.a.restore(c.id);
  fs.appendFileSync(opened.file, `${JSON.stringify({ type: 'mode' })}\n`); // what opening without writing does
  t.now += DAY;
  used.say('back to work', t.now);
  assert.equal((await t.a.run()).returned, 0);
  assert.ok(fs.existsSync(unused.file), 'still within 2 days');

  t.now += DAY + 1;
  t.open.add(unused.id);
  await t.a.run();
  assert.ok(fs.existsSync(unused.file), 'not while it is open');
  assert.equal(fs.existsSync(opened.file), false);
  t.open.clear();
  await t.a.run();
  assert.equal(fs.existsSync(unused.file), false);
  assert.equal(t.stored().filter((f) => before.includes(f)).length, 2, 'the unused one needed no new upload; the opened one was replaced');
  await t.a.restore(opened.id);
  assert.match(fs.readFileSync(opened.file, 'utf8'), /"mode"/, 'and kept what was added');

  assert.ok(fs.existsSync(used.file), 'an ordinary chat again');
  assert.equal(t.a.returnsAt(used.id), null);
  t.a.setAuto(true);
  t.now += 58 * DAY;
  await t.a.run();
  assert.ok(fs.existsSync(used.file));
  t.now += 2 * DAY;
  await t.a.run();
  assert.equal(fs.existsSync(used.file), false, '60 days after its last message');
  assert.equal(t.stored().length, 3, 'older archives are replaced, not piled up');
  await t.a.restore(used.id);
  assert.match(fs.readFileSync(used.file, 'utf8'), /back to work/);
});

test('a chat that changes or opens while being archived is kept', opts, async () => {
  const t = await setup();
  const put = t.storage.put;
  const c = t.chat(70);
  for (const interfere of [() => c.say('one more thing', t.now), () => t.open.add(c.id), () => fs.writeFileSync(path.join(c.side, 'new.txt'), 'x')]) {
    t.storage.put = async (...a) => { await put(...a); interfere(); };
    await assert.rejects(t.a.archive(c.id), { status: 409 });
    assert.ok(fs.existsSync(c.file));
    assert.equal(t.a.isArchived(c.id), false);
    assert.deepEqual(t.stored(), []);
  }
});

test('storage trouble never costs a chat', opts, async () => {
  const t = await setup();
  const c = t.chat(70);
  const marker = path.join(t.store, 'session-dock-archive.json');
  t.a.setAuto(true);

  fs.renameSync(marker, `${marker}.away`); // what an unmounted drive looks like
  assert.match((await t.a.run()).error, /may not be mounted/);
  assert.match(t.a.warning(), /may not be mounted/);
  fs.renameSync(`${marker}.away`, marker);

  for (const verifyCommand of ['false {local} {remote}', '/no/such/command {remote}']) {
    const a = t.make({ storage: folderStorage({ dir: t.store, verifyCommand, retryMs: 1 }) });
    await assert.rejects(a.archive(c.id), /could not be confirmed/);
    assert.deepEqual(t.stored(), [], 'an unconfirmed copy is removed');
  }
  // Fails the first time, as a dropped connection does, then works.
  const flaky = path.join(t.root, 'flaky');
  fs.writeFileSync(flaky, '#!/bin/sh\n[ -e "$0.tried" ] || { touch "$0.tried"; exit 1; }\ncmp -s "$1" "$2"\n', { mode: 0o755 });
  await folderStorage({ dir: t.store, verifyCommand: `${flaky} {local} {remote}`, retryMs: 1 }).put(c.file, 'try.gpg');
  assert.equal(fs.readFileSync(path.join(t.store, 'try.gpg'), 'utf8'), c.raw);
  fs.rmSync(path.join(t.store, 'try.gpg'));

  const good = t.make({ storage: folderStorage({ dir: t.store, verifyCommand: 'cmp -s {local} {remote}' }) });

  await assert.rejects(t.make({ freeBytes: () => 1e6 }).archive(c.id), { status: 507 });
  assert.equal(fs.readFileSync(c.file, 'utf8'), c.raw, 'still there after every failure');

  await good.archive(c.id);
  const file = path.join(t.store, t.stored()[0]);
  const bytes = fs.readFileSync(file);
  bytes[bytes.length >> 1] ^= 1;
  fs.writeFileSync(file, bytes);
  await assert.rejects(good.restore(c.id), /changed or damaged/);
  assert.equal(fs.existsSync(c.file), false);
  bytes[bytes.length >> 1] ^= 1;
  fs.writeFileSync(file, bytes);
  await good.restore(c.id);
  assert.equal(fs.readFileSync(c.file, 'utf8'), c.raw);

  // Its archive disappears while it's restored: going back has to upload it again.
  fs.rmSync(file);
  t.now += 3 * DAY;
  assert.equal((await good.run()).failed, 0);
  assert.equal(fs.existsSync(c.file), false);
  await good.restore(c.id);
  assert.equal(fs.readFileSync(c.file, 'utf8'), c.raw);
});

test('a crash after saving the index leaves the chat in place, counted as restored', opts, async () => {
  const t = await setup();
  const c = t.chat(70);
  await t.a.archive(c.id);
  fs.writeFileSync(c.file, c.raw); // as if the delete never happened
  fs.mkdirSync(path.join(t.data, 'tmp', 'new-left'), { recursive: true });
  const again = t.make();
  assert.equal(again.isArchived(c.id), false);
  assert.equal(again.returnsAt(c.id), START + 2 * DAY);
  assert.deepEqual(fs.readdirSync(path.join(t.data, 'tmp')), []);

  fs.writeFileSync(path.join(t.data, 'index.json'), '{"chats":');
  assert.throws(() => t.make(), SyntaxError, 'a damaged index is not replaced by an empty one');
});

test('links in a chat folder stop it from being archived', opts, async () => {
  const t = await setup();
  const c = t.chat(70);
  fs.symlinkSync('/etc/passwd', path.join(c.side, 'link'));
  await assert.rejects(t.a.archive(c.id), /link or special file/);
  assert.ok(fs.existsSync(c.file));
});

test('storage only accepts plain names, and one archive folder has one owner', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-store-'));
  const s = folderStorage({ dir });
  await assert.rejects(s.get('../etc/passwd', path.join(dir, 'x')));
  await assert.rejects(async () => s.remove('a/b'));
  await s.setup('one');
  await s.setup('one');
  await assert.rejects(s.setup('two'), /another Session Dock/);
  await assert.rejects(s.check('two'), /another Session Dock/);
  await assert.rejects(folderStorage({ dir: path.join(dir, 'missing') }).check('one'), /does not exist/);
});

test('a chat counts as in use when any live Claude has it, or is being started with it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-use-'));
  const sessions = path.join(dir, 'sessions');
  const [a, b, c] = [1, 2, 3].map(() => crypto.randomUUID());
  fs.mkdirSync(sessions);
  fs.writeFileSync(path.join(sessions, `${process.pid}.json`), JSON.stringify({ sessionId: a, kind: 'background', entrypoint: 'sdk-ts' }));
  fs.writeFileSync(path.join(sessions, '999999999.json'), JSON.stringify({ sessionId: b }));
  assert.equal(conversationInUse(sessions, a), true, 'also one started by a program');
  assert.equal(conversationInUse(sessions, b), false, 'its Claude is gone');
  fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/bash\nsleep 30; true\n', { mode: 0o755 });
  const proc = spawn(path.join(dir, 'claude'), ['--resume', c], { stdio: 'ignore', detached: true });
  try {
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(conversationInUse(sessions, c), true);
  } finally {
    process.kill(-proc.pid);
  }
  fs.writeFileSync(path.join(sessions, `${process.pid}.json`), '{"sess');
  assert.equal(conversationInUse(sessions, b), true, 'unreadable: cannot be ruled out');
});

test('in a big chat, an old date from its start is not taken for the last message', () => {
  const s = summarizeRecords([{ timestamp: '2026-01-01T00:00:00Z' }], [{ type: 'mode' }], { full: false });
  assert.equal(s.lastTimestamp, null);
});

test('the server refuses to start an archived chat, and shows the key only for the PIN', opts, async () => {
  const t = await setup({ ready: false });
  const claude = path.join(t.root, 'claude');
  fs.mkdirSync(claude);
  fs.renameSync(t.projects, path.join(claude, 'projects'));
  t.projects = path.join(claude, 'projects');
  const folder = path.join(t.root, 'app');
  fs.mkdirSync(folder);
  const c = t.chat(400, { cwd: folder });
  const data = path.join(t.root, 'server-data');
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: path.dirname(import.meta.dirname), stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, SD_PORT: '0', SD_DATA_DIR: data, SD_ROOT: t.root, CLAUDE_CONFIG_DIR: claude, SD_ARCHIVE_DIR: t.store, SD_ARCHIVE_VERIFY: '' },
  });
  try {
    const port = await new Promise((resolve, reject) => {
      srv.stdout.on('data', (d) => { const m = /127\.0\.0\.1:(\d+)/.exec(d); if (m) resolve(m[1]); });
      srv.on('exit', () => reject(new Error('server exited')));
    });
    let cookie = '';
    const call = async (method, url, body) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/${url}`, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
      if (r.headers.get('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
      return { status: r.status, ...(await r.json()) };
    };
    assert.equal((await call('GET', 'archive')).status, 401);
    await call('POST', 'login', { pin: fs.readFileSync(path.join(data, 'first-run-pin.txt'), 'utf8').trim() });
    await call('POST', 'pin', { newPin: '482915' });
    assert.equal((await call('POST', 'archive/key', { pin: '000000' })).key, undefined);
    const { key } = await call('POST', 'archive/key', { pin: '482915' });
    assert.equal((await call('POST', 'archive/chat', { sessionId: c.id })).status, 409);
    assert.equal((await call('POST', 'archive/confirm-key', { ending: key.slice(-9) })).status, 200);
    let s = await call('GET', 'archive');
    assert.deepEqual(s.due.map((x) => x.id), [c.id]);
    assert.equal((await call('POST', 'archive/chat', { sessionId: c.id })).status, 200);
    s = await call('GET', `sessions?path=${encodeURIComponent(folder)}`);
    assert.equal(s.archived[0].id, c.id);
    assert.equal((await call('GET', `folders?path=${encodeURIComponent(folder)}`)).here.saved, 1);
    for (const mode of ['resume', 'new']) {
      const r = await call('POST', 'launch', { path: folder, mode, sessionId: c.id });
      assert.equal(r.status, 409);
      assert.equal(r.archived, true);
    }
    assert.equal((await call('POST', 'archive/restore', { sessionId: c.id })).status, 200);
    s = await call('GET', `sessions?path=${encodeURIComponent(folder)}`);
    assert.equal(s.archived.length, 0);
    assert.ok([...s.main, ...s.other][0].returnsAt);
    assert.equal([...s.main, ...s.other][0].mtime, START - 400 * DAY, 'shown with the date of its last message');
    assert.equal((await call('POST', 'archive/never', { path: folder, on: true })).status, 200);
    assert.equal((await call('GET', `folders?path=${encodeURIComponent(folder)}`)).here.never.on, true);
  } finally {
    srv.kill();
  }
});

test('refuses ids that are not chat ids, and chats outside the allowed folder', async () => {
  const t = await setup({ isAllowed: (p) => !p.includes('outside') });
  for (const bad of ['../x', '-rf', '', 'undefined', undefined]) {
    await assert.rejects(t.a.archive(bad), /Invalid session id/);
    await assert.rejects(t.a.restore(bad), /Invalid session id/);
  }
  const { id } = t.chat(90, { cwd: '/w/outside' });
  await assert.rejects(t.a.archive(id), /not found/);
  assert.equal((await t.a.due()).some((c) => c.id === id), false);
});
