'use strict';

const { parentPort } = require('worker_threads');
parentPort.onMessage(data => parentPort.postMessage(data));