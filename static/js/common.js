/* ==========================================================================
   Shared Offline Helpers: Formatting, Toasts, Theme Hot-Swap, WebSocket
   ========================================================================== */
window.JukeboxCommon = (() => {
  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}:${String(rem).padStart(2, "0")}`;
  }

  function formatMinutes(sec) {
    return Math.max(1, Math.ceil((Number(sec) || 0) / 60));
  }

  function showToast(message, type = "info", durationMs = 3200) {
    let container = document.getElementById("toast-container");
    if (!container) {
      container = document.createElement("div");
      container.id = "toast-container";
      document.body.appendChild(container);
    }
    const toast = document.createElement("div");
    toast.className = `toast toast--${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    while (container.children.length > 3) {
      container.removeChild(container.firstChild);
    }
    setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transition = "opacity 0.2s ease";
      setTimeout(() => toast.remove(), 220);
    }, durationMs);
  }

  async function apiFetch(url, options = {}) {
    const opts = {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    };
    const res = await fetch(url, opts);
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const err = new Error((data && (data.detail || data.message)) || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = data && data.error;
      err.data = data;
      throw err;
    }
    return data;
  }

  /* Live Theme CSS Hot-Swap & Subtle Particle Overlay */
  let currentEffect = null;

  function renderParticles(effect) {
    if (effect === currentEffect) return;
    currentEffect = effect;
    const layer = document.getElementById("particle-layer");
    if (!layer) return;
    layer.innerHTML = "";
    if (!effect || effect === "none") return;

    const confettiColors = ["#f43f5e", "#facc15", "#38bdf8", "#4ade80", "#e879f9", "#fb923c"];
    const count = effect === "sparkles" ? 18 : 26;

    for (let i = 0; i < count; i++) {
      const el = document.createElement("div");
      el.className = `particle particle--${effect}`;
      const left = Math.random() * 100;
      const delay = -(Math.random() * 12);

      if (effect === "snow") {
        const size = 4 + Math.random() * 6;
        el.style.width = `${size}px`;
        el.style.height = `${size}px`;
        el.style.left = `${left}%`;
        el.style.animationDuration = `${9 + Math.random() * 10}s`;
        el.style.animationDelay = `${delay}s`;
      } else if (effect === "confetti") {
        el.style.width = `${6 + Math.random() * 6}px`;
        el.style.height = `${10 + Math.random() * 8}px`;
        el.style.left = `${left}%`;
        el.style.background = confettiColors[i % confettiColors.length];
        el.style.animationDuration = `${7 + Math.random() * 8}s`;
        el.style.animationDelay = `${delay}s`;
      } else if (effect === "bubbles") {
        const size = 8 + Math.random() * 16;
        el.style.width = `${size}px`;
        el.style.height = `${size}px`;
        el.style.left = `${left}%`;
        el.style.animationDuration = `${10 + Math.random() * 12}s`;
        el.style.animationDelay = `${delay}s`;
      } else if (effect === "sparkles") {
        const size = 3 + Math.random() * 5;
        el.style.width = `${size}px`;
        el.style.height = `${size}px`;
        el.style.left = `${left}%`;
        el.style.top = `${Math.random() * 100}%`;
        el.style.animationDuration = `${3 + Math.random() * 4}s`;
        el.style.animationDelay = `${delay}s`;
      }
      layer.appendChild(el);
    }
  }

  function applyTheme(theme) {
    if (!theme) return;
    const link = document.getElementById("theme-stylesheet");
    if (link && theme.css_url) {
      const base = theme.css_url.split("?")[0];
      link.setAttribute("href", `${base}?v=${Date.now()}`);
    }
    const titleEl = document.getElementById("party-title");
    if (titleEl && theme.party_title) {
      titleEl.textContent = theme.party_title;
    }
    const subEl = document.getElementById("party-subtitle");
    if (subEl && theme.subtitle !== undefined) {
      subEl.textContent = theme.subtitle;
    }
    // Update custom logo in Kiosk / Guest headers when present
    const logoImg = document.getElementById("brand-logo-img");
    const logoFallback = document.getElementById("brand-logo-fallback");
    if (logoImg) {
      if (theme.logo_url) {
        logoImg.src = `${theme.logo_url}?v=${Date.now()}`;
        logoImg.classList.remove("hidden");
        if (logoFallback) logoFallback.classList.add("hidden");
      } else {
        logoImg.removeAttribute("src");
        logoImg.classList.add("hidden");
        if (logoFallback) logoFallback.classList.remove("hidden");
      }
    }
    renderParticles(theme.effect || "none");
  }

  /* Auto-reconnecting WebSocket Manager */
  class JukeboxSocket {
    constructor(role, handlers = {}, clientId = null) {
      this.role = role;
      this.handlers = handlers;
      this.clientId = clientId;
      this.ws = null;
      this.retryMs = 1000;
      this.pingTimer = null;
      this.reconnectTimer = null;
      this.closed = false;
    }

    connect() {
      if (this.closed) return;
      clearTimeout(this.reconnectTimer);
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const params = new URLSearchParams({ role: this.role });
      if (this.clientId) params.set("client_id", this.clientId);
      const url = `${proto}//${window.location.host}/ws?${params.toString()}`;
      try {
        this.ws = new WebSocket(url);
      } catch {
        this._scheduleReconnect();
        return;
      }

      this.ws.addEventListener("open", () => {
        this.retryMs = 1000;
        if (this.handlers.onStatus) this.handlers.onStatus(true);
        clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ type: "PING" }));
          }
        }, 25000);
      });

      this.ws.addEventListener("message", (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.type === "PONG") return;
        if (this.handlers.onEvent) this.handlers.onEvent(msg);
      });

      this.ws.addEventListener("close", () => {
        clearInterval(this.pingTimer);
        if (this.handlers.onStatus) this.handlers.onStatus(false);
        this._scheduleReconnect();
      });

      this.ws.addEventListener("error", () => {
        if (this.ws) {
          try { this.ws.close(); } catch {}
        }
      });
    }

    _scheduleReconnect() {
      if (this.closed) return;
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 1.6, 10000);
    }
  }

  const ICONS = {
    flame: `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13.5 2.2c.4 2.8-1.4 4.8-2.8 6.4-1.2 1.4-2.2 2.7-2.2 4.6 0 2 1.6 3.6 3.5 3.6s3.5-1.6 3.5-3.6c0-.8-.2-1.5-.6-2.1 2.2 1.1 3.6 3.4 3.6 6 0 3.7-2.9 6.7-6.5 6.7S5.5 20.8 5.5 17.1c0-3.2 1.9-5.7 3.8-8 1.5-1.8 3.2-3.9 4.2-6.9z"/></svg>`,
    plus: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`,
    lock: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`,
    trash: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>`,
  };

  return {
    escapeHtml,
    formatTime,
    formatMinutes,
    showToast,
    apiFetch,
    applyTheme,
    JukeboxSocket,
    ICONS,
  };
})();
