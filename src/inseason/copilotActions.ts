/**
 * ONE DISPATCHER FOR EVERY IN-SEASON RECOMMENDATION -- and the D3 action-log write that must happen
 * before any of them is returned.
 *
 * WHY A DISPATCHER RATHER THAN TWO CALLERS. `ff <verb>` and the MCP tools of the same name
 * are the same nine answers reached two ways. If each wired itself to `copilot.ts` directly they
 * would be two implementations of the same thing, and the repo has already paid for that mistake
 * once: six scripts hand-built the same sim context, three of them on the real schedule and three on
 * a generated one, and the base title probability came out 4.17%, 4.56% or 5.1% depending on which
 * tool you asked. Here there is one code path. A terminal and the Assistant cannot disagree about
 * what the number is, because there is only one place it is computed.
 *
 * WHY THE LOG IS IN THE DISPATCHER AND NOT IN THE TOOLS (D3, D7). The action log is a black-box
 * recorder: every move the agent makes is written BEFORE it happens and completed after, so any
 * action is visible and explainable without gating it. This phase makes no ESPN writes at all, and
 * the instinct is therefore that there is nothing to log -- which is exactly wrong. What the
 * Assistant DOES in this phase is give advice, and advice acted on by a human is still the agent
 * driving the team. So every recommendation is logged with its verb, its arguments and a summary of
 * what it said, at status `recommended`, before the caller ever sees the answer. When the write
 * tools do arrive, an ESPN move will sit in the same log directly beneath the recommendation that
 * produced it, which is the record you actually want when something goes wrong.
 *
 * Putting the write here rather than in each tool is the same argument as D7's constrained surface:
 * a caller cannot forget to log if there is no path that reaches the answer without logging.
 */
import { openDb, logAction } from "../db/db.js";
import { finishedTeams, loadWeekState } from "./weekState.js";
import { stalenessCaveat } from "../data/feeds.js";
import { resolveLeagueContext } from "../data/leagueContext.js";
import { loadSimContext, type SimContext } from "../draft/simContext.js";
import { nameKey } from "../draft/values.js";
import * as C from "./copilot.js";
import * as S from "./copilotStore.js";
import { loadStreamingProjection } from "../weekly/streamingServe.js";
import { liveWeekCoverage } from "../weekly/features.js";

export const COPILOT_VERBS = [
  "season_odds", "lineup_recommend", "waiver_targets", "trade_check",
  "trade_finder", "handcuffs", "depth_risk", "power_rankings", "playoff_sos",
  // Track C. A tenth verb, and the only one that is about a POOL rather than a roster.
  "stream_recommend",
] as const;
export type CopilotVerb = (typeof COPILOT_VERBS)[number];

export interface CopilotArgs {
  /**
   * WHICH LEAGUE this decision is about. Omitted = the ACTIVE league (`settings.active_league`).
   *
   * The same flag `ff --league` takes and the same optional argument the MCP tools take, so a
   * number printed in a terminal and a number the Assistant quotes cannot be about two different
   * leagues -- which is the whole reason this dispatcher exists. An id naming no league row THROWS.
   */
  league?: string;
  schedule?: "real" | "generated" | "auto";
  trials?: number;
  seed?: number;
  week?: number;
  player?: string;
  give?: string[];
  get?: string[];
  positions?: string[];
  limit?: number;
  freeOnly?: boolean;
  maxGap?: number;
  /** waiver_targets: extra shortlist slots for free agents backing up one of OUR starters.
   *  0 disables the roster-conditional admission and reproduces the pre-fix pool exactly. */
  handcuffAdds?: number;
  /** stream_recommend: the ONE position the decision is about. */
  pos?: string;
  /**
   * lineup_recommend: WHICH QUESTION TO ANSWER. `expected` (the default) maximises expected points;
   * `winprob` maximises P(beating THIS week's actual opponent).
   *
   * THE DEFAULT IS A MEASUREMENT, NOT AN OVERSIGHT. Track H replayed the win-probability lineup
   * against 1,876 of this league's real team-weeks and it won 0.59 percentage points FEWER of them.
   * It is reachable because the owner asked to see it and because a favourite wanting the floor and
   * an underdog wanting variance is a real thing the expected-points rule cannot express -- but it
   * ships behind a flag, and `winprob` REFUSES a generated schedule rather than inventing an
   * opponent to be probable against.
   */
  objective?: "expected" | "winprob";
  /**
   * THE OWNER'S OWN READ OF WHO CAN PLAY THIS WEEK, by player name: `{ "Cairo Santos": "Q" }`.
   * OUT / DOUBTFUL / Q[UESTIONABLE] / ACTIVE. It OVERRIDES the feeds for this call only (nothing is
   * written), because the feeds lag -- the Friday report reaches ESPN before our store does. A name
   * that matches nobody rostered or on the board is REFUSED, never silently ignored.
   */
  status?: Record<string, string>;
}

/** Apply `args.status` to a COPY of the context's week state; returns the context unchanged when absent. */
export function withStatusOverrides(ctx: SimContext, status: Record<string, string> | undefined): SimContext {
  if (!status || !Object.keys(status).length) return ctx;
  const known = new Set<string>([
    ...ctx.teams.flatMap((t) => t.roster.map((p) => nameKey(p.name))),
    ...[...ctx.board.values()].map((p) => nameKey(p.name)),
  ]);
  const availability = new Map(ctx.week.availability);
  for (const [name, raw] of Object.entries(status)) {
    const k = nameKey(name);
    if (!known.has(k)) throw new Error(`status override: "${name}" matches no rostered or free-agent player`);
    const s = String(raw).trim().toUpperCase();
    const st = s === "Q" || s === "QUESTIONABLE" ? "QUESTIONABLE" as const
      : s === "OUT" || s === "O" || s === "DOUBTFUL" || s === "D" ? "OUT" as const
      : s === "ACTIVE" || s === "A" ? "ACTIVE" as const : null;
    if (!st) throw new Error(`status override: "${raw}" for ${name} is not OUT | DOUBTFUL | Q | ACTIVE`);
    if (st === "ACTIVE") availability.delete(k);
    else availability.set(k, { status: st, source: "manual(--status)", detail: `owner override: ${s}` });
  }
  return { ...ctx, week: { ...ctx.week, availability } };
}

