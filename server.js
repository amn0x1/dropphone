#!/usr/bin/env node
/**
 * DropPhone — partage local PC ↔ téléphone (même Wi-Fi).
 * HTTPS (CA locale), session cookie HttpOnly, fichiers chiffrés au repos.
 */

const crypto = require("crypto");
const { execFile, execFileSync } = require("child_process");
const fs = require("fs");
const { pipeline } = require("stream/promises");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");

const express = require("express");
const multer = require("multer");
const forge = require("node-forge");
const webpush = require("web-push");

const PORT = 47823;
const HTTP_REDIRECT_PORT = 47824;
const MAX_FILE_SIZE = 2 * 1024 * 1024 * 1024; // 2 Go
const MAX_TOTAL_BYTES = 8 * 1024 * 1024 * 1024; // 8 Go en attente
const MAX_TEXT_BYTES = 256 * 1024;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 h
const LINK_TTL_MS = 3 * 60 * 1000;
const COOKIE_NAME = "__Host-dp_sid";

const ROOT = __dirname;
const SHARED_DIR = path.join(ROOT, "shared");
const PUBLIC_DIR = path.join(ROOT, "public");
const CERTS_DIR = path.join(ROOT, "certs");
const DATA_DIR = path.join(ROOT, "data");
const ITEMS_FILE = path.join(DATA_DIR, "items.json");

/** Métadonnées, rechargées depuis data/items.json */
const items = new Map();
/** Sessions sid → { createdAt } */
const sessions = new Map();
/** Clients SSE */
const sseClients = new Set();
let phoneInFrontUntil = 0;

function phoneIsInFront() {
  return Date.now() < phoneInFrontUntil;
}

/** Demande de lien en cours : join (téléphone) ou reconnect (PC). */
let link = null;
/** Vrai seulement après un oui du téléphone pour cette session du PC. Un cookie restant ne suffit pas. */
let phoneAccepted = false;
/** Accord du PC en attente que le téléphone le récupère. phoneId → { phoneName, expiresAt } */
const grants = new Map();

for (const dir of [SHARED_DIR, CERTS_DIR, DATA_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

/** Identité persistante (reconnect sans QR) */
function loadIdentity() {
  const file = path.join(DATA_DIR, "identity.json");
  if (fs.existsSync(file)) {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (data.deviceId && data.pairingKey) return data;
    } catch (_) {
      /* ignore */
    }
  }
  const identity = {
    deviceId: crypto.randomUUID(),
    pairingKey: crypto.randomBytes(32).toString("hex"),
  };
  fs.writeFileSync(file, JSON.stringify(identity, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch (_) {
    /* Windows ignore souvent chmod */
  }
  return identity;
}

const identity = loadIdentity();
try {
  fs.chmodSync(path.join(DATA_DIR, "identity.json"), 0o600);
} catch (_) {
  /* ignore */
}

/** Clé disque dérivée de la clé d'appairage. `shared/` seul ne suffit pas à lire un fichier. */
const fileKey = crypto.scryptSync(identity.pairingKey, "dropphone-at-rest-v1", 32);

function loadPeer() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "peers.json"), "utf8"));
    if (data && /^[a-f0-9]{32}$/.test(data.phoneId) && typeof data.phoneName === "string") return data;
  } catch (_) {
    /* pas encore de téléphone */
  }
  return null;
}

function savePeer(peer) {
  const file = path.join(DATA_DIR, "peers.json");
  fs.writeFileSync(file, JSON.stringify(peer, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch (_) {
    /* ignore */
  }
}

function forgetPeer() {
  fs.unlink(path.join(DATA_DIR, "peers.json"), () => {});
  fs.unlink(path.join(DATA_DIR, "push.json"), () => {});
  fs.unlink(path.join(DATA_DIR, "share.json"), () => {});
}

function loadVapid() {
  const file = path.join(DATA_DIR, "vapid.json");
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof data.publicKey === "string" && typeof data.privateKey === "string") return data;
  } catch (_) {
    /* première génération */
  }
  const keys = webpush.generateVAPIDKeys();
  fs.writeFileSync(file, JSON.stringify(keys), { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch (_) {
    /* ignore */
  }
  return keys;
}

const vapid = loadVapid();
webpush.setVapidDetails("mailto:dropphone@example.com", vapid.publicKey, vapid.privateKey);

function loadPush() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "push.json"), "utf8"));
    if (data && /^[a-f0-9]{32}$/.test(data.phoneId) && data.subscription) return data;
  } catch (_) {
    /* pas d'abonnement */
  }
  return null;
}

