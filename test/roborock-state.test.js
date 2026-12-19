const test = require("node:test");
const assert = require("node:assert/strict");

const { deriveState } = require("../roborockState");

test("a docked vacuum is charging, not cleaning", () => {
  const state = deriveState({ state: 8, charge_status: 1, battery: 100, fan_power: 104 });
  assert.equal(state.on, false);
  assert.equal(state.charging, true);
  assert.equal(state.paused, false);
  assert.equal(state.battery, 100);
  assert.equal(state.fan_power, 104);
});

test("a paused vacuum is paused but not cleaning", () => {
  const state = deriveState({ state: 10, charge_status: 0, battery: 60 });
  assert.equal(state.on, false);
  assert.equal(state.paused, true);
  assert.equal(state.charging, false);
});

test("sweeping is cleaning", () => {
  assert.equal(deriveState({ state: 5 }).on, true);
  assert.equal(deriveState({ state: 11 }).on, true); // spot cleaning
  assert.equal(deriveState({ state: 18 }).on, true); // segment cleaning
});

test("the dock's chores have their own states", () => {
  const emptying = deriveState({ state: 22 });
  assert.equal(emptying.dust_collection, true);
  assert.equal(emptying.on, false);

  const washing = deriveState({ state: 23 });
  assert.equal(washing.washing, true);
  assert.equal(washing.on, false);
});

test("a missing status yields nothing", () => {
  assert.equal(deriveState(null), null);
  assert.equal(deriveState(undefined), null);
});