export interface CopilotRun<T = unknown> {
  verb: CopilotVerb;
  result: T;
  /** The human-readable version, which is also what lands in the action log. */
  summary: string;
  /** action_log row id, written BEFORE the result was returned. */
  logId: number;
}

/**
 * SEEDS FOR THE WAIVER SCORER, and why there are eight rather than two.
 *
 * Every move is simulated under COMMON RANDOM NUMBERS, so the statistic that decides it is the
 * spread of the PER-SEED deltas -- and with two seeds that spread has ONE degree of freedom, which
 * is not an estimate of anything. The verdict was therefore falling back on an unpaired binomial
 * floor 20-140x too wide, and every candidate in week 3 of 2026 was reported "does not clear the
 * noise floor" while sitting 3 to 75 paired standard errors from zero.
 *
 * MORE SEEDS BEAT MORE TRIALS PER SEED, for a fixed simulation budget. With n seeds of t trials the
 * variance of the mean paired delta is (within/t + between)/n: raising n shrinks BOTH terms, while
 * raising t shrinks only the first. Eight seeds of 250 trials therefore dominates two of 500 on
 * precision as well as on degrees of freedom, at twice the total simulations rather than four
 * times -- which is the cost actually paid for the fix.
 *
 * Arbitrary but FIXED values: a seed set that moved run to run would make two identical questions
 * give two different answers, and the point of common random numbers is that they do not.
 */
export const WAIVER_SEEDS = [7, 101, 211, 307, 401, 509, 601, 701];
export const WAIVER_TRIALS_DEFAULT = 250;

