# Rubiks Cube Solver — r11

A two-phase (Kociemba) Rubik's Cube solver that reads one cube per input
folder and writes one solution per output folder.

## How it runs

```
node main.ts
```

It reads `MAKEFUN_INPUT_DIR/<id>/cube.txt` (a 54-letter facelet string in
Kociemba order U,R,F,D,L,B) and writes
`MAKEFUN_OUTPUT_DIR/<id>/solution.txt` (a half-turn-metric move string).
The defaults are `/input` and `/output`. Each cube gets a fixed node
budget (14,700,000 nodes); the search is deterministic, so two runs
produce byte-identical outputs.

## How it searches

For each cube it tries six views — three axes (the UD, FB and RL face
pairs as the "up" axis, reached by relabelling the faces) times the cube
and its inverse — and keeps the shortest solution across all six. Each
view is a two-phase search: phase 1 by iterative deepening into the
subgroup, then phase 2 inside it, both guided by pruning tables built at
startup by breadth-first search. Nothing is shipped as a lookup table;
every table is computed at runtime.

The budget is shared across the six views by positional weights
(views are tried in ascending phase-1 lower bound, and a view's
allowance is its weight-share of the budget still left, so an early
finish flows forward to the later views).

## What is new in r11: speed

The engine is a WebAssembly (AssemblyScript) two-phase search. r11 keeps
r10's search (parent-side pruning, prune mode 1, dynamic redistribution)
and makes it faster per node, so the same node budget costs less wall
time:

- **4-bit pruning tables.** The three phase-1 pair tables store two
  4-bit depths per byte (6.5 MB → 3.25 MB). Same bounds, half the L3
  footprint — the search is cache-sensitive, and the smaller tables
  survive shared-cache eviction far better.
- **Rem-0 bitmask path.** At remaining depth 0 the prune test is exactly
  "the child's coordinates are (0, 0, slice-solved)", so three
  L1-resident bitmask tables give the survivors directly.
- **Phase-2 prune-first.** The corner database is checked first; the edge
  database is skipped when the corner database alone prunes.
- **Division-free BFS at init** (coordinate-pair queues) and a **counter-free
  hot loop**: the search keeps no per-child reporting counters (only the
  node count for the budget and the best solution), because per-child
  read-modify-write increments on the same global serialise the loop.

Measured on the practice set (10 cubes, 16–18-move scrambles, par =
scramble length − 2): **823,193** (lengths 16/17/16/15/17/16/16/19/18/17),
10/10 solved, deterministic across repeated runs.

## Layout

- `main.ts` — entry point (input/output, per-cube budget).
- `solver.wasm` — the compiled search engine.
- `assembly/solver.ts` — the engine source (AssemblyScript).
- `src/cube.ts` — cube model, facelets, move application, verification.
- `src/sym.ts` — the three axes and face relabelling.
- `src/wasm.ts` — the WebAssembly driver and six-view orchestration.

## Rebuilding the engine

```
npx asc assembly/solver.ts --outFile solver.wasm --runtime stub --optimize --optimizeLevel 3 --shrinkLevel 0 --noAssert
```

(AssemblyScript 0.28.21; see `package.json`.)
