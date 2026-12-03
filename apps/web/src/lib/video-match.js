function normalize(value) {
  return String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function isExactVideoMatch(track, result, { allowTooLong = false } = {}) {
  if (result.isLive || (result.tooLong && !allowTooLong) || typeof result.title !== 'string') return false;
  const suffix = /\s*[\[(](?:official\s+)?(?:music\s+)?(?:video|audio|lyric(?:s)?(?:\s+video)?|visualizer)[\])]\s*$/i;
  const title = normalize(result.title.replace(suffix, ''));
  const artist = normalize(track.artist);
  const song = normalize(track.title);
  return Boolean(artist && song && (title === `${artist} ${song}` || title === `${song} ${artist}`));
}
