'use strict';

// Preloaded with `node -r` by run.js: keeps the server from polling Blizzard, so the
// fixture data in the data directory is served exactly as written.
const path = require('node:path');
const root = path.resolve(__dirname, '..', '..');
const Poller = require(path.join(root, 'src', 'poller'));
const { Refresher } = require(path.join(root, 'src', 'refresh'));
Poller.prototype.start = function start() { this.nextPollAt = null; };
Refresher.prototype.start = function start() {};
