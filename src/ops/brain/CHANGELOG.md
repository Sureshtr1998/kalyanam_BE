# Brain changelog

Newest first. Every change to the learning system's code gets a line here:
the date, what changed, why (with numbers), and what should improve.
The architect (src/ops/brainArchitect.js) adds its own lines.

- 2026-11-29 · v1.0 · First version. One learning system over Meta ad budgets
  (response curve per language, budgets where the next member costs what a
  member is worth × margin; shadow until its predictions prove honest),
  organic post ideas (Thompson sampling over idea × language) and SEO openings
  (expected sign-ups a month). Every decision is a scored prediction; the
  learner re-tunes margin, model spread, the curve's bend, SEO impressions per
  suggestion point and SEO conversion from the misses.
