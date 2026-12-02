'use strict';

// Preloaded with `node -r` by run.js: keeps the server from polling Blizzard, so the
// fixture data in the data directory is served exactly as written.
const path = require('node:path');
const root = path.resolve(__dirname, '..', '..');
const Poller = require(path.join(root, 'src', 'poller'));
const { Refresher } = require(path.join(root, 'src', 'refresh'));
Poller.prototype.start = function start() { this.nextPollAt = null; };
Refresher.prototype.start = function start() {};

// Layout tests can freeze the clock so the raid countdown and "Updated … ago" stay still
// for screenshot comparisons (`LAYOUT_NOW` is an ISO timestamp).
if (process.env.LAYOUT_NOW) {
  const frozen = Date.parse(process.env.LAYOUT_NOW);
  if (Number.isFinite(frozen)) Date.now = () => frozen;
}
