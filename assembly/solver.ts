// Rubiks Cube Solver r11 — WebAssembly core (AssemblyScript).
//
// A fresh port of the two-phase solver's hot path (coordinates, move
// tables, pruning tables, phase-1/phase-2 DFS) to WebAssembly, so the
// search runs at native speed. The cold path — facelet parsing,
// whole-cube relabelling, view orchestration — stays in JS (main.ts)
// and calls into this module once per view.
//
// Design rules for this file (AssemblyScript subset that compiles
// cleanly under --runtime stub: no GC, no closures, no strings, no
// exceptions):
// - All state lives in module-level typed arrays / StaticArrays.
// - The DFS is plain recursion with explicit parameters; the phase-1
//   endpoint callback is an ordinary function, not a closure.
// - Tables are built once by init() from the cube model by BFS.
// - No wall-clock use anywhere: effort is node counts only.
//
// Inherited, measured design (carried over because the numbers prove it):
// - Parent-side pruning: a child whose phase-1 bound already exceeds the
//   remaining depth is never called — the parent already holds that
//   bound, and the child would only check it and return. The explored
//   tree and the solutions are identical; only the node count drops, so
//   "node" means a DFS entry that does work.
// - Endpoint replay is permutation-only (no integer divisions).
// - A precomputed binomial table replaces division loops in the subset
//   encoders.
// - The four move tables are 16-bit (their values are all < 20,160).
// - Where the phase-1 bound feeds only the prune check, it
//   short-circuits once one pattern database already exceeds the
//   remaining depth (TWISTFLIP first: it alone prunes ~85% of pruned
//   children, so the slice lookups are skipped for them).
// - Move ordering at depth 2 (children tried in ascending bound): the
//   depth-13 wins fall ~2.5x cheaper; deeper ordering costs ~2x per
//   node for the same node counts, so the entry ships depth 2.
//
// New in r11 — speed work (each behind a measurement, A/B-tested
// against the r10 control bench on identical lengths/nodes):
// - REM0 FAST PATH: at remaining depth 0 the prune test is exactly
//   "child coordinates are (0, 0, slice-solved)", which needs no PDB
//   load at all. Three tiny bitmask tables (which moves zero the twist,
//   the flip, the slice) intersected with the allowed-move mask give
//   the surviving moves directly — three L1-resident loads replace
//   ~15 children x up to 3 random PDB loads. Behaviour-preserving: the
//   same children survive, in the same order, with identical node
//   counts; only the pruned children are skipped faster. (The prune
//   counters TF/ST/SF therefore cover rem>=1 prunes only; rem=0 prunes
//   are counted separately.)
// - PHASE-2 PRUNE-FIRST: the two phase-2 databases are checked one at
//   a time — when the corner database alone already exceeds the
//   remaining depth, the edge database is never loaded. Same max, same
//   decisions, fewer loads.
// - BFS WITHOUT DIVISIONS: the init-time breadth-first searches keep
//   (coordinate, coordinate) pairs in the queue instead of flat
//   indices, so no transition pays an integer division/modulo.
// - Counters for the rem distribution of considered children, so the
//   rem=0 share is measured, not guessed.
//
// Deliberately absent (measured dead ends from earlier rounds):
// - No canonical transposition table (unsound, pruned shorter paths).
// - No symmetry-strengthened bound (exactly zero gain by construction).
// - No upper/lower/merge tables (built once, never used by the search).
// - No coordinate replay of the phase-1 sequence (unsound for the edge
//   subset: the 20,160-entry edge table spans G1 states only).
// - No 4-bit PDB packing (the 6.5MB of PDBs already fit in L3; the
//   unpack ops would cost more than the cache saving — see r11-notes).

// ---- sizes ----
const N_TWIST: i32 = 2187;
const N_FLIP: i32 = 2048;
const N_SLICE: i32 = 495;
const N_ORDER: i32 = 24;
const N_SLICE_COMBO: i32 = 494;
const N_CP: i32 = 20160;
const N_EP: i32 = 20160;

// ---- faces / moves ----
// Move number m = face*3 + power (0 quarter, 1 half, 2 counter).
// Faces: 0 U, 1 R, 2 F, 3 D, 4 L, 5 B.
const FACE_OF: StaticArray<i32> = [0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5];
// Phase-2 moves: U, U2, U', R2, F2, D, D2, D', L2, B2.
const P2_MOVES: StaticArray<i32> = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IS_P2: StaticArray<i32> = [1, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 1, 0, 1, 0, 0, 1, 0];

// Six quarter-turn maps, flat: index face*8+i (corners) or face*12+i.
// Each map: where each cubie goes, and the twist/flip it gains. These
// numbers are the cube model; the verify script checks all 18 powers
// of them against the kit's reference moves.
const QCP: StaticArray<i32> = [
  3, 0, 1, 2, 4, 5, 6, 7,
  4, 1, 2, 0, 7, 5, 6, 3,
  1, 5, 2, 3, 0, 4, 6, 7,
  0, 1, 2, 3, 5, 6, 7, 4,
  0, 2, 6, 3, 4, 1, 5, 7,
  0, 1, 3, 7, 4, 5, 2, 6,
];
const QCO: StaticArray<i32> = [
  0, 0, 0, 0, 0, 0, 0, 0,
  2, 0, 0, 1, 1, 0, 0, 2,
  1, 2, 0, 0, 2, 1, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0,
  0, 1, 2, 0, 0, 2, 1, 0,
  0, 0, 1, 2, 0, 0, 2, 1,
];
const QEP: StaticArray<i32> = [
  3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11,
  8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0,
  0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11,
  0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11,
  0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11,
  0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7,
];
const QEO: StaticArray<i32> = [
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1,
];

// All 18 move maps, flat: MCP[m*8+i], MCO[m*8+i], MEP[m*12+i], MEO[m*12+i].
const MCP = new StaticArray<i32>(18 * 8);
const MCO = new StaticArray<i32>(18 * 8);
const MEP = new StaticArray<i32>(18 * 12);
const MEO = new StaticArray<i32>(18 * 12);

// Moves allowed after a move of face `last` (0..5, 6 = none yet), flat.
const NEXT1F = new StaticArray<i32>(7 * 18);
const NEXT1L = new StaticArray<i32>(7);
const NEXT2F = new StaticArray<i32>(7 * 18);
const NEXT2L = new StaticArray<i32>(7);