const pct = (n: number) => `${n.toFixed(2)}%`;
const pp = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(2)}pp`;

/** LABEL A PLAYOFF-WEEK QUANTITY FROM THE LEAGUE'S OWN WEEKS, never from a literal. Three summaries
 *  below used to print "wk15-17" no matter what the format block said; this league's playoff weeks
 *  are 14/15/16, so every trade, waiver and depth number was tagged with weeks it was not measured
 *  over. `playoffSos` (below) already derived its label this way -- these three simply did not.
 *  Contiguous runs render as "wk14-16", anything else as "wk14/16/17", and an empty format block as
 *  a name rather than an invented range. */
const poWks = (a: C.Assumptions): string => {
  const w = [...(a.playoffWeeks ?? [])].sort((x, y) => x - y);
  if (!w.length) return "the playoff weeks";
  const contiguous = w.every((n, i) => i === 0 || n === w[i - 1] + 1);
  return w.length > 1 && contiguous ? `wk${w[0]}-${w[w.length - 1]}` : `wk${w.join("/")}`;
};

/** The caveat sentence every summary ends with. An Assistant that quotes the headline number and
 *  drops this is quoting a number without its assumptions, which is the whole failure mode. */
export function caveat(a: C.Assumptions): string {
  const bits = [
    // WHICH LEAGUE, FIRST (I-7). With two leagues in one store the headline number was quotable with
    // nothing anywhere saying whose it was; the scoring key makes "this is the Yahoo number" checkable
    // against `data/formats/<key>/` rather than merely asserted.
    a.artifact.leagueId
      ? `league ${a.artifact.leagueId}${a.artifact.platform ? ` (${a.artifact.platform})` : ""}${a.artifact.scoringKey ? ` scoring ${a.artifact.scoringKey}` : ""}`
      : "league UNSTAMPED (a hand-built context)",
    a.schedule === "real" ? "REAL schedule" : "GENERATED schedule (not this league's actual matchups)",
    a.basis === "simulation" ? `${a.trials} trials x ${a.seeds?.length ?? 0} seed(s)` : a.basis === "market" ? "solved from posted betting lines" : "point projections, no simulation",
    `board ${a.artifact.season} (${a.artifact.boardRows} rows)`,
    // WHICH QUANTITY WAS MAXIMISED, in the caveat itself. A delta quoted without its objective is a
    // number the reader will attach to whichever objective he already had in mind, which for this
    // league is always the championship -- the one the simulator has no measured skill on.
    `ranked on ${a.objective.primary} (${a.objective.regime} regime)`,
    // THE SEASON SO FAR (D18). A September number and an October number look identical without this.
    a.played
      ? (a.played.weeks > 0
        ? `from wk${a.played.nextWeek}: standings seeded from ${a.played.weeks} settled week(s), ROS lines blend K=${a.played.rosBlendK} on ${a.played.rosApplied} men`
        // NOT SEEDED is two different facts and they must not read the same. "no settled week yet" is
        // September; `seedBlocked` is "weeks HAVE been played and this league's results are not in the
        // store", which is a caveat on the number, not a description of the calendar.
        : a.played.seedBlocked
          ? `NOT SEEDED: ${a.played.seedBlocked}`
          : "no settled week yet: full-season simulation from preseason lines")
      : "season-so-far unknown",
  ];
  // FEED FRESHNESS, ON EVERY VERB. It used to reach ZERO of the ten -- a store whose ESPN cache had
  // been frozen for nine days produced output indistinguishable from one synced a minute ago. It is
  // appended OUTSIDE the bracket and only when something is actually stale: a DEGRADED banner on
  // every run is wallpaper within a week, and the next real staleness scrolls past unread.
  const stale = a.feeds ? stalenessCaveat(a.feeds) : null;
  return `[${bits.join("; ")}]${stale ? `
${stale}` : ""}`;
}

function summarize(verb: CopilotVerb, r: unknown): string {
  switch (verb) {
    case "season_odds": {
      const x = r as C.SeasonOddsResult;
      const top = x.teams.slice(0, 3).map((t) => `${t.name} ${pct(100 * t.playoffs)} playoffs`).join(", ");
      return `US: ${pct(100 * x.us.playoffs)} PLAYOFFS (the primary objective), ${pct(100 * x.us.champion)} title (random = ${x.randomTitlePct}%). ` +
        `Regime: ${x.objective.regime} (threshold ${x.objective.thresholdPct}% playoff probability). Field leaders: ${top}. ${caveat(x.assumptions)}`;
    }
    case "lineup_recommend": {
      const x = r as C.LineupResultJson;
      const empties = x.starters.filter((s) => s.name === "(empty)").length;
      // THE MARGIN, IN THE SUMMARY (WP19). A reader handed a total and a list of names cannot see
      // that two of the slots were coin flips inside a 22-point band; the three tightest contests
      // are printed with the seated man's own p10-p90 so the summary and the JSON say the same
      // thing. Nothing here changes a number -- it reports what the recommendation already was.
      const close = [...x.contested].sort((a2, b2) => Math.abs(a2.margin) - Math.abs(b2.margin)).slice(0, 3);
      const band = (c: C.LineupContest): string =>
        c.starter.p10 != null && c.starter.p90 != null
          ? ` inside his ${c.starter.p10.toFixed(1)}-${c.starter.p90.toFixed(1)} band` +
            (c.marginBandFrac != null ? ` (${(100 * c.marginBandFrac).toFixed(0)}% of it)` : "")
          : "";
      return `Week ${x.week}: ${x.totalProj} projected pts. ${x.starters.filter((s) => s.name !== "(empty)").map((s) => `${s.slot} ${s.name}`).join(", ")}.` +
        `${x.unavailable.length ? ` OUT/bye: ${x.unavailable.map((u) => `${u.name} (${u.reason})`).join(", ")}.` : ""}` +
        `${empties ? ` ${empties} slot(s) UNFILLABLE.` : ""}` +
        `${close.length ? ` CLOSEST CALLS: ${close.map((c) => `${c.slot} ${c.starter.name} over ${c.alternative.name} by ${Math.abs(c.margin).toFixed(2)}${band(c)}`).join("; ")}.` : ""}` +
        ` ${caveat(x.assumptions)}`;
    }
    case "waiver_targets": {
      const x = r as C.WaiverResult;
      if (!x.targets.length) return `No waiver claim scored. Base ${pct(x.basePlayoffPct)} playoffs / ${pct(x.baseTitlePct)} title. ${caveat(x.assumptions)}`;
      // D43: ranked on EXPECTED LINEUP POINTS (injuries + streaming priced); the simulated playoff
      // delta follows as context. No row is "recommended" -- see the headline below.
      const rows = x.targets.slice(0, 4).map((t) => `ADD ${t.add} (${t.pos}${t.admittedAs === "handcuff" ? `, insures ${t.insures}` : t.admittedAs === "need" ? ", depth need" : ""}) / DROP ${t.drop}: ${t.expGainPts >= 0 ? "+" : ""}${t.expGainPts.toFixed(1)} expected lineup pts rest of season; sim ${pp(t.playoffsPp)} playoffs, ${t.playoffWeekPts >= 0 ? "+" : ""}${t.playoffWeekPts.toFixed(1)} pts in ${poWks(x.assumptions)}, ${pp(t.titlePp)} title${t.clearsNoise ? "" : " (inside noise)"}, FAAB ~${t.faab}`).join("; ");
      /**
       * A HANDCUFF'S NUMBER IS NOT A VERDICT ON THE HANDCUFF, and saying nothing would be worse than
       * the blindness it replaced: "never considered" at least looks like silence, while a confident
       * -1.4pp looks like the simulator weighed the insurance and declined it. It did not.
       *
       * The season simulator draws NFL teammates through a Gaussian copula keyed by position pair,
       * and in `data/correlation-model.json` EVERY same-position pair is exactly zero -- RB-RB 0.00,
       * TE-TE 0.00, WR-WR 0.00. Two backs on one NFL team are sampled INDEPENDENTLY, and so is every
       * other handcuff pair, at every position. So the event that gives a handcuff all his value
       * (the lead is out, the backup is elevated) has no representation in the model: the lead's bad
       * weeks and the backup's good weeks never coincide by construction. A bench handcuff can
       * therefore only ever cost the man he displaces, and his delta is bounded above by roughly
       * zero WHATEVER he is worth in reality.
       *
       * Those zeros are not an oversight -- `teammateCorr` (src/draft/bootstrap.ts) sets them so two
       * receivers on one team stop entering the copula as the SAME MAN, which was producing singular
       * matrices. Fixing that broke this, and nothing connected the two facts until now.
       *
       * `depth-risk` answers the conditional question directly -- it REMOVES the lead and reprices
       * through HANDCUFF_MODEL -- so it is the verb to read for insurance value until the simulator
       * can express the coupling.
       */
      const hc = x.targets.filter((t) => t.admittedAs === "handcuff");
      const hcNote = hc.length
        ? ` ${hc.length} candidate(s) are HANDCUFFS to our own starters (${hc.map((t) => `${t.add} behind ${t.insures}`).join(", ")}).` +
          ` Since D40 the season sim RE-TIMES a backup's season into the weeks his lead misses (fitted per position, e.g. RB x1.66), so these rows price the insurance in EXPECTATION -- weighted by how often the lead actually misses. That is the right number for a claim, and it is small unless the lead is fragile; ff depth-risk --player <starter> gives the CONDITIONAL value (lead already out).` +
          ` A same-team backup also shares his lead's BYE, which he cannot cover.`
        : "";
      // THE FLOOR THAT DECIDED THE VERDICTS. This printed the UNPAIRED binomial floor (3.98pp in week 3)
      // while every row's `clearsNoise` was judged against the PAIRED one (0.41pp) -- so the headline
      // said nothing could clear it while rows without "(inside noise)" had. Quote the paired bar.
      const pf = x.noiseBasis === "paired-2.9se" ? x.targets.find((t) => t.pairedFloorPp != null)?.pairedFloorPp : null;
      // D43: THE DEFAULT IS TO STAND PAT. Every waiver rule tested -- this ranking at >= 10 included
      // (-1.56 pts/decision) -- failed to beat holding once the replay priced streaming; the hindsight
      // control gained +31.8, so the value is there but no ex-ante rule has found it.
      return `DEFAULT: STAND PAT unless you know something these numbers cannot see (a role change, a long-term injury) -- no waiver rule beat standing pat in the 2018-2025 replay once streaming was priced (D43). ` +
        `Ranked on EXPECTED LINEUP POINTS over the rest of the regular season, pricing future injuries (depth covers a missed start) and streaming (a bye costs only the gap to a free agent that week); the number EXPLAINS each claim, it does not recommend one. The simulated playoff delta below has no measured skill. ` +
        `Base ${pct(x.basePlayoffPct)} playoffs / ${pct(x.baseTitlePct)} title; noise floor ${pf != null ? `${pf}pp (paired, the bar each row is judged on; unpaired ${x.noiseFloorPp}pp)` : `${x.noiseFloorPp}pp`}. ${rows}.` +
        hcNote +
        `${x.refused.length ? ` Refused ${x.refused.length} drop(s) that leave a slot unfillable.` : ""}` +
        `${x.unavailableAdds?.length ? ` EXCLUDED ${x.unavailableAdds.length} free agent(s) who CANNOT PLAY: ` +
          `${x.unavailableAdds.slice(0, 4).map((u) => `${u.name} (${u.reason})`).join(", ")}.` : ""} ${caveat(x.assumptions)}`;
    }
    case "trade_check": {
      const x = r as C.TradeCheckResult;
      return `${x.offer.give.join(" + ")} -> ${x.offer.get.join(" + ")} with ${x.them.teamName}: us ${pp(x.us.playoffsPp)} playoffs (${x.us.se == null ? "one seed, SE not measured" : `+/-${x.us.se}`}), ` +
        `${x.us.playoffWeekPts >= 0 ? "+" : ""}${x.us.playoffWeekPts.toFixed(1)} pts in ${poWks(x.assumptions)}, ${pp(x.us.titlePp)} title; them ${pp(x.them.playoffsPp)} playoffs. ` +
        `Verdict: ${x.verdict}${x.mutual ? ", and it helps them too" : ""}. ${caveat(x.assumptions)}`;
    }
    case "trade_finder": {
      const x = r as C.TradeFinderResult;
      // "No candidates" and "the candidates were all hurt" must never print the same sentence.
      const hurt = x.skippedUnavailable
        ? ` Skipped ${x.skippedUnavailable} pairing(s) involving ${x.unavailableNames.length} player(s) who cannot play: ${x.unavailableNames.slice(0, 5).join(", ")}.`
        : "";
      if (!x.ideas.length) return `No balanced one-for-one found within a ${Math.round(100 * x.maxValueGap)}% consensus-value band (${x.candidates} candidates).${hurt} ${caveat(x.assumptions)}`;
      return `${x.candidates} balanced candidates; best: ` + x.ideas.slice(0, 4).map((i) => `${i.give} -> ${i.get} (${i.partner}) ${pp(i.playoffsPp)} playoffs / ${pp(i.titlePp)} title${i.mutual ? " MUTUAL" : i.themPlayoffsPp < 0 ? " (costs them)" : ""}`).join("; ") + `. Noise floor ${x.noiseFloorPp}pp.${hurt} ${caveat(x.assumptions)}`;
    }
    case "handcuffs": {
      const x = r as C.HandcuffResult;
      return `${x.positions.join("/")} handcuffs over ${x.weeks} weeks: ` + x.rows.slice(0, 5).map((h) => `${h.name} behind ${h.lead} -- ${h.activePerWk}/wk if out${h.ours ? " (OURS)" : h.rostered ? "" : " (FREE)"}`).join("; ") + `. ${caveat(x.assumptions)}`;
    }
    case "depth_risk": {
      const x = r as C.DepthRiskResult;
      return `Losing ${x.player.name} costs ${pp(x.costPp)} of PLAYOFF probability (${pct(x.basePlayoffPct)} -> ${pct(x.withoutPlayoffPct)}), ` +
        `${x.costPlayoffWeekPts.toFixed(1)} pts in ${poWks(x.assumptions)}, and ${pp(x.costTitlePp)} of title probability; noise floor ${x.noiseFloorPp}pp. Best insurance: ` +
        x.insurance.slice(0, 3).map((i) => `${i.name} (${i.free ? "free agent" : i.from}) recovers ${pp(i.recoversPp)} playoffs`).join("; ") + `. ${caveat(x.assumptions)}`;
    }
    case "power_rankings": {
      const x = r as C.PowerResult;
      // RANKED ON THE BLEND, and the summary says so: the preseason total is printed beside it
      // because the two disagree once a season is under way, and a reader quoting one without the
      // other is quoting a preseason opinion as a current standing.
      return `We are #${x.ourRank} of ${x.rows.length} on REST-OF-SEASON strength ` +
        `(league mean ${x.leagueMeanRosPtsPerGame} pts/gm; preseason mean ${x.leagueMeanStartPts} season pts). Top: ` +
        x.rows.slice(0, 4).map((t) => `${t.rank}. ${t.team} ${t.rosPtsPerGame}/gm (preseason ${t.startPts}) / ${t.titlePct}% title`).join("; ") +
        `. Ranked on ${x.rankedOn}. ${caveat(x.assumptions)}`;
    }
    case "stream_recommend": {
      const x = r as C.StreamRecommendResult;
      const who = x.start ? `START ${x.start.name} (${x.start.proj} pts, p10 ${x.start.p10}, p90 ${x.start.p90}` +
        `${x.start.pZero == null ? "" : `, P(zero) ${x.start.pZero.toFixed(2)}`})` : "we have NOBODY startable there";
      const claim = x.add
        ? ` ADD ${x.add.add} / DROP ${x.add.drop}${x.add.legal ? "" : " -- ILLEGAL"}: ` +
          `${x.add.gainPts >= 0 ? "+" : ""}${x.add.gainPts.toFixed(1)} pts this week${x.add.why ? ` (${x.add.why})` : ""}.`
        : " No free player at this position beats what we already have.";
      // AVAILABLE free men only: a defence on bye listed as "best free" is the same wrong advice as
      // recommending him (2026-10-13). The JSON `pool` keeps them, flagged in `unavailable`.
      const freeOk = x.pool.filter((p) => p.unavailable == null);
      const nOut = x.pool.length - freeOk.length;
      const top = freeOk.slice(0, 3).map((p) => `${p.name} ${p.proj}`).join(", ");
      return `Week ${x.week} ${x.pos}: ${who}.${claim}` +
        `${top ? ` Best free: ${top}.` : ""}` +
        `${nOut ? ` (${nOut} listed free man/men skipped: bye or OUT.)` : ""}` +
        `${x.refused.length ? ` Refused ${x.refused.length} drop(s) that leave a slot unfillable.` : ""} ${caveat(x.assumptions)}`;
    }
    case "playoff_sos": {
      const x = r as C.SosResult;
      return `Weeks ${x.playoffWeeks.join("/")} (${x.pricedPlayoffGames} of ${x.playoffGames} games priced so far). ` +
        x.players.slice(0, 5).map((p) => `${p.name} ${p.nflTeam ?? "?"} SOS ${p.sos ?? "?"} (rk ${p.rank ?? "?"}), ${p.costPerWeek == null ? "no slope for " + p.pos : `${p.costPerWeek > 0 ? "-" : "+"}${Math.abs(p.costPerWeek).toFixed(2)} pts/wk`}`).join("; ") +
        `. ${caveat(x.assumptions)}`;
    }
  }
}

