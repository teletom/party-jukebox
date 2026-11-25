/* ==========================================================================
   Guest Smartphone Remote Controller (/guest) — No Audio Playback
   ========================================================================== */
(() => {
  const { escapeHtml, formatTime, formatMinutes, showToast, apiFetch, applyTheme, JukeboxSocket, ICONS } = window.JukeboxCommon;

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
    limit: 50,
    activeTab: "browse",
    sessionActiveRequests: 0,
    serverTimeOffsetMs: 0,
  };

  const els = {
    wsDot: document.getElementById("ws-dot"),
    quotaBadge: document.getElementById("quota-badge"),
    pausedBanner: document.getElementById("paused-banner"),
    npCover: document.getElementById("np-cover"),
    npTitle: document.getElementById("np-title"),
    npArtist: document.getElementById("np-artist"),
    npProgressFill: document.getElementById("np-progress-fill"),
    npTime: document.getElementById("np-time"),
    tabBrowse: document.getElementById("tab-browse"),
    tabQueue: document.getElementById("tab-queue"),
    paneBrowse: document.getElementById("pane-browse"),
    paneQueue: document.getElementById("pane-queue"),
    searchInput: document.getElementById("search-input"),
    searchClear: document.getElementById("search-clear"),
    categoryBar: document.getElementById("category-bar"),
    trackList: document.getElementById("track-list"),
    queueList: document.getElementById("queue-list"),
  };

  function renderQuota() {
    const maxReqs = state.settings.max_requests_per_session || 3;
    els.quotaBadge.textContent = `${state.sessionActiveRequests} / ${maxReqs} Wünsche`;
  }

  function renderNowPlaying() {
    const p = state.queue.playing;
    if (!p || !p.track) {
      els.npTitle.textContent = "Keine Musik geladen";
      els.npArtist.textContent = "";
      return;
    }
    els.npTitle.textContent = p.track.title;
    els.npArtist.textContent = p.track.artist;
    if (p.track.cover_url && els.npCover.getAttribute("src") !== p.track.cover_url) {
      els.npCover.src = p.track.cover_url;
    }
  }

  // Smooth local progress interpolation without WebSocket spam
  setInterval(() => {
    const p = state.queue.playing;
    if (!p || !p.track || !p.started_at) return;
    if (state.settings.playback_paused) return;
    const dur = Number(p.track.duration_sec) || 0;
    const nowSec = (Date.now() + state.serverTimeOffsetMs) / 1000;
    const elapsed = Math.max(0, Math.min(dur || 9999, nowSec - Number(p.started_at)));
    const pct = dur > 0 ? Math.min(100, (elapsed / dur) * 100) : 0;
    els.npProgressFill.style.width = `${pct}%`;
    els.npTime.textContent = `${formatTime(elapsed)} / ${formatTime(dur)}`;
  }, 500);

  function renderQueue() {
    const items = [];
    if (state.queue.up_next) items.push(state.queue.up_next);
    if (state.queue.queued) items.push(...state.queue.queued);
    els.tabQueue.textContent = `Warteschlange (${items.length})`;

    if (items.length === 0) {
      els.queueList.innerHTML = `<div class="glass-card" style="padding:24px;text-align:center;color:var(--text-muted);">Die Warteschlange ist leer – wünsch dir was!</div>`;
      return;
    }

    const paused = Boolean(state.settings.requests_paused);
    els.queueList.innerHTML = items.map((item) => {
      const isNext = item.status === "up_next";
      const rightHtml = isNext
        ? `<span class="badge badge-next">Als Nächstes</span>`
        : `<button class="btn btn-upvote queue-vote-btn" data-upvote="${item.queue_id}" ${paused ? "disabled" : ""}>${ICONS.flame} +1 (${item.upvotes})</button>`;
      return `
        <div class="queue-item ${isNext ? "queue-item--next" : ""}">
          <div class="queue-pos">#${item.position}</div>
          <img class="queue-cover" src="${escapeHtml(item.track.cover_url)}" alt="" loading="lazy">
          <div class="queue-info">
            <div class="queue-title">${escapeHtml(item.track.title)}</div>
            <div class="queue-artist">${escapeHtml(item.track.artist)}${item.is_fallback ? " • Auto-Mix" : ""}</div>
          </div>
          <div>${rightHtml}</div>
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

  function renderTracks() {
    const enqueueLabel = (state.theme && state.theme.enqueue_label) || "+ Einreihen";
    const upvoteLabel = (state.theme && state.theme.upvote_label) || "+1";
    const paused = Boolean(state.settings.requests_paused);

    if (state.tracks.length === 0) {
      els.trackList.innerHTML = `<div class="glass-card" style="padding:24px;text-align:center;color:var(--text-muted);">Keine Songs gefunden.</div>`;
      return;
    }

    const html = state.tracks.map((t) => {
      let btnHtml = "";
      let rowClass = "track-row";

      if (t.ui_state === "playing") {
        btnHtml = `<span class="badge badge-playing">Läuft</span>`;
      } else if (t.ui_state === "up_next") {
        btnHtml = `<span class="badge badge-next">Nächster</span>`;
      } else if (t.ui_state === "queued") {
        const disabled = paused || t.has_voted;
        btnHtml = `<button class="btn btn-upvote track-action-btn" data-upvote="${t.queue_id}" ${disabled ? "disabled" : ""}>${ICONS.flame} ${t.has_voted ? "Gevotet" : escapeHtml(upvoteLabel)} (${t.upvotes})</button>`;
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
            <div class="track-meta">${escapeHtml(t.artist)} • ${formatTime(t.duration_sec)}</div>
          </div>
          <div>${btnHtml}</div>
        </div>
      `;
    }).join("");

    const moreHtml = state.tracks.length < state.totalTracks
      ? `<button class="btn btn-secondary load-more-btn" id="load-more-btn">Mehr laden (${state.tracks.length} / ${state.totalTracks})</button>`
      : "";

    els.trackList.innerHTML = html + moreHtml;
    const moreBtn = document.getElementById("load-more-btn");
    if (moreBtn) moreBtn.addEventListener("click", () => fetchTracks(true));
  }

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
      state.tracks = append ? state.tracks.concat(res.items) : res.items;
      state.offset = state.tracks.length;
      renderTracks();
    } catch {}
  }

  async function refreshState() {
    try {
      const s = await apiFetch("/api/state");
      state.serverTimeOffsetMs = (s.server_ts * 1000) - Date.now();
      state.queue = s.queue;
      state.settings = s.settings;
      state.theme = s.theme;
      state.categories = (s.stats && s.stats.categories) || [];
      state.sessionActiveRequests = s.session_active_requests || 0;

      applyTheme(state.theme);
      els.pausedBanner.classList.toggle("hidden", !state.settings.requests_paused);
      renderQuota();
      renderNowPlaying();
      renderQueue();
      renderCategories();
      fetchTracks(false);
    } catch {}
  }

  async function handleEnqueue(trackId) {
    try {
      const res = await apiFetch("/api/queue", {
        method: "POST",
        body: JSON.stringify({ track_id: Number(trackId), source: "guest" }),
      });
      state.sessionActiveRequests = res.session_active_requests ?? state.sessionActiveRequests;
      renderQuota();
      showToast(res.action === "upvoted" ? "Hochgevotet (+1)!" : "Song eingereiht!", "success");
    } catch (err) {
      showToast(err.message || "Aktion nicht möglich.", "warn");
    }
  }

  async function handleUpvote(queueId) {
    try {
      await apiFetch(`/api/queue/${queueId}/upvote`, {
        method: "POST",
        body: JSON.stringify({ source: "guest" }),
      });
      showToast("Vote gezählt (+1)!", "success");
    } catch (err) {
      showToast(err.message || "Vote nicht möglich.", "warn");
    }
  }

  // Tabs & Listeners
  function setTab(tab) {
    state.activeTab = tab;
    els.tabBrowse.classList.toggle("active", tab === "browse");
    els.tabQueue.classList.toggle("active", tab === "queue");
    els.paneBrowse.style.display = tab === "browse" ? "flex" : "none";
    els.paneQueue.style.display = tab === "queue" ? "flex" : "none";
  }

  els.tabBrowse.addEventListener("click", () => setTab("browse"));
  els.tabQueue.addEventListener("click", () => setTab("queue"));

  els.trackList.addEventListener("click", (e) => {
    const enq = e.target.closest("[data-enqueue]");
    if (enq) return handleEnqueue(enq.dataset.enqueue);
    const up = e.target.closest("[data-upvote]");
    if (up) return handleUpvote(up.dataset.upvote);
  });

  els.queueList.addEventListener("click", (e) => {
    const up = e.target.closest("[data-upvote]");
    if (up) return handleUpvote(up.dataset.upvote);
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
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => fetchTracks(false), 180);
  });

  els.searchClear.addEventListener("click", () => {
    els.searchInput.value = "";
    state.searchQuery = "";
    fetchTracks(false);
  });

  // Refresh state immediately when phone wakes up from sleep
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      refreshState();
    }
  });

  const socket = new JukeboxSocket("guest", {
    onStatus: (connected) => {
      els.wsDot.classList.toggle("connected", connected);
    },
    onEvent: (msg) => {
      const { type, payload, server_ts } = msg;
      if (server_ts) state.serverTimeOffsetMs = (server_ts * 1000) - Date.now();

      if (type === "STATE_SYNC") {
        refreshState();
      } else if (type === "QUEUE_UPDATED") {
        state.queue = payload.queue;
        renderNowPlaying();
        renderQueue();
        fetchTracks(false);
        apiFetch("/api/state").then((s) => {
          state.sessionActiveRequests = s.session_active_requests || 0;
          renderQuota();
        }).catch(() => {});
      } else if (type === "NOW_PLAYING_CHANGED") {
        state.queue.playing = payload.playing;
        state.queue.up_next = payload.up_next;
        renderNowPlaying();
        renderQueue();
      } else if (type === "THEME_CHANGED") {
        state.theme = payload.theme;
        applyTheme(state.theme);
        renderTracks();
      } else if (type === "SETTINGS_UPDATED") {
        state.settings = payload.settings;
        els.pausedBanner.classList.toggle("hidden", !state.settings.requests_paused);
        renderQuota();
        renderTracks();
        renderQueue();
      } else if (type === "SCAN_STATUS" && !payload.running && payload.stats) {
        state.categories = payload.stats.categories || [];
        renderCategories();
        fetchTracks(false);
      }
    },
  });

  refreshState();
  socket.connect();
})();
