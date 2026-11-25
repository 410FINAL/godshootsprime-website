/* The public portfolio, worked out from the WEBSITE Backblaze bucket (shared by api/portfolio.js
   and the admin's Portfolio tab in api/portal.js).

   The bucket is sorted into folders named after the site's categories (Events, Couples, Fashion,
   Boudoir; capitals are fine). Two small files sit next to them in _site/:
     _site/portfolio-settings.json  what the admin chose: front-page photo, each category's main
                                    photo, and an optional hand-set order per category
     _site/portfolio.json           the finished list the site reads, rebuilt whenever the admin
                                    changes something, and at most an hour old otherwise (so photos
                                    added straight in Backblaze still show up on their own). */
import crypto from "node:crypto";

export const CATEGORIES = ["fashion", "events", "couples", "boudoir"];
export const SETTINGS_KEY = "_site/portfolio-settings.json";
export const MANIFEST_KEY = "_site/portfolio.json";
export const MANIFEST_HOURS = 1;
/* The front-page photo until one is picked in the admin (dave's pick, "girl in the motorcycle hangar"). */
const HERO_FILE = "fashion/DF8A2626.jpg";
export const IMAGE = /\.(jpe?g|png|webp|gif)$/i;
/* Camera-style names (IMG_1234, DSC_0412) make poor captions, so those get none. */
const CAMERA = /^((img|dsc|dscf|dscn|_mg|_dsc|gsp|pxl|photo)?[-_ ]?\d+|[a-z0-9_]{4}\d{4})$/i;

function caption(file) {
  const base = file.replace(/\.[^.]+$/, "");
  if (CAMERA.test(base)) return "";
  return base.replace(/^\d+[-_ ]+/, "").replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/^./, ch => ch.toUpperCase());
}

/* Mixes a category so shots from the same shoot are spread out instead of sitting together.
   A shoot is the file-name prefix before the frame number (AA1A3300 -> AA1A, _DSC2723 -> _DSC).
   Each shoot's photos are spaced evenly through the list, nudged by a hash of the file name,
   so the order looks random but stays the same on every visit and in the full-screen viewer. */
function mix(keys) {
  const h = k => crypto.createHash("md5").update(k).digest().readUInt32BE(0) / 2 ** 32;
  const shoot = k => k.split("/").pop().replace(/\.[^.]+$/, "").replace(/\d+$/, "").toLowerCase();
  const groups = {};
  keys.forEach(k => (groups[shoot(k)] = groups[shoot(k)] || []).push(k));
  const placed = [];
  Object.values(groups).forEach(g => {
    g.sort((a, b) => h(a) - h(b));
    g.forEach((k, i) => placed.push({ k, at: (i + 0.15 + 0.7 * h("pos" + k)) / g.length }));
  });
  return placed.sort((a, b) => a.at - b.at).map(x => x.k);
}

export const versionOf = modified => new Date(modified).getTime().toString(36);
export const imgLink = (k, w, v) => `/api/img?k=${encodeURIComponent(k)}&w=${w}&v=${v || "0"}`;

/* The bucket's real folder name for a category ("Fashion/"), or a new one with a capital. */
let tops = null;
export async function folderFor(b, cat) {
  /* Remembered for a few minutes, so a batch of uploads doesn't list the bucket for every photo. */
  if (!tops || tops.at < Date.now() - 3e5) tops = { at: Date.now(), list: (await b.list("", "/")).prefixes };
  const hit = tops.list.find(p => p.replace(/\/$/, "").toLowerCase() === cat);
  return hit || cat.charAt(0).toUpperCase() + cat.slice(1) + "/";
}

export function cleanSettings(s) {
  s = s && typeof s === "object" ? s : {};
  const str = v => (typeof v === "string" && v && v.length < 600 && !v.includes("..") ? v : null);
  const out = { hero: str(s.hero), cats: {} };
  CATEGORIES.forEach(cat => {
    const c = (s.cats && s.cats[cat]) || {};
    out.cats[cat] = {
      lead: str(c.lead),
      order: Array.isArray(c.order) ? c.order.map(str).filter(Boolean).slice(0, 5000) : null
    };
  });
  return out;
}

