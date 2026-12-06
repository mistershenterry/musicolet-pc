// Uploads a song's own cover (the one shown in the app) to a temporary image host so Discord can display it.
// Discord can only show images that are online. Each cover is uploaded once and its link reused until
// shortly before the host deletes it.
//
// Hosts (the user picks the primary in Settings, default uguu.se; the others are backups, in this order):
//   - uguu.se - deletes files after 3 hours.
//   - Litterbox (litterbox.catbox.moe) - deletes files after 72 hours.
//   - pomf.lain.la - a community host running the same software as uguu.se.
//   - catbox.moe - keeps files permanently (the link is still only reused for a while, like the others).
// A host that fails (blocks uploads with HTTP 403/429, or can't be reached at all) is followed by the next one.
// Every new link is opened once before it's used: uguu.se spreads files over several servers and some of them can be
// broken (the upload works, but the link doesn't load, and Discord then shows a "?" instead of the cover). Such a link
// is thrown away and the cover is uploaded again. Links being reused are checked again every 15 minutes.
const { nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');

const HOSTS = [
  {
    name: 'litterbox',
    reuseMs: 70 * 3600 * 1000, // files live 72 h
    attemptDelaysMs: [0, 3000, 10000], // Litterbox sometimes answers very slowly or with a server error
    async upload(jpeg, signal) {
      const form = new FormData();
      form.append('reqtype', 'fileupload');
      form.append('time', '72h');
      form.append('fileToUpload', new Blob([jpeg], { type: 'image/jpeg' }), 'cover.jpg');
      const res = await fetch('https://litterbox.catbox.moe/resources/internals/api.php', { method: 'POST', body: form, headers: HEADERS, signal });
      const text = (await res.text()).trim();
      if (!res.ok || !/^https:\/\/litter\.catbox\.moe\/[\w.-]+$/.test(text)) throw hostError('Litterbox', res.status, text);
      return text;
    },
  },
  {
    name: 'uguu',
    reuseMs: 2.5 * 3600 * 1000, // files live 3 h
    attemptDelaysMs: [0, 500, 1000, 2000, 3000], // each upload may land on another of its servers
    async upload(jpeg, signal) {
      const form = new FormData();
      form.append('files[]', new Blob([jpeg], { type: 'image/jpeg' }), 'cover.jpg');
      const res = await fetch('https://uguu.se/upload', { method: 'POST', body: form, headers: HEADERS, signal });
      const text = await res.text();
      let url = null;
      try {
        url = JSON.parse(text)?.files?.[0]?.url;
      } catch {
        // not JSON: an error page
      }
      if (!res.ok || !/^https:\/\/[\w.-]*uguu\.se\/[\w.-]+$/.test(url || '')) throw hostError('uguu.se', res.status, text);
      return url;
    },
  },
  {
    name: 'pomf',
    reuseMs: 20 * 3600 * 1000,
    attemptDelaysMs: [0, 2000],
    async upload(jpeg, signal) {
      const form = new FormData();
      form.append('files[]', new Blob([jpeg], { type: 'image/jpeg' }), 'cover.jpg');
      const res = await fetch('https://pomf.lain.la/upload.php', { method: 'POST', body: form, headers: HEADERS, signal });
      const text = await res.text();
      let url = null;
      try {
        url = JSON.parse(text)?.files?.[0]?.url;
      } catch {
        // not JSON: an error page
      }
      if (!res.ok || !/^https:\/\/[\w.-]*lain\.la\/[\w./-]+$/.test(url || '')) throw hostError('pomf.lain.la', res.status, text);
      return url;
    },
  },
  {
    name: 'catbox',
    reuseMs: 20 * 3600 * 1000,
    attemptDelaysMs: [0, 3000],
    async upload(jpeg, signal) {
      const form = new FormData();
      form.append('reqtype', 'fileupload');
      form.append('fileToUpload', new Blob([jpeg], { type: 'image/jpeg' }), 'cover.jpg');
      const res = await fetch('https://catbox.moe/user/api.php', { method: 'POST', body: form, headers: HEADERS, signal });
      const text = (await res.text()).trim();
      if (!res.ok || !/^https:\/\/files\.catbox\.moe\/[\w.-]+$/.test(text)) throw hostError('catbox.moe', res.status, text);
      return text;
    },
  },
];

// Some hosts (pomf.lain.la) drop requests that carry Node's default user agent.
const HEADERS = { 'user-agent': 'MusicoletPC' };
const UPLOAD_TIMEOUT_MS = 45000; // uploads normally take 1-15 s but can take longer
const FAIL_RETRY_MS = 60 * 1000; // after every host failed, try again a minute later
const BLOCKED_PAUSE_MS = 30 * 60 * 1000; // a host that answered 403/429 is skipped for 30 minutes
const MAX_SIZE = 512; // Discord shows covers small; this keeps uploads quick
const CHECK_TIMEOUT_MS = 10000;
const RECHECK_MS = 15 * 60 * 1000; // links being reused are opened again this often

// Does the link really load (the way Discord will fetch it)? A couple of tries, as a brand-new file can lag a moment.
async function loads(url) {
  for (const delay of [0, 2000]) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    try {
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
      const type = res.headers.get('content-type') || '';
      await res.body?.cancel().catch(() => {});
      if (res.ok && type.startsWith('image/')) return true;
    } catch {
      // unreachable (e.g. a broken server): try again / give up below
    }
  }
  return false;
}

