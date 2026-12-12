/**
 * DropPhone — page téléphone : PWA, reconnect, proximité, SSE.
 */

const state = {
  items: [],
  knownIds: new Set(),
  sse: null,
  ready: false,
  probeBusy: false,
};

const ui = {
  gate: null,
  main: null,
  connectBanner: null,
};

function showGate(message) {
  if (!ui.gate) return;
  ui.gate.hidden = false;
  if (ui.main) ui.main.hidden = true;
  document.getElementById("gateMessage").textContent = message;
}

function hideConnectBanner() {
  const el = document.getElementById("connectBanner");
  if (el) el.hidden = true;
}

function showApp() {
  if (ui.gate) ui.gate.hidden = true;
  if (ui.main) ui.main.hidden = false;
  state.ready = true;
}

function leaveApp() {
  if (state.sse) {
    try {
      state.sse.close();
    } catch (_) {
      /* ignore */
    }
    state.sse = null;
  }
  state.ready = false;
  setSseStatus(false);
  if (ui.main) ui.main.hidden = true;
  if (ui.gate) ui.gate.hidden = false;
}

function renderItems(items, highlightNew) {
  state.items = items || [];
  const list = document.getElementById("itemsList");
  const empty = document.getElementById("emptyState");
  list.innerHTML = "";

  if (!state.items.length) {
    empty.hidden = false;
    state.knownIds = new Set();
    return;
  }
  empty.hidden = true;

  const nextKnown = new Set();
  const arrived = [];
  for (const item of state.items) {
    nextKnown.add(item.id);
    const isNew = highlightNew && !state.knownIds.has(item.id) && state.knownIds.size > 0;
    const card = document.createElement("article");
    card.className = "item" + (isNew ? " new" : "");

    const typeLabel =
      item.type === "file" ? "Fichier" : isProbablyLink(item.text) ? "Lien" : "Texte";

    const meta = document.createElement("div");
    meta.className = "item-meta";
    const name = document.createElement("span");
    name.className = "item-name";
    const showBody = item.type === "text" && item.text && item.text.trim() !== item.name;
    if (item.type === "text" && isProbablyLink(item.text) && !showBody) {
      const a = document.createElement("a");
      a.href = item.text.trim();
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = item.name;
      name.appendChild(a);
    } else {
      name.textContent = item.name;
    }
    const sub = document.createElement("span");
    sub.className = "item-sub";
    sub.textContent = `${typeLabel} · ${formatSize(item.size)} · ${formatDate(item.createdAt)}`;
    meta.appendChild(name);
    meta.appendChild(sub);

    const actions = document.createElement("div");
    actions.className = "item-actions";

    if (item.type === "file") {
      const btnDl = document.createElement("button");
      btnDl.type = "button";
      btnDl.className = "secondary";
      const photo = imageMime(item.name);
      btnDl.textContent = photo ? "Dans Photos" : "Télécharger";
      btnDl.addEventListener("click", () => {
        if (!photo) {
          window.location.href = "/api/download/" + encodeURIComponent(item.id);
          return;
        }
        saveToPhotos(item).catch((e) => {
          if (e && e.name === "AbortError") return;
          toast(e.message || "Impossible d’enregistrer", "error");
        });
      });
      actions.appendChild(btnDl);
    } else if (item.text) {
      const btnCopy = document.createElement("button");
      btnCopy.type = "button";
      btnCopy.className = "secondary";
      btnCopy.textContent = "Copier";
      btnCopy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(item.text);
          toast("Copié", "ok");
        } catch (_) {
          toast("Impossible de copier", "error");
        }
      });
      actions.appendChild(btnCopy);
    }

    const btnDel = document.createElement("button");
    btnDel.type = "button";
    btnDel.className = "ghost";
    btnDel.textContent = "Supprimer";
    btnDel.addEventListener("click", async () => {
      try {
        await api("/api/items/" + encodeURIComponent(item.id), { method: "DELETE" });
        toast("Supprimé", "ok");
      } catch (e) {
        toast(e.message, "error");
      }
    });
    actions.appendChild(btnDel);

    card.appendChild(meta);
    card.appendChild(actions);

    if (showBody) {
      const body = document.createElement("div");
      body.className = "item-body";
      if (isProbablyLink(item.text)) {
        const a = document.createElement("a");
        a.href = item.text.trim();
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = item.text;
        body.appendChild(a);
      } else {
        body.textContent = item.text;
      }
      card.appendChild(body);
    }

    list.appendChild(card);
    if (isNew) {
      arrived.push(item.name);
      toast("Nouvel élément reçu", "ok");
      setTimeout(() => card.classList.remove("new"), 2500);
    }
  }
  if (arrived.length) noteArrival(arrived.length === 1 ? arrived[0] : arrived.length + " éléments");
  state.knownIds = nextKnown;
}

