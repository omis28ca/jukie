import { httpError } from "../lib/http.js";

let tail = Promise.resolve();
let next = 0;

export async function listenbrainzRequest(url, options) {
  const task = tail.then(async () => {
    const delay = next - Date.now();
    if (delay > 15000) throw httpError(503, "ListenBrainz rate limit reached; try again later");
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    next = Date.now() + 1100;
    const response = await fetch(url, options);
    const remaining = response.headers.get("x-ratelimit-remaining");
    const reset = Number(response.headers.get("x-ratelimit-reset-in"));
    if (remaining !== null && Number(remaining) <= 0 && Number.isFinite(reset) && reset > 0) {
      next = Math.max(next, Date.now() + reset * 1000);
    }
    if (response.status === 429) {
      const retryHeader = response.headers.get("retry-after");
      const seconds = Number(retryHeader);
      const delayMs = retryHeader && Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryHeader) - Date.now();
      next = Math.max(next, Date.now() + (Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 60000));
    }
    return response;
  });
  tail = task.catch(() => {});
  return task;
}
