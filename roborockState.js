"use strict";

// The vacuum's own state codes. The reference implementation is the authority
// for these: the status also carries a few booleans, but the code is what
// distinguishes "paused" from "idle" from "washing the mop".
const STATE = {
  cleaning: [5, 11, 17, 18, 6301, 6302, 6303, 6304, 6305, 6306, 6307, 6308, 6309],
  paused: [10],
  charging: [8, 100],
  dustCollection: [22],
  washing: [23, 25, 26],
};

// The state the app shows for a vacuum, derived from its status.
function deriveState(status) {
  if (!status || typeof status !== "object") return null;
  const code = status.state;
  const inSet = (set) => set.includes(code);

  return {
    on: inSet(STATE.cleaning),
    paused: inSet(STATE.paused),
    charging: inSet(STATE.charging) || status.charge_status === 1,
    dust_collection: inSet(STATE.dustCollection),
    washing: inSet(STATE.washing),
    fan_power: status.fan_power ?? 0,
    battery: status.battery ?? 0,
    error_code: status.error_code ?? 0,
  };
}

module.exports = { deriveState };
