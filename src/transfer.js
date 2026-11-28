'use strict';
/* نقل بيانات المتصفح لجهاز تاني (تصدير / استيراد)
   ملف واحد .alalamy مشفر بباسورد (AES-256-GCM + scrypt) فيه:
   - كل ملفات الإعدادات JSON (العملاء، المفضلة، السجل، التبويبات، الملء التلقائي...)
   - كلمات المرور والأرقام السرية بعد فك تشفير الجهاز القديم (تشفير ويندوز DPAPI مش بيتفك على جهاز تاني)،
     وعلى الجهاز الجديد بتتشفر تاني بتشفير الجهاز ده
   - الكوكيز (تسجيلات الدخول) لكل جلسة: الحساب الرئيسي وكل عميل persist:c_<id>
   - تخزين المواقع (Local Storage / IndexedDB) علشان مواقع زي واتساب ويب تفضل مسجلة
   - الإضافات
   الاستيراد بيتم على مرحلتين: بنجهز كل حاجة في مجلد import-pending وبعدين المتصفح بيعيد تشغيل نفسه،
   وأول ما يفتح (قبل ما أي جلسة تتفتح) بنحط الملفات مكانها ونرجع الكوكيز. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Readable, Writable } = require('stream');
const { pipeline } = require('stream/promises');

const MAGIC = Buffer.from('ALALAMY-BACKUP1\n'); // 16 بايت
const EXT = 'alalamy';
const PENDING = 'import-pending';
// ملفات مش هننقلها: خاصة بالجهاز ده أو كاش بيتعمل لوحده
const SKIP_JSON = new Set(['window.json', 'google-accounts.json', 'quran-reciters.json', 'widgets-cache.json']);
// من مجلد كل جلسة: تخزين المواقع بس (الكوكيز بتتنقل بالـ API لأنها مشفرة بمفتاح الجهاز، والكاش مالوش لازمة)
const PART_DIRS = ['Local Storage', 'IndexedDB', 'Session Storage', 'WebStorage', 'databases',
  'Local Extension Settings', 'Sync Extension Settings', 'Managed Extension Settings', 'Extension State', 'Extension Rules', 'Extension Scripts'];
const ROOT_DIRS = ['Extensions'];
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

function deriveKeys(password, salt) {
  const k = crypto.scryptSync(String(password).normalize('NFC'), salt, 64, SCRYPT);
  return { key: k.subarray(0, 32), check: crypto.createHash('sha256').update(k.subarray(32)).digest() };
}

// أي {enc, v} (تشفير الجهاز) جوه ملف JSON يتفك لنص عادي، وعكسه على الجهاز الجديد
function mapSecrets(value, fn) {
  if (Array.isArray(value)) return value.map(v => mapSecrets(v, fn));
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 2 && typeof value.enc === 'boolean' && typeof value.v === 'string') return fn.out(value);
    if (keys.length === 1 && typeof value.__alalamyPlain === 'string') return fn.in(value.__alalamyPlain);
    const o = {};
    for (const k of keys) o[k] = mapSecrets(value[k], fn);
    return o;
  }
  return value;
}

function walkFiles(dir, base, out) {
  let list = [];
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const d of list) {
    const full = path.join(dir, d.name);
    const rel = base + '/' + d.name;
    if (d.isDirectory()) walkFiles(full, rel, out);
    else if (d.isFile() && d.name !== 'LOCK') out.push({ full, rel });
  }
  return out;
}

// مسار آمن جوه مجلد معين (مايقدرش ملف معدّل يكتب برا مجلد البيانات)
function safeJoin(root, rel) {
  const p = path.resolve(root, ...String(rel).split('/'));
  if (p !== root && !p.startsWith(root + path.sep)) throw new Error('bad path');
  return p;
}

function sleepSync(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ } }
function rmRetry(p) {
  for (let i = 0; i < 40; i++) {
    try { fs.rmSync(p, { recursive: true, force: true }); return; } catch { sleepSync(250); } // النسخة القديمة ممكن لسه بتقفل
  }
}
function moveRetry(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  for (let i = 0; i < 40; i++) {
    try { fs.renameSync(from, to); return; } catch {
      try { fs.cpSync(from, to, { recursive: true, force: true }); rmRetry(from); return; } catch { sleepSync(250); }
    }
  }
}

/* المرحلة التانية من الاستيراد: بتشتغل في أول سطور البرنامج قبل ما أي ملف أو جلسة تتقري.
   ملفات بس (من غير تشفير)؛ الكوكيز بتتحط بعد ما البرنامج يجهز (applyPendingCookies) */
