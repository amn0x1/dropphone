/**
 * Utilitaires partagés PC / téléphone (auth, PWA, découverte LAN).
 */

const PAIRING_KEY = "dropphone_pairing";

function toast(message, type = "") {
  const wrap = document.getElementById("toasts");
  if (!wrap) return;
  const el = document.createElement("div");
  el.className = "toast" + (type ? " " + type : "");
  el.textContent = message;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

function formatSize(n) {
  if (n == null) return "—";
  if (n < 1024) return n + " o";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " Ko";
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " Mo";
  return (n / (1024 * 1024 * 1024)).toFixed(2) + " Go";
}

function formatDate(iso) {
  try {
    return new Date(iso).toLocaleString("fr-FR", {
      dateStyle: "short",
      timeStyle: "short",
    });
  } catch (_) {
    return iso;
  }
}

function isProbablyLink(text) {
  return /^https?:\/\//i.test((text || "").trim());
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function loadPairing() {
  try {
    const raw = localStorage.getItem(PAIRING_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function savePairing(data) {
  localStorage.setItem(PAIRING_KEY, JSON.stringify(data));
}

function clearPairing() {
  localStorage.removeItem(PAIRING_KEY);
}

function pairingFromSessionResponse(data) {
  return {
    deviceId: data.deviceId,
    pairingKey: data.pairingKey,
    deviceName: data.deviceName,
    lastIp: data.localIp,
    port: data.port || 47823,
    fingerprint: data.fingerprint,
    caFingerprint: data.caFingerprint,
    origin: data.origin || `${location.protocol}//${location.host}`,
    savedAt: new Date().toISOString(),
  };
}

/** Établit une session (cookie httpOnly) à partir du token QR ou de la clé d'appairage. */
async function establishSession({ token, pairingKey, baseUrl } = {}) {
  const base = baseUrl || "";
  const body = {};
  if (token) body.token = token;
  if (pairingKey) body.pairingKey = pairingKey;
  const res = await fetch(base + "/api/auth/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let msg = "Auth " + res.status;
    try {
      const j = await res.json();
      if (j.error) msg = j.error;
    } catch (_) {
      /* ignore */
    }
    throw new Error(msg);
  }
  const data = await res.json();
  savePairing(pairingFromSessionResponse(data));
  clearBootstrapFromUrl();
  return data;
}

/** Jeton QR : fragment `#k=` uniquement. Il n'est pas envoyé au serveur dans l'adresse. */
function getBootstrapToken() {
  const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
  return hash.get("k") || "";
}

function clearBootstrapFromUrl() {
  const u = new URL(location.href);
  u.searchParams.delete("k");
  const hash = new URLSearchParams(u.hash.replace(/^#/, ""));
  hash.delete("k");
  const rest = hash.toString();
  u.hash = rest ? "#" + rest : "";
  history.replaceState({}, "", u.pathname + u.search + u.hash);
}

function authHeaders() {
  return new Headers();
}

async function api(path, options = {}) {
  const headers = authHeaders();
  const extra = options.headers || {};
  if (extra instanceof Headers) {
    extra.forEach((v, k) => headers.set(k, v));
  } else {
    Object.entries(extra).forEach(([k, v]) => headers.set(k, v));
  }
  const res = await fetch(path, {
    ...options,
    headers,
    credentials: "include",
  });
  if (!res.ok) {
    let msg = "Erreur " + res.status;
    try {
      const data = await res.json();
      if (data.error) msg = data.error;
    } catch (_) {
      /* ignore */
    }
    throw new Error(msg);
  }
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) return res.json();
  return res;
}

function setSseStatus(online) {
  const el = document.getElementById("sseStatus");
  const label = document.getElementById("sseLabel");
  if (!el || !label) return;
  el.classList.toggle("online", online);
  el.classList.toggle("offline", !online);
  label.textContent = online ? "Relié" : "Hors ligne";
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) {
    console.warn("[DropPhone] Service Worker non supporté");
    return Promise.resolve(null);
  }
  return navigator.serviceWorker
    .register("/sw.js", { scope: "/", updateViaCache: "none" })
    .then((reg) => {
      console.info("[DropPhone] SW enregistré", reg.scope);
      reg.update().catch(() => {});
      return reg;
    })
    .catch((err) => {
      console.error("[DropPhone] SW échec", err);
      toast("Service worker non enregistré — PWA indisponible", "error");
      return null;
    });
}

/** Bouton Installer toujours visible ; utilise beforeinstallprompt quand disponible. */
function setupInstallPrompt(buttonId) {
  let deferred = null;
  const btn = document.getElementById(buttonId);
  if (!btn) return;

  btn.hidden = false;
  btn.setAttribute("aria-hidden", "false");

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferred = e;
    btn.hidden = false;
    btn.classList.add("install-ready");
    console.info("[DropPhone] beforeinstallprompt prêt");
  });

  window.addEventListener("appinstalled", () => {
    deferred = null;
    toast("DropPhone installé", "ok");
    btn.classList.remove("install-ready");
  });

  btn.addEventListener("click", async () => {
    if (deferred) {
      deferred.prompt();
      try {
        const choice = await deferred.userChoice;
        console.info("[DropPhone] install choice", choice);
      } catch (_) {
        /* ignore */
      }
      deferred = null;
      return;
    }

    if (typeof window.showDropPhoneGuide === "function") {
      window.showDropPhoneGuide();
      return;
    }

    // Déjà en mode standalone
    if (window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone) {
      toast("DropPhone est déjà installé", "ok");
      return;
    }

    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
    if (isIOS) {
      toast("Safari → Partager → Sur l’écran d’accueil", "");
      return;
    }

    toast(
      "Chrome/Edge : menu ⋮ → Enregistrer et partager → Installer la page en tant qu’application (ou icône ⊕ dans la barre d’adresse)",
      ""
    );
  });
}

/**
 * Estime l'IP locale via WebRTC (pour balayer le sous-réseau).
 */
function discoverLocalIp() {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve(null), 2500);
    try {
      const pc = new RTCPeerConnection({ iceServers: [] });
      pc.createDataChannel("");
      pc.createOffer().then((o) => pc.setLocalDescription(o));
      pc.onicecandidate = (e) => {
        if (!e.candidate) return;
        const m = /([0-9]{1,3}(\.[0-9]{1,3}){3})/.exec(e.candidate.candidate);
        if (m && !m[1].startsWith("127.")) {
          clearTimeout(timeout);
          pc.close();
          resolve(m[1]);
        }
      };
    } catch (_) {
      clearTimeout(timeout);
      resolve(null);
    }
  });
}

