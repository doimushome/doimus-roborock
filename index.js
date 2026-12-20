const fs = require("fs");
const os = require("os");
const path = require("path");
const { deriveState } = require("./roborockState");
const { buildMapPng } = require("./map");

const registeredDevices = new Set();
// The room the app has selected, per vacuum — the "clean this room" action
// needs to know which one.
const selectedRooms = new Map();
// Whether each vacuum is paused, so that turning the toggle off resumes
// rather than starts a clean.
const pausedStates = new Map();
let roborock = null;
let pollTimer = null;
let pollInFlight = false;
let mapTimer = null;
let savedApi = null;
let log = null;
let loginState = { step: "idle" };

let restartTimer = null;
let currentConfig = null;

function scheduleRestart() {
  if (!currentConfig || !savedApi) return;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    module.exports.stop();
    module.exports.start(currentConfig, savedApi).catch((e) =>
      log && log("error", `Roborock restart after sign-in failed: ${e.message}`),
    );
  }, 500);
  restartTimer.unref();
}

function pollingState(cfg, api) {
  const interval = (cfg.pollInterval || 60) * 1000;

  async function poll() {
    if (pollInFlight) return; // skip if the previous poll is still running
    pollInFlight = true;
    try {
      if (!roborock) return;
      const activeDuids = new Set();
      for (const device of roborock.getVacuumList()) {
        const duid = device.duid;
        activeDuids.add(duid);
        try {
          const status = await roborock.updateDeviceStatus(duid);
          if (status) {
            pushDeviceState(duid, status, api);
          }
        } catch (err) {
          log("debug", `Poll error for ${duid}: ${err.message}`);
        }
      }
      pruneLastStates(activeDuids);
    } finally {
      pollInFlight = false;
    }
  }

  poll().catch((e) => log("debug", `Initial poll error: ${e.message}`));
  pollTimer = setInterval(poll, interval);
  pollTimer.unref();
}

const lastStates = new Map();

// One accessory per vacuum: the switch carries the controls and the battery
// reading, so the app shows a single card per physical device. The id keeps
// the suffix it always had, so the row the hub already holds is updated in
// place instead of being orphaned and re-created.
const ID_PREFIX = "roborock-";
const ID_SUFFIX = "-clean";

function deviceId(duid) {
  return `${ID_PREFIX}${duid}${ID_SUFFIX}`;
}

// The duid back out of a device id.
function duidFromId(id) {
  return id.slice(ID_PREFIX.length, id.length - ID_SUFFIX.length);
}

// Drop cached state for devices the cloud no longer reports so the map cannot
// grow stale after a vacuum is removed or re-paired.
function pruneLastStates(activeDuids) {
  const staleKeys = [...lastStates.keys()].filter((key) => !activeDuids.has(duidFromId(key)));
  for (const key of staleKeys) lastStates.delete(key);
}

function mapCachePath(duid) {
  const dir = process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
  return path.join(dir, `doimus-roborock-map-${duid}.png`);
}

async function refreshMap(duid, switchId, api) {
  if (!roborock || !api || typeof api.updateDeviceImage !== "function") return;
  let png = null;
  try {
    const raw = await roborock.getMap(duid);
    const rendered = buildMapPng(raw, { scale: 2 });
    png = rendered.png;
    try {
      const file = mapCachePath(duid);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, png, { mode: 0o600 });
    } catch (err) {
      log("debug", `Could not cache map for ${duid}: ${err.message}`);
    }
    log("info", `Updated map for ${duid} (${rendered.roomCount} room(s))`);
  } catch (err) {
    log("debug", `Map fetch failed for ${duid}: ${err.message}`);
    try {
      png = fs.readFileSync(mapCachePath(duid));
    } catch (_) {
      png = null;
    }
  }
  if (png) api.updateDeviceImage(switchId, "map_latest", png, "image/png");
}

function publishIfChanged(id, state, api) {
  const prev = lastStates.get(id);
  if (!prev || Object.keys(state).some((k) => state[k] !== prev[k])) {
    api.updateDeviceState(id, state);
    lastStates.set(id, { ...state });
  }
}

function pushDeviceState(duid, status, api) {
  const state = deriveState(status);
  if (!state) return;

  const isLowBattery = typeof status.battery === "number" && status.battery < 20;
  pausedStates.set(duid, state.paused);

  publishIfChanged(
    deviceId(duid),
    {
      on: state.on,
      paused: state.paused,
      charging: state.charging,
      dust_collection: state.dust_collection,
      washing: state.washing,
      fan_power: state.fan_power,
      error_code: state.error_code,
      battery: state.battery,
      battery_low: isLowBattery,
    },
    api,
  );
}