function hostError(host, status, body) {
  const title = /<title>(.*?)<\/title>/i.exec(body)?.[1];
  const err = new Error(`${host} answered HTTP ${status}: ${(title || body).replace(/\s+/g, ' ').trim().slice(0, 120)}`);
  err.status = status;
  return err;
}

class CoverUploader {
  constructor(coverDir, cacheFile) {
    this.coverDir = coverDir;
    this.file = cacheFile;
    this.pending = new Map();
    this.blockedUntil = {}; // host name -> time until which it is skipped
    try {
      this.cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    } catch {
      this.cache = {};
    }
  }

  // Covers are rewritten in place when tags are edited, so the key includes the file's modified time.
  key(name) {
    const file = path.join(this.coverDir, path.basename(name));
    try {
      return { file, key: `${path.basename(name)}@${Math.round(fs.statSync(file).mtimeMs)}` };
    } catch {
      return { file, key: null };
    }
  }

  reuseMs(entry) {
    return (HOSTS.find((h) => h.name === entry.host) || HOSTS[0]).reuseMs;
  }

  // Cached result without uploading: a URL, null (recent failure), or undefined (not uploaded yet).
  peek(name) {
    const { key } = this.key(name);
    if (!key) return null;
    const hit = this.cache[key];
    if (!hit) return undefined;
    if (!hit.url) return Date.now() - hit.at < FAIL_RETRY_MS ? null : undefined;
    return Date.now() - hit.at < this.reuseMs(hit) ? hit.url : undefined;
  }

  // A link in use that's due to be opened again (get() does that, and uploads anew if it stopped loading).
  isDue(name) {
    const { key } = this.key(name);
    const hit = key && this.cache[key];
    return !!hit?.url && Date.now() - (hit.checkedAt || hit.at) >= RECHECK_MS;
  }

  // primary: name of the host to try first ('uguu', 'litterbox', 'pomf' or 'catbox'); the rest follow in HOSTS order.
  async get(name, primary) {
    const cached = this.peek(name);
    if (cached !== undefined && !this.isDue(name)) return cached;
    const { file, key } = this.key(name);
    if (this.pending.has(key)) return this.pending.get(key);
    const old = this.cache[key];
    const job = (async () => {
      if (old?.url && Date.now() - old.at < this.reuseMs(old)) {
        if (await loads(old.url)) {
          old.checkedAt = Date.now();
          return old.url;
        }
        if (process.env.MUSICOLET_PC_DEBUG) console.log('[cover link stopped loading]', old.url);
      }
      const { url, host } = await this.uploadAnywhere(file, primary);
      this.cache[key] = { url, host, at: Date.now() };
      return url;
    })()
      .catch((err) => {
        const error = [err?.message, err?.cause?.message].filter(Boolean).join(': ');
        if (process.env.MUSICOLET_PC_DEBUG) console.log('[cover upload failed]', error);
        // The reason is kept in discord-uploads.json to make failures easy to diagnose.
        this.cache[key] = { url: null, at: Date.now(), error };
        return null;
      })
      .finally(() => {
        this.pending.delete(key);
        this.prune();
        this.save();
      });
    this.pending.set(key, job);
    return job;
  }

  async uploadAnywhere(file, primary = 'uguu') {
    const jpeg = this.prepare(file);
    const errors = [];
    const order = [...HOSTS].sort((a, b) => (b.name === primary) - (a.name === primary));
    for (const host of order) {
      if ((this.blockedUntil[host.name] || 0) > Date.now()) {
        errors.push(`${host.name} skipped (it refused uploads recently)`);
        continue;
      }
      for (const delay of host.attemptDelaysMs) {
        if (delay) await new Promise((r) => setTimeout(r, delay));
        try {
          const url = await host.upload(jpeg, AbortSignal.timeout(UPLOAD_TIMEOUT_MS));
          if (process.env.MUSICOLET_PC_DEBUG) console.log(`[cover uploaded to ${host.name}]`, url);
          if (!(await loads(url))) throw new Error(`${host.name} gave a link that doesn't load (${new URL(url).host})`);
          return { url, host: host.name };
        } catch (err) {
          errors.push([err?.message, err?.cause?.code || err?.cause?.message].filter(Boolean).join(': '));
          // No answer at all (the host is down or blocks this connection): asking again won't help, use the next one.
          if (err.name === 'TypeError' && err.message === 'fetch failed') break;
          if (err.status === 403 || err.status === 429) {
            // Blocked or rate limited: asking again only prolongs it, so use the next host for a while.
            this.blockedUntil[host.name] = Date.now() + BLOCKED_PAUSE_MS;
            break;
          }
        }
      }
    }
    throw new Error(errors.join(' | '));
  }

  prepare(file) {
    let img = nativeImage.createFromPath(file);
    if (img.isEmpty()) throw new Error('unreadable image');
    const { width, height } = img.getSize();
    if (Math.max(width, height) > MAX_SIZE) {
      img = width >= height ? img.resize({ width: MAX_SIZE, quality: 'best' }) : img.resize({ height: MAX_SIZE, quality: 'best' });
    }
    return img.toJPEG(88);
  }

  // Forget links that have expired anyway.
  prune() {
    const now = Date.now();
    for (const [k, v] of Object.entries(this.cache)) {
      if (now - v.at > (v.url ? this.reuseMs(v) : FAIL_RETRY_MS)) delete this.cache[k];
    }
  }

  save() {
    try {
      fs.writeFileSync(this.file, JSON.stringify(this.cache));
    } catch {
      // cache is only an optimization
    }
  }
}

module.exports = { CoverUploader };
