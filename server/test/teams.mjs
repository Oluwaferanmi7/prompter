// Team libraries end to end, against a running dev server pointed at a stand-in Lithos hub:
//   node test/teams.mjs            (starts the stand-in hub on 8795 and wrangler dev on 8788 itself)
// The stand-in answers GET /home like the suite hub: { email, name, account: { id, name }, accounts: [...] }.
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HUB_PORT = 8795, PORT = 8788;
const BASE = `http://127.0.0.1:${PORT}`;
let fails = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${msg}`);
  if (!cond) fails++;
};

// ---------------------------------------------------------------- stand-in hub
const CHURCH = { id: 'a-church1', name: 'Evangelical Church of the Trinity' };
const OTHER = { id: 'a-other2', name: 'Someone else' };
const PEOPLE = {
  'tk-fer': { email: 'feranmi@example.com', name: 'Feranmi', accounts: [{ ...CHURCH, role: 'owner' }] },
  'tk-vic': { email: 'victoria@example.com', name: 'Victoria', accounts: [{ ...CHURCH, role: 'member' }] },
  'tk-out': { email: 'outsider@example.com', name: 'Out', accounts: [{ ...OTHER, role: 'owner' }] },
  'tk-none': { email: 'solo@example.com', name: 'Solo', accounts: [] },
  'tk-old': { email: 'old@example.com', name: 'Old hub', old: true },
};
let hubCalls = 0;
const hub = createServer((req, res) => {
  hubCalls++;
  const url = new URL(req.url, 'http://x');
  const p = PEOPLE[(/^Bearer (.+)$/.exec(req.headers.authorization || '') || [])[1]];
  const send = (code, body) => (res.writeHead(code, { 'content-type': 'application/json' }), res.end(JSON.stringify(body)));
  if (url.pathname !== '/home') return send(404, { error: 'not found' });
  if (!p) return send(401, { error: 'signed out' });
  if (p.old) return send(200, { email: p.email, name: p.name, account: { name: 'Church' }, computers: [] }); // before account ids
  const want = url.searchParams.get('account');
  const account = (want && p.accounts.find((a) => a.id === want)) || p.accounts[0] || null;
  send(200, { email: p.email, name: p.name, account: account && { id: account.id, name: account.name }, accounts: p.accounts, computers: [] });
});
await new Promise((r) => hub.listen(HUB_PORT, '127.0.0.1', r));

// ---------------------------------------------------------------- dev server
const wrangler = path.join(root, 'node_modules/wrangler/bin/wrangler.js');
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' };
spawnSync(process.execPath, [wrangler, 'd1', 'execute', 'prompter', '--local', '--file=schema.sql'], { cwd: root, env, encoding: 'utf8' });
const dev = spawn(process.execPath, [wrangler, 'dev', '--port', String(PORT), '--ip', '127.0.0.1', '--var', `HUB_URL:http://127.0.0.1:${HUB_PORT}`, '--show-interactive-dev-session=false'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
dev.stdout.on('data', (d) => (log += d));
dev.stderr.on('data', (d) => (log += d));
const stop = () => {
  try { dev.kill(); } catch {}
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(dev.pid), '/T', '/F']);
  hub.close();
};
for (let i = 0; ; i++) {
  try {
    if ((await fetch(BASE + '/')).ok) break;
  } catch {}
  if (i > 120) {
    console.log(log);
    stop();
    throw new Error('dev server did not start');
  }
  await new Promise((r) => setTimeout(r, 500));
}