// ---- tables (allocated by init) ----
// The four move tables hold values < 20,160 (twist < 2187, flip < 2048,
// corner/edge subsets < 20,160), so they fit in Int16Array. Halving them
// improves cache residency of the per-node working set. Int16Array loads
// sign-extend to i32; all values are non-negative, so the arithmetic is
// unchanged.
let TWIST: Int16Array = new Int16Array(0);
let FLIP: Int16Array = new Int16Array(0);
let CORNERPERM: Int16Array = new Int16Array(0);
let EDGEPERM: Int16Array = new Int16Array(0);
let SLICEMOVE: Int16Array = new Int16Array(0);
let ORDERMOVE: Int16Array = new Int16Array(0);
let SLICETWIST: Uint8Array = new Uint8Array(0);
let SLICEFLIP: Uint8Array = new Uint8Array(0);
let TWISTFLIP: Uint8Array = new Uint8Array(0);
let P2CORNERS: Uint8Array = new Uint8Array(0);
let P2EDGES: Uint8Array = new Uint8Array(0);
// BFS queue, sized for the largest table (twistFlip), holding coordinate
// pairs (or triples for the phase-2 tables) — see bfsRun.
let BFS_Q: Int32Array = new Int32Array(0);
// Rem=0 fast path: bit m of MASK_TW[tw] is set exactly when move m
// zeroes the twist coordinate from tw; likewise MASK_FL / MASK_SL
// (slice-solved = N_SLICE_COMBO). ALLOW[last] is the bitmask of moves
// allowed after a move on face `last` (6 = none yet).

// Batched-probe scratch (E7): per depth, up to 4 probed children.
// The probe phase fills BAT_M/TW/FL/SL/B for a batch of children (B = the
// child's phase-1 bound, or -1 when the child is pruned); the act phase
// then recurses the survivors in order. The two phases are separate so
// the probe loads for several children are issued back-to-back with no
// intervening call — the CPU overlaps their latencies instead of paying
// them one child at a time. The recursion order, the budget checks and
// the node counts are exactly the old loop's (the only difference is
// instrumentation: a probe may count a prune for a child the old loop
// would never have reached, because the budget exhausted in an earlier
// child of the same batch — a few prunes per view at most, and prunes
// never affect a solution).
const BAT_N: i32 = 4;
let BAT_M: Int32Array = new Int32Array(0);
let BAT_TW: Int32Array = new Int32Array(0);
let BAT_FL: Int32Array = new Int32Array(0);
let BAT_SL: Int32Array = new Int32Array(0);
let BAT_B: Int32Array = new Int32Array(0);
let MASK_TW: Int32Array = new Int32Array(0);
let MASK_FL: Int32Array = new Int32Array(0);
let MASK_SL: Int32Array = new Int32Array(0);
const ALLOW = new StaticArray<i32>(7);

// ---- scratch (module-level, single-threaded use) ----
const TT_CO = new StaticArray<i32>(8);
const TT_W = new StaticArray<i32>(8);
const TT_EO = new StaticArray<i32>(12);
const TT_W12 = new StaticArray<i32>(12);
const TT_PERM = new StaticArray<i32>(12);
const TT_WP = new StaticArray<i32>(12);
const ENC_SEQ = new StaticArray<i32>(6);
const DEC_POS = new StaticArray<i32>(6);
const DEC_REST = new StaticArray<i32>(6);
const DEC_SEQ = new StaticArray<i32>(6);
// The view's start state (set by solveView / phase1BoundOf).
const G_CP = new StaticArray<i32>(8);
const G_CO = new StaticArray<i32>(8);
const G_EP = new StaticArray<i32>(12);
const G_EO = new StaticArray<i32>(12);
// Scratch G1 state for onG1 (permutation-only replay: only cp/ep are used).
const H_CP = new StaticArray<i32>(8);
const H_EP = new StaticArray<i32>(12);
// Temporary state for applyMove / phase1BoundOf.
const T_CP = new StaticArray<i32>(8);
const T_CO = new StaticArray<i32>(8);
const T_EP = new StaticArray<i32>(12);
const T_EO = new StaticArray<i32>(12);
// Temp copies for turnState.
const U_CP = new StaticArray<i32>(8);
const U_CO = new StaticArray<i32>(8);
const U_EP = new StaticArray<i32>(12);
const U_EO = new StaticArray<i32>(12);
// Coordinate outputs.
const P1C = new StaticArray<i32>(3);
const P2C = new StaticArray<i32>(4);
// Search buffers and counters.
const G_SEQ = new StaticArray<i32>(32);
const G_SEQ2 = new StaticArray<i32>(32);
const G_BESTSEQ = new StaticArray<i32>(32);
const G_CAPS = new StaticArray<i32>(32);
const G_RESULT = new StaticArray<u8>(32);
let G_NODES: i32 = 0;
let G_BUDGET: i32 = 0;
let G_BEST: i32 = 25;
let G_BESTLEN: i32 = -1;
let G_P1NODES: i32 = 0;
let G_P2NODES: i32 = 0;
let G_ENDPOINTS: i32 = 0;
let G_D1DONE: i32 = -1;
let G_NCAPS: i32 = 0;
let G_BESTNODES: i32 = -1;
let G_BESTD1: i32 = -1;
// Children skipped by parent-side pruning in the last view.
let G_PRUNED: i32 = 0;
// r10 instrumentation: pruned children by which database fired first
// (deep loop, rem>=1 only — rem=0 prunes take the bitmask path and are
// counted in G_PR_REM0 instead).
let G_PR_TF: i32 = 0;
let G_PR_ST: i32 = 0;
let G_PR_SF: i32 = 0;
// r11 instrumentation: children considered by remaining depth, and
// rem=0 prunes (bitmask path).
let G_C_REM0: i32 = 0;
let G_C_REM1: i32 = 0;
let G_C_REM2P: i32 = 0;
let G_PR_REM0: i32 = 0;
let READY: i32 = 0;

// ---- runtime switches (r10 measurement flags) ----
let ORDER_DEPTH: i32 = 2;
export function setOrderDepth(d: i32): void {
  ORDER_DEPTH = d;
}
// 0 = look up all three child coordinates, then the bound (r9 order).
// 1 = check the twist/flip database first; skip the slice lookup when
// it alone already prunes the child.
let PRUNE_MODE: i32 = 0;
export function setPruneMode(m: i32): void {
  PRUNE_MODE = m;
}

// Per-depth ordering scratch (14 levels x 18 children): move, twist, flip,
// slice, bound. One slice per depth, so recursion never clobbers a parent.
const ORD_M = new StaticArray<i32>(14 * 18);
const ORD_TW = new StaticArray<i32>(14 * 18);
const ORD_FL = new StaticArray<i32>(14 * 18);
const ORD_SL = new StaticArray<i32>(14 * 18);
const ORD_B = new StaticArray<i32>(14 * 18);

// ---- small integer helpers ----

// Precomputed binomial coefficients C(n,k) for n in 0..11, k in 0..6
// (index n*7+k). subsetEncode/subsetDecode used to call binom() — a loop
// with integer divisions — for every cubie position; that ran ~5M times
// during init (subsetTable builds) and ~5M more during the search
// (endpoint re-encoding). A table lookup replaces all of it. Filled by
// init() before the first subsetTable call.
const BINOM = new StaticArray<i32>(12 * 7);

