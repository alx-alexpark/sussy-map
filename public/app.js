// Front end: Leaflet map + sidebar list + building panel.
const $ = id => document.getElementById(id);
// Who's signed in. Anyone at Yale can look; editors (on the list) can change things.
let me = { email: null, admin: false, editor: false };
const LABEL_ZOOM = 17; // nickname labels appear at this zoom and closer

const map = L.map('map', { zoomControl: true }).setView([41.3109, -72.9272], 16); // central campus, Old Campus to Science Hill
// Standard OpenStreetMap tiles, left as-is.
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 20, maxNativeZoom: 19,
  attribution: '&copy; OpenStreetMap · buildings: Yale campus map',
}).addTo(map);

let buildings = [];
const layers = new Map(); // id -> Leaflet layer
let selectedId = null;

const displayName = b => b.nickname || b.name;
// Leaflet puts tooltip strings in as HTML, and nicknames are anyone's text: escape them.
const tooltipOf = b => escapeHtml(displayName(b));
const hasNotes = b => !!b.notes.trim();
const isAnnotated = b => !!b.nickname || hasNotes(b);
const textOf = html => new DOMParser().parseFromString(html || '', 'text/html').body.textContent.trim();

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
  });
  if (res.status === 401) { location.href = '/login'; throw new Error('logged out'); }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function styleFor(b) {
  const edited = isAnnotated(b);
  const selected = b.id === selectedId;
  return {
    color: selected ? '#d9480f' : edited ? '#0f4d92' : '#5c7cfa',
    fillColor: selected ? '#ff922b' : edited ? '#0f4d92' : '#91a7ff',
    fillOpacity: selected ? 0.6 : edited ? 0.45 : 0.25,
    weight: selected ? 3 : 1.5,
  };
}

function drawBuilding(b) {
  const old = layers.get(b.id);
  if (old) old.remove();
  const layer = b.polygon && b.polygon.length > 2
    ? L.polygon(b.polygon, styleFor(b))
    : L.circleMarker([b.lat, b.lng], { ...styleFor(b), radius: 7 });
  layer.bindTooltip(tooltipOf(b), {
    permanent: !!b.nickname && map.getZoom() >= LABEL_ZOOM,
    direction: 'center', className: b.nickname ? 'nick-label' : '',
  });
  layer.on('click', () => select(b.id));
  layer.addTo(map);
  layers.set(b.id, layer);
}

// Permanent nickname labels only when zoomed in, so the map stays readable.
map.on('zoomend', () => {
  const show = map.getZoom() >= LABEL_ZOOM;
  for (const b of buildings) if (b.nickname) {
    const layer = layers.get(b.id);
    const tt = layer.getTooltip();
    if (tt.options.permanent !== show) {
      layer.unbindTooltip().bindTooltip(tooltipOf(b), { permanent: show, direction: 'center', className: 'nick-label' });
    }
  }
});

function matches(b, q) {
  if ($('onlyEdited').checked && !isAnnotated(b)) return false;
  if (!q) return true;
  const hay = [b.name, b.nickname, b.address, b.notes].join(' ').toLowerCase();
  return q.toLowerCase().split(/\s+/).every(w => hay.includes(w));
}

function groupHeader(label, n) {
  const li = document.createElement('li');
  li.className = 'group';
  const name = document.createElement('span'); name.textContent = label;
  const rule = document.createElement('span'); rule.className = 'rule';
  const count = document.createElement('span'); count.className = 'n'; count.textContent = n;
  li.append(name, rule, count);
  return li;
}

function buildingItem(b) {
  const li = document.createElement('li');
  li.className = [isAnnotated(b) && 'annotated', b.id === selectedId && 'active'].filter(Boolean).join(' ');
  const body = document.createElement('div');
  const top = document.createElement('div');
  top.className = b.nickname ? 'nick' : '';
  top.textContent = displayName(b);
  if (hasNotes(b)) {
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = '+notes';
    top.append(badge);
  }
  body.append(top);
  if (b.nickname) {
    const off = document.createElement('div');
    off.className = 'official'; off.textContent = b.name;
    body.append(off);
  }
  li.append(body);
  li.onclick = () => select(b.id, true);
  return li;
}

