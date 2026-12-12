/**
 * DropPhone — page PC : upload, texte, liste, confirmation du téléphone.
 */

const state = {
  items: [],
  knownIds: new Set(),
  sse: null,
  askMode: null,
  phoneUrl: "",
};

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
      btnDl.textContent = "Télécharger";
      btnDl.addEventListener("click", () => {
        window.location.href = "/api/download/" + encodeURIComponent(item.id);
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
        toast("Élément supprimé", "ok");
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
      toast("Nouvel élément : " + item.name, "ok");
      setTimeout(() => card.classList.remove("new"), 2500);
    }
  }
  if (arrived.length) noteArrival(arrived.length === 1 ? arrived[0] : arrived.length + " éléments");
  state.knownIds = nextKnown;
}

function noteArrival(body) {
  if (!document.hidden) return;
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    new Notification("DropPhone", { body, tag: "dropphone-item" });
  } catch (_) {
    /* ignore */
  }
}

function uploadFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  const progressList = document.getElementById("progressList");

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
    xhr.setRequestHeader("X-DropPhone-From", "pc");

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

async function sendText(text) {
  const value = (text || "").trim();
  if (!value) {
    toast("Texte vide", "error");
    return;
  }
  try {
    await api("/api/text", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-DropPhone-From": "pc" },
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
  // Cookie httpOnly suffit pour EventSource (même origine)
  const es = new EventSource("/api/events?side=pc");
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
    setTimeout(connectSse, 2000);
  };
}

function hideAsk() {
  document.getElementById("ask").hidden = true;
}

function showAsk({ mode, title, text, yes, no, onYes, onNo }) {
  if (state.askMode === mode) return;
  state.askMode = mode;
  document.getElementById("askTitle").textContent = title;
  document.getElementById("askText").textContent = text;
  const btnYes = document.getElementById("askYes");
  const btnNo = document.getElementById("askNo");
  btnYes.textContent = yes;
  btnNo.textContent = no;
  btnYes.onclick = async () => {
    hideAsk();
    state.askMode = "busy";
    try {
      await onYes();
    } catch (e) {
      toast(e.message, "error");
    }
    state.askMode = "dismissed";
    refreshLink();
  };
  btnNo.onclick = async () => {
    hideAsk();
    state.askMode = "busy";
    try {
      await onNo();
    } catch (e) {
      toast(e.message, "error");
    }
    state.askMode = "dismissed";
    refreshLink();
  };
  document.getElementById("ask").hidden = false;
}

function renderPhone(info, link) {
  const phone = link?.phone || info.phone;
  const stateEl = document.getElementById("phoneState");
  const forget = document.getElementById("btnForget");
  if (link?.invite) {
    stateEl.textContent = "En attente de " + link.invite.phoneName + ". Ouvrez DropPhone sur le téléphone s’il est fermé.";
  } else if (phone) {
    stateEl.textContent = phone.name + " est lié à ce PC.";
  } else {
    stateEl.textContent = "Aucun téléphone lié. Ouvrez l’adresse ci-dessous sur le téléphone, une fois.";
  }
  forget.hidden = !phone;
}

async function refreshLink() {
  let link;
  try {
    link = await api("/api/link");
  } catch (_) {
    return;
  }
  renderPhone(state.info || {}, link);
  if (link.pending) {
    showAsk({
      mode: "join",
      title: link.pending.phoneName + " veut se connecter",
      text: "Acceptez seulement si c’est votre téléphone.",
      yes: "Accepter",
      no: "Refuser",
      onYes: () => api("/api/link/answer", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ accept: true }) }),
      onNo: () => api("/api/link/answer", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ accept: false }) }),
    });
    return;
  }
  if (link.phone && !state.askMode) {
    showAsk({
      mode: "reconnect",
      title: "Reconnecter " + link.phone.name + " ?",
      text: "Une demande s’affiche sur le téléphone. Sans oui de sa part, il ne se connecte pas.",
      yes: "Oui",
      no: "Non",
      onYes: async () => {
        const sent = await api("/api/link/invite", { method: "POST" });
        if (sent.notified) toast("Demande envoyée au téléphone", "ok");
        else toast("Ouvrez l'icône DropPhone une fois sur le téléphone, puis réessayez.", "error");
      },
      onNo: async () => {},
    });
  }
}

async function bootstrapAuth() {
  await api("/api/auth/desktop", { method: "POST" });
  return api("/api/info");
}

async function init() {
  registerServiceWorker();
  setupInstallPrompt("btnInstall");
  document.body.addEventListener(
    "pointerdown",
    () => {
      if (typeof Notification !== "undefined" && Notification.permission === "default") {
        Notification.requestPermission().catch(() => {});
      }
    },
    { once: true }
  );

  let info;
  try {
    info = await bootstrapAuth();
  } catch (e) {
    document.getElementById("phoneState").textContent = e.message;
    document.getElementById("deviceName").textContent = "—";
    document.getElementById("phoneUrl").textContent = "—";
    document.getElementById("fingerprintValue").textContent = "—";
    toast(e.message, "error");
    return;
  }

  state.info = info;
  state.phoneUrl = info.phoneUrl;
  document.getElementById("deviceName").textContent = info.deviceName;
  document.getElementById("phoneUrl").textContent = info.phoneUrl;
  document.getElementById("fingerprintValue").textContent = info.fingerprint || "—";
  renderPhone(info, { phone: info.phone });

  document.getElementById("btnCopyUrl").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(info.phoneUrl);
      toast("Adresse copiée", "ok");
    } catch (_) {
      toast("Copie impossible", "error");
    }
  });

  document.getElementById("btnCopyFp").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(info.fingerprint || "");
      toast("Empreinte copiée", "ok");
    } catch (_) {
      toast("Copie impossible", "error");
    }
  });

  document.getElementById("btnForget").addEventListener("click", async () => {
    if (!confirm("Oublier ce téléphone ? Il faudra le lier à nouveau.")) return;
    try {
      await api("/api/link/forget", { method: "POST" });
      state.askMode = "dismissed";
      hideAsk();
      toast("Téléphone oublié", "ok");
      refreshLink();
    } catch (e) {
      toast(e.message, "error");
    }
  });

  refreshLink();
  setInterval(refreshLink, 1500);

  const dropzone = document.getElementById("dropzone");
  const fileInput = document.getElementById("fileInput");

  document.getElementById("btnChooseFiles").addEventListener("click", (e) => {
    e.stopPropagation();
    fileInput.click();
  });
  dropzone.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    uploadFiles(fileInput.files);
    fileInput.value = "";
  });

  ["dragenter", "dragover"].forEach((ev) => {
    dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropzone.classList.add("dragover");
    });
  });
  ["dragleave", "drop"].forEach((ev) => {
    dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropzone.classList.remove("dragover");
    });
  });
  dropzone.addEventListener("drop", (e) => {
    uploadFiles(e.dataTransfer.files);
  });

  document.getElementById("btnSendText").addEventListener("click", () => {
    sendText(document.getElementById("textInput").value);
  });

  document.getElementById("btnSendClipboard").addEventListener("click", async () => {
    try {
      const text = await navigator.clipboard.readText();
      await sendText(text);
    } catch (_) {
      toast("Impossible de lire le presse-papiers", "error");
    }
  });

  document.getElementById("btnClearAll").addEventListener("click", async () => {
    if (!confirm("Supprimer tous les éléments ?")) return;
    try {
      await api("/api/items", { method: "DELETE" });
      toast("Tout a été supprimé", "ok");
    } catch (e) {
      toast(e.message, "error");
    }
  });

  connectSse();
}

init();
