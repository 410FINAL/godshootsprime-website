/* Client portal API (Vercel serverless function).

   Everything private lives in the PORTAL Backblaze bucket:
     data/settings.json                         site text and options
     data/clients/<folder>.json                 one record per client or event
     data/contracts/<folder>/<id>.json          contracts (+ <id>.signed marker once signed)
     data/messages/<folder>/<time>-<from>-<id>.json
     data/inquiries/<time>-<id>.json            inquiries from the main site's form
     photos/<folder>/<proofs|finals|downloads>/<file>      originals
     photos/<folder>/<section>/_t/<file>.jpg    900px preview, _v/ 2000px view (made at upload)

   The browser never sees Backblaze keys. It gets short-lived signed links,
   and every rule (passwords, Google sign-in, download limits, the download
   timer, who can see what) is checked here. */
import { PutBucketCorsCommand } from "@aws-sdk/client-s3";
import {
  portalBucket, siteBucket, makeBucket, signToken, readToken, sameSecret, uid, HttpError, send, readBody
} from "./_lib.js";
import {
  CATEGORIES, IMAGE as SITE_IMAGE, SETTINGS_KEY, build, publish, cleanSettings, folderFor, versionOf, imgLink
} from "./_portfolio.js";

const env = process.env;
const SECTIONS = ["proofs", "finals", "downloads"];
const DAY = 864e5;
const IMAGE = /\.(jpe?g|png|webp|gif|heic|tiff?)$/i;

/* Fields the photographer edits; everything else on a client record is managed here. */
const ADMIN_FIELDS = ["name", "password", "shoot", "location", "date", "pick", "downloadLimit", "downloadDays",
  "timer", "shareToken", "text", "emails", "firstLogin", "downloaded", "selection", "picks",
  "folders", "photoFolders", "showFolders", "autoSort"];

export default async function handler(req, res) {
  try {
    if (req.method !== "POST") throw new HttpError(405, "Use POST");
    const b = portalBucket();
    const body = await readBody(req);
    if (body.action === "ping") return send(res, 200, { ok: true, ready: !!b, google: env.GOOGLE_CLIENT_ID || "" });
    if (!b) throw new HttpError(503, "Storage isn't connected yet. Add the Backblaze settings in Vercel.");
    const who = readToken(req.headers.authorization);
    const fn = ACTIONS[body.action];
    if (!fn) throw new HttpError(400, "Unknown action");
    const out = await fn({ b, body, who, req });
    send(res, 200, out === undefined ? { ok: true } : out);
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    send(res, e.status || 500, { error: e instanceof HttpError ? e.message : "Something went wrong. Try again." });
  }
}

/* ---------- Access checks ---------- */
function admin(who) { if (!who || who.role !== "admin") throw new HttpError(401, "Please sign in again."); }
/* The signed-in client (or guest on a share link) may only touch their own folder; the admin may touch any. */
function access(who, folder) {
  if (!who) throw new HttpError(401, "Please sign in again.");
  if (who.role === "admin") return "admin";
  if ((who.role === "client" || who.role === "guest") && who.id === folder) return who.role;
  throw new HttpError(403, "This gallery belongs to someone else.");
}
function site() {
  const sb = siteBucket();
  if (!sb) throw new HttpError(503, "The website bucket isn't connected. Add SITE_BUCKET in Vercel.");
  return sb;
}
/* A photo in one of the website bucket's category folders. */
function siteKeyOk(key) {
  key = String(key || "");
  const parts = key.split("/");
  if (parts.length < 2 || !CATEGORIES.includes(parts[0].toLowerCase()) || parts.slice(1, -1).some(p => !p || p[0] === "_") || !SITE_IMAGE.test(key) || key.includes("..")) throw new HttpError(400, "Bad photo");
  return key;
}
function folderOk(id) { if (!/^[a-z0-9-]{1,80}$/.test(id || "")) throw new HttpError(400, "Bad folder"); return id; }

