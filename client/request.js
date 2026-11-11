// Bound both the connection and response body; a stalled connection must not
// leave the foreground action (or background poll) running forever.
export const REQUEST_TIMEOUT_MS = 30000;
export async function requestJSON(
  path,
  options = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetch(path, {
      ...options,
      signal: controller.signal,
    });
    const value = await response.json();
    if (!response.ok)
      throw Object.assign(Error(value.error || "Server request failed"), {
        status: response.status,
      });
    return value;
  } catch (error) {
    if (timedOut)
      throw Object.assign(
        Error(
          "The server did not respond in time. Check your connection and try again.",
        ),
        { code: "REQUEST_TIMEOUT" },
      );
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
