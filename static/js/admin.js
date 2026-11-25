/* ==========================================================================
   Admin Panel Controller (/admin) — PIN Protected
   ========================================================================== */
(() => {
  const { escapeHtml, showToast, apiFetch, applyTheme, JukeboxSocket, ICONS } = window.JukeboxCommon;

  const state = {
    authenticated: false,
    queue: { playing: null, up_next: null, queued: [] },
    settings: {},
    themes: [],
    stats: {},
    kiosks: [],
  };

  const els = {
    loginSection: document.getElementById("login-section"),
    dashboardSection: document.getElementById("dashboard-section"),
    pinDots: document.getElementById("admin-pin-dots"),
    pinError: document.getElementById("admin-pin-error"),
    pinKeypad: document.getElementById("admin-pin-keypad"),
    wsDot: document.getElementById("ws-dot"),
    logoutBtn: document.getElementById("logout-btn"),
    npTitle: document.getElementById("adm-np-title"),
    npArtist: document.getElementById("adm-np-artist"),
    npCover: document.getElementById("adm-np-cover"),
    skipBtn: document.getElementById("btn-skip"),
    pausePlayBtn: document.getElementById("btn-pause-play"),
    reqPauseBtn: document.getElementById("btn-req-pause"),
    volumeSlider: document.getElementById("volume-slider"),
    volumeLabel: document.getElementById("volume-label"),
    muteBtn: document.getElementById("btn-mute"),
    queueList: document.getElementById("adm-queue-list"),
    clearQueueBtn: document.getElementById("btn-clear-queue"),
    resetCooldownsBtn: document.getElementById("btn-reset-cooldowns"),
    themeGrid: document.getElementById("theme-grid"),
    inputCooldown: document.getElementById("input-cooldown"),
    inputCrossfade: document.getElementById("input-crossfade"),
    inputMaxReq: document.getElementById("input-max-req"),
    inputKioskLimit: document.getElementById("input-kiosk-limit"),
    saveSettingsBtn: document.getElementById("btn-save-settings"),
    rescanBtn: document.getElementById("btn-rescan"),
    scanInfo: document.getElementById("scan-info"),
    // Visualizer Remote Controls
    vizToggleBtn: document.getElementById("btn-viz-toggle"),
    vizModeSelect: document.getElementById("viz-mode-select"),
    vizOrientSelect: document.getElementById("viz-orient-select"),
    vizLogoSelect: document.getElementById("viz-logo-select"),
    vizHudCheck: document.getElementById("viz-hud-check"),
    // Theme-Editor Controls
    teSelect: document.getElementById("te-select"),
    teNewBtn: document.getElementById("te-new-btn"),
    teName: document.getElementById("te-name"),
    teTitle: document.getElementById("te-title"),
    teSubtitle: document.getElementById("te-subtitle"),
    teBtnLabel: document.getElementById("te-btn-label"),
    teEffect: document.getElementById("te-effect"),
    teFont: document.getElementById("te-font"),
    teBg1: document.getElementById("te-bg1"),
    teBg2: document.getElementById("te-bg2"),
    teAccent1: document.getElementById("te-accent1"),
    teAccent2: document.getElementById("te-accent2"),
    teText1: document.getElementById("te-text1"),
    teText2: document.getElementById("te-text2"),
    teBgMode: document.getElementById("te-bg-mode"),
    teAngle: document.getElementById("te-angle"),
    teAngleVal: document.getElementById("te-angle-val"),
    teOverlay: document.getElementById("te-overlay"),
    teOverlayVal: document.getElementById("te-overlay-val"),
    teRadius: document.getElementById("te-radius"),
    teRadiusVal: document.getElementById("te-radius-val"),
    teLogoFile: document.getElementById("te-logo-file"),
    teLogoUploadBtn: document.getElementById("te-logo-upload-btn"),
    teLogoRemoveBtn: document.getElementById("te-logo-remove-btn"),
    teBgFile: document.getElementById("te-bg-file"),
    teBgUploadBtn: document.getElementById("te-bg-upload-btn"),
    teBgRemoveBtn: document.getElementById("te-bg-remove-btn"),
    teSaveActivateBtn: document.getElementById("te-save-activate-btn"),
    teSaveBtn: document.getElementById("te-save-btn"),
    teDeleteBtn: document.getElementById("te-delete-btn"),
    tePreview: document.getElementById("te-preview"),
    tePreviewLogo: document.getElementById("te-preview-logo"),
    tePreviewLogoImg: document.getElementById("te-preview-logo-img"),
    tePreviewLogoSvg: document.getElementById("te-preview-logo-svg"),
    tePreviewTitle: document.getElementById("te-preview-title"),
    tePreviewSubtitle: document.getElementById("te-preview-subtitle"),
    tePreviewCard: document.getElementById("te-preview-card"),
    tePreviewMeta: document.getElementById("te-preview-meta"),
    tePreviewBtn: document.getElementById("te-preview-btn"),
    // System-Config Controls
    admKioskList: document.getElementById("adm-kiosk-list"),
    admKioskCount: document.getElementById("adm-kiosk-count"),
    cfgStorageBadge: document.getElementById("cfg-storage-badge"),
    cfgMusicDir: document.getElementById("cfg-music-dir"),
    cfgMusicStatus: document.getElementById("cfg-music-status"),
    cfgBrowseBtn: document.getElementById("cfg-browse-btn"),
    cfgDirBrowser: document.getElementById("cfg-dir-browser"),
    cfgDirCurrent: document.getElementById("cfg-dir-current"),
    cfgDirMeta: document.getElementById("cfg-dir-meta"),
    cfgDirUpBtn: document.getElementById("cfg-dir-up-btn"),
    cfgDirSelectBtn: document.getElementById("cfg-dir-select-btn"),
    cfgDirCloseBtn: document.getElementById("cfg-dir-close-btn"),
    cfgDirList: document.getElementById("cfg-dir-list"),
    cfgRescanCheck: document.getElementById("cfg-rescan-check"),
    cfgPublicUrl: document.getElementById("cfg-public-url"),
    cfgEffectiveUrl: document.getElementById("cfg-effective-url"),
    cfgAdminPin: document.getElementById("cfg-admin-pin"),
    cfgDbPath: document.getElementById("cfg-db-path"),
    cfgCoversDir: document.getElementById("cfg-covers-dir"),
    cfgConfigPath: document.getElementById("cfg-config-path"),
    cfgSaveBtn: document.getElementById("cfg-save-btn"),
  };

  let editingThemeId = null; // null = brand new theme
  let editingThemeLogoUrl = null;
  let editingThemeBgUrl = null;
  let editingIsBuiltin = false;

  let pinBuffer = "";
  let lastNonZeroVolume = 1.0;

  function renderPinDots() {
    const count = Math.max(4, pinBuffer.length);
    let html = "";
    for (let i = 0; i < count; i++) {
      html += `<span class="pin-dot ${i < pinBuffer.length ? "filled" : ""}"></span>`;
    }
    els.pinDots.innerHTML = html;
  }

  async function submitPin() {
    if (!pinBuffer) return;
    try {
      await apiFetch("/api/admin/login", {
        method: "POST",
        body: JSON.stringify({ pin: pinBuffer }),
      });
      pinBuffer = "";
      state.authenticated = true;
      showDashboard();
    } catch (err) {
      els.pinError.textContent = err.message || "Falsche PIN";
      pinBuffer = "";
      renderPinDots();
    }
  }

  els.pinKeypad.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-pin]");
    if (!btn) return;
    const val = btn.dataset.pin;
    els.pinError.textContent = "";
    if (val === "BACK") {
      pinBuffer = pinBuffer.slice(0, -1);
      renderPinDots();
    } else if (val === "OK") {
      submitPin();
    } else if (pinBuffer.length < 12) {
      pinBuffer += val;
      renderPinDots();
    }
  });

  // Also support physical keyboard typing on the PIN screen
  document.addEventListener("keydown", (e) => {
    if (state.authenticated) return;
    if (e.key >= "0" && e.key <= "9" && pinBuffer.length < 12) {
      pinBuffer += e.key;
      renderPinDots();
    } else if (e.key === "Backspace") {
      pinBuffer = pinBuffer.slice(0, -1);
      renderPinDots();
    } else if (e.key === "Enter") {
      submitPin();
    }
  });

  async function showDashboard() {
    els.loginSection.classList.add("hidden");
    els.dashboardSection.classList.remove("hidden");
    await loadAll();
  }

  function showLogin() {
    state.authenticated = false;
    pinBuffer = "";
    renderPinDots();
    els.dashboardSection.classList.add("hidden");
    els.loginSection.classList.remove("hidden");
  }

  function renderPlaybackAndSettings() {
    const p = state.queue.playing;
    if (p && p.track) {
      els.npTitle.textContent = p.track.title;
      els.npArtist.textContent = p.track.artist;
      if (p.track.cover_url) els.npCover.src = p.track.cover_url;
    } else {
      els.npTitle.textContent = "Kein Song aktiv";
      els.npArtist.textContent = "";
    }

    const playbackPaused = Boolean(state.settings.playback_paused);
    els.pausePlayBtn.textContent = playbackPaused ? "▶ Fortsetzen" : "❚❚ Pause";
    els.pausePlayBtn.className = `btn ${playbackPaused ? "btn-success" : "btn-secondary"}`;

    const reqPaused = Boolean(state.settings.requests_paused);
    els.reqPauseBtn.textContent = reqPaused ? "Wunsch-Pause: AN (Freigeben)" : "Wunsch-Pause: AUS";
    els.reqPauseBtn.className = `btn ${reqPaused ? "btn-danger" : "btn-secondary"}`;

    const vol = typeof state.settings.master_volume === "number" ? state.settings.master_volume : 1.0;
    if (vol > 0) lastNonZeroVolume = vol;
    els.volumeSlider.value = String(Math.round(vol * 100));
    els.volumeLabel.textContent = `${Math.round(vol * 100)} %`;
    els.muteBtn.textContent = vol === 0 ? "Ton an" : "Stumm";

    els.inputCooldown.value = String(state.settings.cooldown_minutes ?? 90);
    els.inputCrossfade.value = String(state.settings.crossfade_seconds ?? 6);
    els.inputMaxReq.value = String(state.settings.max_requests_per_session ?? 3);
    els.inputKioskLimit.checked = Boolean(state.settings.kiosk_rate_limit);

    // Sync Visualizer remote controls
    const vizActive = Boolean(state.settings.visualizer_active);
    els.vizToggleBtn.textContent = vizActive ? "Visualisierung beenden" : "Visualisierung starten";
    els.vizToggleBtn.className = `btn ${vizActive ? "btn-danger" : "btn-primary"}`;
    els.vizModeSelect.value = state.settings.visualizer_mode || "spectrum-tunnel";
    els.vizOrientSelect.value = state.settings.visualizer_orientation || "landscape";
    els.vizLogoSelect.value = state.settings.visualizer_logo_motion || "bounce";
    els.vizHudCheck.checked = state.settings.visualizer_show_hud !== false;
  }

  function renderQueue() {
    const items = [];
    if (state.queue.up_next) items.push(state.queue.up_next);
    if (state.queue.queued) items.push(...state.queue.queued);

    if (items.length === 0) {
      els.queueList.innerHTML = `<div style="color:var(--text-muted);padding:12px 0;">Keine kommenden Songs in der Queue.</div>`;
      return;
    }

    els.queueList.innerHTML = items.map((item) => `
      <div class="queue-item ${item.status === "up_next" ? "queue-item--next" : ""}">
        <div class="queue-pos">#${item.position}</div>
        <img class="queue-cover" src="${escapeHtml(item.track.cover_url)}" alt="">
        <div class="queue-info">
          <div class="queue-title">${escapeHtml(item.track.title)}</div>
          <div class="queue-artist">${escapeHtml(item.track.artist)}${item.is_fallback ? " • Auto-Mix" : ""} ${item.upvotes ? `• 🔥 ${item.upvotes}` : ""}</div>
        </div>
        <button class="btn btn-danger" style="min-height:48px;padding:8px 14px;" data-del-queue="${item.queue_id}" title="Aus Queue löschen">
          ${ICONS.trash}
        </button>
      </div>
    `).join("");
  }

  function renderThemes() {
    const activeId = state.settings.active_theme || "default";
    els.themeGrid.innerHTML = state.themes.map((t) => `
      <button class="theme-tile ${t.id === activeId ? "active" : ""}" data-theme-id="${escapeHtml(t.id)}">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;">
          <span class="theme-tile-name">${escapeHtml(t.name)}</span>
          <span style="display:inline-flex;gap:4px;">
            <span style="width:12px;height:12px;border-radius:50%;background:${escapeHtml(t.accent_color || "#6366f1")};"></span>
            <span style="width:12px;height:12px;border-radius:50%;background:${escapeHtml(t.accent_secondary || "#ec4899")};"></span>
          </span>
        </div>
        <span class="theme-tile-sub">${escapeHtml(t.party_title)}${t.logo_url ? " • Logo" : ""}</span>
      </button>
    `).join("");

    // Sync Theme-Editor selector dropdown
    const prevSel = editingThemeId || "";
    els.teSelect.innerHTML =
      `<option value="">-- Neues Theme erstellen --</option>` +
      state.themes.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)}${t.is_builtin ? " (Standard)" : " (Eigenes)"}</option>`).join("");
    if (prevSel && state.themes.some((t) => t.id === prevSel)) {
      els.teSelect.value = prevSel;
    }
  }

  // ------------------------------------------------------------------
  // Theme-Editor Logic & Live Preview
  // ------------------------------------------------------------------
  const PREVIEW_FONTS = {
    sans: 'system-ui, -apple-system, "Segoe UI", Roboto, "DejaVu Sans", sans-serif',
    serif: 'Georgia, "Liberation Serif", "DejaVu Serif", system-ui, serif',
    display: '"Trebuchet MS", "DejaVu Sans", system-ui, sans-serif',
  };

  function updateThemePreview() {
    const bg1 = els.teBg1.value;
    const bg2 = els.teBg2.value;
    const acc1 = els.teAccent1.value;
    const acc2 = els.teAccent2.value;
    const txt1 = els.teText1.value;
    const txt2 = els.teText2.value;
    const angle = Number(els.teAngle.value);
    const overlay = Number(els.teOverlay.value) / 100;
    const radius = Number(els.teRadius.value);
    const mode = els.teBgMode.value;

    els.teAngleVal.textContent = `${angle}°`;
    els.teOverlayVal.textContent = `${Math.round(overlay * 100)} %`;
    els.teRadiusVal.textContent = `${radius} px`;

    if (mode === "image" && editingThemeBgUrl) {
      els.tePreview.style.backgroundImage = `linear-gradient(rgba(0,0,0,${overlay}), rgba(0,0,0,${Math.min(0.95, overlay + 0.12)})), url("${editingThemeBgUrl}")`;
    } else if (mode === "solid") {
      els.tePreview.style.backgroundImage = "none";
      els.tePreview.style.backgroundColor = bg1;
    } else {
      els.tePreview.style.backgroundColor = bg1;
      els.tePreview.style.backgroundImage = `radial-gradient(circle at 16% 14%, ${acc1}4d, transparent 48%), radial-gradient(circle at 84% 82%, ${acc2}3d, transparent 50%), linear-gradient(${angle}deg, ${bg1} 0%, ${bg2} 100%)`;
    }

    els.tePreview.style.fontFamily = PREVIEW_FONTS[els.teFont.value] || PREVIEW_FONTS.sans;
    els.tePreview.style.borderRadius = `${radius}px`;
    els.tePreview.style.color = txt1;
    els.tePreviewTitle.textContent = els.teTitle.value || "PARTY JUKEBOX";
    els.tePreviewSubtitle.textContent = els.teSubtitle.value || "";
    els.tePreviewSubtitle.style.color = txt2;
    els.tePreviewMeta.style.color = txt2;
    els.tePreviewCard.style.borderRadius = `${Math.max(8, radius - 2)}px`;
    els.tePreviewCard.style.background = `${bg2}cc`;
    els.tePreviewBtn.textContent = els.teBtnLabel.value || "+ Einreihen";
    els.tePreviewBtn.style.background = `linear-gradient(135deg, ${acc1}, ${acc2})`;
    els.tePreviewBtn.style.borderRadius = `${Math.max(8, radius - 4)}px`;
    els.tePreviewLogo.style.background = `linear-gradient(135deg, ${acc1}, ${acc2})`;

    if (editingThemeLogoUrl) {
      els.tePreviewLogoImg.src = editingThemeLogoUrl;
      els.tePreviewLogoImg.classList.remove("hidden");
      els.tePreviewLogoSvg.classList.add("hidden");
      els.teLogoRemoveBtn.classList.remove("hidden");
    } else {
      els.tePreviewLogoImg.classList.add("hidden");
      els.tePreviewLogoSvg.classList.remove("hidden");
      els.teLogoRemoveBtn.classList.add("hidden");
    }

    els.teBgRemoveBtn.classList.toggle("hidden", !editingThemeBgUrl);
    els.teDeleteBtn.classList.toggle("hidden", !editingThemeId || editingIsBuiltin);
  }

  function loadThemeIntoEditor(theme) {
    if (!theme) {
      editingThemeId = null;
      editingIsBuiltin = false;
      editingThemeLogoUrl = null;
      editingThemeBgUrl = null;
      els.teSelect.value = "";
      els.teName.value = "";
      els.teTitle.value = "MEINE PARTY";
      els.teSubtitle.value = "Wünsch dir deinen nächsten Hit!";
      els.teBtnLabel.value = "+ Einreihen";
      els.teEffect.value = "sparkles";
      els.teFont.value = "sans";
      els.teBgMode.value = "gradient";
      els.teBg1.value = "#0f172a";
      els.teBg2.value = "#1e1b4b";
      els.teAccent1.value = "#06b6d4";
      els.teAccent2.value = "#ec4899";
      els.teText1.value = "#f8fafc";
      els.teText2.value = "#cbd5e1";
      els.teAngle.value = "145";
      els.teOverlay.value = "58";
      els.teRadius.value = "16";
      updateThemePreview();
      return;
    }

    editingThemeId = theme.id;
    editingIsBuiltin = Boolean(theme.is_builtin);
    editingThemeLogoUrl = theme.logo_url ? `${theme.logo_url}?v=${Date.now()}` : null;
    editingThemeBgUrl = theme.bg_image_url ? `${theme.bg_image_url}?v=${Date.now()}` : null;
    els.teSelect.value = theme.id;
    els.teName.value = theme.name || theme.id;
    els.teTitle.value = theme.party_title || "PARTY JUKEBOX";
    els.teSubtitle.value = theme.subtitle || "";
    els.teBtnLabel.value = theme.enqueue_label || "+ Einreihen";
    els.teEffect.value = theme.effect || "none";
    els.teFont.value = theme.font_style || "sans";
    els.teBgMode.value = theme.bg_mode || "gradient";
    els.teBg1.value = theme.bg_primary || "#0b1020";
    els.teBg2.value = theme.bg_secondary || "#121a30";
    els.teAccent1.value = theme.accent_color || "#6366f1";
    els.teAccent2.value = theme.accent_secondary || "#ec4899";
    els.teText1.value = theme.text_primary || "#f8fafc";
    els.teText2.value = theme.text_secondary || "#cbd5e1";
    els.teAngle.value = String(theme.gradient_angle ?? 145);
    els.teOverlay.value = String(Math.round((theme.bg_overlay_opacity ?? 0.58) * 100));
    els.teRadius.value = String(theme.border_radius ?? 16);
    updateThemePreview();
  }

  function readEditorPayload(activate = false) {
    const name = els.teName.value.trim();
    if (!name) throw new Error("Bitte zuerst einen Theme-Namen eingeben.");
    return {
      id: editingThemeId || undefined,
      name,
      party_title: els.teTitle.value.trim() || name.toUpperCase(),
      subtitle: els.teSubtitle.value.trim(),
      enqueue_label: els.teBtnLabel.value.trim() || "+ Einreihen",
      upvote_label: "+1",
      effect: els.teEffect.value,
      font_style: els.teFont.value,
      bg_mode: els.teBgMode.value,
      bg_primary: els.teBg1.value,
      bg_secondary: els.teBg2.value,
      accent_color: els.teAccent1.value,
      accent_secondary: els.teAccent2.value,
      text_primary: els.teText1.value,
      text_secondary: els.teText2.value,
      gradient_angle: Number(els.teAngle.value),
      bg_overlay_opacity: Number(els.teOverlay.value) / 100,
      border_radius: Number(els.teRadius.value),
      activate,
    };
  }

  async function saveEditorTheme(activate = false) {
    const payload = readEditorPayload(activate);
    const res = await apiFetch("/api/admin/themes", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    state.themes = res.themes || state.themes;
    state.settings.active_theme = res.active_theme || state.settings.active_theme;
    if (activate && res.theme) applyTheme(res.theme);
    renderThemes();
    loadThemeIntoEditor(res.theme);
    return res.theme;
  }

  async function uploadAsset(endpoint, file) {
    // Ensure theme exists on server before uploading asset
    if (!editingThemeId) {
      if (!els.teName.value.trim()) {
        els.teName.value = els.teTitle.value.trim() || "Mein Party Theme";
      }
      await saveEditorTheme(false);
    }
    const fd = new FormData();
    fd.append("file", file);
    const res = await fetch(`/api/admin/themes/${encodeURIComponent(editingThemeId)}/${endpoint}`, {
      method: "POST",
      credentials: "same-origin",
      body: fd,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Upload fehlgeschlagen.");
    state.themes = data.themes || state.themes;
    renderThemes();
    loadThemeIntoEditor(data.theme);
    return data.theme;
  }

  [
    els.teName, els.teTitle, els.teSubtitle, els.teBtnLabel,
    els.teEffect, els.teFont, els.teBgMode,
    els.teBg1, els.teBg2, els.teAccent1, els.teAccent2, els.teText1, els.teText2,
    els.teAngle, els.teOverlay, els.teRadius,
  ].forEach((el) => el.addEventListener("input", updateThemePreview));

  els.teSelect.addEventListener("change", () => {
    const id = els.teSelect.value;
    const found = state.themes.find((t) => t.id === id) || null;
    loadThemeIntoEditor(found);
  });

  els.teNewBtn.addEventListener("click", () => loadThemeIntoEditor(null));

  els.teSaveActivateBtn.addEventListener("click", async () => {
    try {
      const saved = await saveEditorTheme(true);
      showToast(`Theme "${saved.name}" gespeichert & live aktiviert!`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  els.teSaveBtn.addEventListener("click", async () => {
    try {
      const saved = await saveEditorTheme(false);
      showToast(`Theme "${saved.name}" gespeichert`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  els.teDeleteBtn.addEventListener("click", async () => {
    if (!editingThemeId || editingIsBuiltin) return;
    if (!window.confirm(`Eigenes Theme "${els.teName.value}" wirklich löschen?`)) return;
    try {
      const res = await apiFetch(`/api/admin/themes/${encodeURIComponent(editingThemeId)}`, { method: "DELETE" });
      state.themes = res.themes || [];
      state.settings.active_theme = res.active_theme || "default";
      editingThemeId = null;
      renderThemes();
      loadThemeIntoEditor(null);
      showToast("Theme gelöscht", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  els.teLogoUploadBtn.addEventListener("click", () => els.teLogoFile.click());
  els.teLogoFile.addEventListener("change", async () => {
    const file = els.teLogoFile.files[0];
    els.teLogoFile.value = "";
    if (!file) return;
    try {
      await uploadAsset("logo", file);
      showToast("Logo hochgeladen!", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  els.teLogoRemoveBtn.addEventListener("click", async () => {
    if (!editingThemeId) return;
    try {
      const res = await apiFetch(`/api/admin/themes/${encodeURIComponent(editingThemeId)}/logo`, { method: "DELETE" });
      state.themes = res.themes || state.themes;
      renderThemes();
      loadThemeIntoEditor(res.theme);
      showToast("Logo entfernt", "info");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  els.teBgUploadBtn.addEventListener("click", () => els.teBgFile.click());
  els.teBgFile.addEventListener("change", async () => {
    const file = els.teBgFile.files[0];
    els.teBgFile.value = "";
    if (!file) return;
    try {
      await uploadAsset("background", file);
      showToast("Hintergrundbild hochgeladen!", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  els.teBgRemoveBtn.addEventListener("click", async () => {
    if (!editingThemeId) return;
    try {
      const res = await apiFetch(`/api/admin/themes/${encodeURIComponent(editingThemeId)}/background`, { method: "DELETE" });
      state.themes = res.themes || state.themes;
      renderThemes();
      loadThemeIntoEditor(res.theme);
      showToast("Hintergrundbild entfernt", "info");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // ------------------------------------------------------------------
  // Visualizer Remote Controls
  // ------------------------------------------------------------------
  async function sendVisualizerUpdate(patch) {
    try {
      const res = await apiFetch("/api/admin/visualizer", {
        method: "POST",
        body: JSON.stringify(patch),
      });
      state.settings = res.settings;
      renderPlaybackAndSettings();
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  els.vizToggleBtn.addEventListener("click", () => {
    const next = !state.settings.visualizer_active;
    sendVisualizerUpdate({
      active: next,
      mode: els.vizModeSelect.value,
      orientation: els.vizOrientSelect.value,
      logo_motion: els.vizLogoSelect.value,
      show_hud: els.vizHudCheck.checked,
    });
    showToast(next ? "Visualisierung am Kiosk gestartet" : "Visualisierung beendet", "info");
  });

  els.vizModeSelect.addEventListener("change", () => sendVisualizerUpdate({ mode: els.vizModeSelect.value }));
  els.vizOrientSelect.addEventListener("change", () => sendVisualizerUpdate({ orientation: els.vizOrientSelect.value }));
  els.vizLogoSelect.addEventListener("change", () => sendVisualizerUpdate({ logo_motion: els.vizLogoSelect.value }));
  els.vizHudCheck.addEventListener("change", () => sendVisualizerUpdate({ show_hud: els.vizHudCheck.checked }));

  function renderScanInfo(lastScan) {
    const total = state.stats.total_tracks ?? 0;
    const basis = state.stats.basis_tracks ?? 0;
    const cats = (state.stats.categories || []).length;
    let text = `${total} Songs • ${cats} Kategorien • ${basis} im _basis-Pool`;
    if (lastScan && lastScan.duration_sec !== undefined) {
      text += ` (Letzter Scan: +${lastScan.added} / ~${lastScan.updated} / -${lastScan.removed} in ${lastScan.duration_sec}s)`;
    }
    els.scanInfo.textContent = text;
  }

  // ------------------------------------------------------------------
  // System-Config & Directory Browser
  // ------------------------------------------------------------------
  let browseCurrentPath = "";
  let browseParentPath = null;

  function renderSystemConfig(sysCfg) {
    if (!sysCfg) return;
    els.cfgMusicDir.value = sysCfg.music_dir || "";
    els.cfgPublicUrl.value = sysCfg.public_base_url || "";
    els.cfgEffectiveUrl.textContent = sysCfg.effective_guest_url || "—";
    els.cfgDbPath.textContent = sysCfg.db_path || "—";
    els.cfgCoversDir.textContent = sysCfg.covers_dir || "—";
    els.cfgConfigPath.textContent = sysCfg.config_path || "—";

    const envNotes = [];
    if (sysCfg.env_overrides && sysCfg.env_overrides.music_dir) envNotes.push("JUKEBOX_MUSIC_DIR");
    if (sysCfg.env_overrides && sysCfg.env_overrides.public_base_url) envNotes.push("JUKEBOX_PUBLIC_URL");
    if (sysCfg.env_overrides && sysCfg.env_overrides.admin_pin) envNotes.push("JUKEBOX_ADMIN_PIN");

    if (sysCfg.music_dir_exists) {
      els.cfgMusicStatus.textContent = "Ordner gefunden und lesbar.";
      els.cfgMusicStatus.style.color = "var(--success-color)";
    } else {
      els.cfgMusicStatus.textContent = "Warnung: Ordner existiert aktuell nicht!";
      els.cfgMusicStatus.style.color = "var(--danger-color)";
    }

    if (sysCfg.config_writable) {
      els.cfgStorageBadge.textContent = envNotes.length
        ? `config.json + DB (ENV aktiv: ${envNotes.join(", ")})`
        : "Speichert in config.json + DB";
      els.cfgStorageBadge.className = "badge badge-playing";
    } else {
      els.cfgStorageBadge.textContent = "config.json Read-Only – speichert in DB";
      els.cfgStorageBadge.className = "badge badge-next";
    }
  }

  async function openDirBrowser(targetPath = null) {
    const query = targetPath ? `?path=${encodeURIComponent(targetPath)}` : "";
    try {
      const data = await apiFetch(`/api/admin/browse-dirs${query}`);
      browseCurrentPath = data.current;
      browseParentPath = data.parent;
      els.cfgDirCurrent.textContent = data.current;
      const metaParts = [`${data.dirs.length} Unterordner`, `${data.audio_files_here} Audiodateien direkt hier`];
      if (data.has_basis) metaParts.push("_basis vorhanden ✓");
      els.cfgDirMeta.textContent = metaParts.join(" • ");
      els.cfgDirUpBtn.disabled = !browseParentPath;

      if (data.dirs.length === 0) {
        els.cfgDirList.innerHTML = `<div style="padding:10px;color:var(--text-muted);font-size:0.86rem;">Keine weiteren Unterordner vorhanden.</div>`;
      } else {
        els.cfgDirList.innerHTML = data.dirs.map((d) => `
          <button type="button" class="dir-item" data-dir-path="${escapeHtml(d.path)}">
            <span>📁 ${escapeHtml(d.name)}</span>
            <span style="font-size:0.78rem;color:var(--text-muted);">Öffnen →</span>
          </button>
        `).join("");
      }
      els.cfgDirBrowser.classList.remove("hidden");
    } catch (err) {
      showToast(err.message || "Verzeichnis konnte nicht geladen werden.", "error");
    }
  }

  els.cfgBrowseBtn.addEventListener("click", () => {
    const startPath = els.cfgMusicDir.value.trim() || null;
    openDirBrowser(startPath);
  });

  els.cfgDirUpBtn.addEventListener("click", () => {
    if (browseParentPath) openDirBrowser(browseParentPath);
  });

  els.cfgDirSelectBtn.addEventListener("click", () => {
    if (browseCurrentPath) {
      els.cfgMusicDir.value = browseCurrentPath;
      els.cfgDirBrowser.classList.add("hidden");
      showToast(`Ordner gewählt: ${browseCurrentPath}`, "info");
    }
  });

  els.cfgDirCloseBtn.addEventListener("click", () => {
    els.cfgDirBrowser.classList.add("hidden");
  });

  els.cfgDirList.addEventListener("click", (e) => {
    const item = e.target.closest("[data-dir-path]");
    if (item) openDirBrowser(item.dataset.dirPath);
  });

  els.cfgSaveBtn.addEventListener("click", async () => {
    const payload = {
      music_dir: els.cfgMusicDir.value.trim(),
      public_base_url: els.cfgPublicUrl.value.trim(),
      rescan_on_change: els.cfgRescanCheck.checked,
    };
    const newPin = els.cfgAdminPin.value.trim();
    if (newPin) payload.admin_pin = newPin;

    els.cfgSaveBtn.disabled = true;
    els.cfgSaveBtn.textContent = "Speichere & prüfe…";
    try {
      const res = await apiFetch("/api/admin/system-config", {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      renderSystemConfig(res.system_config);
      els.cfgAdminPin.value = "";
      els.cfgDirBrowser.classList.add("hidden");

      if (res.stats) {
        state.stats = res.stats;
        renderScanInfo(res.rescan_result);
      }
      if (res.queue) {
        state.queue = res.queue;
        renderPlaybackAndSettings();
        renderQueue();
      }

      const parts = ["System-Konfiguration gespeichert"];
      if (res.rescan_result) {
        parts.push(`Scan: ${res.stats.total_tracks} Songs (+${res.rescan_result.added} / -${res.rescan_result.removed})`);
      }
      if (res.pin_changed) parts.push("PIN aktualisiert");
      if (res.public_url_changed) parts.push("QR-Code aktualisiert");
      showToast(parts.join(" • "), "success", 4200);
    } catch (err) {
      showToast(err.message || "Speichern fehlgeschlagen.", "error", 4500);
    } finally {
      els.cfgSaveBtn.disabled = false;
      els.cfgSaveBtn.textContent = "System-Konfiguration speichern";
    }
  });

  function renderKiosks() {
    const list = state.kiosks || [];
    els.admKioskCount.textContent = `${list.length} verbunden`;
    els.admKioskCount.className = `badge ${list.length > 0 ? "badge-accent" : "badge-muted"}`;

    if (list.length === 0) {
      els.admKioskList.innerHTML = `<div style="color:var(--text-muted);padding:10px 0;font-size:0.9rem;">Aktuell ist kein Kiosk-Fenster (<code>/</code>) verbunden.</div>`;
      return;
    }

    els.admKioskList.innerHTML = list.map((k) => {
      const since = k.connected_at ? new Date(k.connected_at * 1000).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" }) : "—";
      const localTag = k.is_local ? `<span class="badge badge-accent" style="font-size:0.7rem;padding:2px 8px;">Lokal (Host)</span>` : "";
      const statusBadge = k.is_master
        ? `<span class="badge badge-playing">🔊 Audio-Master</span>`
        : `<span class="badge badge-muted">🔇 Stumm</span>`;
      const actionBtn = k.is_master
        ? `<span class="badge badge-playing" style="min-height:42px;padding:0 12px;">Aktiv</span>`
        : `<button type="button" class="btn btn-primary" style="min-height:44px;padding:8px 14px;font-size:0.88rem;" data-set-master="${escapeHtml(k.client_id)}">Ton hierhin</button>`;

      return `
        <div class="kiosk-roster-item ${k.is_master ? "kiosk-roster-item--master" : ""}">
          <div style="min-width:0;flex:1;display:flex;flex-direction:column;gap:4px;">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <span class="kiosk-id-pill">${escapeHtml(k.client_id)}</span>
              ${statusBadge}
              ${localTag}
            </div>
            <div style="font-size:0.82rem;color:var(--text-secondary);">
              ${escapeHtml(k.device)} • IP: <code>${escapeHtml(k.ip)}</code> • seit ${since}
            </div>
          </div>
          <div>${actionBtn}</div>
        </div>
      `;
    }).join("");
  }

  els.admKioskList.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-set-master]");
    if (!btn) return;
    const targetId = btn.dataset.setMaster;
    try {
      const res = await apiFetch(`/api/admin/kiosks/${encodeURIComponent(targetId)}/master`, {
        method: "POST",
      });
      state.kiosks = res.kiosks || state.kiosks;
      renderKiosks();
      showToast(`Audio-Master auf ${targetId} umgeschaltet!`, "success");
    } catch (err) {
      showToast(err.message || "Umschalten fehlgeschlagen.", "error");
    }
  });

  async function loadAll() {
    const [st, th, sys, ks] = await Promise.all([
      apiFetch("/api/state"),
      apiFetch("/api/themes"),
      apiFetch("/api/admin/system-config"),
      apiFetch("/api/admin/kiosks"),
    ]);
    state.queue = st.queue;
    state.settings = st.settings;
    state.stats = st.stats;
    state.themes = th.themes || [];
    state.kiosks = ks.kiosks || [];
    applyTheme(st.theme);
    renderPlaybackAndSettings();
    renderQueue();
    renderThemes();
    renderKiosks();
    renderSystemConfig(sys.system_config);
    const initialTheme = state.themes.find((t) => t.id === (state.settings.active_theme || "default")) || state.themes[0];
    loadThemeIntoEditor(initialTheme || null);
    renderScanInfo(st.last_scan);
  }

  // Admin Controls
  els.logoutBtn.addEventListener("click", async () => {
    await apiFetch("/api/admin/logout", { method: "POST" });
    showLogin();
  });

  els.skipBtn.addEventListener("click", async () => {
    try {
      await apiFetch("/api/admin/skip", { method: "POST" });
      showToast("Song übersprungen (Crossfade)", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  els.pausePlayBtn.addEventListener("click", async () => {
    const nextPaused = !state.settings.playback_paused;
    try {
      const res = await apiFetch("/api/admin/playback/pause", {
        method: "POST",
        body: JSON.stringify({ paused: nextPaused }),
      });
      state.settings = res.settings;
      renderPlaybackAndSettings();
      showToast(nextPaused ? "Wiedergabe pausiert" : "Wiedergabe läuft", "info");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  els.reqPauseBtn.addEventListener("click", async () => {
    const next = !state.settings.requests_paused;
    try {
      const res = await apiFetch("/api/admin/settings", {
        method: "PATCH",
        body: JSON.stringify({ requests_paused: next }),
      });
      state.settings = res.settings;
      renderPlaybackAndSettings();
      showToast(next ? "Wunsch-Pause aktiviert" : "Wünsche wieder freigegeben", "warn");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  let volTimer = null;
  function sendVolume(vol01) {
    els.volumeLabel.textContent = `${Math.round(vol01 * 100)} %`;
    clearTimeout(volTimer);
    volTimer = setTimeout(async () => {
      try {
        const res = await apiFetch("/api/admin/playback/volume", {
          method: "POST",
          body: JSON.stringify({ volume: vol01 }),
        });
        state.settings = res.settings;
        renderPlaybackAndSettings();
      } catch (err) {
        showToast(err.message, "error");
      }
    }, 80);
  }

  els.volumeSlider.addEventListener("input", () => {
    sendVolume(Number(els.volumeSlider.value) / 100);
  });

  els.muteBtn.addEventListener("click", () => {
    const cur = Number(state.settings.master_volume ?? 1);
    const next = cur > 0 ? 0 : (lastNonZeroVolume || 0.8);
    els.volumeSlider.value = String(Math.round(next * 100));
    sendVolume(next);
  });

  els.queueList.addEventListener("click", async (e) => {
    const del = e.target.closest("[data-del-queue]");
    if (!del) return;
    try {
      await apiFetch(`/api/admin/queue/${del.dataset.delQueue}`, { method: "DELETE" });
      showToast("Song aus Warteschlange entfernt", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  els.clearQueueBtn.addEventListener("click", async () => {
    if (!window.confirm("Kommende Warteschlange wirklich leeren?")) return;
    try {
      await apiFetch("/api/admin/queue/clear", {
        method: "POST",
        body: JSON.stringify({ keep_playing: true }),
      });
      showToast("Warteschlange geleert", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  els.resetCooldownsBtn.addEventListener("click", async () => {
    if (!window.confirm("Alle Song-Sperren (Cooldowns) zurücksetzen?")) return;
    try {
      const res = await apiFetch("/api/admin/cooldowns/reset", { method: "POST" });
      showToast(`${res.reset_tracks} Song-Sperren zurückgesetzt`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  els.themeGrid.addEventListener("click", async (e) => {
    const tile = e.target.closest("[data-theme-id]");
    if (!tile) return;
    try {
      const res = await apiFetch("/api/admin/settings", {
        method: "PATCH",
        body: JSON.stringify({ active_theme: tile.dataset.themeId }),
      });
      state.settings = res.settings;
      if (res.theme) applyTheme(res.theme);
      renderThemes();
      showToast(`Theme live umgeschaltet: ${res.theme ? res.theme.name : tile.dataset.themeId}`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  els.saveSettingsBtn.addEventListener("click", async () => {
    try {
      const res = await apiFetch("/api/admin/settings", {
        method: "PATCH",
        body: JSON.stringify({
          cooldown_minutes: Number(els.inputCooldown.value),
          crossfade_seconds: Number(els.inputCrossfade.value),
          max_requests_per_session: Number(els.inputMaxReq.value),
          kiosk_rate_limit: els.inputKioskLimit.checked,
        }),
      });
      state.settings = res.settings;
      renderPlaybackAndSettings();
      showToast("Einstellungen gespeichert", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  els.rescanBtn.addEventListener("click", async () => {
    els.rescanBtn.disabled = true;
    els.rescanBtn.textContent = "Scanne Musikordner...";
    try {
      const res = await apiFetch("/api/admin/rescan", { method: "POST" });
      state.stats = res.stats;
      renderScanInfo(res.result);
      showToast(`Scan fertig: +${res.result.added} neu, -${res.result.removed} entfernt`, "success");
    } catch (err) {
      showToast(err.message, "error");
    } finally {
      els.rescanBtn.disabled = false;
      els.rescanBtn.textContent = "Musikordner neu scannen";
    }
  });

  // WebSocket live sync
  const socket = new JukeboxSocket("admin", {
    onStatus: (connected) => {
      if (els.wsDot) els.wsDot.classList.toggle("connected", connected);
    },
    onEvent: (msg) => {
      if (!state.authenticated) return;
      const { type, payload } = msg;
      if (type === "QUEUE_UPDATED") {
        state.queue = payload.queue;
        renderPlaybackAndSettings();
        renderQueue();
      } else if (type === "NOW_PLAYING_CHANGED") {
        state.queue.playing = payload.playing;
        state.queue.up_next = payload.up_next;
        renderPlaybackAndSettings();
        renderQueue();
      } else if (type === "THEME_CHANGED") {
        applyTheme(payload.theme);
        state.settings.active_theme = payload.theme.id;
        renderThemes();
      } else if (type === "SETTINGS_UPDATED") {
        state.settings = payload.settings;
        renderPlaybackAndSettings();
        renderThemes();
      } else if (type === "SCAN_STATUS" && !payload.running && payload.stats) {
        state.stats = payload.stats;
        renderScanInfo(payload.result);
      } else if (type === "KIOSKS_UPDATED") {
        state.kiosks = payload.kiosks || [];
        renderKiosks();
      }
    },
  });

  // Check session on load
  apiFetch("/api/admin/session")
    .then((res) => {
      if (res.authenticated) {
        state.authenticated = true;
        showDashboard();
      } else {
        showLogin();
      }
    })
    .catch(() => showLogin());

  socket.connect();
})();
