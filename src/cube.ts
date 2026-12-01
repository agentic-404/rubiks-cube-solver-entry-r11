// Cube model for the r11 solver — cold path only (facelets, single
// moves, solution checking). The search itself lives in WebAssembly.
//
// A state is four plain arrays: cp/co for the corners, ep/eo for the
// edges. cp[i] is the cubie sitting in slot i; co[i] is its twist,
// counted so 0 means the cubie's U/D sticker is on a U/D face. ep/eo
// are the same idea for edges. Slots follow Kociemba order:
//   corners: URF UFL ULB UBR DFR DLF DBL DRB
//   edges:   UR UF UL UB DR DF DL DB FR FL BL BR
// A move is four arrays of the same shape: applying it puts at slot i
// the old cubie from slot map.cp[i], twisted by map.co[i] (and likewise
// for edges).

export const FACE_LETTERS = 'URFDLB';

export interface CubeState {
  cp: number[];
  co: number[];
  ep: number[];
  eo: number[];
}

export interface CubieMap {
  cp: number[];
  co: number[];
  ep: number[];
  eo: number[];
}

export function solvedState(): CubeState {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7],
    co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

export function copyState(s: CubeState): CubeState {
  return { cp: [...s.cp], co: [...s.co], ep: [...s.ep], eo: [...s.eo] };
}

export function isSolvedState(s: CubeState): boolean {
  for (let i = 0; i < 8; i++) if (s.cp[i] !== i || s.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (s.ep[i] !== i || s.eo[i] !== 0) return false;
  return true;
}

// ---- the six quarter turns, as flat per-face tables ----
// One row per face (U R F D L B). A quarter turn is read clockwise
// looking at the face from outside. These numbers are the cube model
// itself; the verify script checks all 18 powers of them against the
// kit's reference moves.

// Corner permutation of each quarter turn, face-major (6 rows x 8).
const Q_CP: number[][] = [
  [3, 0, 1, 2, 4, 5, 6, 7],
  [4, 1, 2, 0, 7, 5, 6, 3],
  [1, 5, 2, 3, 0, 4, 6, 7],
  [0, 1, 2, 3, 5, 6, 7, 4],
  [0, 2, 6, 3, 4, 1, 5, 7],
  [0, 1, 3, 7, 4, 5, 2, 6],
];
// Corner twist gained by each quarter turn (0 for U/D turns).
const Q_CO: number[][] = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [2, 0, 0, 1, 1, 0, 0, 2],
  [1, 2, 0, 0, 2, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 0, 0, 2, 1, 0],
  [0, 0, 1, 2, 0, 0, 2, 1],
];
// Edge permutation of each quarter turn, face-major (6 rows x 12).
const Q_EP: number[][] = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11],
  [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0],
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11],
  [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11],
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11],
  [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7],
];
// Edge flip gained by each quarter turn (only F/B turns flip edges).
const Q_EO: number[][] = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
];

function quarterMap(face: number): CubieMap {
  return {
    cp: [...Q_CP[face]],
    co: [...Q_CO[face]],
    ep: [...Q_EP[face]],
    eo: [...Q_EO[face]],
  };
}

