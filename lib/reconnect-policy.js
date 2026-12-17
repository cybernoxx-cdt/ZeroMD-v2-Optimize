// Exponential reconnect backoff for transient WhatsApp socket failures.
export function getReconnectDelay(attempt, baseDelay = 5000, maxDelay = 60000) {
    const count = Number.isFinite(Number(attempt)) ? Math.max(1, Math.floor(Number(attempt))) : 1;
    const base = Number.isFinite(Number(baseDelay)) && Number(baseDelay) > 0 ? Number(baseDelay) : 5000;
    const max = Number.isFinite(Number(maxDelay)) && Number(maxDelay) >= base ? Number(maxDelay) : 60000;
    return Math.min(max, base * (2 ** Math.min(count - 1, 20)));
}
