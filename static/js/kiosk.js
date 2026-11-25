/* ==========================================================================
   50" Touch Kiosk Controller (/)
   ========================================================================== */
(() => {
  const { escapeHtml, formatTime, formatMinutes, showToast, apiFetch, applyTheme, JukeboxSocket, ICONS } = window.JukeboxCommon;

  function getOrCreateKioskId() {
    const KEY = "jukebox_kiosk_id";
    try {
      const existing = window.sessionStorage.getItem(KEY);
      if (existing && /^[A-Z0-9_-]{3,20}$/.test(existing)) return existing;
    } catch {}
    const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    let code = "K-";
    for (let i = 0; i < 4; i++) {
      code += alphabet[Math.floor(Math.random() * alphabet.length)];
    }
    try {
      window.sessionStorage.setItem(KEY, code);
    } catch {}
    return code;
  }

  const state = {
    queue: { playing: null, up_next: null, queued: [] },
    settings: {},
    theme: {},
    categories: [],
    tracks: [],
    totalTracks: 0,
    selectedCategory: "",
    searchQuery: "",
    offset: 0,
    limit: 60,
    isMaster: true,
    kioskId: getOrCreateKioskId(),
    masterKioskId: null,
  };

  const els = {
    wsDot: document.getElementById("ws-dot"),
    kioskIdBadge: document.getElementById("kiosk-id-badge"),
    pausedBanner: document.getElementById("paused-banner"),
    secondaryBanner: document.getElementById("secondary-banner"),
    searchInput: document.getElementById("search-input"),
    searchClear: document.getElementById("search-clear"),
    kbdToggle: document.getElementById("kbd-toggle"),
    keyboard: document.getElementById("touch-keyboard"),
    categoryBar: document.getElementById("category-bar"),
    trackList: document.getElementById("track-list"),
    trackCount: document.getElementById("track-count"),
    npCover: document.getElementById("np-cover"),
    npTitle: document.getElementById("np-title"),
    npArtist: document.getElementById("np-artist"),
    npProgressFill: document.getElementById("np-progress-fill"),
    npCurrentTime: document.getElementById("np-current-time"),
    npTotalTime: document.getElementById("np-total-time"),
    npVisualizer: document.getElementById("np-visualizer"),
    qrImg: document.getElementById("qr-img"),
    qrUrl: document.getElementById("qr-url"),
    queueList: document.getElementById("queue-list"),
    queueCount: document.getElementById("queue-count"),
    unlockOverlay: document.getElementById("unlock-overlay"),
    unlockBtn: document.getElementById("unlock-btn"),
    brandTrigger: document.getElementById("brand-trigger"),
    longpressRing: document.getElementById("longpress-ring"),
    longpressCircle: document.getElementById("longpress-circle"),
    pinOverlay: document.getElementById("pin-overlay"),
    pinDots: document.getElementById("pin-dots"),
    pinError: document.getElementById("pin-error"),
    pinCancel: document.getElementById("pin-cancel"),
    vizOpenBtn: document.getElementById("viz-open-btn"),
  };

  // ------------------------------------------------------------------
  // Kiosk Hardening: Disable context menu & pinch/double-tap zoom
  // ------------------------------------------------------------------
  document.addEventListener("contextmenu", (e) => e.preventDefault());
  document.addEventListener("gesturestart", (e) => e.preventDefault());
  document.addEventListener("wheel", (e) => {
    if (e.ctrlKey) e.preventDefault();
  }, { passive: false });

  // ------------------------------------------------------------------
  // Dual-Deck Audio Engine
  // ------------------------------------------------------------------
  const audioEngine = new window.JukeboxAudioEngine({
    onTrackEnded: async (finishedQueueId) => {
      try {
        await apiFetch("/api/playback/advance", {
          method: "POST",
          body: JSON.stringify({ finished_queue_id: finishedQueueId, reason: "played" }),
        });
      } catch (err) {
        console.error("Advance failed:", err);
      }
    },
    onTrackError: async (failedQueueId) => {
      showToast("Audiodatei übersprungen (Lesefehler)", "warn");
      try {
        await apiFetch("/api/playback/advance", {
          method: "POST",
          body: JSON.stringify({ finished_queue_id: failedQueueId, reason: "error" }),
        });
      } catch {}
    },
    onProgress: (current, duration) => {
      els.npCurrentTime.textContent = formatTime(current);
      els.npTotalTime.textContent = formatTime(duration);
      const pct = duration > 0 ? Math.min(100, (current / duration) * 100) : 0;
      els.npProgressFill.style.width = `${pct}%`;
      if (visualizer) visualizer.updateProgress(current, duration);
    },
  });

  const visualizer = new window.JukeboxVisualizer(audioEngine);
  if (els.vizOpenBtn) {
    els.vizOpenBtn.addEventListener("click", () => {
      visualizer.open();
    });
  }

  audioEngine.attachVisualizer(els.npVisualizer);

  function updateUnlockOverlay() {
    if (!state.isMaster) {
      els.unlockOverlay.classList.add("hidden");
      return;
    }
    if (audioEngine.isNeedsUnlock()) {
      els.unlockOverlay.classList.remove("hidden");
    } else {
      els.unlockOverlay.classList.add("hidden");
    }
  }

  els.unlockBtn.addEventListener("click", async () => {
    await audioEngine.unlock();
    if (state.queue.playing && !audioEngine.currentItem) {
      await audioEngine.syncQueue(state.queue.playing, state.queue.up_next);
      await audioEngine.unlock();
    }
    updateUnlockOverlay();
    if (!audioEngine.isNeedsUnlock() && state.queue.playing) {
      apiFetch("/api/playback/sync-start", {
        method: "POST",
        body: JSON.stringify({ queue_id: state.queue.playing.queue_id }),
      }).catch(() => {});
    }
  });

  // Also auto-unlock audio on first user tap anywhere on the kiosk if overlay was somehow bypassed
  document.addEventListener("pointerdown", () => {
    if (state.isMaster && audioEngine.isNeedsUnlock() && els.unlockOverlay.classList.contains("hidden")) {
      audioEngine.unlock().then(updateUnlockOverlay).catch(() => {});
    }
  }, { passive: true });

  // ------------------------------------------------------------------
  // Rendering
  // ------------------------------------------------------------------
  function renderNowPlaying() {
    const p = state.queue.playing;
    if (!p || !p.track) {
      els.npTitle.textContent = "Keine Musik geladen";
      els.npArtist.textContent = "Bitte Musikordner prüfen";
      els.npCover.removeAttribute("src");
      return;
    }
    els.npTitle.textContent = p.track.title;
    els.npArtist.textContent = p.track.artist;
    if (p.track.cover_url && els.npCover.getAttribute("src") !== p.track.cover_url) {
      els.npCover.src = p.track.cover_url;
    }
    els.npTotalTime.textContent = formatTime(p.track.duration_sec);
    visualizer.updateNowPlaying(p);
  }

  function renderQueue() {
    const items = [];
    if (state.queue.up_next) items.push(state.queue.up_next);
    if (state.queue.queued) items.push(...state.queue.queued);

    els.queueCount.textContent = `${items.length}`;
    if (items.length === 0) {
      els.queueList.innerHTML = `<div class="badge badge-muted" style="align-self:center;margin-top:20px;">Warteschlange leer</div>`;
      return;
    }

    els.queueList.innerHTML = items.map((item) => {
      const isNext = item.status === "up_next";
      const badgeHtml = isNext
        ? `<span class="badge badge-next">Als Nächstes</span>`
        : `<button class="btn btn-upvote queue-vote-btn" data-upvote="${item.queue_id}">${ICONS.flame} +1 (${item.upvotes})</button>`;
      return `
        <div class="queue-item ${isNext ? "queue-item--next" : ""}">
          <div class="queue-pos">#${item.position}</div>
          <img class="queue-cover" src="${escapeHtml(item.track.cover_url)}" alt="" loading="lazy">
          <div class="queue-info">
            <div class="queue-title">${escapeHtml(item.track.title)}</div>
            <div class="queue-artist">${escapeHtml(item.track.artist)}${item.is_fallback ? " • Auto-Mix" : ""}</div>
          </div>
          <div>${badgeHtml}</div>
        </div>
      `;
    }).join("");
  }

  function renderCategories() {
    const allChip = `<button class="chip ${state.selectedCategory === "" ? "active" : ""}" data-cat="">Alle</button>`;
    const catChips = state.categories.map((c) => `
      <button class="chip ${state.selectedCategory === c.name ? "active" : ""}" data-cat="${escapeHtml(c.name)}">
        <span>${escapeHtml(c.name)}</span>
        <span class="chip-count">${c.count}</span>
      </button>
    `).join("");
    els.categoryBar.innerHTML = allChip + catChips;
  }

  function renderTracks(append = false) {
    const enqueueLabel = (state.theme && state.theme.enqueue_label) || "+ Einreihen";
    const upvoteLabel = (state.theme && state.theme.upvote_label) || "+1";
    const paused = Boolean(state.settings.requests_paused);

    els.trackCount.textContent = `${state.totalTracks} Songs`;

    if (state.tracks.length === 0) {
      els.trackList.innerHTML = `<div class="glass-card" style="padding:32px;text-align:center;color:var(--text-muted);font-size:1.1rem;">Keine passenden Songs gefunden.</div>`;
      return;
    }

    const html = state.tracks.map((t) => {
      let btnHtml = "";
      let rowClass = "track-row";

      if (t.ui_state === "playing") {
        btnHtml = `<span class="badge badge-playing" style="min-height:48px;padding:0 16px;">Läuft gerade</span>`;
      } else if (t.ui_state === "up_next") {
        btnHtml = `<span class="badge badge-next" style="min-height:48px;padding:0 16px;">Als Nächstes</span>`;
      } else if (t.ui_state === "queued") {
        btnHtml = `<button class="btn btn-upvote track-action-btn" data-upvote="${t.queue_id}" ${paused ? "disabled" : ""}>${ICONS.flame} ${escapeHtml(upvoteLabel)} (${t.upvotes})</button>`;
      } else if (t.ui_state === "cooldown") {
        rowClass += " track-row--cooldown";
        btnHtml = `<button class="btn btn-secondary track-action-btn" disabled>${formatMinutes(t.cooldown_remaining_sec)} Min.</button>`;
      } else {
        btnHtml = `<button class="btn btn-primary track-action-btn" data-enqueue="${t.id}" ${paused ? "disabled" : ""}>${escapeHtml(enqueueLabel)}</button>`;
      }

      return `
        <div class="${rowClass}">
          <img class="track-cover" src="${escapeHtml(t.cover_url)}" alt="" loading="lazy">
          <div class="track-info">
            <div class="track-title">${escapeHtml(t.title)}</div>
            <div class="track-meta">${escapeHtml(t.artist)} • ${formatTime(t.duration_sec)} • ${escapeHtml(t.category)}</div>
          </div>
          <div>${btnHtml}</div>
        </div>
      `;
    }).join("");

    const hasMore = state.tracks.length < state.totalTracks;
    const loadMoreHtml = hasMore
      ? `<button class="btn btn-secondary load-more-btn" id="load-more-btn">Mehr Songs laden (${state.tracks.length} / ${state.totalTracks})</button>`
      : "";

    els.trackList.innerHTML = html + loadMoreHtml;
    const moreBtn = document.getElementById("load-more-btn");
    if (moreBtn) {
      moreBtn.addEventListener("click", () => fetchTracks(true));
    }
  }

  function renderBanners() {
    if (state.settings.requests_paused) {
      els.pausedBanner.classList.remove("hidden");
    } else {
      els.pausedBanner.classList.add("hidden");
    }
    if (els.kioskIdBadge) {
      if (state.isMaster) {
        els.kioskIdBadge.textContent = `${state.kioskId} • 🔊 Master`;
        els.kioskIdBadge.className = "badge badge-playing";
      } else {
        els.kioskIdBadge.textContent = `${state.kioskId} • 🔇 Stumm`;
        els.kioskIdBadge.className = "badge badge-next";
      }
    }
    if (!state.isMaster) {
      const masterInfo = state.masterKioskId ? `Master: ${state.masterKioskId}` : "Master-Kiosk aktiv";
      els.secondaryBanner.textContent = `Zweiter Kiosk (${state.kioskId}) – Audio ist hier stummgeschaltet (${masterInfo}). Im Admin-Panel umschaltbar.`;
      els.secondaryBanner.classList.remove("hidden");
    } else {
      els.secondaryBanner.classList.add("hidden");
    }
  }

  // ------------------------------------------------------------------
  // Data Fetching & Actions
  // ------------------------------------------------------------------
  let searchTimer = null;

  async function fetchTracks(append = false) {
    if (!append) state.offset = 0;
    const params = new URLSearchParams({
      q: state.searchQuery,
      limit: String(state.limit),
      offset: String(state.offset),
    });
    if (state.selectedCategory) params.set("category", state.selectedCategory);

    try {
      const res = await apiFetch(`/api/tracks?${params.toString()}`);
      state.totalTracks = res.total;
      if (append) {
        state.tracks = state.tracks.concat(res.items);
      } else {
        state.tracks = res.items;
      }
      state.offset = state.tracks.length;
      renderTracks(append);
    } catch (err) {
      console.error("Failed to fetch tracks:", err);
    }
  }

  function scheduleSearch() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => fetchTracks(false), 150);
  }

  async function handleEnqueue(trackId) {
    try {
      const res = await apiFetch("/api/queue", {
        method: "POST",
        body: JSON.stringify({ track_id: Number(trackId), source: "kiosk" }),
      });
      if (res.action === "upvoted") {
        showToast("Song hochgevotet (+1)!", "success");
      } else {
        showToast("Song in die Warteschlange eingereiht!", "success");
      }
    } catch (err) {
      showToast(err.message || "Konnte Song nicht einreihen.", "warn");
    }
  }

  async function handleUpvote(queueId) {
    try {
      await apiFetch(`/api/queue/${queueId}/upvote`, {
        method: "POST",
        body: JSON.stringify({ source: "kiosk" }),
      });
      showToast("Vote gezählt! (+1)", "success");
    } catch (err) {
      showToast(err.message || "Vote fehlgeschlagen.", "warn");
    }
  }

  // Event delegation for track & queue buttons
  els.trackList.addEventListener("click", (e) => {
    const enqBtn = e.target.closest("[data-enqueue]");
    if (enqBtn) return handleEnqueue(enqBtn.dataset.enqueue);
    const upBtn = e.target.closest("[data-upvote]");
    if (upBtn) return handleUpvote(upBtn.dataset.upvote);
  });

  els.queueList.addEventListener("click", (e) => {
    const upBtn = e.target.closest("[data-upvote]");
    if (upBtn) return handleUpvote(upBtn.dataset.upvote);
  });

  els.categoryBar.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-cat]");
    if (!chip) return;
    state.selectedCategory = chip.dataset.cat;
    renderCategories();
    fetchTracks(false);
  });

  els.searchInput.addEventListener("input", () => {
    state.searchQuery = els.searchInput.value;
    scheduleSearch();
  });

  els.searchClear.addEventListener("click", () => {
    els.searchInput.value = "";
    state.searchQuery = "";
    fetchTracks(false);
  });

  // ------------------------------------------------------------------
  // Touch QWERTZ On-Screen Keyboard
  // ------------------------------------------------------------------
  const QWERTZ_ROWS = [
    ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "⌫"],
    ["Q", "W", "E", "R", "T", "Z", "U", "I", "O", "P", "Ü"],
    ["A", "S", "D", "F", "G", "H", "J", "K", "L", "Ö", "Ä"],
    ["LEEREN", "Y", "X", "C", "V", "B", "N", "M", "LEERTASTE", "FERTIG"],
  ];

  function buildTouchKeyboard() {
    els.keyboard.innerHTML = QWERTZ_ROWS.map((row) => `
      <div class="kbd-row">
        ${row.map((key) => {
          let cls = "kbd-key";
          if (key === "LEERTASTE") cls += " kbd-key--space";
          else if (key === "LEEREN" || key === "FERTIG" || key === "⌫") cls += " kbd-key--wide";
          return `<button type="button" class="${cls}" data-key="${key}">${key}</button>`;
        }).join("")}
      </div>
    `).join("");

    els.keyboard.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-key]");
      if (!btn) return;
      const key = btn.dataset.key;
      if (key === "⌫") {
        els.searchInput.value = els.searchInput.value.slice(0, -1);
      } else if (key === "LEEREN") {
        els.searchInput.value = "";
      } else if (key === "LEERTASTE") {
        els.searchInput.value += " ";
      } else if (key === "FERTIG") {
        els.keyboard.classList.add("hidden");
        els.kbdToggle.classList.remove("active");
        return;
      } else {
        els.searchInput.value += key.toLowerCase();
      }
      state.searchQuery = els.searchInput.value;
      scheduleSearch();
    });
  }

  buildTouchKeyboard();

  function toggleKeyboard(forceShow = null) {
    const show = forceShow !== null ? forceShow : els.keyboard.classList.contains("hidden");
    els.keyboard.classList.toggle("hidden", !show);
    els.kbdToggle.classList.toggle("active", show);
  }

  els.kbdToggle.addEventListener("click", () => toggleKeyboard());
  els.searchInput.addEventListener("focus", () => toggleKeyboard(true));

  // ------------------------------------------------------------------
  // Hidden 5-Second Long-Press Admin Access + Touch PIN Modal
  // ------------------------------------------------------------------
  const LONGPRESS_MS = 5000;
  let lpStart = 0;
  let lpRaf = null;
  let pinBuffer = "";

  function cancelLongPress() {
    lpStart = 0;
    if (lpRaf) cancelAnimationFrame(lpRaf);
    lpRaf = null;
    els.longpressRing.classList.remove("active");
    els.longpressCircle.style.strokeDashoffset = "201";
  }

  function stepLongPress(ts) {
    if (!lpStart) return;
    const elapsed = ts - lpStart;
    if (elapsed > 500) {
      els.longpressRing.classList.add("active");
      const progress = Math.min(1, (elapsed - 500) / (LONGPRESS_MS - 500));
      els.longpressCircle.style.strokeDashoffset = String(201 * (1 - progress));
    }
    if (elapsed >= LONGPRESS_MS) {
      cancelLongPress();
      openPinModal();
      return;
    }
    lpRaf = requestAnimationFrame(stepLongPress);
  }

  els.brandTrigger.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    lpStart = performance.now();
    lpRaf = requestAnimationFrame(stepLongPress);
  });
  ["pointerup", "pointerleave", "pointercancel"].forEach((ev) =>
    els.brandTrigger.addEventListener(ev, cancelLongPress)
  );

  function renderPinDots() {
    const count = Math.max(4, pinBuffer.length);
    let html = "";
    for (let i = 0; i < count; i++) {
      html += `<span class="pin-dot ${i < pinBuffer.length ? "filled" : ""}"></span>`;
    }
    els.pinDots.innerHTML = html;
  }

  function openPinModal() {
    pinBuffer = "";
    els.pinError.textContent = "";
    renderPinDots();
    els.pinOverlay.classList.remove("hidden");
  }

  function closePinModal() {
    els.pinOverlay.classList.add("hidden");
  }

  els.pinCancel.addEventListener("click", closePinModal);

  document.getElementById("pin-keypad").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-pin]");
    if (!btn) return;
    const val = btn.dataset.pin;
    els.pinError.textContent = "";
    if (val === "BACK") {
      pinBuffer = pinBuffer.slice(0, -1);
      renderPinDots();
      return;
    }
    if (val === "OK") {
      if (!pinBuffer) return;
      try {
        await apiFetch("/api/admin/login", {
          method: "POST",
          body: JSON.stringify({ pin: pinBuffer }),
        });
        window.location.href = "/admin";
      } catch (err) {
        els.pinError.textContent = err.message || "Falsche PIN";
        pinBuffer = "";
        renderPinDots();
      }
      return;
    }
    if (pinBuffer.length < 12) {
      pinBuffer += val;
      renderPinDots();
    }
  });

  // ------------------------------------------------------------------
  // WebSocket State Sync & Commands
  // ------------------------------------------------------------------
  function applySettings(settings) {
    state.settings = settings || {};
    audioEngine.setCrossfadeSeconds(state.settings.crossfade_seconds ?? 6);
    if (typeof state.settings.master_volume === "number") {
      audioEngine.setVolume(state.settings.master_volume);
    }
    audioEngine.setPaused(Boolean(state.settings.playback_paused));
    renderBanners();
  }

  const socket = new JukeboxSocket("kiosk", {
    onStatus: (connected) => {
      els.wsDot.classList.toggle("connected", connected);
    },
    onEvent: async (msg) => {
      const { type, payload } = msg;

      if (type === "STATE_SYNC") {
        state.isMaster = Boolean(payload.is_kiosk_master);
        if (payload.kiosk_id) state.kioskId = payload.kiosk_id;
        state.masterKioskId = payload.master_kiosk_id || (state.isMaster ? state.kioskId : null);
        audioEngine.setSecondaryMute(!state.isMaster);
        state.queue = payload.queue || state.queue;
        state.theme = payload.theme || state.theme;
        state.categories = (payload.stats && payload.stats.categories) || [];

        applyTheme(state.theme);
        visualizer.setTheme(state.theme);
        applySettings(payload.settings);
        visualizer.configure({
          active: Boolean(state.settings.visualizer_active),
          mode: state.settings.visualizer_mode || "spectrum-tunnel",
          orientation: state.settings.visualizer_orientation || "landscape",
          logo_motion: state.settings.visualizer_logo_motion || "bounce",
          show_hud: state.settings.visualizer_show_hud !== false,
        });
        renderCategories();
        renderNowPlaying();
        renderQueue();
        if (payload.guest_url) {
          els.qrUrl.textContent = payload.guest_url.replace(/^https?:\/\//, "");
        }
        els.qrImg.src = `/api/qr.png?t=${Math.floor(Date.now() / 60000)}`;

        fetchTracks(false);
        await audioEngine.syncQueue(state.queue.playing, state.queue.up_next);
        updateUnlockOverlay();
      } else if (type === "KIOSK_MASTER_CHANGED") {
        const wasMaster = state.isMaster;
        state.isMaster = Boolean(payload.is_kiosk_master);
        if (payload.master_id !== undefined) state.masterKioskId = payload.master_id;
        audioEngine.setSecondaryMute(!state.isMaster);
        renderBanners();
        if (state.isMaster) {
          if (!wasMaster) {
            showToast(`Dieser Kiosk (${state.kioskId}) ist jetzt Audio-Master!`, "success");
          }
          await audioEngine.syncQueue(state.queue.playing, state.queue.up_next);
        } else if (wasMaster) {
          showToast(`Audio-Master wurde an ${state.masterKioskId || "anderen Kiosk"} übergeben.`, "info");
        }
        updateUnlockOverlay();
      } else if (type === "QUEUE_UPDATED") {
        state.queue = payload.queue;
        renderNowPlaying();
        renderQueue();
        audioEngine.preloadUpNext(state.queue.up_next);
        fetchTracks(false);
      } else if (type === "NOW_PLAYING_CHANGED") {
        state.queue.playing = payload.playing;
        state.queue.up_next = payload.up_next;
        renderNowPlaying();
        renderQueue();
        await audioEngine.syncQueue(state.queue.playing, state.queue.up_next);
      } else if (type === "THEME_CHANGED") {
        state.theme = payload.theme;
        applyTheme(state.theme);
        visualizer.setTheme(state.theme);
        renderTracks(false);
        showToast(`Theme gewechselt: ${state.theme.name}`, "info");
      } else if (type === "SETTINGS_UPDATED") {
        applySettings(payload.settings);
        if (payload.guest_url) {
          els.qrUrl.textContent = payload.guest_url.replace(/^https?:\/\//, "");
          const qrSrc = `/api/qr.png?t=${Date.now()}`;
          els.qrImg.src = qrSrc;
          const hudQr = document.getElementById("viz-hud-qr");
          if (hudQr) hudQr.src = qrSrc;
        }
        renderTracks(false);
      } else if (type === "ADMIN_COMMAND") {
        const cmd = payload.command;
        if (cmd === "SKIP_TRACK") {
          state.queue.playing = payload.playing;
          state.queue.up_next = payload.up_next;
          renderNowPlaying();
          renderQueue();
          await audioEngine.skipTo(payload.playing, payload.up_next);
        } else if (cmd === "RELOAD_UP_NEXT") {
          state.queue.up_next = payload.up_next;
          audioEngine.preloadUpNext(payload.up_next);
        } else if (cmd === "SET_PAUSED") {
          await audioEngine.setPaused(Boolean(payload.paused));
        } else if (cmd === "SET_VOLUME") {
          audioEngine.setVolume(payload.volume);
        } else if (cmd === "SET_VISUALIZER") {
          visualizer.configure(payload);
        }
      } else if (type === "SCAN_STATUS" && !payload.running && payload.stats) {
        state.categories = payload.stats.categories || [];
        renderCategories();
        fetchTracks(false);
        showToast(`Bibliothek aktualisiert (${payload.stats.total_tracks} Songs)`, "success");
      }
    },
  }, state.kioskId);

  socket.connect();
})();
