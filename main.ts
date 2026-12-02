// Rubik's Cube solver — a from-scratch Kociemba two-phase solver.
//
// One run answers 10 scrambled cubes (54-letter facelet strings, Kociemba order)
// in /input/<id>/cube.txt and writes the shortest move string it can find for each
// to /output/<id>/solution.txt (half-turn metric, U/R/F/D/L/B with 2 and ').
//
// Method: phase 1 drives the cube into the subgroup H (oriented corners and edges,
// slice edges in the slice) with an IDA* search over the coordinates
// (corner twist 2187, edge flip 2048, slice position 495), guided by a pruning
// table for (twist, flip) built by breadth-first search plus one for the slice.
// Phase 2 then solves inside H with an IDA* over (corner permutation 40320,
// edge permutation 40320, slice permutation 24), guided by pruning tables for
// (corner permutation, slice permutation) and (edge permutation, slice permutation).
// For every cube the search enumerates several phase-1 solutions at increasing
// depth and keeps the shortest total, so the answer is well under the length of
// a first-solution two-phase run.
//
// Determinism: every table is built by breadth-first search from the solved
// state and every search budget is counted in nodes, never in wall-clock time,
// so two runs write byte-identical outputs. No clock, no randomness, no
// environment input beyond the input/output directory paths.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FACES = 'URFDLB';

// ---------------------------------------------------------------------------
// The six clockwise face turns as cubie permutations, derived by hand from the
// cube's geometry (each face's quarter turn as seen looking at that face):
// cp/co index the 8 corners URF UFL ULB UBR DFR DLF DBL DRB; ep/eo index the
// 12 edges UR UF UL UB DR DF DL DB FR FL BL BR. A cube times a move m is
// cp'[to] = cp[m.cp[to]], co'[to] = (co[m.cp[to]] + m.co[to]) % 3, and the
// same pattern for the edges.
const BASIC_CP = [
  [3, 0, 1, 2, 4, 5, 6, 7],
  [4, 1, 2, 0, 7, 5, 6, 3],
  [1, 5, 2, 3, 0, 4, 6, 7],
  [0, 1, 2, 3, 5, 6, 7, 4],
  [0, 2, 6, 3, 4, 1, 5, 7],
  [0, 1, 3, 7, 4, 5, 2, 6],
];
const BASIC_CO = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [2, 0, 0, 1, 1, 0, 0, 2],
  [1, 2, 0, 0, 2, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 0, 0, 2, 1, 0],
  [0, 0, 1, 2, 0, 0, 2, 1],
];
const BASIC_EP = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11],
  [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0],
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11],
  [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11],
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11],
  [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7],
];
const BASIC_EO = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
];

// The 18 moves: move m = face * 3 + power, power 0 quarter, 1 half, 2 counter.
const MOVE_NAMES: string[] = [];
for (let f = 0; f < 6; f++) for (const s of ['', '2', "'"]) MOVE_NAMES.push(FACES[f] + s);

// A move as a cubie permutation, built by composing the basic face turn.
type CubieMove = { cp: number[]; co: number[]; ep: number[]; eo: number[] };
function composeMove(a: CubieMove, b: CubieMove): CubieMove {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let to = 0; to < 8; to++) { cp[to] = a.cp[b.cp[to]]; co[to] = (a.co[b.cp[to]] + b.co[to]) % 3; }
  for (let to = 0; to < 12; to++) { ep[to] = a.ep[b.ep[to]]; eo[to] = (a.eo[b.ep[to]] + b.eo[to]) % 2; }
  return { cp, co, ep, eo };
}
const ID_MOVE: CubieMove = {
  cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
  ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
};
const MOVES: CubieMove[] = [];
for (let f = 0; f < 6; f++) {
  const base: CubieMove = { cp: BASIC_CP[f], co: BASIC_CO[f], ep: BASIC_EP[f], eo: BASIC_EO[f] };
  let acc = ID_MOVE;
  for (let p = 0; p < 3; p++) { acc = composeMove(acc, base); MOVES.push(acc); }
}

