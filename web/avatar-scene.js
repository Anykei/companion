import {clipDuration, frameAt, geometryAt, zoneAt} from "./atelier/packages.js";
import {sceneNow} from "./atelier/director.js";

function canvasTransform(canvas) {
  const rect = canvas.getBoundingClientRect();
  const css = getComputedStyle(canvas);
  const left = parseFloat(css.paddingLeft), top = parseFloat(css.paddingTop);
  const width = rect.width - left - parseFloat(css.paddingRight);
  const height = rect.height - top - parseFloat(css.paddingBottom);
  const scale = Math.min(width / canvas.width, height / canvas.height);
  if (!(scale > 0)) return null;
  return {x: rect.left + left + (width - canvas.width * scale) / 2,
    y: rect.top + top + height - canvas.height * scale, scale};
}

function pointOnCanvas(canvas, x, y) {
  const transform = canvasTransform(canvas);
  if (!transform) return null;
  const px = Math.floor((x - transform.x) / transform.scale);
  const py = Math.floor((y - transform.y) / transform.scale);
  if (px < 0 || py < 0 || px >= canvas.width || py >= canvas.height) return null;
  return [px, py];
}

export class AvatarScene {
  constructor(canvas) {
    this.canvas = canvas;
    this.context = canvas.getContext("2d", {willReadFrequently: true});
    this.cache = new Map();
  }

  show(pack, frame, clip, stampMs, loop) {
    const view = pack.views[frame];
    if (!view || !this.context) return false;
    clearTimeout(this.transitionTimer);
    const old = this.playing;
    if (old?.pack === pack && old.view === view && old.clip === clip && old.stampMs === stampMs && old.loop === loop)
      return true;
    const now = sceneNow();
    if (old?.clip && clip && old.pack === pack && old.view === view &&
        (old.clip.action === clip.action || old.clip.action === "wait_long") && old.clip.to === clip.from &&
        ["in", "hold", "micro"].includes(old.clip.phase) && ["ready", "out"].includes(clip.phase)) {
      const duration = clipDuration(old.clip);
      const played = Math.max(0, now - old.stampMs);
      const elapsed = old.loop && duration ? played % duration : played;
      const next = old.clip.safeMs?.find(safe => safe >= elapsed) ?? duration;
      if (next - elapsed > 7 && elapsed >= 0) {
        this.transitionTimer = setTimeout(() => this.apply(pack, frame, view, clip, sceneNow(), loop), next - elapsed);
        return true;
      }
    }
    this.apply(pack, frame, view, clip, stampMs, loop);
    return true;
  }

  apply(pack, frame, view, clip, stampMs, loop) {
    const old = this.playing;
    if (old?.pack === pack && old.view === view && old.clip && clip &&
        ["ready", "out"].includes(clip.phase) && old.clip.to !== clip.from) clip = null;
    cancelAnimationFrame(this.raf);
    if (!old || old.view !== view || old.pack !== pack) {
      this.canvas.width = view.size[0];
      this.canvas.height = view.size[1];
      this.cache.clear();
      this.shown = null;
    }
    this.playing = {pack, view, clip, stampMs, loop};
    this.canvas.hidden = false;
    this.canvas.dataset.framing = frame;
    this.canvas.dataset.action = clip?.action ?? "still";
    this.canvas.dataset.phase = clip?.phase ?? "";
    this.canvas.dataset.variant = clip?.variant ?? "";
    this.paint();
  }

