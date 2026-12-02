import { httpError } from "./http.js";

export function requireAnnouncementSpeed(speed) {
  if (typeof speed !== "number" || !Number.isFinite(speed) || speed < 0.5 || speed > 1.5)
    throw httpError(400, "Announcement speed must be between 0.5 and 1.5");
  return speed;
}