function savePush(phoneId, subscription) {
  const file = path.join(DATA_DIR, "push.json");
  fs.writeFileSync(file, JSON.stringify({ phoneId, subscription }), { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch (_) {
    /* ignore */
  }
}

function validPushSubscription(sub) {
  if (!sub || typeof sub !== "object") return false;
  if (typeof sub.endpoint !== "string" || sub.endpoint.length > 2000) return false;
  let url;
  try {
    url = new URL(sub.endpoint);
  } catch (_) {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const p256dh = sub.keys && sub.keys.p256dh;
  const auth = sub.keys && sub.keys.auth;
  if (typeof p256dh !== "string" || typeof auth !== "string") return false;
  if (p256dh.length > 200 || auth.length > 200) return false;
  return true;
}

function pushToPhone(title, body) {
  if (require.main !== module) return false;
  const peer = loadPeer();
  const saved = loadPush();
  if (!peer || !saved || !safeEqual(saved.phoneId, peer.phoneId)) return false;
  const payload = JSON.stringify({
    web_push: 8030,
    notification: {
      title,
      lang: "fr",
      dir: "ltr",
      body,
      navigate: publicUrls(getLocalIp()).phoneUrl,
      silent: false,
    },
  });
  webpush.sendNotification(saved.subscription, payload, { TTL: 180, urgency: "high" }).then(() => {
    console.log("  Notifications : envoyée.");
  }).catch((err) => {
    const code = err && err.statusCode ? err.statusCode : "";
    let reason = "";
    try {
      const parsed = JSON.parse(err.body || "");
      if (parsed && typeof parsed.reason === "string") reason = " " + parsed.reason.slice(0, 40);
    } catch (_) {
      /* ignore */
    }
    console.log("  Notifications : échec" + (code ? " " + code : "") + reason + ".");
    if (err && (err.statusCode === 404 || err.statusCode === 410)) {
      fs.unlink(path.join(DATA_DIR, "push.json"), () => {});
    }
  });
  return true;
}

function notifyPhone() {
  const sent = pushToPhone(os.hostname() + " veut se connecter", "Accepter ou refuser la connexion.");
  if (!sent) {
    console.log("  Notifications : le téléphone n'est pas enregistré. Ouvrez l'icône DropPhone une fois, puis réessayez.");
  }
  return sent;
}

function notifyPc(body) {
  if (require.main !== module || process.platform !== "win32") return;
  const script = [
    "$t = $env:DP_TOAST_TITLE",
    "$b = $env:DP_TOAST_BODY",
    "$xml = \"<toast><visual><binding template='ToastGeneric'><text>$([System.Security.SecurityElement]::Escape($t))</text><text>$([System.Security.SecurityElement]::Escape($b))</text></binding></visual></toast>\"",
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
    "$doc = New-Object Windows.Data.Xml.Dom.XmlDocument",
    "$doc.LoadXml($xml)",
    "$toast = [Windows.UI.Notifications.ToastNotification]::new($doc)",
    "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show($toast)",
  ].join("; ");
  execFile(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      windowsHide: true,
      env: {
        ...process.env,
        DP_TOAST_TITLE: "DropPhone",
        DP_TOAST_BODY: String(body || "Nouveau").slice(0, 120),
      },
    },
    () => {}
  );
}

function cleanPhoneName(name) {
  const cleaned = String(name || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 40);
  return cleaned || "Téléphone";
}

function normalizeIp(ip) {
  if (!ip) return "";
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}

function isDesktop(req) {
  const ip = normalizeIp(req.socket?.remoteAddress);
  if (ip === "127.0.0.1" || ip === "::1") return true;
  return getLocalIps().includes(ip);
}

function expireLink() {
  const now = Date.now();
  if (link && now >= link.expiresAt) link = null;
  for (const [id, grant] of grants) {
    if (now >= grant.expiresAt) grants.delete(id);
  }
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

const authFailures = new Map();
const shareHits = new Map();

function clientIp(req) {
  return req.socket?.remoteAddress || "local";
}

function authBlocked(req) {
  const now = Date.now();
  const arr = (authFailures.get(clientIp(req)) || []).filter((t) => now - t < 10 * 60 * 1000);
  return arr.length >= 8;
}

function noteAuthFailure(req) {
  const ip = clientIp(req);
  const now = Date.now();
  const arr = (authFailures.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  arr.push(now);
  authFailures.set(ip, arr);
}

function shareLimited(req) {
  const now = Date.now();
  const ip = clientIp(req);
  const arr = (shareHits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  if (arr.length >= 60) return true;
  arr.push(now);
  shareHits.set(ip, arr);
  return false;
}

function loadShareToken() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "share.json"), "utf8"));
    if (data && /^[a-f0-9]{64}$/.test(data.hash)) return data;
  } catch (_) {
    /* pas de clé */
  }
  return null;
}

