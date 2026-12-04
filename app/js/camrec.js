// Recording a camera the way Sardius streams one: a fixed clock, not "whenever a frame turns up".
//
// The browser's own recorder (MediaRecorder) writes frames as the camera delivers them, so a
// USB camera that hiccups gives an uneven frame rate (the Sony measured ~26 fps on a 30 fps
// feed). Here a timer pinned to the wall clock asks for exactly fps frames a second; each tick
// takes the camera's latest picture (the same one again if the camera is late) and the
// laptop's hardware H.264 encoder (WebCodecs) encodes it with its exact time. The frames are
// written as FLV tags (the format Sardius feeds FFmpeg), and after Stop the desktop app's
// usual remux turns the file into a normal MP4: constant frame rate, every camera on the
// same clock, no re-encode.
//
// Every camera in a take shares one t0, so frame N is the same instant on every camera.

function flvTag(isKey, tsMs, packetType, payload) {
  const size = 5 + payload.length;
  const buf = new Uint8Array(11 + size + 4);
  const dv = new DataView(buf.buffer);
  buf[0] = 9; // video
  buf[1] = (size >> 16) & 0xff;
  buf[2] = (size >> 8) & 0xff;
  buf[3] = size & 0xff;
  buf[4] = (tsMs >> 16) & 0xff;
  buf[5] = (tsMs >> 8) & 0xff;
  buf[6] = tsMs & 0xff;
  buf[7] = (tsMs >> 24) & 0xff;
  buf[11] = (isKey ? 0x10 : 0x20) | 7; // frame type | AVC
  buf[12] = packetType; // 0 = sequence header (avcC), 1 = NAL units
  buf.set(payload, 16); // composition time (13–15) stays 0: no B-frames
  dv.setUint32(11 + size, 11 + size);
  return buf;
}
// "FLV", version 1, video only, header size 9, then PreviousTagSize0.
const FLV_HEADER = new Uint8Array([0x46, 0x4c, 0x56, 1, 1, 0, 0, 0, 9, 0, 0, 0, 0]);

export const camRecSupported = () => typeof window.VideoEncoder === 'function' && typeof window.VideoFrame === 'function';

// Bitrate by picture size: ~20 Mbps for 1080p30, scaled by pixels and frame rate.
const kbpsFor = (w, h, fps) => Math.round(Math.min(80000, Math.max(6000, ((w * h) / (1920 * 1080)) * 20000 * (fps / 30))));

async function pickConfig(w, h, fps) {
  const mbs = Math.ceil(w / 16) * Math.ceil(h / 16);
  const lv = mbs > 22080 ? '33' : mbs > 8704 ? '32' : '2A'; // 5.1 for 4K, 5.0, else 4.2
  const base = { width: w, height: h, framerate: fps, bitrate: kbpsFor(w, h, fps) * 1000, latencyMode: 'quality', avc: { format: 'avc' } };
  const tries = [
    { ...base, codec: `avc1.6400${lv}`, hardwareAcceleration: 'prefer-hardware', label: 'hardware H.264 (High)' },
    { ...base, codec: `avc1.4D40${lv}`, hardwareAcceleration: 'prefer-hardware', label: 'hardware H.264 (Main)' },
    { ...base, codec: `avc1.6400${lv}`, hardwareAcceleration: 'no-preference', label: 'H.264 (High)' },
  ];
  for (const { label, ...cfg } of tries) {
    try {
      if ((await VideoEncoder.isConfigSupported(cfg)).supported) return { cfg, label };
    } catch {}
  }
  return null;
}

