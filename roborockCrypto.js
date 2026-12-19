"use strict";
// SPDX-License-Identifier: Apache-2.0
//
// Follows the protocol documented in python-roborock (Apache-2.0) — https://github.com/Python-roborock/python-roborock
// Modified for Doimus: The password salt and the timestamp shuffle are taken from the upstream and re-expressed in JavaScript.
//
// Full attribution and the upstream licence text: see NOTICE.


const crypto = require("crypto");

// The salt both transports mix into the per-message key.
const SALT = "TXdfu$jyZ#TZHsg4";

function md5bin(str) {
  return crypto.createHash("md5").update(str).digest();
}

// The cloud's timestamp encoding: the hex digits of the unix time, shuffled.
function encodeTimestamp(timestamp) {
  const hex = timestamp.toString(16).padStart(8, "0").split("");
  return [5, 6, 3, 7, 1, 2, 0, 4].map((idx) => hex[idx]).join("");
}

// The per-message AES key, derived from the device's localKey. The local
// transport and the cloud transport frame the same payload, so they share
// this derivation.
function sessionKey(timestamp, localKey) {
  return md5bin(encodeTimestamp(timestamp) + localKey + SALT);
}

module.exports = { SALT, md5bin, encodeTimestamp, sessionKey };