function saveShareToken(hash) {
  const file = path.join(DATA_DIR, "share.json");
  fs.writeFileSync(file, JSON.stringify({ hash, createdAt: new Date().toISOString() }), { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch (_) {
    /* ignore */
  }
}

function shareTokenFromRequest(req) {
  const header = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
  const match = /^Bearer ([a-f0-9]{64})$/.exec(header);
  return match ? match[1] : "";
}

function shareTokenMatches(token) {
  const saved = loadShareToken();
  if (!saved || !/^[a-f0-9]{64}$/.test(token)) return false;
  const got = crypto.createHash("sha256").update(token).digest();
  const want = Buffer.from(saved.hash, "hex");
  if (got.length !== want.length) return false;
  return crypto.timingSafeEqual(got, want);
}

async function keepUpload(file) {
  if (heldBytes() + file.size > MAX_TOTAL_BYTES) {
    fs.unlink(file.path, () => {});
    const err = new Error("Trop de fichiers en attente.");
    err.status = 413;
    throw err;
  }
  const id = crypto.randomUUID();
  const storedName = crypto.randomBytes(16).toString("hex");
  const encPath = path.join(SHARED_DIR, storedName);
  try {
    await encryptFile(file.path, encPath);
  } catch (_) {
    fs.unlink(file.path, () => {});
    fs.unlink(encPath, () => {});
    const err = new Error("Chiffrement impossible.");
    err.status = 500;
    throw err;
  }
  const item = {
    id,
    type: "file",
    name: safeDownloadName(file.originalname),
    size: file.size,
    storedName,
    createdAt: new Date().toISOString(),
  };
  items.set(id, item);
  return item;
}

function safeDownloadName(name) {
  const base = path.basename(String(name || "fichier")).replace(/[\u0000-\u001f"]/g, "");
  return base.slice(0, 180) || "fichier";
}

function resolveShared(storedName) {
  if (typeof storedName !== "string" || !/^[a-f0-9]{32}$/.test(storedName)) return null;
  const root = path.resolve(SHARED_DIR);
  const filePath = path.resolve(root, storedName);
  if (filePath !== path.join(root, storedName)) return null;
  return filePath;
}

async function encryptFile(src, dest) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", fileKey, iv);
  const temp = dest + ".part";
  await pipeline(fs.createReadStream(src), cipher, fs.createWriteStream(temp));
  const tag = cipher.getAuthTag();
  async function* framed() {
    yield iv;
    for await (const chunk of fs.createReadStream(temp)) yield chunk;
    yield tag;
  }
  await pipeline(framed(), fs.createWriteStream(dest));
  await fs.promises.unlink(temp).catch(() => {});
  await fs.promises.unlink(src).catch(() => {});
}

function decryptToResponse(filePath, res) {
  const stat = fs.statSync(filePath);
  if (stat.size < 28) {
    res.status(500).json({ error: "Fichier illisible." });
    return;
  }
  const fh = fs.openSync(filePath, "r");
  const iv = Buffer.alloc(12);
  const tag = Buffer.alloc(16);
  fs.readSync(fh, iv, 0, 12, 0);
  fs.readSync(fh, tag, 0, 16, stat.size - 16);
  fs.closeSync(fh);
  const decipher = crypto.createDecipheriv("aes-256-gcm", fileKey, iv);
  decipher.setAuthTag(tag);
  const stream = fs.createReadStream(filePath, { start: 12, end: stat.size - 17 });
  const fail = () => {
    if (!res.headersSent) res.status(500);
    res.end();
  };
  stream.on("error", fail);
  decipher.on("error", fail);
  stream.pipe(decipher).pipe(res);
}

function heldBytes() {
  let n = 0;
  for (const item of items.values()) {
    if (item.type === "file") n += item.size || 0;
  }
  return n;
}

function getLocalIps() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === "IPv4" && !net.internal) ips.push(net.address);
    }
  }
  if (!ips.length) ips.push("127.0.0.1");
  return ips;
}

function getLocalIp() {
  return getLocalIps()[0];
}

/**
 * CA locale + certificat serveur (SAN = IPs locales).
 * La CA est stable ; le certificat serveur est régénéré si l'IP change.
 */
function ensureCertificates() {
  const caCertPath = path.join(CERTS_DIR, "ca.pem");
  const caKeyPath = path.join(CERTS_DIR, "ca-key.pem");
  const serverCertPath = path.join(CERTS_DIR, "server.pem");
  const serverKeyPath = path.join(CERTS_DIR, "server-key.pem");
  const metaPath = path.join(CERTS_DIR, "meta.json");

  let caCert;
  let caPrivateKey;

  if (fs.existsSync(caCertPath) && fs.existsSync(caKeyPath)) {
    caCert = forge.pki.certificateFromPem(fs.readFileSync(caCertPath, "utf8"));
    caPrivateKey = forge.pki.privateKeyFromPem(fs.readFileSync(caKeyPath, "utf8"));
  } else {
    const caKeys = forge.pki.rsa.generateKeyPair(2048);
    caPrivateKey = caKeys.privateKey;
    caCert = forge.pki.createCertificate();
    caCert.publicKey = caKeys.publicKey;
    caCert.serialNumber = crypto.randomBytes(8).toString("hex");
    caCert.validity.notBefore = new Date();
    caCert.validity.notAfter = new Date();
    caCert.validity.notAfter.setFullYear(caCert.validity.notBefore.getFullYear() + 5);
    const caAttrs = [
      { name: "commonName", value: "DropPhone Local CA" },
      { name: "organizationName", value: "DropPhone" },
    ];
    caCert.setSubject(caAttrs);
    caCert.setIssuer(caAttrs);
    caCert.setExtensions([
      { name: "basicConstraints", cA: true },
      { name: "keyUsage", keyCertSign: true, digitalSignature: true, cRLSign: true },
      { name: "subjectKeyIdentifier" },
    ]);
    caCert.sign(caPrivateKey, forge.md.sha256.create());
    fs.writeFileSync(caCertPath, forge.pki.certificateToPem(caCert), { mode: 0o644 });
    fs.writeFileSync(caKeyPath, forge.pki.privateKeyToPem(caPrivateKey), { mode: 0o600 });
    try {
      fs.chmodSync(caKeyPath, 0o600);
    } catch (_) {
      /* ignore */
    }
  }

  for (const keyFile of [caKeyPath, serverKeyPath]) {
    if (fs.existsSync(keyFile)) {
      try {
        fs.chmodSync(keyFile, 0o600);
      } catch (_) {
        /* Windows ignore souvent chmod */
      }
    }
  }

  const ips = getLocalIps();
  let needServer = true;
  if (fs.existsSync(serverCertPath) && fs.existsSync(serverKeyPath) && fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      const same =
        Array.isArray(meta.ips) &&
        meta.ips.length === ips.length &&
        meta.ips.every((ip) => ips.includes(ip));
      if (same) needServer = false;
    } catch (_) {
      needServer = true;
    }
  }

  if (needServer) {
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = crypto.randomBytes(8).toString("hex");
    cert.validity.notBefore = new Date();
    cert.validity.notAfter = new Date();
    cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + 2);
    const attrs = [
      { name: "commonName", value: "DropPhone" },
      { name: "organizationName", value: "DropPhone" },
    ];
    cert.setSubject(attrs);
    cert.setIssuer(caCert.subject.attributes);
    const altNames = [
      { type: 2, value: "localhost" },
      { type: 7, ip: "127.0.0.1" },
      ...ips.map((ip) => ({ type: 7, ip })),
    ];
    cert.setExtensions([
      { name: "basicConstraints", cA: false },
      {
        name: "keyUsage",
        digitalSignature: true,
        keyEncipherment: true,
      },
      { name: "extKeyUsage", serverAuth: true },
      { name: "subjectAltName", altNames },
      { name: "subjectKeyIdentifier" },
    ]);
    cert.sign(caPrivateKey, forge.md.sha256.create());
    fs.writeFileSync(serverCertPath, forge.pki.certificateToPem(cert), { mode: 0o644 });
    fs.writeFileSync(serverKeyPath, forge.pki.privateKeyToPem(keys.privateKey), { mode: 0o600 });
    try {
      fs.chmodSync(serverKeyPath, 0o600);
    } catch (_) {
      /* ignore */
    }
    fs.writeFileSync(metaPath, JSON.stringify({ ips }, null, 2));
  }

  const serverPem = fs.readFileSync(serverCertPath, "utf8");
  const fingerprint = forge.md.sha256
    .create()
    .update(forge.asn1.toDer(forge.pki.certificateToAsn1(forge.pki.certificateFromPem(serverPem))).getBytes())
    .digest()
    .toHex()
    .match(/.{2}/g)
    .join(":")
    .toUpperCase();

  const caFingerprint = forge.md.sha256
    .create()
    .update(forge.asn1.toDer(forge.pki.certificateToAsn1(caCert)).getBytes())
    .digest()
    .toHex()
    .match(/.{2}/g)
    .join(":")
    .toUpperCase();

  fs.writeFileSync(
    path.join(CERTS_DIR, "fingerprint.txt"),
    `CA SHA-256: ${caFingerprint}\nServer SHA-256: ${fingerprint}\n`
  );

  return {
    key: fs.readFileSync(serverKeyPath),
    cert: Buffer.concat([fs.readFileSync(serverCertPath), Buffer.from("\n"), fs.readFileSync(caCertPath)]),
    ca: fs.readFileSync(caCertPath),
    fingerprint,
    caFingerprint,
    caPath: caCertPath,
  };
}

