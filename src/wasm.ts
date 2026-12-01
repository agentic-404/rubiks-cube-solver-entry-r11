// WebAssembly driver: loads solver.wasm, moves cubie states in and out
// of linear memory, and runs the six-view search — each view solved by
// the WASM two-phase search.
//
// The orchestration is: for each cube, build six views (three axes times
// the cube and its inverse), sort them by phase-1 lower bound, and spend
// the node budget across them by positional weights, keeping the shortest
// solution. Node counts, never wall-clock, decide effort.
//
// r10 change — DYNAMIC REDISTRIBUTION. In the old driver a view's
// allowance was a fixed fraction of the cube total, so when a view
// stopped early (it finished every phase-1 level it could reach) its
// unused nodes simply vanished: later views still got only their fixed
// fraction. Here each view's allowance is its weight-share of the
// budget that is LEFT, so an early finish flows forward to the views
// after it. When no view stops early the two rules agree exactly; when
// one does, the later views can only gain (a bigger budget never finds
// a worse solution — the search is deterministic and the budget only
// ever stops it). The total per cube is still capped at the same
// NODES_PER_CUBE, so the wall bound is unchanged.
//
// r11 change — the rem-distribution counters (getChildRem0/1/2p,
// getPrunedRem0) are plumbed through for the speed measurement; the
// weights below start at the r10 i009-alone retune and are re-tuned
// only on measured minima (see r11-notes.md).

import { readFileSync } from 'node:fs';
import {
  invertCube,
  invertSequence,
  type CubeState,
} from './cube.ts';
import { buildAxes, relabelCube, type Axes } from './sym.ts';

export interface WasmExports {
  init(): void;
  ready(): number;
  alloc(n: number): number;
  memBytes(): number;
  /** Move-ordering depth: the entry ships ORDER_DEPTH = 2. */
  setOrderDepth(d: number): void;
  /** r10 prune mode: 0 = r9 order, 1 = twist/flip database first. */
  setPruneMode(m: number): void;
  solveView(cp: number, co: number, ep: number, eo: number, maxTotal: number, budget: number): number;
  phase1BoundOf(cp: number, co: number, ep: number, eo: number): number;
  applyMove(cp: number, co: number, ep: number, eo: number, m: number): void;
  resultPtr(): number;
  getNodes(): number;
  getP1Nodes(): number;
  getP2Nodes(): number;
  getEndpoints(): number;
  getD1Done(): number;
  getNCaps(): number;
  getCap(i: number): number;
  getBestNodes(): number;
  getBestD1(): number;
  getPruned(): number;
  getPruneTF(): number;
  getPruneST(): number;
  getPruneSF(): number;
  getChildRem0(): number;
  getChildRem1(): number;
  getChildRem2p(): number;
  getPrunedRem0(): number;
  memory: WebAssembly.Memory;
}

export interface WasmHandle {
  ex: WasmExports;
  axes: Axes;
  cpPtr: number;
  coPtr: number;
  epPtr: number;
  eoPtr: number;
  /** Cumulative nodes spent on the current cube (all views). */
  nodes: number;
  /** Nodes spent on the current cube's most recent view (instrumentation). */
  lastViewNodes: number;
  lastViewP1: number;
  lastViewP2: number;
  lastViewEndpoints: number;
  lastViewD1Done: number;
  lastViewBestNodes: number;
  lastViewBestD1: number;
  lastViewPruned: number;
  lastViewPruneTF: number;
  lastViewPruneST: number;
  lastViewPruneSF: number;
  lastViewChildRem0: number;
  lastViewChildRem1: number;
  lastViewChildRem2p: number;
  lastViewPrunedRem0: number;
  /** Node counts at each completed phase-1 level of the last view. */
  lastViewCaps: number[];
}