function imageMime(name) {
  const ext = String(name || "").split(".").pop().toLowerCase();
  return {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    heic: "image/heic",
    heif: "image/heif",
    bmp: "image/bmp",
  }[ext] || "";
}

let serverSeesFront = false;
let presenceTimer = 0;

function reportPhonePresence(visible) {
  const body = JSON.stringify({ visible: visible === true });
  let queued = false;
  try {
    if (navigator.sendBeacon) {
      queued = navigator.sendBeacon("/api/presence", new Blob([body], { type: "application/json" }));
    }
  } catch (_) {
    queued = false;
  }
  if (queued) {
    serverSeesFront = visible === true;
    return;
  }
  fetch("/api/presence", {
    method: "POST",
    credentials: "include",
    keepalive: true,
    headers: { "Content-Type": "application/json" },
    body,
  })
    .then(() => {
      serverSeesFront = visible === true;
    })
    .catch(() => {});
}

function startPresence() {
  if (presenceTimer) clearInterval(presenceTimer);
  reportPhonePresence(document.visibilityState === "visible");
  presenceTimer = setInterval(() => {
    if (document.visibilityState !== "visible") {
      clearInterval(presenceTimer);
      presenceTimer = 0;
      reportPhonePresence(false);
      return;
    }
    reportPhonePresence(true);
  }, 4000);
}

function noteArrival(body) {
  if (!document.hidden || !serverSeesFront) return;
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    new Notification("DropPhone", { body, tag: "dropphone-item" });
  } catch (_) {
    /* ignore */
  }
}

async function saveToPhotos(item) {
  const res = await fetch("/api/download/" + encodeURIComponent(item.id), { credentials: "include" });
  if (!res.ok) throw new Error("Image introuvable");
  const blob = await res.blob();
  const type = imageMime(item.name) || "image/jpeg";
  const file = new File([blob], item.name || "photo.jpg", { type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    await navigator.share({ files: [file], title: item.name || "Photo" });
    return;
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = item.name || "photo";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function uploadFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  const progressList = document.getElementById("progressList");
  const pairing = loadPairing();

  for (const file of files) {
    const row = document.createElement("div");
    row.className = "progress-item";
    row.innerHTML =
      `<div>${escapeHtml(file.name)} <span class="pct">0 %</span></div>` +
      `<div class="bar"><span></span></div>`;
    progressList.appendChild(row);
    const bar = row.querySelector(".bar > span");
    const pct = row.querySelector(".pct");

    const form = new FormData();
    form.append("files", file);

    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/upload");
    xhr.withCredentials = true;
    xhr.setRequestHeader("X-DropPhone-From", "phone");

    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      const p = Math.round((ev.loaded / ev.total) * 100);
      bar.style.width = p + "%";
      pct.textContent = p + " %";
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        bar.style.width = "100%";
        pct.textContent = "OK";
        setTimeout(() => row.remove(), 1500);
      } else {
        pct.textContent = "Erreur";
        toast("Échec : " + file.name, "error");
        setTimeout(() => row.remove(), 3000);
      }
    };

    xhr.onerror = () => {
      pct.textContent = "Erreur";
      toast("Réseau : " + file.name, "error");
      setTimeout(() => row.remove(), 3000);
    };

    xhr.send(form);
  }
}

async function sendText() {
  const value = document.getElementById("textInput").value.trim();
  if (!value) {
    toast("Texte vide", "error");
    return;
  }
  try {
    await api("/api/text", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-DropPhone-From": "phone" },
      body: JSON.stringify({ text: value }),
    });
    document.getElementById("textInput").value = "";
    toast("Texte envoyé", "ok");
  } catch (e) {
    toast(e.message, "error");
  }
}

function connectSse() {
  if (state.sse) {
    try {
      state.sse.close();
    } catch (_) {
      /* ignore */
    }
  }
  const es = new EventSource("/api/events?side=phone");
  state.sse = es;

  es.addEventListener("items", (ev) => {
    setSseStatus(true);
    try {
      renderItems(JSON.parse(ev.data), true);
    } catch (_) {
      /* ignore */
    }
  });

  es.onopen = () => setSseStatus(true);

  es.onerror = () => {
    setSseStatus(false);
    es.close();
    setTimeout(() => {
      if (state.ready) connectSse();
    }, 2000);
  };
}

