/*
 * SEO, the Brain's way: every possible blog change is scored as expected
 * sign-ups a month, so the weekly writer starts from numbers, not hunches.
 *
 *  - Click rate by Google position is learned from our own Search Console
 *    rows (with an industry curve as the prior until there's data).
 *  - Sign-ups per blog click is learned from members who arrived from a
 *    search engine (Brain param seoConversion).
 *  - A new post's impressions are estimated from Google's suggestion
 *    strength × a factor (seoImprPerDemand) that the learner refits from how
 *    past new posts actually did 8 weeks after going live.
 */

/** Position buckets with an industry click-rate prior. */
export const BUCKETS = [
  { name: "1-3", max: 3.5, prior: 0.2 },
  { name: "4-7", max: 7.5, prior: 0.07 },
  { name: "8-10", max: 10.5, prior: 0.03 },
  { name: "11-20", max: 20.5, prior: 0.01 },
  { name: "21+", max: Infinity, prior: 0.002 },
];
const bucketOf = (pos) => BUCKETS.find((b) => pos <= b.max) ?? BUCKETS.at(-1);

/** Click rate per position bucket from our rows, each worth 300 impressions of the prior. */
export const clickCurve = (queries = []) => {
  const curve = {};
  for (const b of BUCKETS) {
    const rows = queries.filter((q) => bucketOf(q.position) === b);
    const impressions = rows.reduce((t, q) => t + q.impressions, 0);
    const clicks = rows.reduce((t, q) => t + q.clicks, 0);
    curve[b.name] = (clicks + b.prior * 300) / (impressions + 300);
  }
  return curve;
};

/**
 * Candidates, best first, each with expected sign-ups a month.
 * @param {{ queries: Array<{ key: string, clicks: number, impressions: number, position: number }>, demand?: Array<{ query: string, score: number }>, params: { seoImprPerDemand: number, seoConversion: number } }} p
 */
export const seoCandidates = ({ queries = [], demand = [], params }) => {
  const curve = clickCurve(queries);
  const month = 30 / 28;
  const out = [];
  // Rewrites: phrases we already show for at positions 8–20, where page one is within reach.
  for (const q of queries.filter((x) => x.impressions >= 15 && x.position > 7.5 && x.position <= 20.5)) {
    const now = q.impressions * curve[bucketOf(q.position).name];
    const after = q.impressions * curve["4-7"];
    const clicks = Math.max(0, after - now) * month;
    out.push({ kind: "rewrite", query: q.key, position: q.position, impressions: q.impressions, expectedClicks: clicks, expectedSignups: clicks * params.seoConversion });
  }
  // New posts: phrases people search that we don't show for at all.
  const shown = new Set(queries.map((q) => q.key.toLowerCase()));
  for (const d of demand.filter((x) => !shown.has(x.query.toLowerCase()))) {
    const impressions = d.score * params.seoImprPerDemand;
    const clicks = impressions * curve["8-10"];
    out.push({ kind: "new", query: d.query, demand: d.score, expectedImpressions: impressions, expectedClicks: clicks, expectedSignups: clicks * params.seoConversion });
  }
  return { curve, candidates: out.sort((a, b) => b.expectedSignups - a.expectedSignups) };
};

/** The candidate list as lines for the weekly writer. */
export const candidateLines = (list, n = 20) =>
  list
    .slice(0, n)
    .map(
      (c) =>
        `${c.kind === "new" ? "NEW" : "REWRITE"} "${c.query}" → ~${c.expectedSignups.toFixed(2)} sign-ups/month (${Math.round(c.expectedClicks)} clicks${c.kind === "new" ? `, suggestion strength ${c.demand}` : `, now position ${c.position.toFixed(1)} with ${c.impressions} impressions`})`
    )
    .join("\n");