/** Load solver.wasm from the given path, build its tables, return the handle. */
export function loadWasm(wasmPath: string): WasmHandle {
  const bytes = readFileSync(wasmPath);
  // Synchronous instantiation (Module + Instance): main.ts stays sync.
  const mod = new WebAssembly.Module(bytes);
  const instance = new WebAssembly.Instance(mod, {
    env: {
      abort(): void {
        throw new Error('wasm abort');
      },
    },
  });
  const ex = instance.exports as unknown as WasmExports;
  ex.init();
  if (ex.ready() !== 1) throw new Error('wasm tables failed to build');
  // Order the DFS children by phase-1 bound at shallow depths (see
  // assembly/solver.ts). Depth 2 captures the full guiding benefit at no
  // per-node cost; the solver's own default is also 2, this call pins it.
  ex.setOrderDepth(2);
  ex.setPruneMode(0);
  const h: WasmHandle = {
    ex,
    axes: buildAxes(),
    cpPtr: ex.alloc(8 * 4),
    coPtr: ex.alloc(8 * 4),
    epPtr: ex.alloc(12 * 4),
    eoPtr: ex.alloc(12 * 4),
    nodes: 0,
    lastViewNodes: 0,
    lastViewP1: 0,
    lastViewP2: 0,
    lastViewEndpoints: 0,
    lastViewD1Done: -1,
    lastViewBestNodes: -1,
    lastViewBestD1: -1,
    lastViewPruned: 0,
    lastViewPruneTF: 0,
    lastViewPruneST: 0,
    lastViewPruneSF: 0,
    lastViewChildRem0: 0,
    lastViewChildRem1: 0,
    lastViewChildRem2p: 0,
    lastViewPrunedRem0: 0,
    lastViewCaps: [],
  };
  return h;
}

function memView(h: WasmHandle): DataView {
  return new DataView(h.ex.memory.buffer);
}

function writeState(h: WasmHandle, s: CubeState): void {
  const mem = memView(h);
  for (let i = 0; i < 8; i++) {
    mem.setInt32(h.cpPtr + i * 4, s.cp[i], true);
    mem.setInt32(h.coPtr + i * 4, s.co[i], true);
  }
  for (let i = 0; i < 12; i++) {
    mem.setInt32(h.epPtr + i * 4, s.ep[i], true);
    mem.setInt32(h.eoPtr + i * 4, s.eo[i], true);
  }
}

function readResult(h: WasmHandle, len: number): number[] {
  const u8 = new Uint8Array(h.ex.memory.buffer);
  const rp = h.ex.resultPtr();
  const out = new Array<number>(len);
  for (let i = 0; i < len; i++) out[i] = u8[rp + i];
  return out;
}

/** Phase-1 lower bound of a state (for sorting the views). */
export function phase1Bound(h: WasmHandle, s: CubeState): number {
  writeState(h, s);
  return h.ex.phase1BoundOf(h.cpPtr, h.coPtr, h.epPtr, h.eoPtr);
}

/** Solve one view with a node budget; returns the move numbers or null. */
export function solveView(h: WasmHandle, view: CubeState, maxTotal: number, budget: number): number[] | null {
  writeState(h, view);
  const len = h.ex.solveView(h.cpPtr, h.coPtr, h.epPtr, h.eoPtr, maxTotal, budget);
  h.lastViewNodes = h.ex.getNodes();
  h.lastViewP1 = h.ex.getP1Nodes();
  h.lastViewP2 = h.ex.getP2Nodes();
  h.lastViewEndpoints = h.ex.getEndpoints();
  h.lastViewD1Done = h.ex.getD1Done();
  h.lastViewBestNodes = h.ex.getBestNodes();
  h.lastViewBestD1 = h.ex.getBestD1();
  h.lastViewPruned = h.ex.getPruned();
  h.lastViewPruneTF = h.ex.getPruneTF();
  h.lastViewPruneST = h.ex.getPruneST();
  h.lastViewPruneSF = h.ex.getPruneSF();
  h.lastViewChildRem0 = h.ex.getChildRem0();
  h.lastViewChildRem1 = h.ex.getChildRem1();
  h.lastViewChildRem2p = h.ex.getChildRem2p();
  h.lastViewPrunedRem0 = h.ex.getPrunedRem0();
  const ncaps = h.ex.getNCaps();
  const caps: number[] = [];
  for (let i = 0; i < ncaps; i++) caps.push(h.ex.getCap(i));
  h.lastViewCaps = caps;
  h.nodes += h.lastViewNodes;
  if (len < 0) return null;
  return readResult(h, len);
}

// ---- multi-view: 3 axes x (plain, inverse) = 6 views ----
// Views are tried in ascending phase-1 lower bound, so the most promising
// view sets a tight `best` first and prunes the rest harder.

export function unviewMoves(h: WasmHandle, a: number, seq: number[]): number[] {
  const rel = h.axes.unlabel;
  return seq.map((m) => rel[a * 18 + m]);
}