/** Build the shared context once. Exposed so a caller running several verbs pays for it once. */
export async function copilotContext(schedule: CopilotArgs["schedule"] = "auto", leagueId?: string | null, dbPath?: string): Promise<SimContext> {
  return loadSimContext({ schedule, leagueId, dbPath });
}

function dispatch(verb: CopilotVerb, ctx: SimContext, a: CopilotArgs, dbPath?: string, leagueId?: string | null): unknown {
  const provenance = S.loadProvenance(dbPath, leagueId);
  const base = { provenance, trials: a.trials, seed: a.seed };
  switch (verb) {
    case "season_odds":
      return C.seasonOdds(ctx, { ...base, trials: a.trials ?? 2000 });
    case "lineup_recommend": {
      const wk = a.week ?? S.currentWeek(dbPath, new Date(), leagueId).week;
      // THE LOCKS ARE THE ASKED WEEK'S, NOT THE CONTEXT'S (2026-11-30). `ctx.week` is the context's
      // own week (the next unsettled one), and its kickoff locks were applied to whatever week was
      // asked. Asking for week 13 while week 12 was still open locked EVERY week-12 team, so a man on
      // bye or OUT in week 13 sat "locked" in his starter slot and the availability guard threw.
      // Re-read the kickoff state for `wk`; availability is kept from the context so `--status`
      // overrides survive.
      if (wk !== ctx.week.week) {
        const db = openDb(dbPath);
        try {
          const lg = resolveLeagueContext(db, leagueId).leagueId;
          const ws = loadWeekState(db, { season: ctx.season, week: wk, leagueId: lg });
          ctx = { ...ctx, week: { ...ws, availability: ctx.week.availability } };
        } finally { db.close(); }
      }
      const objective = a.objective ?? "expected";
      // The weekly projector, routed through `WEEKLY_SERVE` per position. `null` when there is no
      // artifact or no feature row for this week; `lineupRecommend` then falls back to the season
      // line and says so in `assumptions.basisNote` rather than silently.
      //
      // The `winprob` arm needs BANDS as well as means, and takes both from ONE call so a mean and
      // its own p10/p90 cannot come from two different reads of the table.
      // BANDS ARE LOADED FOR BOTH OBJECTIVES NOW (WP19). They used to be fetched only for `winprob`,
      // which needs them to have a distribution at all -- but the expected-points serve needs them
      // too, to say how close its tightest call is (`LineupContest`). Without them the margin is a
      // bare number of points with nothing to read it against, and the caveat has to say so. Still
      // ONE call, so a mean and its own p10/p90 cannot come from two different reads of the table.
      const withBands = S.loadWeeklyBands(ctx.season, wk, dbPath, leagueId);
      const weekly = withBands?.weekly ?? undefined;
      // The week's NFL schedule as team -> opponent, for the DST same-game conflict flag. Absent rows
      // (a week the model table has not built) leave the map empty, and the flag simply does not fire.
      const nflOpp = new Map<string, string>();
      // WHICH FEATURE COLUMNS ARE DARK AT THIS SERVE (WP17). A NULL is a legal serve value under
      // D19 -- the model falls back on its declared missing-value and, in the limit, on the season
      // line anchor -- so a dark feed produces a lineup that looks exactly like a healthy one. It
      // cost -0.71 points per lineup per week for the whole of 2026 before anyone queried a single
      // week by hand (docs/weekly-missingness-ablation-2026-09-16.md). The caveat now NAMES the
      // columns, so a reader can tell a degraded lineup from a full one without running a script.
      const dark: string[] = [];
      let routeImputed = 0;
      // WHO IS ALREADY PLAYING is now on the CONTEXT (`ctx.week`), assembled once by
      // `loadSimContext` -- it used to be read here, at this one call site, which is precisely why
      // the other nine verbs had none of it. Only the two COUNTS the caveat prints are read out.
      const kickedOff = ctx.week.locked;
      const scheduled = ctx.week.scheduledTeams;
      const finished = finishedTeams(ctx.week);
      const finishedByScore = ctx.week.finished.byScore.size;
      {
        const db = openDb(dbPath);
        try {
          for (const r of db.prepare(
            "SELECT DISTINCT team, opponent FROM feat_player_week_model WHERE season=? AND week=? AND team IS NOT NULL AND opponent IS NOT NULL",
          ).all(ctx.season, wk) as { team: string; opponent: string }[]) {
            nflOpp.set(String(r.team).toUpperCase(), String(r.opponent).toUpperCase());
          }
          for (const c of liveWeekCoverage(db, ctx.season, wk)) if (c.status === "dark") dark.push(c.column);
          // D53: a route share served from the snap proxy is not "dark" to the tripwire, so it is
          // named here instead -- the caveat must still say the column is not charted data.
          const part = db.prepare("SELECT COUNT(*) AS c FROM raw_participation WHERE season = ?").get(ctx.season) as { c: number } | undefined;
          const filled = db.prepare("SELECT COUNT(*) AS c FROM feat_player_week_model WHERE season = ? AND week = ? AND prior_route_share IS NOT NULL").get(ctx.season, wk) as { c: number } | undefined;
          if (!part?.c && filled?.c) routeImputed = filled.c;
        } catch { /* an old store without the model table says nothing rather than failing a lineup */ }
        finally { db.close(); }
      }
      const res = C.lineupRecommend(ctx, wk, {
        provenance, weekly,
        objective, bands: withBands?.bands, nflOpp,
        winprob: { sims: a.trials ?? 8000, seed: a.seed ?? 7 },
      });
      if (scheduled) {
        res.assumptions.basisNote = `${res.assumptions.basisNote ?? ""}; ${kickedOff.size} of ${scheduled} ` +
          `NFL teams have kicked off in week ${wk}` +
          (kickedOff.size
            ? ` (${[...kickedOff].sort().join(", ")}) -- rostered men on those teams are LOCKED where they sit and ` +
              `the lineup below cannot move them. ${finished.size} of those teams have FINISHED` +
              (finishedByScore < finished.size
                ? ` (${finishedByScore} from a stored final score, ${finished.size - finishedByScore} ASSUMED finished ` +
                  "because four hours have passed since kickoff and no score has been ingested)"
                : " (from stored final scores)") +
              "; their men are priced at what they actually scored. Anyone locked but still PLAYING keeps his projection."
            : " -- nothing is locked, so every slot is still movable.");
      }
      // AN ARTIFACT THAT DID NOT LOAD IS NAMED, WITH ITS REASON (review 2026-09-24, W1). A refused
      // artifact (failed golden check) used to be swallowed: its positions fell back to the season
      // line while the serve assumption still named the file, so the note described a model that
      // produced none of the numbers.
      const why = withBands?.missingWhy ?? {};
      if (Object.keys(why).length) {
        res.assumptions.basisNote = `${res.assumptions.basisNote ?? ""}; WEEKLY MODEL NOT LOADED for ` +
          Object.entries(why).map(([p, w]) => `${p} (${w})`).join(", ") +
          " -- those positions are priced on the season-line fallback, not the weekly model.";
      }
      if (routeImputed) {
        res.assumptions.basisNote = `${res.assumptions.basisNote ?? ""}; prior_route_share is IMPUTED from prior_snap_share ` +
          `on ${routeImputed} rows (D53 proxy:snap -- nflverse published no ${ctx.season} participation file). ` +
          "Measured as an imputation fix (~+0.07 pts/lineup/week), not route information.";
      }
      if (dark.length) {
        res.assumptions.basisNote = `${res.assumptions.basisNote ?? ""}; DEGRADED -- ${dark.length} model ` +
          `feature(s) are 100% ABSENT at this week and were populated at the same week in prior seasons: ` +
          `${dark.join(", ")}. The projector serves each as its declared missing value, so these totals ` +
          "lean harder on the season-line anchor than a normal week's do.";
      }
      // THE EXPERT CONSENSUS, CHECKED ON THE MEN WE ARE ACTUALLY STARTING.
      //
      // `liveWeekCoverage` above only reports a column that is 100% ABSENT across the week, which is
      // the right alarm for a dead FEED and the wrong one for this. `ecr_wk_rank` is live-scraped,
      // the feed publishes only its latest scrape, and a missed week CANNOT be backfilled -- so its
      // coverage is partial by nature (2026: wk1 0%, wk2 82.5%, wk3 69.1%). A week where the scrape
      // was skipped for half the league still reads as "present" to a 100%-absent test, and the
      // starters it silently dropped are exactly the ones a lineup turns on.
      //
      // It is singled out from the other 25 because it is the ONLY weekly feature this repo has ever
      // admitted, at +0.04134 pooled CRPS -- 19x the floor its rivals were measured against. A
      // starter missing it is being projected with materially less information than the fitted model
      // assumed, and the caveat says so by name rather than in aggregate.
      //
      // A caveat ONLY: no projection, ranking or slot changes here.
      try {
        const db = openDb(dbPath);
        try {
          const have = new Set(
            (db.prepare(
              "SELECT name FROM feat_player_week_model WHERE season=? AND week=? AND ecr_wk_rank IS NOT NULL",
            ).all(ctx.season, wk) as { name: string }[]).map((r) => String(r.name)),
          );
          // Only skill positions: the panel does not rank K or DST, so flagging them would cry wolf
          // every week and train the reader to ignore the line.
          const missing = res.starters
            .filter((s) => ["QB", "RB", "WR", "TE"].includes(s.pos) && !have.has(s.name))
            .map((s) => `${s.name} (${s.pos})`);
          if (missing.length) {
            res.assumptions.basisNote = `${res.assumptions.basisNote ?? ""}; ${missing.length} STARTER(S) ` +
              `CARRY NO WEEKLY EXPERT CONSENSUS: ${missing.join(", ")}. That column is the only weekly ` +
              "feature ever admitted here (+0.04134 CRPS, 19x the floor); where it is absent the projection " +
              "leans on the season-line anchor instead. A man who is OUT is legitimately unranked -- but a " +
              "healthy starter missing it means the `rankings` routine did not run for this week, and a " +
              "missed scrape cannot be backfilled.";
          }
        } finally { db.close(); }
      } catch { /* a store without the column says nothing rather than failing a lineup */ }
      return {
        ...res,
        weekSource: a.week != null ? "caller" : S.currentWeek(dbPath, new Date(), leagueId).source,
      };
    }
    case "waiver_targets":
      // `leagueId` + `acquisition` (I-4): the fitted artifact is resolved for THIS league, every live
      // FAAB read is filtered to it, and the budget/process day come from the league's OWN rules
      // rather than from an ESPN assumption. A league with no fitted model gets `faabBasis: "rule"`
      // naming the artifact it would need, instead of another room's measurement.
      // AVAILABILITY IS PASSED (2026-09-18). Without it this verb recommended bidding FAAB on a man
      // on injured reserve -- it built its add pool from the board and never asked who could play.
      return C.waiverTargets(ctx, { provenance, trials: a.trials ?? WAIVER_TRIALS_DEFAULT, seeds: a.seed != null ? [a.seed] : WAIVER_SEEDS, adds: a.limit ?? 4, dropsPerAdd: 3, handcuffAdds: a.handcuffAdds, positions: a.positions, faabBudget: S.loadFaabBudget(dbPath, leagueId), leagueId: leagueId ?? provenance.leagueId, acquisition: S.loadAcquisition(dbPath, leagueId), dbPath });
      // THE WEEKLY-PROJECTOR SHORTLIST IS NOT WIRED, AND THAT IS A DECISION. Passing
      // `weekly: S.loadWeeklyBands(...)?.weekly` here ranks the pool by the weekly artifact, which
      // on `backtestWaivers` scores 8.07 realised ppg against value-over-replacement's 5.12 -- and
      // that apparent win is a POSITIONAL-MIX ARTIFACT, not skill. See docs/validation.md
      // (2026-09-23): the harness scores RAW points per game, quarterbacks realise 11.52 against
      // 6.61 for backs, and the artifact arm picks 54% QBs against the room's 13%. Mix alone
      // predicts 9.14 for those picks; it delivered 8.07, so WITHIN position it is worse than the
      // room. VOR exists precisely to stop an all-QB shortlist and it is doing its job. The seam
      // stays on `waiverTargets` for experiments; production keeps VOR.
    case "trade_check":
      return C.tradeCheck(ctx, { give: a.give ?? [], get: a.get ?? [] }, { provenance, trials: a.trials ?? 1600, seeds: a.seed != null ? [a.seed] : [7, 101] });
    case "trade_finder":
      // AVAILABILITY IS PASSED (2026-09-18), the same gap the waiver verb had: this paired every man
      // against every man without asking whether either could play.
      return C.tradeFinder(ctx, { provenance, values: S.loadConsensusValues(dbPath, leagueId), trials: a.trials ?? 1200, seed: a.seed ?? 7, limit: a.limit ?? 8, maxGap: a.maxGap, positions: a.positions });
    case "handcuffs": {
      const positions = a.positions ?? ["RB"];
      const { depth, poolSize, vm } = S.loadDepth(positions, dbPath, leagueId);
      // THE HORIZON IS THE LEAGUE'S SEASON, NOT THE NFL'S (D25, 2026-09-16). `handcuffBoard`'s own
      // header says `weeks` is "the REMAINING horizon" -- how long this backup still has to pay off --
      // and that question ends when OUR season ends: ESPN 462233's last playoff week is 16, Yahoo
      // 129048's is 17. Using `NFL_WEEKS` counted week 17 for an ESPN league whose title is already
      // decided by then, so every row was quoted over a horizon a week longer than it has, and the
      // remaining-weeks arithmetic at `--week W` was off by one all season. `leagueSeasonWeeks` reads
      // the league's own format block (playoff weeks, with regWeeks as the fallback), so a league that
      // does run to week 17 is unchanged. Magnitudes move by 17/16 = 1.0625 here; the ORDER does not,
      // because `weeks` divides every row's `basePerWk`/`activePerWk` alike.
      const horizon = C.leagueSeasonWeeks(ctx);
      return C.handcuffs(ctx, { provenance, depth, vm, poolSize, positions, weeks: a.week != null ? Math.max(1, horizon - a.week + 1) : horizon, freeOnly: a.freeOnly });
    }
    case "depth_risk":
      if (!a.player) throw new Error("depth_risk needs a player name");
      return C.depthRisk(ctx, a.player, { provenance, trials: a.trials ?? 1000, seeds: a.seed != null ? [a.seed] : [7, 101], insurers: a.limit ?? 4 });
    case "power_rankings":
      return C.powerRankings(ctx, { ...base, trials: a.trials ?? 2000 });
    case "playoff_sos": {
      // `regWeeks` is deliberately NOT passed: playoffSos takes the bracket weeks straight from the
      // format block unless a caller overrides them, and passing the number here would send it back
      // down the `regWeeks + 1 .. 17` derivation -- which produces a FOUR-week bracket under this
      // league's 13-week season and a three-week one under its old 14-week season.
      const { games } = S.loadGames(dbPath, leagueId);
      return C.playoffSos(ctx, { provenance, games, teamOf: S.loadTeamOf(dbPath) });
    }
    case "stream_recommend": {
      const pos = String(a.pos ?? a.positions?.[0] ?? "").toUpperCase();
      if (!pos) throw new Error("stream_recommend needs a position -- it is a one-position decision");
      const wk = a.week ?? S.currentWeek(dbPath, new Date(), leagueId).week;
      // The pool is built HERE and handed in, so copilot.ts stays pure. `loadStreamingProjection`
      // is the only path to a projection and it consults the per-position ship mapping, so there is
      // no way to reach a number without knowing which artifact produced it.
      const proj = streamProjections(ctx, wk, dbPath, S.formatModelOf(dbPath, leagueId));
      return {
        ...C.streamRecommend(ctx, wk, pos, {
          provenance,
          pool: proj.pool, limit: a.limit, artifactByPos: proj.artifactByPos,
        }),
        weekSource: a.week != null ? "caller" : S.currentWeek(dbPath, new Date(), leagueId).source,
        artifactByPos: proj.artifactByPos,
        missingArtifact: proj.missing,
      };
    }
  }
}

