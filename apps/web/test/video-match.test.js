import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isExactVideoMatch } from '../src/lib/video-match.js';

test('proposes only exact title and artist matches, not alternate versions', () => {
  const track = { artist: 'The Artist', title: 'The Song' };
  assert.equal(isExactVideoMatch(track, { title: 'The Artist - The Song (Official Audio)' }), true);
  assert.equal(isExactVideoMatch(track, { title: 'The Song - The Artist [Music Video]' }), true);
  for (const result of [
    { title: 'The Artist - The Song (Live)' },
    { title: 'The Artist - The Song (Remix)' },
    { title: 'The Artist - The Song cover' },
    { title: 'The Artist - The Song', isLive: true },
    { title: 'The Artist - The Song', tooLong: true },
    { title: null }
  ]) assert.equal(isExactVideoMatch(track, result), false);
  assert.equal(isExactVideoMatch({ artist: '', title: 'The Song' }, { title: 'The Song' }), false);
});

test('admin matching can include long videos but still excludes live streams', () => {
  const track = { artist: 'The Artist', title: 'The Song' };
  const result = { title: 'The Artist - The Song', tooLong: true };
  assert.equal(isExactVideoMatch(track, result), false);
  assert.equal(isExactVideoMatch(track, result, { allowTooLong: true }), true);
  assert.equal(isExactVideoMatch(track, { ...result, isLive: true }, { allowTooLong: true }), false);
});