// ---------------------------------------------------------------------------
// Facelet string -> cubie coordinates. Facelet i of the string is the facelet
// named by the net: faces U R F D L B, nine facelets each, row by row.
// Corner positions (facelet triples) and edge positions (pairs), in the order
// URF UFL ULB UBR DFR DLF DBL DRB / UR UF UL UB DR DF DL DB FR FL BL BR.
const fidx = (face: string, n: number): number => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [fidx('U', 9), fidx('R', 1), fidx('F', 3)], [fidx('U', 7), fidx('F', 1), fidx('L', 3)],
  [fidx('U', 1), fidx('L', 1), fidx('B', 3)], [fidx('U', 3), fidx('B', 1), fidx('R', 3)],
  [fidx('D', 3), fidx('F', 9), fidx('R', 7)], [fidx('D', 1), fidx('L', 9), fidx('F', 7)],
  [fidx('D', 7), fidx('B', 9), fidx('L', 7)], [fidx('D', 9), fidx('R', 9), fidx('B', 7)],
];
const EDGE_FACELET = [
  [fidx('U', 6), fidx('R', 2)], [fidx('U', 8), fidx('F', 2)], [fidx('U', 4), fidx('L', 2)], [fidx('U', 2), fidx('B', 2)],
  [fidx('D', 6), fidx('R', 8)], [fidx('D', 2), fidx('F', 8)], [fidx('D', 4), fidx('L', 8)], [fidx('D', 8), fidx('B', 8)],
  [fidx('F', 6), fidx('R', 4)], [fidx('F', 4), fidx('L', 6)], [fidx('B', 6), fidx('L', 4)], [fidx('B', 4), fidx('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

type CubeState = { cp: number[]; co: number[]; ep: number[]; eo: number[] };
function parseFacelets(s: string): CubeState | null {
  if (!/^[URFDLB]{54}$/.test(s)) return null;
  const a = s.split('');
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && a[CORNER_FACELET[i][ori]] !== 'U' && a[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const c1 = a[CORNER_FACELET[i][(ori + 1) % 3]], c2 = a[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === a[CORNER_FACELET[i][ori]] && cc[1] === c1 && cc[2] === c2);
    if (j < 0) return null;
    cp[i] = j; co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const x = a[EDGE_FACELET[i][0]], y = a[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === x && ec[1] === y);
    let o = 0;
    if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === y && ec[1] === x); o = 1; }
    if (j < 0) return null;
    ep[i] = j; eo[i] = o;
  }
  return { cp, co, ep, eo };
}

// Apply a move (by index) to a cube state, same convention as the tables above.
function applyMove(c: CubeState, m: number): CubeState {
  const mv = MOVES[m];
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let to = 0; to < 8; to++) { cp[to] = c.cp[mv.cp[to]]; co[to] = (c.co[mv.cp[to]] + mv.co[to]) % 3; }
  for (let to = 0; to < 12; to++) { ep[to] = c.ep[mv.ep[to]]; eo[to] = (c.eo[mv.ep[to]] + mv.eo[to]) % 2; }
  return { cp, co, ep, eo };
}

// ---------------------------------------------------------------------------
// Coordinates. Twist: co[0..6] base 3. Flip: eo[0..10] base 2. Slice: which 4
// of the 12 edge slots hold slice edges (FR FL BL BR), combinatorial ranking.
// Corner permutation and the 8 non-slice edge permutation: Lehmer code.
// Slice permutation: Lehmer code of the 4 slice edges in their slots.
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
function binom(n: number, k: number): number {
  if (k < 0 || k > n || n < 0) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}