/** Chrome et Edge font confiance au magasin de l'utilisateur Windows. Une fois suffit. */
function trustLocalCa(caCertPath) {
  if (process.platform !== "win32") return "skip";
  const script = [
    "$pem = [IO.File]::ReadAllText($env:DROPPHONE_CA)",
    "$b64 = ($pem -replace '-----BEGIN CERTIFICATE-----','' -replace '-----END CERTIFICATE-----','' -replace '\\s','')",
    "$cert = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new([Convert]::FromBase64String($b64))",
    "$store = [System.Security.Cryptography.X509Certificates.X509Store]::new('Root','CurrentUser')",
    "$store.Open('ReadWrite')",
    "$have = $false",
    "foreach ($c in $store.Certificates) { if ($c.Thumbprint -eq $cert.Thumbprint) { $have = $true } }",
    "if (-not $have) { $store.Add($cert); 'added' } else { 'present' }",
    "$store.Close()",
  ].join("; ");
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      timeout: 20000,
      windowsHide: true,
      env: { ...process.env, DROPPHONE_CA: caCertPath },
    });
    return out.includes("added") ? "added" : "present";
  } catch (_) {
    return "failed";
  }
}

const tls = ensureCertificates();

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function createSession() {
  const sid = crypto.randomBytes(24).toString("hex");
  sessions.set(sid, { createdAt: Date.now() });
  return sid;
}

function setSessionCookie(res, sid) {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=${encodeURIComponent(sid)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`
  );
}

function clearSessionCookie(res) {
  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`
  );
}

function isValidSession(sid) {
  if (!sid) return false;
  const s = sessions.get(sid);
  if (!s) return false;
  if (Date.now() - s.createdAt > SESSION_TTL_MS) {
    sessions.delete(sid);
    return false;
  }
  return true;
}

/** Session cookie uniquement. Le jeton QR et la clé d'appairage ne sont pas des clés d'API. */
function getAuth(req) {
  const cookies = parseCookies(req);
  if (isValidSession(cookies[COOKIE_NAME])) return { ok: true, via: "cookie" };
  return { ok: false };
}

function requireAuth(req, res, next) {
  const auth = getAuth(req);
  if (!auth.ok) {
    return res.status(403).json({ error: "Accès refusé : authentification manquante ou invalide." });
  }
  req.dropAuth = auth;
  next();
}

function securityHeaders(_req, res, next) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'self' https:",
      "manifest-src 'self'",
      "worker-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; ")
  );
  next();
}

function saveItems() {
  const data = [...items.values()].map((item) => ({
    id: item.id,
    type: item.type,
    name: item.name,
    size: item.size,
    storedName: item.type === "file" ? item.storedName : undefined,
    text: item.type === "text" ? item.text : undefined,
    createdAt: item.createdAt,
  }));
  fs.writeFileSync(ITEMS_FILE, JSON.stringify(data), { mode: 0o600 });
  try {
    fs.chmodSync(ITEMS_FILE, 0o600);
  } catch (_) {
    /* ignore */
  }
}

