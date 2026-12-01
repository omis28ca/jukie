const MIN_CONFIDENCE = 1.5;
const MAX_TEMPO_CHANGE = 0.06;
const FADE_SECONDS = 6;

function usableBeats(analysis) {
  if (!analysis || !Number.isFinite(analysis.bpm) || analysis.bpm <= 0 ||
      !Number.isFinite(analysis.beatConfidence) || analysis.beatConfidence < MIN_CONFIDENCE ||
      !Array.isArray(analysis.beatSeconds)) return [];
  return analysis.beatSeconds.filter((beat) => Number.isFinite(beat) && beat >= 0);
}

/**
 * Produces a plan, not playback. `outgoingStart` is the point at which the incoming audio starts.
 * The chosen incoming beat and outgoing beat then coincide after `incomingBeat / speed` seconds.
 */
export function planTransition(outgoing, incoming) {
  const duration = outgoing?.durationSeconds;
  if (!Number.isFinite(duration) || duration <= FADE_SECONDS + 4) return null;
  const fallback = { mode: "crossfade", outgoingStart: duration - FADE_SECONDS, incomingStart: 0, speed: 1, duration: FADE_SECONDS };
  const outgoingBeats = usableBeats(outgoing);
  const incomingBeats = usableBeats(incoming);
  if (outgoingBeats.length < 2 || incomingBeats.length < 2) return fallback;
  const ratios = [1, 2, 0.5]
    .map((factor) => outgoing.bpm / (incoming.bpm * factor))
    .sort((a, b) => Math.abs(a - 1) - Math.abs(b - 1));
  const speed = ratios[0];
  if (Math.abs(speed - 1) > MAX_TEMPO_CHANGE) return fallback;

  const outgoingBeat = outgoingBeats
    .filter((beat) => beat >= duration - FADE_SECONDS - 2 && beat <= duration - FADE_SECONDS + 1)
    .sort((a, b) => Math.abs(a - (duration - FADE_SECONDS)) - Math.abs(b - (duration - FADE_SECONDS)))[0];
  const incomingBeat = incomingBeats.find((beat) => beat >= 0.3 && beat <= 3);
  if (outgoingBeat === undefined || incomingBeat === undefined) return fallback;
  const outgoingStart = outgoingBeat - incomingBeat / speed;
  if (outgoingStart < 0 || outgoingStart + FADE_SECONDS > duration) return fallback;
  return { mode: "beatmatched", outgoingStart, incomingStart: 0, speed, duration: FADE_SECONDS, outgoingBeat, incomingBeat };
}