function wireAppControls() {
  const fileInput = document.getElementById("fileInput");
  document.getElementById("btnChooseFiles").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    uploadFiles(fileInput.files);
    fileInput.value = "";
  });
  document.getElementById("btnSendText").addEventListener("click", sendText);
}

const PHONE_KEY = "dropphone_phone";

function guessPhoneName() {
  const ua = navigator.userAgent || "";
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  return "Téléphone";
}

function loadPhone() {
  try {
    const raw = localStorage.getItem(PHONE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function savePhone(data) {
  const prev = loadPhone() || {};
  localStorage.setItem(PHONE_KEY, JSON.stringify({ ...prev, ...data }));
}

function ensurePhone() {
  let phone = loadPhone();
  if (!phone?.phoneId) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    phone = {
      phoneId: [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""),
      phoneName: guessPhoneName(),
    };
    savePhone(phone);
  }
  return loadPhone();
}

function showJoinForm() {
  const phone = ensurePhone();
  const form = document.getElementById("joinForm");
  form.hidden = false;
  document.getElementById("phoneName").value = phone.phoneName || guessPhoneName();
  document.getElementById("btnRetryDiscover").hidden = true;
}

function hideJoinForm() {
  document.getElementById("joinForm").hidden = true;
}

async function postLink(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  let data = {};
  try {
    data = await res.json();
  } catch (_) {
    /* ignore */
  }
  if (!res.ok) {
    const err = new Error(data.error || "Erreur " + res.status);
    err.status = res.status;
    throw err;
  }
  return data;
}

function enterApp() {
  hideConnectBanner();
  hideJoinForm();
  showApp();
  wireAppControls();
  connectSse();
  startPresence();
  consumeShare().catch((e) => toast(e.message || "Envoi impossible", "error"));
  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
    subscribePush().catch(() => {});
  }
}

async function acceptInvite() {
  const phone = loadPhone();
  const pairing = loadPairing();
  if (!phone?.phoneId || !pairing?.pairingKey) return;
  const data = await postLink("/api/link/accept", {
    phoneId: phone.phoneId,
    pairingKey: pairing.pairingKey,
  });
  savePairing(pairingFromSessionResponse(data));
  enterApp();
  toast("Connecté", "ok");
}

async function rejectInvite() {
  const phone = loadPhone();
  const pairing = loadPairing();
  hideConnectBanner();
  if (!phone?.phoneId || !pairing?.pairingKey) return;
  try {
    await postLink("/api/link/reject", { phoneId: phone.phoneId, pairingKey: pairing.pairingKey });
  } catch (_) {
    /* ignore */
  }
  showGate("Connexion refusée. Elle reste coupée.");
}

function showIncoming(deviceName) {
  const el = document.getElementById("connectBanner");
  if (!el || !el.hidden) return;
  document.getElementById("connectBannerText").textContent = deviceName + " veut se connecter";
  document.getElementById("btnConnectYes").onclick = () => {
    acceptInvite().catch((e) => toast(e.message, "error"));
  };
  document.getElementById("btnConnectNo").onclick = () => {
    rejectInvite();
  };
  el.hidden = false;
}

async function pollLink() {
  const phone = ensurePhone();
  const pairing = loadPairing();
  let data;
  try {
    data = await postLink("/api/link/status", {
      phoneId: phone.phoneId,
      pairingKey: pairing?.pairingKey || "",
    });
  } catch (_) {
    return;
  }
  if (data.phase === "granted") {
    savePairing(pairingFromSessionResponse(data));
    savePhone({ phoneName: phone.phoneName });
    if (!state.ready) enterApp();
    toast("Lié à " + (data.deviceName || "ce PC"), "ok");
    return;
  }
  if (data.phase === "linked") {
    hideConnectBanner();
    if (!state.ready) enterApp();
    return;
  }
  if (data.phase === "waiting-pc") {
    hideJoinForm();
    showGate("En attente de " + (data.deviceName || "ce PC") + ". Acceptez la demande sur le PC.");
    return;
  }
  if (data.phase === "ask") {
    if (state.ready) leaveApp();
    showIncoming(data.deviceName || "Ce PC");
    return;
  }
  if (state.ready) leaveApp();
  hideConnectBanner();
  if (!pairing?.pairingKey) {
    if (document.getElementById("joinForm").hidden) {
      showGate("Première connexion");
      showJoinForm();
    }
    return;
  }
  showGate("Sur le PC, acceptez la reconnexion de " + (phone.phoneName || "ce téléphone") + ".");
  hideJoinForm();
}

function startPoll() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  pollLink();
  state.pollTimer = setInterval(pollLink, 1500);
}

