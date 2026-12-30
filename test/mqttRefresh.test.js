'use strict';

const assert = require('node:assert/strict');
const { describe, it, before } = require('mocha');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const device = { did: '123', model: 'dreame.vacuum.r95475', bindDomain: 'broker.example:19973' };

/** Stands in for the client of the mqtt package; keeps what the adapter does with it. */
class FakeClient extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.connected = false;
    this.ended = 0;
    this.subscriptions = [];
  }
  subscribe(topic, callback) {
    this.subscriptions.push({ topic, callback });
  }
  end() {
    this.ended++;
    this.connected = false;
  }
  open() {
    this.connected = true;
    this.emit('connect');
  }
  deliver(value) {
    const params = [{ did: device.did, siid: 4, piid: 7, value }];
    this.emit('message', 'topic', Buffer.from(JSON.stringify({ data: { method: 'properties_changed', params } })));
  }
}

describe('MQTT connection across a token refresh', () => {
  let Adapter;
  let clients;
  before(function () {
    // Loading the real adapter and its dependencies can exceed 2 s on a cold disk.
    this.timeout(10000);
    const filename = path.join(__dirname, '../main.js');
    const realRequire = createRequire(filename);
    const replaced = {
      '@iobroker/adapter-core': {
        Adapter: class {},
        I18n: { getTranslatedObject: (key) => ({ en: key }), translate: (key) => key },
      },
      mqtt: {
        connect: (_url, options) => {
          const client = new FakeClient(options);
          clients.push(client);
          return client;
        },
      },
    };
    const sandbox = {
      module: { exports: {} },
      Buffer,
      __dirname: path.dirname(filename),
      require: (name) => replaced[name] || realRequire(name),
    };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8') + '\nmodule.exports = Dreame;', sandbox, { filename });
    Adapter = sandbox.module.exports;
  });

  function adapter() {
    clients = [];
    let token = 1;
    const c = Object.create(Adapter.prototype);
    return Object.assign(c, {
      brand: { domain: 'cloud.example', mqttFallback: 'broker.example:19973' },
      deviceArray: [device],
      session: { uid: 'user', access_token: 'token-1', refresh_token: 'refresh' },
      specPropsToIdDict: { 123: {} },
      specMetaDict: { 123: {} },
      specs: {},
      changes: [],
      warnings: [],
      timers: [],
      polls: 0,
      requests: [],
      log: { info: () => {}, debug: () => {}, error: () => {}, warn: (text) => c.warnings.push(text) },
      getHeaders: () => ({}),
      setState: async () => {},
      setStateAsync: async () => {},
      extendObject: async () => {},
      _lazyCreateState: async () => {},
      setTimeout: (callback, ms) => c.timers.push({ callback, ms }),
      clearTimeout: () => {},
      _propertyChanged: (did, siid, piid, value) => c.changes.push(value),
      requestClient: async () => ({ data: { uid: 'user', access_token: `token-${++token}`, refresh_token: 'refresh' } }),
    });
  }

  it('keeps a delivering connection and hands it the new token for its next reconnect', async () => {
    const c = adapter();
    await c.connectMqtt();
    clients[0].open();
    clients[0].deliver(1);
    await c.refreshToken();
    assert.equal(clients.length, 1);
    assert.equal(clients[0].ended, 0);
    assert.equal(clients[0].options.password, 'token-2');
    clients[0].deliver(2);
    assert.deepEqual(c.changes, [1, 2]);
  });

  it('replaces a connection that is open but has not delivered anything', async () => {
    const c = adapter();
    await c.connectMqtt();
    clients[0].open();
    await c.refreshToken();
    assert.equal(clients.length, 2);
    assert.equal(clients[0].ended, 1);
    assert.equal(clients[1].options.password, 'token-2');
  });

  it('replaces a connection that fell silent after an earlier refresh', async () => {
    const c = adapter();
    await c.connectMqtt();
    clients[0].open();
    clients[0].deliver(1);
    await c.refreshToken();
    assert.equal(clients.length, 1);
    await c.refreshToken();
    assert.equal(clients.length, 2);
    assert.equal(clients[0].ended, 1);
  });

  it('counts the delivery anew after every reconnect', async () => {
    const c = adapter();
    await c.connectMqtt();
    clients[0].open();
    clients[0].deliver(1);
    clients[0].open();
    await c.refreshToken();
    assert.equal(clients.length, 2);
  });

  it('does not take a late message of the replaced connection for a delivery of the new one', async () => {
    const c = adapter();
    await c.connectMqtt();
    clients[0].open();
    await c.refreshToken();
    clients[1].open();
    clients[0].deliver(1);
    await c.refreshToken();
    assert.equal(clients.length, 3);
  });

  it('replaces a connection that is down', async () => {
    const c = adapter();
    await c.connectMqtt();
    clients[0].open();
    clients[0].deliver(1);
    clients[0].connected = false;
    await c.refreshToken();
    assert.equal(clients.length, 2);
    assert.equal(clients[0].ended, 1);
  });

  it('reports a subscription the broker rejects', async () => {
    const c = adapter();
    await c.connectMqtt();
    clients[0].open();
    const [{ topic, callback }] = clients[0].subscriptions;
    assert.equal(topic, '/status/123/user/dreame.vacuum.r95475/eu/');
    assert.equal(typeof callback, 'function');
    callback(null);
    assert.equal(c.warnings.length, 0);
    callback(new Error('Subscribe error: Not authorized'));
    assert.match(c.warnings[0], /dreame\.vacuum\.r95475.*Not authorized/);
  });

  it('reads the device back after a shortcut start, like after every other command', async () => {
    const c = adapter();
    Object.assign(c, {
      getObjectAsync: async () => ({ native: { shortcutId: 35 } }),
      sendCommand: async (command) => c.requests.push(command),
      updateDevicesViaSpec: async () => c.polls++,
    });
    await c.onStateChange('dreame.0.123.shortcuts.35.start', { ack: false, val: true });
    assert.equal(c.requests.length, 1);
    assert.equal(c.timers.length, 1);
    assert.equal(c.timers[0].ms, 10000);
    await c.timers[0].callback();
    assert.equal(c.polls, 1);
  });
});