/** The six views of a cube, sorted by phase-1 lower bound. Shared by the
 *  entry and the r11 measurement scripts (bench / binary search). */
export function sortedViews(h: WasmHandle, start: CubeState): { a: number; inv: number; view: CubeState; lb1: number }[] {
  const views: { a: number; inv: number; view: CubeState; lb1: number }[] = [];
  for (let a = 0; a < 3; a++) {
    for (let inv = 0; inv < 2; inv++) {
      let view = relabelCube(start, a);
      if (!view) continue;
      if (inv === 1) view = invertCube(view);
      views.push({ a, inv, view, lb1: phase1Bound(h, view) });
    }
  }
  views.sort((x, y) => x.lb1 - y.lb1);
  return views;
}

// Positional weights (millions of nodes). Start point: the r10 i009-alone
// retune (measured, see r10-notes.md): binary-searched minima under the
// parent-side-pruning counting — pos1 6.971M (i007's 16), pos2 6.239M
// (i009's 18), pos3 0.930M (i003's 16), each plus ~1-2% margin. pos0
// 0.3M so it finds its opening solution and sets a tight cap for the win
// views: at 0.1M it finds nothing for i003, the cap loosens 18 -> 20,
// and pos3's minimum rises past its allowance (i003 dropped to 19 in
// the 14.5M bench, score 805,378). pos4/pos5 0.05M crumbs: in the
// 119.4M bench they found nothing in any cube, and a smaller allowance
// only explores a prefix of the same deterministic order. Total
// 14.7M/cube: practice 823,193 (i009 at 18, all shipped wins kept),
// VM wall ~44 s on the r10 engine, server estimate ~62-71 s — OVER the
// 60 s wall. The r11 job is to make this configuration (or a better
// one) fit the wall by speed, not by cutting the score.
export let WEIGHTS = [0.3, 7.05, 6.3, 0.95, 0.05, 0.05];
export let W_SUM = 14.7;

export function setWeights(w: number[]): void {
  WEIGHTS = [...w];
  W_SUM = w.reduce((a, b) => a + b, 0);
}

/** Weight-share of the budget still left, for the view at position idx. */
function shareOfRemaining(idx: number, remaining: number): number {
  let rest = 0;
  for (let i = idx; i < WEIGHTS.length; i++) rest += WEIGHTS[i];
  if (rest <= 0) return 0;
  return Math.floor((remaining * WEIGHTS[idx]) / rest);
}

/**
 * One view's node allowance. redist=true: the view's weight-share of the
 * budget still LEFT (an earlier view's unused nodes flow forward).
 * redist=false: the view's fixed weight-share of the original total
 * (the r9 rule — kept so the bench can compare against r9's numbers).
 */
export function viewAllowance(idx: number, totalBudget: number, spent: number, redist: boolean): number {
  let perView: number;
  if (redist) {
    perView = Math.max(2000, shareOfRemaining(idx, totalBudget - spent));
  } else {
    perView = Math.max(2000, Math.floor((totalBudget * WEIGHTS[idx]) / W_SUM));
  }
  return Math.min(perView, totalBudget - spent);
}

export function solveMultiView(h: WasmHandle, start: CubeState, maxTotal: number, totalBudget: number): number[] | null {
  let best = maxTotal;
  let bestSeq: number[] | null = null;
  const views = sortedViews(h, start);
  for (let idx = 0; idx < views.length; idx++) {
    const v = views[idx];
    if (h.nodes >= totalBudget) break;
    // Dynamic redistribution: this view's share of what is LEFT (not of
    // the original total), so an earlier view's unused nodes flow here.
    const perView = viewAllowance(idx, totalBudget, h.nodes, true);
    const sol = solveView(h, v.view, best, perView);
    if (sol) {
      const seq = v.inv === 1
        ? unviewMoves(h, v.a, invertSequence(sol))
        : unviewMoves(h, v.a, sol);
      if (seq.length < best) {
        best = seq.length;
        bestSeq = seq;
      }
    }
  }
  return bestSeq;
}

/** Solve one cube end to end (multi-view only). */
export function solveCube(h: WasmHandle, start: CubeState, nodeBudget: number, maxTotal = 25): { seq: number[] | null; nodes: number } {
  h.nodes = 0;
  const seq = solveMultiView(h, start, maxTotal, nodeBudget);
  return { seq, nodes: h.nodes };
}
