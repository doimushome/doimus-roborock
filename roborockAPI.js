"use strict";
// SPDX-License-Identifier: Apache-2.0 AND MIT
//
// Ported from homebridge-roborock-vacuum (MIT) — https://github.com/tasict/homebridge-roborock-vacuum
// Copyright (c) 2018-2019 Nico Hartung
// Modified for Doimus: The HomeKit accessory layer was replaced by the Doimus native plugin API. The cloud login, MQTT push channel and region resolution were adapted to the Doimus plugin lifecycle.
//
// Full attribution and the upstream licence text: see NOTICE.


const crypto = require("crypto");
const mqtt = require("mqtt");
const zlib = require("zlib");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { RoborockLocal } = require("./roborockLocal");
const { sessionKey } = require("./roborockCrypto");

const API_V3_SIGN = "api/v3/key/sign";
const API_V4_LOGIN_PASSWORD = "api/v4/auth/email/login/pwd";

// Roborock runs one cloud per region and an account only exists in one of
// them. A login against the wrong region answers "username or password
// error", which is indistinguishable from a wrong password — so the plugin
// walks the list until a region accepts the account.
const BASE_URLS = [
  "https://usiot.roborock.com",
  "https://euiot.roborock.com",
  "https://cniot.roborock.com",
  "https://ruiot.roborock.com",
];

const DEFAULT_HEADERS = {
  header_appversion: "4.54.02",
  header_clientlang: "en",
  header_phonemodel: "Pixel 7",
  header_phonesystem: "Android",
};

const MQTT_REQUEST_TIMEOUT = 15000;
// How long the plugin waits for the cloud's push channel before it carries on
// without it.
const MQTT_CONNECT_TIMEOUT = 8000;

let seq = 1;
let random = 4711;

function _nextSeq() {
  return { seq: seq++ & 0xffffffff, random: random++ & 0xffffffff };
}

// A base URL and a path, the way the HTTP client used to join them.
function joinURL(baseURL, path) {
  return `${String(baseURL).replace(/\/+$/, "")}/${String(path).replace(/^\/+/, "")}`;
}

function dataDir() {
  return process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
}

// The login session is cached on disk: a two-step verification code is
// single-use, so re-authenticating on every hub restart would need a fresh
// email code each time. The cached credentials are long-lived.
function sessionPath() {
  return path.join(dataDir(), "doimus-roborock-session.json");
}

// Roborock ties an emailed code to the client id that asked for it, so the
// identifier has to be the same for the code request and the code login —
// and it has to survive between the app's "request code" button and the
// plugin's next start. A fresh identifier per call issues the code against
// one client and redeems it against another, which the vendor answers with
// "email code error".
function clientPath() {
  return path.join(dataDir(), "doimus-roborock-client.json");
}

// The device inventory: what the cloud handed out about each vacuum, kept so
// the hub can run without it. The localKey is the secret that makes the LAN
// path work at all, and the cloud is the only place it comes from — so the
// inventory is what stands between "the cloud is down" and "the hub still
// drives the vacuum".
function inventoryPath() {
  return path.join(dataDir(), "doimus-roborock-devices.json");
}

function loadDeviceIdentifier() {
  try {
    const raw = JSON.parse(fs.readFileSync(clientPath(), "utf8"));
    if (raw && raw.deviceIdentifier) return raw.deviceIdentifier;
  } catch (_) {
    /* first run */
  }
  const id = crypto.randomBytes(16).toString("base64url");
  try {
    fs.mkdirSync(path.dirname(clientPath()), { recursive: true });
    fs.writeFileSync(clientPath(), JSON.stringify({ deviceIdentifier: id }), { mode: 0o600 });
  } catch (_) {
    /* the identifier is then only good for this process */
  }
  return id;
}

function parseCloudMessage(buffer) {
  const payloadLen = buffer.readUInt16BE(17);
  if (buffer.length < 19 + payloadLen + 4) return null;
  return {
    version: buffer.toString("latin1", 0, 3),
    seq: buffer.readUInt32BE(3),
    random: buffer.readUInt32BE(7),
    timestamp: buffer.readUInt32BE(11),
    protocol: buffer.readUInt16BE(15),
    payloadLen,
    payload: buffer.subarray(19, 19 + payloadLen),
    crc32: buffer.readUInt32BE(19 + payloadLen),
  };
}

function md5hex(str) {
  return crypto.createHash("md5").update(str).digest("hex");
}