function applyPendingFiles(dataDir) {
  const pend = path.join(dataDir, PENDING);
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(pend, 'ready.json'), 'utf8')); } catch { return null; }
  if (manifest.applied) return manifest;
  try {
    // الجلسات: مجلدات تخزين المواقع بتتبدل بالكامل
    for (const name of manifest.partitions || []) {
      const src = path.join(pend, 'files', 'Partitions', name);
      for (const sub of PART_DIRS) {
        const s = path.join(src, sub);
        if (!fs.existsSync(s)) continue;
        const dst = safeJoin(dataDir, 'Partitions/' + name + '/' + sub);
        rmRetry(dst);
        moveRetry(s, dst);
      }
    }
    for (const d of ROOT_DIRS) {
      const s = path.join(pend, 'files', d);
      if (!fs.existsSync(s)) continue;
      const dst = path.join(dataDir, d);
      rmRetry(dst);
      moveRetry(s, dst);
    }
    // ملفات JSON: جاهزة ومتشفرة بتشفير الجهاز ده من المرحلة الأولى
    const jdir = path.join(pend, 'json');
    for (const f of fs.existsSync(jdir) ? fs.readdirSync(jdir) : []) {
      if (!/^[\w.-]+\.json$/.test(f)) continue;
      const dst = path.join(dataDir, f);
      fs.copyFileSync(path.join(jdir, f), dst + '.imp');
      fs.renameSync(dst + '.imp', dst);
      try { fs.rmSync(dst + '.bak', { force: true }); } catch { /* ignore */ }
    }
    // يفتح بنفس التبويبات اللي كانت مفتوحة على الجهاز القديم
    if (fs.existsSync(path.join(jdir, 'session.json'))) {
      try { fs.rmSync(path.join(dataDir, 'last-session.json'), { force: true }); } catch { /* ignore */ }
      fs.writeFileSync(path.join(dataDir, 'restore-once'), '1');
    }
  } catch (err) {
    manifest.fileError = String(err && err.message || err);
  }
  manifest.applied = true;
  try { fs.writeFileSync(path.join(pend, 'ready.json'), JSON.stringify(manifest)); } catch { /* ignore */ }
  return manifest;
}

function cookieUrl(c) {
  const host = String(c.domain || '').replace(/^\./, '');
  return (c.secure ? 'https://' : 'http://') + host + (c.path || '/');
}
async function setCookies(ses, list) {
  let ok = 0, fail = 0;
  const now = Date.now() / 1000;
  for (const c of list || []) {
    if (!c || !c.name && !c.value) continue;
    if (c.expirationDate && c.expirationDate < now) continue;
    const d = { url: cookieUrl(c), name: c.name, value: c.value, path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httpOnly };
    if (!c.hostOnly && c.domain) d.domain = c.domain;
    if (c.expirationDate) d.expirationDate = c.expirationDate;
    if (c.sameSite) d.sameSite = c.sameSite;
    try { await ses.cookies.set(d); ok++; } catch {
      // __Host- وكوكيز مقسمة: نجرب من غير domain
      try { delete d.domain; await ses.cookies.set(d); ok++; } catch { fail++; }
    }
  }
  return { ok, fail };
}

// بعد app ready وقبل فتح النافذة
async function applyPendingCookies(dataDir, session) {
  const pend = path.join(dataDir, PENDING);
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(pend, 'ready.json'), 'utf8')); } catch { return null; }
  const result = { cookies: 0, failed: 0, fileError: manifest.fileError || null, from: manifest.from || null };
  for (const p of manifest.cookieFiles || []) {
    try {
      const list = JSON.parse(fs.readFileSync(path.join(pend, 'cookies', p.file), 'utf8'));
      const ses = session.fromPartition(p.partition);
      const r = await setCookies(ses, list);
      result.cookies += r.ok; result.failed += r.fail;
      await ses.cookies.flushStore().catch(() => {});
    } catch { /* ignore */ }
  }
  rmRetry(pend); // الكوكيز كانت متخزنة كنص عادي هنا: لازم تتمسح
  try { fs.writeFileSync(path.join(dataDir, 'import-result.json'), JSON.stringify(Object.assign(result, { time: Date.now() }))); } catch { /* ignore */ }
  return result;
}