function loadItems() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(ITEMS_FILE, "utf8"));
  } catch (_) {
    return;
  }
  if (!Array.isArray(raw)) return;
  items.clear();
  for (const item of raw) {
    if (!item || typeof item.id !== "string" || item.id.length > 80) continue;
    const createdAt = typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString();
    if (item.type === "file") {
      if (typeof item.storedName !== "string" || !/^[a-f0-9]{32}$/.test(item.storedName)) continue;
      const filePath = resolveShared(item.storedName);
      if (!filePath || !fs.existsSync(filePath)) continue;
      items.set(item.id, {
        id: item.id,
        type: "file",
        name: safeDownloadName(item.name),
        size: Number(item.size) || 0,
        storedName: item.storedName,
        createdAt,
      });
    } else if (item.type === "text" && typeof item.text === "string") {
      if (Buffer.byteLength(item.text, "utf8") > MAX_TEXT_BYTES) continue;
      items.set(item.id, {
        id: item.id,
        type: "text",
        name: String(item.name || "Texte").slice(0, 80),
        size: Number(item.size) || Buffer.byteLength(item.text, "utf8"),
        text: item.text,
        createdAt,
      });
    }
  }
}

function cleanOldItems() {
  try {
    const known = new Set(
      [...items.values()].filter((i) => i.type === "file").map((i) => i.storedName)
    );
    for (const name of fs.readdirSync(SHARED_DIR)) {
      if (name === ".gitkeep" || name.endsWith(".part")) continue;
      if (!known.has(name)) {
        try {
          fs.unlinkSync(path.join(SHARED_DIR, name));
        } catch (_) {
          /* ignore */
        }
      }
    }
  } catch (_) {
    /* ignore */
  }
  saveItems();
}

function broadcastItems() {
  saveItems();
  const payload = JSON.stringify(listItems());
  const data = `event: items\ndata: ${payload}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(data);
    } catch (_) {
      sseClients.delete(client);
    }
  }
}

function senderSide(req) {
  return req.get("X-DropPhone-From") === "phone" ? "phone" : "pc";
}

function sideConnected(side) {
  for (const client of sseClients) {
    if (client.dropphoneSide === side) return true;
  }
  return false;
}

function arrivalBody(list) {
  if (!list.length) return "";
  if (list.length === 1) return list[0].name || "Nouveau";
  return list.length + " éléments";
}

function announceArrival(from, list) {
  const body = arrivalBody(list);
  if (!body) return;
  if (from === "phone") {
    if (!sideConnected("pc")) notifyPc(body);
    return;
  }
  if (!phoneIsInFront()) pushToPhone("DropPhone", body);
}

function listItems() {
  return [...items.values()]
    .map(({ id, type, name, size, text, createdAt }) => ({
      id,
      type,
      name,
      size,
      text: type === "text" ? text : undefined,
      createdAt,
    }))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

function publicUrls(ip) {
  const base = `https://${ip}:${PORT}`;
  return {
    pcUrl: `${base}/`,
    phoneUrl: `${base}/phone`,
    origin: base,
  };
}

function pairingPayload() {
  const ip = getLocalIp();
  return {
    deviceId: identity.deviceId,
    pairingKey: identity.pairingKey,
    deviceName: os.hostname(),
    localIp: ip,
    port: PORT,
    fingerprint: tls.fingerprint,
    caFingerprint: tls.caFingerprint,
    origin: `https://${ip}:${PORT}`,
  };
}

const app = express();
app.disable("x-powered-by");
app.use(securityHeaders);
app.use(express.json({ limit: "2mb" }));

/** Découverte publique (sans secret) */
app.get("/api/hello", (_req, res) => {
  res.json({
    app: "dropphone",
    deviceId: identity.deviceId,
    deviceName: os.hostname(),
    fingerprint: tls.fingerprint,
    port: PORT,
    vapidPublicKey: vapid.publicKey,
  });
});

/** Le navigateur du PC est sur cette machine. Le téléphone ne l'est pas. */
app.post("/api/auth/desktop", (req, res) => {
  if (!isDesktop(req)) {
    return res.status(403).json({ error: "Ouvrez DropPhone sur le PC, pas depuis le téléphone." });
  }
  setSessionCookie(res, createSession());
  res.json({ ok: true });
});

app.post("/api/link/join", (req, res) => {
  if (authBlocked(req)) {
    return res.status(429).json({ error: "Trop de tentatives. Réessayez dans quelques minutes." });
  }
  const phoneId = typeof req.body?.phoneId === "string" ? req.body.phoneId : "";
  if (!/^[a-f0-9]{32}$/.test(phoneId)) {
    return res.status(400).json({ error: "Identifiant de téléphone invalide." });
  }
  const peer = loadPeer();
  if (peer && !safeEqual(phoneId, peer.phoneId)) {
    return res.status(409).json({ error: "Un autre téléphone est déjà lié à ce PC." });
  }
  if (peer) {
    return res.json({ phase: "paired", deviceName: os.hostname(), phoneName: peer.phoneName });
  }
  expireLink();
  link = {
    kind: "join",
    phoneId,
    phoneName: cleanPhoneName(req.body?.phoneName),
    expiresAt: Date.now() + LINK_TTL_MS,
  };
  res.json({ phase: "waiting-pc", deviceName: os.hostname() });
});

