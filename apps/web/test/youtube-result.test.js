import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canAddYoutubeResult } from '../src/lib/youtube-result.js';

test('only admins may add new long videos, and live results remain blocked', () => {
  assert.equal(canAddYoutubeResult({ tooLong: true }), false);
  assert.equal(canAddYoutubeResult({ tooLong: true }, true), true);
  assert.equal(canAddYoutubeResult({ isLive: true }, true), false);
  assert.equal(canAddYoutubeResult({ tooLong: true, songId: 'existing' }), true);
  assert.equal(canAddYoutubeResult({}), true);
});