function listPartitions(dataDir) {
  try {
    return fs.readdirSync(path.join(dataDir, 'Partitions'), { withFileTypes: true })
      .filter(d => d.isDirectory() && /^[\w.-]+$/.test(d.name) && !/^temp_/.test(d.name)).map(d => d.name);
  } catch { return []; }
}

// ---------- التصدير ----------
async function exportTo(file, password, { dataDir, session, decrypt, flush, version, progress }) {
  await flush();
  await new Promise(r => setTimeout(r, 600)); // الكتابات المؤجلة (400ms) تخلص
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const { key, check } = deriveKeys(password, salt);
  const header = Buffer.from(JSON.stringify({ v: 1, salt: salt.toString('base64'), iv: iv.toString('base64'), check: check.toString('base64'), app: version, time: Date.now() }));
  const parts = listPartitions(dataDir);
  if (!parts.includes('default')) parts.unshift('default');
  const stats = { files: 0, bytes: 0, cookies: 0, partitions: parts.length, passwords: 0 };

  const rec = (meta, body) => {
    const h = Buffer.from(JSON.stringify(Object.assign(meta, { n: body.length })));
    const len = Buffer.alloc(4); len.writeUInt32BE(h.length);
    return Buffer.concat([len, h, body]);
  };
  async function* records() {
    yield rec({ t: 'meta' }, Buffer.from(JSON.stringify({ app: version, partitions: parts, time: Date.now() })));
    for (const f of fs.readdirSync(dataDir)) {
      if (!/^[\w.-]+\.json$/.test(f) || SKIP_JSON.has(f)) continue;
      let val;
      try { val = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')); } catch { continue; }
      val = mapSecrets(val, { out: (o) => ({ __alalamyPlain: decrypt(o) }), in: (s) => ({ __alalamyPlain: s }) });
      if (f === 'passwords.json' && Array.isArray(val)) stats.passwords = val.filter(p => !p.never).length;
      yield rec({ t: 'json', name: f }, Buffer.from(JSON.stringify(val)));
    }
    for (const name of parts) {
      const ses = session.fromPartition('persist:' + name);
      let cookies = [];
      try { cookies = await ses.cookies.get({}); } catch { /* ignore */ }
      stats.cookies += cookies.length;
      yield rec({ t: 'cookies', partition: 'persist:' + name }, Buffer.from(JSON.stringify(cookies)));
      try { ses.flushStorageData(); } catch { /* ignore */ }
    }
    const files = [];
    for (const name of parts) for (const sub of PART_DIRS) walkFiles(path.join(dataDir, 'Partitions', name, sub), 'Partitions/' + name + '/' + sub, files);
    for (const d of ROOT_DIRS) walkFiles(path.join(dataDir, d), d, files);
    for (const f of files) {
      let body;
      try { body = await fs.promises.readFile(f.full); } catch { continue; } // ملف مقفول أو اتمسح: نكمل
      stats.files++; stats.bytes += body.length;
      if (progress && stats.files % 25 === 0) progress({ phase: 'export', files: stats.files, bytes: stats.bytes });
      yield rec({ t: 'file', p: f.rel }, body);
    }
    yield rec({ t: 'end' }, Buffer.from(JSON.stringify(stats)));
  }

  const tmp = file + '.part';
  const out = fs.createWriteStream(tmp);
  const lenBuf = Buffer.alloc(4); lenBuf.writeUInt32BE(header.length);
  out.write(Buffer.concat([MAGIC, lenBuf, header]));
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  try {
    await pipeline(Readable.from(records()), zlib.createGzip({ level: 6 }), cipher, out);
    fs.appendFileSync(tmp, cipher.getAuthTag());
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
  stats.size = fs.statSync(file).size;
  return stats;
}

// ---------- الاستيراد: المرحلة الأولى (فك الملف وتجهيزه) ----------
function readHeader(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(20);
    fs.readSync(fd, head, 0, 20, 0);
    if (!head.subarray(0, 16).equals(MAGIC)) return null;
    const hl = head.readUInt32BE(16);
    if (hl > 10000) return null;
    const hb = Buffer.alloc(hl);
    fs.readSync(fd, hb, 0, hl, 20);
    const tag = Buffer.alloc(16);
    fs.readSync(fd, tag, 0, 16, size - 16);
    return { header: JSON.parse(hb.toString('utf8')), start: 20 + hl, end: size - 17, tag };
  } finally { fs.closeSync(fd); }
}

async function prepareImport(file, password, { dataDir, encrypt, progress }) {
  let h;
  try { h = readHeader(file); } catch { h = null; }
  if (!h) return { error: 'not-backup' };
  const salt = Buffer.from(h.header.salt, 'base64');
  const { key, check } = deriveKeys(password, salt);
  if (!crypto.timingSafeEqual(check, Buffer.from(h.header.check, 'base64'))) return { error: 'wrong-password' };

  const pend = path.join(dataDir, PENDING);
  rmRetry(pend);
  fs.mkdirSync(path.join(pend, 'json'), { recursive: true });
  fs.mkdirSync(path.join(pend, 'cookies'), { recursive: true });
  const filesRoot = path.join(pend, 'files');
  const manifest = { partitions: [], cookieFiles: [], from: h.header.app || null, time: Date.now() };
  const stats = { files: 0, bytes: 0, cookies: 0, json: 0 };
  let ended = null;

  let buf = Buffer.alloc(0), cur = null, fd = null, left = 0, body = [];
  const finishRecord = (data) => {
    if (cur.t === 'meta') {
      const m = JSON.parse(data.toString('utf8'));
      manifest.partitions = (m.partitions || []).filter(n => /^[\w.-]+$/.test(n) && !/^temp_/.test(n));
    } else if (cur.t === 'json') {
      if (!/^[\w.-]+\.json$/.test(cur.name) || SKIP_JSON.has(cur.name)) return;
      let val = JSON.parse(data.toString('utf8'));
      val = mapSecrets(val, { out: (o) => o, in: (s) => encrypt(s) });
      if (cur.name === 'settings.json' && val && typeof val === 'object') {
        // مسارات الجهاز القديم ممكن ماتكونش موجودة هنا
        if (val.downloadDir && !fs.existsSync(val.downloadDir)) val.downloadDir = '';
        if (Array.isArray(val.unpackedExtensions)) val.unpackedExtensions = val.unpackedExtensions.filter(x => { try { return fs.existsSync(typeof x === 'string' ? x : x.path); } catch { return false; } });
      }
      fs.writeFileSync(path.join(pend, 'json', cur.name), JSON.stringify(val));
      stats.json++;
    } else if (cur.t === 'cookies') {
      if (!/^persist:[\w.-]+$/.test(cur.partition)) return;
      const f = 'c' + manifest.cookieFiles.length + '.json';
      fs.writeFileSync(path.join(pend, 'cookies', f), data);
      manifest.cookieFiles.push({ partition: cur.partition, file: f });
      try { stats.cookies += JSON.parse(data.toString('utf8')).length; } catch { /* ignore */ }
    } else if (cur.t === 'end') {
      try { ended = JSON.parse(data.toString('utf8')); } catch { ended = {}; }
    }
  };
  const sink = new Writable({
    write(chunk, _enc, cb) {
      try {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        for (;;) {
          if (!cur) {
            if (buf.length < 4) break;
            const hl = buf.readUInt32BE(0);
            if (hl > 1e6) throw new Error('corrupt');
            if (buf.length < 4 + hl) break;
            cur = JSON.parse(buf.subarray(4, 4 + hl).toString('utf8'));
            buf = buf.subarray(4 + hl);
            left = cur.n; body = [];
            if (cur.t === 'file') {
              const rel = String(cur.p || '');
              const okPath = /^Partitions\/[\w.-]+\//.test(rel) ? PART_DIRS.includes(rel.split('/')[2]) : ROOT_DIRS.includes(rel.split('/')[0]);
              if (okPath && !rel.split('/').includes('..')) {
                const dst = safeJoin(filesRoot, rel);
                fs.mkdirSync(path.dirname(dst), { recursive: true });
                fd = fs.openSync(dst, 'w');
              } else fd = -1; // نتجاهله
            }
          }
          const take = Math.min(left, buf.length);
          if (take > 0) {
            const piece = buf.subarray(0, take);
            if (cur.t === 'file') { if (fd >= 0) fs.writeSync(fd, piece); } else body.push(piece);
            buf = buf.subarray(take); left -= take;
          }
          if (left > 0) break;
          if (cur.t === 'file') {
            if (fd >= 0) { fs.closeSync(fd); stats.files++; stats.bytes += cur.n; }
            fd = null;
            if (progress && stats.files % 25 === 0) progress({ phase: 'import', files: stats.files, bytes: stats.bytes });
          } else finishRecord(Buffer.concat(body));
          cur = null;
        }
        cb();
      } catch (err) { cb(err); }
    }
  });
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(h.header.iv, 'base64'));
  decipher.setAuthTag(h.tag);
  try {
    await pipeline(fs.createReadStream(file, { start: h.start, end: h.end }), decipher, zlib.createGunzip(), sink);
    if (!ended) throw new Error('truncated');
  } catch (err) {
    if (fd != null && fd >= 0) try { fs.closeSync(fd); } catch { /* ignore */ }
    rmRetry(pend);
    return { error: 'corrupt', detail: String(err && err.message || err) };
  }
  fs.writeFileSync(path.join(pend, 'ready.json'), JSON.stringify(manifest));
  return Object.assign({ ok: true, from: manifest.from, passwords: ended.passwords || 0, partitions: manifest.partitions.length }, stats);
}