function twistOf(co: number[]): number {
  let t = 0;
  for (let i = 6; i >= 0; i--) t = t * 3 + co[i];
  return t;
}
function flipOf(eo: number[]): number {
  let t = 0;
  for (let i = 10; i >= 0; i--) t = t * 2 + eo[i];
  return t;
}
function sliceOf(ep: number[]): number {
  // The positions of the four slice edges (FR FL BL BR), ranked by the
  // combinatorial number system on the REVERSED positions, so that the
  // solved state (slice edges in slots 8, 9, 10, 11) ranks 0.
  const pos: number[] = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  let idx = 0;
  for (let j = 0; j < 4; j++) idx += binom(11 - pos[3 - j], j + 1);
  return idx;
}
function permCode(p: number[]): number {
  let code = 0;
  const n = p.length;
  for (let i = 0; i < n; i++) {
    let smaller = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) smaller++;
    code += smaller * FACT[n - 1 - i];
  }
  return code;
}
function permDecode(code: number, n: number): number[] {
  const avail = Array.from({ length: n }, (_, i) => i);
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = Math.floor(code / f);
    code -= q * f;
    out[i] = avail.splice(q, 1)[0];
  }
  return out;
}
function twistDecode(t: number): number[] {
  const co = new Array(8).fill(0);
  let sum = 0;
  for (let i = 0; i < 7; i++) { co[i] = t % 3; sum += co[i]; t = Math.floor(t / 3); }
  co[7] = (3 - (sum % 3)) % 3;
  return co;
}
function flipDecode(t: number): number[] {
  const eo = new Array(12).fill(0);
  let sum = 0;
  for (let i = 0; i < 11; i++) { eo[i] = t % 2; sum += eo[i]; t = Math.floor(t / 2); }
  eo[11] = (2 - (sum % 2)) % 2;
  return eo;
}
function sliceDecode(idx: number): boolean[] {
  // Invert sliceOf: recover the reversed positions by the combinatorial
  // number system, then map them back to edge slots (slot = 11 - q).
  const q: number[] = [];
  let rem = idx;
  for (let k = 4; k >= 1; k--) {
    let p = k - 1;
    while (binom(p + 1, k) <= rem) p++;
    q.push(p);
    rem -= binom(p, k);
  }
  const isSlice = new Array(12).fill(false);
  for (const v of q) isSlice[11 - v] = true;
  return isSlice;
}

// ---------------------------------------------------------------------------
// Coordinate move tables, built once at startup from the move tables above.
const N_TWIST = 2187, N_FLIP = 2048, N_SLICE = 495, N_CP = 40320, N_EP = 40320, N_SP = 24;
// Phase-2 moves: U U2 U' D D2 D' R2 L2 F2 B2 (quarter turns of U/D, half of the rest).
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16];

const twistMove = new Int16Array(N_TWIST * 18);
const flipMove = new Int16Array(N_FLIP * 18);
const sliceMove = new Int16Array(N_SLICE * 18);
const cpMove = new Int32Array(N_CP * 10);
const epMove = new Int32Array(N_EP * 10);
const spMove = new Int16Array(N_SP * 10);

function buildMoveTables(): void {
  for (let t = 0; t < N_TWIST; t++) {
    const co = twistDecode(t);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      const nc = new Array(8);
      for (let to = 0; to < 8; to++) nc[to] = (co[mv.cp[to]] + mv.co[to]) % 3;
      twistMove[t * 18 + m] = twistOf(nc);
    }
  }
  for (let t = 0; t < N_FLIP; t++) {
    const eo = flipDecode(t);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      const ne = new Array(12);
      for (let to = 0; to < 12; to++) ne[to] = (eo[mv.ep[to]] + mv.eo[to]) % 2;
      flipMove[t * 18 + m] = flipOf(ne);
    }
  }
  for (let t = 0; t < N_SLICE; t++) {
    const isSlice = sliceDecode(t);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      const ns = new Array(12);
      for (let to = 0; to < 12; to++) ns[to] = isSlice[mv.ep[to]];
      // encode with sliceOf (it only reads which slots hold slice edges)
      sliceMove[t * 18 + m] = sliceOf(ns.map((v: boolean) => (v ? 8 : 0)));
    }
  }
  for (let t = 0; t < N_CP; t++) {
    const cp = permDecode(t, 8);
    for (let k = 0; k < 10; k++) {
      const mv = MOVES[P2_MOVES[k]];
      const nc = new Array(8);
      for (let to = 0; to < 8; to++) nc[to] = cp[mv.cp[to]];
      cpMove[t * 10 + k] = permCode(nc);
    }
  }
  for (let t = 0; t < N_EP; t++) {
    const ep = permDecode(t, 8);
    for (let k = 0; k < 10; k++) {
      const mv = MOVES[P2_MOVES[k]];
      const ne = new Array(8);
      for (let to = 0; to < 8; to++) ne[to] = ep[mv.ep[to]];
      epMove[t * 10 + k] = permCode(ne);
    }
  }
  for (let t = 0; t < N_SP; t++) {
    const sp = permDecode(t, 4);
    for (let k = 0; k < 10; k++) {
      const mv = MOVES[P2_MOVES[k]];
      const ns = new Array(4);
      for (let to = 0; to < 4; to++) ns[to] = sp[mv.ep[8 + to] - 8];
      spMove[t * 10 + k] = permCode(ns);
    }
  }
}

