import { AdSnapshot, OpsAction, getConfig } from "./models.js";
import { ask } from "./claude.js";
import { Defer, handle, notice, propose } from "./actions.js";
import { agentBranch, deploy, devConfigured, gh, repoPath } from "./dev.js";

/*
 * The architect: once a month the learning system reads how well its own
 * predictions did and writes better code for itself (owner, 29 Nov 2026:
 * "never stop learning: get data, think, build a better algorithm and
 * implement it").
 *
 * This file is the guard, and it lives OUTSIDE src/ops/brain on purpose: the
 * Brain may rewrite its own folder but never the rules that let a change go
 * live. A change goes live by itself only when:
 *  - every changed file is under src/ops/brain/ or a tests/brain*.test.js file
 *    (never tests/brainGuard.test.js, which pins the safety rules);
 *  - no added line touches pricing, the registration fee, Razorpay or refunds;
 *  - the full test suite passed on GitHub ("Tests" workflow);
 *  - the branch has been still for 30 minutes.
 * 14 days later it's judged: if the cost per real member got 15%+ worse, or the
 * Brain's jobs started failing, it's reverted the same guarded way.
 */

const DAY = 86400000;
const HOUR = 3600000;
const GIVE_UP_MS = 3 * DAY;
/** Days between architect reviews. */
export const ARCHITECT_EVERY_DAYS = 28;

/** Files the Brain may change in its own code. */
export const brainFileAllowed = (f) =>
  /^src\/ops\/brain\//.test(f) || (/^tests\/brain[\w-]*\.test\.js$/.test(f) && !/^tests\/brainGuard\.test\.js$/.test(f));