/* Reads the bucket and works out every category's photos in the order the site shows them. */
export async function build(b, settingsIn) {
  const settings = cleanSettings(settingsIn !== undefined ? settingsIn : await b.getJSON(SETTINGS_KEY));
  const top = await b.list("", "/");
  const folders = {};
  top.prefixes.forEach(p => { folders[p.replace(/\/$/, "").toLowerCase()] = p; });
  const files = {};
  const note = k => { files[k.key] = { key: k.key, size: k.size, v: versionOf(k.modified) }; };
  top.keys.forEach(note);

  const lists = {};
  for (const cat of CATEGORIES) {
    lists[cat] = [];
    if (!folders[cat]) continue;
    const { keys } = await b.list(folders[cat]);
    keys.forEach(note);
    /* Skips anything in a sub-folder starting with "_" and anything that isn't a photo. */
    lists[cat] = keys.map(k => k.key).filter(k => IMAGE.test(k) && !/\/_/.test(k.slice(folders[cat].length)));
  }

  const findIn = (all, want) => {
    want = (want || "").trim().toLowerCase().replace(/^\/+/, "");
    if (!want) return null;
    return all.find(k => k.toLowerCase() === want) || all.find(k => k.toLowerCase().endsWith("/" + want)) || null;
  };
  const everything = CATEGORIES.flatMap(c => lists[c]).concat(top.keys.map(k => k.key).filter(k => IMAGE.test(k)));
  let heroKey = (settings.hero && everything.includes(settings.hero) ? settings.hero : null)
    || findIn(everything, process.env.HERO_FILE || HERO_FILE)
    || (top.keys.find(k => /^hero\.(jpe?g|png|webp)$/i.test(k.key)) || {}).key || null;
  if (!heroKey && folders.hero) {
    const { keys } = await b.list(folders.hero);
    keys.forEach(note);
    heroKey = keys.map(k => k.key).filter(k => IMAGE.test(k)).sort()[0] || null;
  }

  /* A hand-set order wins; photos it doesn't know yet (added since) go after, mixed.
     The main photo always comes first, and the page shows it large above the others. */
  const ordered = {}, custom = {};
  for (const cat of CATEGORIES) {
    const list = lists[cat], set = settings.cats[cat];
    const known = set.order ? set.order.filter(k => list.includes(k)) : [];
    custom[cat] = !!set.order;
    let out = set.order ? known.concat(mix(list.filter(k => !known.includes(k)))) : mix(list);
    const lead = (set.lead && list.includes(set.lead) ? set.lead : null) || out.find(k => k !== heroKey) || out[0];
    if (lead) out = [lead, ...out.filter(k => k !== lead)];
    ordered[cat] = out;
  }
  return { settings, heroKey, ordered, custom, files, folders };
}

/* The list the public site reads. */
export function manifestOf(r) {
  const v = k => (r.files[k] || {}).v;
  const item = k => ({ src: imgLink(k, 1200, v(k)), full: imgLink(k, 2400, v(k)), caption: caption(k.split("/").pop()) });
  const galleries = {};
  CATEGORIES.forEach(cat => { if (r.ordered[cat].length) galleries[cat] = r.ordered[cat].map(item); });
  const hero = r.heroKey ? { ...item(r.heroKey), src: imgLink(r.heroKey, 2400, v(r.heroKey)) } : null;
  return { connected: true, hero, galleries, builtAt: Date.now() };
}

/* Rebuilds and saves the site's list. Best effort on the save: if the key can't write, the site
   simply keeps working it out from the bucket each time. */
export async function publish(b, settingsIn) {
  const r = await build(b, settingsIn);
  const m = manifestOf(r);
  await b.putJSON(MANIFEST_KEY, m).catch(e => console.error("couldn't save portfolio list", e.name, e.message));
  return { r, m };
}
