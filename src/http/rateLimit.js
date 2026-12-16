// Fixed-window rate limiter kept in memory (per process). Behind a load balancer with several app tasks each
// task limits on its own; the public endpoints also have database-level guards (OTP cooldown, 30-min sign-up key).
const buckets = new Map();
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (b.reset < now) buckets.delete(k); }, 60e3).unref();

export function rateLimit({ windowMs = 60e3, max = 60, key = (req) => req.ip } = {}) {
  return (req, res, next) => {
    const k = key(req); const now = Date.now();
    let b = buckets.get(k);
    if (!b || b.reset < now) { b = { n: 0, reset: now + windowMs }; buckets.set(k, b); }
    b.n++;
    res.set('RateLimit-Limit', String(max));
    res.set('RateLimit-Remaining', String(Math.max(0, max - b.n)));
    if (b.n > max) {
      res.set('Retry-After', String(Math.ceil((b.reset - now) / 1000)));
      return res.status(429).json({ error: 'Too many requests, slow down.' });
    }
    next();
  };
}