module.exports = {
  async start(config, api) {
    savedApi = api;
    currentConfig = config;
    log = (level, msg) => api.log(level, `[Roborock] ${msg}`);
    log("info", "Starting Roborock plugin...");

    // Required lazily so an unconfigured/disabled plugin does not pay the
    // mqtt load cost at module load time.

    const { RoborockAPI } = require("./roborockAPI");

    // The setup-time probes sign in with a throwaway client: they report
    // what the vendor answers, so what they log is thrown away.
    const probeFor = (cfg) =>
      new RoborockAPI({
        log: { info() {}, warn() {}, error() {}, debug() {} },
        baseURL: cfg.baseURL || "",
        username: cfg.email,
        password: cfg.password,
        verificationCode: cfg.verificationCode || "",
        country: cfg.country || "",
        countryCode: cfg.countryCode || "",
        ignoreCache: Boolean(cfg.ignoreCache),
      });

    roborock = new RoborockAPI({
      log: {
        info: (msg) => api.log("info", msg),
        warn: (msg) => api.log("warn", msg),
        error: (msg) => api.log("error", msg),
        debug: (msg) => api.log("debug", msg),
      },
      debugMode: config.debugMode || false,
      baseURL: config.baseURL || "",
      username: config.email,
      password: config.password,
      verificationCode: config.verificationCode || "",
      country: config.country || "",
      countryCode: config.countryCode || "",
      localHosts: config.localHosts || "",
      skipDevices: config.skipDevices || "",
    });

    roborock.onDeviceUpdate = (duid, data) => {
      try {
        if (Array.isArray(data) && data.length > 0) {
          pushDeviceState(duid, data[0], api);
        } else if (typeof data === "object" && data !== null) {
          if (data.state !== undefined || data.battery !== undefined) {
            pushDeviceState(duid, data, api);
          }
        }
      } catch (err) {
        log("debug", `Push state error for ${duid}: ${err.message}`);
      }
    };

    // Setup-time actions: signing in with the config the plugin holds, and
    // asking Roborock for the verification code an account with two-step
    // verification needs. A wrong password is reported here with the
    // vendor's own words instead of surfacing later as "no devices".
    api.onAction(async (action, params = {}) => {
      if (action === "roborock.status") {
        const count = roborock ? roborock.getVacuumList().length : 0;
        if (count > 0) return { state: "linked", deviceCount: count };
        return { state: "waiting" };
      }

      if (action === "roborock.login") {
        const email = String(params.email || "").trim();
        const password = String(params.password || "");
        if (!email || !password) {
          return { ok: false, message: "Enter your Roborock email and password, then tap Sign in." };
        }
        const prober = probeFor({ email, password, ignoreCache: true });
        try {
          const count = await prober.testConnection();
          loginState = { step: "idle" };
          scheduleRestart();
          return { ok: true, message: `Signed in — ${count} device${count === 1 ? "" : "s"} found.` };
        } catch (err) {
          const msg = err.message || String(err);
          if (/verification code/i.test(msg)) {
            loginState = { step: "awaiting_code", email, password };
            let sent = "";
            try {
              sent = await prober.requestVerificationCode();
            } catch (_) {
              /* code login below will surface the vendor error */
            }
            return {
              ok: false,
              needsCode: true,
              message: sent || "Roborock emailed you a verification code. Enter it to finish signing in.",
            };
          }
          return { ok: false, message: `Roborock sign-in failed: ${msg}` };
        } finally {
          prober.stop();
        }
      }

      if (action === "roborock.loginCode") {
        const code = String(params.code || "").trim();
        if (loginState.step !== "awaiting_code") {
          return { ok: false, message: "Sign in with your email and password first." };
        }
        if (!code) {
          return { ok: false, message: "Enter the verification code Roborock emailed you." };
        }
        const prober = probeFor({
          email: loginState.email,
          password: loginState.password,
          verificationCode: code,
          ignoreCache: true,
        });
        try {
          const count = await prober.testConnection();
          loginState = { step: "idle" };
          scheduleRestart();
          return { ok: true, message: `Signed in — ${count} device${count === 1 ? "" : "s"} found.` };
        } catch (err) {
          return { ok: false, needsCode: true, message: err.message || String(err) };
        } finally {
          prober.stop();
        }
      }

      if (action === "requestCode") {
        const codeCfg = api.getConfig();
        if (!codeCfg.email) {
          return { ok: false, message: "Enter your Roborock email first." };
        }
        const prober = probeFor(codeCfg);
        try {
          const message = await prober.requestVerificationCode();
          return { ok: true, message };
        } catch (err) {
          return { ok: false, message: err.message || String(err) };
        } finally {
          prober.stop();
        }
      }

      if (action !== "testConfig") return undefined;
      const testCfg = api.getConfig();
      if (!testCfg.email || !testCfg.password) {
        return { ok: false, message: "Enter your Roborock email and password first." };
      }
      const probe = probeFor(testCfg);
      try {
        const count = await probe.testConnection();
        return {
          ok: true,
          message: `Signed in — ${count} device${count === 1 ? "" : "s"}`,
        };
      } catch (err) {
        return { ok: false, message: err.message || String(err) };
      } finally {
        probe.stop();
      }
    });

    const ok = await roborock.init();
    if (!ok) {
      log("error", "Failed to initialize Roborock connection. Plugin will not register devices.");
      return;
    }

    const vacuums = roborock.getVacuumList();
    for (const device of vacuums) {
      const duid = device.duid;
      const name = device.name || `Roborock ${duid.slice(-4)}`;
      const model = roborock.getDeviceInfo(duid);

      // The rooms and the maps are what the app offers to clean, so they are
      // read before the device is registered.
      const rooms = await roborock.getRooms(duid).catch(() => []);
      const maps = await roborock.getMaps(duid).catch(() => []);

      const switchId = deviceId(duid);
      if (!registeredDevices.has(switchId)) {
        api.registerDevice({
          id: switchId,
          name: name,
          type: "vacuum",
          capabilities: [
            "on",
            "paused",
            "charging",
            "fan_power",
            "charge",
            "dust_collection",
            "washing",
            "error_code",
            "map_name",
            "room",
            "carpet_mode",
            "child_lock",
            "sound_volume",
            "battery",
            "battery_low",
            // The hub only forwards a command whose key is a declared
            // capability, so every button needs one.
            "empty_bin",
            "wash_mop",
            "find_me",
            "clean_room",
          ],
          state: {
            on: false,
            paused: false,
            charging: false,
            fan_power: 0,
            battery: 0,
            battery_low: false,
          },
          metadata: {
            activity: {
              battery: { label: "Battery", threshold: 5 },
            },
            ui: {
              sections: [
                {
                  title: "Vacuum",
                  rows: [
                    { type: "toggle", key: "on", label: "Clean" },
                    { type: "toggle", key: "paused", label: "Paused" },
                    { type: "button", key: "charge", label: "Dock / Charge" },
                    {
                      type: "slider",
                      key: "fan_power",
                      label: "Suction",
                      min: 0,
                      max: 100,
                      step: 5,
                      unit: "%",
                    },
                    { type: "value", key: "error_code", label: "Error code" },
                  ],
                },
                {
                  title: "Dock",
                  rows: [
                    { type: "button", key: "empty_bin", label: "Empty the bin" },
                    { type: "button", key: "wash_mop", label: "Wash the mop" },
                    { type: "button", key: "find_me", label: "Find me" },
                  ],
                },
                {
                  title: "Map",
                  rows: [
                    { type: "value", key: "map_name", label: "Map" },
                    {
                      type: "segment",
                      key: "room",
                      label: "Room",
                      options: rooms.map((room) => ({ value: room.segment_id, label: room.name })),
                    },
                    { type: "button", key: "clean_room", label: "Clean the selected room" },
                  ],
                },
                {
                  title: "Settings",
                  rows: [
                    { type: "toggle", key: "carpet_mode", label: "Avoid carpets" },
                    { type: "toggle", key: "child_lock", label: "Child lock" },
                    {
                      type: "slider",
                      key: "sound_volume",
                      label: "Volume",
                      min: 0,
                      max: 100,
                      step: 5,
                      unit: "%",
                    },
                  ],
                },
              ],
            },
          },
        });
        registeredDevices.add(switchId);
        log("info", `Registered switch: ${name} (${model})`);

        // The map it is on, the settings it is on, and the first room as the
        // room the picker starts on.
        const settings = await roborock.getSettings(duid).catch(() => null);
        if (maps.length) {
          publishIfChanged(switchId, { map_name: maps[0].name }, api);
        }
        if (settings) {
          publishIfChanged(switchId, settings, api);
        }
        if (rooms.length) {
          selectedRooms.set(duid, rooms[0].segment_id);
          publishIfChanged(switchId, { room: rooms[0].segment_id }, api);
        }
      }
    }

    for (const device of vacuums) {
      const duid = device.duid;
      try {
        const status = await roborock.updateDeviceStatus(duid);
        if (status) {
          pushDeviceState(duid, status, api);
        }
      } catch (err) {
        log("debug", `Initial status error for ${duid}: ${err.message}`);
      }
      refreshMap(duid, deviceId(duid), api).catch((err) =>
        log("debug", `Map refresh error for ${duid}: ${err.message}`),
      );
    }
    if (mapTimer) clearInterval(mapTimer);
    mapTimer = setInterval(() => {
      if (!roborock) return;
      for (const device of roborock.getVacuumList()) {
        refreshMap(device.duid, deviceId(device.duid), api).catch((err) =>
          log("debug", `Map refresh error for ${device.duid}: ${err.message}`),
        );
      }
    }, 10 * 60 * 1000);
    mapTimer.unref();

    api.onCommand(async (id, key, value) => {
      if (!id.startsWith(ID_PREFIX) || !id.endsWith(ID_SUFFIX)) return;
      const duid = duidFromId(id);

      const isOn = value === true || value === 1 || value === "true";
      try {
        if (key === "on") {
          if (isOn) {
            await roborock.appStart(duid);
            api.updateDeviceState(id, { on: true, paused: false });
          } else {
            await roborock.appStop(duid);
            await roborock.appCharge(duid);
            api.updateDeviceState(id, { on: false, paused: false });
          }
        } else if (key === "paused") {
          // Pausing and resuming are separate moves: the vacuum pauses
          // where it is, and picking the clean back up is a resume. Turning
          // the toggle off only resumes when it is actually paused —
          // otherwise it would start a clean.
          if (isOn) {
            await roborock.appPause(duid);
            pausedStates.set(duid, true);
            api.updateDeviceState(id, { paused: true });
          } else if (pausedStates.get(duid)) {
            await roborock.appStart(duid);
            pausedStates.set(duid, false);
            api.updateDeviceState(id, { paused: false, on: true });
          } else {
            log("debug", `Nothing to resume for ${duid} — it is not paused.`);
          }
        } else if (key === "charge") {
          await roborock.appStop(duid);
          await roborock.appCharge(duid);
          api.updateDeviceState(id, { on: false, paused: false });
        } else if (key === "fan_power") {
          const speed = Math.max(0, Math.min(100, Math.round(value)));
          await roborock.appSetFanSpeed(duid, speed);
          api.updateDeviceState(id, { fan_power: speed });
        } else if (key === "empty_bin") {
          await roborock.appStartCollectDust(duid);
          api.updateDeviceState(id, { dust_collection: true });
        } else if (key === "wash_mop") {
          await roborock.appStartWash(duid);
          api.updateDeviceState(id, { washing: true });
        } else if (key === "find_me") {
          await roborock.findMe(duid);
        } else if (key === "room") {
          // The room picker only records the choice; the clean is a
          // separate action.
          selectedRooms.set(duid, value);
        } else if (key === "clean_room") {
          const segmentId = selectedRooms.get(duid);
          if (segmentId === undefined || segmentId === null) {
            log("warn", `No room selected for ${duid} — pick one first.`);
            return;
          }
          await roborock.appStartSegment(duid, segmentId);
          api.updateDeviceState(id, { on: true, paused: false });
        } else if (key === "carpet_mode") {
          await roborock.setCarpetMode(duid, isOn);
          api.updateDeviceState(id, { carpet_mode: isOn });
        } else if (key === "child_lock") {
          await roborock.setChildLock(duid, isOn);
          api.updateDeviceState(id, { child_lock: isOn });
        } else if (key === "sound_volume") {
          const volume = Math.max(0, Math.min(100, Math.round(value)));
          await roborock.setSoundVolume(duid, volume);
          api.updateDeviceState(id, { sound_volume: volume });
        }
      } catch (err) {
        log("error", `Command error for ${duid}: ${err.message}`);
      }
    });

    pollingState(config, api);
    log("info", "Roborock plugin started.");
  },

  stop() {
    loginState = { step: "idle" };
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (mapTimer) {
      clearInterval(mapTimer);
      mapTimer = null;
    }
    pollInFlight = false;
    if (roborock) {
      roborock.stop();
      roborock = null;
    }
    registeredDevices.clear();
  },

  async setConfig(cfg) {
    this.stop();
    await this.start(cfg, savedApi);
  },
};
