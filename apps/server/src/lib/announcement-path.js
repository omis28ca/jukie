import { httpError } from "./http.js";

export function requireSupportedAnnouncementPath(path) {
  if (/['\\:,\[\];]/.test(path))
    throw httpError(503, "Announcement storage path is not supported by the audio mixer");
}
