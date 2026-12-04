// A phone as one of the Hub's inputs. Two modes:
//   "Camera for the Hub": the phone sends a live preview (a video call over the same link
//     the remotes use), so the Hub can frame and monitor it. Full-quality recording on the
//     phone, started by the Hub, is the next stage.
//   "Mic for the Hub": sound only, from whichever mic is plugged into the phone (a DJI
//     receiver, a lav, a USB mic). The phone shows which mic it's using and picks a plugged-in
//     one over its own; the Hub lists it by that name and records it like any other mic.
//     While the Hub records, the phone also keeps its own full-quality copy (in Recordings),
//     so a Wi-Fi hiccup never costs the sound.
import * as store from './store.js';
import * as recs from './recstore.js';
import { keepAwake } from './wakelock.js';
import { fake, fakeStream } from './camera.js';

const $ = (id) => document.getElementById(id);
// Preview only: keep it light so it doesn't fight the network.
const PREVIEW = { maxBitrate: 1_200_000, maxHeight: 720 };
// Sound for the Hub: ask for far more than WebRTC's speech default (~32 kbps).
const MIC_SEND_BPS = 256_000;
// The phone's own mics, so a plugged-in one wins. iPhone calls its own "iPhone Microphone".
const BUILT_IN = /\b(iphone|ipad|built-?in|internal|default|communications|android|phone microphone|front|back|bottom|top)\b/i;
const AUDIO_TYPES = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'];

