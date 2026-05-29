export function logBackend(event, details = {}) {
  const payload = {
    event,
    ts: new Date().toISOString(),
    ...details,
  };
  console.log(`[ZaleGram] ${JSON.stringify(payload)}`);
}

export function logBackendError(event, error, details = {}) {
  logBackend(event, {
    ...details,
    error: String(error?.message || error),
    stack: error?.stack || null,
  });
}