function renderList() {
  const q = $('search').value.trim();
  const byName = (a, b) => displayName(a).localeCompare(displayName(b));
  const shown = buildings.filter(b => matches(b, q));
  // Annotated buildings (nickname or notes) on top, then everything else, A–Z in each.
  const annotated = shown.filter(isAnnotated).sort(byName);
  const rest = shown.filter(b => !isAnnotated(b)).sort(byName);
  const total = buildings.filter(isAnnotated).length;
  $('count').innerHTML = `<span class="accent">&gt;</span> <b>${shown.length}</b>/${buildings.length} buildings, <b>${total}</b> annotated`;
  const items = [];
  if (annotated.length) items.push(groupHeader('annotated', annotated.length), ...annotated.map(buildingItem));
  if (rest.length) items.push(groupHeader(annotated.length ? 'everything else' : 'buildings', rest.length), ...rest.map(buildingItem));
  $('list').replaceChildren(...items);
}

function renderPanel() {
  const b = buildings.find(x => x.id === selectedId);
  $('panel').hidden = !b;
  if (!b) return;
  $('pTitle').textContent = displayName(b);
  $('pOfficial').textContent = b.nickname ? `official name: ${b.name}` : '';
  $('pAddress').textContent = [b.address, b.abbreviation].filter(Boolean).join(' · ');
  const img = $('pImage');
  img.hidden = !b.image;
  if (b.image) { img.src = b.image; img.alt = b.name; img.onerror = () => { img.hidden = true; }; }
  $('pNick').value = b.nickname;
  $('nickStatus').textContent = '';

  showNotes(b);

  const desc = textOf(b.description);
  $('pDescWrap').hidden = !desc;
  $('pDesc').textContent = desc;
}

function select(id, pan = false) {
  const prev = selectedId;
  selectedId = id;
  for (const pid of [prev, id]) {
    const b = buildings.find(x => x.id === pid);
    if (b) layers.get(pid).setStyle(styleFor(b));
  }
  const b = buildings.find(x => x.id === id);
  if (b && pan) {
    const layer = layers.get(id);
    if (layer.getBounds) map.fitBounds(layer.getBounds(), { maxZoom: 18, padding: [80, 80] });
    else map.setView([b.lat, b.lng], Math.max(map.getZoom(), 18));
  }
  renderPanel();
  renderList();
}

function refresh(b) {
  drawBuilding(b);
  renderPanel();
  renderList();
}

async function saveNick() {
  if (!me.editor) return;
  const b = buildings.find(x => x.id === selectedId);
  $('nickStatus').textContent = 'saving…';
  try {
    const r = await api(`/api/buildings/${encodeURIComponent(b.id)}/nickname`, {
      method: 'PUT', body: JSON.stringify({ nickname: $('pNick').value }),
    });
    b.nickname = r.nickname;
    refresh(b);
    $('nickStatus').textContent = r.nickname ? 'saved.' : 'nickname removed.';
  } catch (e) { $('nickStatus').textContent = `couldn't save: ${e.message}`; }
}

// ---------- notes: one markdown document per building ----------
let editingNotes = false;

function showNotes(b) {
  editingNotes = false;
  $('notesEdit').hidden = true;
  $('notesView').hidden = false;
  $('editNotes').hidden = false;
  if (hasNotes(b)) $('notesView').innerHTML = renderMarkdown(b.notes); // renderer escapes all input
  else $('notesView').innerHTML = me.editor
    ? '<p class="muted">no notes yet. press [e] to add some.</p>'
    : '<p class="muted">no notes yet.</p>';
}

function startEditNotes() {
  const b = buildings.find(x => x.id === selectedId);
  if (!b || editingNotes || !me.editor) return;
  editingNotes = true;
  $('notesText').value = b.notes;
  $('notesStatus').textContent = '';
  $('notesView').hidden = true;
  $('editNotes').hidden = true;
  $('notesEdit').hidden = false;
  $('notesText').focus();
}

async function saveNotes() {
  const b = buildings.find(x => x.id === selectedId);
  $('notesStatus').textContent = 'saving…';
  const res = await fetch(`/api/buildings/${encodeURIComponent(b.id)}/notes`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ notes: $('notesText').value, baseUpdatedAt: b.notesUpdatedAt }),
  });
  if (res.status === 401) { location.href = '/login'; return; }
  const data = await res.json();
  if (res.status === 409) {
    // Someone saved in the meantime: keep their version on the server, and
    // keep the user's text in the box so nothing they typed is lost.
    b.notes = data.notes || ''; b.notesUpdatedAt = data.notesUpdatedAt || '';
    $('notesStatus').textContent = 'someone else just edited these. copy your text, cancel to see theirs, then merge.';
    renderList(); drawBuilding(b);
    return;
  }
  if (!res.ok) { $('notesStatus').textContent = `couldn't save: ${data.error}`; return; }
  b.notes = data.notes; b.notesUpdatedAt = data.notesUpdatedAt;
  refresh(b);
}

