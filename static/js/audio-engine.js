/* ==========================================================================
   Dual-Deck Web Audio API Engine
   - Deck A & Deck B persistent HTMLAudioElements -> MediaElementSourceNode
   - Per-deck ReplayGain compensation + Equal-Power Crossfade (cos/sin)
   - Shared DynamicsCompressorNode (Loudness Normalization) -> MasterGain -> AnalyserNode
   - Safe crossfade trigger using DB duration (works for ffmpeg transcoded streams)
   ========================================================================== */
window.JukeboxAudioEngine = class JukeboxAudioEngine {
  constructor(callbacks = {}) {
    this.onTrackEnded = callbacks.onTrackEnded || (() => {});
    this.onTrackError = callbacks.onTrackError || (() => {});
    this.onProgress = callbacks.onProgress || (() => {});

    this.ctx = null;
    this.compressor = null;
    this.makeupGain = null;
    this.masterGain = null;
    this.analyser = null;
    this.freqData = null;

    this.decks = [null, null];
    this.activeIdx = 0;

    this.crossfadeSeconds = 6;
    this.masterVolume = 1.0;
    this.isPaused = false;
    this.isMutedSecondary = false;
    this.isCrossfading = false;
    this.unlocked = false;

    this.currentItem = null;
    this.upNextItem = null;
    this.preloadedQueueId = null;

    this._monitorTimer = null;
    this._fadeCleanupTimer = null;
    this._errorTimer = null;
    this._vizRaf = null;
    this._vizCanvas = null;
  }

  init() {
    if (this.ctx) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AudioCtx();

    // Shared DynamicsCompressorNode for loudness evening between old & modern tracks
    this.compressor = this.ctx.createDynamicsCompressor();
    this.compressor.threshold.value = -18;
    this.compressor.knee.value = 24;
    this.compressor.ratio.value = 4.5;
    this.compressor.attack.value = 0.005;
    this.compressor.release.value = 0.25;

    // Gentle makeup gain after compression
    this.makeupGain = this.ctx.createGain();
    this.makeupGain.gain.value = 1.15;

    this.masterGain = this.ctx.createGain();
    this.masterGain.gain.value = this.isMutedSecondary ? 0 : this.masterVolume;

    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 128;
    this.analyser.smoothingTimeConstant = 0.8;
    this.freqData = new Uint8Array(this.analyser.frequencyBinCount);

    this.compressor.connect(this.makeupGain);
    this.makeupGain.connect(this.masterGain);
    this.masterGain.connect(this.analyser);
    this.analyser.connect(this.ctx.destination);

    this.decks = [this._createDeck(0), this._createDeck(1)];
    this.unlocked = this.ctx.state === "running";

    this._startMonitorLoop();
  }

  _createDeck(index) {
    const audio = new Audio();
    audio.preload = "auto";
    audio.crossOrigin = "anonymous";

    const source = this.ctx.createMediaElementSource(audio);
    const replayGain = this.ctx.createGain();
    replayGain.gain.value = 1.0;

    const fadeGain = this.ctx.createGain();
    fadeGain.gain.value = index === 0 ? 1.0 : 0.0;

    source.connect(replayGain);
    replayGain.connect(fadeGain);
    fadeGain.connect(this.compressor);

    const deck = {
      index,
      audio,
      source,
      replayGain,
      fadeGain,
      item: null,
      fadeTriggeredForQueueId: null,
    };

    audio.addEventListener("ended", () => {
      if (this.activeIdx === deck.index && !this.isCrossfading && deck.item) {
        this._triggerCrossfadeToNext(true);
      }
    });

    audio.addEventListener("error", () => {
      if (this.activeIdx === deck.index && deck.item && !this.isMutedSecondary) {
        const failedId = deck.item.queue_id;
        clearTimeout(this._errorTimer);
        this._errorTimer = setTimeout(() => {
          if (this.currentItem && this.currentItem.queue_id === failedId) {
            this.onTrackError(failedId);
          }
        }, 1800);
      }
    });

    return deck;
  }

  get activeDeck() {
    return this.decks[this.activeIdx];
  }

  get standbyDeck() {
    return this.decks[1 - this.activeIdx];
  }

  get currentQueueId() {
    return this.currentItem ? this.currentItem.queue_id : null;
  }

  async unlock() {
    this.init();
    if (this.ctx.state === "suspended") {
      try {
        await this.ctx.resume();
      } catch (err) {
        console.warn("AudioContext resume failed:", err);
      }
    }
    this.unlocked = this.ctx.state === "running";
    if (this.unlocked && !this.isPaused && !this.isMutedSecondary && this.currentItem) {
      await this._ensureActivePlaying(true);
    }
    return this.unlocked && (!this.currentItem || this.isPaused || !this.activeDeck.audio.paused);
  }

  isNeedsUnlock() {
    if (this.isPaused || this.isMutedSecondary) return false;
    if (!this.ctx || this.ctx.state !== "running") return true;
    if (this.currentItem && this.activeDeck && this.activeDeck.audio.paused && !this.isCrossfading) {
      return true;
    }
    return false;
  }

  setCrossfadeSeconds(sec) {
    this.crossfadeSeconds = Math.max(0, Math.min(30, Number(sec) || 0));
  }

  setVolume(vol) {
    this.masterVolume = Math.max(0, Math.min(1, Number(vol)));
    if (this.masterGain && this.ctx) {
      const target = this.isMutedSecondary ? 0 : this.masterVolume;
      this.masterGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.04);
    }
  }

  setSecondaryMute(muted) {
    this.isMutedSecondary = Boolean(muted);
    this.setVolume(this.masterVolume);
    if (this.isMutedSecondary && this.decks[0]) {
      for (const d of this.decks) {
        try { d.audio.pause(); } catch {}
      }
    }
  }

  async setPaused(paused) {
    this.isPaused = Boolean(paused);
    if (!this.ctx || !this.activeDeck) return;
    if (this.isPaused) {
      for (const d of this.decks) {
        try { d.audio.pause(); } catch {}
      }
    } else if (!this.isMutedSecondary && this.currentItem) {
      await this._ensureActivePlaying();
    }
  }

  _applyReplayGain(deck, track) {
    const db = track && typeof track.replaygain_db === "number" ? track.replaygain_db : null;
    let linear = 1.0;
    if (db !== null && Number.isFinite(db)) {
      const clampedDb = Math.max(-6, Math.min(4, db));
      linear = Math.pow(10, clampedDb / 20);
    }
    deck.replayGain.gain.setValueAtTime(linear, this.ctx.currentTime);
  }

  _loadDeck(deck, item) {
    deck.item = item;
    deck.fadeTriggeredForQueueId = null;
    if (!item || !item.track) {
      deck.audio.pause();
      deck.audio.removeAttribute("src");
      deck.audio.load();
      return;
    }
    this._applyReplayGain(deck, item.track);
    const targetUrl = item.track.audio_url;
    if (deck.audio.dataset.loadedQueueId !== String(item.queue_id)) {
      deck.audio.dataset.loadedQueueId = String(item.queue_id);
      deck.audio.src = targetUrl;
      deck.audio.load();
    }
  }

  async _ensureActivePlaying(fromUserGesture = false) {
    if (!this.activeDeck || !this.activeDeck.item || this.isPaused || this.isMutedSecondary) return false;
    if (this.ctx.state === "suspended") {
      if (!fromUserGesture) {
        // Never await ctx.resume() outside a user gesture: Chromium/Edge hangs the Promise until click!
        this.unlocked = false;
        return false;
      }
      try {
        await this.ctx.resume();
      } catch {
        return false;
      }
    }
    this.unlocked = this.ctx.state === "running";
    if (!this.unlocked) return false;

    try {
      await this.activeDeck.audio.play();
      return true;
    } catch (err) {
      console.warn("Audio play deferred until user gesture:", err);
      return false;
    }
  }

  async syncQueue(playing, upNext) {
    this.init();
    this.upNextItem = upNext || null;

    if (!playing) {
      this.currentItem = null;
      return;
    }

    // Already playing this exact queue item (e.g. after our own crossfade/advance)
    if (this.currentItem && this.currentItem.queue_id === playing.queue_id) {
      this.currentItem = playing;
      if (!this.isCrossfading) {
        this.preloadUpNext(upNext);
      }
      return;
    }

    // Fresh track load on active deck
    this.currentItem = playing;
    this.isCrossfading = false;
    clearTimeout(this._fadeCleanupTimer);

    const active = this.activeDeck;
    const standby = this.standbyDeck;
    standby.audio.pause();
    standby.fadeGain.gain.cancelScheduledValues(this.ctx.currentTime);
    standby.fadeGain.gain.setValueAtTime(0, this.ctx.currentTime);

    active.fadeGain.gain.cancelScheduledValues(this.ctx.currentTime);
    active.fadeGain.gain.setValueAtTime(1, this.ctx.currentTime);
    this._loadDeck(active, playing);

    this.preloadUpNext(upNext);
    await this._ensureActivePlaying();
  }

  preloadUpNext(upNext) {
    this.upNextItem = upNext || null;
    if (!this.ctx || this.isCrossfading) return;
    if (!upNext) {
      this.preloadedQueueId = null;
      return;
    }
    if (this.preloadedQueueId === upNext.queue_id && this.standbyDeck.item) {
      return;
    }
    this.preloadedQueueId = upNext.queue_id;
    this.standbyDeck.audio.pause();
    this.standbyDeck.fadeGain.gain.cancelScheduledValues(this.ctx.currentTime);
    this.standbyDeck.fadeGain.gain.setValueAtTime(0, this.ctx.currentTime);
    this._loadDeck(this.standbyDeck, upNext);
  }

  async skipTo(newPlaying, newUpNext) {
    this.init();
    this.upNextItem = newUpNext || null;
    if (!newPlaying) return;

    if (this.isMutedSecondary || this.isPaused || !this.unlocked) {
      await this.syncQueue(newPlaying, newUpNext);
      return;
    }

    // Short 1.5s equal-power crossfade on Admin Skip
    await this._performCrossfade(newPlaying, 1.5, false, newUpNext);
  }

  _buildEqualPowerCurves(steps = 32) {
    const fadeOut = new Float32Array(steps);
    const fadeIn = new Float32Array(steps);
    for (let i = 0; i < steps; i++) {
      const x = i / (steps - 1);
      fadeOut[i] = Math.cos(x * 0.5 * Math.PI);
      fadeIn[i] = Math.sin(x * 0.5 * Math.PI);
    }
    return { fadeOut, fadeIn };
  }

  async _triggerCrossfadeToNext(endedNaturally = false) {
    if (this.isCrossfading || this.isMutedSecondary) return;
    const finishedId = this.currentItem ? this.currentItem.queue_id : null;
    const nextItem = this.upNextItem;

    if (!nextItem) {
      if (finishedId !== null) this.onTrackEnded(finishedId);
      return;
    }

    const dur = this._getEffectiveDuration(this.activeDeck);
    const desiredFade = endedNaturally ? 0.25 : Math.min(this.crossfadeSeconds, dur > 0 ? dur * 0.35 : this.crossfadeSeconds);
    await this._performCrossfade(nextItem, Math.max(0.15, desiredFade), true, null, finishedId);
  }

  async _performCrossfade(nextItem, fadeDuration, notifyBackend, pendingUpNext = null, finishedQueueId = null) {
    if (!this.ctx) return;
    this.isCrossfading = true;
    clearTimeout(this._fadeCleanupTimer);

    const outDeck = this.activeDeck;
    const inDeck = this.standbyDeck;

    // Ensure nextItem is loaded on incoming deck
    if (!inDeck.item || inDeck.item.queue_id !== nextItem.queue_id) {
      this._loadDeck(inDeck, nextItem);
    }

    const now = this.ctx.currentTime;
    const dur = Math.max(0.15, fadeDuration);
    const { fadeOut, fadeIn } = this._buildEqualPowerCurves(32);

    outDeck.fadeGain.gain.cancelScheduledValues(now);
    inDeck.fadeGain.gain.cancelScheduledValues(now);

    outDeck.fadeGain.gain.setValueAtTime(outDeck.fadeGain.gain.value || 1.0, now);
    inDeck.fadeGain.gain.setValueAtTime(0.0, now);

    try {
      inDeck.audio.currentTime = 0;
    } catch {}

    try {
      await inDeck.audio.play();
    } catch (err) {
      console.warn("Incoming deck play failed:", err);
    }

    outDeck.fadeGain.gain.setValueCurveAtTime(fadeOut, now, dur);
    inDeck.fadeGain.gain.setValueCurveAtTime(fadeIn, now, dur);

    // Flip active deck immediately so UI tracks the new song
    this.activeIdx = inDeck.index;
    this.currentItem = nextItem;
    this.preloadedQueueId = null;

    if (notifyBackend && finishedQueueId !== null) {
      this.onTrackEnded(finishedQueueId);
    }

    this._fadeCleanupTimer = setTimeout(() => {
      outDeck.audio.pause();
      try { outDeck.audio.currentTime = 0; } catch {}
      outDeck.fadeGain.gain.cancelScheduledValues(this.ctx.currentTime);
      outDeck.fadeGain.gain.setValueAtTime(0, this.ctx.currentTime);
      outDeck.item = null;
      delete outDeck.audio.dataset.loadedQueueId;

      this.isCrossfading = false;
      const toPreload = pendingUpNext || this.upNextItem;
      if (toPreload && (!this.currentItem || toPreload.queue_id !== this.currentItem.queue_id)) {
        this.preloadUpNext(toPreload);
      }
    }, Math.ceil((dur + 0.15) * 1000));
  }

  _getEffectiveDuration(deck) {
    if (!deck) return 0;
    const audioDur = deck.audio.duration;
    if (Number.isFinite(audioDur) && audioDur > 1) {
      return audioDur;
    }
    return deck.item && deck.item.track ? Number(deck.item.track.duration_sec) || 0 : 0;
  }

  _startMonitorLoop() {
    clearInterval(this._monitorTimer);
    this._monitorTimer = setInterval(() => {
      const deck = this.activeDeck;
      if (!deck || !deck.item) return;

      const current = Number(deck.audio.currentTime) || 0;
      const duration = this._getEffectiveDuration(deck);
      this.onProgress(current, duration, !deck.audio.paused);

      if (
        !this.isCrossfading &&
        !this.isPaused &&
        !this.isMutedSecondary &&
        !deck.audio.paused &&
        duration > 2
      ) {
        const remaining = duration - current;
        const triggerWindow = Math.min(this.crossfadeSeconds, duration * 0.35);
        if (
          remaining <= Math.max(0.5, triggerWindow) &&
          deck.fadeTriggeredForQueueId !== deck.item.queue_id
        ) {
          deck.fadeTriggeredForQueueId = deck.item.queue_id;
          this._triggerCrossfadeToNext(false);
        }
      }
    }, 250);
  }

  attachVisualizer(canvas) {
    this._vizCanvas = canvas;
    if (this._vizRaf) cancelAnimationFrame(this._vizRaf);

    const draw = () => {
      this._vizRaf = requestAnimationFrame(draw);
      if (!this._vizCanvas) return;
      const ctx2d = this._vizCanvas.getContext("2d");
      if (!ctx2d) return;

      const rect = this._vizCanvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const targetW = Math.max(100, Math.floor(rect.width * dpr));
      const targetH = Math.max(40, Math.floor(rect.height * dpr));
      if (this._vizCanvas.width !== targetW || this._vizCanvas.height !== targetH) {
        this._vizCanvas.width = targetW;
        this._vizCanvas.height = targetH;
      }

      ctx2d.clearRect(0, 0, targetW, targetH);

      const style = getComputedStyle(document.documentElement);
      const accent1 = style.getPropertyValue("--accent-color").trim() || "#6366f1";
      const accent2 = style.getPropertyValue("--accent-secondary").trim() || "#ec4899";

      const barCount = 32;
      const gap = Math.max(2, Math.floor(targetW / (barCount * 5)));
      const barW = (targetW - gap * (barCount + 1)) / barCount;

      if (this.analyser && this.freqData && this.unlocked && !this.isPaused && !this.isMutedSecondary) {
        this.analyser.getByteFrequencyData(this.freqData);
      }

      const grad = ctx2d.createLinearGradient(0, targetH, 0, 0);
      grad.addColorStop(0, accent1);
      grad.addColorStop(1, accent2);
      ctx2d.fillStyle = grad;

      for (let i = 0; i < barCount; i++) {
        let norm = 0.06;
        if (this.freqData && this.unlocked && !this.isPaused && !this.isMutedSecondary) {
          const idx = Math.min(this.freqData.length - 1, Math.floor((i / barCount) * (this.freqData.length * 0.78)));
          norm = Math.max(0.06, this.freqData[idx] / 255);
        }
        const h = Math.max(4 * dpr, norm * (targetH - 8 * dpr));
        const x = gap + i * (barW + gap);
        const y = targetH - h;
        const r = Math.min(barW / 2, 4 * dpr);
        ctx2d.beginPath();
        ctx2d.roundRect(x, y, barW, h, [r, r, 0, 0]);
        ctx2d.fill();
      }
    };

    draw();
  }
};