function subnetHosts(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return [];
  const base = parts.slice(0, 3).join(".");
  const hosts = [];
  for (let i = 1; i <= 254; i++) hosts.push(`${base}.${i}`);
  return hosts;
}

/**
 * Sonde légère HTTPS : /api/hello sur le port donné (timeout court).
 */
async function probeHost(ip, port, timeoutMs = 450) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`https://${ip}:${port}/api/hello`, {
      signal: ctrl.signal,
      credentials: "omit",
    });
    clearTimeout(t);
    if (!res.ok) return null;
    return await res.json();
  } catch (_) {
    clearTimeout(t);
    return null;
  }
}

/**
 * Recherche un DropPhone sur le LAN (dernier IP d'abord, puis échantillon du /24).
 */
async function findDropPhoneOnLan(pairing, { onProgress } = {}) {
  const port = (pairing && pairing.port) || 47823;
  const tried = new Set();

  async function tryIp(ip) {
    if (!ip || tried.has(ip)) return null;
    tried.add(ip);
    if (onProgress) onProgress(ip);
    const hello = await probeHost(ip, port);
    if (!hello || hello.app !== "dropphone") return null;
    if (pairing?.deviceId && hello.deviceId !== pairing.deviceId) return null;
    if (pairing?.fingerprint && hello.fingerprint !== pairing.fingerprint) return null;
    return { ip, port, hello };
  }

  if (pairing?.lastIp) {
    const hit = await tryIp(pairing.lastIp);
    if (hit) return hit;
  }

  // Hostname courant si on est déjà sur une origine DropPhone
  if (location.protocol === "https:") {
    const host = location.hostname;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      const hit = await tryIp(host);
      if (hit) return hit;
    }
  }

  const localIp = await discoverLocalIp();
  if (!localIp) return null;

  const hosts = subnetHosts(localIp);
  // Priorité : voisinage proche de notre IP, puis le reste par pas (évite de bloquer l'UI)
  const myLast = Number(localIp.split(".")[3]);
  const ordered = hosts.sort((a, b) => {
    const da = Math.abs(Number(a.split(".")[3]) - myLast);
    const db = Math.abs(Number(b.split(".")[3]) - myLast);
    return da - db;
  });

  const concurrency = 12;
  for (let i = 0; i < ordered.length; i += concurrency) {
    const batch = ordered.slice(i, i + concurrency);
    const results = await Promise.all(batch.map((ip) => tryIp(ip)));
    const found = results.find(Boolean);
    if (found) return found;
  }
  return null;
}

// Enregistrement SW dès le chargement du script (critère d'installabilité Chrome)
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => {
    registerServiceWorker();
  });
} else {
  registerServiceWorker();
}
