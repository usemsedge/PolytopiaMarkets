/**
 * Differential test: the constraint solver must produce the same Pareto
 * frontier totals as the original C++ brute-force search.
 *
 * Runs every case in tests/corpus, then a batch of random small maps. Layouts
 * are allowed to differ (many layouts share a score); the (marketTotal,
 * buildingTotal) sequence must match exactly. The JS scorer is checked against
 * the C++ scorer along the way by re-scoring the oracle's layouts.
 *
 * The border-growth frontier is checked the same way, by running the oracle
 * once per growth plan and taking the non-dominated triples of the union. That
 * is one oracle run per plan, which the exponential brute force can only afford
 * on the smallest cases, so it is limited to those.
 *
 * Cases are spread over child processes, one per core by default. A child
 * that crashes (minizinc-node.mjs describes an intermittent V8 teardown crash)
 * fails only the case it was on, which is retried once in a fresh child.
 *
 * Usage: node tools/differential-test.mjs [randomCaseCount] [seed] [--jobs=N]
 */
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadMiniZincWasm } from './minizinc-node.mjs';
import { bruteForceParetoFrontier } from './oracle.mjs';
import {
  solveParetoFrontier, solveBorderGrowthFrontier, solveMostPopulationLayout, planBorderGrowths,
  enumerateEquivalentLayouts, enumerateEquivalentConfigs,
} from '../static/market-solver.mjs';
import { forEachAdjacentTile } from '../static/market-rules.mjs';
import { TILE, UNOWNED, computeOwnership, scoreLayout } from '../static/market-rules.mjs';

const DEFAULT_RANDOM_CASE_COUNT = 200;
const DEFAULT_SEED = 1;
const WORKER_FLAG = '--case-worker';
const MAX_CRASHES_PER_CASE = 2;
const CORPUS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'corpus');

/** Random maps stay small enough for the exponential oracle to finish quickly. */
const RANDOM_MAP = Object.freeze({
  minRows: 5, maxRows: 7,
  minCols: 5, maxCols: 8,
  minCities: 1, maxCities: 3,
  minCityDistance: 2,
  borderGrowthProbability: 0.6,
  preplacedBuildingProbability: 0.2,
  preplacedMarketProbability: 0.1,
  tileWeights: [
    [TILE.EMPTY, 35], [TILE.RESOURCE, 40], [TILE.OBSTACLE, 12], [TILE.USED_RESOURCE, 13],
  ],
});

/**
 * Which cases get the border-growth check, and how deep. Each growth plan costs
 * another oracle run, and the oracle is exponential in city count: ~0.4 s at
 * three cities and ~38 s at four. Depth 2 is used rather than the app's
 * cities/3, so that plans growing two cities at once -- where the two growths
 * contest tiles -- are covered even on these small maps.
 */
const GROWTH_CHECK = Object.freeze({
  depth: 2,
  alwaysUpToCities: 2,
  sampledAtCities: 3,
  sampleEveryNthCase: 10,
});

/** Small deterministic PRNG (mulberry32) so failures are reproducible by seed. */
function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomInt(random, min, max) {
  return min + Math.floor(random() * (max - min + 1));
}

function weightedTile(random) {
  const total = RANDOM_MAP.tileWeights.reduce((sum, [, weight]) => sum + weight, 0);
  let pick = random() * total;
  for (const [tile, weight] of RANDOM_MAP.tileWeights) {
    if (pick < weight) return tile;
    pick -= weight;
  }
  return TILE.EMPTY;
}

