export function canAddYoutubeResult(result, isAdmin = false) {
  return Boolean(result.songId || (!result.isLive && (isAdmin || !result.tooLong)));
}
