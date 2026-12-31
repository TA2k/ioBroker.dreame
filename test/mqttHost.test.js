'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('mocha');
const { mqttHost } = require('../lib/mqttHost');

const FALLBACK = 'app.mt.eu.iot.dreame.tech:19973';

describe('mqttHost', () => {
  it('replaces the numbered host, which sends no messages any more', () => {
    assert.equal(mqttHost('10000.mt.eu.iot.dreame.tech:19973', FALLBACK), 'app.mt.eu.iot.dreame.tech:19973');
  });
  it('keeps the region, the brand and the port of the device', () => {
    assert.equal(mqttHost('10000.mt.us.iot.dreame.tech:19973', FALLBACK), 'app.mt.us.iot.dreame.tech:19973');
    assert.equal(mqttHost('20000.mt.eu.iot.mova-tech.com:19974', FALLBACK), 'app.mt.eu.iot.mova-tech.com:19974');
  });
  it('leaves other hosts as they are', () => {
    for (const host of [FALLBACK, 'broker.example:19973']) assert.equal(mqttHost(host, FALLBACK), host);
  });
  it('takes the broker of the brand without bindDomain', () => {
    for (const none of [undefined, null, '']) assert.equal(mqttHost(none, FALLBACK), FALLBACK);
  });
});