async function helloHere() {
  try {
    const res = await fetch("/api/hello", { credentials: "omit" });
    if (!res.ok) return null;
    const hello = await res.json();
    if (hello.app !== "dropphone") return null;
    const pairing = loadPairing();
    if (pairing?.fingerprint && hello.fingerprint !== pairing.fingerprint) return { mismatch: true, hello };
    if (pairing?.deviceId && hello.deviceId !== pairing.deviceId) return { mismatch: true, hello };
    return { hello };
  } catch (_) {
    return null;
  }
}

async function consumeShare() {
  if (!("caches" in window)) return;
  const cache = await caches.open("dropphone-incoming");
  const pending = await cache.match("/phone/share-pending");
  if (!pending) return;
  try {
    await api("/api/info");
  } catch (_) {
    return;
  }
  const meta = await pending.json();
  const body = new FormData();
  for (const path of meta.files || []) {
    const res = await cache.match(path);
    if (!res) continue;
    const blob = await res.blob();
    let name = "capture";
    try {
      name = decodeURIComponent(res.headers.get("X-DropPhone-Name") || "capture");
    } catch (_) {
      name = "capture";
    }
    body.append("files", blob, name);
  }
  const hasFile = typeof body.has === "function" ? body.has("files") : (meta.files || []).length > 0;
  if (hasFile) {
    const res = await fetch("/api/upload", {
      method: "POST",
      body,
      credentials: "include",
      headers: { "X-DropPhone-From": "phone" },
    });
    if (!res.ok) throw new Error("Envoi impossible");
  }
  if (meta.text) {
    await api("/api/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: meta.text }),
    });
  }
  const keys = await cache.keys();
  await Promise.all(keys.map((key) => cache.delete(key)));
  toast("Envoyé au PC", "ok");
}

const GUIDE_KEY = "dropphone_install_guided";
const PUSH_KEY = "dropphone_push_asked";
let installEvent = null;
let guideMode = "install";
let guideStep = 0;

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  installEvent = e;
  paintGuideChrome();
});

function isStandalone() {
  return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
}

function phonePlatform() {
  const ua = navigator.userAgent || "";
  if (/iPhone|iPod/.test(ua)) return "iphone";
  if (/iPad/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) return "ipad";
  return "android";
}

function inAppBrowserOnApple() {
  return /CriOS|FxiOS|EdgiOS|OPiOS/.test(navigator.userAgent || "");
}

const SHARE_ICON =
  '<svg class="guide-symbol" viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path d="M12 3v10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M8.2 6.8 12 3l3.8 3.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 11H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2h-1" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

const ROW_ARROW =
  '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M14 6l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function installSteps() {
  const platform = phonePlatform();
  if ((platform === "iphone" || platform === "ipad") && inAppBrowserOnApple()) {
    return [
      {
        arrow: "down",
        label: "Partager",
        title: "Ouvrez cette page dans Safari",
        text: "Touchez Partager, puis Ouvrir dans Safari. L’icône d’écran d’accueil se crée là.",
        visual: SHARE_ICON,
      },
    ];
  }
  if (platform === "iphone" || platform === "ipad") {
    const shareAtTop = platform === "ipad";
    return [
      {
        arrow: shareAtTop ? "up" : "down",
        label: "Partager",
        title: "Touchez Partager",
        text: shareAtTop
          ? "En haut de Safari, le carré avec une flèche vers le haut."
          : "En bas de Safari, le carré avec une flèche vers le haut.",
        visual: SHARE_ICON,
      },
      {
        arrow: null,
        title: "Sur l’écran d’accueil",
        text: "Dans le menu, descendez et touchez la ligne indiquée.",
        visual:
          '<div class="guide-mock"><div class="guide-row">Copier</div><div class="guide-row is-target">' +
          ROW_ARROW +
          "Sur l’écran d’accueil</div><div class=\"guide-row\">Ajouter aux favoris</div></div>",
      },
      {
        arrow: "up",
        label: "Ajouter",
        title: "Touchez Ajouter",
        text: "En haut à droite de la fiche.",
        visual: "",
      },
      {
        arrow: null,
        title: "C’est installé",
        text: "Voilà, vous l’avez installé comme une vraie application !",
        visual: "",
      },
    ];
  }
  return [
    {
      arrow: "up",
      label: "Menu",
      title: "Touchez les trois points",
      text: "En haut à droite de Chrome. Ou installez tout de suite avec le bouton ci-dessous, s’il est là.",
      visual: "",
    },
    {
      arrow: null,
      title: "Installez l’application",
      text: "Touchez Installer l’application. Si cette ligne n’est pas là, touchez Ajouter à l’écran d’accueil.",
      visual:
        '<div class="guide-mock"><div class="guide-row is-target">' +
        ROW_ARROW +
        "Installer l’application</div><div class=\"guide-row\">Ajouter à l’écran d’accueil</div></div>",
    },
    {
      arrow: null,
      title: "Confirmez",
      text: "Dans la fenêtre qui s’ouvre, touchez Installer.",
      visual: "",
    },
    {
      arrow: null,
      title: "C’est installé",
      text: "Voilà, vous l’avez installé comme une vraie application !",
      visual: "",
    },
  ];
}

