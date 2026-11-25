/* ==========================================================================
   Full-Screen Audio-Reactive Visualizer (Landscape / Portrait + Moving Logo)
   Modes: spectrum-tunnel | radial-bars | aurora-waves | kaleidoscope
   Logo Motion: bounce | orbit | center-pulse
   Orientation: landscape | portrait | portrait-ccw
   ========================================================================== */
window.JukeboxVisualizer = class JukeboxVisualizer {
  constructor(audioEngine, options = {}) {
    this.audioEngine = audioEngine;
    this.overlay = document.getElementById("viz-overlay");
    this.stage = document.getElementById("viz-stage");
    this.canvas = document.getElementById("viz-canvas");
    this.controlsBar = document.getElementById("viz-controls");
    this.hud = document.getElementById("viz-hud");

    this.onClose = options.onClose || (() => {});

    this.active = false;
    this.mode = "spectrum-tunnel";
    this.orientation = "landscape";
    this.logoMotion = "bounce";
    this.showHud = true;

    this.theme = {};
    this.logoImg = null;
    this.logoSrc = null;

    this._raf = null;
    this._hideTimer = null;
    this._lastTs = 0;
    this._t = 0;

    // Smoothed audio metrics
    this._bass = 0;
    this._mid = 0;
    this._treble = 0;
    this._prevBass = 0;
    this._beat = 0;
    this._timeData = null;

    // Scene state
    this._sparks = [];
    this._rings = [];
    this._stars = [];
    this._logoPos = { x: 0.5, y: 0.45, vx: 0.14, vy: 0.11, flash: 0 };

    this._initStars();
    this._bindControls();
  }

  _initStars() {
    this._stars = [];
    for (let i = 0; i < 85; i++) {
      this._stars.push({
        angle: Math.random() * Math.PI * 2,
        dist: Math.random(),
        speed: 0.12 + Math.random() * 0.35,
        size: 1.2 + Math.random() * 2.4,
      });
    }
  }

  _bindControls() {
    if (!this.overlay) return;

    const bumpControls = () => {
      if (!this.controlsBar) return;
      this.controlsBar.classList.remove("viz-controls--hidden");
      clearTimeout(this._hideTimer);
      this._hideTimer = setTimeout(() => {
        if (this.active && this.controlsBar) {
          this.controlsBar.classList.add("viz-controls--hidden");
        }
      }, 4200);
    };

    this.overlay.addEventListener("pointerdown", bumpControls);
    this.overlay.addEventListener("mousemove", bumpControls);

    const modeBtn = document.getElementById("viz-btn-mode");
    const logoBtn = document.getElementById("viz-btn-logo");
    const orientBtn = document.getElementById("viz-btn-orient");
    const hudBtn = document.getElementById("viz-btn-hud");
    const fsBtn = document.getElementById("viz-btn-fs");
    const closeBtn = document.getElementById("viz-btn-close");

    const MODES = ["spectrum-tunnel", "radial-bars", "aurora-waves", "kaleidoscope"];
    const MOTIONS = ["bounce", "orbit", "center-pulse"];
    const ORIENTS = ["landscape", "portrait", "portrait-ccw"];

    if (modeBtn) {
      modeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const next = MODES[(MODES.indexOf(this.mode) + 1) % MODES.length];
        this.configure({ mode: next });
        bumpControls();
      });
    }
    if (logoBtn) {
      logoBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const next = MOTIONS[(MOTIONS.indexOf(this.logoMotion) + 1) % MOTIONS.length];
        this.configure({ logo_motion: next });
        bumpControls();
      });
    }
    if (orientBtn) {
      orientBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const next = ORIENTS[(ORIENTS.indexOf(this.orientation) + 1) % ORIENTS.length];
        this.configure({ orientation: next });
        bumpControls();
      });
    }
    if (hudBtn) {
      hudBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.configure({ show_hud: !this.showHud });
        bumpControls();
      });
    }
    if (fsBtn) {
      fsBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!document.fullscreenElement) {
          document.documentElement.requestFullscreen?.().catch(() => {});
        } else {
          document.exitFullscreen?.().catch(() => {});
        }
        bumpControls();
      });
    }
    if (closeBtn) {
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.close();
      });
    }

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.active) {
        this.close();
      }
    });
  }

  setTheme(theme) {
    this.theme = theme || {};
    const url = this.theme.logo_url ? `${this.theme.logo_url}?v=${Date.now()}` : null;
    if (!url) {
      this.logoImg = null;
      this.logoSrc = null;
      return;
    }
    if (this.logoSrc === this.theme.logo_url && this.logoImg && this.logoImg.complete) {
      // Still reload in case the same filename was overwritten
    }
    this.logoSrc = this.theme.logo_url;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      this.logoImg = img;
    };
    img.onerror = () => {
      this.logoImg = null;
    };
    img.src = url;
  }

  updateNowPlaying(playing, guestUrl) {
    const coverEl = document.getElementById("viz-hud-cover");
    const titleEl = document.getElementById("viz-hud-title");
    const artistEl = document.getElementById("viz-hud-artist");
    const qrEl = document.getElementById("viz-hud-qr");
    if (playing && playing.track) {
      if (titleEl) titleEl.textContent = playing.track.title;
      if (artistEl) artistEl.textContent = playing.track.artist;
      if (coverEl && playing.track.cover_url && coverEl.getAttribute("src") !== playing.track.cover_url) {
        coverEl.src = playing.track.cover_url;
      }
    }
    if (qrEl && !qrEl.getAttribute("src")) {
      qrEl.src = `/api/qr.png?t=${Math.floor(Date.now() / 60000)}`;
    }
  }

  updateProgress(current, duration) {
    const fill = document.getElementById("viz-hud-progress");
    if (fill) {
      const pct = duration > 0 ? Math.min(100, (current / duration) * 100) : 0;
      fill.style.width = `${pct}%`;
    }
  }

  configure(cfg = {}) {
    if (cfg.mode) this.mode = cfg.mode;
    if (cfg.orientation) this.orientation = cfg.orientation;
    if (cfg.logo_motion) this.logoMotion = cfg.logo_motion;
    if (typeof cfg.show_hud === "boolean") this.showHud = cfg.show_hud;

    this._applyOrientationAndLabels();

    if (typeof cfg.active === "boolean") {
      if (cfg.active) this.open();
      else this.close(true);
    }
  }

  _applyOrientationAndLabels() {
    if (!this.stage) return;
    this.stage.classList.remove("viz-stage--landscape", "viz-stage--portrait", "viz-stage--portrait-ccw");
    this.stage.classList.add(`viz-stage--${this.orientation}`);

    if (this.hud) {
      this.hud.classList.toggle("hidden", !this.showHud);
    }

    const modeLabels = {
      "spectrum-tunnel": "Tunnel",
      "radial-bars": "Radial EQ",
      "aurora-waves": "Aurora",
      "kaleidoscope": "Laser",
    };
    const motionLabels = {
      bounce: "Logo: Bounce",
      orbit: "Logo: Orbit",
      "center-pulse": "Logo: Puls",
    };
    const orientLabels = {
      landscape: "Querformat",
      portrait: "Hochformat 90°",
      "portrait-ccw": "Hochformat -90°",
    };

    const modeBtn = document.getElementById("viz-btn-mode");
    const logoBtn = document.getElementById("viz-btn-logo");
    const orientBtn = document.getElementById("viz-btn-orient");
    const hudBtn = document.getElementById("viz-btn-hud");
    if (modeBtn) modeBtn.textContent = `Visual: ${modeLabels[this.mode] || this.mode}`;
    if (logoBtn) logoBtn.textContent = motionLabels[this.logoMotion] || this.logoMotion;
    if (orientBtn) orientBtn.textContent = orientLabels[this.orientation] || this.orientation;
    if (hudBtn) hudBtn.textContent = this.showHud ? "HUD: An" : "HUD: Aus";
  }

  open() {
    if (!this.overlay) return;
    this.active = true;
    this._applyOrientationAndLabels();
    this.overlay.classList.remove("hidden");
    if (this.controlsBar) {
      this.controlsBar.classList.remove("viz-controls--hidden");
      clearTimeout(this._hideTimer);
      this._hideTimer = setTimeout(() => {
        if (this.active && this.controlsBar) {
          this.controlsBar.classList.add("viz-controls--hidden");
        }
      }, 4200);
    }
    this._lastTs = performance.now();
    if (!this._raf) {
      this._loop(this._lastTs);
    }
  }

  close(silent = false) {
    this.active = false;
    clearTimeout(this._hideTimer);
    if (this._raf) {
      cancelAnimationFrame(this._raf);
      this._raf = null;
    }
    if (this.overlay) {
      this.overlay.classList.add("hidden");
    }
    if (!silent) this.onClose();
  }

  _sampleAudio(dt) {
    const analyser = this.audioEngine && this.audioEngine.analyser;
    const freqData = this.audioEngine && this.audioEngine.freqData;
    const live =
      analyser &&
      freqData &&
      this.audioEngine.unlocked &&
      !this.audioEngine.isPaused &&
      !this.audioEngine.isMutedSecondary;

    let rawBass = 0;
    let rawMid = 0;
    let rawTreble = 0;

    if (live) {
      analyser.getByteFrequencyData(freqData);
      if (!this._timeData || this._timeData.length !== analyser.fftSize) {
        this._timeData = new Uint8Array(analyser.fftSize);
      }
      analyser.getByteTimeDomainData(this._timeData);

      const n = freqData.length;
      const bEnd = Math.max(4, Math.floor(n * 0.14));
      const mEnd = Math.max(bEnd + 4, Math.floor(n * 0.5));
      for (let i = 0; i < bEnd; i++) rawBass += freqData[i];
      for (let i = bEnd; i < mEnd; i++) rawMid += freqData[i];
      for (let i = mEnd; i < n; i++) rawTreble += freqData[i];
      rawBass /= bEnd * 255;
      rawMid /= (mEnd - bEnd) * 255;
      rawTreble /= Math.max(1, n - mEnd) * 255;
    } else {
      // Gentle ambient motion when paused or waiting for unlock
      rawBass = 0.22 + 0.12 * Math.sin(this._t * 2.1);
      rawMid = 0.18 + 0.1 * Math.cos(this._t * 1.5);
      rawTreble = 0.14 + 0.08 * Math.sin(this._t * 3.3);
    }

    const smooth = Math.min(1, dt * 12);
    this._bass += (rawBass - this._bass) * smooth;
    this._mid += (rawMid - this._mid) * smooth;
    this._treble += (rawTreble - this._treble) * smooth;

    const delta = rawBass - this._prevBass;
    this._prevBass = this._prevBass * 0.85 + rawBass * 0.15;
    if (delta > 0.11 && rawBass > 0.32) {
      this._beat = Math.min(1, this._beat + 0.75);
      this._onBeatKick();
    } else {
      this._beat = Math.max(0, this._beat - dt * 2.8);
    }

    return { freqData: live ? freqData : null, timeData: live ? this._timeData : null };
  }

  _onBeatKick() {
    this._rings.push({ radius: 0.04, alpha: 0.85, hueShift: Math.random() });
    if (this._rings.length > 14) this._rings.shift();

    for (let i = 0; i < 8; i++) {
      const a = Math.random() * Math.PI * 2;
      const spd = 0.18 + Math.random() * 0.45;
      this._sparks.push({
        x: 0.5,
        y: 0.5,
        vx: Math.cos(a) * spd,
        vy: Math.sin(a) * spd,
        life: 1.0,
        size: 2.5 + Math.random() * 4,
      });
    }
    if (this._sparks.length > 90) this._sparks.splice(0, this._sparks.length - 90);
  }

  _getThemePalette() {
    const cs = getComputedStyle(document.documentElement);
    return {
      bg1: cs.getPropertyValue("--bg-primary").trim() || "#0b1020",
      bg2: cs.getPropertyValue("--bg-secondary").trim() || "#121a30",
      accent1: cs.getPropertyValue("--accent-color").trim() || "#6366f1",
      accent2: cs.getPropertyValue("--accent-secondary").trim() || "#ec4899",
      text: cs.getPropertyValue("--text-primary").trim() || "#f8fafc",
    };
  }

  _loop(ts) {
    if (!this.active) return;
    this._raf = requestAnimationFrame((nextTs) => this._loop(nextTs));

    const dt = Math.min(0.05, Math.max(0.001, (ts - this._lastTs) / 1000));
    this._lastTs = ts;
    this._t += dt;

    if (!this.canvas || !this.stage) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(300, Math.floor(this.stage.clientWidth));
    const h = Math.max(300, Math.floor(this.stage.clientHeight));
    const cw = Math.floor(w * dpr);
    const ch = Math.floor(h * dpr);
    if (this.canvas.width !== cw || this.canvas.height !== ch) {
      this.canvas.width = cw;
      this.canvas.height = ch;
    }

    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    ctx.save();
    ctx.scale(dpr, dpr);

    const palette = this._getThemePalette();
    const audio = this._sampleAudio(dt);

    // Trail-friendly dark backdrop tinted with theme bg
    ctx.fillStyle = palette.bg1;
    ctx.globalAlpha = 0.24;
    ctx.fillRect(0, 0, w, h);
    ctx.globalAlpha = 1;

    // Ambient center glow reacting to bass
    const minDim = Math.min(w, h);
    const glowR = minDim * (0.42 + this._bass * 0.28);
    const rad = ctx.createRadialGradient(w / 2, h / 2, 10, w / 2, h / 2, glowR);
    rad.addColorStop(0, this._withAlpha(palette.accent1, 0.28 + this._beat * 0.22));
    rad.addColorStop(0.55, this._withAlpha(palette.accent2, 0.14 + this._mid * 0.12));
    rad.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = rad;
    ctx.fillRect(0, 0, w, h);

    // Draw selected background visual mode
    if (this.mode === "spectrum-tunnel") {
      this._drawSpectrumTunnel(ctx, w, h, dt, palette, audio.freqData);
    } else if (this.mode === "radial-bars") {
      this._drawRadialBars(ctx, w, h, dt, palette, audio.freqData);
    } else if (this.mode === "aurora-waves") {
      this._drawAuroraWaves(ctx, w, h, dt, palette, audio.timeData, audio.freqData);
    } else {
      this._drawKaleidoscope(ctx, w, h, dt, palette, audio.freqData);
    }

    // Update & render sparks on top of background
    this._drawSparks(ctx, w, h, dt, palette);

    // Foreground moving logo (from Theme-Editor!)
    this._drawMovingLogo(ctx, w, h, dt, palette);

    ctx.restore();
  }

  _withAlpha(color, alpha) {
    if (color.startsWith("#") && color.length === 7) {
      const r = parseInt(color.slice(1, 3), 16);
      const g = parseInt(color.slice(3, 5), 16);
      const b = parseInt(color.slice(5, 7), 16);
      return `rgba(${r},${g},${b},${alpha.toFixed(3)})`;
    }
    return color;
  }

  _drawSpectrumTunnel(ctx, w, h, dt, pal, freqData) {
    const cx = w / 2;
    const cy = h / 2;
    const maxR = Math.hypot(cx, cy);

    // Starfield flying outward
    for (const s of this._stars) {
      s.dist += dt * s.speed * (0.6 + this._bass * 2.8);
      if (s.dist > 1.05) {
        s.dist = 0.02;
        s.angle = Math.random() * Math.PI * 2;
      }
      const r = s.dist * maxR;
      const x = cx + Math.cos(s.angle + this._t * 0.15) * r;
      const y = cy + Math.sin(s.angle + this._t * 0.15) * r;
      ctx.fillStyle = this._withAlpha(pal.text, Math.min(0.85, s.dist * 1.1));
      ctx.beginPath();
      ctx.arc(x, y, s.size * (0.5 + s.dist), 0, Math.PI * 2);
      ctx.fill();
    }

    // Concentric tunnel rings
    const ringCount = 9;
    for (let i = 0; i < ringCount; i++) {
      const phase = ((this._t * (0.28 + this._mid * 0.3) + i / ringCount) % 1);
      const r = phase * phase * maxR * 1.08;
      const freqIdx = freqData ? Math.min(freqData.length - 1, i * 4) : 0;
      const energy = freqData ? freqData[freqIdx] / 255 : 0.35;
      ctx.strokeStyle = i % 2 === 0
        ? this._withAlpha(pal.accent1, (1 - phase) * (0.35 + energy * 0.55))
        : this._withAlpha(pal.accent2, (1 - phase) * (0.35 + energy * 0.55));
      ctx.lineWidth = 2 + (1 - phase) * 5 * (0.5 + this._bass);
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(8, r), 0, Math.PI * 2);
      ctx.stroke();
    }

    // Beat shockwave rings
    for (let i = this._rings.length - 1; i >= 0; i--) {
      const ring = this._rings[i];
      ring.radius += dt * (0.55 + this._bass * 0.7);
      ring.alpha -= dt * 0.75;
      if (ring.alpha <= 0) {
        this._rings.splice(i, 1);
        continue;
      }
      ctx.strokeStyle = this._withAlpha(ring.hueShift > 0.5 ? pal.accent2 : pal.accent1, ring.alpha);
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(cx, cy, ring.radius * maxR, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  _drawRadialBars(ctx, w, h, dt, pal, freqData) {
    const cx = w / 2;
    const cy = h / 2;
    const minDim = Math.min(w, h);
    const baseR = minDim * (0.21 + this._bass * 0.05);
    const bars = 64;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(this._t * 0.18);

    for (let i = 0; i < bars; i++) {
      const angle = (i / bars) * Math.PI * 2;
      const bin = freqData
        ? freqData[Math.floor((Math.abs((i % 32) - 16) / 16) * (freqData.length * 0.65))] / 255
        : 0.28 + 0.22 * Math.sin(this._t * 3 + i * 0.4);
      const len = minDim * (0.04 + bin * 0.24);

      const x1 = Math.cos(angle) * baseR;
      const y1 = Math.sin(angle) * baseR;
      const x2 = Math.cos(angle) * (baseR + len);
      const y2 = Math.sin(angle) * (baseR + len);

      const grad = ctx.createLinearGradient(x1, y1, x2, y2);
      grad.addColorStop(0, pal.accent1);
      grad.addColorStop(1, pal.accent2);

      ctx.strokeStyle = grad;
      ctx.lineWidth = Math.max(3, minDim * 0.008);
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }

    // Inner halo
    ctx.strokeStyle = this._withAlpha(pal.accent2, 0.55 + this._beat * 0.4);
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(0, 0, baseR - 6, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  _drawAuroraWaves(ctx, w, h, dt, pal, timeData, freqData) {
    const layers = 4;
    for (let l = 0; l < layers; l++) {
      const yBase = h * (0.28 + l * 0.15);
      const amp = h * (0.06 + this._bass * 0.1 + l * 0.015);
      const color = l % 2 === 0 ? pal.accent1 : pal.accent2;

      ctx.beginPath();
      ctx.moveTo(0, h);
      const steps = 48;
      for (let i = 0; i <= steps; i++) {
        const x = (i / steps) * w;
        let sample = 0;
        if (timeData) {
          const idx = Math.floor((i / steps) * (timeData.length - 1));
          sample = (timeData[idx] - 128) / 128;
        }
        const wave =
          Math.sin(i * 0.22 + this._t * (1.2 + l * 0.35) + l) * amp +
          sample * h * 0.14;
        ctx.lineTo(x, yBase + wave);
      }
      ctx.lineTo(w, h);
      ctx.closePath();

      const grad = ctx.createLinearGradient(0, yBase - amp, 0, h);
      grad.addColorStop(0, this._withAlpha(color, 0.38 - l * 0.05));
      grad.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = grad;
      ctx.fill();

      ctx.strokeStyle = this._withAlpha(color, 0.72);
      ctx.lineWidth = 2.5;
      ctx.stroke();
    }

    // Subtle bottom frequency bars
    if (freqData) {
      const bars = 36;
      const bw = w / bars;
      for (let i = 0; i < bars; i++) {
        const v = freqData[Math.floor((i / bars) * (freqData.length * 0.7))] / 255;
        const bh = v * h * 0.18;
        ctx.fillStyle = this._withAlpha(i % 2 === 0 ? pal.accent1 : pal.accent2, 0.28);
        ctx.fillRect(i * bw + 2, h - bh, Math.max(2, bw - 4), bh);
      }
    }
  }

  _drawKaleidoscope(ctx, w, h, dt, pal, freqData) {
    const cx = w / 2;
    const cy = h / 2;
    const maxR = Math.hypot(cx, cy);
    const slices = 12;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(this._t * (0.25 + this._mid * 0.6));

    // Rotating club laser beams
    for (let i = 0; i < slices; i++) {
      const a = (i / slices) * Math.PI * 2;
      const spread = 0.08 + this._bass * 0.09;
      const color = i % 2 === 0 ? pal.accent1 : pal.accent2;
      const grad = ctx.createRadialGradient(0, 0, 10, 0, 0, maxR);
      grad.addColorStop(0, this._withAlpha(color, 0.42 + this._beat * 0.25));
      grad.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, maxR, a - spread, a + spread);
      ctx.closePath();
      ctx.fill();
    }

    // Nested rotating polygons
    for (let p = 0; p < 5; p++) {
      const sides = 6;
      const r = Math.min(w, h) * (0.14 + p * 0.09 + this._bass * 0.06);
      ctx.save();
      ctx.rotate((p % 2 === 0 ? 1 : -1) * this._t * (0.35 + p * 0.1));
      ctx.strokeStyle = this._withAlpha(p % 2 === 0 ? pal.accent2 : pal.accent1, 0.58 - p * 0.08);
      ctx.lineWidth = 2.5 + this._beat * 2;
      ctx.beginPath();
      for (let s = 0; s <= sides; s++) {
        const ang = (s / sides) * Math.PI * 2;
        const px = Math.cos(ang) * r;
        const py = Math.sin(ang) * r;
        if (s === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
      ctx.restore();
    }

    ctx.restore();
  }

  _drawSparks(ctx, w, h, dt, pal) {
    for (let i = this._sparks.length - 1; i >= 0; i--) {
      const p = this._sparks[i];
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.life -= dt * 0.9;
      if (p.life <= 0) {
        this._sparks.splice(i, 1);
        continue;
      }
      ctx.fillStyle = this._withAlpha(i % 2 === 0 ? pal.accent2 : pal.text, p.life);
      ctx.beginPath();
      ctx.arc(p.x * w, p.y * h, p.size * p.life, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  _drawMovingLogo(ctx, w, h, dt, pal) {
    const minDim = Math.min(w, h);
    const hudReserve = this.showHud ? Math.min(120, h * 0.18) : 24;
    const usableH = Math.max(200, h - hudReserve);

    const baseSize = Math.min(340, Math.max(130, minDim * 0.27));
    const scale = 1 + this._bass * 0.16 + this._beat * 0.12;
    let drawW = baseSize * scale;
    let drawH = baseSize * scale;

    if (this.logoImg && this.logoImg.naturalWidth > 0) {
      const aspect = this.logoImg.naturalWidth / this.logoImg.naturalHeight;
      if (aspect >= 1) {
        drawW = baseSize * scale * 1.15;
        drawH = drawW / aspect;
      } else {
        drawH = baseSize * scale * 1.15;
        drawW = drawH * aspect;
      }
    }

    let cx = w / 2;
    let cy = usableH / 2;
    let rot = 0;

    if (this.logoMotion === "bounce") {
      const lp = this._logoPos;
      const speedBoost = 1 + this._bass * 0.65;
      lp.x += lp.vx * dt * speedBoost;
      lp.y += lp.vy * dt * speedBoost;

      const padX = Math.min(0.42, (drawW / 2 + 24) / w);
      const padYTop = Math.min(0.4, (drawH / 2 + 24) / usableH);
      const padYBot = padYTop;

      if (lp.x < padX) { lp.x = padX; lp.vx = Math.abs(lp.vx); lp.flash = 1; }
      if (lp.x > 1 - padX) { lp.x = 1 - padX; lp.vx = -Math.abs(lp.vx); lp.flash = 1; }
      if (lp.y < padYTop) { lp.y = padYTop; lp.vy = Math.abs(lp.vy); lp.flash = 1; }
      if (lp.y > 1 - padYBot) { lp.y = 1 - padYBot; lp.vy = -Math.abs(lp.vy); lp.flash = 1; }
      lp.flash = Math.max(0, lp.flash - dt * 2.5);

      cx = lp.x * w;
      cy = lp.y * usableH;
      rot = Math.sin(this._t * 1.3) * 0.08;
    } else if (this.logoMotion === "orbit") {
      const rx = Math.max(40, (w - drawW) * 0.28);
      const ry = Math.max(30, (usableH - drawH) * 0.24);
      cx = w / 2 + Math.sin(this._t * 0.62) * rx;
      cy = usableH / 2 + Math.sin(this._t * 1.24) * ry;
      rot = Math.cos(this._t * 0.62) * 0.12;
    } else {
      // center-pulse
      cx = w / 2;
      cy = usableH / 2;
      rot = Math.sin(this._t * 0.8) * 0.04;
    }

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(rot);

    // Bounce halo flash
    if (this.logoMotion === "bounce" && this._logoPos.flash > 0.01) {
      ctx.strokeStyle = this._withAlpha(pal.accent2, this._logoPos.flash * 0.85);
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(0, 0, Math.max(drawW, drawH) * (0.55 + (1 - this._logoPos.flash) * 0.3), 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.shadowColor = pal.accent1;
    ctx.shadowBlur = 24 + this._beat * 28;

    if (this.logoImg && this.logoImg.complete && this.logoImg.naturalWidth > 0) {
      ctx.drawImage(this.logoImg, -drawW / 2, -drawH / 2, drawW, drawH);
    } else {
      // Stylish fallback emblem + Party Title when no custom logo is uploaded yet
      const r = baseSize * 0.42 * scale;
      const g = ctx.createLinearGradient(-r, -r, r, r);
      g.addColorStop(0, pal.accent1);
      g.addColorStop(1, pal.accent2);

      ctx.fillStyle = this._withAlpha(pal.bg2, 0.82);
      ctx.strokeStyle = g;
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.strokeStyle = this._withAlpha(pal.text, 0.25);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, 0, r * 0.68, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(0, 0, r * 0.22, 0, Math.PI * 2);
      ctx.fill();

      const label = (this.theme && this.theme.party_title) || "PARTY JUKEBOX";
      ctx.shadowBlur = 16;
      ctx.fillStyle = pal.text;
      ctx.font = `900 ${Math.round(Math.max(18, r * 0.34))}px system-ui, -apple-system, DejaVu Sans, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, 0, r + 28);
    }

    ctx.restore();
  }
};