// ---------------------------------------------------------------------------
// Pruning tables by breadth-first search from the solved state.
// twFlip[twist * 2048 + flip]: phase-1 distance ignoring slice and permutation.
// flipSlice[flip * 495 + slice] and twistSlice[twist * 495 + slice]: phase-1
// distances ignoring the other orientation coordinate. The phase-1 heuristic
// is the max of the three, which is much tighter than any one alone.
// sliceDepth[slice]: phase-1 distance of the slice coordinate alone.
// csPrune[cornerPerm * 24 + slicePerm] and esPrune[edgePerm * 24 + slicePerm]:
// phase-2 distances ignoring the other permutation.
const twFlip = new Uint8Array(N_TWIST * N_FLIP);
const flipSlice = new Uint8Array(N_FLIP * N_SLICE);
const twistSlice = new Uint8Array(N_TWIST * N_SLICE);
const sliceDepth = new Uint8Array(N_SLICE);
const csPrune = new Uint8Array(N_CP * N_SP);
const esPrune = new Uint8Array(N_EP * N_SP);

function bfs(table: Uint8Array, size: number, moveCount: number, next: (s: number, m: number) => number): void {
  table.fill(255);
  const queue = new Int32Array(size);
  table[0] = 0;
  queue[0] = 0;
  let head = 0, tail = 1;
  while (head < tail) {
    const s = queue[head++];
    const d = table[s] + 1;
    for (let m = 0; m < moveCount; m++) {
      const ns = next(s, m);
      if (table[ns] === 255) { table[ns] = d; queue[tail++] = ns; }
    }
  }
}
function buildPruningTables(): void {
  bfs(twFlip, N_TWIST * N_FLIP, 18, (s, m) => {
    const tw = (s / N_FLIP) | 0, fl = s % N_FLIP;
    return twistMove[tw * 18 + m] * N_FLIP + flipMove[fl * 18 + m];
  });
  bfs(flipSlice, N_FLIP * N_SLICE, 18, (s, m) => {
    const fl = (s / N_SLICE) | 0, sl = s % N_SLICE;
    return flipMove[fl * 18 + m] * N_SLICE + sliceMove[sl * 18 + m];
  });
  bfs(twistSlice, N_TWIST * N_SLICE, 18, (s, m) => {
    const tw = (s / N_SLICE) | 0, sl = s % N_SLICE;
    return twistMove[tw * 18 + m] * N_SLICE + sliceMove[sl * 18 + m];
  });
  bfs(sliceDepth, N_SLICE, 18, (s, m) => sliceMove[s * 18 + m]);
  bfs(csPrune, N_CP * N_SP, 10, (s, k) => {
    const cp = (s / N_SP) | 0, sp = s % N_SP;
    return cpMove[cp * 10 + k] * N_SP + spMove[sp * 10 + k];
  });
  bfs(esPrune, N_EP * N_SP, 10, (s, k) => {
    const ep = (s / N_SP) | 0, sp = s % N_SP;
    return epMove[ep * 10 + k] * N_SP + spMove[sp * 10 + k];
  });
}

// ---------------------------------------------------------------------------
// Search. Budgets are node counts, so the search is identical on every run.
// Phase 1 enumerates solutions at increasing exact depth (up to a per-depth
// cap); each is tried in phase 2 with an iterative-deepening search that only
// accepts a strictly shorter total. The first phase-1 solution found already
// gives a valid answer, so the budgets can only improve it, never lose it.
const P1_NODE_BUDGET = 12000000;
const P2_NODE_BUDGET = 20000000;
const P2_ATTEMPT_CAP = 40000;
const P1_MAX_DEPTH = 15;
const P1_SOLUTIONS_PER_DEPTH = 5000;
// A first two-phase answer is around 20-23 moves; the baseline pass accepts
// anything up to this total so that an answer always exists early.
const INITIAL_CAP = 24;

