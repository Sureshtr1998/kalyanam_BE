/*
 * The Brain's math: small, pure and seeded, so every result can be tested
 * and repeated. Nothing here reads the database or calls an API.
 */

/** A seeded random number generator (mulberry32): the same seed gives the same draws. */
export const rng = (seed = 1) => {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** A standard normal draw (Box-Muller). */
export const normal = (r) => {
  const u = Math.max(r(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
};

/** A Gamma(shape, rate) draw (Marsaglia-Tsang). */
export const gamma = (r, shape, rate = 1) => {
  if (shape < 1) return gamma(r, shape + 1, rate) * Math.pow(Math.max(r(), 1e-12), 1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x;
    let v;
    do {
      x = normal(r);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = r();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return (d * v) / rate;
  }
};

/** The q-quantile (0–1) of a list of numbers. */
export const quantile = (xs, q) => {
  const s = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return NaN;
  const i = Math.min(s.length - 1, Math.max(0, (s.length - 1) * q));
  const lo = Math.floor(i);
  return s[lo] + (s[Math.ceil(i)] - s[lo]) * (i - lo);
};

export const median = (xs) => quantile(xs, 0.5);
export const share = (xs, test) => (xs.length ? xs.filter(test).length / xs.length : 0);

/**
 * A count per unit of exposure (sign-ups per post, members per rupee...) as a
 * Gamma posterior: the prior is worth `strength` units at `priorMean`.
 */
export const gammaPosterior = ({ count = 0, exposure = 0, priorMean, strength = 2 }) => ({
  shape: Math.max(1e-6, priorMean * strength + count),
  rate: Math.max(1e-6, strength + exposure),
});
export const gammaMean = (p) => p.shape / p.rate;

/**
 * Straight-line fit y = a + b·x with a Gaussian prior on (a, b) and a known
 * noise variance per point: the exact Bayesian answer, so a line fitted to
 * little data stays near the prior and moves as evidence comes in.
 * @param {{ xs: number[], ys: number[], vars: number[], prior: { mean: [number, number], sd: [number, number] } }} p
 * @returns {{ mean: [number, number], cov: [[number, number], [number, number]] }}
 */
export const bayesLine = ({ xs, ys, vars, prior }) => {
  // Precision matrix and the precision-weighted mean, starting from the prior.
  let p00 = 1 / prior.sd[0] ** 2;
  let p01 = 0;
  let p11 = 1 / prior.sd[1] ** 2;
  let h0 = prior.mean[0] * p00;
  let h1 = prior.mean[1] * p11;
  xs.forEach((x, i) => {
    const w = 1 / Math.max(vars[i], 1e-6);
    p00 += w;
    p01 += w * x;
    p11 += w * x * x;
    h0 += w * ys[i];
    h1 += w * x * ys[i];
  });
  const det = p00 * p11 - p01 * p01;
  const c00 = p11 / det;
  const c01 = -p01 / det;
  const c11 = p00 / det;
  return { mean: [c00 * h0 + c01 * h1, c01 * h0 + c11 * h1], cov: [[c00, c01], [c01, c11]] };
};

/** One draw of (a, b) from a bayesLine posterior (Cholesky). */
export const drawLine = (r, fit) => {
  const [[c00, c01], [, c11]] = fit.cov;
  const l00 = Math.sqrt(Math.max(c00, 0));
  const l10 = l00 ? c01 / l00 : 0;
  const l11 = Math.sqrt(Math.max(c11 - l10 * l10, 0));
  const z0 = normal(r);
  const z1 = normal(r);
  return [fit.mean[0] + l00 * z0, fit.mean[1] + l10 * z0 + l11 * z1];
};

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const roundTo = (n, step) => Math.round(n / step) * step;