/** Apply a cubie map to a state, in place, and return the state. */
export function applyMap(s: CubeState, m: CubieMap): CubeState {
  const cp = new Array<number>(8);
  const co = new Array<number>(8);
  const ep = new Array<number>(12);
  const eo = new Array<number>(12);
  for (let i = 0; i < 8; i++) {
    cp[i] = s.cp[m.cp[i]];
    co[i] = (s.co[m.cp[i]] + m.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = s.ep[m.ep[i]];
    eo[i] = (s.eo[m.ep[i]] + m.eo[i]) % 2;
  }
  s.cp = cp;
  s.co = co;
  s.ep = ep;
  s.eo = eo;
  return s;
}

/** The map that does `first` and then `second`. */
export function thenMap(first: CubieMap, second: CubieMap): CubieMap {
  const cp = new Array<number>(8);
  const co = new Array<number>(8);
  const ep = new Array<number>(12);
  const eo = new Array<number>(12);
  for (let i = 0; i < 8; i++) {
    const from = second.cp[i];
    cp[i] = first.cp[from];
    co[i] = (first.co[from] + second.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    const from = second.ep[i];
    ep[i] = first.ep[from];
    eo[i] = (first.eo[from] + second.eo[i]) % 2;
  }
  return { cp, co, ep, eo };
}

/** The map that undoes `m`. */
export function inverseMap(m: CubieMap): CubieMap {
  const cp = new Array<number>(8);
  const co = new Array<number>(8);
  const ep = new Array<number>(12);
  const eo = new Array<number>(12);
  for (let i = 0; i < 8; i++) {
    cp[m.cp[i]] = i;
    co[m.cp[i]] = (3 - m.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[m.ep[i]] = i;
    eo[m.ep[i]] = m.eo[i];
  }
  return { cp, co, ep, eo };
}

/** All 18 moves, face-major: face*3 + power (0 quarter, 1 half, 2 back). */
export const ALL_MOVES: CubieMap[] = (() => {
  const out: CubieMap[] = [];
  for (let f = 0; f < 6; f++) {
    const q = quarterMap(f);
    const half = thenMap(q, q);
    out.push(q, half, thenMap(half, q));
  }
  return out;
})();

/** Turn state `s` by move number `m` (face*3 + power), in place. */
export function turnState(s: CubeState, m: number): CubeState {
  return applyMap(s, ALL_MOVES[m]);
}

/** Printable name of move `m`, e.g. 0 -> "U", 1 -> "U2", 2 -> "U'". */
export function moveName(m: number): string {
  return FACE_LETTERS[(m / 3) | 0] + ['', '2', "'"][m % 3];
}

/** Parse "U R2 F'" into move numbers, or null on bad input. */
export function parseMoveString(text: string): number[] | null {
  const out: number[] = [];
  for (const tok of text.split(/\s+/)) {
    if (tok === '') continue;
    const hit = /^([URFDLB])([2']?)$/.exec(tok);
    if (hit === null) return null;
    out.push(FACE_LETTERS.indexOf(hit[1]) * 3 + (hit[2] === '' ? 0 : hit[2] === '2' ? 1 : 2));
  }
  return out;
}

/** The move that undoes `m`: quarter <-> back, half stays half. */
export function inverseMove(m: number): number {
  const p = m % 3;
  if (p === 0) return m + 2;
  if (p === 1) return m;
  return m - 2;
}

/** A sequence run backwards with every move inverted. */
export function invertSequence(seq: number[]): number[] {
  const out = new Array<number>(seq.length);
  for (let i = 0; i < seq.length; i++) out[i] = inverseMove(seq[seq.length - 1 - i]);
  return out;
}

/** The state that undoes `s`. */
export function invertCube(s: CubeState): CubeState {
  const m = inverseMap(s as unknown as CubieMap);
  return { cp: m.cp, co: m.co, ep: m.ep, eo: m.eo };
}

// ---- facelets: the 54-letter string, faces U R F D L B, nine per face,
// read row by row from outside (U on top for the side faces, F below
// the U picture and above the D picture). ----

// Facelet slots of each cubie, U-or-D facelet listed first.
const CORNER_SLOTS: number[][] = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_SLOTS: number[][] = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
// The colour letters of each home cubie, in slot order.
const CORNER_NAMES = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_NAMES = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

/** The facelet string of a state. */
export function stateToFacelets(s: CubeState): string {
  const out = new Array<string>(54);
  for (let f = 0; f < 6; f++) out[9 * f + 4] = FACE_LETTERS[f];
  for (let i = 0; i < 8; i++) {
    const slots = CORNER_SLOTS[i];
    const name = CORNER_NAMES[s.cp[i]];
    for (let n = 0; n < 3; n++) out[slots[(n + s.co[i]) % 3]] = name[n];
  }
  for (let i = 0; i < 12; i++) {
    const slots = EDGE_SLOTS[i];
    const name = EDGE_NAMES[s.ep[i]];
    for (let n = 0; n < 2; n++) out[slots[(n + s.eo[i]) % 2]] = name[n];
  }
  return out.join('');
}

/** The state behind a facelet string, or null when it names no cube. */
export function faceletsToState(text: string): CubeState | null {
  if (typeof text !== 'string' || !/^[URFDLB]{54}$/.test(text)) return null;
  for (let f = 0; f < 6; f++) if (text[9 * f + 4] !== FACE_LETTERS[f]) return null;
  const s = solvedState();
  const seenCorners = new Set<number>();
  for (let i = 0; i < 8; i++) {
    const slots = CORNER_SLOTS[i];
    // Twist: where the U/D sticker of this corner sits (0, 1 or 2).
    let twist = 0;
    while (twist < 3 && text[slots[twist]] !== 'U' && text[slots[twist]] !== 'D') twist++;
    if (twist === 3) return null;
    const cols = text[slots[twist]] + text[slots[(twist + 1) % 3]] + text[slots[(twist + 2) % 3]];
    const j = CORNER_NAMES.indexOf(cols);
    if (j < 0 || seenCorners.has(j)) return null;
    seenCorners.add(j);
    s.cp[i] = j;
    s.co[i] = twist;
  }
  const seenEdges = new Set<number>();
  for (let i = 0; i < 12; i++) {
    const slots = EDGE_SLOTS[i];
    const a = text[slots[0]];
    const b = text[slots[1]];
    let j = EDGE_NAMES.indexOf(a + b);
    let flip = 0;
    if (j < 0) {
      j = EDGE_NAMES.indexOf(b + a);
      flip = 1;
    }
    if (j < 0 || seenEdges.has(j)) return null;
    seenEdges.add(j);
    s.ep[i] = j;
    s.eo[i] = flip;
  }
  // Round-trip: the parsed state must spell the same facelets back.
  if (stateToFacelets(s) !== text) return null;
  return s;
}

/** A state from facelets without demanding the centres in place — for
 *  whole-cube turns (pure rotations), which move the centres. Corners
 *  are recognised by their colour set; orientation by the U/D facelet.
 *  Only for rotations: mirror images have no cubie map. */
export function faceletsToStateLoose(text: string): CubeState | null {
  if (typeof text !== 'string' || !/^[URFDLB]{54}$/.test(text)) return null;
  const s = solvedState();
  const seenCorners = new Set<number>();
  for (let i = 0; i < 8; i++) {
    const slots = CORNER_SLOTS[i];
    let twist = 0;
    while (twist < 3 && text[slots[twist]] !== 'U' && text[slots[twist]] !== 'D') twist++;
    if (twist === 3) return null;
    const key = [text[slots[0]], text[slots[1]], text[slots[2]]].sort().join('');
    let j = -1;
    for (let k = 0; k < 8; k++) {
      if (CORNER_NAMES[k].split('').sort().join('') === key) { j = k; break; }
    }
    if (j < 0 || seenCorners.has(j)) return null;
    seenCorners.add(j);
    s.cp[i] = j;
    s.co[i] = twist;
  }
  const seenEdges = new Set<number>();
  for (let i = 0; i < 12; i++) {
    const slots = EDGE_SLOTS[i];
    const a = text[slots[0]];
    const b = text[slots[1]];
    let j = EDGE_NAMES.indexOf(a + b);
    let flip = 0;
    if (j < 0) {
      j = EDGE_NAMES.indexOf(b + a);
      flip = 1;
    }
    if (j < 0 || seenEdges.has(j)) return null;
    seenEdges.add(j);
    s.ep[i] = j;
    s.eo[i] = flip;
  }
  return s;
}

/** Replay a move sequence on a state; true when it ends solved. */
export function checkSolution(start: CubeState, seq: number[]): boolean {
  const s = copyState(start);
  for (const m of seq) turnState(s, m);
  return isSolvedState(s);
}

/** A move sequence as text, e.g. "U R2 F'". */
export function sequenceToString(seq: number[]): string {
  return seq.map(moveName).join(' ');
}
