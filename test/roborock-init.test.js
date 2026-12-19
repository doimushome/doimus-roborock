const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { RoborockAPI } = require("../roborockAPI");

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

function withDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "roborock-"));
  const prev = process.env.DOIMUS_DATA;
  process.env.DOIMUS_DATA = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.DOIMUS_DATA;
    else process.env.DOIMUS_DATA = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeSession(dir, token) {
  fs.writeFileSync(
    path.join(dir, "doimus-roborock-session.json"),
    JSON.stringify({
      token,
      rriot: { r: { a: "https://example.invalid", m: "mqtt://example.invalid" }, u: "u", k: "k", s: "s" },
    }),
  );
}

test("init starts from a cached session when no email/password are configured", async (t) => {
  const dir = withDataDir(t);
  writeSession(dir, "cached-token");

  const api = new RoborockAPI({ log: silentLog });
  let homeLoaded = false;
  api._loadHomeData = async () => {
    homeLoaded = true;
    api.devices = [{ duid: "d1", name: "Vac" }];
  };
  api._initMQTT = async () => {};

  const ok = await api.init();
  assert.equal(ok, true);
  assert.equal(homeLoaded, true);
});

test("init refuses to start with neither a session nor credentials", async (t) => {
  withDataDir(t);
  const api = new RoborockAPI({ log: silentLog });
  api._initMQTT = async () => {};

  const ok = await api.init();
  assert.equal(ok, false);
});

test("an explicit sign-in ignores a cached session", async (t) => {
  const dir = withDataDir(t);
  writeSession(dir, "old-token");

  const api = new RoborockAPI({
    log: silentLog,
    username: "alex@example.com",
    password: "secret",
    ignoreCache: true,
  });
  let loggedIn = false;
  api._loginToAccount = async () => {
    loggedIn = true;
    api.userData = { token: "new-token", rriot: {} };
  };
  api._loadHomeData = async () => {};
  api._initMQTT = async () => {};

  const ok = await api.init();
  assert.equal(ok, true);
  assert.equal(loggedIn, true);
});