app.post("/api/link/status", (req, res) => {
  expireLink();
  const phoneId = typeof req.body?.phoneId === "string" ? req.body.phoneId : "";
  const pairingKey = typeof req.body?.pairingKey === "string" ? req.body.pairingKey : "";
  const grant = grants.get(phoneId);
  if (grant && safeEqual(phoneId, grant.phoneId)) {
    grants.delete(phoneId);
    phoneAccepted = true;
    savePeer({ phoneId, phoneName: grant.phoneName, linkedAt: new Date().toISOString() });
    setSessionCookie(res, createSession());
    return res.json({ phase: "granted", ...pairingPayload(), sessionEstablished: true });
  }
  if (link && link.kind === "join" && safeEqual(phoneId, link.phoneId)) {
    return res.json({ phase: "waiting-pc", deviceName: os.hostname() });
  }
  const peer = loadPeer();
  if (
    link &&
    link.kind === "reconnect" &&
    peer &&
    pairingKey &&
    safeEqual(pairingKey, identity.pairingKey) &&
    safeEqual(phoneId, peer.phoneId)
  ) {
    return res.json({
      phase: "ask",
      deviceName: os.hostname(),
      expiresAt: new Date(link.expiresAt).toISOString(),
    });
  }
  if (
    phoneAccepted &&
    peer &&
    pairingKey &&
    safeEqual(pairingKey, identity.pairingKey) &&
    safeEqual(phoneId, peer.phoneId)
  ) {
    return res.json({ phase: "linked", deviceName: os.hostname() });
  }
  res.json({ phase: "idle", deviceName: os.hostname(), phoneName: peer && safeEqual(phoneId, peer.phoneId) ? peer.phoneName : "" });
});

app.post("/api/link/accept", (req, res) => {
  if (authBlocked(req)) {
    return res.status(429).json({ error: "Trop de tentatives. Réessayez dans quelques minutes." });
  }
  expireLink();
  const phoneId = typeof req.body?.phoneId === "string" ? req.body.phoneId : "";
  const pairingKey = typeof req.body?.pairingKey === "string" ? req.body.pairingKey : "";
  const peer = loadPeer();
  if (!pairingKey || !safeEqual(pairingKey, identity.pairingKey) || !peer || !safeEqual(phoneId, peer.phoneId)) {
    noteAuthFailure(req);
    return res.status(403).json({ error: "Téléphone non reconnu." });
  }
  if (!link || link.kind !== "reconnect") {
    return res.status(410).json({ error: "Aucune demande du PC." });
  }
  phoneAccepted = true;
  link = null;
  setSessionCookie(res, createSession());
  res.json({ ok: true, ...pairingPayload(), sessionEstablished: true });
});

app.post("/api/link/reject", (req, res) => {
  expireLink();
  const phoneId = typeof req.body?.phoneId === "string" ? req.body.phoneId : "";
  const pairingKey = typeof req.body?.pairingKey === "string" ? req.body.pairingKey : "";
  const peer = loadPeer();
  if (!pairingKey || !safeEqual(pairingKey, identity.pairingKey) || !peer || !safeEqual(phoneId, peer.phoneId)) {
    noteAuthFailure(req);
    return res.status(403).json({ error: "Téléphone non reconnu." });
  }
  phoneAccepted = false;
  if (link && link.kind === "reconnect") link = null;
  res.json({ ok: true });
});

app.post("/api/push/subscribe", (req, res) => {
  const phoneId = typeof req.body?.phoneId === "string" ? req.body.phoneId : "";
  const pairingKey = typeof req.body?.pairingKey === "string" ? req.body.pairingKey : "";
  if (!/^[a-f0-9]{32}$/.test(phoneId) || !validPushSubscription(req.body?.subscription)) {
    return res.status(400).json({ error: "Abonnement invalide." });
  }
  const peer = loadPeer();
  if (peer && (!safeEqual(phoneId, peer.phoneId) || !pairingKey || !safeEqual(pairingKey, identity.pairingKey))) {
    noteAuthFailure(req);
    return res.status(403).json({ error: "Téléphone non reconnu." });
  }
  const existing = loadPush();
  if (!peer && existing && !safeEqual(existing.phoneId, phoneId)) {
    return res.status(409).json({ error: "Un autre téléphone est déjà enregistré." });
  }
  savePush(phoneId, {
    endpoint: req.body.subscription.endpoint,
    expirationTime: req.body.subscription.expirationTime || null,
    keys: {
      p256dh: req.body.subscription.keys.p256dh,
      auth: req.body.subscription.keys.auth,
    },
  });
  let host = "";
  try {
    host = new URL(req.body.subscription.endpoint).host;
  } catch (_) {
    /* ignore */
  }
  console.log("  Notifications : téléphone enregistré" + (host ? " (" + host + ")" : "") + ".");
  res.json({ ok: true });
});

/** Ancien échange par jeton : fermé. Le lien passe par une confirmation des deux côtés. */
app.post("/api/auth/session", (req, res) => {
  if (authBlocked(req)) {
    return res.status(429).json({ error: "Trop de tentatives. Réessayez dans quelques minutes." });
  }
  noteAuthFailure(req);
  res.status(403).json({ error: "Accès refusé." });
});

app.post("/api/share", (req, res) => {
  if (shareLimited(req) || !shareTokenMatches(shareTokenFromRequest(req))) {
    return res.status(403).json({ error: "Clé de partage refusée." });
  }
  if (heldBytes() >= MAX_TOTAL_BYTES) {
    return res.status(413).json({ error: "Trop de fichiers en attente. Supprimez-en avant d'en envoyer d'autres." });
  }
  upload.single("file")(req, res, async (err) => {
    if (err) {
      const msg = err.code === "LIMIT_FILE_SIZE" ? "Fichier trop volumineux (max 2 Go)." : err.message || "Erreur d'upload.";
      return res.status(400).json({ error: msg });
    }
    if (!req.file) return res.status(400).json({ error: "Aucun fichier reçu." });
    try {
      const item = await keepUpload(req.file);
      broadcastItems();
      announceArrival("phone", [item]);
      res.status(201).json({ id: item.id, type: item.type, name: item.name, size: item.size, createdAt: item.createdAt });
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message || "Erreur d'upload." });
    }
  });
});

