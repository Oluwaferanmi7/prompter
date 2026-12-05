import { NS } from './store.js'; // the test bench's two "phones" keep separate sign-ins
// Lithos sign-in, for team script libraries only (2026-12-05). Sapphire's Home has no Lithos link; Lithos itself opens Sapphire.
// Signing in goes to HUB/signin and comes back with #suite=<"home" ticket>, kept on this device.
// Someone who never signs in to Lithos keeps Sapphire exactly as before.
// On this laptop's own test server only, a stand-in hub can be set (localStorage 'suite.hub').
const local = ['localhost', '127.0.0.1'].includes(location.hostname);
export const HUB = (local && (() => { try { return localStorage.getItem('suite.hub'); } catch { return ''; } })()) || 'https://suite-hub.josephfatile8.workers.dev';
const KEY = NS + 'suite.home';

// Back from the sign-in: the ticket is in the address. Keep it and land on the Scripts list (runs before main.js routes).
export let justSignedIn = false;
{
  const m = /[#&]suite=([\w-]+\.[\w-]+\.[\w-]+)/.exec(location.hash);
  if (m) {
    try { localStorage.setItem(KEY, m[1]); } catch {}
    justSignedIn = true;
    history.replaceState(null, '', location.pathname + location.search + '#/home');
  }
}

export const ticket = () => { try { return localStorage.getItem(KEY) || ''; } catch { return ''; } };
export const forget = () => { try { localStorage.removeItem(KEY); } catch {} };
export const signIn = () => { location.href = `${HUB}/signin?return=${encodeURIComponent(location.origin + location.pathname + location.search)}`; };
