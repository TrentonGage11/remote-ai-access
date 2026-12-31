import net from "node:net";

// One IPv6 visitor usually controls a whole /64, so those addresses share one count.
export function failedAuthClientKey(address) {
  let value = String(address || "").trim().toLowerCase().split("%")[0];
  const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) value = mapped[1];
  if (!net.isIPv6(value)) return value || "unknown";
  const [head, tail] = value.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16)).join(":")}::/64`;
}

// Counts rejected credentials per client address. Requests without credentials never count.
export function createFailedAuthLimiter({ max = 10, windowMs = 15 * 60 * 1000, maxClients = 10_000, now = Date.now } = {}) {
  const clients = new Map();

  function current(key) {
    const entry = clients.get(key);
    if (entry && entry.resetAt <= now()) {
      clients.delete(key);
      return null;
    }
    return entry || null;
  }

  return {
    // Seconds until the client may try again, or 0 when it is not blocked.
    retryAfterSeconds(address) {
      const entry = current(failedAuthClientKey(address));
      return entry && entry.count >= max ? Math.max(1, Math.ceil((entry.resetAt - now()) / 1000)) : 0;
    },
    recordFailure(address) {
      const key = failedAuthClientKey(address);
      const entry = current(key);
      if (entry) {
        entry.count += 1;
        return;
      }
      // Entries are in order of expiry, so the first one is always the oldest.
      if (clients.size >= maxClients) clients.delete(clients.keys().next().value);
      clients.set(key, { count: 1, resetAt: now() + windowMs });
    },
    get size() {
      return clients.size;
    }
  };
}
