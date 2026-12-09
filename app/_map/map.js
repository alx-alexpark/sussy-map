// Front end: Leaflet map + sidebar list + building panel. app/page.tsx draws
// the page; MapApp.tsx calls start() once it's on screen, and the function it
// returns undoes everything (React may start it twice in development).
import { escapeHtml, renderMarkdown } from '../../lib/markdown.js';

const $ = id => document.getElementById(id);
const LABEL_ZOOM = 17; // nickname labels appear at this zoom and closer

// `me`: who's signed in. Anyone at Yale can look; editors (on the list) can change things.
export function start(L, me) {
  const stop = new AbortController();
  const on = (target, type, fn) => target.addEventListener(type, fn, { signal: stop.signal });
  const timers = [];

  const map = L.map('map', { zoomControl: true }).setView([41.3109, -72.9272], 16); // central campus, Old Campus to Science Hill
  // Standard OpenStreetMap tiles, left as-is.
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 20, maxNativeZoom: 19,
    attribution: '&copy; OpenStreetMap · buildings: Yale campus map',
  }).addTo(map);

  let buildings = [];
  let groups = [];  // groups I'm in: { id, name, mine, members }
  let visits = [];  // upcoming plans I can see: mine and my groups'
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
    if (visitsAt(b.id).length) {
      const badge = document.createElement('span');
      badge.className = 'badge plans';
      badge.textContent = `+${visitsAt(b.id).length} plan${visitsAt(b.id).length > 1 ? 's' : ''}`;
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
    renderBuildingVisits();
    if (b.id !== formFor) resetVisitForm(b.id);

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
  on($('notesView'), 'dblclick', startEditNotes);
  $('cancelNotes').onclick = () => showNotes(buildings.find(x => x.id === selectedId));
  $('saveNotes').onclick = saveNotes;
  on($('notesText'), 'keydown', e => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) saveNotes();
    if (e.key === 'Escape') $('cancelNotes').click();
  });

  $('saveNick').onclick = saveNick;
  on($('pNick'), 'keydown', e => { if (e.key === 'Enter') saveNick(); });
  $('closePanel').onclick = () => select(null);
  on(document, 'keydown', e => {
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
  if ($('people')) { // only drawn for admins
    $('openPeople').onclick = () => { $('people').hidden = false; loadPeople(); $('newPerson').focus(); };
    $('closePeople').onclick = () => { $('people').hidden = true; };
    $('addPerson').onclick = addPerson;
    on($('newPerson'), 'keydown', e => { if (e.key === 'Enter') addPerson(); });
  }

  // ---------- plans: "i'll be at <building> from <start> to <end>" ----------
  const visitsAt = id => visits.filter(v => v.buildingId === id);
  const who = email => email.replace(/@yale\.edu$/, '');
  const pad = n => String(n).padStart(2, '0');
  const dateValue = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const timeValue = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  function fmtRange(v) {
    const s = new Date(v.start), e = new Date(v.end);
    const day = d => d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    const clock = d => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    const today = new Date(), tomorrow = new Date(Date.now() + 864e5);
    const dayName = d => d.toDateString() === today.toDateString() ? 'today'
      : d.toDateString() === tomorrow.toDateString() ? 'tomorrow' : day(d);
    const now = Date.now();
    const prefix = s <= now && now < e ? 'now, ' : '';
    return prefix + `${dayName(s)} ${clock(s)} – ` + (s.toDateString() === e.toDateString() ? clock(e) : `${dayName(e)} ${clock(e)}`);
  }
  function visitItem(v, { withBuilding = false } = {}) {
    const li = document.createElement('li');
    if (new Date(v.start) <= Date.now()) li.className = 'now';
    const line = document.createElement('div');
    const name = document.createElement('span');
    name.className = v.mine ? 'you' : 'who';
    name.textContent = v.mine ? 'you' : who(v.owner);
    const when = document.createElement('span');
    when.className = 'when';
    when.textContent = ` ${fmtRange(v)}`;
    line.append(name);
    if (withBuilding) {
      const b = buildings.find(x => x.id === v.buildingId);
      const at = document.createElement('button');
      at.className = 'btn'; at.textContent = b ? displayName(b) : 'somewhere';
      at.onclick = () => select(v.buildingId, true);
      line.append(document.createTextNode(' @ '), at);
    }
    line.append(when);
    if (v.mine) {
      const del = document.createElement('button');
      del.className = 'btn dim'; del.textContent = '[x]'; del.title = 'cancel this plan (no email is sent)';
      del.onclick = () => deleteVisit(v);
      line.append(' ', del);
    }
    li.append(line);
    const meta = [v.note && `"${v.note}"`, v.mine && (v.groups.length ? `shared with ${v.groups.join(', ')}` : 'only you')]
      .filter(Boolean).join(' · ');
    if (meta) {
      const m = document.createElement('div');
      m.className = 'muted small'; m.textContent = meta;
      li.append(m);
    }
    return li;
  }
  function emptyItem(text) {
    const li = document.createElement('li');
    li.className = 'muted'; li.textContent = text;
    return li;
  }
  function renderBuildingVisits() {
    if (!selectedId) return;
    const here = visitsAt(selectedId);
    $('pVisits').replaceChildren(...(here.length ? here.map(v => visitItem(v)) : [emptyItem('nobody you know has said yet.')]));
  }
  function renderAllVisits() {
    $('allVisits').replaceChildren(...(visits.length ? visits.map(v => visitItem(v, { withBuilding: true }))
      : [emptyItem('no plans yet. open a building to say when you\'ll be there.')]));
  }
  // Top of the sidebar: where people in your groups will be. Hidden when nobody's said.
  function renderFriends() {
    const theirs = visits.filter(v => !v.mine);
    $('friends').hidden = !theirs.length;
    $('friendsCount').textContent = theirs.length;
    $('friendVisits').replaceChildren(...theirs.map(v => visitItem(v, { withBuilding: true })));
  }
  function renderVisits() {
    renderFriends();
    renderBuildingVisits();
    renderAllVisits();
    renderList();
  }
  async function loadVisits() {
    try { ({ visits } = await api('/api/visits')); renderVisits(); } catch { /* try again next time */ }
  }
  async function deleteVisit(v) {
    try {
      await api(`/api/visits/${encodeURIComponent(v.id)}`, { method: 'DELETE' });
      visits = visits.filter(x => x.id !== v.id);
      renderVisits();
    } catch (e) { alert(`couldn't cancel: ${e.message}`); }
  }

  // The form starts fresh for each building: the next half hour, for an hour,
  // shared with every group (untick the ones that shouldn't know).
  let formFor = null;
  function resetVisitForm(id) {
    formFor = id;
    const start = new Date(Math.ceil(Date.now() / 18e5) * 18e5);
    const end = new Date(+start + 36e5);
    $('vDate').value = dateValue(start);
    $('vFrom').value = timeValue(start);
    $('vTo').value = timeValue(end);
    $('vNote').value = '';
    $('visitStatus').textContent = '';
    $('vGroups').replaceChildren(); // every group ticked again
    renderGroupPicks();
  }
  function renderGroupPicks() {
    // Keep anything unticked while the groups list changes underneath.
    const unticked = new Set([...$('vGroups').querySelectorAll('input:not(:checked)')].map(i => i.value));
    if (!groups.length) {
      const p = document.createElement('p');
      p.className = 'muted small';
      p.append('no groups yet, so only you will see it. ');
      const make = document.createElement('button');
      make.type = 'button'; make.className = 'btn'; make.textContent = '[make a group]';
      make.onclick = openGroups;
      p.append(make);
      $('vGroups').replaceChildren(p);
      return;
    }
    $('vGroups').replaceChildren(...groups.map(g => {
      const label = document.createElement('label');
      label.className = 'filter';
      const box = document.createElement('input');
      box.type = 'checkbox'; box.value = g.id; box.checked = !unticked.has(g.id);
      const mark = document.createElement('span'); mark.className = 'box';
      const others = g.members.length - 1;
      label.append(box, mark, ` ${g.name}`);
      const n = document.createElement('span');
      n.className = 'muted'; n.textContent = ` (${others} other${others === 1 ? '' : 's'})`;
      label.append(n);
      return label;
    }));
  }
  on($('visitForm'), 'submit', async ev => {
    ev.preventDefault();
    const start = new Date(`${$('vDate').value}T${$('vFrom').value}`);
    const end = new Date(`${$('vDate').value}T${$('vTo').value}`);
    if (end <= start) end.setDate(end.getDate() + 1); // e.g. 11pm to 1am
    const groupIds = [...$('vGroups').querySelectorAll('input:checked')].map(i => i.value);
    $('visitStatus').textContent = 'sharing…';
    try {
      const r = await api('/api/visits', {
        method: 'POST',
        body: JSON.stringify({ buildingId: selectedId, start: start.toISOString(), end: end.toISOString(), note: $('vNote').value, groupIds }),
      });
      visits = [...visits, r.visit].sort((a, b) => a.start.localeCompare(b.start));
      renderVisits();
      const n = r.emailed.length;
      $('visitStatus').textContent = n ? `shared. emailing ${n} ${n === 1 ? 'person' : 'people'}.` : 'saved, just for you.';
      $('vNote').value = '';
    } catch (e) { $('visitStatus').textContent = `couldn't share: ${e.message}`; }
  });

  // ---------- groups ----------
  async function groupCall(path, method, body) {
    $('groupsStatus').textContent = '';
    try {
      const r = await api(path, { method, body: body && JSON.stringify(body) });
      groups = r.groups;
      renderGroups();
      renderGroupPicks();
      if (r.added?.length) $('groupsStatus').textContent = `added ${r.added.map(who).join(', ')}. they'll get an email.`;
      loadVisits(); // joining or leaving changes which plans you see
      return true;
    } catch (e) { $('groupsStatus').textContent = e.message; return false; }
  }
  const splitEmails = s => s.split(/[\s,;]+/).map(e => e.trim().toLowerCase()).filter(Boolean)
    .map(e => e.includes('@') ? e : `${e}@yale.edu`);
  function groupItem(g) {
    const li = document.createElement('li');
    const head = document.createElement('div');
    head.className = 'group-head';
    const name = document.createElement('span');
    name.className = 'gname'; name.textContent = g.name;
    head.append(name);
    const btn = (text, title, onclick, cls = 'btn dim') => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = cls; b.textContent = text; b.title = title; b.onclick = onclick;
      head.append(b);
    };
    if (g.mine) {
      btn('[rename]', 'rename this group', () => {
        const n = prompt('new name', g.name);
        if (n && n.trim()) groupCall(`/api/groups/${g.id}`, 'PATCH', { name: n });
      });
      btn('[delete]', 'delete this group for everyone', () => {
        if (confirm(`delete "${g.name}" for everyone in it?`)) groupCall(`/api/groups/${g.id}`, 'DELETE');
      });
    } else {
      btn('[leave]', "leave: you stop seeing its plans and getting its emails", () => {
        if (confirm(`leave "${g.name}"?`)) groupCall(`/api/groups/${g.id}/members/${encodeURIComponent(me.email)}`, 'DELETE');
      });
    }
    const members = document.createElement('div');
    members.className = 'members';
    for (const m of g.members) {
      const chip = document.createElement('span');
      chip.className = 'member';
      chip.textContent = m === me.email ? 'you' : who(m);
      chip.title = m;
      if (g.mine && m !== me.email) {
        const x = document.createElement('button');
        x.type = 'button'; x.className = 'btn dim'; x.textContent = '[x]'; x.title = `remove ${m}`;
        x.onclick = () => groupCall(`/api/groups/${g.id}/members/${encodeURIComponent(m)}`, 'DELETE');
        chip.append(x);
      }
      members.append(chip);
    }
    const add = document.createElement('form');
    add.className = 'row prompt';
    const input = document.createElement('input');
    input.placeholder = 'add: john.doe@yale.edu'; input.autocomplete = 'off';
    const go = document.createElement('button');
    go.className = 'btn'; go.textContent = '[add]';
    add.append(Object.assign(document.createElement('span'), { className: 'accent', textContent: '>' }), input, go);
    on(add, 'submit', async ev => {
      ev.preventDefault();
      const emails = splitEmails(input.value);
      if (emails.length && await groupCall(`/api/groups/${g.id}/members`, 'POST', { emails })) input.value = '';
    });
    li.append(head, members, add);
    return li;
  }
  function renderGroups() {
    $('groupList').replaceChildren(...(groups.length ? groups.map(groupItem) : [emptyItem('none yet. make one below.')]));
  }
  function openGroups() {
    $('groups').hidden = false;
    renderGroups();
    renderAllVisits();
  }
  $('openGroups').onclick = openGroups;
  $('closeGroups').onclick = () => { $('groups').hidden = true; if (location.hash === '#groups') history.replaceState(null, '', location.pathname); };
  on($('newGroup'), 'submit', async ev => {
    ev.preventDefault();
    const ok = await groupCall('/api/groups', 'POST', { name: $('ngName').value, members: splitEmails($('ngMembers').value) });
    if (ok) { $('ngName').value = ''; $('ngMembers').value = ''; }
  });

  // Links in emails: #b=<building id> opens that building, #groups the groups panel.
  function followHash() {
    const h = decodeURIComponent(location.hash.slice(1));
    if (h === 'groups') openGroups();
    else if (h.startsWith('b=') && buildings.some(b => b.id === h.slice(2))) select(h.slice(2), true);
  }
  on(window, 'hashchange', followHash);

  on($('search'), 'input', renderList);
  on($('onlyEdited'), 'change', renderList);

  (async () => {
    document.body.classList.toggle('readonly', !me.editor);
    // Through /sussylogin: just looking, so no groups or plans either.
    document.body.classList.toggle('anonymous', me.anonymous);
    $('pNick').readOnly = !me.editor;
    if (!me.editor) $('pNick').placeholder = '';
    ({ buildings } = await api('/api/buildings'));
    [{ groups }, { visits }] = await Promise.all([api('/api/groups'), api('/api/visits')]);
    if (stop.signal.aborted) return;
    buildings.forEach(drawBuilding);
    // Start on central campus (set above) rather than fitting every building:
    // outliers like West Campus would zoom the map way out.
    if (!buildings.length) {
      $('count').textContent = 'No buildings loaded yet. Run `npm run import` on the server.';
    }
    renderList();
    renderFriends();
    followHash();
    // Keep plans current: friends add them, and old ones drop off.
    timers.push(setInterval(loadVisits, 60e3));
  })();

  return () => {
    stop.abort();
    timers.forEach(clearInterval);
    map.remove();
  };
}