function faceOf(m: number): number { return (m / 3) | 0; }
function opposite(a: number, b: number): boolean {
  return (a === 0 && b === 3) || (a === 3 && b === 0) || (a === 1 && b === 4) ||
    (a === 4 && b === 1) || (a === 2 && b === 5) || (a === 5 && b === 2);
}

function solveCube(start: CubeState): number[] {
  const tw0 = twistOf(start.co), fl0 = flipOf(start.eo), sl0 = sliceOf(start.ep);
  let best: number[] | null = null;
  let bestS1: number[] | null = null;
  let nodes1 = 0, nodes2 = 0;
  let p1Over = false, p2Over = false;
  const tried = new Set<string>();

  const h1 = (tw: number, fl: number, sl: number): number =>
    Math.max(twFlip[tw * N_FLIP + fl], flipSlice[fl * N_SLICE + sl], twistSlice[tw * N_SLICE + sl]);
  const h2 = (cp: number, ep: number, sp: number): number =>
    Math.max(csPrune[cp * N_SP + sp], esPrune[ep * N_SP + sp]);

  // Phase-2 search: a single depth-limited DFS returning the first solution
  // within `limit` (any length up to the limit improves the total). One
  // traversal per state instead of iterative deepening's repeated failing
  // limits, so many more phase-1 states can be tried. `attemptCap` bounds
  // the nodes spent on this one state (Infinity = no cap).
  function solvePhase2(cp: number, ep: number, sp: number, limit: number, attemptCap: number): number[] | null {
    if (h2(cp, ep, sp) > limit) return null;
    let attemptNodes = 0;
    let attemptOver = false;
    function dfs2(cp: number, ep: number, sp: number, depth: number, prevFace: number, path: number[]): number[] | null {
      if (p2Over || attemptOver) return null;
      if (++nodes2 > P2_NODE_BUDGET) { p2Over = true; return null; }
      if (++attemptNodes > attemptCap) { attemptOver = true; return null; }
      if (cp === 0 && ep === 0 && sp === 0) return path.slice();
      if (depth === 0) return null;
      if (h2(cp, ep, sp) > depth) return null;
      for (let k = 0; k < 10; k++) {
        const m = P2_MOVES[k];
        const f = faceOf(m);
        if (f === prevFace) continue;
        if (prevFace >= 0 && opposite(f, prevFace) && f < prevFace) continue;
        path.push(m);
        const r = dfs2(cpMove[cp * 10 + k], epMove[ep * 10 + k], spMove[sp * 10 + k], depth - 1, f, path);
        path.pop();
        if (r !== null) return r;
        if (p2Over || attemptOver) return null;
      }
      return null;
    }
    return dfs2(cp, ep, sp, limit, -1, []);
  }

  // Phase-2 iterative deepening: the SHORTEST solution within `limit`, or
  // null. Used only to polish the best state, where exactness is worth the
  // repeated failing limits.
  function solvePhase2IDA(cp: number, ep: number, sp: number, limit: number, attemptCap: number): number[] | null {
    const lo = h2(cp, ep, sp);
    if (lo > limit) return null;
    let attemptNodes = 0;
    let attemptOver = false;
    function dfs2(cp: number, ep: number, sp: number, depth: number, prevFace: number, path: number[]): number[] | null {
      if (p2Over || attemptOver) return null;
      if (++nodes2 > P2_NODE_BUDGET) { p2Over = true; return null; }
      if (++attemptNodes > attemptCap) { attemptOver = true; return null; }
      if (cp === 0 && ep === 0 && sp === 0) return path.slice();
      if (depth === 0) return null;
      if (h2(cp, ep, sp) > depth) return null;
      for (let k = 0; k < 10; k++) {
        const m = P2_MOVES[k];
        const f = faceOf(m);
        if (f === prevFace) continue;
        if (prevFace >= 0 && opposite(f, prevFace) && f < prevFace) continue;
        path.push(m);
        const r = dfs2(cpMove[cp * 10 + k], epMove[ep * 10 + k], spMove[sp * 10 + k], depth - 1, f, path);
        path.pop();
        if (r !== null) return r;
        if (p2Over || attemptOver) return null;
      }
      return null;
    }
    for (let d = lo; d <= limit; d++) {
      const r = dfs2(cp, ep, sp, d, -1, []);
      if (r !== null) return r;
      if (p2Over || attemptOver) return null;
    }
    return null;
  }

  // Enumerate up to `cap` phase-1 solutions at exact depth d1.
  function enumPhase1(d1: number, cap: number): number[][] {
    const out: number[][] = [];
    function dfs1(tw: number, fl: number, sl: number, depth: number, prevFace: number, path: number[]): void {
      if (p1Over || out.length >= cap) return;
      if (++nodes1 > P1_NODE_BUDGET) { p1Over = true; return; }
      if (tw === 0 && fl === 0 && sl === 0) {
        if (depth === 0) out.push(path.slice());
        return;
      }
      if (depth === 0) return;
      if (h1(tw, fl, sl) > depth) return;
      for (let m = 0; m < 18; m++) {
        const f = faceOf(m);
        if (f === prevFace) continue;
        if (prevFace >= 0 && opposite(f, prevFace) && f < prevFace) continue;
        path.push(m);
        dfs1(twistMove[tw * 18 + m], flipMove[fl * 18 + m], sliceMove[sl * 18 + m], depth - 1, f, path);
        path.pop();
        if (p1Over || out.length >= cap) return;
      }
    }
    dfs1(tw0, fl0, sl0, d1, -1, []);
    return out;
  }

  // The phase-2 coordinates of the state reached by a phase-1 move list.
  function phase2State(s1: number[]): { cp: number; ep: number; sp: number } {
    let c = start;
    for (const m of s1) c = applyMove(c, m);
    return {
      cp: permCode(c.cp),
      ep: permCode(c.ep.slice(0, 8)),
      sp: permCode(c.ep.slice(8).map((v) => v - 8)),
    };
  }

  const h1Start = h1(tw0, fl0, sl0);
  // One loop: enumerate phase-1 solutions at increasing depth and try each
  // in phase 2. Before any answer exists the total may be up to INITIAL_CAP
  // (a first two-phase answer is around 20-23); after that only strictly
  // shorter totals are accepted. Every phase-2 attempt is node-capped so a
  // single hard state cannot eat the budget.
  for (let d1 = h1Start; d1 <= P1_MAX_DEPTH; d1++) {
    if (best !== null && best.length <= d1 + 1) break; // even a zero-move phase 2 cannot win
    const sols = enumPhase1(d1, P1_SOLUTIONS_PER_DEPTH);
    for (const s1 of sols) {
      const key = s1.join(',');
      if (tried.has(key)) continue;
      tried.add(key);
      const limit = (best === null ? INITIAL_CAP : best.length - 1) - d1;
      if (limit < 0) continue;
      const st = phase2State(s1);
      if (h2(st.cp, st.ep, st.sp) > limit) continue;
      const s2 = solvePhase2(st.cp, st.ep, st.sp, limit, P2_ATTEMPT_CAP);
      if (s2 !== null) {
        const total = s1.concat(s2);
        if (best === null || total.length < best.length) { best = total; bestS1 = s1; }
      }
      if (p2Over) break;
    }
    if (p1Over || p2Over) break;
  }

  // Polish: the plain DFS above returns the first phase-2 solution it finds,
  // which may be longer than the shortest for that state. Re-solve the best
  // state's phase 2 with iterative deepening to shave off any slack.
  if (best !== null && bestS1 !== null) {
    const st = phase2State(bestS1);
    const limit = best.length - 1 - bestS1.length;
    const s2 = solvePhase2IDA(st.cp, st.ep, st.sp, limit, 500000);
    if (s2 !== null) {
      const total = bestS1.concat(s2);
      if (total.length < best.length) best = total;
    }
  }

  // Fallback: if the budgets somehow gave nothing, search without them but
  // with a hard node cap so the run still finishes.
  if (best === null) best = solveUncapped(start, h1, h2);
  // Self-check: only ever return a move list that really solves this cube.
  if (best !== null && !solvesCube(start, best)) best = solveUncapped(start, h1, h2);
  if (best !== null && !solvesCube(start, best)) best = null;
  return best ?? [];
}

