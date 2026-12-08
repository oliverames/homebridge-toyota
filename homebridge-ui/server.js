'use strict';

const { HomebridgePluginUiServer } = require('@homebridge/plugin-ui-utils');
const { SignInService } = require('../dist/ui');

class ToyotaUiServer extends HomebridgePluginUiServer {
  constructor() {
    super();
    const service = new SignInService({
      storagePath: this.homebridgeStoragePath,
      configPath: this.homebridgeConfigPath,
      fetchFn: fetch,
    });
    this.onRequest('/status', () => service.status());
    this.onRequest('/start', () => service.start());
    this.onRequest('/verify', (payload) => service.verify(payload && payload.code));
    this.ready();
  }
}

(() => new ToyotaUiServer())();
