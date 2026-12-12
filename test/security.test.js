"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const path = require("path");
const test = require("node:test");
const { app } = require("../server");

const sharedDir = path.join(__dirname, "..", "shared");
const peerFile = path.join(__dirname, "..", "data", "peers.json");
const pushFile = path.join(__dirname, "..", "data", "push.json");
const shareFile = path.join(__dirname, "..", "data", "share.json");
const itemsFile = path.join(__dirname, "..", "data", "items.json");

function listShared() {
  return new Set(fs.readdirSync(sharedDir));
}

function call(server, { method = "GET", path: reqPath, headers = {}, body = null }) {
  const payload = body ? Buffer.from(body) : null;
  const hdrs = { ...headers };
  if (payload) hdrs["Content-Length"] = String(payload.length);
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const req = http.request(
      { hostname: "127.0.0.1", port, method, path: reqPath, headers: hdrs },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on("error", reject);
    req.end(payload || undefined);
  });
}

test("cookie, chiffrement au repos, jail et limite d'essais", async (t) => {
  const before = listShared();
  const peerBackup = fs.existsSync(peerFile) ? fs.readFileSync(peerFile) : null;
  const pushBackup = fs.existsSync(pushFile) ? fs.readFileSync(pushFile) : null;
  const shareBackup = fs.existsSync(shareFile) ? fs.readFileSync(shareFile) : null;
  const itemsBackup = fs.existsSync(itemsFile) ? fs.readFileSync(itemsFile) : null;
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const name of fs.readdirSync(sharedDir)) {
      if (name !== ".gitkeep" && !before.has(name)) {
        fs.unlinkSync(path.join(sharedDir, name));
      }
    }
    if (peerBackup) fs.writeFileSync(peerFile, peerBackup);
    else fs.unlink(peerFile, () => {});
    if (pushBackup) fs.writeFileSync(pushFile, pushBackup);
    else fs.unlink(pushFile, () => {});
    if (shareBackup) fs.writeFileSync(shareFile, shareBackup);
    else fs.unlink(shareFile, () => {});
    if (itemsBackup) fs.writeFileSync(itemsFile, itemsBackup);
    else fs.unlink(itemsFile, () => {});
  });

  const open = await call(server, { path: "/api/items" });
  assert.equal(open.status, 403);

  const hello = await call(server, { path: "/api/hello" });
  assert.equal(hello.status, 200);
  const helloBody = JSON.parse(hello.body.toString());
  assert.equal(typeof helloBody.vapidPublicKey, "string");
  assert.ok(helloBody.vapidPublicKey.length > 20);

  const subscribed = await call(server, {
    method: "POST",
    path: "/api/push/subscribe",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      phoneId: "ab".repeat(16),
      subscription: {
        endpoint: "https://push.example.test/dropphone",
        keys: { p256dh: "abc", auth: "def" },
      },
    }),
  });
  assert.equal(subscribed.status, peerBackup ? 403 : 200);

  const bad = await call(server, {
    method: "POST",
    path: "/api/auth/session",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "nope" }),
  });
  assert.equal(bad.status, 403);

  const session = await call(server, { method: "POST", path: "/api/auth/desktop" });
  assert.equal(session.status, 200);
  const setCookie = [].concat(session.headers["set-cookie"] || []).join(";");
  const match = /(__Host-dp_sid=[^;]+)/.exec(setCookie);
  assert.ok(match, "cookie de session absente");
  const cookie = match[1];

  const queryToken = await call(server, { path: "/api/items?k=secret" });
  assert.equal(queryToken.status, 403);

  const bearer = await call(server, {
    path: "/api/items",
    headers: { Authorization: "Bearer secret" },
  });
  assert.equal(bearer.status, 403);

  const listed = await call(server, { path: "/api/items", headers: { Cookie: cookie } });
  assert.equal(listed.status, 200);

  const plain = "secret-plain-XYZ";
  const boundary = "----DropPhoneBoundary";
  const multipart =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="files"; filename="note.txt"\r\n` +
    `Content-Type: text/plain\r\n\r\n` +
    `${plain}\r\n` +
    `--${boundary}--\r\n`;
  const uploaded = await call(server, {
    method: "POST",
    path: "/api/upload",
    headers: {
      Cookie: cookie,
      "Content-Type": "multipart/form-data; boundary=" + boundary,
    },
    body: multipart,
  });
  assert.equal(uploaded.status, 201, uploaded.body.toString());
  const created = JSON.parse(uploaded.body.toString());
  assert.equal(created[0].name, "note.txt");
  const stored = JSON.parse(fs.readFileSync(itemsFile, "utf8"));
  assert.ok(stored.some((item) => item.id === created[0].id && item.name === "note.txt"));

  const fresh = [...listShared()].filter((name) => !before.has(name) && name !== ".gitkeep");
  assert.equal(fresh.length, 1);
  assert.match(fresh[0], /^[a-f0-9]{32}$/);
  const onDisk = fs.readFileSync(path.join(sharedDir, fresh[0]));
  assert.equal(onDisk.includes(Buffer.from(plain)), false);

  const downloaded = await call(server, {
    path: "/api/download/" + created[0].id,
    headers: { Cookie: cookie },
  });
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.body.toString(), plain);

  const traversal = await call(server, {
    path: "/api/download/..%2f..%2fserver.js",
    headers: { Cookie: cookie },
  });
  assert.equal(traversal.status, 404);

  await call(server, { method: "DELETE", path: "/api/items/" + created[0].id, headers: { Cookie: cookie } });

  const minted = await call(server, {
    method: "POST",
    path: "/api/share/token",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(minted.status, 200, minted.body.toString());
  const shareToken = JSON.parse(minted.body.toString()).token;
  assert.match(shareToken, /^[a-f0-9]{64}$/);
  const refused = await call(server, { method: "POST", path: "/api/share" });
  assert.equal(refused.status, 403);
  const shot = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="capture.png"\r\nContent-Type: image/png\r\n\r\n${plain}\r\n--${boundary}--\r\n`;
  const shared = await call(server, {
    method: "POST",
    path: "/api/share",
    headers: {
      Authorization: "Bearer " + shareToken,
      "Content-Type": "multipart/form-data; boundary=" + boundary,
    },
    body: shot,
  });
  assert.equal(shared.status, 201, shared.body.toString());
  const sharedItem = JSON.parse(shared.body.toString());
  assert.equal(sharedItem.name, "capture.png");
  await call(server, { method: "DELETE", path: "/api/items/" + sharedItem.id, headers: { Cookie: cookie } });

  const phoneId = "ab".repeat(16);
  if (!peerBackup) {
  const join = await call(server, {
    method: "POST",
    path: "/api/link/join",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phoneId, phoneName: "Pixel" }),
  });
  assert.equal(join.status, 200, join.body.toString());
  assert.equal(JSON.parse(join.body.toString()).phase, "waiting-pc");

  const pending = await call(server, { path: "/api/link", headers: { Cookie: cookie } });
  assert.equal(JSON.parse(pending.body.toString()).pending.phoneName, "Pixel");

  const answer = await call(server, {
    method: "POST",
    path: "/api/link/answer",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ accept: true }),
  });
  assert.equal(answer.status, 200);

  const granted = await call(server, {
    method: "POST",
    path: "/api/link/status",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phoneId }),
  });
  assert.equal(granted.status, 200);
  const grantBody = JSON.parse(granted.body.toString());
  assert.equal(grantBody.phase, "granted");
  assert.equal(typeof grantBody.pairingKey, "string");
  const phoneCookie = /(__Host-dp_sid=[^;]+)/.exec([].concat(granted.headers["set-cookie"] || []).join(";"))[1];
  const phoneItems = await call(server, { path: "/api/items", headers: { Cookie: phoneCookie } });
  assert.equal(phoneItems.status, 200);

  const stranger = await call(server, {
    method: "POST",
    path: "/api/link/join",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phoneId: "cd".repeat(16), phoneName: "Autre" }),
  });
  assert.equal(stranger.status, 409);

  await call(server, { method: "POST", path: "/api/link/forget", headers: { Cookie: cookie } });
  }

  let blocked = false;
  for (let i = 0; i < 10; i++) {
    const attempt = await call(server, {
      method: "POST",
      path: "/api/auth/session",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "still-wrong" }),
    });
    if (attempt.status === 429) {
      blocked = true;
      break;
    }
    assert.equal(attempt.status, 403);
  }
  assert.equal(blocked, true);
});