function shuffled(random, items) {
  const result = items.slice();
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function chebyshevDistance(a, b) {
  return Math.max(Math.abs(a.row - b.row), Math.abs(a.col - b.col));
}

/**
 * Generates a random map with valid city spacing, a random capture/growth
 * order, and occasionally a preplaced building or market inside a city.
 */
function randomCase(random, caseIndex) {
  const rowCount = randomInt(random, RANDOM_MAP.minRows, RANDOM_MAP.maxRows);
  const colCount = randomInt(random, RANDOM_MAP.minCols, RANDOM_MAP.maxCols);
  const grid = Array.from({ length: rowCount }, () =>
    Array.from({ length: colCount }, () => weightedTile(random)));

  const cityCenters = [];
  const wantedCities = randomInt(random, RANDOM_MAP.minCities, RANDOM_MAP.maxCities);
  for (let attempt = 0; attempt < 50 && cityCenters.length < wantedCities; attempt++) {
    const candidate = { row: randomInt(random, 0, rowCount - 1), col: randomInt(random, 0, colCount - 1) };
    const isFarEnough = cityCenters.every((c) => chebyshevDistance(c, candidate) >= RANDOM_MAP.minCityDistance);
    if (isFarEnough) cityCenters.push(candidate);
  }
  cityCenters.forEach((center) => { grid[center.row][center.col] = TILE.CITY; });

  const actions = cityCenters.map((_, cityId) => cityId);
  cityCenters.forEach((_, cityId) => {
    if (random() < RANDOM_MAP.borderGrowthProbability) actions.push(cityId);
  });
  const actionOrder = shuffled(random, actions);

  const owner = computeOwnership(grid, cityCenters, actionOrder);
  cityCenters.forEach((_, cityId) => {
    const ownedEmpty = [];
    grid.forEach((row, r) => row.forEach((type, c) => {
      if (owner[r][c] === cityId && type === TILE.EMPTY) ownedEmpty.push({ row: r, col: c });
    }));
    if (ownedEmpty.length >= 2 && random() < RANDOM_MAP.preplacedBuildingProbability) {
      const spot = ownedEmpty.splice(Math.floor(random() * ownedEmpty.length), 1)[0];
      grid[spot.row][spot.col] = TILE.BUILDING;
    }
    if (ownedEmpty.length >= 1 && random() < RANDOM_MAP.preplacedMarketProbability) {
      const spot = ownedEmpty.splice(Math.floor(random() * ownedEmpty.length), 1)[0];
      grid[spot.row][spot.col] = TILE.MARKET;
    }
  });

  return { name: `random-${caseIndex}`, isRandom: true, grid, cityCenters, actionOrder, expected: {} };
}

function loadCorpus() {
  return fs.readdirSync(CORPUS_DIR)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => JSON.parse(fs.readFileSync(path.join(CORPUS_DIR, file), 'utf8')));
}

function formatTotals(configs) {
  return configs.map((c) => `(${c.marketTotal},${c.buildingTotal})`).join(' ');
}

function formatGrowthTotals(points) {
  return points.map((p) => `(${p.marketTotal},${p.buildingTotal},${p.borderGrowthCount})`).join(' ');
}

/** Whether `a` beats `b` on all three objectives, as market-solver.mjs defines it. */
function growthPointDominates(a, b) {
  return a.borderGrowthCount <= b.borderGrowthCount
    && a.marketTotal >= b.marketTotal
    && a.buildingTotal >= b.buildingTotal
    && (a.borderGrowthCount < b.borderGrowthCount
      || a.marketTotal > b.marketTotal
      || a.buildingTotal > b.buildingTotal);
}

/**
 * The non-dominated triples of a bag of points, deduplicated and ordered. The
 * Pareto set of a set of points is unique, so building it here in one pass is
 * an independent check on the sweep's incremental version.
 *
 * @param {{marketTotal: number, buildingTotal: number, borderGrowthCount: number}[]} points
 * @returns {object[]} The non-dominated points, fewest growths first.
 */