/**
 * Every candidate at every position for one week, in the shape `streamRecommend` takes.
 *
 * `ours` and `rostered` come from the LEAGUE (the sim context's rosters), which is the only place
 * they exist -- the weekly feature table knows who plays football, not who is on somebody's team.
 * A projected player nobody in the league can be matched to is streamable by definition, which is
 * the right default: the failure mode to avoid is calling a rostered man free, and a name that
 * matches nothing is not on a roster.
 */
function streamProjections(ctx: SimContext, week: number, dbPath: string | undefined, model: import("../data/formatResolve.js").ModelHandle): {
  pool: C.StreamPlayer[]; artifactByPos: Record<string, string>; missing: string[];
} {
  const p = loadStreamingProjection(ctx.season, week, dbPath, model);
  if (!p) return { pool: [], artifactByPos: {}, missing: [] };
  const ourNames = new Set(ctx.teams[ctx.meIdx].roster.map((r) => C.lineupNameKey(r.name)));
  const leagueNames = new Set(ctx.teams.flatMap((t) => t.roster.map((r) => C.lineupNameKey(r.name))));
  const pool = p.rows.map((r) => {
    const k = C.lineupNameKey(r.name);
    return {
      name: r.name, pos: r.pos, team: r.team,
      ...(r.opponent !== undefined ? { opponent: r.opponent } : {}),
      proj: Math.round(r.mean * 100) / 100,
      p10: Math.round(r.p10 * 100) / 100,
      p90: Math.round(r.p90 * 100) / 100,
      pZero: r.pZero == null ? null : Math.round(r.pZero * 1000) / 1000,
      ours: ourNames.has(k), rostered: leagueNames.has(k),
      unavailable: null as string | null,
      artifact: r.artifact,
    };
  });
  return { pool, artifactByPos: p.artifactByPos, missing: p.missing };
}

