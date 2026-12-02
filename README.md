# Rubik's Cube solver

A from-scratch Kociemba two-phase solver in a single `main.ts` (Node 22,
no dependencies). One run answers 10 scrambled cubes in
`/input/<id>/cube.txt` and writes each solution to
`/output/<id>/solution.txt`.

## Method

- Phase 1 drives the cube into subgroup H (oriented corners/edges, slice
  edges in place) with an IDA* search over corner twist (2187), edge flip
  (2048) and slice position (495), guided by breadth-first pruning tables
  for (twist, flip), (flip, slice) and (twist, slice).
- Phase 2 solves inside H with a depth-limited search over corner
  permutation (40320), edge permutation (40320) and slice permutation (24),
  guided by pruning tables for (corner permutation, slice permutation) and
  (edge permutation, slice permutation), plus an iterative-deepening polish
  of the best state found.
- The search enumerates many phase-1 solutions at increasing depth and keeps
  the shortest total, so answers run well under a first-solution two-phase
  run (about 20 moves on the practice set, versus 22 for the house baseline).

## Determinism

All tables are built by breadth-first search from the solved state and every
search budget is counted in nodes, never in wall-clock time, so two runs
write byte-identical outputs. No clock, no randomness, no environment input
beyond the input/output directory paths.

## Local verification

Practice set, kit scorer (`grade-local --driver process`): **658,015** of
1,000,000, 10/10 instances answered, L1 regrade reproduced byte for byte.
The house baseline (two-phase 1.0.0) scores 564,967 on the same set.

Run it locally with:

```sh
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## License

MIT (see `LICENSE`).
