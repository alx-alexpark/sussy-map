// The map: sidebar list, Leaflet map, and the building, people and groups
// panels. The page is drawn here; app/_map/map.js brings it to life.
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { currentUser } from '@/lib/server';
import MapApp from './_map/MapApp';
import 'leaflet/dist/leaflet.css';
import './_map/style.css';

export default async function MapPage() {
  const me = await currentUser(await headers());
  if (!me) redirect('/login');

  return (
    <>
      <aside id="sidebar">
        <header>
          <h1>a sussy baka&apos;s guide to yale</h1>
          <form method="post" action="/logout">
            <button id="openGroups" type="button" className="btn">[groups]</button>
            <button id="openPeople" type="button" className="btn dim" hidden={!me.isAdmin}>[people]</button>
            <button className="btn dim">[log out]</button>
          </form>
        </header>
        <div id="friends" hidden>
          <h3 className="section">friends <span id="friendsCount" className="n"></span></h3>
          <ul id="friendVisits" className="visits"></ul>
        </div>
        <label className="prompt"><span className="accent">&gt;</span>
          <input id="search" type="search" placeholder="search buildings, nicknames, notes" autoComplete="off" />
          <kbd>/</kbd>
        </label>
        <hr className="dashed" />
        <label className="filter"><input type="checkbox" id="onlyEdited" /><span className="box"></span> only annotated</label>
        <p id="count" className="count"></p>
        <ul id="list"></ul>
      </aside>

      <main id="map"></main>

      <section id="panel" hidden>
        <button id="closePanel" className="btn dim close" aria-label="Close">[x]</button>
        <h2 id="pTitle"></h2>
        <p id="pOfficial" className="muted"></p>
        <p id="pAddress" className="muted"></p>
        <img id="pImage" alt="" hidden />

        <h3 className="section"><label htmlFor="pNick">nickname</label></h3>
        <div className="row prompt">
          <span className="accent">&gt;</span>
          <input id="pNick" maxLength={100} placeholder="e.g. The Cylinder" />
          <button id="saveNick" className="btn edit-only">[save]</button>
        </div>
        <p id="nickStatus" className="muted small"></p>

        <h3 className="section">notes <button id="editNotes" className="btn edit-only">[e]dit</button></h3>
        <div id="notesView" className="md" title="double-click to edit"></div>
        <div id="notesEdit" hidden>
          <textarea id="notesText" rows={10} maxLength={50000}
            placeholder="markdown works: **bold**, *italic*, # headings, - lists, [links](https://…)"></textarea>
          <div className="row end">
            <span id="notesStatus" className="muted small"></span>
            <button id="cancelNotes" className="btn dim">[esc] cancel</button>
            <button id="saveNotes" className="btn">[⌘↵] save</button>
          </div>
        </div>

        <h3 className="section plans-only">who&apos;ll be here</h3>
        <ul id="pVisits" className="visits plans-only"></ul>
        <form id="visitForm" className="visit-form">
          <div className="row prompt">
            <span className="accent">&gt;</span>
            <span className="muted">i&apos;ll be here</span>
            <input id="vDate" type="date" required aria-label="date" />
          </div>
          <div className="row prompt">
            <span className="accent">&gt;</span>
            <input id="vFrom" type="time" required aria-label="from" />
            <span className="muted">to</span>
            <input id="vTo" type="time" required aria-label="until" />
          </div>
          <div className="row prompt">
            <span className="accent">&gt;</span>
            <input id="vNote" maxLength={280} placeholder="note (optional): come say hi" autoComplete="off" />
          </div>
          <p className="muted small">share with:</p>
          <div id="vGroups" className="group-picks"></div>
          <div className="row end">
            <span id="visitStatus" className="muted small"></span>
            <button className="btn">[share]</button>
          </div>
        </form>

        <details id="pDescWrap">
          <summary>official description</summary>
          <div id="pDesc"></div>
        </details>
      </section>

      {me.isAdmin && (
        <section id="people" hidden>
          <button id="closePeople" className="btn dim close" aria-label="Close">[x]</button>
          <h2>people</h2>
          <p className="muted small">everyone who has signed in. viewers look, editors edit, admins manage this. add someone to make them an editor before they sign in.</p>
          <div className="row prompt">
            <span className="accent">&gt;</span>
            <input id="newPerson" type="email" placeholder="netid@yale.edu" autoComplete="off" />
            <button id="addPerson" className="btn">[add editor]</button>
          </div>
          <p id="peopleStatus" className="muted small"></p>
          <ul id="peopleList"></ul>
        </section>
      )}

      <section id="groups" hidden>
        <button id="closeGroups" className="btn dim close" aria-label="Close">[x]</button>
        <h2>groups</h2>
        <h3 className="section">upcoming</h3>
        <ul id="allVisits" className="visits"></ul>
        <h3 className="section">your groups</h3>
        <p className="muted small">share where you&apos;ll be with a group: everyone in it sees it on the map and gets an email. anyone in a group can add people; anyone can leave.</p>
        <ul id="groupList"></ul>
        <h3 className="section">new group</h3>
        <form id="newGroup">
          <div className="row prompt">
            <span className="accent">&gt;</span>
            <input id="ngName" maxLength={60} placeholder="name, e.g. suitemates" autoComplete="off" required />
          </div>
          <div className="row prompt">
            <span className="accent">&gt;</span>
            <input id="ngMembers" placeholder="netid@yale.edu, another@yale.edu" autoComplete="off" />
            <button className="btn">[make]</button>
          </div>
        </form>
        <p id="groupsStatus" className="muted small"></p>
      </section>

      <MapApp me={{ email: me.email, role: me.role, admin: me.isAdmin, editor: me.canEdit, anonymous: me.anonymous }} />
    </>
  );
}
