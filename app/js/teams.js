// Team script libraries (2026-12-02). A team is a Lithos account: its owner adds people by email in Lithos,
// and everyone on it sees and edits the same scripts, whether or not their phones are connected.
// Signed in to Lithos (suite.js), this device asks Sapphire's server which teams the person is on and keeps each
// team's library in step: newest edit wins, deletes carry over, same as the personal cloud library (cloud.js).
// Team scripts live in the same local list as everything else, tagged `lib: <team id>` (library.js).
// Not signed in to Lithos: nothing here runs and nothing changes.
import * as lib from './library.js';
import { NS } from './store.js';
import { CLOUD_URL } from './config.js';
import * as suite from './suite.js';

const KEY = NS + 'tp.teams';
const POLL = 5000; // team libraries, while the app is in front
const LIST_EVERY = 5 * 60_000; // who's on which team

function load() {
  try {
    return JSON.parse(localStorage.getItem(KEY) || 'null') || {};
  } catch {
    return {};
  }
}

let st = load(); // { email, teams: [{ id, name, role }], listed, rev: { [team]: n }, dirty: { [team]: [ids] } }
st.teams ||= [];
st.rev ||= {};
const dirty = new Map(Object.entries(st.dirty || {}).map(([k, v]) => [k, new Set(v)]));
const listeners = new Set();
let status = suite.ticket() ? 'idle' : 'out'; // out | idle | syncing | offline | error
let busy = false, again = false, timer = 0;

const save = () => {
  st.dirty = Object.fromEntries([...dirty].map(([k, v]) => [k, [...v]]));
  try {
    localStorage.setItem(KEY, JSON.stringify(st));
  } catch {}
};
const changed = () => listeners.forEach((fn) => fn());
const set = (s) => {
  if (status !== s) {
    status = s;
    changed();
  }
};
const isTeam = (id) => st.teams.some((t) => t.id === id);
const mark = (team, id) => {
  if (!dirty.has(team)) dirty.set(team, new Set());
  dirty.get(team).add(id);
};

async function api(path, body) {
  const res = await fetch(CLOUD_URL + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + suite.ticket() },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Cloud error'), { status: res.status });
  return data;
}

// Edits made here (or arriving from a paired phone) to a team's script go up on the next sync.
lib.subscribe((change) => {
  if (change.source === 'cloud') return;
  const scripts = change.type === 'merge' ? change.ids.map((id) => lib.raw().find((s) => s.id === id)) : [change.script];
  let any = false;
  for (const s of scripts) {
    const team = lib.libOf(s);
    if (team && isTeam(team)) {
      mark(team, s.id);
      any = true;
    }
  }
  if (any) {
    save();
    soon(800);
  }
});

async function listTeams() {
  const res = await api('/api/team/list');
  const before = new Set(st.teams.map((t) => t.id));
  st.email = res.email || '';
  st.teams = res.teams || [];
  st.listed = Date.now();
  // A team seen for the first time: send whatever this device already holds for it (e.g. from a paired phone).
  for (const t of st.teams) if (!before.has(t.id)) for (const s of lib.raw()) if (lib.libOf(s) === t.id) mark(t.id, s.id);
  save();
  changed();
}

async function sync() {
  if (!suite.ticket()) return set('out');
  if (busy) return void (again = true);
  busy = true;
  set('syncing');
  try {
    if (!st.listed || Date.now() - st.listed > LIST_EVERY) await listTeams();
    for (const t of st.teams) {
      const sending = [...(dirty.get(t.id) || [])];
      const scripts = lib.raw().filter((s) => sending.includes(s.id) && lib.libOf(s) === t.id);
      const res = await api('/api/team/sync', { account: t.id, since: st.rev[t.id] || 0, scripts });
      for (const id of sending) dirty.get(t.id)?.delete(id);
      st.rev[t.id] = res.rev;
      if (res.team?.name && res.team.name !== t.name) {
        t.name = res.team.name;
        changed();
      }
      save();
      if (res.scripts?.length) lib.merge(res.scripts, 'cloud', t.id);
    }
    set('idle');
  } catch (err) {
    if (err.status === 401) out();
    else if (err.status === 403) st.listed = 0; // dropped from a team: ask Lithos again next time
    if (err.status !== 401) set(navigator.onLine === false ? 'offline' : 'error');
  } finally {
    busy = false;
    if (again) {
      again = false;
      soon(300);
    }
  }
}
function soon(ms) {
  clearTimeout(timer);
  timer = setTimeout(tick, ms);
}
function tick() {
  clearTimeout(timer);
  if (!suite.ticket()) return set('out');
  if (document.visibilityState === 'visible') sync();
  timer = setTimeout(tick, POLL);
}
// Signed out of Lithos: stop syncing. Team scripts already on this device stay on it.
function out() {
  suite.forget();
  st = { teams: [], rev: {} };
  dirty.clear();
  save();
  set('out');
  changed();
}

document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && suite.ticket() && soon(200));
window.addEventListener('online', () => suite.ticket() && soon(200));
if (suite.ticket()) {
  if (suite.justSignedIn) st.listed = 0;
  soon(suite.justSignedIn ? 50 : 600);
}

export const teams = {
  get signedIn() {
    return !!suite.ticket();
  },
  get email() {
    return st.email || '';
  },
  get list() {
    return st.teams.slice();
  },
  get status() {
    return status;
  },
  name(id) {
    return st.teams.find((t) => t.id === id)?.name || 'Team library';
  },
  onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  signIn: suite.signIn,
  signOut: out,
  // Ask Lithos again for the team list (someone was just added) and sync now.
  refresh() {
    st.listed = 0;
    soon(0);
  },
  syncNow: () => soon(0),
};