// Routes API suivantes : cookie de session uniquement
app.use("/api", requireAuth);

app.post("/api/presence", (req, res) => {
  if (req.body && req.body.visible === true) phoneInFrontUntil = Date.now() + 8000;
  else phoneInFrontUntil = 0;
  res.json({ ok: true });
});

app.post("/api/share/token", (req, res) => {
  let token = typeof req.body?.token === "string" ? req.body.token : "";
  if (!/^[a-f0-9]{64}$/.test(token)) token = crypto.randomBytes(32).toString("hex");
  saveShareToken(crypto.createHash("sha256").update(token).digest("hex"));
  res.json({ token });
});

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, SHARED_DIR),
  filename: (_req, _file, cb) => cb(null, crypto.randomBytes(16).toString("hex") + ".plain"),
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE, files: 20 },
});

app.get("/api/info", (_req, res) => {
  const ip = getLocalIp();
  const urls = publicUrls(ip);
  const phone = loadPeer();
  res.json({
    deviceName: os.hostname(),
    deviceId: identity.deviceId,
    localIp: ip,
    port: PORT,
    httpRedirectPort: HTTP_REDIRECT_PORT,
    phoneUrl: urls.phoneUrl,
    pcUrl: urls.pcUrl,
    origin: urls.origin,
    fingerprint: tls.fingerprint,
    caFingerprint: tls.caFingerprint,
    caPath: tls.caPath,
    phone: phone ? { name: phone.phoneName } : null,
  });
});

app.get("/api/link", (_req, res) => {
  expireLink();
  const phone = loadPeer();
  res.json({
    phone: phone ? { name: phone.phoneName } : null,
    pending: link && link.kind === "join"
      ? { kind: "join", phoneName: link.phoneName, expiresAt: new Date(link.expiresAt).toISOString() }
      : null,
    invite: link && link.kind === "reconnect"
      ? { kind: "reconnect", phoneName: link.phoneName, expiresAt: new Date(link.expiresAt).toISOString() }
      : null,
  });
});

app.post("/api/link/answer", (req, res) => {
  expireLink();
  if (!link || link.kind !== "join") {
    return res.status(410).json({ error: "Aucune demande." });
  }
  if (req.body?.accept !== true) {
    link = null;
    return res.json({ ok: true, refused: true });
  }
  grants.set(link.phoneId, {
    phoneId: link.phoneId,
    phoneName: link.phoneName,
    expiresAt: Date.now() + 60 * 1000,
  });
  link = null;
  res.json({ ok: true });
});

app.post("/api/link/invite", (_req, res) => {
  const phone = loadPeer();
  if (!phone) return res.status(409).json({ error: "Aucun téléphone lié." });
  phoneAccepted = false;
  link = {
    kind: "reconnect",
    phoneId: phone.phoneId,
    phoneName: phone.phoneName,
    expiresAt: Date.now() + LINK_TTL_MS,
  };
  const notified = notifyPhone();
  res.json({
    ok: true,
    notified,
    phoneName: phone.phoneName,
    expiresAt: new Date(link.expiresAt).toISOString(),
  });
});

app.post("/api/link/forget", (_req, res) => {
  forgetPeer();
  phoneAccepted = false;
  link = null;
  grants.clear();
  res.json({ ok: true });
});

app.get("/api/items", (_req, res) => {
  res.json(listItems());
});

app.post("/api/upload", (req, res) => {
  if (heldBytes() >= MAX_TOTAL_BYTES) {
    return res.status(413).json({ error: "Trop de fichiers en attente. Supprimez-en avant d'en envoyer d'autres." });
  }
  upload.array("files")(req, res, async (err) => {
    if (err) {
      const msg =
        err.code === "LIMIT_FILE_SIZE"
          ? "Fichier trop volumineux (max 2 Go)."
          : err.message || "Erreur d'upload.";
      return res.status(400).json({ error: msg });
    }
    const files = req.files || [];
    if (!files.length) {
      return res.status(400).json({ error: "Aucun fichier reçu." });
    }
    const created = [];
    for (const file of files) {
      try {
        created.push(await keepUpload(file));
      } catch (e) {
        return res.status(e.status || 500).json({ error: e.message || "Erreur d'upload." });
      }
    }
    broadcastItems();
    announceArrival(senderSide(req), created);
    res.status(201).json(
      created.map(({ id, type, name, size, createdAt }) => ({
        id,
        type,
        name,
        size,
        createdAt,
      }))
    );
  });
});

app.post("/api/text", (req, res) => {
  const text = typeof req.body?.text === "string" ? req.body.text : "";
  if (!text.trim()) {
    return res.status(400).json({ error: "Texte vide." });
  }
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
    return res.status(413).json({ error: "Texte trop long." });
  }
  const id = crypto.randomUUID();
  const item = {
    id,
    type: "text",
    name: text.length > 40 ? text.slice(0, 40) + "…" : text,
    size: Buffer.byteLength(text, "utf8"),
    text,
    createdAt: new Date().toISOString(),
  };
  items.set(id, item);
  broadcastItems();
  announceArrival(senderSide(req), [item]);
  res.status(201).json({
    id: item.id,
    type: item.type,
    name: item.name,
    size: item.size,
    text: item.text,
    createdAt: item.createdAt,
  });
});

