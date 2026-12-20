'use strict';

const { Stage0MiniGameHost } = require('./code/runtime.js');

function startMiniGame(platform = globalThis, options = {}) {
  const host = new Stage0MiniGameHost(platform, options);
  return host.boot().catch(error => {
    host.fail(error);
  });
}

module.exports = { startMiniGame };