/**
 * Run one verb, LOG IT, and hand back the result plus its summary.
 *
 * The order is the whole point and matches D3: a `planned` row goes in before the work starts, so a
 * verb that crashes or hangs still leaves a trace of having been asked; the row is completed with
 * `recommended` and the summary before the caller is given anything. There is no return path that
 * skips the write. `test/copilot-actions.test.ts` fault-injects exactly that -- a variant that
 * returns without logging -- so the assertion is known to be able to fail.
 */
export async function runCopilot(
  verb: CopilotVerb,
  args: CopilotArgs = {},
  opts: { dbPath?: string; ctx?: SimContext } = {},
): Promise<CopilotRun> {
  if (!COPILOT_VERBS.includes(verb)) throw new Error(`unknown copilot verb "${verb}". Valid: ${COPILOT_VERBS.join(", ")}`);
  const db = openDb(opts.dbPath);
  // THE ACTION LOG ROW CARRIES THE LEAGUE (I-7). `action_log.league_id` exists since WP2 and
  // `logAction` defaults it to the ACTIVE league -- which is wrong for exactly the call this file
  // exists to make possible, `--league <other>`. Naming it here means the audit trail says which
  // league a recommendation was about even when it was not the active one.
  const logId = logAction(db, { runType: "copilot", action: verb, detail: { args }, leagueId: args.league ?? undefined });
  try {
    // RESOLVE THE LEAGUE ONCE, HERE, and thread it: the context, the provenance stamp, the current
    // week, the FAAB scale and the consensus values all now come from the same id. An unknown
    // `--league`/`league` throws out of `resolveLeagueContext`, and the throw is logged (below) rather
    // than silently answering for the active league.
    const leagueId = args.league;
    if (leagueId != null) resolveLeagueContext(db, leagueId);          // validates; throws by name
    const ctx = withStatusOverrides(opts.ctx ?? await copilotContext(args.schedule, leagueId, opts.dbPath), args.status);
    const result = dispatch(verb, ctx, args, opts.dbPath, leagueId);
    const summary = summarize(verb, result);
    // WRITTEN BEFORE THE RETURN, not after. `status` is `recommended` rather than `done` because
    // nothing was done -- advice was given, and the log should not claim a roster move happened.
    db.prepare("UPDATE action_log SET status=?, reason=? WHERE id=?").run("recommended", summary.slice(0, 2000), logId);
    db.close();
    return { verb, result, summary, logId };
  } catch (e) {
    db.prepare("UPDATE action_log SET status=?, reason=? WHERE id=?").run("failed", String(e).slice(0, 500), logId);
    db.close();
    throw e;
  }
}