const call = (ticket, p, body) =>
  fetch(BASE + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', origin: 'http://localhost:5173', ...(ticket ? { authorization: 'Bearer ' + ticket } : {}) }, body: body ? JSON.stringify(body) : undefined })
    .then(async (r) => ({ status: r.status, cors: r.headers.get('access-control-allow-origin'), body: await r.json().catch(() => ({})) }));
const sync = (ticket, body) => call(ticket, '/api/team/sync', body);
const run = Date.now().toString(36); // fresh ids each run (the local database persists between runs)

try {
  // ---- who's on which team
  let r = await call('tk-fer', '/api/team/list');
  ok(r.status === 200 && r.body.teams.length === 1 && r.body.teams[0].id === CHURCH.id && r.body.teams[0].role === 'owner', 'team list comes from Lithos');
  ok(r.cors === 'http://localhost:5173', 'team API answers the app (CORS)');
  ok((await call('tk-none', '/api/team/list')).body.teams.length === 0, 'someone on no team gets an empty list');
  ok((await call('tk-old', '/api/team/list')).body.teams.length === 0, "a hub that doesn't send account ids yet: no teams, no error");
  ok((await call('bad', '/api/team/list')).status === 401, 'a ticket Lithos refuses → 401');
  ok((await call('', '/api/team/list')).status === 401, 'no ticket → 401');

  // ---- Feranmi adds a script, Victoria sees it without the phones ever connecting
  const t0 = Date.now();
  const id = 'team-' + run;
  r = await sync('tk-fer', { account: CHURCH.id, since: 0, scripts: [{ id, title: 'Ep 99 intro', text: 'Welcome back.', updated: t0 }] });
  ok(r.status === 200 && r.body.scripts.some((s) => s.id === id) && r.body.team?.name === CHURCH.name, 'Feranmi uploads to the team library');
  r = await sync('tk-vic', { account: CHURCH.id, since: 0, scripts: [] });
  ok(r.body.scripts.some((s) => s.id === id && s.text === 'Welcome back.'), 'Victoria sees it');
  const revV = r.body.rev;
  r = await sync('tk-vic', { account: CHURCH.id, since: revV, scripts: [{ id, title: 'Ep 99 intro', text: 'Welcome back, everyone.', updated: t0 + 1000 }] });
  ok(r.status === 200, 'Victoria edits it');
  r = await sync('tk-fer', { account: CHURCH.id, since: 0, scripts: [] });
  ok(r.body.scripts.find((s) => s.id === id)?.text === 'Welcome back, everyone.', "Feranmi gets Victoria's edit");
  r = await sync('tk-fer', { account: CHURCH.id, since: 0, scripts: [{ id, title: 'x', text: 'stale', updated: t0 }] });
  ok(r.body.scripts.find((s) => s.id === id)?.text === 'Welcome back, everyone.', 'an older edit never overwrites a newer one');

  // ---- outsiders and made-up teams
  r = await sync('tk-out', { account: CHURCH.id, since: 0, scripts: [{ id: 'hijack-' + run, title: 'x', text: 'x', updated: Date.now() }] });
  ok(r.status === 403 && !r.body.scripts, "someone on another team can't read or write this team");
  ok((await sync('tk-none', { account: CHURCH.id, since: 0, scripts: [] })).status === 403, "someone on no team can't either");
  ok((await sync('tk-old', { account: CHURCH.id, since: 0, scripts: [] })).status === 403, "an old-style hub answer doesn't open a team");
  ok((await sync('bad', { account: CHURCH.id, since: 0, scripts: [] })).status === 401, 'bad ticket → 401');
  ok((await sync('tk-fer', { account: 'a b/c', since: 0, scripts: [] })).status === 400, 'a malformed team id → 400');
  r = await sync('tk-out', { account: OTHER.id, since: 0, scripts: [] });
  ok(r.status === 200 && !r.body.scripts.some((s) => s.id === id), "another team's library doesn't contain ours");

  // ---- the personal library is untouched
  const signin = await fetch(`${BASE}/google/start?return=${encodeURIComponent('http://localhost:5173/')}&dev=feranmi@example.com`, { redirect: 'manual' });
  const code = /#\/signin\?c=([\w-]+)/.exec(signin.headers.get('location') || '')?.[1];
  const tok = (await call('', '/api/session', { code })).body.token;
  r = await call(tok, '/api/sync', { since: 0, scripts: [] });
  ok(r.status === 200 && !r.body.scripts.some((s) => s.id === id), "team scripts never land in Feranmi's own library");
  ok((await call(tok, '/api/team/list')).status === 401, "the personal sign-in can't be used as a Lithos ticket");

  // ---- hub answers are cached briefly
  const before = hubCalls;
  for (let i = 0; i < 3; i++) await sync('tk-vic', { account: CHURCH.id, since: 0, scripts: [] });
  ok(hubCalls === before, 'repeat syncs reuse the hub answer (no call per sync)');
} finally {
  stop();
}
console.log(fails ? `\n${fails} failed` : '\nall good');
process.exit(fails ? 1 : 0);
