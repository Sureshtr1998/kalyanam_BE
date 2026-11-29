import { gamma, gammaMean, gammaPosterior, rng as makeRng } from "./stats.js";

/*
 * Organic posts, the Brain's way: which idea each evening's post carries.
 *
 * Every idea × language is an "arm" with a Gamma posterior of sign-ups per
 * post. An idea's results in one language inform the others (pooled prior),
 * and an untried idea starts at the overall average. Each week, Thompson
 * sampling picks the idea per slot: usually what works, sometimes a test,
 * in proportion to how uncertain each one still is. The writer then writes
 * those ideas; nothing about posting itself changes (never boosted, never ads).
 */

/**
 * @param {{ posts: Array<{ idea?: string, language: string, signups: number }>, ideas: string[] }} p
 * @returns {(idea: string, language: string) => { shape: number, rate: number, posts: number, signups: number }}
 */
export const organicPosteriors = ({ posts, ideas }) => {
  const done = posts.filter((p) => p.idea && ideas.includes(p.idea));
  const overall = (done.reduce((t, p) => t + p.signups, 0) + 0.5) / (done.length + 1);
  const byIdea = new Map();
  const byArm = new Map();
  for (const p of done) {
    const i = byIdea.get(p.idea) ?? { posts: 0, signups: 0 };
    i.posts += 1;
    i.signups += p.signups;
    byIdea.set(p.idea, i);
    const k = `${p.idea}|${p.language}`;
    const a = byArm.get(k) ?? { posts: 0, signups: 0 };
    a.posts += 1;
    a.signups += p.signups;
    byArm.set(k, a);
  }
  return (idea, language) => {
    const i = byIdea.get(idea) ?? { posts: 0, signups: 0 };
    // The idea across all languages, shrunk to the overall average.
    const ideaMean = gammaMean(gammaPosterior({ count: i.signups, exposure: i.posts, priorMean: overall, strength: 3 }));
    const a = byArm.get(`${idea}|${language}`) ?? { posts: 0, signups: 0 };
    return { ...gammaPosterior({ count: a.signups, exposure: a.posts, priorMean: ideaMean, strength: 2 }), posts: a.posts, signups: a.signups };
  };
};

/**
 * The idea for each free evening. Required ideas (pricing, the owner's ideas)
 * get a slot first, in the language where they look best; the rest are drawn.
 * An idea isn't used twice in a week while others are available.
 * @param {{ slots: Array<{ day: number, language: string }>, ideas: string[], required?: string[], posterior: ReturnType<typeof organicPosteriors>, seed?: number }} p
 * @returns {Array<{ day: number, language: string, idea: string, role: "proven" | "test" | "required", expected: number }>}
 */
export const pickOrganicIdeas = ({ slots, ideas, required = [], posterior, seed = 11 }) => {
  const r = makeRng(seed);
  const picks = [];
  const used = new Set();
  const free = [...slots];
  for (const idea of required.filter((x) => ideas.includes(x))) {
    if (!free.length) break;
    free.sort((a, b) => {
      const pa = posterior(idea, a.language);
      const pb = posterior(idea, b.language);
      return pb.shape / pb.rate - pa.shape / pa.rate;
    });
    const s = free.shift();
    const p = posterior(idea, s.language);
    picks.push({ ...s, idea, role: "required", expected: p.shape / p.rate });
    used.add(idea);
  }
  for (const s of free) {
    const pool = ideas.filter((i) => !used.has(i));
    const options = (pool.length ? pool : ideas).map((idea) => {
      const p = posterior(idea, s.language);
      return { idea, draw: gamma(r, p.shape, p.rate), mean: p.shape / p.rate, posts: p.posts };
    });
    options.sort((a, b) => b.draw - a.draw);
    const best = options[0];
    used.add(best.idea);
    // "Proven" once it has 3+ posts in this language and is among the best by average too.
    const byMean = [...options].sort((a, b) => b.mean - a.mean);
    const proven = best.posts >= 3 && byMean.slice(0, 3).some((o) => o.idea === best.idea);
    picks.push({ ...s, idea: best.idea, role: proven ? "proven" : "test", expected: best.mean });
  }
  return picks.sort((a, b) => a.day - b.day);
};
