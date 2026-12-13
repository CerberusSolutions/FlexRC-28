'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { snapFrequencyHz } = require('../src/controller');

test('snaps frequencies to the nearest 500 Hz interval', () => {
  assert.equal(snapFrequencyHz(14_225_240, 500), 14_225_000);
  assert.equal(snapFrequencyHz(14_225_260, 500), 14_225_500);
});

test('preserves nearest 1 kHz snapping', () => {
  assert.equal(snapFrequencyHz(14_225_499, 1000), 14_225_000);
  assert.equal(snapFrequencyHz(14_225_501, 1000), 14_226_000);
});
