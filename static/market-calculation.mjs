/**
 * Browser entry point for the optimiser: loads the MiniZinc WebAssembly build
 * and exposes calculate() over the page's flat Int32Array contract.
 *
 * MiniZinc runs its solver in its own web worker, so the page stays responsive
 * without a worker of our own. The build is loaded from jsDelivr (pinned) rather
 * than vendored: its wasm is 19 MB, which does not belong in the repo, and the
 * CDN serves it brotli-compressed with a one-year immutable cache.
 */
import * as MiniZinc from 'https://cdn.jsdelivr.net/npm/minizinc@4.5.2/dist/minizinc.mjs';
import {
  solveBorderGrowthFrontier,
  enumerateEquivalentConfigs,
  INTERACTIVE_SOLVE_LIMITS,
  EQUIVALENT_LAYOUT_LIMITS,
} from './market-solver.mjs';

/** One solver worker is enough: the frontier sweep solves sequentially. */
const SOLVER_WORKER_COUNT = 1;

/**
 * @typedef {object} PageConfig
 * @property {number} marketTotal
 * @property {number} buildingTotal
 * @property {number} borderGrowthCount - Border growths this layout needs in
 *   total, counting the ones the map already has.
 * @property {number[]} extraBorderGrowthCities - City ids the user would have
 *   to border-grow on top of what the map already has.
 * @property {Int32Array} layout - Tile types, row-major.
 * @property {boolean} isProvenOptimal - False if a time limit cut the search short.
 * @property {boolean} isPopulationConfig - True for the extra layouts with the
 *   most building population and no new markets, one per growth count that
 *   adds population. They come last, fewest growths first.
 * @property {number[][]} equivalentGrowthPlans - Every growth plan with this
 *   growth count that reached these scores, this layout's own plan first.
 */

/**
 * @typedef {object} EquivalentLayout
 * @property {Int32Array} layout - Tile types, row-major.
 * @property {number[]} extraBorderGrowthCities - The growths this layout needs
 *   on top of what the map already has.
 */

/**
 * Starts loading the solver and returns a calculator bound to it.
 *
 * @returns {{
 *   ready: Promise<void>,
 *   calculate: (request: {
 *     rows: number, cols: number, flatGrid: Int32Array, cityFlat: Int32Array, actionOrder: Int32Array,
 *     lockedCities?: number[],
 *   }, callbacks?: { onFrontier?: (frontier: PageConfig[]) => void, signal?: AbortSignal }) => Promise<PageConfig[]>,
 *   enumerateEquivalents: (request: object, config: PageConfig, options?: { signal?: AbortSignal })
 *     => Promise<{ layouts: EquivalentLayout[], isComplete: boolean }>,
 * }} `ready` resolves once the solver can be used; `calculate` waits for it,
 *   never border-grows a city in `lockedCities`, and reports the frontier
 *   through `onFrontier` every time it changes, before resolving with the final
 *   one. Aborting `signal` stops the sweep and kills the solver worker it is
 *   running in, and rejects with the abort reason. `enumerateEquivalents`
 *   takes the same request and one of its results, and lists the layouts that
 *   score the same, the result's own first, up to EQUIVALENT_LAYOUT_LIMITS.
 */
export function createMarketCalculator() {
  const ready = MiniZinc.init({ numWorkers: SOLVER_WORKER_COUNT });

  const toPageConfig = (config) => ({
    marketTotal: config.marketTotal,
    buildingTotal: config.buildingTotal,
    borderGrowthCount: config.borderGrowthCount,
    extraBorderGrowthCities: config.extraBorderGrowthCities.slice(),
    layout: Int32Array.from(config.layout.flat()),
    isProvenOptimal: config.isProvenOptimal,
    isPopulationConfig: Boolean(config.isPopulationConfig),
    equivalentGrowthPlans: (config.equivalentGrowthPlans ?? [config.extraBorderGrowthCities]).map((plan) => plan.slice()),
  });

  const toRows = (flat, rows, cols) => {
    const grid = [];
    for (let row = 0; row < rows; row++) grid.push(Array.from(flat.subarray(row * cols, (row + 1) * cols)));
    return grid;
  };
  const toCityCenters = (cityFlat) => {
    const cityCenters = [];
    for (let i = 0; i + 1 < cityFlat.length; i += 2) cityCenters.push({ row: cityFlat[i], col: cityFlat[i + 1] });
    return cityCenters;
  };

  async function calculate({ rows, cols, flatGrid, cityFlat, actionOrder, lockedCities = [] }, callbacks = {}) {
    await ready;
    callbacks.signal?.throwIfAborted();
    const grid = toRows(flatGrid, rows, cols);
    const cityCenters = toCityCenters(cityFlat);
    const frontier = await solveBorderGrowthFrontier(MiniZinc, grid, cityCenters, Array.from(actionOrder), {
      ...INTERACTIVE_SOLVE_LIMITS,
      lockedCityIds: Array.from(lockedCities),
      includePopulationConfig: true,
      signal: callbacks.signal,
      onFrontier: callbacks.onFrontier
        ? (configs) => callbacks.onFrontier(configs.map(toPageConfig))
        : undefined,
    });
    return frontier.map(toPageConfig);
  }

  async function enumerateEquivalents({ rows, cols, flatGrid, cityFlat, actionOrder }, config, options = {}) {
    await ready;
    options.signal?.throwIfAborted();
    const result = await enumerateEquivalentConfigs(
      MiniZinc, toRows(flatGrid, rows, cols), toCityCenters(cityFlat), Array.from(actionOrder),
      { ...config, layout: toRows(config.layout, rows, cols) },
      { ...EQUIVALENT_LAYOUT_LIMITS, signal: options.signal },
    );
    return {
      layouts: result.layouts.map((entry) => ({
        layout: Int32Array.from(entry.layout.flat()),
        extraBorderGrowthCities: entry.extraBorderGrowthCities.slice(),
      })),
      isComplete: result.isComplete,
    };
  }

  return { ready, calculate, enumerateEquivalents };
}