function binom(n: i32, k: i32): i32 {
  if (k < 0 || k > n) return 0;
  let kk = k;
  if (kk > n - kk) kk = n - kk;
  let r: i32 = 1;
  for (let i = 0; i < kk; i++) r = (r * (n - i)) / (i + 1);
  return r;
}

function fact(n: i32): i32 {
  let r: i32 = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}

function twistOf(co: StaticArray<i32>): i32 {
  let v: i32 = 0;
  for (let i = 0; i < 7; i++) v = v * 3 + co[i];
  return v;
}

function twistToCo(v0: i32, co: StaticArray<i32>): void {
  let v = v0;
  let sum: i32 = 0;
  for (let i = 6; i >= 0; i--) {
    co[i] = v % 3;
    sum += co[i];
    v = v / 3;
  }
  co[7] = (3 - (sum % 3)) % 3;
}

function flipOf(eo: StaticArray<i32>): i32 {
  let v: i32 = 0;
  for (let i = 0; i < 11; i++) v = v * 2 + eo[i];
  return v;
}

function flipToEo(v0: i32, eo: StaticArray<i32>): void {
  let v = v0;
  let sum: i32 = 0;
  for (let i = 10; i >= 0; i--) {
    eo[i] = v % 2;
    sum += eo[i];
    v = v / 2;
  }
  eo[11] = (2 - (sum % 2)) % 2;
}

/** Subset coordinate of perm: cubies lo..hi, value = combo*k! + order. */
function subsetEncode(perm: StaticArray<i32>, lo: i32, hi: i32, n: i32): i32 {
  const k = hi - lo + 1;
  let combo: i32 = 0;
  let placed: i32 = 0;
  for (let j = 0; j < n; j++) {
    const v = perm[j];
    if (v >= lo && v <= hi) {
      combo += BINOM[j * 7 + placed + 1];
      ENC_SEQ[placed] = v - lo;
      placed++;
    }
  }
  let order: i32 = 0;
  for (let i = 0; i < k; i++) {
    let smaller: i32 = 0;
    for (let j = i + 1; j < k; j++) if (ENC_SEQ[j] < ENC_SEQ[i]) smaller++;
    order = order * (k - i) + smaller;
  }
  return combo * fact(k) + order;
}

/** Write a subset coordinate into out (cubies lo..hi placed, rest -1). */
function subsetDecode(value: i32, lo: i32, hi: i32, n: i32, out: StaticArray<i32>): void {
  const k = hi - lo + 1;
  const f = fact(k);
  let combo = value / f;
  let order = value % f;
  for (let i = k - 1; i >= 0; i--) {
    let p = n - 1;
    while (BINOM[p * 7 + i + 1] > combo) p--;
    DEC_POS[i] = p;
    combo -= BINOM[p * 7 + i + 1];
  }
  for (let v = 0; v < k; v++) DEC_REST[v] = v;
  for (let i = 0; i < k; i++) {
    const d = fact(k - 1 - i);
    const idx = order / d;
    order %= d;
    DEC_SEQ[i] = DEC_REST[idx];
    for (let j = idx; j < k - 1; j++) DEC_REST[j] = DEC_REST[j + 1];
  }
  for (let j = 0; j < n; j++) out[j] = -1;
  for (let i = 0; i < k; i++) out[DEC_POS[i]] = lo + DEC_SEQ[i];
}

function cornerParity(cp: StaticArray<i32>): i32 {
  let inv: i32 = 0;
  for (let i = 0; i < 8; i++)
    for (let j = i + 1; j < 8; j++) if (cp[i] > cp[j]) inv++;
  return inv & 1;
}

// ---- move-map composition (init-time) ----

