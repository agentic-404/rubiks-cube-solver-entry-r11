// Rubiks Cube Solver: solves every cube in the input directory with
// Herbert Kociemba's two-phase algorithm and writes one solution per cube.
//
// The program reads MAKEFUN_INPUT_DIR/<id>/cube.txt and writes
// MAKEFUN_OUTPUT_DIR/<id>/solution.txt, creating the folders itself. Each
// solution is a move string in the half-turn metric (U, U2, U', ...).
//
// How it searches: for each cube it tries six views — three axes (the UD,
// FB and RL face pairs as the "up" axis, reached by relabelling the faces
// so the cube stays a legal cube) times the cube and its inverse — and
// keeps the shortest solution across all six. Each view is a two-phase
// search: phase 1 by iterative deepening into the subgroup, then phase 2
// inside it, both guided by pruning tables built at startup by
// breadth-first search. Nothing is shipped as a lookup table.
//
// What is new in r11: SPEED. The engine carries the r10 design (parent-
// side pruning, prune mode 1, dynamic redistribution) plus the r11
// fast paths measured in r11-notes.md — the rem=0 bitmask path in the
// phase-1 deep loop, prune-first phase-2 bounds, and a division-free
// BFS at init. The budget below is set from binary-searched minima
// measured under the parent-side-pruning counting (see r10-notes.md);
// the r10 numbers do not carry over unchanged.
//
// NOTE on the wall: the search effort is a fixed count of search nodes
// per cube, never wall-clock time, so two runs of this program produce
// byte-identical outputs. The server wall is the binding constraint:
// the server runs this code at ~2.2-2.5M new-nodes/s (bounded by r6's
// timeout at ~140M new nodes and r7's pass at ~125M), plus ~4 s of
// table-build init, against a 60 s wall — so the shipped total must
// stay well under ~125M nodes AND the VM wall must stay under 36 s
// (see the r11 ship gate in the brief). The r11 engine is faster per
// node than r10's, so the same node total costs less wall — the
// numbers in r11-notes.md, not the r10 ones, decide shippability.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSolution, faceletsToState, sequenceToString } from './src/cube.ts';
import { loadWasm, solveCube } from './src/wasm.ts';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Search nodes spent on each cube before keeping the shortest solution found.
// r11 SHIPPED configuration (see r11-notes.md for the measurement that
// picks it): the r10 i009-alone retune — binary-searched minima under
// the parent-side-pruning counting: pos1 6.971M (i007's 16), pos2 6.239M
// (i009's 18), pos3 0.930M (i003's 16), each plus ~1-2% margin; pos0
// 0.3M so it finds its opening solution and sets a tight cap for the
// win views (measured: pos0 at 0.1M loosens i003's cap from 18 to 20 and
// its win needs more than its 0.95M allowance — i003 dropped to 19,
// score 805,378); pos4/pos5 0.05M crumbs. Total 14.7M/cube, 147.0M for
// the set, practice 823,193. On the r10 engine that cost VM wall ~44 s
// (server ~62-71 s, OVER the wall); on the r11 engine the same node
// total costs less — see r11-notes.md for the measured wall and the
// server estimate before submitting this entry.

// r11 engine modes, set from the A/B measurements in r11-notes.md:
// prune mode 0 = look up all three child coordinates, then the bound;
// prune mode 1 = check the twist/flip database first and skip the slice
// lookup when it alone prunes the child. Mode 1 measured ~7.4% faster
// at identical node counts on the r10 engine (bench 10.07M: 30.1 s vs
// 32.5 s); the r11 engine keeps mode 1 and adds the rem=0 bitmask path.
const NODES_PER_CUBE = 14700000;
const PRUNE_MODE = 1;

const h = loadWasm(join(dirname(fileURLToPath(import.meta.url)), 'solver.wasm'));
h.ex.setPruneMode(PRUNE_MODE);

for (const id of readdirSync(INPUT_DIR).sort()) {
  const text = readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim();
  const cube = faceletsToState(text);
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
  const seq = solveOneCube(cube);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(
    join(OUTPUT_DIR, id, 'solution.txt'),
    (seq ? sequenceToString(seq) : '') + '\n',
  );
}

// Solve one cube within the node budget; on a failure (no solution, or a
// solution that does not verify — neither should happen at this budget)
// retry once with a fresh budget rather than leaving the cube unsolved.
function solveOneCube(cube: ReturnType<typeof faceletsToState> & {}): number[] | null {
  let { seq } = solveCube(h, cube, NODES_PER_CUBE);
  if (seq === null || !checkSolution(cube, seq)) {
    ({ seq } = solveCube(h, cube, NODES_PER_CUBE));
  }
  return seq;
}