// True exactly when applying `moves` to `start` leaves the cube solved.
function solvesCube(start: CubeState, moves: number[]): boolean {
  let c = start;
  for (const m of moves) c = applyMove(c, m);
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// Uncapped two-phase search (first solution at minimal phase-1 depth, then
// minimal phase-2 depth), with a hard node cap so it always returns. Only
// used if the budgeted search found nothing.
const UNCAPPED_NODE_CAP = 2000000;
function solveUncapped(start: CubeState, h1: (tw: number, fl: number, sl: number) => number,
    h2: (cp: number, ep: number, sp: number) => number): number[] | null {
  let nodes = 0;
  let over = false;
  const tw0 = twistOf(start.co), fl0 = flipOf(start.eo), sl0 = sliceOf(start.ep);
  function dfs1u(tw: number, fl: number, sl: number, depth: number, prevFace: number, path: number[]): number[] | null {
    if (over) return null;
    if (++nodes > UNCAPPED_NODE_CAP) { over = true; return null; }
    if (tw === 0 && fl === 0 && sl === 0) return depth === 0 ? path.slice() : null;
    if (depth === 0 || h1(tw, fl, sl) > depth) return null;
    for (let m = 0; m < 18; m++) {
      const f = faceOf(m);
      if (f === prevFace) continue;
      if (prevFace >= 0 && opposite(f, prevFace) && f < prevFace) continue;
      path.push(m);
      const r = dfs1u(twistMove[tw * 18 + m], flipMove[fl * 18 + m], sliceMove[sl * 18 + m], depth - 1, f, path);
      path.pop();
      if (r !== null) return r;
      if (over) return null;
    }
    return null;
  }
  function dfs2u(cp: number, ep: number, sp: number, depth: number, prevFace: number, path: number[]): number[] | null {
    if (over) return null;
    if (++nodes > UNCAPPED_NODE_CAP) { over = true; return null; }
    if (cp === 0 && ep === 0 && sp === 0) return path.slice();
    if (depth === 0 || h2(cp, ep, sp) > depth) return null;
    for (let k = 0; k < 10; k++) {
      const m = P2_MOVES[k];
      const f = faceOf(m);
      if (f === prevFace) continue;
      if (prevFace >= 0 && opposite(f, prevFace) && f < prevFace) continue;
      path.push(m);
      const r = dfs2u(cpMove[cp * 10 + k], epMove[ep * 10 + k], spMove[sp * 10 + k], depth - 1, f, path);
      path.pop();
      if (r !== null) return r;
      if (over) return null;
    }
    return null;
  }
  for (let d1 = h1(tw0, fl0, sl0); d1 <= 13; d1++) {
    const s1 = dfs1u(tw0, fl0, sl0, d1, -1, []);
    if (s1 === null) { if (over) return null; continue; }
    let c = start;
    for (const m of s1) c = applyMove(c, m);
    const cp = permCode(c.cp);
    const ep8 = permCode(c.ep.slice(0, 8));
    const sp = permCode(c.ep.slice(8).map((v) => v - 8));
    for (let d2 = h2(cp, ep8, sp); d2 <= 18; d2++) {
      const s2 = dfs2u(cp, ep8, sp, d2, -1, []);
      if (s2 !== null) return s1.concat(s2);
      if (over) return null;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Main: read every instance, solve it, write its solution.
buildMoveTables();
buildPruningTables();

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(INPUT_DIR).sort()) {
  let moves: number[] = [];
  try {
    const text = readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim();
    const cube = parseFacelets(text);
    if (cube !== null) moves = solveCube(cube);
  } catch {
    moves = [];
  }
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), moves.map((m) => MOVE_NAMES[m]).join(' ') + '\n');
}