// stream: the camera's MediaStream. write(Uint8Array) → Promise, called in order.
// Returns null if this computer can't encode that size; the caller falls back to MediaRecorder.
export async function createCamRecorder(stream, write) {
  const track = stream.getVideoTracks()[0];
  const set = track?.getSettings?.() || {};
  const w = set.width & ~1;
  const h = set.height & ~1;
  // The camera's own rate, rounded: 29.97 → 30, 59.94 → 60, 25, 24.
  const fps = Math.max(1, Math.round(set.frameRate || 30));
  if (!w || !h) return null;
  const picked = await pickConfig(w, h, fps);
  if (!picked) return null;

  const video = Object.assign(document.createElement('video'), { muted: true, playsInline: true, srcObject: new MediaStream([track]) });
  await video.play().catch(() => {});
  // Count the pictures the camera actually delivers, to report how often a frame was repeated.
  let fresh = 0;
  if (video.requestVideoFrameCallback) {
    const onFrame = () => {
      fresh++;
      if (r.running) video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
  }

  const r = {
    label: picked.label,
    w,
    h,
    fps,
    kbps: Math.round(picked.cfg.bitrate / 1000),
    running: false,
    frame: 0,
    skipped: 0,
    repeated: 0,
    error: null,
    chain: write(FLV_HEADER),
    out: [],
    outBytes: 0,
  };
  let lastFresh = -1;
  const flush = () => {
    if (!r.out.length) return;
    const all = new Uint8Array(r.outBytes);
    let o = 0;
    for (const b of r.out) all.set(b, o), (o += b.length);
    r.out = [];
    r.outBytes = 0;
    r.chain = r.chain.then(() => write(all)).catch((err) => (r.error = String(err?.message || err)));
  };
  const push = (b) => {
    r.out.push(b);
    r.outBytes += b.length;
    if (r.outBytes > 4e6) flush();
  };
  let sentHeader = false;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      const desc = meta?.decoderConfig?.description;
      if (desc && !sentHeader) {
        sentHeader = true;
        const d = desc instanceof ArrayBuffer ? new Uint8Array(desc) : new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength);
        push(flvTag(true, 0, 0, d.slice()));
      }
      const payload = new Uint8Array(chunk.byteLength);
      chunk.copyTo(payload);
      push(flvTag(chunk.type === 'key', Math.round(chunk.timestamp / 1000), 1, payload));
    },
    error: (err) => (r.error = String(err?.message || err)),
  });
  encoder.configure(picked.cfg);

  let tick = 0;
  let flusher = 0;
  // The camera's own count of the pictures it delivered (Chrome), else the frame callback.
  const delivered = () => (track.stats && typeof track.stats.totalFrames === 'number' ? track.stats.deliveredFrames ?? track.stats.totalFrames : null);
  r.start = (t0) => {
    r.running = true;
    r.t0 = t0;
    r.del0 = delivered();
    tick = setInterval(() => {
      const target = Math.floor(((performance.now() - r.t0) * fps) / 1000);
      let n = target - r.frame;
      if (n <= 0 || video.readyState < 2) return;
      if (n > 10) {
        // The computer stalled (sleep, heavy load): don't burst; the gap is a gap.
        r.skipped += n - 10;
        r.frame += n - 10;
        n = 10;
      }
      for (let i = 0; i < n; i++) {
        const key = r.frame % (fps * 2) === 0; // a keyframe every 2 s: quick to scrub
        if (!key && encoder.encodeQueueSize > fps) {
          r.skipped++; // a whole second backed up (GPU swamped): skip rather than pile up
          r.frame++;
          continue;
        }
        if (fresh === lastFresh) r.repeated++;
        lastFresh = fresh;
        const f = new VideoFrame(video, { timestamp: Math.round((r.frame * 1e6) / fps), duration: Math.round(1e6 / fps) });
        if (encoder.state === 'configured') encoder.encode(f, { keyFrame: key });
        f.close();
        r.frame++;
      }
    }, 1000 / fps / 2);
    flusher = setInterval(flush, 1000);
  };
  r.stop = async () => {
    r.running = false;
    clearInterval(tick);
    clearInterval(flusher);
    try {
      await encoder.flush();
      encoder.close();
    } catch {}
    flush();
    await r.chain;
    video.srcObject = null;
    return {
      encoder: r.label,
      size: `${w}×${h}`,
      fps,
      kbps: r.kbps,
      frames: r.frame,
      // How many pictures the camera really sent per second; the rest of the frames repeat one.
      camera_fps: (() => {
        const d = delivered();
        const secs = r.frame / fps;
        if (d != null && r.del0 != null && secs) return Math.round(((d - r.del0) / secs) * 10) / 10;
        return fresh && secs ? Math.round(((r.frame - r.repeated) / r.frame) * fps * 10) / 10 : null;
      })(),
      skipped: r.skipped,
    };
  };
  return r;
}