/** out = the map that applies a first, then b (indices into the flat arrays). */
function composeInto(a: i32, b: i32, o: i32): void {
  for (let i = 0; i < 8; i++) {
    const f = MCP[b * 8 + i];
    MCP[o * 8 + i] = MCP[a * 8 + f];
    MCO[o * 8 + i] = (MCO[a * 8 + f] + MCO[b * 8 + i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    const f = MEP[b * 12 + i];
    MEP[o * 12 + i] = MEP[a * 12 + f];
    MEO[o * 12 + i] = (MEO[a * 12 + f] + MEO[b * 12 + i]) % 2;
  }
}

function buildMoveMaps(): void {
  for (let f = 0; f < 6; f++) {
    for (let i = 0; i < 8; i++) {
      MCP[f * 3 * 8 + i] = QCP[f * 8 + i];
      MCO[f * 3 * 8 + i] = QCO[f * 8 + i];
    }
    for (let i = 0; i < 12; i++) {
      MEP[f * 3 * 12 + i] = QEP[f * 12 + i];
      MEO[f * 3 * 12 + i] = QEO[f * 12 + i];
    }
    composeInto(f * 3, f * 3, f * 3 + 1);
    composeInto(f * 3 + 1, f * 3, f * 3 + 2);
  }
  // Which moves may follow a move on face `last` (6 = none yet).
  // Same face is forbidden, and the opposite face is forbidden in one
  // direction only: U then D is allowed, D then U is not (and likewise
  // R/L, F/B). Opposite-face moves commute, so forbidding one order
  // removes the duplicate without losing any position. The asymmetry
  // comes from `last - 3`: for last < 3 it is negative and never
  // matches a face, so only last >= 3 excludes its opposite.
  for (let last = 0; last < 7; last++) {
    let n1: i32 = 0;
    let n2: i32 = 0;
    for (let f = 0; f < 6; f++) {
      if (last === 6 || (f !== last && f !== last - 3)) {
        for (let p = 0; p < 3; p++) {
          NEXT1F[last * 18 + n1] = f * 3 + p;
          n1++;
        }
      }
    }
    NEXT1L[last] = n1;
    for (let k = 0; k < 10; k++) {
      const m = P2_MOVES[k];
      const f = m / 3;
      if (last === 6 || (f !== last && f !== last - 3)) {
        NEXT2F[last * 18 + n2] = m;
        n2++;
      }
    }
    NEXT2L[last] = n2;
  }
  // Bitmask form of the allowed moves, for the rem=0 fast path.
  for (let last = 0; last < 7; last++) {
    let bits: i32 = 0;
    for (let i = 0; i < NEXT1L[last]; i++) bits |= 1 << NEXT1F[last * 18 + i];
    ALLOW[last] = bits;
  }
}

// ---- move tables (init-time) ----

function twistTable(): Int16Array {
  const t = new Int16Array(N_TWIST * 18);
  for (let i = 0; i < N_TWIST; i++) {
    twistToCo(i, TT_CO);
    for (let m = 0; m < 18; m++) {
      for (let j = 0; j < 8; j++) TT_W[j] = (TT_CO[MCP[m * 8 + j]] + MCO[m * 8 + j]) % 3;
      t[i * 18 + m] = twistOf(TT_W);
    }
  }
  return t;
}

function flipTable(): Int16Array {
  const t = new Int16Array(N_FLIP * 18);
  for (let i = 0; i < N_FLIP; i++) {
    flipToEo(i, TT_EO);
    for (let m = 0; m < 18; m++) {
      for (let j = 0; j < 12; j++) TT_W12[j] = (TT_EO[MEP[m * 12 + j]] + MEO[m * 12 + j]) % 2;
      t[i * 18 + m] = flipOf(TT_W12);
    }
  }
  return t;
}

/** Move table of one subset coordinate (corners when corners=true). */
function subsetTable(size: i32, lo: i32, hi: i32, n: i32, corners: bool): Int16Array {
  const t = new Int16Array(size * 18);
  for (let i = 0; i < size; i++) {
    subsetDecode(i, lo, hi, n, TT_PERM);
    for (let m = 0; m < 18; m++) {
      for (let j = 0; j < n; j++) {
        TT_WP[j] = corners ? TT_PERM[MCP[m * 8 + j]] : TT_PERM[MEP[m * 12 + j]];
      }
      t[i * 18 + m] = subsetEncode(TT_WP, lo, hi, n);
    }
  }
  return t;
}

// ---- BFS pruning tables (pair-queue runner) ----

function parityAfter(p: i32, m: i32): i32 {
  return p ^ (m % 3 === 1 ? 0 : 1);
}

/**
 * BFS over one projection. kind: 0 sliceTwist, 1 sliceFlip, 2 twistFlip,
 * 3 phase2Corners, 4 phase2Edges. moves/nMoves: ALL (18) or P2_MOVES (10).
 *
 * The queue holds coordinate tuples, not flat indices: (tw, sl) for
 * kind 0, (fl, sl) for 1, (tw, fl) for 2, (coord, order, parity) for
 * 3/4. A flat-index queue would pay an integer division and a modulo
 * per transition to recover the coordinates (÷495 for the slice tables,
 * ÷24/÷48 for the phase-2 tables); the pair queue pays none — a
 * transition reads its coordinates straight from the queue entry and
 * writes the successor's coordinates straight back. Only the flat
 * table index itself is computed (one multiply + one add), which the
 * table lookup needs anyway.
 */
/**
 * Breadth-first search filling one pruning table. `packed` = 1 stores
 * two 4-bit depths per byte (the three phase-1 pair tables: their depths
 * are 0..13, so 4 bits suffice and the unvisited marker is 15); the
 * phase-2 tables stay one byte per cell. Packing halves the pair tables
 * from 6.5 MB to 3.25 MB — the same bounds, half the L3 footprint, which
 * matters most when the machine is shared and the tables would otherwise
 * be evicted between accesses.
 */
function bfsRun(t: Uint8Array, size: i32, root: i32, kind: i32, moves: StaticArray<i32>, nMoves: i32, packed: i32): void {
  t.fill(255);
  const stride: i32 = kind < 3 ? 2 : 3;
  // Decode the root index into its coordinates and enqueue it.
  let rx: i32 = 0, ry: i32 = 0, rz: i32 = 0;
  if (kind === 0) { rx = root / N_SLICE; ry = root % N_SLICE; }
  else if (kind === 1) { rx = root / N_SLICE; ry = root % N_SLICE; }
  else if (kind === 2) { rx = root / N_FLIP; ry = root % N_FLIP; }
  else { rz = root % 2; ry = (root / 2) % N_ORDER; rx = root / (2 * N_ORDER); }
  BFS_Q[0] = rx;
  BFS_Q[1] = ry;
  if (stride === 3) BFS_Q[2] = rz;
  // Root depth 0 (packed: clear only the root's nibble, keep its neighbour).
  if (packed === 1) { const bi = root >> 1; const sh = (root & 1) << 2; t[bi] = ((t[bi] as i32) & ~(15 << sh)) as u8; }
  else t[root] = 0;
  let head: i32 = 0;
  let tail: i32 = 1;
  let done: i32 = 1;
  while (head < tail) {
    const qx = BFS_Q[head * stride];
    const qy = BFS_Q[head * stride + 1];
    const qz = stride === 3 ? BFS_Q[head * stride + 2] : 0;
    head++;
    const at = kind < 3 ? qx * (kind === 2 ? N_FLIP : N_SLICE) + qy : (qx * N_ORDER + qy) * 2 + qz;
    let d: i32;
    if (packed === 1) { const byte: i32 = t[at >> 1]; d = ((byte >> ((at & 1) << 2)) & 15) + 1; }
    else d = t[at] + 1;
    for (let k = 0; k < nMoves; k++) {
      const m = moves[k];
      let to: i32 = -1;
      let nx: i32 = 0, ny: i32 = 0, nz: i32 = 0;
      if (kind === 0) {
        nx = TWIST[qx * 18 + m];
        ny = SLICEMOVE[qy * 18 + m];
        to = nx * N_SLICE + ny;
      } else if (kind === 1) {
        nx = FLIP[qx * 18 + m];
        ny = SLICEMOVE[qy * 18 + m];
        to = nx * N_SLICE + ny;
      } else if (kind === 2) {
        nx = TWIST[qx * 18 + m];
        ny = FLIP[qy * 18 + m];
        to = nx * N_FLIP + ny;
      } else if (kind === 3) {
        nx = CORNERPERM[qx * 18 + m];
        ny = ORDERMOVE[qy * 18 + m];
        nz = parityAfter(qz, m);
        to = (nx * N_ORDER + ny) * 2 + nz;
      } else {
        nx = EDGEPERM[qx * 18 + m];
        ny = ORDERMOVE[qy * 18 + m];
        nz = parityAfter(qz, m);
        to = (nx * N_ORDER + ny) * 2 + nz;
      }
      // Unvisited = 255 plain, 15 packed. First visit wins (BFS order).
      let unvisited: i32;
      if (packed === 1) { const byte: i32 = t[to >> 1]; unvisited = ((byte >> ((to & 1) << 2)) & 15) === 15 ? 1 : 0; }
      else unvisited = t[to] === 255 ? 1 : 0;
      if (unvisited === 1) {
        if (packed === 1) { const bi = to >> 1; const sh = (to & 1) << 2; t[bi] = (((t[bi] as i32) & ~(15 << sh)) | (d << sh)) as u8; }
        else t[to] = d;
        BFS_Q[tail * stride] = nx;
        BFS_Q[tail * stride + 1] = ny;
        if (stride === 3) BFS_Q[tail * stride + 2] = nz;
        tail++;
        if (++done === size) return;
      }
    }
  }
}

const ALL_MOVES_ARR: StaticArray<i32> = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];

/** Build every table the search uses. Called once by JS before solving. */
export function init(): void {
  for (let n = 0; n < 12; n++)
    for (let k = 0; k < 7; k++) BINOM[n * 7 + k] = binom(n, k);
  buildMoveMaps();
  TWIST = twistTable();
  FLIP = flipTable();
  const sliceEdges = subsetTable(11880, 8, 11, 12, false);
  CORNERPERM = subsetTable(N_CP, 0, 5, 8, true);
  EDGEPERM = subsetTable(N_EP, 0, 5, 12, false);
  SLICEMOVE = new Int16Array(N_SLICE * 18);
  for (let s = 0; s < N_SLICE; s++)
    for (let m = 0; m < 18; m++)
      SLICEMOVE[s * 18 + m] = ((sliceEdges[(s * N_ORDER) * 18 + m] / N_ORDER) as i16);
  ORDERMOVE = new Int16Array(N_ORDER * 18);
  for (let p = 0; p < N_ORDER; p++)
    for (let m = 0; m < 18; m++)
      ORDERMOVE[p * 18 + m] = (sliceEdges[(N_SLICE_COMBO * N_ORDER + p) * 18 + m] % N_ORDER) as i16;
  // Rem=0 bitmasks: bit m is set exactly when move m zeroes the
  // coordinate (twist 0 / flip 0 / slice-solved). Built from the move
  // tables just made; each table is a few KB and stays L1-resident.
  MASK_TW = new Int32Array(N_TWIST);
  for (let tw = 0; tw < N_TWIST; tw++) {
    let bits: i32 = 0;
    for (let m = 0; m < 18; m++) if (TWIST[tw * 18 + m] === 0) bits |= 1 << m;
    MASK_TW[tw] = bits;
  }
  MASK_FL = new Int32Array(N_FLIP);
  for (let fl = 0; fl < N_FLIP; fl++) {
    let bits: i32 = 0;
    for (let m = 0; m < 18; m++) if (FLIP[fl * 18 + m] === 0) bits |= 1 << m;
    MASK_FL[fl] = bits;
  }
  MASK_SL = new Int32Array(N_SLICE);
  for (let sl = 0; sl < N_SLICE; sl++) {
    let bits: i32 = 0;
    for (let m = 0; m < 18; m++) if (SLICEMOVE[sl * 18 + m] === N_SLICE_COMBO) bits |= 1 << m;
    MASK_SL[sl] = bits;
  }
  // Batched-probe scratch: one 4-slot row per phase-1 depth.
  BAT_M = new Int32Array(14 * BAT_N);
  BAT_TW = new Int32Array(14 * BAT_N);
  BAT_FL = new Int32Array(14 * BAT_N);
  BAT_SL = new Int32Array(14 * BAT_N);
  BAT_B = new Int32Array(14 * BAT_N);
  BFS_Q = new Int32Array(2 * N_TWIST * N_FLIP);
  // Pair tables packed 4-bit: (cells + 1) / 2 bytes. Depths are 0..13.
  SLICETWIST = new Uint8Array((N_SLICE * N_TWIST + 1) >> 1);
  bfsRun(SLICETWIST, N_SLICE * N_TWIST, N_SLICE_COMBO, 0, ALL_MOVES_ARR, 18, 1);
  SLICEFLIP = new Uint8Array((N_SLICE * N_FLIP + 1) >> 1);
  bfsRun(SLICEFLIP, N_SLICE * N_FLIP, N_SLICE_COMBO, 1, ALL_MOVES_ARR, 18, 1);
  TWISTFLIP = new Uint8Array((N_TWIST * N_FLIP + 1) >> 1);
  bfsRun(TWISTFLIP, N_TWIST * N_FLIP, 0, 2, ALL_MOVES_ARR, 18, 1);
  P2CORNERS = new Uint8Array(N_ORDER * N_CP * 2);
  bfsRun(P2CORNERS, N_ORDER * N_CP * 2, 0, 3, P2_MOVES, 10, 0);
  P2EDGES = new Uint8Array(N_ORDER * N_EP * 2);
  bfsRun(P2EDGES, N_ORDER * N_EP * 2, 0, 4, P2_MOVES, 10, 0);
  READY = 1;
}

export function ready(): i32 {
  return READY;
}

// ---- coordinates of a state ----

function phase1Coords(cp: StaticArray<i32>, co: StaticArray<i32>, ep: StaticArray<i32>, eo: StaticArray<i32>): void {
  P1C[0] = twistOf(co);
  P1C[1] = flipOf(eo);
  P1C[2] = subsetEncode(ep, 8, 11, 12) / N_ORDER;
}

function phase2Coords(cp: StaticArray<i32>, co: StaticArray<i32>, ep: StaticArray<i32>, eo: StaticArray<i32>): void {
  P2C[0] = subsetEncode(cp, 0, 5, 8);
  P2C[1] = subsetEncode(ep, 0, 5, 12);
  P2C[2] = subsetEncode(ep, 8, 11, 12) % N_ORDER;
  P2C[3] = cornerParity(cp);
}

/** Read one 4-bit depth from a packed pair table (E2). Forced inline so
 *  the unpack costs only a shift and an AND on the loaded byte — no call.
 *  The unpack ALU work overlaps the load latency, so it is near-free
 *  when the search is memory-bound, and the halved tables stay in L3. */
@inline
function pdb(t: Uint8Array, idx: i32): i32 {
  const byte: i32 = t[idx >> 1];
  return (byte >> ((idx & 1) << 2)) & 15;
}

/** Lower bound on the distance to G1: max of the three pair PDBs. */
function boundPhase1(tw: i32, fl: i32, sl: i32): i32 {
  let b: i32 = pdb(TWISTFLIP, tw * 2048 + fl);
  const b2: i32 = pdb(SLICETWIST, tw * N_SLICE + sl);
  if (b2 > b) b = b2;
  const b3: i32 = pdb(SLICEFLIP, fl * N_SLICE + sl);
  if (b3 > b) b = b3;
  return b;
}

// Prune-only phase-1 bound: returns a value > rem exactly when the true
// phase-1 bound exceeds rem, but stops looking up PDBs once one already
// exceeds rem. Near the leaves (small rem) the TWISTFLIP lookup alone
// prunes most children, saving the two slice-PDB loads. Only valid where
// the bound feeds nothing but the prune check — at depth >= ORDER_DEPTH.
// At shallower depths the exact max is the ordering sort key, so those
// keep the full boundPhase1 above. When the result is <= rem it IS the
// exact max (all three PDBs were read), so the value is exact in every
// non-pruned case. Also counts which database fired first (r10).
function boundPhase1Rem(tw: i32, fl: i32, sl: i32, rem: i32): i32 {
  let b: i32 = pdb(TWISTFLIP, tw * 2048 + fl);
  if (b > rem) { return b; }
  const b2: i32 = pdb(SLICETWIST, tw * N_SLICE + sl);
  if (b2 > b) b = b2;
  if (b > rem) { return b; }
  const b3: i32 = pdb(SLICEFLIP, fl * N_SLICE + sl);
  if (b3 > b) b = b3;
  return b;
}

// ---- applying a move to a cubie state (in place) ----

function turnState(cp: StaticArray<i32>, co: StaticArray<i32>, ep: StaticArray<i32>, eo: StaticArray<i32>, m: i32): void {
  for (let i = 0; i < 8; i++) { U_CP[i] = cp[i]; U_CO[i] = co[i]; }
  for (let i = 0; i < 12; i++) { U_EP[i] = ep[i]; U_EO[i] = eo[i]; }
  for (let i = 0; i < 8; i++) {
    cp[i] = U_CP[MCP[m * 8 + i]];
    co[i] = (U_CO[MCP[m * 8 + i]] + MCO[m * 8 + i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = U_EP[MEP[m * 12 + i]];
    eo[i] = (U_EO[MEP[m * 12 + i]] + MEO[m * 12 + i]) % 2;
  }
}

// ---- phase 2: DFS inside the subgroup ----

function dfsPhase2(cp: i32, ep: i32, so: i32, par: i32, depth: i32, maxDepth: i32, lastFace: i32): i32 {
  G_NODES++;
  if (G_NODES > G_BUDGET) return -1;
  // Prune-first: when the corner database alone already exceeds the
  // remaining depth, the edge database is never loaded. Same max, same
  // decisions — the max of the two is unchanged — but one load is saved
  // on every node the corner database kills on its own.
  let b: i32 = P2CORNERS[(cp * N_ORDER + so) * 2 + par];
  if (b > maxDepth - depth) return -1;
  const b2: i32 = P2EDGES[(ep * N_ORDER + so) * 2 + par];
  if (b2 > b) b = b2;
  if (b > maxDepth - depth) return -1;
  if (cp == 0 && ep == 0 && so == 0 && par == 0) return depth;
  if (depth == maxDepth) return -1;
  const n = NEXT2L[lastFace];
  for (let i = 0; i < n; i++) {
    const m = NEXT2F[lastFace * 18 + i];
    const ncp = CORNERPERM[cp * 18 + m];
    const nep = EDGEPERM[ep * 18 + m];
    const nso = ORDERMOVE[so * 18 + m];
    const npar = par ^ (m % 3 == 1 ? 0 : 1);
    G_SEQ2[depth] = m;
    const r = dfsPhase2(ncp, nep, nso, npar, depth + 1, maxDepth, FACE_OF[m]);
    if (r >= 0) return r;
    if (G_NODES > G_BUDGET) return -1;
  }
  return -1;
}

function solvePhase2(cp: i32, ep: i32, so: i32, par: i32, maxDepth: i32, lastFace: i32): i32 {
  let lb: i32 = P2CORNERS[(cp * N_ORDER + so) * 2 + par];
  const lb2: i32 = P2EDGES[(ep * N_ORDER + so) * 2 + par];
  if (lb2 > lb) lb = lb2;
  for (let d = lb; d <= maxDepth; d++) {
    if (G_NODES > G_BUDGET) return -1;
    const r = dfsPhase2(cp, ep, so, par, 0, d, lastFace);
    if (r >= 0) return r;
  }
  return -1;
}

// ---- phase 1: DFS to exactly maxDepth, via onG1 at each endpoint ----

function onG1(d1len: i32): i32 {
  // Replay the phase-1 sequence to the endpoint, but permutation-only:
  // the endpoint's phase-2 coordinates need just cp and ep (at a phase-1
  // endpoint twist and flip are 0 by definition, so co/eo are all zero
  // and carry no information). The replay below is 20 plain indexed
  // copies per move, no divisions, and the coordinates are read off the
  // replayed arrays with the same subset tables.
  for (let i = 0; i < 8; i++) H_CP[i] = G_CP[i];
  for (let i = 0; i < 12; i++) H_EP[i] = G_EP[i];
  for (let i = 0; i < d1len; i++) {
    const m = G_SEQ[i];
    for (let j = 0; j < 8; j++) U_CP[j] = H_CP[j];
    for (let j = 0; j < 12; j++) U_EP[j] = H_EP[j];
    for (let j = 0; j < 8; j++) H_CP[j] = U_CP[MCP[m * 8 + j]];
    for (let j = 0; j < 12; j++) H_EP[j] = U_EP[MEP[m * 12 + j]];
  }
  // Endpoint phase-2 coordinates from the replayed permutation only.
  const cp = subsetEncode(H_CP, 0, 5, 8);
  const ep = subsetEncode(H_EP, 0, 5, 12);
  const so = subsetEncode(H_EP, 8, 11, 12) % N_ORDER;
  const par = cornerParity(H_CP);
  // Prune-first here too: the corner lower bound alone can already rule
  // this endpoint out, so the edge database is only read when needed.
  let lb2: i32 = P2CORNERS[(cp * N_ORDER + so) * 2 + par];
  if (d1len + lb2 < G_BEST) {
    const l2: i32 = P2EDGES[(ep * N_ORDER + so) * 2 + par];
    if (l2 > lb2) lb2 = l2;
  }
  if (d1len + lb2 >= G_BEST) return 0;
  const lastFace2 = d1len == 0 ? 6 : FACE_OF[G_SEQ[d1len - 1]];
  const p2len = solvePhase2(cp, ep, so, par, G_BEST - d1len - 1, lastFace2);
  if (p2len >= 0) {
    const total = d1len + p2len;
    if (total < G_BEST) {
      G_BEST = total;
      G_BESTNODES = G_NODES;
      G_BESTD1 = d1len;
      for (let i = 0; i < d1len; i++) G_BESTSEQ[i] = G_SEQ[i];
      for (let i = 0; i < p2len; i++) G_BESTSEQ[d1len + i] = G_SEQ2[i];
      G_BESTLEN = total;
    }
  }
  return G_NODES > G_BUDGET ? 1 : 0;
}

// Slice-PDB half of the prune-only bound, when the twist/flip value is
// already known (PRUNE_MODE 1): returns the exact max when it fits in
// rem, else a value above rem. Counts which slice database fired.
function boundPhase1Rest(tw: i32, fl: i32, sl: i32, rem: i32, b0: i32): i32 {
  let b = b0;
  const b2: i32 = pdb(SLICETWIST, tw * N_SLICE + sl);
  if (b2 > b) b = b2;
  if (b > rem) { return b; }
  const b3: i32 = pdb(SLICEFLIP, fl * N_SLICE + sl);
  if (b3 > b) b = b3;
  return b;
}

function dfsPhase1(tw: i32, fl: i32, sl: i32, depth: i32, maxDepth: i32, lastFace: i32, bound: i32): i32 {
  G_NODES++;
  if (G_NODES > G_BUDGET) return 1;
  if (depth == maxDepth) {
    if (tw == 0 && fl == 0 && sl == N_SLICE_COMBO) {
      // The phase-1 sequence must not end on a subgroup move, or the
      // same state would be reachable with a shorter phase 1.
      if (depth == 0 || IS_P2[G_SEQ[depth - 1]] == 0) return onG1(depth);
    }
    return 0;
  }
  // (No entry bound check: the caller always passes the child's exact
  // bound, and only recurses when it fits the remaining depth — the
  // check `bound > maxDepth - depth` can never fire. It was removed.)
  const tw18 = tw * 18;
  const fl18 = fl * 18;
  const sl18 = sl * 18;
  const n = NEXT1L[lastFace];
  const rem = maxDepth - depth - 1;
  // PARENT-SIDE PRUNING. The child's bound is already known here (the
  // ordering sort key below, boundPhase1Rem in the deep loop), and the
  // child would check it first thing on entry and return 0 when it
  // exceeds the remaining depth. Skipping the call is exactly
  // equivalent — the child does nothing else before that check — except
  // the node is never counted, so the budget now buys only work-doing
  // nodes. In the ordered branch the children are sorted ascending by
  // bound, so once one child's bound exceeds the remaining depth, every
  // later child does too: break, not continue.
  if (depth < ORDER_DEPTH) {
    // Order the children by phase-1 bound, lowest first (stable insertion
    // sort: ties keep the fixed face order, so the search stays deterministic).
    const base = depth * 18;
    for (let i = 0; i < n; i++) {
      const m = NEXT1F[lastFace * 18 + i];
      const ntw = TWIST[tw18 + m];
      const nfl = FLIP[fl18 + m];
      const nsl = SLICEMOVE[sl18 + m];
      ORD_M[base + i] = m;
      ORD_TW[base + i] = ntw;
      ORD_FL[base + i] = nfl;
      ORD_SL[base + i] = nsl;
      ORD_B[base + i] = boundPhase1(ntw, nfl, nsl);
    }
    for (let i = 1; i < n; i++) {
      const bm = ORD_B[base + i];
      const mm = ORD_M[base + i];
      const twm = ORD_TW[base + i];
      const flm = ORD_FL[base + i];
      const slm = ORD_SL[base + i];
      let j = i - 1;
      while (j >= 0 && ORD_B[base + j] > bm) {
        ORD_B[base + j + 1] = ORD_B[base + j];
        ORD_M[base + j + 1] = ORD_M[base + j];
        ORD_TW[base + j + 1] = ORD_TW[base + j];
        ORD_FL[base + j + 1] = ORD_FL[base + j];
        ORD_SL[base + j + 1] = ORD_SL[base + j];
        j--;
      }
      ORD_B[base + j + 1] = bm;
      ORD_M[base + j + 1] = mm;
      ORD_TW[base + j + 1] = twm;
      ORD_FL[base + j + 1] = flm;
      ORD_SL[base + j + 1] = slm;
    }
    for (let i = 0; i < n; i++) {
      if (ORD_B[base + i] > maxDepth - depth - 1) {
        G_PRUNED += n - i;
        break;
      }
      const m = ORD_M[base + i];
      G_SEQ[depth] = m;
      const stop = dfsPhase1(ORD_TW[base + i], ORD_FL[base + i], ORD_SL[base + i], depth + 1, maxDepth, FACE_OF[m], ORD_B[base + i]);
      if (stop == 1) return 1;
    }
    return 0;
  }
  // REM=0 FAST PATH. At remaining depth 0 the prune test is exactly
  // "the child's coordinates are (0, 0, slice-solved)": the bound is
  // the max of the three pair PDBs, and each PDB is 0 exactly when its
  // two coordinates are solved, so the max is 0 exactly when all three
  // are solved — and > 0 otherwise. No PDB load can add information.
  // The surviving moves are the intersection of three bitmasks (which
  // moves zero the twist / the flip / the slice) with the allowed-move
  // mask — three L1-resident loads replace ~15 children x up to 3
  // random PDB loads. Survivors are tried in increasing move order,
  // exactly as the plain loop would, and each survivor still enters
  // dfsPhase1 normally (so the endpoint node IS counted, the budget
  // accounting is unchanged, and the explored tree is identical).
  if (rem == 0) {
    const bits = MASK_TW[tw] & MASK_FL[fl] & MASK_SL[sl] & ALLOW[lastFace];
    let survivors: i32 = 0;
    for (let m = 0; m < 18; m++) if ((bits & (1 << m)) !== 0) survivors++;
    for (let m = 0; m < 18; m++) {
      if ((bits & (1 << m)) === 0) continue;
      G_SEQ[depth] = m;
      const stop = dfsPhase1(0, 0, N_SLICE_COMBO, depth + 1, maxDepth, FACE_OF[m], 0);
      if (stop == 1) return 1;
    }
    return 0;
  }
  // Plain child loop (E7 batched-probe REVERTED: the batch wrote every
  // probed child through the BAT_* arrays and read it back, and that
  // memory round-trip cost far more than the extra load overlap it
  // bought — control wall 44.3 s vs 31.3 s. The CPU's out-of-order
  // window already overlaps the independent loads of successive loop
  // iterations; the batching added traffic without adding parallelism
  // the CPU did not already have.)
  const nfBase = lastFace * 18;
  for (let i = 0; i < n; i++) {
    const m = NEXT1F[nfBase + i];
    // NOTE: TWIST/FLIP are Int16Array, so an unannotated `const ntw`
    // infers i16 — and `ntw * 2048` then wraps at 16 bits (a 563 twist
    // gave index -26,428 and a wasm abort in prune mode 1). The explicit
    // i32 annotation forces the multiply into 32-bit arithmetic.
    const ntw: i32 = TWIST[tw18 + m];
    const nfl: i32 = FLIP[fl18 + m];
    if (PRUNE_MODE == 1) {
      // Twist/flip first: when it alone prunes the child, the slice
      // lookup and both slice databases are skipped entirely.
      const b0: i32 = pdb(TWISTFLIP, ntw * 2048 + nfl);
      if (b0 > rem) {
        continue;
      }
      const nsl: i32 = SLICEMOVE[sl18 + m];
      const cb = boundPhase1Rest(ntw, nfl, nsl, rem, b0);
      if (cb > rem) {
        continue;
      }
      G_SEQ[depth] = m;
      const stop = dfsPhase1(ntw, nfl, nsl, depth + 1, maxDepth, FACE_OF[m], cb);
      if (stop == 1) return 1;
    } else {
      const nsl: i32 = SLICEMOVE[sl18 + m];
      const cb = boundPhase1Rem(ntw, nfl, nsl, rem);
      if (cb > rem) {
        continue;
      }
      G_SEQ[depth] = m;
      const stop = dfsPhase1(ntw, nfl, nsl, depth + 1, maxDepth, FACE_OF[m], cb);
      if (stop == 1) return 1;
    }
  }
  return 0;
}

// ---- one view: iterative deepening over phase-1 depth ----

function solveOne(maxTotal: i32): i32 {
  phase1Coords(G_CP, G_CO, G_EP, G_EO);
  const tw0 = P1C[0];
  const fl0 = P1C[1];
  const sl0 = P1C[2];
  const lb1 = boundPhase1(tw0, fl0, sl0);
  G_BEST = maxTotal;
  G_BESTLEN = -1;
  G_BESTNODES = -1;
  G_BESTD1 = -1;
  G_NCAPS = 0;
  G_D1DONE = -1;
  for (let d1 = lb1; d1 < G_BEST; d1++) {
    if (G_NODES > G_BUDGET) break;
    const aborted = dfsPhase1(tw0, fl0, sl0, 0, d1, 6, lb1);
    G_CAPS[G_NCAPS] = G_NODES;
    G_NCAPS++;
    if (aborted == 0) G_D1DONE = d1;
    if (aborted == 1 && G_NODES > G_BUDGET) break;
    if (d1 + 1 >= G_BEST) break;
  }
  return G_BESTLEN;
}

// ---- JS-facing exports ----

/**
 * Solve one view (one axis, optionally inverted) of the cube whose cubie
 * arrays sit at the given pointers (8+8+12+12 i32s in linear memory).
 * Writes the best move sequence (bytes 0..17) to the result buffer and
 * returns its length, or -1 when nothing fits in the node budget.
 */
export function solveView(cpPtr: i32, coPtr: i32, epPtr: i32, eoPtr: i32, maxTotal: i32, budget: i32): i32 {
  for (let i = 0; i < 8; i++) {
    G_CP[i] = load<i32>(changetype<usize>(cpPtr + i * 4));
    G_CO[i] = load<i32>(changetype<usize>(coPtr + i * 4));
  }
  for (let i = 0; i < 12; i++) {
    G_EP[i] = load<i32>(changetype<usize>(epPtr + i * 4));
    G_EO[i] = load<i32>(changetype<usize>(eoPtr + i * 4));
  }
  G_NODES = 0;
  G_BUDGET = budget;
  G_P1NODES = 0;
  G_P2NODES = 0;
  G_ENDPOINTS = 0;
  G_PRUNED = 0;
  G_PR_TF = 0;
  G_PR_ST = 0;
  G_PR_SF = 0;
  G_C_REM0 = 0;
  G_C_REM1 = 0;
  G_C_REM2P = 0;
  G_PR_REM0 = 0;
  const len = solveOne(maxTotal);
  if (len >= 0) {
    for (let i = 0; i < len; i++) G_RESULT[i] = G_BESTSEQ[i] as u8;
  }
  return len;
}

/** Phase-1 lower bound of the cube at the given pointers (for view sorting). */
export function phase1BoundOf(cpPtr: i32, coPtr: i32, epPtr: i32, eoPtr: i32): i32 {
  for (let i = 0; i < 8; i++) {
    T_CP[i] = load<i32>(changetype<usize>(cpPtr + i * 4));
    T_CO[i] = load<i32>(changetype<usize>(coPtr + i * 4));
  }
  for (let i = 0; i < 12; i++) {
    T_EP[i] = load<i32>(changetype<usize>(epPtr + i * 4));
    T_EO[i] = load<i32>(changetype<usize>(eoPtr + i * 4));
  }
  phase1Coords(T_CP, T_CO, T_EP, T_EO);
  return boundPhase1(P1C[0], P1C[1], P1C[2]);
}

/** Apply move m (0..17) in place to the cubie arrays at the pointers. */
export function applyMove(cpPtr: i32, coPtr: i32, epPtr: i32, eoPtr: i32, m: i32): void {
  for (let i = 0; i < 8; i++) {
    T_CP[i] = load<i32>(changetype<usize>(cpPtr + i * 4));
    T_CO[i] = load<i32>(changetype<usize>(coPtr + i * 4));
  }
  for (let i = 0; i < 12; i++) {
    T_EP[i] = load<i32>(changetype<usize>(epPtr + i * 4));
    T_EO[i] = load<i32>(changetype<usize>(eoPtr + i * 4));
  }
  turnState(T_CP, T_CO, T_EP, T_EO, m);
  for (let i = 0; i < 8; i++) {
    store<i32>(changetype<usize>(cpPtr + i * 4), T_CP[i]);
    store<i32>(changetype<usize>(coPtr + i * 4), T_CO[i]);
  }
  for (let i = 0; i < 12; i++) {
    store<i32>(changetype<usize>(epPtr + i * 4), T_EP[i]);
    store<i32>(changetype<usize>(eoPtr + i * 4), T_EO[i]);
  }
}

export function resultPtr(): i32 {
  return changetype<i32>(G_RESULT);
}

export function getNodes(): i32 {
  return G_NODES;
}

export function getP1Nodes(): i32 {
  return G_P1NODES;
}

export function getP2Nodes(): i32 {
  return G_P2NODES;
}

export function getEndpoints(): i32 {
  return G_ENDPOINTS;
}

export function getD1Done(): i32 {
  return G_D1DONE;
}

export function getNCaps(): i32 {
  return G_NCAPS;
}

export function getCap(i: i32): i32 {
  return G_CAPS[i];
}

/** Node count when the best solution was found (-1 if none). */
export function getBestNodes(): i32 {
  return G_BESTNODES;
}

/** Phase-1 depth at which the best solution was found (-1 if none). */
export function getBestD1(): i32 {
  return G_BESTD1;
}

/** Children skipped by parent-side pruning in the last view. */
export function getPruned(): i32 {
  return G_PRUNED;
}

/** Pruned children by which database fired first (deep loop, rem>=1). */
export function getPruneTF(): i32 {
  return G_PR_TF;
}

export function getPruneST(): i32 {
  return G_PR_ST;
}

export function getPruneSF(): i32 {
  return G_PR_SF;
}

/** Children considered by remaining depth (deep + ordered loops). */
export function getChildRem0(): i32 {
  return G_C_REM0;
}

export function getChildRem1(): i32 {
  return G_C_REM1;
}

export function getChildRem2p(): i32 {
  return G_C_REM2P;
}

/** Pruned children handled by the rem=0 bitmask path. */
export function getPrunedRem0(): i32 {
  return G_PR_REM0;
}

// ---- raw memory allocation for JS callers ----

/** Allocate n bytes in linear memory and return the pointer (JS-owned scratch). */
export function alloc(n: i32): i32 {
  return heap.alloc(n) as i32;
}

/** Current linear memory size in bytes. */
export function memBytes(): i32 {
  return memory.size() * 65536;
}