function setup({ ipcMain, app, dialog, session, encrypt, decrypt, flush, getWindow, sendUI, dataDir }) {
  const picked = new Map(); // رقم -> مسار الملف اللي المستخدم اختاره بنفسه
  let busy = false;
  const progress = (p) => { try { sendUI('transfer:progress', p); } catch { /* ignore */ } };
  const docs = () => { try { return app.getPath('desktop'); } catch { return app.getPath('home'); } };

  ipcMain.handle('transfer:export', async (_e, password) => {
    if (busy) return { error: 'busy' };
    if (typeof password !== 'string' || password.length < 4 || password.length > 200) return { error: 'weak-password' };
    const d = new Date(), pad = (n) => String(n).padStart(2, '0');
    const name = `Alalamy-backup-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.${EXT}`;
    const { canceled, filePath } = await dialog.showSaveDialog(getWindow(), {
      title: 'حفظ ملف بيانات المتصفح', defaultPath: path.join(docs(), name), filters: [{ name: 'Alalamy backup', extensions: [EXT] }]
    });
    if (canceled || !filePath) return { canceled: true };
    busy = true;
    try {
      const stats = await exportTo(filePath, password, { dataDir: dataDir(), session, decrypt, flush, version: app.getVersion(), progress });
      return Object.assign({ ok: true, file: filePath }, stats);
    } catch (err) { return { error: 'failed', detail: String(err && err.message || err) }; } finally { busy = false; }
  });

  ipcMain.handle('transfer:pick', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(getWindow(), {
      title: 'اختار ملف بيانات المتصفح', properties: ['openFile'], defaultPath: docs(), filters: [{ name: 'Alalamy backup', extensions: [EXT] }, { name: '*', extensions: ['*'] }]
    });
    if (canceled || !filePaths[0]) return null;
    let h = null;
    try { h = readHeader(filePaths[0]); } catch { /* ignore */ }
    if (!h) return { error: 'not-backup' };
    const token = crypto.randomBytes(8).toString('hex');
    picked.set(token, filePaths[0]);
    return { token, name: path.basename(filePaths[0]), from: h.header.app || '', time: h.header.time || 0, size: fs.statSync(filePaths[0]).size };
  });

  ipcMain.handle('transfer:import', async (_e, token, password) => {
    if (busy) return { error: 'busy' };
    const file = picked.get(token);
    if (!file || typeof password !== 'string') return { error: 'not-backup' };
    busy = true;
    try {
      const r = await prepareImport(file, password, { dataDir: dataDir(), encrypt, progress });
      if (r.ok) picked.delete(token);
      return r;
    } catch (err) { return { error: 'failed', detail: String(err && err.message || err) }; } finally { busy = false; }
  });

  // نتيجة آخر استيراد (بتظهر مرة واحدة بعد إعادة التشغيل)
  ipcMain.handle('transfer:result', () => {
    const f = path.join(dataDir(), 'import-result.json');
    try { const r = JSON.parse(fs.readFileSync(f, 'utf8')); fs.rmSync(f, { force: true }); return r; } catch { return null; }
  });
}

module.exports = { setup, applyPendingFiles, applyPendingCookies, exportTo, prepareImport, EXT };
