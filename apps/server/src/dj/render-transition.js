import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { open, rm } from "node:fs/promises";
import { config } from "../config.js";

const execFileAsync = promisify(execFile);

/** Renders the overlap ahead of playback so a single audio output can play both tracks. */
export async function renderTransition({ outgoingPath, incomingPath, outputPath, plan, ffmpeg = config.audioTranscodeExec, signal }) {
  if (!outgoingPath || !incomingPath || !outputPath || !plan ||
      !Number.isFinite(plan.outgoingStart) || plan.outgoingStart < 0 ||
      !Number.isFinite(plan.incomingStart) || plan.incomingStart < 0 ||
      !Number.isFinite(plan.duration) || plan.duration <= 0 ||
      !Number.isFinite(plan.speed) || plan.speed < 0.94 || plan.speed > 1.06) {
    throw new Error("Invalid transition render parameters");
  }
  const duration = String(plan.duration);
  const speed = String(plan.speed);
  const filter = [
    `[0:a]atrim=duration=${duration},asetpts=PTS-STARTPTS,afade=t=out:st=0:d=${duration}:curve=qsin[a]`,
    `[1:a]atempo=${speed},atrim=duration=${duration},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=${duration}:curve=qsin[b]`,
    "[a][b]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[out]"
  ].join(";");
  const output = await open(outputPath, "wx");
  await output.close();
  try {
    await execFileAsync(ffmpeg, [
      "-nostdin", "-v", "error", "-y",
      "-ss", String(plan.outgoingStart), "-i", outgoingPath,
      "-ss", String(plan.incomingStart), "-i", incomingPath,
      "-filter_complex", filter, "-map", "[out]", "-ac", "2", "-ar", "44100", "-c:a", "pcm_s16le", outputPath
    ], { timeout: 60000, maxBuffer: 1024 * 1024, windowsHide: true, signal });
  } catch (error) {
    try { await rm(outputPath); }
    catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Transition render and cleanup failed");
    }
    throw error;
  }
}
