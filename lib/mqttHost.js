'use strict';

/**
 * The MQTT broker the status messages of a device are published on.
 *
 * The cloud names a numbered host in `bindDomain` (e.g. `10000.mt.eu.iot.dreame.tech:19973`). Since
 * 2026-12-14 it still accepts the connection and the subscriptions, but sends no messages. The apps use
 * `app.mt.<region>...` instead, with the same region and port.
 *
 * @param {string | null | undefined} bindDomain `bindDomain` of the device
 * @param {string} fallback broker of the brand, for a device without `bindDomain`
 * @returns {string} host and port
 */
function mqttHost(bindDomain, fallback) {
  return bindDomain ? bindDomain.replace(/^\d+\.mt\./, 'app.mt.') : fallback;
}

module.exports = { mqttHost };