/** Added lines that are never allowed in a Brain change. */
export const FORBIDDEN = /pricing|registration fee|Settings\.js|razorpay|refundId|\.refund\(|setPricing|paymentId|password/i;
/** A diff's added lines (the "+" lines of every file's patch). */
export const addedLines = (files) =>
  files.flatMap((f) => String(f.patch ?? "").split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")));

/** Whether a set of changed files may go live, and why not. */
export const brainChangeOk = (files) => {
  if (!files.length) return { ok: false, why: "the branch has no changes" };
  const outside = files.filter((f) => !brainFileAllowed(f.filename) || (f.previous_filename && !brainFileAllowed(f.previous_filename)));
  if (outside.length) return { ok: false, why: `it changes files outside the learning system: ${outside.map((f) => f.filename).slice(0, 5).join(", ")}` };
  const bad = addedLines(files).find((l) => FORBIDDEN.test(l));
  if (bad) return { ok: false, why: `it adds a line about pricing, payments or refunds: "${bad.slice(0, 120)}"` };
  return { ok: true };
};

export const BRAIN_RULE = `HARD RULES for this change:
- Change only files under src/ops/brain/ and test files named tests/brain<Name>.test.js (new tests are welcome). Never edit tests/brainGuard.test.js or anything else.
- Never read, change or mention pricing, the registration fee, payments, Razorpay, refunds, member accounts, logins or messages.
- Keep every exported function's name and arguments working: ads.js, organic.js, seo.js, routes and src/ops/brainArchitect.js call them.
- Meta's learning must not be restarted more often: in adsBrain.js, ADS.gapDays stays ≥ 7, ADS.maxStep ≤ 0.15, ADS.confidence ≥ 0.8, and a language is never changed while Meta is learning. You may make these stricter, never looser.
- Run npm test; every test must pass. Add a dated line at the top of src/ops/brain/CHANGELOG.md: what changed, why (with numbers), what should improve.`;

/** Cost per real member over the last 14 completed days (account level). */
export const costPerRealMember = async (now = Date.now()) => {
  const rows = await AdSnapshot.find({ level: "account", date: { $lte: new Date(now - DAY).toISOString().slice(0, 10) } }).sort({ date: -1 }).limit(14).lean();
  const spend = rows.reduce((t, r) => t + (r.spend || 0), 0);
  const joined = rows.reduce((t, r) => t + (r.joined || 0), 0);
  return joined ? spend / joined : null;
};

const brainOpen = () =>
  OpsAction.exists({ module: "brain", type: { $in: ["dev.request", "brain.deploy"] }, status: { $in: ["scheduled", "running", "shadow", "needs_you"] } });

/** Monthly: reads the Brain's record and asks for one improvement to its own code, if one is clearly worth it. */
export const runBrainArchitect = async (now = Date.now()) => {
  const { brainState, saveBrain, accuracy } = await import("./brain/store.js");
  const state = await brainState();
  const arch = state.raw.architect ?? {};
  // The first review comes 4 weeks after the Brain started (a month of predictions to judge); the date is stored once.
  if (!arch.nextAt) {
    const first = new Date((state.adsShadowSince ?? new Date(now)).getTime() + ARCHITECT_EVERY_DAYS * DAY);
    await saveBrain({ "architect.nextAt": first });
    return { skipped: `First review on ${first.toISOString().slice(0, 10)}` };
  }
  const nextAt = new Date(arch.nextAt);
  if (now < nextAt.getTime()) return { skipped: `Next review on ${nextAt.toISOString().slice(0, 10)}` };
  if (!devConfigured()) return { skipped: "GitHub isn't connected" };
  if (await brainOpen()) return { skipped: "An improvement is still on its way" };

  const [ads, organic, seo] = await Promise.all([accuracy("ads.language", 30), accuracy("organic.post", 30), accuracy("seo.change", 30)]);
  const recent = await OpsAction.find({ module: { $in: ["ads", "organic", "seo", "brain"] }, createdAt: { $gte: new Date(now - 35 * DAY) } })
    .sort({ createdAt: -1 })
    .limit(80)
    .select("type status title reason error decidedBy")
    .lean();
  const evidence = [
    `Prediction accuracy (aim: ~80% of results inside the predicted 80% range, small typical miss, bias near 0):`,
    `- ads budgets: ${JSON.stringify(ads)}`,
    `- organic posts: ${JSON.stringify(organic)}`,
    `- SEO changes: ${JSON.stringify(seo)}`,
    `Self-tuned numbers now: ${JSON.stringify(state.params)}; history: ${JSON.stringify((state.raw.paramHistory ?? []).slice(0, 8))}`,
    `Ads mode: ${state.adsMode}. Last weekly findings: ${JSON.stringify(state.raw.lastWeekly?.findings ?? [])}`,
    `What the models say now: ${JSON.stringify(state.raw.models ?? {}).slice(0, 5000)}`,
    `Past versions: ${JSON.stringify(state.raw.versions ?? [])}`,
    `Decisions and alerts in the last 35 days:\n${recent.map((a) => `- ${a.type} [${a.status}${a.decidedBy && a.decidedBy !== "agent" ? `, by owner` : ""}] ${a.title}${a.error ? ` (error: ${a.error})` : ""}`).join("\n")}`,
  ].join("\n");
  const out = await ask({
    task: "brain.architect",
    tier: "ads",
    system: `You are the architect of the learning system ("the Brain") that runs Seetha Rama Kalyana's growth: Meta ad budgets, organic Facebook/Instagram posts and SEO blog posts (Hindu matrimony site; ₹351 a year per member). Its code is in src/ops/brain/ (stats.js math, ledger.js data, adsBrain.js budgets, organicBrain.js post ideas, seoBrain.js blog scoring, learner.js scoring and self-tuning, store.js predictions and bounded parameters, index.js orchestration).
Every decision it makes is a prediction that's later scored. Read the record below and decide whether ONE code improvement would clearly make its predictions or choices better: a missing signal, a wrong model, a bias, a bug, a better way to learn. Cite the numbers. Prefer no change when the evidence is thin (fewer than ~10 scored predictions in an area) or the Brain is doing well; a change also resets what it has learned to trust.
Never propose anything about pricing or the registration fee, payments, refunds, or loosening how often Meta campaigns are changed (Meta restarts its learning on big or frequent changes).`,
    prompt: evidence.slice(0, 15000),
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["summary", "improve", "title", "change", "tests", "expected"],
      properties: {
        summary: { type: "string", description: "Plain English for the owner: how the Brain is doing, with numbers" },
        improve: { type: "boolean" },
        title: { type: "string", description: "Short name of the improvement" },
        change: { type: "string", description: "Exactly what to change in src/ops/brain/, for a developer" },
        tests: { type: "string", description: "The tests that prove it works" },
        expected: { type: "string", description: "What should get measurably better within 30 days" },
      },
    },
    maxTokens: 4000,
  });
  const next = new Date(now + ARCHITECT_EVERY_DAYS * DAY);
  await saveBrain({ architect: { lastAt: new Date(now), nextAt: next, summary: String(out.summary ?? "").slice(0, 2000), improve: !!out.improve, title: out.title ?? null } });
  if (!out.improve || !out.change) {
    await notice("brain", {
      type: "brain.architect",
      title: "Monthly self-review: no code change needed",
      reason: String(out.summary ?? "").slice(0, 1200),
      effect: `It keeps learning with its current code. Next review on ${next.toISOString().slice(0, 10)}.`,
      payload: { dedupeKey: `brain.architect:${new Date(now).toISOString().slice(0, 10)}` },
    });
    return { improve: false };
  }
  await propose("brain", {
    type: "dev.request",
    status: "scheduled",
    runAt: new Date(now),
    title: `Brain improves itself: ${out.title}`.slice(0, 160),
    reason: `${out.summary}\nWhy: ${out.change}`.slice(0, 2000),
    effect: `The developer agent writes it inside the learning system only. It goes live by itself once all tests pass, and is undone by itself if the cost per real member gets 15% worse within 14 days. Expected: ${out.expected}`,
    payload: {
      repo: "be",
      devMode: "write",
      brain: true,
      title: out.title,
      request: `Brain improvement: ${out.title}\n\nWhy (from its own record): ${out.summary}\n\nWhat to change: ${out.change}\n\nTests: ${out.tests}\n\nExpected: ${out.expected}\n\n${BRAIN_RULE}`,
      dedupeKey: `brain.architect:${new Date(now).toISOString().slice(0, 10)}`,
    },
  });
  return { improve: true, title: out.title };
};

/** The "Tests" workflow's result on a commit: "success", "failure" or "pending". */
const testsOn = async (path, sha) => {
  const r = await gh("GET", `${path}/commits/${sha}/check-runs?per_page=50`).catch(() => null);
  const run = (r?.check_runs ?? []).find((c) => c.name === "test");
  if (!run || run.status !== "completed") return "pending";
  return run.conclusion === "success" ? "success" : "failure";
};

/** Checks the Brain's own code change and deploys it by itself, only when every guard passes. */
export const checkBrainChange = async (action) => {
  const { issue, requestedAt } = action.payload;
  const path = repoPath("be");
  const late = Date.now() - new Date(requestedAt ?? action.createdAt).getTime() > GIVE_UP_MS;
  const close = async (why) => {
    const pulls = await gh("GET", `${path}/pulls?state=open&per_page=50`).catch(() => []);
    const pr = pulls.find((p) => new RegExp(`#${issue}\\b`).test(p.body || "") || (p.head?.ref || "").includes(`issue-${issue}`));
    if (pr) await gh("PATCH", `${path}/pulls/${pr.number}`, { state: "closed" }).catch(() => {});
    await gh("POST", `${path}/issues/${issue}/comments`, { body: `Not deployed: ${why}` }).catch(() => {});
    await gh("PATCH", `${path}/issues/${issue}`, { state: "closed", state_reason: "not_planned" }).catch(() => {});
    await notice("brain", {
      type: "brain.refused",
      title: `Brain change not deployed: ${action.title.replace(/^Brain[^:]*:\s*/, "")}`.slice(0, 160),
      reason: why,
      effect: "Nothing went live. The Brain keeps running its current code and tries again at a later review if still worth it.",
      payload: { dedupeKey: `brain.refused:${issue}` },
    });
    return { deployed: false, why };
  };

  const branch = await agentBranch(path, issue);
  if (!branch) {
    if (late) return close("the developer agent didn't push a change within 3 days.");
    throw new Defer("Waiting for the developer agent to write the change", HOUR);
  }
  const cmp = await gh("GET", `${path}/compare/master...${branch.sha}`);
  const verdict = brainChangeOk(cmp.files ?? []);
  if (!verdict.ok) return close(verdict.why);
  // The branch must be still for 30 minutes (the agent may still be pushing).
  if (action.payload.lastSha !== branch.sha) {
    // Saved with the deferral (actions.js keeps the payload).
    action.payload = { ...action.payload, lastSha: branch.sha, seenAt: new Date() };
    throw new Defer("Waiting for the change to settle", 30 * 60000);
  }
  if (Date.now() - new Date(action.payload.seenAt).getTime() < 30 * 60000) throw new Defer("Waiting for the change to settle", 30 * 60000);
  const tests = await testsOn(path, branch.sha);
  if (tests === "failure") return close("the test suite failed on its branch.");
  if (tests === "pending") {
    if (late) return close("the tests didn't finish within 3 days.");
    throw new Defer("Waiting for the tests to pass", 30 * 60000);
  }
  const merged = await deploy("be", issue, { sha: branch.sha });
  const { brainState, saveBrain } = await import("./brain/store.js");
  const state = await brainState();
  const versions = state.raw.versions ?? [];
  const n = versions.filter((v) => !v.revertOf).length + 1;
  const version = `1.${n}`;
  await saveBrain({
    version,
    versions: [
      {
        version,
        sha: merged.sha,
        issue,
        title: action.payload.title ?? action.title,
        at: new Date(),
        revertOf: action.payload.revertOf ?? null,
        baseline: { costPerRealMember: await costPerRealMember() },
      },
      ...versions,
    ].slice(0, 30),
  });
  await notice("brain", {
    type: "brain.deployed",
    priority: "normal",
    title: action.payload.revertOf ? `The learning system undid its change "${action.payload.revertTitle ?? ""}"` : `The learning system improved its own code: ${action.payload.title ?? action.title}`,
    reason: action.payload.revertOf ? String(action.payload.revertWhy ?? "") : "All tests passed and every change stayed inside the learning system.",
    effect: action.payload.revertOf ? "Back to the version before it. Nothing for you to do." : "Judged in 14 days: undone by itself if the cost per real member gets 15% worse.",
    payload: { dedupeKey: `brain.deployed:${issue}`, whatsapp: true },
  });
  return { deployed: true, sha: merged.sha, version };
};
handle("brain.deploy", checkBrainChange);

/**
 * Mondays: judges versions 14+ days old, and undoes a version whose cost per
 * real member got 15%+ worse, or that broke the Brain's own jobs.
 */
export const judgeBrainVersions = async (now = Date.now()) => {
  const { brainState, saveBrain } = await import("./brain/store.js");
  const state = await brainState();
  const versions = state.raw.versions ?? [];
  const config = await getConfig();
  const broken = ["brainDaily", "brainWeekly"].some((j) => config.lastRuns?.[j] && config.lastRuns[j].ok === false);
  let reverted = null;
  for (const v of versions) {
    if (v.judged || v.revertOf) continue;
    const age = now - new Date(v.at).getTime();
    const cost = await costPerRealMember(now);
    const worse = age >= 14 * DAY && v.baseline?.costPerRealMember && cost && cost >= v.baseline.costPerRealMember * 1.15;
    const failing = age < 7 * DAY && broken;
    if (!worse && !failing && age < 14 * DAY) continue;
    v.judged = new Date(now);
    v.verdict = worse ? "worse" : failing ? "broke the Brain's jobs" : "kept";
    if ((worse || failing) && !reverted && devConfigured() && !(await brainOpen())) {
      const why = worse
        ? `Cost per real member went from ₹${Math.round(v.baseline.costPerRealMember)} to ₹${Math.round(cost)} in the 14 days after it.`
        : "The Brain's own daily or weekly job started failing after it.";
      await propose("brain", {
        type: "dev.request",
        status: "scheduled",
        runAt: new Date(now),
        title: `Brain undoes its change: ${v.title}`.slice(0, 160),
        reason: why,
        effect: "Reverts that one change, the same guarded way (tests must pass).",
        payload: {
          repo: "be",
          devMode: "write",
          brain: true,
          revertOf: v.sha,
          revertTitle: v.title,
          revertWhy: why,
          title: `Undo "${v.title}"`,
          request: `Revert commit ${v.sha} ("${v.title}"): run git revert --no-edit ${v.sha}, then npm test. ${why}\n\n${BRAIN_RULE}`,
          dedupeKey: `brain.revert:${v.sha}`,
        },
      });
      reverted = v.version;
    }
  }
  if (versions.some((v) => v.judged)) await saveBrain({ versions });
  return { reverted };
};