$('editNotes').onclick = startEditNotes;
$('notesView').addEventListener('dblclick', startEditNotes);
$('cancelNotes').onclick = () => showNotes(buildings.find(x => x.id === selectedId));
$('saveNotes').onclick = saveNotes;
$('notesText').addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) saveNotes();
  if (e.key === 'Escape') $('cancelNotes').click();
});

$('saveNick').onclick = saveNick;
$('pNick').addEventListener('keydown', e => { if (e.key === 'Enter') saveNick(); });
$('closePanel').onclick = () => select(null);
document.addEventListener('keydown', e => {
  const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === '/' && !typing) { e.preventDefault(); $('search').focus(); }
  else if (e.key === 'e' && !typing && selectedId) { e.preventDefault(); startEditNotes(); }
  else if (e.key === 'Escape' && !editingNotes) {
    if (typing) document.activeElement.blur(); else if (selectedId) select(null);
  }
});
// ---------- people: who can sign in with Yale (admins only) ----------
// Everyone who has signed in, with their role. Admins can change roles.
const ROLES = ['viewer', 'editor', 'admin'];
function renderPeople(users, me) {
  const order = u => -ROLES.indexOf(u.role);
  users = [...users].sort((a, b) => order(a) - order(b) || a.email.localeCompare(b.email));
  $('peopleList').replaceChildren(...users.map(u => {
    const li = document.createElement('li');
    const email = document.createElement('span');
    email.className = 'email'; email.textContent = u.email;
    if (u.lastSignIn) email.title = `last signed in ${new Date(u.lastSignIn).toLocaleString()}`;
    li.append(email);
    if (u.fixed || u.email === me) {
      const tag = document.createElement('span');
      tag.className = `tag ${u.role}`; tag.textContent = u.role;
      li.append(tag);
      return li;
    }
    for (const role of ROLES) {
      const btn = document.createElement('button');
      btn.className = role === u.role ? `btn tag ${role}` : 'btn dim';
      btn.textContent = role === u.role ? role : `[${role}]`;
      btn.disabled = role === u.role;
      btn.onclick = () => changePerson(u.email, 'PUT', { role });
      li.append(btn);
    }
    const remove = document.createElement('button');
    remove.className = 'btn dim';
    remove.textContent = '[x]';
    remove.title = 'forget (they come back as a viewer if they sign in again)';
    remove.onclick = () => { if (confirm(`forget ${u.email}?`)) changePerson(u.email, 'DELETE'); };
    li.append(remove);
    return li;
  }));
}
async function loadPeople() {
  try { renderPeople((await api('/api/users')).users, me.email); }
  catch (e) { $('peopleStatus').textContent = e.message; }
}
async function changePerson(email, method, body) {
  $('peopleStatus').textContent = '';
  try {
    const r = await api(`/api/users/${encodeURIComponent(email)}`, { method, body: body && JSON.stringify(body) });
    renderPeople(r.users, me.email);
    return true;
  } catch (e) { $('peopleStatus').textContent = e.message; return false; }
}
async function addPerson() {
  const email = $('newPerson').value.trim().toLowerCase();
  if (!email) return;
  if (await changePerson(email, 'PUT', { role: 'editor' })) $('newPerson').value = '';
}
$('openPeople').onclick = () => { $('people').hidden = false; loadPeople(); $('newPerson').focus(); };
$('closePeople').onclick = () => { $('people').hidden = true; };
$('addPerson').onclick = addPerson;
$('newPerson').addEventListener('keydown', e => { if (e.key === 'Enter') addPerson(); });

$('search').addEventListener('input', renderList);
$('onlyEdited').addEventListener('change', renderList);

(async () => {
  me = await api('/api/me');
  $('openPeople').hidden = !me.admin;
  document.body.classList.toggle('readonly', !me.editor);
  $('pNick').readOnly = !me.editor;
  if (!me.editor) $('pNick').placeholder = '';
  ({ buildings } = await api('/api/buildings'));
  buildings.forEach(drawBuilding);
  // Start on central campus (set above) rather than fitting every building:
  // outliers like West Campus would zoom the map way out.
  if (!buildings.length) {
    $('count').textContent = 'No buildings loaded yet. Run `npm run import` on the server.';
  }
  renderList();
})();