app.get("/api/download/:id", (req, res) => {
  const item = items.get(req.params.id);
  if (!item || item.type !== "file") {
    return res.status(404).json({ error: "Fichier introuvable." });
  }
  const filePath = resolveShared(item.storedName);
  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: "Fichier introuvable sur le disque." });
  }
  const filename = safeDownloadName(item.name);
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${filename.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(filename)}`
  );
  res.setHeader("Content-Type", "application/octet-stream");
  decryptToResponse(filePath, res);
});

app.delete("/api/items/:id", (req, res) => {
  const item = items.get(req.params.id);
  if (!item) {
    return res.status(404).json({ error: "Élément introuvable." });
  }
  if (item.type === "file" && item.storedName) {
    const filePath = resolveShared(item.storedName);
    try {
      if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (_) {
      /* ignore */
    }
  }
  items.delete(req.params.id);
  broadcastItems();
  res.json({ ok: true });
});

app.delete("/api/items", (_req, res) => {
  for (const item of items.values()) {
    if (item.type === "file" && item.storedName) {
      const filePath = resolveShared(item.storedName);
      try {
        if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch (_) {
        /* ignore */
      }
    }
  }
  items.clear();
  broadcastItems();
  res.json({ ok: true });
});

app.get("/api/events", (req, res) => {
  res.dropphoneSide = req.query.side === "phone" ? "phone" : "pc";
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();
  res.write(`event: items\ndata: ${JSON.stringify(listItems())}\n\n`);
  sseClients.add(res);
  const ping = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch (_) {
      clearInterval(ping);
    }
  }, 25000);
  req.on("close", () => {
    clearInterval(ping);
    sseClients.delete(res);
    if (res.dropphoneSide === "phone") phoneInFrontUntil = 0;
  });
});

// Page téléphone : accessible sans ?k= (reconnect / PWA) ; l'API reste protégée
app.get("/phone", (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "phone.html"));
});

/** En-têtes PWA : SW + manifests (MIME + scope) */
app.get("/sw.js", (_req, res) => {
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Service-Worker-Allowed", "/");
  res.setHeader("Cache-Control", "no-cache");
  res.sendFile(path.join(PUBLIC_DIR, "sw.js"));
});

function sendManifest(file) {
  return (_req, res) => {
    res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.join(PUBLIC_DIR, file));
  };
}

app.get("/manifest.webmanifest", sendManifest("manifest.webmanifest"));
app.get("/manifest-phone.webmanifest", sendManifest("manifest-phone.webmanifest"));
app.get("/manifest.json", sendManifest("manifest.webmanifest"));

app.use(express.static(PUBLIC_DIR, { index: "index.html" }));

const httpsServer = https.createServer(
  { key: tls.key, cert: tls.cert, ca: tls.ca },
  app
);

const redirectApp = http.createServer((req, res) => {
  let pathAndQuery = req.url || "/";
  try {
    const u = new URL(pathAndQuery, "https://dropphone.local");
    u.searchParams.delete("k");
    pathAndQuery = u.pathname + u.search;
  } catch (_) {
    pathAndQuery = "/";
  }
  const host = (req.headers.host || `localhost:${HTTP_REDIRECT_PORT}`).split(":")[0];
  res.writeHead(301, { Location: `https://${host}:${PORT}${pathAndQuery}` });
  res.end();
});

function start() {
  loadItems();
  cleanOldItems();
  setInterval(cleanOldItems, 60 * 60 * 1000);
  setInterval(() => {
    for (const [sid, s] of sessions) {
      if (Date.now() - s.createdAt > SESSION_TTL_MS) sessions.delete(sid);
    }
  }, 30 * 1000);

  httpsServer.listen(PORT, "0.0.0.0", () => {
    const ip = getLocalIp();
    const urls = publicUrls(ip);
    const trusted = trustLocalCa(tls.caPath);
    const trustLine =
      trusted === "failed"
        ? "  Confiance Windows          : à confirmer à la main (certs/ca.pem)"
        : "  Confiance Windows          : certificat accepté. Fermez le navigateur, rouvrez-le.";
    console.log("");
    console.log("  DropPhone (HTTPS) est prêt");
    console.log(`  PC        : ${urls.pcUrl}`);
    console.log(`  Téléphone : ${urls.phoneUrl}`);
    console.log(`  Empreinte serveur (SHA-256) : ${tls.fingerprint}`);
    console.log(`  Empreinte CA (SHA-256)      : ${tls.caFingerprint}`);
    console.log(trustLine);
    console.log("  La clé CA reste sur cette machine. Ne la copiez pas ailleurs.");
    console.log(`  Redirection HTTP            : http://${ip}:${HTTP_REDIRECT_PORT} → HTTPS`);
    console.log("");
  });

  redirectApp.listen(HTTP_REDIRECT_PORT, "0.0.0.0", () => {
    /* silencieux — déjà annoncé */
  });
}

httpsServer.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `Erreur : le port ${PORT} est déjà utilisé. Fermez l'autre processus ou changez de port.`
    );
  } else {
    console.error("Erreur serveur HTTPS :", err.message);
  }
  process.exit(1);
});

redirectApp.on("error", (err) => {
  console.warn(
    `Attention : redirection HTTP sur ${HTTP_REDIRECT_PORT} indisponible (${err.message}). HTTPS reste actif.`
  );
});

loadItems();

module.exports = { app, start };

if (require.main === module) start();