function paintGuideChrome() {
  const root = document.getElementById("installGuide");
  const arrow = document.getElementById("guideArrow");
  const native = document.getElementById("guideNativeInstall");
  if (!root || root.hidden) return;
  if (guideMode === "push") {
    arrow.hidden = true;
    native.hidden = true;
    root.classList.remove("arrow-down");
    return;
  }
  const step = installSteps()[guideStep];
  root.classList.toggle("arrow-down", step.arrow === "down");
  if (!step.arrow) {
    arrow.hidden = true;
  } else {
    arrow.hidden = false;
    arrow.classList.toggle("down", step.arrow === "down");
    arrow.classList.toggle("up", step.arrow === "up");
    document.getElementById("guideArrowLabel").textContent = step.label || "";
  }
  const showNative = phonePlatform() === "android" && guideStep === 0 && !!installEvent;
  native.hidden = !showNative;
}

function renderGuide() {
  const root = document.getElementById("installGuide");
  root.hidden = false;
  if (guideMode === "push") {
    document.getElementById("guideKicker").textContent = "Notifications";
    document.getElementById("guideTitle").textContent = "Autoriser les notifications";
    document.getElementById("guideText").textContent =
      "Ainsi le PC peut vous appeler quand DropPhone est fermé. Le signal passe par Apple ou Google. Les fichiers restent sur votre Wi-Fi.";
    document.getElementById("guideVisual").innerHTML = "";
    document.getElementById("guideNext").textContent = "Autoriser";
    document.getElementById("guideSkip").textContent = "Plus tard";
    paintGuideChrome();
    return;
  }
  const steps = installSteps();
  const step = steps[guideStep];
  document.getElementById("guideKicker").textContent = "Étape " + (guideStep + 1) + " sur " + steps.length;
  document.getElementById("guideTitle").textContent = step.title;
  document.getElementById("guideText").textContent = step.text;
  document.getElementById("guideVisual").innerHTML = step.visual || "";
  document.getElementById("guideNext").textContent = guideStep === steps.length - 1 ? "C’est fait" : "Suivant";
  document.getElementById("guideSkip").textContent = "Passer";
  paintGuideChrome();
}

function closeGuide(done) {
  document.getElementById("installGuide").hidden = true;
  if (guideMode === "push") localStorage.setItem(PUSH_KEY, "1");
  else if (done) localStorage.setItem(GUIDE_KEY, "1");
}

function openInstallGuide() {
  guideMode = "install";
  guideStep = 0;
  renderGuide();
}

function openPushGuide() {
  guideMode = "push";
  renderGuide();
}

window.showDropPhoneGuide = openInstallGuide;

function urlBase64ToUint8Array(value) {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function subscribePush() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
  const hello = await fetch("/api/hello", { credentials: "omit" }).then((r) => r.json());
  if (!hello.vapidPublicKey) return;
  const reg = await navigator.serviceWorker.ready;
  const appKey = urlBase64ToUint8Array(hello.vapidPublicKey);
  let sub = await reg.pushManager.getSubscription();
  if (sub && sub.options && sub.options.applicationServerKey) {
    const current = new Uint8Array(sub.options.applicationServerKey);
    const same = current.length === appKey.length && current.every((byte, i) => byte === appKey[i]);
    if (!same) {
      await sub.unsubscribe();
      sub = null;
    }
  }
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: appKey,
    });
  }
  const phone = ensurePhone();
  const pairing = loadPairing();
  await postLink("/api/push/subscribe", {
    phoneId: phone.phoneId,
    pairingKey: pairing?.pairingKey || "",
    subscription: sub.toJSON(),
  });
}