export function createCamFeed({ link, hub, toast, onHome }) {
  const view = $('camfeed');
  view.innerHTML = `
    <video class="cf-video" playsinline muted autoplay></video>
    <div class="cf-mic" hidden>
      <div class="cf-mic-ico"><svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M9 21h6"/></svg></div>
      <div class="cf-mic-name" data-m="name">Opening the mic…</div>
      <div class="cf-mic-kind muted small" data-m="kind"></div>
      <div class="hub-meter cf-meter"><span></span></div>
      <label class="cf-mic-pick"><span class="muted small">Microphone</span><select data-m="pick"></select></label>
      <div class="cf-mic-rec small" data-m="rec">The Hub records this mic. This phone also keeps its own copy of every take.</div>
    </div>
    <div class="cf-top">
      <button class="chip home-chip" data-f="home" aria-label="Home"><svg viewBox="0 0 24 24"><path d="M3 11l9-7 9 7M5 10v10h5v-6h4v6h5V10"/></svg></button>
      <button class="pill" data-f="code"><span class="dot"></span><span data-status>Not connected</span></button>
      <button class="chip" data-f="flip" aria-label="Switch camera"><svg viewBox="0 0 24 24"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><path d="M9 13a3 3 0 0 1 5-2M15 13a3 3 0 0 1-5 2"/></svg></button>
    </div>
    <div class="cf-ask" hidden>
      <div class="cf-card">
        <b data-ask-title>Camera for the Hub</b>
        <p class="muted small">Enter the code shown in the Hub on the computer.</p>
        <input class="code-input" maxlength="4" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="ABCD">
        <div class="status-line" data-err></div>
      </div>
    </div>`;
  const video = view.querySelector('video');
  const micBox = view.querySelector('.cf-mic');
  const pick = micBox.querySelector('[data-m=pick]');
  const ask = view.querySelector('.cf-ask');
  const input = ask.querySelector('input');
  const status = view.querySelector('[data-status]');
  const pill = view.querySelector('.pill');
  let active = false;
  let mode = 'camera'; // 'camera' | 'mic'
  let stream = null;
  let call = null;
  let facing = store.getPrefs().feedFacing || 'environment';
  let watch = 0;
  let micLabel = '';
  let meter = null; // { ctx, an, buf, level, raf }
  let backup = null; // { mr, id, n, pending }

  const hubCode = () => store.getPrefs().hubCode || '';
  function setHubCode(c) {
    const p = store.getPrefs();
    p.hubCode = c;
    store.savePrefs(p);
  }
  const what = () => (mode === 'mic' ? 'mic' : 'camera');

  function stopStream() {
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
  }

  // ------------------------------------------------------------------ camera mode
  async function openCamera() {
    stopStream();
    try {
      stream = fake
        ? fakeStream()
        : await navigator.mediaDevices.getUserMedia({
            video: { facingMode: facing, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          });
    } catch (err) {
      toast(err?.name === 'NotAllowedError' ? 'Camera blocked. Allow camera and microphone for this app in Settings.' : "Couldn't open the camera.");
      return;
    }
    if (!active) return stopStream();
    video.srcObject = stream;
    video.classList.toggle('front', facing === 'user');
    video.play().catch(() => {});
    hangUp();
    tick();
  }

  // ------------------------------------------------------------------ mic mode
  // Which mics the phone has. Names only appear once the mic is allowed, so this runs
  // after the first open.
  async function listMics() {
    const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    // "default"/"communications" are aliases of real devices on some systems.
    return all.filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications' && d.deviceId);
  }
  const plugged = (d) => d.label && !BUILT_IN.test(d.label);
  async function openMic(deviceId, auto = true) {
    stopStream();
    try {
      stream = fake
        ? new MediaStream(fakeStream().getAudioTracks())
        : await navigator.mediaDevices.getUserMedia({
            audio: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          });
    } catch (err) {
      // The mic remembered from last time isn't plugged in: take whatever is there.
      if (deviceId && err?.name === 'OverconstrainedError') return openMic(null, true);
      micBox.querySelector('[data-m=name]').textContent = err?.name === 'NotAllowedError' ? 'Microphone blocked' : "Couldn't open the mic";
      micBox.querySelector('[data-m=kind]').textContent = err?.name === 'NotAllowedError' ? 'Allow the microphone for this app in Settings.' : '';
      return;
    }
    if (!active) return stopStream();
    const mics = await listMics().catch(() => []);
    const track = stream.getAudioTracks()[0];
    const now = track?.getSettings?.().deviceId;
    // First open: if a plugged-in mic exists and we got the phone's own, switch to it.
    const better = mics.find(plugged);
    if (auto && better && better.deviceId !== now && !mics.find((d) => d.deviceId === now && plugged(d))) return openMic(better.deviceId, false);
    const dev = mics.find((d) => d.deviceId === now);
    micLabel = dev?.label || track?.label || 'Microphone';
    const p = store.getPrefs();
    p.feedMic = dev?.deviceId || '';
    store.savePrefs(p);
    micBox.querySelector('[data-m=name]').textContent = micLabel;
    micBox.querySelector('[data-m=kind]').textContent = plugged({ label: micLabel })
      ? 'Plugged into this phone'
      : "This is the phone's own mic. Plug in your mic (DJI receiver, lav, USB mic) and it switches over.";
    pick.replaceChildren(
      ...mics.map((d, i) => Object.assign(document.createElement('option'), { value: d.deviceId, textContent: d.label || `Microphone ${i + 1}`, selected: d.deviceId === now }))
    );
    pick.disabled = mics.length < 2;
    startMeter();
    hangUp(); // redial so the Hub gets the new mic's sound and name
    tick();
  }
  function startMeter() {
    stopMeter();
    try {
      const ctx = new AudioContext();
      ctx.resume?.().catch(() => {});
      const an = ctx.createAnalyser();
      an.fftSize = 1024;
      ctx.createMediaStreamSource(stream).connect(an);
      meter = { ctx, an, buf: new Float32Array(an.fftSize), level: 0, raf: 0 };
      const bar = micBox.querySelector('.cf-meter span');
      const draw = () => {
        if (!meter) return;
        meter.raf = requestAnimationFrame(draw);
        meter.an.getFloatTimeDomainData(meter.buf);
        let peak = 0;
        for (const v of meter.buf) peak = Math.max(peak, Math.abs(v));
        meter.level = Math.max(peak, meter.level * 0.9);
        const db = 20 * Math.log10(meter.level || 1e-6);
        bar.style.width = Math.max(0, Math.min(100, ((db + 60) / 60) * 100)) + '%';
        bar.classList.toggle('hot', db > -3);
      };
      draw();
    } catch {}
  }
  function stopMeter() {
    if (!meter) return;
    cancelAnimationFrame(meter.raf);
    meter.ctx.close().catch(() => {});
    meter = null;
  }
  pick.addEventListener('change', () => openMic(pick.value, false));
  // A mic plugged in or pulled out mid-session: follow it.
  navigator.mediaDevices?.addEventListener?.('devicechange', () => active && mode === 'mic' && !backup && openMic(null, true));

  // The Hub started or stopped recording: keep a full-quality copy here (Recordings).
  async function onRec(msg) {
    if (!active || mode !== 'mic' || !stream) return;
    const line = micBox.querySelector('[data-m=rec]');
    if (msg.on && !backup) {
      const mime = AUDIO_TYPES.find((t) => window.MediaRecorder?.isTypeSupported?.(t));
      if (!mime) return;
      const id = store.uid();
      const mr = new MediaRecorder(new MediaStream(stream.getAudioTracks()), { mimeType: mime, audioBitsPerSecond: 256_000 });
      backup = { mr, id, n: 0, pending: Promise.resolve() };
      await recs.begin({ id, started: Date.now(), ended: Date.now(), mime, title: `Mic backup · ${msg.take || 'take'} · ${micLabel}`, scriptId: null });
      mr.ondataavailable = (e) => {
        if (!e.data?.size || !backup) return;
        const b = backup;
        const n = b.n++;
        b.pending = b.pending.then(() => recs.chunk(id, n, e.data)).catch(() => {});
      };
      mr.onstop = async () => {
        const b = backup;
        backup = null;
        await b.pending;
        await recs.end(b.id, { ended: Date.now() });
        line.classList.remove('on');
        line.textContent = 'Take saved on this phone too: Home → Recordings.';
      };
      mr.start(1000);
      line.classList.add('on');
      line.textContent = '● Recording · this phone is keeping its own copy';
      pick.disabled = true;
    } else if (!msg.on && backup && backup.mr.state !== 'inactive') {
      backup.mr.stop();
      pick.disabled = pick.options.length < 2;
    }
  }

  // ------------------------------------------------------------------ the link to the Hub
  function hangUp() {
    try {
      call?.close();
    } catch {}
    call = null;
  }
  // Keep a call going while connected: iPhones drop links on lock, so redial as needed.
  function tick() {
    if (!active) return;
    const t = link.targetStatus;
    pill.className = 'pill ' + (t === 'connected' ? (call?.open ? 'ok' : 'wait') : t === 'idle' ? '' : t === 'notfound' ? 'bad' : 'wait');
    status.textContent = !link.targetCode ? 'Not connected' : t === 'connected' ? (call?.open ? `Live on Hub ${link.targetCode}` : `Joining Hub ${link.targetCode}…`) : t === 'notfound' ? `Hub ${link.targetCode} not found` : `Connecting to ${link.targetCode}…`;
    if (t === 'connected' && stream && !call) {
      call = mode === 'mic' ? link.callTarget(stream, { kind: 'mic', label: micLabel }) : link.callTarget(stream);
      if (call) {
        const mine = call;
        mine.on('close', () => call === mine && (call = null));
        mine.on('error', () => call === mine && (call = null));
        setTimeout(() => (mode === 'mic' ? richer(mine) : lighten(mine)), 1500);
      }
    }
  }
  async function lighten(c) {
    const sender = c?.peerConnection?.getSenders?.().find((s) => s.track?.kind === 'video');
    if (!sender) return;
    const h = sender.track.getSettings().height || 1080;
    const params = sender.getParameters();
    if (!params.encodings?.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = PREVIEW.maxBitrate;
    params.encodings[0].scaleResolutionDownBy = Math.max(1, h / PREVIEW.maxHeight);
    await sender.setParameters(params).catch(() => {});
  }
  async function richer(c) {
    const sender = c?.peerConnection?.getSenders?.().find((s) => s.track?.kind === 'audio');
    if (!sender) return;
    const params = sender.getParameters();
    if (!params.encodings?.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = MIC_SEND_BPS;
    params.encodings[0].priority = 'high';
    await sender.setParameters(params).catch(() => {});
  }

  function connectTo(code) {
    setHubCode(code);
    hub.setRole('camera'); // a source for the Hub, not a remote (camera or mic)
    link.connect(code);
    ask.hidden = true;
    tick();
  }
  input.addEventListener('input', () => {
    input.value = input.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    if (input.value.length < 4) return;
    const c = input.value;
    const err = ask.querySelector('[data-err]');
    if (!/^[A-HJ-KM-NP-Z2-9]{4}$/.test(c)) return (err.textContent = 'Codes are 4 letters/numbers, like K7QM.');
    if (c === link.code) return (err.textContent = "That's this phone's own code.");
    input.blur();
    connectTo(c);
  });

  view.addEventListener('click', (e) => {
    const f = e.target.closest('[data-f]')?.dataset.f;
    if (f === 'home') {
      if (backup && !confirm('The Hub is recording. Leave anyway? This phone stops its copy.')) return;
      onHome();
    } else if (f === 'code') {
      ask.hidden = false;
      input.value = '';
      setTimeout(() => input.focus(), 50);
    } else if (f === 'flip') {
      facing = facing === 'user' ? 'environment' : 'user';
      const p = store.getPrefs();
      p.feedFacing = facing;
      store.savePrefs(p);
      openCamera();
    }
  });

  function leave() {
    if (!active) return;
    active = false;
    view.hidden = true;
    clearInterval(watch);
    if (backup && backup.mr.state !== 'inactive') backup.mr.stop();
    hangUp();
    stopMeter();
    stopStream();
    video.srcObject = null;
    // Stop being a source: drop the Hub link, and go back to the remembered remote if any.
    if (hub.role === 'camera') {
      hub.setRole('remote');
      link.disconnect();
      const back = store.getRemoteCode();
      if (back) link.connect(back);
    }
  }

  return {
    linkStatus: () => active && tick(),
    onRec,
    enter(m = 'camera') {
      if (active && mode === m) return;
      if (active) leave();
      mode = m;
      active = true;
      view.hidden = false;
      view.classList.toggle('as-mic', mode === 'mic');
      video.hidden = mode === 'mic';
      micBox.hidden = mode !== 'mic';
      view.querySelector('[data-f=flip]').hidden = mode === 'mic';
      ask.querySelector('[data-ask-title]').textContent = mode === 'mic' ? 'Mic for the Hub' : 'Camera for the Hub';
      keepAwake();
      watch = setInterval(tick, 2000);
      const code = hubCode();
      if (code) connectTo(code);
      else ask.hidden = false;
      if (mode === 'mic') openMic(store.getPrefs().feedMic || null, true);
      else openCamera();
    },
    leave,
    get what() {
      return what();
    },
  };
}
