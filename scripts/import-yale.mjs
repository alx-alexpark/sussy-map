// Copies every building from the official Yale campus map (map.yale.edu/?id=1910)
// into data/buildings.json. It uses the same public Concept3D API requests and
// public key that map.yale.edu's own page makes in your browser.
//
//   npm run import                 # "Buildings" category (default)
//   CATEGORY="Libraries" npm run import
//
// Re-running is safe: nicknames and notes live in data/edits.json keyed by
// the Concept3D location id, which stays the same.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const OUT = path.join(DATA_DIR, 'buildings.json');
const RAW = path.join(DATA_DIR, 'buildings.raw.json');
const MAP_ID = 1910;
const KEY = process.env.C3D_KEY || '0001085cc708b9cef47080f064612ca5';
const CATEGORY = (process.env.CATEGORY || 'Buildings').toLowerCase();
const API = 'https://api.concept3d.com';

async function get(pathAndQuery) {
  const sep = pathAndQuery.includes('?') ? '&' : '?';
  const url = `${API}${pathAndQuery}${sep}map=${MAP_ID}&key=${KEY}`;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (res.ok) return res.json();
    if (attempt >= 3) throw new Error(`${res.status} ${res.statusText} for ${pathAndQuery}`);
    await new Promise(r => setTimeout(r, 1000 * attempt));
  }
}

const idOf = x => x?.id ?? x?.catId ?? x?.locId;

// Walk a category and all its subcategories, collecting location stubs.
async function collect(catId, seenCats = new Set(), found = new Map()) {
  if (seenCats.has(catId)) return found;
  seenCats.add(catId);
  const cat = await get(`/categories/${catId}?children`);
  const kids = cat.children || {};
  for (const loc of kids.locations || []) found.set(String(idOf(loc)), loc);
  for (const sub of kids.categories || []) await collect(idOf(sub), seenCats, found);
  return found;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (i < items.length) { const n = i++; out[n] = await fn(items[n], n); }
  }));
  return out;
}

// Concept3D shapes come in a few forms; return [[lat, lng], ...] or null.
function polygonOf(loc) {
  let s = loc.shape ?? loc.polygon ?? loc.geometry;
  if (!s) return null;
  if (typeof s === 'string') { try { s = JSON.parse(s); } catch { return null; } }
  let pts = s.paths ?? s.coordinates ?? s.path ?? s;
  // unwrap GeoJSON-style nesting down to a list of points
  while (Array.isArray(pts) && Array.isArray(pts[0]) && Array.isArray(pts[0][0])) pts = pts[0];
  if (!Array.isArray(pts) || pts.length < 3) return null;
  const pairs = pts.map(p => Array.isArray(p) ? p.map(Number) : [Number(p.lat), Number(p.lng ?? p.lon)]);
  if (pairs.some(p => p.length < 2 || p.some(Number.isNaN))) return null;
  // Work out whether points are [lat,lng] or [lng,lat] by comparing with the marker.
  const lat = Number(loc.lat);
  const swapped = Math.abs(pairs[0][1] - lat) < Math.abs(pairs[0][0] - lat);
  return pairs.map(([a, b]) => swapped ? [b, a] : [a, b]);
}

// Yale puts "Address:" and "Abbreviation:" inside the description HTML.
function field(html, label) {
  const m = String(html || '').match(new RegExp(label + ':\\s*</strong>\\s*([^<]+)', 'i'));
  return m ? m[1].replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').trim() : '';
}
function mediaUrl(u) {
  if (!u) return '';
  return /^https?:\/\//.test(u) ? u : `https://assets.concept3d.com/assets/${u.replace(/^\/+(assets\/)?/, '')}`;
}

function normalize(loc, catNames) {
  return {
    id: String(idOf(loc)),
    name: String(loc.name ?? '').trim(),
    abbreviation: field(loc.description, 'Abbreviation'),
    lat: Number(loc.lat),
    lng: Number(loc.lng ?? loc.lon),
    address: loc.address || field(loc.description, 'Address'),
    category: catNames.get(String(loc.catId)) ?? loc.categoryName ?? '',
    description: loc.description ?? '',
    image: mediaUrl(loc.mediaUrls?.[0]),
    polygon: polygonOf(loc),
  };
}

// Walk the category tree from the top (id 0) to learn every category's name.
const allCats = [];
async function walkCats(id) {
  const cat = await get(`/categories/${id}?children`);
  for (const sub of cat.children?.categories || []) {
    allCats.push(sub);
    await walkCats(idOf(sub));
  }
}
await walkCats(0);
const catNames = new Map(allCats.map(c => [String(idOf(c)), c.name]));
const root = allCats.find(c => String(c.name).trim().toLowerCase() === CATEGORY);
if (!root) {
  console.error(`No category named "${CATEGORY}". Available:\n  ` +
    allCats.map(c => c.name).sort().join('\n  '));
  process.exit(1);
}
console.log(`Category "${root.name}" (${idOf(root)})…`);
const stubs = [...(await collect(idOf(root))).values()];
console.log(`Found ${stubs.length} locations. Fetching details…`);

const full = await mapLimit(stubs, 4, async stub => {
  try { return { ...stub, ...(await get(`/locations/${idOf(stub)}`)) }; }
  catch (e) { console.warn(`  details failed for ${stub.name}: ${e.message}`); return stub; }
});

const buildings = full.map(l => normalize(l, catNames))
  .filter(b => b.id && b.name && Number.isFinite(b.lat) && Number.isFinite(b.lng));

await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(RAW, JSON.stringify(full, null, 2));
await fs.writeFile(OUT, JSON.stringify(buildings, null, 2));
console.log(`Saved ${buildings.length} buildings (${buildings.filter(b => b.polygon).length} with outlines) to ${OUT}.`);
console.log('Restart the server to load them.');