/* ---------- Records ---------- */
const clientKey = id => `data/clients/${id}.json`;
async function getClient(b, id) {
  const c = await b.getJSON(clientKey(folderOk(id)));
  if (!c) throw new HttpError(404, "That gallery no longer exists.");
  return c;
}
async function allClients(b) {
  const { keys } = await b.list("data/clients/");
  const out = await Promise.all(keys.filter(k => k.key.endsWith(".json")).map(k => b.getJSON(k.key)));
  return out.filter(Boolean);
}
/* What a client or guest is allowed to see about their own folder. */
function forClient(c, role) {
  const keep = ["id", "name", "shoot", "location", "date", "pick", "downloadLimit", "timer", "downloadDays",
    "text", "firstLogin", "createdAt", "showFolders"];
  const o = {};
  keep.forEach(k => { o[k] = c[k]; });
  o.folders = c.showFolders === false ? [] : (c.folders || []).map(f => ({ id: f.id, name: f.name }));
  if (role === "client") {
    o.picks = c.picks || []; o.selection = c.selection || null; o.downloaded = c.downloaded || [];
    o.password = c.password; // they signed in with it, or need it as a backup
  } else { o.picks = []; o.selection = null; o.downloaded = []; }
  return o;
}
function windowOf(c, settings) {
  const days = c.downloadDays || settings.downloadDays || 14;
  if (c.timer === false || !c.firstLogin) return { open: true };
  return { open: Date.now() < c.firstLogin + days * DAY };
}
async function settingsOf(b) { return (await b.getJSON("data/settings.json")) || {}; }
function slug(s) { return String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "client"; }

async function startSession(b, c, role) {
  if (role === "client" && !c.firstLogin) { c.firstLogin = Date.now(); await b.putJSON(clientKey(c.id), c); }
  return { token: signToken({ role, id: c.id }, 12), client: forClient(c, role) };
}
const pause = () => new Promise(r => setTimeout(r, 500));

/* ---------- Google sign-in: check the ID token with Google, then match the email to folders ---------- */
async function googleEmail(credential) {
  if (!env.GOOGLE_CLIENT_ID) throw new HttpError(400, "Google sign-in isn't set up yet.");
  const r = await fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(credential || ""));
  const t = r.ok ? await r.json() : null;
  if (!t || t.aud !== env.GOOGLE_CLIENT_ID || String(t.email_verified) !== "true" || +t.exp * 1000 < Date.now()) {
    throw new HttpError(401, "Google sign-in didn't go through. Try again.");
  }
  return String(t.email).toLowerCase();
}

/* ---------- Photos ---------- */
function photoKeyOk(folder, key) {
  const m = new RegExp(`^photos/${folder}/(proofs|finals|downloads)/([^/]+)$`).exec(key || "");
  if (!m) throw new HttpError(400, "Bad photo");
  return { section: m[1], name: m[2] };
}
/* Camera folders: the client record keeps the list of folders and which folder each photo is in,
   keyed "<section>/<file name>", so photos never have to move inside the bucket. */
function cleanFolders(list) {
  return [].concat(list || []).slice(0, 60).map(f => ({
    id: String(f && f.id || "").replace(/[^a-z0-9-]/gi, "").slice(0, 40),
    name: String(f && f.name || "").replace(/\s+/g, " ").trim().slice(0, 60)
  })).filter(f => f.id && f.name);
}
function cleanPhotoFolders(map, folders) {
  const ids = new Set(folders.map(f => f.id)), out = {};
  Object.entries(map && typeof map === "object" ? map : {}).slice(0, 20000).forEach(([k, v]) => {
    if (/^(proofs|finals|downloads)\/[^/]{1,200}$/.test(k) && ids.has(v)) out[k] = v;
  });
  return out;
}
const resized = (key, w) => `/api/img?w=${w}&t=${signToken({ k: key }, 6)}`;
async function listPhotos(b, folder, sections, map) {
  const { keys } = await b.list(`photos/${folder}/`);
  const have = new Set(keys.map(k => k.key));
  const out = [];
  for (const k of keys) {
    const m = /^photos\/[^/]+\/(proofs|finals|downloads)\/([^/]+)$/.exec(k.key);
    if (!m || !sections.includes(m[1]) || !IMAGE.test(m[2])) continue;
    const t = `photos/${folder}/${m[1]}/_t/${m[2]}.jpg`, v = `photos/${folder}/${m[1]}/_v/${m[2]}.jpg`;
    out.push({
      id: k.key, clientId: folder, section: m[1], name: m[2], size: k.size, folder: (map || {})[m[1] + "/" + m[2]] || null,
      /* No small copy saved (its preview failed at upload): resize the camera file on the server
         rather than sending a phone the full ~20 MB original. */
      thumbUrl: have.has(t) ? await b.signGet(t, 6 * 3600) : resized(k.key, 1200),
      viewUrl: have.has(v) ? await b.signGet(v, 6 * 3600) : resized(k.key, 2400)
    });
  }
  return out.sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true }));
}