function nonDominatedTriples(points) {
  const seen = new Set();
  return points
    .filter((point) => !points.some((other) => growthPointDominates(other, point)))
    .filter((point) => {
      const key = formatGrowthTotals([point]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.borderGrowthCount - b.borderGrowthCount
      || b.marketTotal - a.marketTotal
      || b.buildingTotal - a.buildingTotal);
}

/**
 * How deep to search border growths for a case, or 0 to skip the check.
 *
 * @param {object} testCase - The case about to run.
 * @param {number} index - Its position in the run, used to sample slower cases.
 * @returns {number} A growth depth, or 0.
 */
function growthCheckDepth(testCase, index) {
  const cityCount = testCase.cityCenters.length;
  if (cityCount <= GROWTH_CHECK.alwaysUpToCities) return GROWTH_CHECK.depth;
  const isSampled = cityCount === GROWTH_CHECK.sampledAtCities
    && index % GROWTH_CHECK.sampleEveryNthCase === 0;
  return isSampled ? GROWTH_CHECK.depth : 0;
}

/**
 * Checks the three-dimensional frontier: it must be exactly the non-dominated
 * triples of the oracle frontiers of every growth plan, and every point must
 * re-score to what it reports against its own ownership.
 *
 * @param {object} MiniZinc - The `minizinc` namespace.
 * @param {object} testCase - The map, cities and action order.
 * @param {number} depth - Extra border growths to search.
 * @returns {Promise<string[]>} Discrepancies found.
 */
async function checkGrowthFrontier(MiniZinc, testCase, depth) {
  const { grid, cityCenters, actionOrder } = testCase;
  const problems = [];
  const { plans, existingBorderGrowthCount } = planBorderGrowths(grid, cityCenters, actionOrder, depth);

  const oraclePoints = [];
  const oracleByOwnership = new Map();
  for (const plan of plans) {
    const oracle = await bruteForceParetoFrontier(grid, cityCenters, actionOrder.concat(plan.growthCities));
    oracleByOwnership.set(ownershipSignature(plan.owner), oracle);
    for (const config of oracle) {
      oraclePoints.push({
        marketTotal: config.marketTotal,
        buildingTotal: config.buildingTotal,
        borderGrowthCount: existingBorderGrowthCount + plan.growthCities.length,
      });
    }
  }

  let solved;
  try {
    solved = await solveBorderGrowthFrontier(MiniZinc, grid, cityCenters, actionOrder,
      { maxExtraBorderGrowths: depth, includePopulationConfig: true });
  } catch (error) {
    problems.push(`growth sweep threw: ${error.message}`);
    return problems;
  }
  problems.push(...checkGrowthPopulationConfig(testCase, plans, existingBorderGrowthCount, solved));
  problems.push(...checkEquivalentGrowthPlans(plans, existingBorderGrowthCount, oracleByOwnership, solved));
  // Stopping at the cap kills the solver worker mid-solve, which can trip the
  // intermittent V8 teardown crash minizinc-node.mjs describes, so this runs
  // on the hand-written cases only.
  if (!testCase.isRandom) problems.push(...await checkCappedEquivalentListing(MiniZinc, testCase, solved[0]));
  solved = solved.filter((point) => !point.isPopulationConfig);

  const expected = formatGrowthTotals(nonDominatedTriples(oraclePoints));
  const actual = formatGrowthTotals(nonDominatedTriples(solved));
  if (actual !== formatGrowthTotals(solved)) {
    problems.push(`growth frontier is not Pareto-optimal within itself: ${formatGrowthTotals(solved)}`);
  }
  if (actual !== expected) {
    problems.push(`growth frontier mismatch over ${plans.length} plans: solver ${actual} vs oracle ${expected}`);
  }
  for (const point of solved) {
    if (point.borderGrowthCount !== existingBorderGrowthCount + point.extraBorderGrowthCities.length) {
      problems.push(`a point reports ${point.borderGrowthCount} growths but lists ${point.extraBorderGrowthCities.length} extra on top of the ${existingBorderGrowthCount} already there`);
    }
    const rescored = scoreLayout(point.layout, point.owner);
    if (rescored.marketTotal !== point.marketTotal || rescored.buildingTotal !== point.buildingTotal) {
      problems.push(`a growth point re-scores as (${rescored.marketTotal},${rescored.buildingTotal}) but reports (${point.marketTotal},${point.buildingTotal})`);
    }
  }
  problems.push(...await checkLockedCityFrontier(MiniZinc, testCase, depth, oracleByOwnership));
  return problems;
}

/**
 * The sweep's population configs must come last, fewest growths first, one
 * per growth count whose most population beats every smaller count's, each
 * with that most population and every plan at its count that reaches it.
 */
function checkGrowthPopulationConfig(testCase, plans, existingBorderGrowthCount, solved) {
  const { grid, cityCenters } = testCase;
  const populationConfigs = solved.filter((point) => point.isPopulationConfig);
  const firstPopulationIdx = solved.findIndex((point) => point.isPopulationConfig);
  if (populationConfigs.length === 0 || solved.slice(firstPopulationIdx).some((point) => !point.isPopulationConfig)) {
    return [`expected the population configs to come last; got ${populationConfigs.length}`];
  }
  const bestByCount = new Map();
  for (const plan of plans) {
    const total = bruteForceMostPopulation(grid, plan.owner, cityCenters.length);
    const growthCount = existingBorderGrowthCount + plan.growthCities.length;
    const best = bestByCount.get(growthCount);
    if (!best || total > best.total) bestByCount.set(growthCount, { total, plans: [plan.growthCities.join(',')] });
    else if (total === best.total) best.plans.push(plan.growthCities.join(','));
  }
  const expected = [];
  for (const [growthCount, best] of [...bestByCount].sort((a, b) => a[0] - b[0])) {
    if (expected.length === 0 || best.total > expected[expected.length - 1].total) expected.push({ growthCount, ...best });
  }
  const problems = [];
  const describe = (list) => list.map((entry) => `${entry.total}@${entry.growthCount}`).join(' ');
  const actualTotals = describe(populationConfigs.map((config) => ({ total: config.buildingTotal, growthCount: config.borderGrowthCount })));
  if (actualTotals !== describe(expected)) {
    return [`most population per growth count: solver ${actualTotals} vs brute force ${describe(expected)}`];
  }
  populationConfigs.forEach((config, i) => {
    problems.push(...mostPopulationLayoutProblems(grid, config, expected[i].total));
    if (config.borderGrowthCount !== existingBorderGrowthCount + config.extraBorderGrowthCities.length) {
      problems.push(`a population config reports ${config.borderGrowthCount} growths but lists ${config.extraBorderGrowthCities.length} extra`);
    }
    const listedPlans = config.equivalentGrowthPlans.map((growthCities) => growthCities.join(','));
    if (listedPlans[0] !== config.extraBorderGrowthCities.join(',')) {
      problems.push(`population config at ${config.borderGrowthCount} growths does not list its own plan first`);
    }
    if (listedPlans.slice().sort().join('|') !== expected[i].plans.slice().sort().join('|')) {
      problems.push(`population config at ${config.borderGrowthCount} growths ties plans [${listedPlans.join('|')}], brute force says [${expected[i].plans.join('|')}]`);
    }
  });
  return problems;
}

/**
 * Each frontier point must list every plan with its growth count whose oracle
 * frontier reached the same scores, its own plan first.
 */
function checkEquivalentGrowthPlans(plans, existingBorderGrowthCount, oracleByOwnership, solved) {
  const problems = [];
  for (const point of solved.filter((p) => !p.isPopulationConfig)) {
    const expected = plans
      .filter((plan) => existingBorderGrowthCount + plan.growthCities.length === point.borderGrowthCount)
      .filter((plan) => oracleByOwnership.get(ownershipSignature(plan.owner)).some((config) =>
        config.marketTotal === point.marketTotal && config.buildingTotal === point.buildingTotal))
      .map((plan) => plan.growthCities.join(','));
    const actual = point.equivalentGrowthPlans.map((growthCities) => growthCities.join(','));
    if (actual[0] !== point.extraBorderGrowthCities.join(',')) {
      problems.push(`point (${point.marketTotal},${point.buildingTotal},${point.borderGrowthCount}) does not list its own plan first`);
    }
    if (actual.slice().sort().join('|') !== expected.slice().sort().join('|')) {
      problems.push(`point (${point.marketTotal},${point.buildingTotal},${point.borderGrowthCount}) ties plans [${actual.join('|')}], oracle says [${expected.join('|')}]`);
    }
  }
  return problems;
}

/** A capped listing keeps the result's own layout first and stops at the cap. */
async function checkCappedEquivalentListing(MiniZinc, testCase, point) {
  const { grid, cityCenters, actionOrder } = testCase;
  const maxLayouts = 2;
  const listing = await enumerateEquivalentConfigs(MiniZinc, grid, cityCenters, actionOrder, point, { maxLayouts });
  const problems = [];
  const first = listing.layouts[0];
  if (!first || first.layout !== point.layout || first.extraBorderGrowthCities.join(',') !== point.extraBorderGrowthCities.join(',')) {
    problems.push('a capped equivalent listing does not start with the result\'s own layout');
  }
  if (listing.layouts.length > maxLayouts) problems.push(`a listing capped at ${maxLayouts} returned ${listing.layouts.length}`);
  return problems;
}

function ownershipSignature(owner) {
  return owner.map((row) => row.join(',')).join(';');
}

/**
 * Locks the first city that has not grown yet and checks the sweep never grows
 * it: the frontier must be exactly the non-dominated oracle points of the plans
 * that leave it alone.
 *
 * The oracle frontiers are reused from the unlocked check, looked up by
 * ownership: every plan without the locked city is also an unlocked plan, but
 * the planner may have kept a different growth set with the same borders.
 *
 * @param {object} MiniZinc - The `minizinc` namespace.
 * @param {object} testCase - The map, cities and action order.
 * @param {number} depth - Extra border growths to search.
 * @param {Map<string, object[]>} oracleByOwnership - Oracle frontier for each
 *   ownership the unlocked plans produce.
 * @returns {Promise<string[]>} Discrepancies found.
 */
async function checkLockedCityFrontier(MiniZinc, testCase, depth, oracleByOwnership) {
  const { grid, cityCenters, actionOrder } = testCase;
  const lockedCityId = cityCenters.findIndex((_, cityId) => actionOrder.filter((id) => id === cityId).length === 1);
  if (lockedCityId === -1) return [];
  const problems = [];
  const lockedCityIds = [lockedCityId];

  const { plans, existingBorderGrowthCount } =
    planBorderGrowths(grid, cityCenters, actionOrder, depth, lockedCityIds);
  if (plans.some((plan) => plan.growthCities.includes(lockedCityId))) {
    problems.push(`a growth plan grows locked city ${lockedCityId}`);
  }
  const oraclePoints = [];
  for (const plan of plans) {
    const oracle = oracleByOwnership.get(ownershipSignature(plan.owner));
    if (!oracle) {
      problems.push(`locked plan [${plan.growthCities}] has borders no unlocked plan has`);
      continue;
    }
    for (const config of oracle) {
      oraclePoints.push({
        marketTotal: config.marketTotal,
        buildingTotal: config.buildingTotal,
        borderGrowthCount: existingBorderGrowthCount + plan.growthCities.length,
      });
    }
  }

  let solved;
  try {
    solved = await solveBorderGrowthFrontier(MiniZinc, grid, cityCenters, actionOrder,
      { maxExtraBorderGrowths: depth, lockedCityIds });
  } catch (error) {
    problems.push(`locked growth sweep threw: ${error.message}`);
    return problems;
  }
  if (solved.some((point) => point.extraBorderGrowthCities.includes(lockedCityId))) {
    problems.push(`the frontier grows locked city ${lockedCityId}`);
  }
  const expected = formatGrowthTotals(nonDominatedTriples(oraclePoints));
  const actual = formatGrowthTotals(nonDominatedTriples(solved));
  if (actual !== expected) {
    problems.push(`frontier with city ${lockedCityId} locked: solver ${actual} vs oracle ${expected}`);
  }
  return problems;
}

/**
 * The most building population any layout without new markets reaches, by
 * trying every choice of at most one new building per city. Cities that
 * already have a building keep it and get no other; markets on the map stay.
 *
 * @param {number[][]} grid - Tile types per cell.
 * @param {number[][]} owner - Owner per cell from computeOwnership.
 * @param {number} cityCount - Number of cities.
 * @returns {number} The best building total.
 */
function bruteForceMostPopulation(grid, owner, cityCount) {
  const choicesByCity = Array.from({ length: cityCount }, () => [null]);
  const hasBuilding = new Array(cityCount).fill(false);
  grid.forEach((row, r) => row.forEach((type, c) => {
    const cityId = owner[r][c];
    if (cityId === UNOWNED) return;
    if (type === TILE.BUILDING) hasBuilding[cityId] = true;
    if (type === TILE.EMPTY || type === TILE.RESOURCE) choicesByCity[cityId].push([r, c]);
  }));
  const layout = grid.map((row) => row.slice());
  let best = 0;
  const walk = (cityId) => {
    if (cityId === cityCount) {
      best = Math.max(best, scoreLayout(layout, owner).buildingTotal);
      return;
    }
    for (const choice of hasBuilding[cityId] ? [null] : choicesByCity[cityId]) {
      if (choice) layout[choice[0]][choice[1]] = TILE.BUILDING;
      walk(cityId + 1);
      if (choice) layout[choice[0]][choice[1]] = grid[choice[0]][choice[1]];
    }
  };
  walk(0);
  return best;
}

/**
 * Above this many candidate layouts a map is too big to list by brute force,
 * and its equivalent-layout check is skipped.
 */
const MAX_BRUTE_FORCE_LAYOUTS = 150000;

/**
 * Every legal layout of a map, by trying each choice of at most one new
 * building and one new market per city: a new building needs an uncovered
 * adjacent resource, a new market an adjacent building. What is already on the
 * map stays.
 *
 * @param {number[][]} grid - Tile types per cell.
 * @param {number[][]} owner - Owner per cell from computeOwnership.
 * @param {number} cityCount - Number of cities.
 * @param {boolean} isPlacingMarkets - Whether new markets may be placed.
 * @returns {{signature: string, marketTotal: number, buildingTotal: number}[]|null}
 *   Each legal layout and its score, or null if the map has too many to try.
 */
function bruteForceLayouts(grid, owner, cityCount, isPlacingMarkets) {
  const tilesByCity = Array.from({ length: cityCount }, () => []);
  const hasBuilding = new Array(cityCount).fill(false);
  const hasMarket = new Array(cityCount).fill(false);
  grid.forEach((row, r) => row.forEach((type, c) => {
    const cityId = owner[r][c];
    if (cityId === UNOWNED) return;
    if (type === TILE.BUILDING) hasBuilding[cityId] = true;
    if (type === TILE.MARKET) hasMarket[cityId] = true;
    if (type === TILE.EMPTY || type === TILE.RESOURCE) tilesByCity[cityId].push([r, c]);
  }));
  const choicesByCity = tilesByCity.map((tiles, cityId) => {
    const buildings = hasBuilding[cityId] ? [null] : [null, ...tiles];
    const markets = hasMarket[cityId] || !isPlacingMarkets ? [null] : [null, ...tiles];
    return buildings.flatMap((building) => markets
      .filter((market) => !building || !market || building !== market)
      .map((market) => ({ building, market })));
  });
  const candidateCount = choicesByCity.reduce((product, choices) => product * choices.length, 1);
  if (candidateCount > MAX_BRUTE_FORCE_LAYOUTS) return null;

  const rowCount = grid.length;
  const colCount = grid[0].length;
  const layout = grid.map((row) => row.slice());
  const newBuildings = [];
  const newMarkets = [];
  const results = [];
  const isLegal = (buildingLevel) => newBuildings.every(([r, c]) => buildingLevel[r][c] >= 1)
    && newMarkets.every(([r, c]) => {
      let isNextToBuilding = false;
      forEachAdjacentTile(rowCount, colCount, r, c, (ar, ac) => {
        if (layout[ar][ac] === TILE.BUILDING && owner[ar][ac] !== UNOWNED) isNextToBuilding = true;
      });
      return isNextToBuilding;
    });
  const walk = (cityId) => {
    if (cityId === cityCount) {
      const score = scoreLayout(layout, owner);
      if (!isLegal(score.buildingLevel)) return;
      results.push({
        signature: layout.map((row) => row.join(',')).join(';'),
        marketTotal: score.marketTotal,
        buildingTotal: score.buildingTotal,
      });
      return;
    }
    for (const { building, market } of choicesByCity[cityId]) {
      if (building) { layout[building[0]][building[1]] = TILE.BUILDING; newBuildings.push(building); }
      if (market) { layout[market[0]][market[1]] = TILE.MARKET; newMarkets.push(market); }
      walk(cityId + 1);
      if (building) { layout[building[0]][building[1]] = grid[building[0]][building[1]]; newBuildings.pop(); }
      if (market) { layout[market[0]][market[1]] = grid[market[0]][market[1]]; newMarkets.pop(); }
    }
  };
  walk(0);
  return results;
}

/**
 * Lists the equivalents of each frontier point, and of the most-population
 * layout, with no cap, and compares them with the brute-force listing of the
 * layouts that score the same.
 *
 * @returns {Promise<{problems: string[], isChecked: boolean}>}
 */
async function checkEquivalentLayouts(MiniZinc, grid, owner, cityCount, frontier, mostPopulation) {
  const withMarkets = bruteForceLayouts(grid, owner, cityCount, true);
  const withoutMarkets = withMarkets && bruteForceLayouts(grid, owner, cityCount, false);
  if (!withMarkets || !withoutMarkets) return { problems: [], isChecked: false };
  const problems = [];
  const targets = frontier.map((point) => ({
    label: `(${point.marketTotal},${point.buildingTotal})`,
    target: { marketTotal: point.marketTotal, buildingTotal: point.buildingTotal, isPlacingMarkets: true },
    expected: withMarkets.filter((entry) =>
      entry.marketTotal === point.marketTotal && entry.buildingTotal === point.buildingTotal),
  }));
  targets.push({
    label: `most population ${mostPopulation.buildingTotal}`,
    target: { marketTotal: null, buildingTotal: mostPopulation.buildingTotal, isPlacingMarkets: false },
    expected: withoutMarkets.filter((entry) => entry.buildingTotal === mostPopulation.buildingTotal),
  });
  for (const { label, target, expected } of targets) {
    const listing = await enumerateEquivalentLayouts(MiniZinc, grid, owner, cityCount, target);
    const actual = listing.layouts.map((layout) => layout.map((row) => row.join(',')).join(';'));
    const expectedSet = new Set(expected.map((entry) => entry.signature));
    if (!listing.isComplete) problems.push(`equivalents of ${label}: an uncapped listing reports itself incomplete`);
    if (new Set(actual).size !== actual.length) problems.push(`equivalents of ${label}: the listing repeats a layout`);
    if (actual.length !== expectedSet.size || actual.some((signature) => !expectedSet.has(signature))) {
      problems.push(`equivalents of ${label}: solver lists ${actual.length} layouts, brute force finds ${expectedSet.size}`);
    }
  }
  return { problems, isChecked: true };
}

/** Problems with a most-population layout: new markets, or a wrong score. */
function mostPopulationLayoutProblems(grid, config, expectedBuildingTotal) {
  const problems = [];
  const placesMarket = config.layout.some((row, r) => row.some((type, c) =>
    type === TILE.MARKET && grid[r][c] !== TILE.MARKET));
  if (placesMarket) problems.push('the most-population layout places a market');
  const rescored = scoreLayout(config.layout, config.owner);
  if (rescored.buildingTotal !== config.buildingTotal) {
    problems.push(`the most-population layout re-scores as ${rescored.buildingTotal} pop but reports ${config.buildingTotal}`);
  }
  if (config.buildingTotal !== expectedBuildingTotal) {
    problems.push(`most population: solver ${config.buildingTotal} vs brute force ${expectedBuildingTotal}`);
  }
  return problems;
}

function describeCase(testCase) {
  return [
    `  grid: ${JSON.stringify(testCase.grid)}`,
    `  cityCenters: ${JSON.stringify(testCase.cityCenters)}`,
    `  actionOrder: ${JSON.stringify(testCase.actionOrder)}`,
  ].join('\n');
}

/**
 * Runs one case through both searches.
 *
 * @returns {Promise<{problems: string[], isEquivalentsChecked: boolean}>} The
 *   discrepancies found, and whether the equivalent-layout listing was checked.
 */
async function checkCase(MiniZinc, testCase, index) {
  const problems = [];
  const { grid, cityCenters, actionOrder, expected } = testCase;
  const owner = computeOwnership(grid, cityCenters, actionOrder);

  const oracle = await bruteForceParetoFrontier(grid, cityCenters, actionOrder);
  for (const config of oracle) {
    const rescored = scoreLayout(config.layout, owner);
    if (rescored.marketTotal !== config.marketTotal || rescored.buildingTotal !== config.buildingTotal) {
      problems.push(`JS scorer disagrees with C++ scorer on an oracle layout: js=(${rescored.marketTotal},${rescored.buildingTotal}) cpp=(${config.marketTotal},${config.buildingTotal})`);
    }
  }

  let solved;
  try {
    solved = await solveParetoFrontier(MiniZinc, grid, cityCenters, actionOrder);
  } catch (error) {
    problems.push(`solver threw: ${error.message}`);
    return { problems, isEquivalentsChecked: false };
  }

  if (formatTotals(solved) !== formatTotals(oracle)) {
    problems.push(`frontier mismatch: solver ${formatTotals(solved)} vs oracle ${formatTotals(oracle)}`);
  }
  if (expected.marketTotal !== undefined && solved[0]?.marketTotal !== expected.marketTotal) {
    problems.push(`expected market total ${expected.marketTotal}, solver gave ${solved[0]?.marketTotal}`);
  }
  if (expected.marketTotalAtLeast !== undefined && !(solved[0]?.marketTotal >= expected.marketTotalAtLeast)) {
    problems.push(`expected market total >= ${expected.marketTotalAtLeast}, solver gave ${solved[0]?.marketTotal}`);
  }

  const mostPopulation = await solveMostPopulationLayout(MiniZinc, grid, owner, cityCenters.length);
  problems.push(...mostPopulationLayoutProblems(grid, mostPopulation,
    bruteForceMostPopulation(grid, owner, cityCenters.length)));

  const equivalents = await checkEquivalentLayouts(MiniZinc, grid, owner, cityCenters.length, solved, mostPopulation);
  problems.push(...equivalents.problems);

  const growthDepth = growthCheckDepth(testCase, index);
  if (growthDepth > 0) problems.push(...await checkGrowthFrontier(MiniZinc, testCase, growthDepth));
  return { problems, isEquivalentsChecked: equivalents.isChecked };
}

/**
 * Child process: checks the cases the parent sends, one at a time, and sends
 * back each result. Exits when the parent disconnects.
 */
async function runCaseWorker() {
  const MiniZinc = await loadMiniZincWasm();
  process.on('disconnect', () => {
    MiniZinc.shutdown();
    process.exit(0);
  });
  process.on('message', async ({ index, testCase }) => {
    let result;
    try {
      result = await checkCase(MiniZinc, testCase, index);
    } catch (error) {
      result = { problems: [`check threw: ${error.stack || error.message}`], isEquivalentsChecked: false };
    }
    process.send({ index, ...result });
  });
  process.send({ isReady: true });
}

/**
 * Checks every case across `jobCount` child processes, handing out the next
 * case whenever a child finishes one, since case costs vary a lot.
 *
 * @param {object[]} cases - The test cases, in order.
 * @param {number} jobCount - How many children to run at once.
 * @param {(index: number, result: object) => void} onResult - Called once per
 *   case, in any order.
 * @returns {Promise<number>} How many child crashes there were.
 */
function runCasesInChildren(cases, jobCount, onResult) {
  return new Promise((resolve) => {
    let nextIndex = 0;
    let doneCount = 0;
    let crashCount = 0;
    const retries = [];
    const crashesByIndex = new Map();
    const children = new Set();

    const takeCase = () => (retries.length > 0 ? retries.shift() : (nextIndex < cases.length ? nextIndex++ : null));
    const finishCase = (index, result) => {
      onResult(index, result);
      doneCount++;
      if (doneCount === cases.length) {
        for (const child of children) child.disconnect();
        resolve(crashCount);
      }
    };

    const startChild = () => {
      const child = fork(fileURLToPath(import.meta.url), [WORKER_FLAG], { execArgv: process.execArgv });
      let currentIndex = null;
      children.add(child);
      const sendNext = () => {
        currentIndex = takeCase();
        if (currentIndex === null) return;
        child.send({ index: currentIndex, testCase: cases[currentIndex] });
      };
      child.on('message', (message) => {
        if (message.isReady) return sendNext();
        currentIndex = null;
        finishCase(message.index, message);
        sendNext();
      });
      child.on('exit', (code, signal) => {
        children.delete(child);
        if (currentIndex === null) return;
        crashCount++;
        const crashes = (crashesByIndex.get(currentIndex) ?? 0) + 1;
        crashesByIndex.set(currentIndex, crashes);
        if (crashes >= MAX_CRASHES_PER_CASE) {
          finishCase(currentIndex, {
            problems: [`the child process crashed ${crashes} times on this case (last exit: ${signal ?? code})`],
            isEquivalentsChecked: false,
          });
        } else {
          retries.push(currentIndex);
        }
        if (doneCount < cases.length) startChild();
      });
    };

    const childCount = Math.max(1, Math.min(jobCount, cases.length));
    for (let i = 0; i < childCount; i++) startChild();
  });
}

function parseArgs(argv) {
  const positional = argv.filter((arg) => !arg.startsWith('--'));
  const jobsArg = argv.find((arg) => arg.startsWith('--jobs='));
  return {
    randomCaseCount: Number(positional[0] ?? DEFAULT_RANDOM_CASE_COUNT),
    seed: Number(positional[1] ?? DEFAULT_SEED),
    jobCount: jobsArg ? Number(jobsArg.slice('--jobs='.length)) : os.availableParallelism(),
  };
}

async function main() {
  const { randomCaseCount, seed, jobCount } = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();
  const corpus = loadCorpus();
  const random = makeRandom(seed);
  const cases = corpus.concat(
    Array.from({ length: randomCaseCount }, (_, i) => randomCase(random, i)));
  const growthCheckedCount = cases.filter((testCase, index) => growthCheckDepth(testCase, index) > 0).length;

  // Results arrive in any order; print them in case order.
  const results = new Array(cases.length);
  let printedCount = 0;
  let failureCount = 0;
  let equivalentsCheckedCount = 0;
  const printReady = () => {
    while (printedCount < cases.length && results[printedCount]) {
      const index = printedCount++;
      const { problems, isEquivalentsChecked } = results[index];
      const testCase = cases[index];
      if (isEquivalentsChecked) equivalentsCheckedCount++;
      if (problems.length === 0) {
        if (index < corpus.length || (index - corpus.length + 1) % 25 === 0) {
          console.log(`ok   ${testCase.name}`);
        }
        continue;
      }
      failureCount++;
      console.log(`FAIL ${testCase.name}`);
      for (const problem of problems) console.log(`  ${problem}`);
      console.log(describeCase(testCase));
    }
  };

  const crashCount = await runCasesInChildren(cases, jobCount, (index, result) => {
    results[index] = result;
    printReady();
  });

  const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`\n${cases.length - failureCount}/${cases.length} cases agree with the brute-force oracle (seed ${seed}, ${elapsedSeconds}s, ${jobCount} jobs)`);
  console.log(`${growthCheckedCount} of them also had their border-growth frontier checked to depth ${GROWTH_CHECK.depth}`);
  console.log(`${equivalentsCheckedCount} had their equivalent layouts checked against a brute-force listing`);
  if (crashCount > 0) console.log(`${crashCount} child process crash(es); each crashed case was retried in a fresh child`);
  process.exitCode = failureCount === 0 ? 0 : 1;
}

const isRunDirectly = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isRunDirectly) {
  if (process.argv.includes(WORKER_FLAG)) runCaseWorker();
  else main();
}