async function init() {
  ui.gate = document.getElementById("gate");
  ui.main = document.getElementById("appMain");
  state.pollTimer = null;
  state.notified = false;
  registerServiceWorker();
  setupInstallPrompt("btnInstall");

  document.getElementById("guideNext").addEventListener("click", async () => {
    if (guideMode === "push") {
      localStorage.setItem(PUSH_KEY, "1");
      let perm = "denied";
      try {
        perm = await Notification.requestPermission();
      } catch (_) {
        perm = "denied";
      }
      if (perm === "granted") {
        try {
          await subscribePush();
          toast("Notifications activées", "ok");
        } catch (e) {
          toast(e.message || "Notifications indisponibles ici", "error");
        }
      }
      closeGuide(false);
      return;
    }
    const steps = installSteps();
    if (guideStep < steps.length - 1) {
      guideStep += 1;
      renderGuide();
      return;
    }
    closeGuide(true);
  });
  document.getElementById("guideSkip").addEventListener("click", () => closeGuide(true));
  document.getElementById("guideNativeInstall").addEventListener("click", async () => {
    if (!installEvent) return;
    installEvent.prompt();
    try {
      await installEvent.userChoice;
    } catch (_) {
      /* ignore */
    }
    installEvent = null;
    paintGuideChrome();
  });

  if (isStandalone()) {
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      subscribePush().catch(() => {});
    } else if (typeof Notification !== "undefined" && Notification.permission === "default" && !localStorage.getItem(PUSH_KEY)) {
      openPushGuide();
    }
  } else if (!localStorage.getItem(GUIDE_KEY)) {
    openInstallGuide();
  }

  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener("message", (ev) => {
      if (ev.data?.type !== "dropphone-link") return;
      if (ev.data.action === "accept") acceptInvite().catch((e) => toast(e.message, "error"));
      else if (ev.data.action === "refuse") rejectInvite();
    });
  }

  const params = new URLSearchParams(location.search);
  const decide = params.get("decide");
  if (decide || params.get("share") === "1") {
    history.replaceState({}, "", location.pathname);
  }

  document.getElementById("joinForm").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const phone = ensurePhone();
    const phoneName = document.getElementById("phoneName").value.trim() || guessPhoneName();
    savePhone({ phoneName });
    if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }
    try {
      const data = await postLink("/api/link/join", { phoneId: phone.phoneId, phoneName });
      if (data.phase === "paired") {
        showGate("Ce téléphone est déjà lié. Sur le PC, acceptez la reconnexion.");
        hideJoinForm();
        return;
      }
      showGate("En attente de " + (data.deviceName || "ce PC") + ". Acceptez la demande sur le PC.");
      hideJoinForm();
    } catch (e) {
      toast(e.message, "error");
    }
  });

  const here = await helloHere();
  if (here?.mismatch) {
    showGate("Ce PC n’est plus celui qui a été lié. Vérifiez l’empreinte avant de continuer.");
    return;
  }
  if (!here) {
    showGate("Ouvrez l’adresse affichée sur le PC, sur ce même Wi-Fi.");
    document.getElementById("btnRetryDiscover").hidden = false;
    document.getElementById("btnRetryDiscover").onclick = () => location.reload();
    return;
  }

  if (decide === "accept") {
    try {
      await acceptInvite();
    } catch (_) {
      /* la fenêtre reste, le sondage reprend */
    }
  } else if (decide === "refuse") {
    await rejectInvite();
  }

  if (isStandalone() && typeof Notification !== "undefined" && Notification.permission === "granted") {
    subscribePush().catch((e) => {
      toast(e.message || "Le téléphone n'a pas pu s'enregistrer pour les notifications.", "error");
    });
  }

  startPoll();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      pollLink();
      if (state.ready) startPresence();
      return;
    }
    if (!state.ready) return;
    if (presenceTimer) {
      clearInterval(presenceTimer);
      presenceTimer = 0;
    }
    reportPhonePresence(false);
  });
  window.addEventListener("pagehide", () => {
    if (!state.ready) return;
    reportPhonePresence(false);
  });
}

init();