  stop() {
    cancelAnimationFrame(this.raf);
    clearTimeout(this.transitionTimer);
    this.playing = this.shown = null;
    this.cache.clear();
    this.canvas.hidden = true;
    if (this.context) this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  image(url) {
    if (this.cache.has(url)) {
      const current = this.cache.get(url);
      this.cache.delete(url);
      this.cache.set(url, current);
      return current;
    }
    const image = new Image();
    image.decoding = "async";
    const current = {image, ready: false, failed: false};
    this.cache.set(url, current);
    if (this.cache.size > 24) this.cache.delete(this.cache.keys().next().value);
    const wake = () => {
      if (this.cache.get(url) !== current || !this.playing) return;
      cancelAnimationFrame(this.raf);
      this.raf = requestAnimationFrame(() => this.paint());
    };
    image.onload = () => { current.ready = true; wake(); };
    image.onerror = () => { current.failed = true; wake(); };
    image.src = url;
    return current;
  }

  async prepareClip(clip) {
    const current = this.playing;
    if (!current?.view.clips.includes(clip)) return false;
    const paths = new Set([frameAt(clip, 0).path, current.view.still]);
    try {
      await Promise.all([...paths].map(async path => {
        const entry = this.image(current.pack.url(path));
        await entry.image.decode();
        entry.ready = true;
      }));
    } catch { return false; }
    return this.playing?.view === current.view && this.playing.pack === current.pack;
  }

  paint() {
    const current = this.playing;
    if (!current) return;
    const {view, clip, pack, stampMs, loop} = current;
    const total = clip ? clipDuration(clip) : 0;
    const now = Math.max(0, sceneNow() - stampMs);
    const elapsed = total > 0 ? loop ? now % total : Math.min(now, total - 0.001) : 0;
    const wanted = clip ? frameAt(clip, elapsed) : null;
    const asset = wanted && this.image(pack.url(wanted.path));
    const needsStill = !this.shown || this.shown.view !== view || asset?.failed || !clip;
    const frame = wanted && asset.ready ? wanted : needsStill ? {path: view.still} : null;
    if (frame) {
      const image = this.image(pack.url(frame.path));
      if (image.ready) {
        const key = [frame.path, frame.rect, frame.offset].join(":");
        if (this.shown?.key !== key) {
          this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
          if (frame.rect) {
            const [sx, sy, width, height] = frame.rect;
            const [x, y] = frame.offset ?? [0, 0];
            this.context.drawImage(image.image, sx, sy, width, height, x, y, width, height);
          } else {
            this.context.drawImage(image.image, 0, 0);
          }
        }
        this.shown = {key, view, clip: frame === wanted ? clip : null, elapsed};
      }
    }
    if (total > 0 && (loop || now < total)) {
      const next = frameAt(clip, loop ? (now + 90) % total : Math.min(now + 90, total - 0.001));
      if (next && next.path !== wanted?.path) this.image(pack.url(next.path));
      this.raf = requestAnimationFrame(() => this.paint());
    }
  }

  contactAt(clientX, clientY) {
    if (this.canvas.hidden || !this.shown) return null;
    const point = pointOnCanvas(this.canvas, clientX, clientY);
    if (!point) return null;
    if (this.context.getImageData(point[0], point[1], 1, 1).data[3] < 16) return null;
    const {view, clip, elapsed} = this.shown;
    if (clip && (clip.action !== "idle" || clip.from !== "neutral" || clip.to !== "neutral")) return null;
    const {zones, anchors} = geometryAt(view, clip, elapsed);
    const zone = zoneAt(zones, point[0], point[1]);
    if (!zone) return null;
    const side = anchors.face ? point[0] < anchors.face[0] ? "left" : "right" : undefined;
    return {zone, side};
  }

  effectLayout(effect) {
    if (this.canvas.hidden || !this.playing) return null;
    const transform = canvasTransform(this.canvas);
    const {view} = this.playing;
    const shown = this.shown;
    const anchor = geometryAt(view, shown?.clip, shown?.elapsed).anchors[effect.anchor];
    if (!transform || !anchor || !effect.pivot || !effect.size) return null;
    const rect = this.canvas.parentElement.getBoundingClientRect();
    return {
      left: transform.x - rect.left + (anchor[0] - effect.pivot[0]) * transform.scale,
      top: transform.y - rect.top + (anchor[1] - effect.pivot[1]) * transform.scale,
      width: effect.size[0] * transform.scale,
      height: effect.size[1] * transform.scale,
    };
  }
}