/* ---------- Messages ---------- */
function parseMsgKey(key) {
  const m = /^data\/messages\/([^/]+)\/(\d{13})-(client|admin)-([^/.]+)\.json$/.exec(key);
  return m && { clientId: m[1], at: +m[2], from: m[3], id: m[4], key };
}
function readFor(c, m) { return m.from === "client" ? m.at <= (c.adminReadAt || 0) : m.at <= (c.clientReadAt || 0); }

const ACTIONS = {
  /* ----- Sign in ----- */
  async adminLogin({ body }) {
    if (!env.ADMIN_PASSWORD) throw new HttpError(503, "Set ADMIN_PASSWORD in Vercel first.");
    if (!sameSecret(body.password || "", env.ADMIN_PASSWORD)) { await pause(); throw new HttpError(401, "That isn't the admin password."); }
    return { token: signToken({ role: "admin" }, 12) };
  },
  async clientLogin({ b, body }) {
    const pw = String(body.password || "").trim();
    const c = pw && (await allClients(b)).find(x => x.password && sameSecret(x.password, pw));
    if (!c) { await pause(); throw new HttpError(401, "That password doesn't match a gallery."); }
    return startSession(b, c, "client");
  },
  async shareLogin({ b, body }) {
    const c = body.token && (await allClients(b)).find(x => x.shareToken && x.shareToken === body.token);
    if (!c) throw new HttpError(404, "That share link has been turned off.");
    return startSession(b, c, "guest");
  },
  async googleLogin({ b, body }) {
    const email = await googleEmail(body.credential);
    const mine = (await allClients(b)).filter(c => (c.emails || []).includes(email))
      .sort((x, y) => (y.createdAt || 0) - (x.createdAt || 0));
    if (!mine.length) throw new HttpError(404, `No gallery is set up for ${email} yet. Check with your photographer, or use your gallery password.`);
    if (mine.length > 1) {
      return { choose: mine.map(c => ({ id: c.id, name: c.name, shoot: c.shoot, date: c.date })),
        ticket: signToken({ role: "chooser", ids: mine.map(c => c.id) }, 0.25) };
    }
    return startSession(b, mine[0], "client");
  },
  /* After Google sign-in matched more than one folder. */
  async chooseGallery({ b, body }) {
    const t = readToken(body.ticket);
    if (!t || t.role !== "chooser" || !t.ids.includes(body.id)) throw new HttpError(401, "Please sign in again.");
    return startSession(b, await getClient(b, body.id), "client");
  },

  /* ----- Inquiries from the main site (no sign-in). Saved here so none is lost even before
     an email service is set up; the admin portal lists them under Inquiries. ----- */
  async inquiry({ b, body }) {
    const d = body.inquiry && typeof body.inquiry === "object" ? body.inquiry : null;
    if (!d || body.website) return { ok: true }; // empty, or the hidden spam field was filled in
    const clean = {};
    Object.entries(d).slice(0, 40).forEach(([k, v]) => {
      const key = String(k).slice(0, 60);
      if (key) clean[key] = String(v == null ? "" : v).slice(0, 4000);
    });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean.email || "")) throw new HttpError(400, "Enter a valid email address.");
    const at = Date.now();
    await b.putJSON(`data/inquiries/${at}-${uid()}.json`, { ...clean, receivedAt: at });
    /* Also email it through the Formspree link in the admin settings, if one is set. Best effort. */
    const s = await settingsOf(b).catch(() => ({}));
    if (s.selectionEndpoint && /^https:\/\/formspree\.io\//.test(s.selectionEndpoint)) {
      await fetch(s.selectionEndpoint, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(clean)
      }).catch(() => {});
    }
    return { ok: true, emailed: !!s.selectionEndpoint };
  },
  /* ----- Print Archive "coming soon" sign-ups (no sign-in). Kept in the bucket as a backup and
     sent to dave's Google Sheet through the Apps Script link in Site text & settings. ----- */
  async printSignup({ b, body }) {
    if (body.website) return { ok: true }; // the hidden spam field was filled in
    const email = String(body.email || "").trim().slice(0, 200);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new HttpError(400, "Enter a valid email address.");
    const row = { email, name: String(body.name || "").trim().slice(0, 120), source: "Print Archive", at: new Date().toISOString() };
    await b.putJSON(`data/print-list/${Date.now()}-${uid()}.json`, row);
    const s = await settingsOf(b).catch(() => ({}));
    if (s.printSheetEndpoint && /^https:\/\/script\.google\.com\/macros\/s\//.test(s.printSheetEndpoint)) {
      await fetch(s.printSheetEndpoint, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(row),
        signal: AbortSignal.timeout(8000)
      }).catch(e => console.error("sheet", e));
    }
    return { ok: true };
  },
  async listInquiries({ b, who }) {
    admin(who);
    const { keys } = await b.list("data/inquiries/");
    const recent = keys.filter(k => k.key.endsWith(".json")).sort((x, y) => y.key.localeCompare(x.key)).slice(0, 200);
    const docs = await Promise.all(recent.map(k => b.getJSON(k.key).then(d => d && { id: k.key.split("/").pop().replace(/\.json$/, ""), ...d })));
    return docs.filter(Boolean);
  },
  async deleteInquiry({ b, body, who }) {
    admin(who);
    const id = String(body.id || "");
    if (!/^\d{13}-[a-z0-9]+$/.test(id)) throw new HttpError(400, "Bad inquiry");
    await b.del(`data/inquiries/${id}.json`);
  },

  /* ----- A light check for the client gallery: counts only, read from file names
     (one listing each, no file downloads), so an open gallery costs Backblaze almost nothing. ----- */
  async poll({ b, body, who }) {
    const role = access(who, body.clientId);
    if (role === "guest") return { messages: 0, contracts: 0, signed: 0, lastAt: 0 };
    const id = folderOk(body.clientId);
    const [msgs, ks] = await Promise.all([b.list(`data/messages/${id}/`), b.list(`data/contracts/${id}/`)]);
    const metas = msgs.keys.map(k => parseMsgKey(k.key)).filter(Boolean);
    return {
      messages: metas.length,
      lastAt: metas.reduce((m, x) => Math.max(m, x.at), 0),
      contracts: ks.keys.filter(k => k.key.endsWith(".json")).length,
      signed: ks.keys.filter(k => k.key.endsWith(".signed")).length
    };
  },

  /* ----- Settings ----- */
  async settings({ b, who }) {
    const s = await settingsOf(b);
    s.adminHash = "server";
    s.googleClientId = env.GOOGLE_CLIENT_ID || "";
    if (!who || who.role !== "admin") delete s.contractTemplate;
    return s;
  },
  async saveSettings({ b, body, who }) {
    admin(who);
    const s = body.settings || {};
    delete s.adminHash; delete s.googleClientId;
    await b.putJSON("data/settings.json", s);
  },

  /* ----- Clients ----- */
  async listClients({ b, who }) { admin(who); return allClients(b); },
  async getClient({ b, body, who }) {
    const role = access(who, body.id);
    const c = await getClient(b, body.id);
    return role === "admin" ? c : forClient(c, role);
  },
  async newClient({ b, body, who }) {
    admin(who);
    let id = slug(body.name), n = 1;
    while (await b.getJSON(clientKey(id))) id = slug(body.name) + "-" + (++n);
    const c = {
      id, name: String(body.name || "Untitled"), password: body.password || "", shoot: "", location: "", date: "",
      pick: 0, downloadLimit: 0, downloaded: [], timer: true, shareToken: "", downloadDays: null, text: {},
      picks: [], selection: null, firstLogin: null, emails: [], createdAt: Date.now(),
      folders: [], photoFolders: {}, showFolders: true, autoSort: true
    };
    await b.putJSON(clientKey(id), c);
    return c;
  },
  /* Admin sends only the fields it changed, so a client's picks made meanwhile aren't overwritten. */
  async saveClient({ b, body, who }) {
    const role = access(who, body.id);
    const c = await getClient(b, body.id);
    const ch = body.changes || {};
    if (role === "admin") {
      if (ch.password) {
        const clash = (await allClients(b)).some(o => o.id !== c.id && o.password === ch.password);
        if (clash) throw new HttpError(409, "Another folder already uses this password.");
      }
      ADMIN_FIELDS.forEach(k => { if (k in ch) c[k] = ch[k]; });
      if ("emails" in ch) c.emails = [].concat(ch.emails || []).map(e => String(e).trim().toLowerCase()).filter(Boolean);
      if ("folders" in ch || "photoFolders" in ch) {
        c.folders = cleanFolders(c.folders);
        c.photoFolders = cleanPhotoFolders(c.photoFolders, c.folders);
      }
    } else if (role === "client") {
      if ("picks" in ch) {
        const picks = [].concat(ch.picks || []).map(String);
        if (c.pick && picks.length > c.pick) throw new HttpError(400, `You can choose up to ${c.pick}.`);
        c.picks = picks;
      }
      if ("selection" in ch && ch.selection) {
        c.selection = { frames: [].concat(ch.selection.frames || []).map(String), note: String(ch.selection.note || "").slice(0, 4000), sentAt: Date.now() };
      }
    } else throw new HttpError(403, "Guests can't change this gallery.");
    await b.putJSON(clientKey(c.id), c);
    return role === "admin" ? c : forClient(c, role);
  },
  async deleteClient({ b, body, who }) {
    admin(who);
    const id = folderOk(body.id);
    for (const prefix of [`photos/${id}/`, `data/contracts/${id}/`, `data/messages/${id}/`]) {
      const { keys } = await b.list(prefix);
      for (let i = 0; i < keys.length; i += 20) await Promise.all(keys.slice(i, i + 20).map(k => b.del(k.key)));
    }
    await b.del(clientKey(id));
  },

  /* ----- Photos ----- */
  async listPhotos({ b, body, who }) {
    const role = access(who, body.clientId);
    let sections = body.section ? [body.section] : SECTIONS;
    if (role === "guest") sections = sections.filter(s => s !== "proofs");
    const c = await getClient(b, body.clientId);
    const map = role === "admin" || c.showFolders !== false ? c.photoFolders : null;
    return listPhotos(b, body.clientId, sections.filter(s => SECTIONS.includes(s)), map);
  },
  /* A short-lived download link, after checking the timer and the download limit. */
  async download({ b, body, who }) {
    const role = access(who, body.clientId);
    const { section, name } = photoKeyOk(body.clientId, body.id);
    if (role !== "admin") {
      const c = await getClient(b, body.clientId);
      if (section === "proofs") throw new HttpError(403, "Proofs are for choosing, not downloading.");
      if (section === "finals" && !windowOf(c, await settingsOf(b)).open) throw new HttpError(403, "The download window has closed.");
      if (section === "downloads" && role === "client" && c.downloadLimit) {
        const got = c.downloaded || [];
        if (!got.includes(name)) {
          if (got.length >= c.downloadLimit) throw new HttpError(403, `You've used all ${c.downloadLimit} downloads.`);
          c.downloaded = got.concat(name);
          await b.putJSON(clientKey(c.id), c);
        }
      }
    }
    return { url: await b.signGet(body.id, 600, name) };
  },
  /* Upload links for the original plus the two preview sizes the browser makes. */
  async uploadUrls({ b, body, who }) {
    admin(who);
    const folder = folderOk(body.clientId);
    if (!SECTIONS.includes(body.section)) throw new HttpError(400, "Bad section");
    const name = String(body.name || "photo.jpg").replace(/[\/\\]/g, "-").replace(/^\.+/, "").slice(0, 180) || "photo.jpg";
    const base = `photos/${folder}/${body.section}/`;
    return {
      id: base + name, name,
      original: await b.signPut(base + name, body.type || "image/jpeg"),
      thumb: await b.signPut(`${base}_t/${name}.jpg`, "image/jpeg"),
      view: await b.signPut(`${base}_v/${name}.jpg`, "image/jpeg")
    };
  },
  /* Move photos to another section (e.g. Proofs to Finals) without uploading them again:
     the camera file and its two previews are copied inside the bucket, then the old ones removed. */
  async movePhotos({ b, body, who }) {
    admin(who);
    const folder = folderOk(body.clientId);
    if (!SECTIONS.includes(body.to)) throw new HttpError(400, "Bad section");
    const ids = [].concat(body.ids || []).slice(0, 25);
    const { keys } = await b.list(`photos/${folder}/`);
    const have = new Set(keys.map(k => k.key));
    const moved = [];
    for (const id of ids) {
      const { section, name } = photoKeyOk(folder, id);
      if (section === body.to || !have.has(id)) continue;
      const from = `photos/${folder}/${section}/`, to = `photos/${folder}/${body.to}/`;
      const pairs = [[id, to + name], [`${from}_t/${name}.jpg`, `${to}_t/${name}.jpg`], [`${from}_v/${name}.jpg`, `${to}_v/${name}.jpg`]]
        .filter(([src]) => have.has(src));
      await Promise.all(pairs.map(([src, dst]) => b.copy(src, dst)));
      await Promise.all(pairs.map(([src]) => b.del(src)));
      moved.push({ from: id, id: to + name, section: body.to, name });
    }
    return { moved };
  },
  async deletePhoto({ b, body, who }) {
    admin(who);
    const folder = String(body.id || "").split("/")[1];
    const { section, name } = photoKeyOk(folder, body.id);
    const base = `photos/${folder}/${section}/`;
    await Promise.all([b.del(body.id), b.del(`${base}_t/${name}.jpg`), b.del(`${base}_v/${name}.jpg`)]);
  },

  /* ----- Contracts ----- */
  async listContracts({ b, body, who }) {
    const role = access(who, body.clientId);
    if (role === "guest") return [];
    const { keys } = await b.list(`data/contracts/${folderOk(body.clientId)}/`);
    const docs = await Promise.all(keys.filter(k => k.key.endsWith(".json")).map(k => b.getJSON(k.key)));
    return docs.filter(Boolean).sort((x, y) => x.sentAt - y.sentAt);
  },
  async sendContract({ b, body, who }) {
    admin(who);
    const k = { id: uid(), clientId: folderOk(body.clientId), title: String(body.title || "Agreement").slice(0, 200),
      body: String(body.body || "").slice(0, 100000), status: "sent", sentAt: Date.now(), signedAt: null, signature: null };
    await b.putJSON(`data/contracts/${k.clientId}/${k.id}.json`, k);
    return k;
  },
  async signContract({ b, body, who, req }) {
    const role = access(who, body.clientId);
    if (role !== "client") throw new HttpError(403, "Only the client can sign.");
    const key = `data/contracts/${folderOk(body.clientId)}/${String(body.id).replace(/[^a-z0-9]/g, "")}.json`;
    const k = await b.getJSON(key);
    if (!k) throw new HttpError(404, "That contract was withdrawn.");
    if (k.status === "signed") return k;
    const name = String(body.name || "").trim().slice(0, 200);
    const image = String(body.image || "");
    if (!name) throw new HttpError(400, "Type your full name.");
    if (!/^data:image\/png;base64,/.test(image) || image.length > 600000) throw new HttpError(400, "Draw your signature again.");
    k.status = "signed"; k.signedAt = Date.now();
    k.signature = { name, image, device: String(req.headers["user-agent"] || "").slice(0, 300),
      ip: String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() };
    await b.putJSON(key, k);
    await b.put(key.replace(/\.json$/, ".signed"), "", "text/plain");
    return k;
  },
  async withdrawContract({ b, body, who }) {
    admin(who);
    const base = `data/contracts/${folderOk(body.clientId)}/${String(body.id).replace(/[^a-z0-9]/g, "")}`;
    const k = await b.getJSON(base + ".json");
    if (k && k.status === "signed") throw new HttpError(409, "Signed contracts can't be withdrawn.");
    await b.del(base + ".json");
  },

  /* ----- Messages ----- */
  async listMessages({ b, body, who }) {
    const role = access(who, body.clientId);
    if (role === "guest") return [];
    const c = await getClient(b, body.clientId);
    const { keys } = await b.list(`data/messages/${c.id}/`);
    const metas = keys.map(k => parseMsgKey(k.key)).filter(Boolean).sort((x, y) => x.at - y.at);
    const docs = await Promise.all(metas.map(m => b.getJSON(m.key)));
    return metas.map((m, i) => ({ id: m.id, clientId: c.id, from: m.from, at: m.at, text: (docs[i] || {}).text || "", read: readFor(c, m) }));
  },
  async addMessage({ b, body, who }) {
    const role = access(who, body.clientId);
    if (role === "guest") throw new HttpError(403, "Guests can't send messages.");
    const text = String(body.text || "").trim().slice(0, 8000);
    if (!text) throw new HttpError(400, "Write a message first.");
    const m = { id: uid(), clientId: folderOk(body.clientId), from: role === "admin" ? "admin" : "client", at: Date.now(), text, read: false };
    await b.putJSON(`data/messages/${m.clientId}/${m.at}-${m.from}-${m.id}.json`, { text });
    return m;
  },
  /* Read receipts are one timestamp per side on the client record. */
  async markRead({ b, body, who }) {
    const role = access(who, body.clientId);
    if (role === "guest") return;
    const c = await getClient(b, body.clientId);
    c[role === "admin" ? "adminReadAt" : "clientReadAt"] = Date.now();
    await b.putJSON(clientKey(c.id), c);
  },

  /* ----- Admin overview: unread messages and signatures without opening every file ----- */
  async activity({ b, who }) {
    admin(who);
    const [clients, msgs, ks, inq] = await Promise.all([allClients(b), b.list("data/messages/"), b.list("data/contracts/"), b.list("data/inquiries/")]);
    const byId = Object.fromEntries(clients.map(c => [c.id, c]));
    const messages = msgs.keys.map(k => parseMsgKey(k.key)).filter(m => m && byId[m.clientId])
      .map(m => ({ id: m.id, clientId: m.clientId, from: m.from, at: m.at, text: "", read: readFor(byId[m.clientId], m) }));
    const signed = new Set(ks.keys.filter(k => k.key.endsWith(".signed")).map(k => k.key.replace(/\.signed$/, "")));
    const contracts = ks.keys.filter(k => k.key.endsWith(".json")).map(k => {
      const m = /^data\/contracts\/([^/]+)\/([^/]+)\.json$/.exec(k.key);
      return m && { id: m[2], clientId: m[1], title: "", status: signed.has(k.key.replace(/\.json$/, "")) ? "signed" : "sent" };
    }).filter(Boolean);
    const inquiries = inq.keys.map(k => +(/(\d{13})-[^/]+\.json$/.exec(k.key) || [])[1]).filter(Boolean);
    return { messages, contracts, inquiries, clients: clients.map(c => ({ id: c.id, name: c.name })) };
  },

  /* ----- Portfolio: the public site's photos, in the WEBSITE bucket (see api/_portfolio.js) ----- */
  async portfolioGet({ who }) {
    admin(who);
    const sb = site();
    const r = await build(sb);
    const cats = {};
    CATEGORIES.forEach(cat => {
      cats[cat] = r.ordered[cat].map(k => ({ key: k, name: k.split("/").pop(), size: r.files[k].size,
        v: r.files[k].v, thumb: imgLink(k, 1200, r.files[k].v) }));
    });
    const h = r.heroKey && r.files[r.heroKey];
    return { cats, custom: r.custom, settings: r.settings, hero: r.heroKey,
      heroThumb: h ? imgLink(r.heroKey, 1200, h.v) : null };
  },
  /* An upload link for one original; the browser sends the photo straight to Backblaze. */
  async portfolioUpload({ body, who }) {
    admin(who);
    if (!CATEGORIES.includes(body.cat)) throw new HttpError(400, "Bad category");
    const name = String(body.name || "").replace(/[\/\\]/g, "-").replace(/^\.+/, "").slice(0, 180);
    if (!SITE_IMAGE.test(name)) throw new HttpError(400, "Only JPEG, PNG or WebP photos can go on the website.");
    const sb = site();
    const key = (await folderFor(sb, body.cat)) + name;
    return { key, url: await sb.signPut(key, body.type || "image/jpeg") };
  },
  /* After an upload: the photo's version, and links to save the web sizes the browser made,
     so the server never has to shrink the ~20 MB original itself. */
  async portfolioAdded({ body, who }) {
    admin(who);
    const sb = site(), key = siteKeyOk(body.key);
    const hit = (await sb.list(key)).keys.find(k => k.key === key);
    if (!hit) throw new HttpError(404, "That photo didn't arrive. Try again.");
    const v = versionOf(hit.modified), urls = {};
    for (const w of [480, 1200, 2400]) urls[w] = await sb.signPut(`_web/${v}/${w}/${key}.jpg`, "image/jpeg");
    return { key, v, size: hit.size, thumb: imgLink(key, 1200, v), urls };
  },
  async portfolioDelete({ body, who }) {
    admin(who);
    const sb = site();
    const keys = (Array.isArray(body.keys) ? body.keys : [body.key]).slice(0, 500).map(siteKeyOk);
    for (const k of keys) await sb.del(k);
    const s = cleanSettings(await sb.getJSON(SETTINGS_KEY));
    if (keys.includes(s.hero)) s.hero = null;
    CATEGORIES.forEach(cat => {
      const c = s.cats[cat];
      if (keys.includes(c.lead)) c.lead = null;
      if (c.order) c.order = c.order.filter(k => !keys.includes(k));
    });
    await sb.putJSON(SETTINGS_KEY, s);
    await publish(sb, s);
  },
  async portfolioSave({ body, who }) {
    admin(who);
    const sb = site(), s = cleanSettings(body.settings);
    await sb.putJSON(SETTINGS_KEY, s);
    await publish(sb, s);
    return { ok: true };
  },
  /* Rebuilds the site's list, e.g. after a batch of uploads. */
  async portfolioPublish({ who }) {
    admin(who);
    await publish(site());
  },

  /* ----- One-time setup: let the site upload to and zip from the portal bucket (CORS) ----- */
  async setupStorage({ b, body, who, req }) {
    admin(who);
    const origins = new Set(["https://godshootsprime.com", "https://www.godshootsprime.com"]);
    if (req.headers.origin) origins.add(req.headers.origin);
    (env.SITE_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean).forEach(o => origins.add(o));
    /* A key limited to one bucket isn't allowed to change bucket settings, so this can use
       the master key once. It's used for this request only and never saved. */
    /* bucket: "site" sets up the website bucket instead, for uploads from the Portfolio tab. */
    const base = body.bucket === "site" ? site() : b;
    const endpoint = body.bucket === "site" ? env.SITE_ENDPOINT || env.B2_ENDPOINT : env.B2_ENDPOINT;
    const target = body.masterKeyId && body.masterKey
      ? makeBucket(endpoint, body.masterKeyId, body.masterKey, base.name) : base;
    await target.s3.send(new PutBucketCorsCommand({
      Bucket: base.name,
      CORSConfiguration: { CORSRules: [{
        AllowedOrigins: [...origins], AllowedMethods: ["GET", "HEAD", "PUT"],
        AllowedHeaders: ["*"], ExposeHeaders: ["ETag"], MaxAgeSeconds: 3600
      }] }
    })).catch(e => {
      const denied = e.name === "AccessDenied" || e.$metadata?.httpStatusCode === 401 || e.$metadata?.httpStatusCode === 403;
      throw new HttpError(denied ? 403 : 502, denied ? "needs-master-key" : "Backblaze said: " + (e.message || e.name));
    });
    return { ok: true, origins: [...origins] };
  }
};
