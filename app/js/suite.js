// Church apps (2026-12-02): Sapphire is the one app on the phone. Signed in to the suite account, Home also
// lists the church apps (Topaz, Sardius, Emerald, Beryl, Chrysoprasus) that a computer on the account has,
// and each computer. Tapping one opens that computer's own page on the same Wi-Fi, carrying a ticket.
// Someone who only uses Sapphire sees one small "Church apps" link and nothing else.
// This file never touches the script library or Sapphire's cloud: the suite has its own sign-in and server.
// On this laptop's own test server only, a stand-in hub can be set (localStorage 'suite.hub').
const local = ['localhost', '127.0.0.1'].includes(location.hostname);
export const HUB = (local && (() => { try { return localStorage.getItem('suite.hub'); } catch { return ''; } })()) || 'https://suite-hub.josephfatile8.workers.dev';
const KEY = 'suite.home';
const NAMES = { topaz: 'Topaz', sardius: 'Sardius', emerald: 'Emerald', beryl: 'Beryl', chrysoprasus: 'Chrysoprasus' };
const ORDER = ['topaz', 'sardius', 'emerald', 'beryl', 'chrysoprasus'];

// Back from the sign-in: the ticket is in the address. Keep it and go to Home (runs before main.js routes).
{
  const m = /[#&]suite=([\w-]+\.[\w-]+\.[\w-]+)/.exec(location.hash);
  if (m) {
    try { localStorage.setItem(KEY, m[1]); } catch {}
    history.replaceState(null, '', location.pathname + location.search + '#/home');
  }
}

const ticket = () => { try { return localStorage.getItem(KEY) || ''; } catch { return ''; } };
const forget = () => { try { localStorage.removeItem(KEY); } catch {} };
const signIn = () => { location.href = `${HUB}/signin?return=${encodeURIComponent(location.origin + location.pathname)}`; };
const api = async (path, opts = {}) => {
  const r = await fetch(HUB + path, { ...opts, headers: { authorization: 'Bearer ' + ticket(), 'content-type': 'application/json' }, cache: 'no-store' });
  if (r.status === 401) { forget(); return null; }
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
};
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return !t ? 'never seen' : m < 2 ? 'just now' : m < 90 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };

// Mounts into Home. `box` is an empty element; `link` is the small link in the row under it.
export function createSuite(box, link) {
  let me = null, app = null, busy = false;
  link.addEventListener('click', () => (ticket() ? refresh(true) : signIn()));

  function render() {
    box.textContent = '';
    const apps = me ? ORDER.filter((a) => me.computers.some((c) => c.app === a)) : [];
    link.hidden = apps.length > 0;            // with church apps, the section itself is the way in
    link.textContent = ticket() ? 'Church apps' : 'Church apps · sign in';
    box.hidden = !apps.length;
    if (!apps.length) return;
    if (!apps.includes(app)) app = apps[0];
    const head = el('div', 'sx-head');
    head.append(el('b', '', me.account?.name || 'Church apps'), el('small', '', me.email));
    const out = el('button', 'btn ghost small', 'Sign out');
    out.onclick = () => { forget(); me = null; render(); };
    head.append(out);
    const tabs = el('div', 'sx-tabs');
    for (const a of apps) {
      const t = el('button', 'sx-tab' + (a === app ? ' on' : ''), NAMES[a]);
      t.onclick = () => { app = a; render(); };
      tabs.append(t);
    }
    const list = el('div', 'sx-list');
    for (const c of me.computers.filter((x) => x.app === app)) {
      const row = el('button', 'sx-pc' + (c.open ? ' open' : ''));
      row.append(el('i'), el('span', '', c.computer), el('small', '', c.open ? 'open' : `closed · ${ago(c.seen)}`));
      row.onclick = () => (c.open ? go(c, row) : closed(c, row));
      list.append(row);
    }
    if (!me.computers.some((x) => x.app === app && x.open)) list.append(el('div', 'sx-none', `${NAMES[app]} isn't open on any computer right now. Open it on one and it shows up here as open within a minute.`));
    const note = el('div', 'sx-note', 'Your phone has to be on the same Wi-Fi as the computer.');
    box.append(head, tabs, list, note);
  }

  // A computer that isn't running the app: say so here instead of sending Safari to a page that can't load.
  function closed(c, row) {
    const old = row.nextElementSibling;
    if (old && old.classList.contains('sx-closed')) return old.remove();
    const msg = el('div', 'sx-closed');
    msg.append(el('span', '', `${NAMES[c.app]} isn't open on ${c.computer}. Open it there, then tap again.`));
    const tryIt = el('button', 'btn ghost small', 'Try anyway');
    tryIt.onclick = () => go(c, row);
    msg.append(tryIt);
    row.after(msg);
  }

  async function go(c, row) {
    if (busy) return;
    const addr = (c.addrs || [])[0];
    if (!addr) return alert(`${c.computer} hasn't said where it is on the Wi-Fi yet. Open ${NAMES[c.app]} there and try again.`);
    busy = true; row.classList.add('busy');
    try {
      const r = await api('/home/ticket', { method: 'POST', body: JSON.stringify({ origin: addr }) });
      if (!r) { me = null; render(); return signIn(); }
      location.href = `${addr}/#suite=${r.ticket}`;
    } catch { alert("Couldn't reach the suite server. Check the internet and try again."); }
    finally { busy = false; row.classList.remove('busy'); }
  }

  async function refresh(tapped) {
    if (!ticket()) { me = null; render(); return; }
    try {
      me = await api('/home');
      if (!me) return tapped ? signIn() : render();
      render();
      if (tapped && !me.computers.length) alert('No computer on your account has a church app yet. Sign one in from the app on that computer (Account › Sign in).');
    } catch { render(); }
  }
  render();
  refresh(false);
  return { refresh: () => refresh(false) };
}
