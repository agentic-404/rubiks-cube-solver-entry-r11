// Multi-axis support: the three whole-cube rotations that give the
// search its three "up" axes (UD, FB, RL), plus facelet relabelling.
//
// Only the axis machinery is kept: the 16-symmetry maps are gone — a
// flip-coordinate map is not a function of flip alone, and the
// symmetry-strengthened pair-table bound gains exactly zero by
// construction. What the multi-axis search needs is the axis cubie maps
// (axisMaps) and facelet relabelling (relabelCube), which keeps the
// cube legal: a whole-cube rotation as a cubie map would move the
// centres and break the corner/edge parity the phase-2 search relies on.

import {
  FACE_LETTERS,
  faceletsToState,
  faceletsToStateLoose,
  stateToFacelets,
} from './cube.ts';
import type { CubeState, CubieMap } from './cube.ts';

// 3D position of facelet number i (face = i/9, row/column inside the face).
// Axes: x right, y up, z out of F.
function faceletPos(i: number): [number, number, number] {
  const f = (i / 9) | 0;
  const r = ((i % 9) / 3) | 0;
  const c = i % 3;
  if (f === 0) return [c - 1, 1, r - 1];
  if (f === 1) return [1, 1 - r, 1 - c];
  if (f === 2) return [c - 1, 1 - r, 1];
  if (f === 3) return [c - 1, -1, 1 - r];
  if (f === 4) return [-1, 1 - r, c - 1];
  return [1 - c, 1 - r, -1];
}

const FACE_NORMALS: [number, number, number][] = [
  [0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1],
];

// Facelet number from face + 3D position (the inverse of faceletPos).
function faceletIndex(f: number, x: number, y: number, z: number): number {
  let r: number;
  let c: number;
  if (f === 0) { r = z + 1; c = x + 1; }
  else if (f === 1) { r = 1 - y; c = 1 - z; }
  else if (f === 2) { r = 1 - y; c = x + 1; }
  else if (f === 3) { r = 1 - z; c = x + 1; }
  else if (f === 4) { r = 1 - y; c = z + 1; }
  else { r = 1 - y; c = 1 - x; }
  return f * 9 + r * 3 + c;
}

function normalToFace(n: [number, number, number]): number {
  for (let f = 0; f < 6; f++) {
    if (FACE_NORMALS[f][0] === n[0] && FACE_NORMALS[f][1] === n[1] && FACE_NORMALS[f][2] === n[2]) return f;
  }
  return -1;
}

type VecFn = (v: [number, number, number]) => [number, number, number];

/** Facelet permutation of one rotation: out[i] = the old facelet that
 *  lands on new position i. */
function rotationPerm(R: VecFn): number[] {
  const p = new Array<number>(54);
  for (let j = 0; j < 54; j++) {
    const pos = faceletPos(j);
    const n = FACE_NORMALS[(j / 9) | 0];
    const p2 = R(pos);
    const n2 = R(n);
    p[faceletIndex(normalToFace(n2), p2[0], p2[1], p2[2])] = j;
  }
  return p;
}

const IDENTITY_PERM: number[] = [];
for (let i = 0; i < 54; i++) IDENTITY_PERM.push(i);

const SOLVED_STRING = 'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB';

/** Cubie map of a facelet permutation (only for pure rotations):
 *  turn the solved cube by it and read the state back. */
function mapFromPerm(perm: number[]): CubieMap {
  const after = new Array<string>(54);
  for (let i = 0; i < 54; i++) after[i] = SOLVED_STRING[perm[i]];
  const s = faceletsToStateLoose(after.join(''));
  if (s === null) throw new Error('rotation perm names no cube');
  return { cp: s.cp, co: s.co, ep: s.ep, eo: s.eo };
}

// ---- the three axes: rotations that move the U/D axis ----
// rotF: tips the cube forward (U -> F, F -> D, D -> B, B -> U).
// rotR: tips it right (U -> R, R -> D, D -> L, L -> U).
const rotF: VecFn = (v) => [v[0], v[2], -v[1]];
const rotR: VecFn = (v) => [-v[1], v[0], v[2]];
const rotFBack: VecFn = (v) => [v[0], -v[2], v[1]];
const rotRBack: VecFn = (v) => [v[1], -v[0], v[2]];

export interface Axes {
  /** Cubie map of each axis: 0 = UD (identity), 1 = FB, 2 = RL. */
  maps: CubieMap[];
  /** unlabel[axis*18 + m] = the move in the original frame for move m
   *  in the axis frame. */
  unlabel: Int8Array;
}

export function buildAxes(): Axes {
  const maps = [mapFromPerm(IDENTITY_PERM), mapFromPerm(rotationPerm(rotF)), mapFromPerm(rotationPerm(rotR))];
  const unlabel = new Int8Array(3 * 18);
  const backs: VecFn[] = [(v) => v, rotFBack, rotRBack];
  for (let a = 0; a < 3; a++) {
    for (let nf = 0; nf < 6; nf++) {
      const old = normalToFace(backs[a](FACE_NORMALS[nf]));
      for (let p = 0; p < 3; p++) unlabel[a * 18 + nf * 3 + p] = old * 3 + p;
    }
  }
  return { maps, unlabel };
}

// ---- axis relabelling via facelets (parity kept) ----
//
// A whole-cube rotation as a cubie map shifts the centres, so the
// state's corner/edge parity no longer matches and phase 2 breaks.
// Relabelling does not turn the cubie state: it renames faces through
// the facelet string. For axis a (rotation R): the new facelet at
// position i is the old colour from position P[i] (P = the facelet
// permutation of R), renamed by sigma (sigma[g] = the target face of
// R(g)) so the centres come back to place. The result is a legal cube
// state (matching parity) with a new U/D axis — that is what the
// multi-axis search uses.

const AXIS_ROTS: VecFn[] = [
  (v) => v,
  rotF,
  rotR,
];

const AXIS_PERMS: number[][] = AXIS_ROTS.map((R) => rotationPerm(R));

const AXIS_SIGMA: number[][] = AXIS_ROTS.map((R) => {
  const s = new Array<number>(6);
  for (let g = 0; g < 6; g++) s[g] = normalToFace(R(FACE_NORMALS[g]));
  return s;
});

/** The facelet string after relabelling to axis a (0 = unchanged). */
export function relabelFacelets(facelets: string, a: number): string {
  if (a === 0) return facelets;
  const P = AXIS_PERMS[a];
  const sig = AXIS_SIGMA[a];
  const out = new Array<string>(54);
  for (let i = 0; i < 54; i++) {
    const oldFace = FACE_LETTERS.indexOf(facelets[P[i]]);
    out[i] = FACE_LETTERS[sig[oldFace]];
  }
  return out.join('');
}

/** The cube state after relabelling to axis a (a legal state, parity kept). */
export function relabelCube(s: CubeState, a: number): CubeState | null {
  if (a === 0) return s;
  return faceletsToState(relabelFacelets(stateToFacelets(s), a));
}