function normalizeBaseURL(baseURL) {
  if (!baseURL) return "";
  const trimmed = String(baseURL).trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function encryptPassword(password, k) {
  const derivedKey = k.slice(4) + k.slice(0, 4);
  const cipher = crypto.createCipheriv("aes-128-ecb", Buffer.from(derivedKey, "utf-8"), null);
  cipher.setAutoPadding(true);
  let encrypted = cipher.update(password, "utf8", "base64");
  encrypted += cipher.final("base64");
  return encrypted;
}

class RoborockAPI {
  constructor(options) {
    this.log = options.log || { info(){}, warn(){}, error(){}, debug(){} };
    this.debugMode = options.debugMode || false;
    this.baseURL = normalizeBaseURL(options.baseURL);
    this.username = options.username;
    this.password = options.password;
    // An explicit sign-in must verify the credentials it was given instead of
    // trusting a session cached from an earlier sign-in.
    this.ignoreCache = Boolean(options.ignoreCache);
    // Stable across runs: the vendor ties an emailed code to the client id
    // that asked for it.
    this.deviceIdentifier = loadDeviceIdentifier();
    // Single-use email code for accounts with two-step verification.
    this.verificationCode = options.verificationCode || "";
    // "192.168.1.50" or "duid=192.168.1.50,duid2=192.168.1.51"
    this.localHosts = options.localHosts || "";
    this.skipDeviceIds = new Set(
      (options.skipDevices || "")
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    );

    this.userData = null;
    this.rriot = null;
    this.homeData = null;
    this.devices = [];
    this.products = [];
    this.localKeys = new Map();
    this.localChannels = new Map();
    // Where each vacuum is on the LAN: the effective address, built from the
    // saved inventory, the operator's configured host and the cloud's answer.
    this.hostMap = new Map();
    this.deviceModels = new Map();
    this.roomNames = new Map();
    this.country = null;
    this.countryCode = null;
    // The operator's own region, when they set one.
    this.configuredCountry = options.country || "";
    this.configuredCountryCode = options.countryCode || "";
    this.authToken = null;

    this.mqttClient = null;
    this.mqttUser = null;
    this.mqttPassword = null;
    this._mqttErrorLogged = false;

    this.idCounter = 0;
    this.pendingRequests = new Map();
    this.mapPendingRequests = new Map();
    this.mapParts = new Map();

    this.onDeviceUpdate = null;
    this._lastLoginError = null;
  }

  debug(msg) {
    if (this.debugMode) this.log.debug(`[Roborock] ${msg}`);
  }

  // The headers the login API wants: the client id the vendor ties an
  // emailed code to, plus the app identification.
  _loginHeaders() {
    const headers = {
      header_clientid: crypto
        .createHash("md5")
        .update(this.username)
        .update(this.deviceIdentifier)
        .digest()
        .toString("base64"),
      header_clientlang: DEFAULT_HEADERS.header_clientlang,
      header_appversion: DEFAULT_HEADERS.header_appversion,
      header_phonemodel: DEFAULT_HEADERS.header_phonemodel,
      header_phonesystem: DEFAULT_HEADERS.header_phonesystem,
    };
    if (this.authToken) headers.Authorization = this.authToken;
    return headers;
  }

  // The Hawk signature the home API wants on every request.
  _hawkHeaders(pathname) {
    try {
      const timestamp = Math.floor(Date.now() / 1000);
      const nonce = crypto
        .randomBytes(6)
        .toString("base64")
        .substring(0, 6)
        .replace("+", "X")
        .replace("/", "Y");
      const prestr = [this.rriot.u, this.rriot.s, nonce, timestamp, md5hex(pathname), "", ""].join(":");
      const mac = crypto.createHmac("sha256", this.rriot.h).update(prestr).digest("base64");
      return {
        Authorization: `Hawk id="${this.rriot.u}", s="${this.rriot.s}", ts="${timestamp}", nonce="${nonce}", mac="${mac}"`,
      };
    } catch (_) {
      return {};
    }
  }

  // One call to the cloud. The answer is the parsed body; a refused call
  // throws with the body attached, the way the HTTP client used to.
  async _request(url, { method = "get", headers, body } = {}) {
    const response = await fetch(url, { method, headers, body });
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (_) {
        data = text;
      }
    }
    if (!response.ok) {
      const error = new Error(`Roborock request failed with status ${response.status}`);
      error.response = { status: response.status, data };
      throw error;
    }
    return data;
  }

  // A call to the login API of one region.
  _loginRequest(baseURL, path, { method = "get", params, body, headers } = {}) {
    let url = joinURL(baseURL, path);
    if (params) {
      const query = new URLSearchParams(params).toString();
      if (query) url += `${url.includes("?") ? "&" : "?"}${query}`;
    }
    return this._request(url, {
      method,
      headers: { ...this._loginHeaders(), ...(headers || {}) },
      body,
    });
  }

  async init() {
    try {
      try {
        await this._connect();
      } catch (err) {
        // The cloud is unreachable or the session was refused. The local path
        // needs neither, so the hub keeps driving the vacuum from the saved
        // inventory instead of dropping it.
        if (!this._loadInventory()) throw err;
        this.log.warn(
          `Roborock cloud unavailable (${err.message}) — running on the saved device list.`,
        );
      }

      await this._initMQTT();

      this.log.info(`Discovered ${this.devices.length} Roborock device(s).`);
      return true;
    } catch (err) {
      this.log.error(`Roborock init failed: ${err.message}`);
      return false;
    }
  }

  // Signs in and pulls the account's homes/devices over HTTPS — no MQTT. Throws
  // on bad credentials so the setup-time connection test can report the vendor's
  // own message instead of a later "no devices".
  async _connect() {
    const cached = this.ignoreCache ? null : this._loadSession();
    if (cached && cached.token && cached.rriot) {
      this.userData = { token: cached.token, rriot: cached.rriot };
      this.baseURL = cached.baseURL || this.baseURL || BASE_URLS[0];
      this.authToken = cached.token;
      try {
        await this._loadHomeData();
        this.log.info("Using the cached Roborock session.");
        return;
      } catch (err) {
        this.log.warn(`Cached Roborock session rejected: ${err.message}`);
        this.userData = null;
        this.authToken = null;
      }
    }

    if (!this.username || !this.password) {
      throw new Error(
        "No saved Roborock session to use — sign in again from the plugin settings in the Doimus app.",
      );
    }

    await this._loginToAccount();
    await this._loadHomeData();
  }

  // The regions an account can live in, the configured one first.
  _baseUrlCandidates() {
    const configured = normalizeBaseURL(this.baseURL);
    const candidates = [];
    if (configured) candidates.push(configured);
    for (const url of BASE_URLS) {
      if (!candidates.includes(url)) candidates.push(url);
    }
    return candidates;
  }

  // Walk the regional clouds until one accepts the account. A wrong region
  // answers "username or password error" (2012) exactly like a wrong
  // password, so the only way to tell them apart is to try them all.
  async _loginToAccount() {
    let lastError = null;

    for (const baseURL of this._baseUrlCandidates()) {
      this.baseURL = baseURL;

      const outcome = await this._login();
      if (outcome.ok) {
        this.userData = outcome.data;
        this._saveSession();
        this.log.info(`Signed in to ${baseURL}.`);
        return;
      }

      if (outcome.twoStep) {
        // This region owns the account: the password is right, the account
        // just wants a verification code.
        const code = String(this.verificationCode || "").trim();
        if (!code) {
          lastError = new Error(
            "Roborock asks for a verification code for this account. " +
              "Request one, then paste the code from your email into the plugin settings.",
          );
          break;
        }
        const viaCode = await this._loginWithCode(code);
        if (!viaCode.ok) {
          lastError = new Error(viaCode.error);
          break;
        }
        // The code satisfies the two-step check for this client id, so the
        // password is accepted from now on. Its session is the one the MQTT
        // broker takes — the code session carries different credentials and
        // is refused with "Not authorized".
        const afterCode = await this._login();
        this.userData = afterCode.ok ? afterCode.data : viaCode.data;
        this._saveSession();
        this.log.info(`Signed in to ${baseURL} with a verification code.`);
        return;
      }

      lastError = new Error(outcome.error);
      this.log.debug(`Login against ${baseURL} failed: ${outcome.error}`);
    }

    throw lastError || new Error("Login failed. Check your email and password.");
  }

  async _loadHomeData() {
    this.rriot = this.userData.rriot;
    this.authToken = this.userData.token;

    const homeDetail = await this._loginRequest(this.baseURL, "api/v1/getHomeDetail");
    const homeId = homeDetail.data.rrHomeId;
    const homeUrl = joinURL(this.rriot.r.a, `v2/user/homes/${homeId}`);
    const homeResp = await this._request(homeUrl, {
      headers: this._hawkHeaders(new URL(homeUrl).pathname),
    });
    this.homeData = homeResp.result;

    this.devices = (this.homeData.devices || []).concat(this.homeData.receivedDevices || []);
    this.devices = this.devices.filter(
      (d) => !this.skipDeviceIds.has(d.duid) && !this.skipDeviceIds.has(d.sn)
    );
    this.products = this.homeData.products || [];

    for (const device of this.devices) {
      if (device.localKey) {
        this.localKeys.set(device.duid, device.localKey);
      }
    }

    this._buildRoomNames();
    // The address saved with the inventory is where the plugin starts from:
    // a configured host wins over it, and the cloud fills in what is missing.
    this._loadSavedHosts();
    this._parseLocalHosts();
    this._saveInventory();
  }

  // Save what the cloud knows about each vacuum: the name, the model, the
  // localKey and the address it reported. This is what the plugin runs on
  // when the cloud cannot be reached.
  _saveInventory() {
    const entries = [];
    for (const device of this.getVacuumList()) {
      if (!device.localKey) continue;
      const model = this.getDeviceInfo(device.duid);
      entries.push({
        duid: device.duid,
        name: device.name || "",
        model: model === "unknown" ? "" : model,
        localKey: device.localKey,
        ip: this.hostMap.get(device.duid) || "",
      });
    }
    if (!entries.length) return;

    const file = inventoryPath();
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ devices: entries, rooms: [...this.roomNames.entries()] }),
        { mode: 0o600 },
      );
      fs.renameSync(tmp, file);
      this.log.debug(`Saved ${entries.length} Roborock device(s) to the local inventory.`);
    } catch (err) {
      this.log.warn(`Could not save the Roborock device inventory: ${err.message}`);
    }
  }

  // The inventory on disk: the devices, and the room names. Inventories
  // written before the rooms moved to the top level keep them in every device
  // entry, so both are read.
  _readInventory() {
    try {
      const raw = JSON.parse(fs.readFileSync(inventoryPath(), "utf8"));
      return {
        devices: Array.isArray(raw?.devices) ? raw.devices : [],
        rooms: Array.isArray(raw?.rooms) ? raw.rooms : [],
      };
    } catch (_) {
      return { devices: [], rooms: [] };
    }
  }

  // The addresses saved with the inventory. The cloud only hands out the LAN
  // address when it is asked for it, so the saved one is where the plugin
  // starts from.
  _loadSavedHosts() {
    for (const entry of this._readInventory().devices) {
      if (entry?.duid && entry.ip && !this.hostMap.has(entry.duid)) {
        this.hostMap.set(entry.duid, entry.ip);
      }
    }
  }

  // Run from the saved inventory: no cloud, no session, no MQTT. Everything
  // the local path needs is in there.
  _loadInventory() {
    const { devices: entries, rooms } = this._readInventory();
    if (!entries.length) return false;

    this.devices = [];
    this.localKeys = new Map();
    this.deviceModels = new Map();
    this.roomNames = new Map();
    this.rriot = null;

    for (const entry of entries) {
      if (!entry?.duid || !entry.localKey) continue;
      this.devices.push({ duid: entry.duid, name: entry.name, localKey: entry.localKey });
      this.localKeys.set(entry.duid, entry.localKey);
      if (entry.model) this.deviceModels.set(entry.duid, entry.model);
      if (entry.ip) this.hostMap.set(entry.duid, entry.ip);
      for (const [iotId, name] of entry.rooms || []) this.roomNames.set(iotId, name);
    }
    for (const [iotId, name] of rooms) this.roomNames.set(iotId, name);

    // A configured host wins over the saved one.
    this._parseLocalHosts();

    this.log.info(`Running on the saved device list — ${this.devices.length} vacuum(s), no cloud.`);
    return this.devices.length > 0;
  }

  // "192.168.1.50" binds to the account's only vacuum, "duid=ip" pairs bind
  // explicitly. The IP is what the local transport dials — the cloud never
  // hands out the LAN address.
  _parseLocalHosts() {
    // The addresses the operator configured explicitly — they win over the
    // saved ones.
    const configuredHosts = new Map();
    const raw = String(this.localHosts || "").trim();
    if (!raw) return;

    const entries = raw
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const entry of entries) {
      const idx = entry.indexOf("=");
      if (idx > 0) {
        configuredHosts.set(entry.slice(0, idx).trim(), entry.slice(idx + 1).trim());
      } else if (this.devices.length === 1) {
        configuredHosts.set(this.devices[0].duid, entry);
      } else {
        this.log.warn(
          `Local host "${entry}" is ambiguous: ${this.devices.length} vacuums on the account. Use "duid=ip".`,
        );
      }
    }

    // A configured host wins over the saved one.
    for (const [duid, ip] of configuredHosts) {
      this.hostMap.set(duid, ip);
    }
  }

  // Counts the vacuums on the account, for the setup-time connection test.
  async testConnection() {
    await this._connect();
    return this.getVacuumList().length;
  }

  // The login session is cached on disk: a two-step verification code is
  // single-use, so re-authenticating on every hub restart would need a fresh
  // email code each time. The cached credentials are long-lived.
  _loadSession() {
    try {
      const raw = JSON.parse(fs.readFileSync(sessionPath(), "utf8"));
      if (!raw || !raw.token || !raw.rriot) return null;
      return raw;
    } catch (_) {
      return null;
    }
  }

  _saveSession() {
    if (!this.userData || !this.userData.rriot) return;
    const file = sessionPath();
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ token: this.userData.token, rriot: this.userData.rriot, baseURL: this.baseURL }),
        { mode: 0o600 },
      );
      fs.renameSync(tmp, file);
    } catch (err) {
      this.log.warn(`Could not cache the Roborock session: ${err.message}`);
    }
  }

  // Ask Roborock to email a login code. The account needs this whenever two
  // step verification is on. The request has to carry the same client id the
  // later code login will use, so the identifier is not generated per call.
  async requestVerificationCode() {
    if (!this.username) throw new Error("Enter your Roborock email first.");

    let lastError = null;
    for (const baseURL of this._baseUrlCandidates()) {
      let res;
      try {
        res = await this._loginRequest(baseURL, "/api/v1/sendEmailCode", {
          method: "post",
          params: { username: this.username, type: "auth" },
        });
      } catch (err) {
        const detail = err.response?.data ? JSON.stringify(err.response.data) : err.message;
        lastError = new Error(`Roborock refused the code request: ${detail}`);
        continue;
      }

      if (res.data && res.data.code === 200) {
        this.baseURL = baseURL;
        return `A verification code was sent to ${this.username}.`;
      }
      if (res.data && res.data.code === 9002) {
        throw new Error(
          "Roborock is rate limiting code requests — wait a minute, then request another one.",
        );
      }
      lastError = new Error(`Roborock refused the code request: ${JSON.stringify(res.data)}`);
    }
    throw lastError || new Error("Roborock refused the code request.");
  }

  // Which country the account belongs to. The code login and the user
  // agreement both depend on it, and it is not the same for every account.
  // The region comes from the operator's settings, or from the vendor's own
  // account lookup — never from a country baked into this repository. The
  // two are not interchangeable: the wrong region answers exactly like a
  // wrong password, so guessing one hides the real problem behind a
  // credential error.
  async _resolveCountry() {
    if (this.country && this.countryCode) return;
    if (this.configuredCountry && this.configuredCountryCode) {
      this.country = this.configuredCountry;
      this.countryCode = this.configuredCountryCode;
      return;
    }
    try {
      const res = await this._loginRequest(this.baseURL, "/api/v1/getUrlByEmail", {
        method: "post",
        params: { email: this.username, needtwostepauth: "false" },
      });
      const data = res?.data;
      if (res?.code === 200 && data) {
        this.country = data.country || "";
        this.countryCode = data.countrycode || "";
      }
    } catch (err) {
      this.log.debug(`Could not read the account country: ${err.message}`);
    }
  }

  // The user agreement version differs per country and per server, so it is
  // looked up rather than hardcoded — a stale one is rejected.
  async _getAgreementVersion(country) {
    try {
      const res = await this._loginRequest(this.baseURL, "/api/v3/app/agreement/latest", {
        params: { country },
      });
      const data = res?.data;
      if (res?.code === 200 && data && typeof data.majorVersion === "number") {
        return { majorVersion: data.majorVersion, minorVersion: data.minorVersion };
      }
    } catch (err) {
      this.log.debug(`Could not read the agreement version: ${err.message}`);
    }
    return { majorVersion: 14, minorVersion: 0 };
  }

  // Log in with the emailed code. The v1 endpoint takes the code on its own;
  // the v4 one is the newer equivalent and needs the country.
  async _loginWithCode(code) {
    try {
      const res = await this._loginRequest(this.baseURL, "/api/v1/loginWithCode", {
        method: "post",
        params: {
          username: this.username,
          verifycode: code,
          verifycodetype: "AUTH_EMAIL_CODE",
        },
      });
      if (res && res.code === 200 && res.data) {
        return { ok: true, data: res.data };
      }
      if (res && res.code === 2018) {
        return { ok: false, error: "That verification code was not accepted — request a new one." };
      }
    } catch (err) {
      this.log.debug(`v1 code login failed: ${err.message}`);
    }

    try {
      const signature = await this._requestSignature();
      if (!signature) {
        return { ok: false, error: "Failed to obtain a login signature for the code login." };
      }
      const { s, k } = signature;
      await this._resolveCountry();
      if (!this.country || !this.countryCode) {
        const msg =
          "Roborock did not report which region this account is in, and none is configured. " +
          "Set the account country and country code in the plugin settings.";
        this._lastLoginError = msg;
        this.log.error(msg);
        return { ok: false, twoStep: true, error: msg };
      }
      const agreement = await this._getAgreementVersion(this.country);
      const res = await this._loginRequest(this.baseURL, "/api/v4/auth/email/login/code", {
        method: "post",
        body: new URLSearchParams({
          country: this.country,
          countryCode: this.countryCode,
          email: this.username,
          code,
          majorVersion: String(agreement.majorVersion),
          minorVersion: String(agreement.minorVersion),
        }).toString(),
        headers: {
          "x-mercy-k": k,
          "x-mercy-ks": s,
          "Content-Type": "application/x-www-form-urlencoded",
        },
      });
      if (res && res.code === 200 && res.data) {
        return { ok: true, data: res.data };
      }
      if (res && res.code === 2018) {
        return { ok: false, error: "That verification code was not accepted — request a new one." };
      }
      return { ok: false, error: `Roborock refused the code: ${JSON.stringify(res)}` };
    } catch (err) {
      return {
        ok: false,
        error: `Verification code login failed: ${err.response?.data ? JSON.stringify(err.response.data) : err.message}`,
      };
    }
  }

  async _login() {
    const signature = await this._requestSignature();
    if (!signature) {
      this._lastLoginError = "Failed to obtain login signature.";
      this.log.error(this._lastLoginError);
      return { ok: false, twoStep: false, error: this._lastLoginError };
    }
    const { s, k } = signature;
    try {
      const params = new URLSearchParams({
        email: this.username,
        password: encryptPassword(this.password, k),
        majorVersion: "14",
        minorVersion: "0",
      });
      const headers = { "x-mercy-k": k, "x-mercy-ks": s };
      const res = await this._loginRequest(this.baseURL, API_V4_LOGIN_PASSWORD, {
        method: "post",
        body: params.toString(),
        headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" },
      });
      if (res && res.code === 200 && res.data) {
        return { ok: true, twoStep: false, data: res.data };
      }
      // 2031: the account exists here and wants a verification code.
      if (res && res.code === 2031) {
        return { ok: false, twoStep: true, error: res.msg || "two-step verification required" };
      }
      this._lastLoginError = `Login failed: ${JSON.stringify(res)}`;
      this.log.error(this._lastLoginError);
      return { ok: false, twoStep: false, error: this._lastLoginError };
    } catch (err) {
      this._lastLoginError = `Login error: ${err.message}`;
      this.log.error(this._lastLoginError);
      return { ok: false, twoStep: false, error: this._lastLoginError };
    }
  }

  async _requestSignature() {
    const s = crypto
      .randomBytes(12)
      .toString("base64")
      .substring(0, 16)
      .replace(/\+/g, "X")
      .replace(/\//g, "Y");
    const signData = await this._signRequest(s);
    if (!signData || !signData.k) return null;
    return { s, k: signData.k };
  }

  async _signRequest(s) {
    try {
      const res = await this._loginRequest(this.baseURL, `${API_V3_SIGN}?s=${s}`, {
        method: "post",
      });
      return res && res.data ? res.data : null;
    } catch (err) {
      this.log.error(`Sign request failed: ${err.message}`);
      return null;
    }
  }

  // The cloud's push channel. It carries the unsolicited status updates and
  // is the fallback for commands, but it is not what makes the plugin work —
  // the LAN does. So a broker that will not take the connection is a warning,
  // not a failure, and it must not hold the plugin's start-up hostage.
  async _initMQTT() {
    if (!this.rriot) {
      this.log.warn("No cloud credentials — continuing without the cloud.");
      return;
    }
    this.mqttUser = md5hex(this.rriot.u + ":" + this.rriot.k).substring(2, 10);
    this.mqttPassword = md5hex(this.rriot.s + ":" + this.rriot.k).substring(16);

    return new Promise((resolve) => {
      this.mqttClient = mqtt.connect(this.rriot.r.m, {
        clientId: this.mqttUser,
        username: this.mqttUser,
        password: this.mqttPassword,
        keepalive: 30,
      });

      const timer = setTimeout(() => {
        this.log.warn("The Roborock cloud did not answer — the vacuum stays reachable over the LAN.");
        resolve();
      }, MQTT_CONNECT_TIMEOUT);

      this.mqttClient.on("connect", () => {
        clearTimeout(timer);
        this.debug("MQTT connected.");
        this.mqttClient.subscribe(`rr/m/o/${this.rriot.u}/${this.mqttUser}/#`, (err) => {
          if (err) this.log.error(`MQTT subscribe error: ${err}`);
        });
        resolve();
      });

      this.mqttClient.on("error", (err) => {
        // The broker refuses the session when the cloud credentials went
        // stale. The LAN path does not need them, so this is a warning —
        // and only the first one, since the client retries.
        if (this._mqttErrorLogged) {
          this.log.debug(`MQTT error: ${err.message}`);
          return;
        }
        this._mqttErrorLogged = true;
        this.log.warn(`Roborock cloud push updates unavailable (${err.message}) — local control still works.`);
      });

      this.mqttClient.on("close", () => {
        this.debug("MQTT connection closed.");
      });

      this.mqttClient.on("reconnect", () => {
        this.debug("MQTT reconnecting...");
      });

      this.mqttClient.on("message", (topic, message) => {
        this._handleMQTTMessage(topic, message);
      });
    });
  }

  _handleMQTTMessage(topic, message) {
    try {
      const duid = this._resolveDuidFromTopic(topic);
      if (!duid) return;

      const decoded = this._decodeCloudMessage(message, duid);
      if (!decoded) return;

      if (decoded.protocol === 102) {
        let dps = decoded.payload;
        if (typeof dps === "string") {
          try { dps = JSON.parse(dps); } catch (_) { return; }
        }

        let parsed;
        if (dps && dps.dps) {
          const raw102 = dps.dps["102"] || dps.dps["10001"];
          if (raw102) {
            parsed = typeof raw102 === "string" ? JSON.parse(raw102) : raw102;
          } else {
            parsed = dps.dps;
          }
        } else {
          parsed = dps;
        }

        if (parsed && parsed.id !== undefined && this.pendingRequests.has(parsed.id)) {
          const { resolve, timeout } = this.pendingRequests.get(parsed.id);
          clearTimeout(timeout);
          this.pendingRequests.delete(parsed.id);
          if (parsed.result && parsed.result !== "ok") {
            resolve(parsed.result);
          }
        }

        if (this.onDeviceUpdate && parsed && !parsed.id) {
          this.onDeviceUpdate(duid, parsed.result || dps);
        }
      } else if (decoded.protocol === 300 || decoded.protocol === 301) {
        this._handleMapResponse(decoded);
      } else if (decoded.protocol === 500) {
        this.debug(`MQTT protocol 500 message for ${duid}`);
      }
    } catch (err) {
      this.debug(`MQTT message handling error: ${err.message}`);
    }
  }

  _resolveDuidFromTopic(topic) {
    const segments = topic.split("/").filter(Boolean);
    for (let i = segments.length - 1; i >= 0; i--) {
      if (this.localKeys.has(segments[i])) {
        return segments[i];
      }
    }
    return segments.length > 0 ? segments[segments.length - 1] : null;
  }

  _decodeCloudMessage(messageBuffer, duid) {
    try {
      if (messageBuffer.length < 23) return null;
      const version = messageBuffer.toString("latin1", 0, 3);
      if (!["1.0", "A01", "L01"].includes(version)) return null;

      const crc32 = zlib.crc32(messageBuffer.subarray(0, messageBuffer.length - 4));
      const expectedCrc32 = messageBuffer.readUInt32BE(messageBuffer.length - 4);
      if (crc32 !== expectedCrc32) return null;

      const parsed = parseCloudMessage(messageBuffer);
      if (!parsed) return null;
      const localKey = this.localKeys.get(duid);
      if (!localKey) return null;

      let decrypted;
      if (version === "1.0") {
        const aesKey = sessionKey(parsed.timestamp, localKey);
        const decipher = crypto.createDecipheriv("aes-128-ecb", aesKey, null);
        decrypted = Buffer.concat([decipher.update(parsed.payload), decipher.final()]);
      } else if (version === "A01") {
        const iv = md5hex(parsed.random.toString(16).padStart(8, "0") + "726f626f726f636b2d67a6d6da").substring(8, 24);
        const decipher = crypto.createDecipheriv("aes-128-cbc", localKey, Buffer.from(iv, "utf8"));
        decrypted = Buffer.concat([decipher.update(parsed.payload), decipher.final()]);
      } else if (version === "L01") {
        decrypted = parsed.payload;
      }

      parsed.rawPayload = decrypted;
      try {
        parsed.payload = JSON.parse(decrypted.toString("utf8"));
      } catch (_) {
        parsed.payload = decrypted.toString("utf8");
      }
      return parsed;
    } catch (err) {
      this.debug(`Decode cloud message error: ${err.message}`);
      return null;
    }
  }

  // The local channel for a vacuum, opened on first use.
  async _localChannelFor(duid) {
    const host = await this._resolveHost(duid);
    if (!host) return null;

    const existing = this.localChannels.get(duid);
    if (existing && existing.isConnected) return existing;
    if (existing) this.localChannels.delete(duid);

    const localKey = this.localKeys.get(duid);
    if (!localKey) return null;

    const channel = new RoborockLocal({
      host,
      localKey,
      duid,
      log: {
        info: (m) => this.log.info(m),
        warn: (m) => this.log.warn(m),
        error: (m) => this.log.error(m),
        debug: (m) => this.debug(m),
      },
    });

    try {
      await channel.connect();
      this.localChannels.set(duid, channel);
      this.log.info(`Local control connected to ${host} (${duid}).`);
      return channel;
    } catch (err) {
      this.log.debug(`Local control unavailable for ${duid} at ${host}: ${err.message}`);
      channel.close();
      return null;
    }
  }

  // Where the vacuum is on the LAN. The saved inventory knows it, and the
  // cloud knows it too — it answers a get_network_info with the address the
  // vacuum reported. A configured host wins over both.
  async _resolveHost(duid) {
    // The configured host was put on the map when it was parsed, so it is
    // the one in there.
    const known = this.hostMap.get(duid);
    if (known) return known;

    // Without cloud credentials there is nothing to ask.
    if (!this.rriot) return null;

    try {
      const info = await this._sendCommand(duid, "get_network_info", []);
      if (info && info.ip) {
        this.hostMap.set(duid, info.ip);
        this.log.info(`Vacuum ${duid} is at ${info.ip}.`);
        this._saveInventory();
        return info.ip;
      }
    } catch (err) {
      this.log.debug(`Could not look up the address of ${duid}: ${err.message}`);
    }
    return null;
  }

  // Run a command over the LAN when the vacuum is reachable there, and fall
  // back to the cloud otherwise. A sleeping vacuum closes its local port, so
  // the fallback is the normal case rather than the exception.
  async sendCommand(duid, method, params = []) {
    const channel = await this._localChannelFor(duid);
    if (channel) {
      try {
        const result = await channel.request(method, params);
        this.debug(`Local ${method} for ${duid} succeeded.`);
        return result;
      } catch (err) {
        this.log.debug(`Local ${method} for ${duid} failed: ${err.message}`);
        const stale = this.localChannels.get(duid);
        if (stale) {
          stale.close();
          this.localChannels.delete(duid);
        }
      }
    }
    return this._sendCommand(duid, method, params);
  }

  async _sendCommand(duid, method, params = []) {
    const messageID = this._getRequestId();
    const timestamp = Math.floor(Date.now() / 1000);
    const msg = this._encodeCloudRequest(duid, { id: messageID, method, params: params || [] }, timestamp);
    if (!msg) {
      this.log.error(`No localKey for device ${duid}`);
      return null;
    }

    return new Promise((resolve, reject) => {
      if (!this.mqttClient || !this.mqttClient.connected) {
        reject(new Error("MQTT not connected"));
        return;
      }

      const timeout = setTimeout(() => {
        this.pendingRequests.delete(messageID);
        reject(new Error(`Command ${method} timed out for ${duid}`));
      }, MQTT_REQUEST_TIMEOUT);

      this.pendingRequests.set(messageID, { resolve, reject, timeout });

      this.mqttClient.publish(
        `rr/m/i/${this.rriot.u}/${this.mqttUser}/${duid}`,
        msg,
        { qos: 1 }
      );

      this.debug(`Sent command ${method} to ${duid} (id: ${messageID})`);
    });
  }

  _getRequestId() {
    if (this.idCounter >= 9999) this.idCounter = 0;
    return this.idCounter++;
  }

  // The map response arrives on the MQTT channel as protocol 300/301 parts
  // sharing a random/timestamp key, instead of the normal RPC response. Parts
  // are buffered until contiguous, then the body is decrypted with the
  // request nonce and gzip-decompressed.
  _handleMapResponse(decoded) {
    const payload = decoded.rawPayload;
    if (!payload || payload.length < 24) return;
    const key = `${decoded.random}:${decoded.timestamp}`;
    const parts = this.mapParts.get(key) || new Map();
    parts.set(decoded.seq, { last: decoded.protocol === 301, payload });
    const seqs = [...parts.keys()].sort((a, b) => a - b);
    const first = seqs[0];
    const last = seqs[seqs.length - 1];
    if (!parts.get(last).last || last - first + 1 !== seqs.length) {
      this.mapParts.set(key, parts);
      return;
    }
    this.mapParts.delete(key);
    const combined = Buffer.concat(seqs.map((seq) => parts.get(seq).payload));
    const endpoint = combined.subarray(0, 8).toString("latin1");
    const requestId = combined.readUInt16LE(16);
    const pending = this.mapPendingRequests.get(requestId);
    if (!pending || endpoint !== pending.endpoint) return;
    clearTimeout(pending.timer);
    this.mapPendingRequests.delete(requestId);
    try {
      const decipher = crypto.createDecipheriv("aes-128-cbc", pending.nonce, Buffer.alloc(16));
      const decrypted = Buffer.concat([decipher.update(combined.subarray(24)), decipher.final()]);
      pending.resolve(zlib.gunzipSync(decrypted));
    } catch (err) {
      pending.reject(new Error(`Map decode failed: ${err.message}`));
    }
  }

  _encodeCloudRequest(duid, inner, timestamp) {
    const localKey = this.localKeys.get(duid);
    if (!localKey) return null;
    const payloadStr = JSON.stringify({ dps: { 101: JSON.stringify(inner) }, t: timestamp });
    const aesKey = sessionKey(timestamp, localKey);
    const cipher = crypto.createCipheriv("aes-128-ecb", aesKey, null);
    const encrypted = Buffer.concat([cipher.update(payloadStr), cipher.final()]);
    const { seq: currentSeq, random: currentRandom } = _nextSeq();
    const msg = Buffer.alloc(23 + encrypted.length);
    msg.write("1.0");
    msg.writeUint32BE(currentSeq, 3);
    msg.writeUint32BE(currentRandom, 7);
    msg.writeUint32BE(timestamp, 11);
    msg.writeUint16BE(101, 15);
    msg.writeUint16BE(encrypted.length, 17);
    encrypted.copy(msg, 19);
    msg.writeUint32BE(zlib.crc32(msg.subarray(0, msg.length - 4)), msg.length - 4);
    return msg;
  }

  // Fetch the active map blob over the cloud RPC channel.
  async getMap(duid) {
    return new Promise((resolve, reject) => {
      if (!this.mqttClient || !this.mqttClient.connected) {
        reject(new Error("MQTT not connected"));
        return;
      }
      if (!this.rriot || !this.rriot.k) {
        reject(new Error("No Roborock cloud session"));
        return;
      }
      const messageID = this._getRequestId();
      const timestamp = Math.floor(Date.now() / 1000);
      const endpoint = crypto.createHash("md5").update(this.rriot.k).digest().subarray(8, 14).toString("base64");
      const nonce = crypto.randomBytes(16);
      const inner = {
        id: messageID,
        method: "get_map_v1",
        params: [],
        security: { endpoint, nonce: nonce.toString("hex") },
      };
      const msg = this._encodeCloudRequest(duid, inner, timestamp);
      if (!msg) {
        reject(new Error(`No localKey for device ${duid}`));
        return;
      }
      const timer = setTimeout(() => {
        this.mapPendingRequests.delete(messageID);
        reject(new Error("Map request timed out"));
      }, 20000);
      this.mapPendingRequests.set(messageID, { resolve, reject, timer, endpoint, nonce });
      this.mqttClient.publish(`rr/m/i/${this.rriot.u}/${this.mqttUser}/${duid}`, msg, { qos: 1 });
      this.debug(`Requested map for ${duid} (id: ${messageID})`);
    });
  }

  getDeviceInfo(duid) {
    const device = this.devices.find((d) => d.duid === duid);
    if (!device) return "";
    const product = this.products.find((p) => p.id === device.productId);
    if (product) return product.model;
    return this.deviceModels.get(duid) || "unknown";
  }

  getVacuumList() {
    return this.devices.filter((d) => {
      const model = this.getDeviceInfo(d.duid);
      return model && model.startsWith("roborock.vacuum.");
    });
  }

  async appStart(duid) {
    return this.sendCommand(duid, "app_start", []);
  }

  async appStop(duid) {
    await this.sendCommand(duid, "app_stop", []);
  }

  async appCharge(duid) {
    return this.sendCommand(duid, "app_charge", []);
  }

  async appSetFanSpeed(duid, speed) {
    await this.sendCommand(duid, "app_set_fan_speed", [speed]);
  }

  // Pause a running clean, and resume it.
  async appPause(duid) {
    return this.sendCommand(duid, "app_pause", []);
  }

  // The dock's chores: empty the robot's bin into the dock, and wash the mop.
  async appStartCollectDust(duid) {
    return this.sendCommand(duid, "app_start_collect_dust", []);
  }

  async appStartWash(duid) {
    return this.sendCommand(duid, "app_start_wash", []);
  }

  // Makes the vacuum play a sound so it can be found.
  async findMe(duid) {
    return this.sendCommand(duid, "find_me", []);
  }

  // Clean one room, by its segment id. The vendor's shape is an array of
  // [segment id, times to clean it].
  async appStartSegment(duid, segmentId) {
    return this.sendCommand(duid, "app_segment_clean", [[segmentId, 1]]);
  }

  // Settings. The parameter shapes are the vendor's, not ours.
  async setCarpetMode(duid, enable) {
    return this.sendCommand(duid, "set_carpet_mode", { enable: enable ? 1 : 0 });
  }

  async setChildLock(duid, enable) {
    return this.sendCommand(duid, "set_child_lock_status", { lock_status: enable ? 1 : 0 });
  }

  async setSoundVolume(duid, volume) {
    return this.sendCommand(duid, "change_sound_volume", [volume]);
  }

  // The reads behind those settings.
  async getCarpetMode(duid) {
    return this.sendCommand(duid, "get_carpet_mode", []);
  }

  async getChildLockStatus(duid) {
    return this.sendCommand(duid, "get_child_lock_status", []);
  }

  async getSoundVolume(duid) {
    return this.sendCommand(duid, "get_sound_volume", []);
  }

  // The rooms the vacuum knows, as [segmentId, iotId, type] triples. The
  // names come from the cloud's room list, matched on the iot id.
  async getRoomMapping(duid) {
    return this.sendCommand(duid, "get_room_mapping", []);
  }

  // The maps the vacuum has, and which one it is on.
  async getMultiMapsList(duid) {
    return this.sendCommand(duid, "get_multi_maps_list", []);
  }

  // The room names, matched on the iot id the vacuum reports. The cloud
  // holds them; the inventory keeps them for when the cloud is not there.
  _buildRoomNames() {
    this.roomNames = new Map();
    for (const room of this.homeData?.rooms || []) {
      const id = room?.id ?? room?.iot_id;
      if (id === undefined || id === null) continue;
      this.roomNames.set(String(id), room.name || "");
    }
  }

  // The rooms this vacuum knows, with their names.
  async getRooms(duid) {
    const mapping = await this.getRoomMapping(duid);
    if (!Array.isArray(mapping)) return [];

    const rooms = [];
    for (const entry of mapping) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const [segmentId, iotId] = entry;
      const name = this.roomNames.get(String(iotId));
      rooms.push({ segment_id: segmentId, name: name || `Room ${segmentId}` });
    }
    return rooms;
  }

  // The maps the vacuum has.
  async getMaps(duid) {
    const list = await this.getMultiMapsList(duid);
    const first = Array.isArray(list) ? list[0] : list;
    const infos = first?.map_info || [];
    return infos.map((info) => ({
      flag: info.mapFlag,
      name: info.name || `Map ${info.mapFlag}`,
    }));
  }

  // The settings the app shows, read from the vacuum. Each is read on its
  // own so one unsupported setting does not cost the others.
  async getSettings(duid) {
    const settings = { carpet_mode: false, child_lock: false, sound_volume: 0 };

    try {
      const carpet = await this.getCarpetMode(duid);
      const mode = Array.isArray(carpet) ? carpet[0] : carpet;
      if (mode && typeof mode.enable === "number") settings.carpet_mode = mode.enable === 1;
    } catch (_) {
      /* the vacuum may not have this setting */
    }

    try {
      const lock = await this.getChildLockStatus(duid);
      if (lock && typeof lock.lock_status === "number") settings.child_lock = lock.lock_status === 1;
    } catch (_) {
      /* the vacuum may not have this setting */
    }

    try {
      const volume = await this.getSoundVolume(duid);
      const value = Array.isArray(volume) ? volume[0] : volume;
      if (typeof value === "number") settings.sound_volume = value;
    } catch (_) {
      /* the vacuum may not have this setting */
    }

    return settings;
  }

  async getStatus(duid) {
    try {
      const result = await this.sendCommand(duid, "get_status", []);

      if (result && Array.isArray(result) && result.length > 0) {
        return result[0];
      }
      return result;
    } catch (err) {
      this.debug(`get_status failed for ${duid}: ${err.message}`);
      return null;
    }
  }

  async updateDeviceStatus(duid) {
    const status = await this.getStatus(duid);
    if (status && typeof status === "object") {
      const device = this.devices.find((d) => d.duid === duid);
      if (device) {
        if (!device.deviceStatus) device.deviceStatus = {};
        Object.assign(device.deviceStatus, status);
      }
      return status;
    }
    return null;
  }

  stop() {
    if (this.mqttClient) {
      this.mqttClient.end();
      this.mqttClient = null;
    }
    for (const [, channel] of this.localChannels) {
      channel.close();
    }
    this.localChannels.clear();
    for (const [, { timeout }] of this.pendingRequests) {
      clearTimeout(timeout);
    }
    this.pendingRequests.clear();
    for (const [, { timer }] of this.mapPendingRequests) {
      clearTimeout(timer);
    }
    this.mapPendingRequests.clear();
    this.mapParts.clear();
  }
}

module.exports = { RoborockAPI };