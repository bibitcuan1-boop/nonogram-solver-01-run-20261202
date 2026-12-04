// Nonogram solver — an entry for make.fun's nonogram-solver-01-run-20261202.
//
// Solves a set of ten nonograms (i001..i010) in one run. The method is the
// classical one, implemented from scratch here:
//
//   1. Exact line solving. For one row or column, a forward/backward dynamic
//      program over the clue's blocks works out, for every cell, whether it
//      can be filled and whether it can be empty in some arrangement that
//      fits the cells already known. A cell that can only be one way is
//      forced; a line with no arrangement at all is a contradiction.
//   2. Propagation. Solved lines are applied to the grid until no line
//      moves any more (a worklist of dirty rows and columns).
//   3. Search. When propagation stalls with unknown cells left, branch on
//      the most constrained line — the one with the fewest unknown cells —
//      and try each of its consistent placements in turn (a line with few
//      unknowns has few placements). If a line ever has too many placements
//      to enumerate, fall back to branching on a single cell of that line.
//      Depth-first, first solution wins.
//
// Determinism. The entry never reads the wall clock and never rolls dice:
// every cut-off is a fixed count of work units (one line solve, or one
// generated placement, costs one unit), budgeted per puzzle by its area and
// capped for the whole set. The same set therefore always yields the same
// ten files, byte for byte, however slow or fast the machine is.
//
// Wall budget. The grader allows 60 seconds for the whole set and may run
// slower than the machine this was tuned on, so the budgets below are set
// so the practice set finishes in roughly a third of that. A puzzle whose
// search runs out of work still gets an answer: the grid propagation
// reached, with the cells it could not settle left empty. That grid is in
// the stated format (so the entry still counts as answering it), it just
// earns no points for that puzzle.
//
// Usage (as the grader runs it): node /bot/main.ts
//   reads  /input/<id>/puzzle.txt    (or $MAKEFUN_INPUT_DIR)
//   writes /output/<id>/solution.txt (or $MAKEFUN_OUTPUT_DIR)
//
// puzzle.txt: "<width> <height>", then one line of block lengths per row,
// then one per column; an empty line's clue is "0".
// solution.txt: one line per row, '#' filled, '.' empty.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// ---------------------------------------------------------------------------
// Work budgets (fixed counts, never the clock).
//
// A puzzle may spend a base allowance plus an allowance per cell, so the
// large puzzles — the ones that need the search — get the most work, while a
// single hard puzzle can never eat the budget the rest of the set needs.
// The whole set is capped on top of that. These numbers were calibrated on
// the practice set: the full set solves with far less work than the caps
// allow, and the caps keep the slowest possible run well inside 60 s.
// ---------------------------------------------------------------------------
const PER_PUZZLE_BASE = 20000;
const PER_PUZZLE_PER_CELL = 120;
const GLOBAL_CAP = 1500000;
const PLACEMENT_CAP = 512;
const MAX_DEPTH = 4000;
// Probing at a node costs two trial propagations per unknown cell, so one
// probe call on a nearly-blank 60x70 grid runs to tens of thousands of
// work units. Cap a single probe call here; the per-puzzle cap below is
// what bounds the total a puzzle may spend.
const PROBE_CAP = 50000;
// The most work one puzzle may spend. The medium puzzles solve well inside
// this (i005 needs ~76k, but a harder draw of the same size could need
// more); the 60-70 puzzles do not solve even at ten times it — the
// reference solver itself burns a 2,000,000 budget on i007
// without solving — so spending more on them only burns the wall budget.
// 150,000 keeps the worst-case wall near 20s of the 60s budget.
const PER_PUZZLE_HARD_CAP = 150000;

// Set to true while tuning; the shipped entry keeps this false. It only
// prints work counts to stderr — it never changes what is written.
const DEBUG = false;

// Work spent so far in this run, in units. One line solve costs 1 unit;
// one generated placement costs 1 unit.
let workUsed = 0;
// Search nodes visited (diagnostics only).
let nodesUsed = 0;

// ---------------------------------------------------------------------------
// Puzzles
// ---------------------------------------------------------------------------

function parsePuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => {
    const t = l.trim();
    return t === '0' ? [] : t.split(/\s+/).map(Number);
  };
  const rows = [];
  for (let y = 0; y < height; y++) rows.push(clue(lines[1 + y]));
  const cols = [];
  for (let x = 0; x < width; x++) cols.push(clue(lines[1 + height + x]));
  return { width, height, rows, cols };
}

function gridText(puzzle, grid) {
  const out = [];
  for (let y = 0; y < puzzle.height; y++) {
    let row = '';
    for (let x = 0; x < puzzle.width; x++) {
      row += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
    }
    out.push(row);
  }
  return out.join('\n') + '\n';
}

// The block lengths of one solved line of cells.
function lineClue(cells, start, step, len) {
  const out = [];
  let run = 0;
  for (let i = 0; i < len; i++) {
    if (cells[start + i * step] === FILLED) run++;
    else if (run > 0) {
      out.push(run);
      run = 0;
    }
  }
  if (run > 0) out.push(run);
  return out;
}

function sameClue(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

// Whether a grid with no unknown cell satisfies every clue.
function verify(puzzle, grid) {
  const { width: W, height: H, rows, cols } = puzzle;
  for (let y = 0; y < H; y++) {
    if (!sameClue(lineClue(grid, y * W, 1, W), rows[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    if (!sameClue(lineClue(grid, x, W, H), cols[x])) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Exact line solving
// ---------------------------------------------------------------------------

// Scratch space for one line solve, shared by the whole run (the solver is
// single-threaded, so sharing is safe) and sized for the longest line the
// competition can draw. fwd/bwd are bit tables, (k + 1) rows of stride
// len + 2, so no line solve allocates.
class LineScratch {
  constructor(maxLen) {
    const n = maxLen + 2;
    this.stride = n;
    this.fwd = new Uint8Array((maxLen + 1) * n);
    this.bwd = new Uint8Array((maxLen + 1) * n);
    this.prefE = new Int32Array(maxLen + 1);
    this.prefF = new Int32Array(maxLen + 1);
    this.mark = new Int32Array(maxLen + 1);
    this.canEmpty = new Uint8Array(maxLen);
  }
}

// Solve one line exactly. `line[0..len)` holds the line's cells
// (UNKNOWN/FILLED/EMPTY) against `clue` (block lengths). Writes the cells
// every consistent arrangement agrees on into `out` (UNKNOWN where
// arrangements disagree) and returns true, or returns false when no
// arrangement fits the known cells at all.
//
// The line is passed as a flat array (the caller copies the row or column
// into it), so the dynamic program below indexes plain array slots — no
// indirection per cell, which is what makes this fast enough to run
// millions of times inside a search.
function solveLine(line, len, clue, out, sc) {
  const k = clue.length;
  const S = sc.stride;
  const fwd = sc.fwd;
  const bwd = sc.bwd;
  const prefE = sc.prefE;
  const prefF = sc.prefF;

  prefE[0] = 0;
  prefF[0] = 0;
  for (let i = 0; i < len; i++) {
    const c = line[i];
    prefE[i + 1] = prefE[i] + (c === EMPTY ? 1 : 0);
    prefF[i + 1] = prefF[i] + (c === FILLED ? 1 : 0);
  }
  const noEmpty = (a, b) => prefE[b] - prefE[a] === 0;
  const noFilled = (a, b) => prefF[b] - prefF[a] === 0;

  // Forward: fwd[j * S + i] = the first j blocks fit inside [0, i).
  for (let i = 0; i <= len; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const blen = clue[j - 1];
    const base = j * S;
    const prev = (j - 1) * S;
    for (let i = 1; i <= len; i++) {
      let ok = 0;
      // Cell i - 1 stays empty; the first j blocks already fit before it.
      if (line[i - 1] !== FILLED && fwd[base + i - 1]) ok = 1;
      // Or block j - 1 ends exactly at i.
      if (!ok) {
        const s = i - blen;
        if (s >= 0 && noEmpty(s, i)) {
          if (j === 1) ok = fwd[s] ? 1 : 0;
          else if (s >= 1 && line[s - 1] !== FILLED && fwd[prev + s - 1]) ok = 1;
        }
      }
      fwd[base + i] = ok;
    }
  }
  if (!fwd[k * S + len]) return false;

  // Backward: bwd[j * S + i] = blocks j..k-1 fit inside [i, len).
  for (let i = 0; i <= len; i++) bwd[k * S + i] = noFilled(i, len) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    // No cells left at i = len, but blocks remain: 0. (The loop below
    // never writes this column, and the scratch is shared across calls,
    // so a longer line solved earlier must not leave a stale 1 here.)
    bwd[j * S + len] = 0;
    const blen = clue[j];
    const base = j * S;
    const next = (j + 1) * S;
    for (let i = len - 1; i >= 0; i--) {
      let ok = 0;
      // Cell i stays empty; blocks j.. fit after it.
      if (line[i] !== FILLED && bwd[base + i + 1]) ok = 1;
      // Or block j starts exactly at i.
      if (!ok) {
        const e = i + blen;
        if (e <= len && noEmpty(i, e)) {
          if (j === k - 1) ok = bwd[k * S + e] ? 1 : 0;
          else if (e < len && line[e] !== FILLED && bwd[next + e + 1]) ok = 1;
        }
      }
      bwd[base + i] = ok;
    }
  }

  // A cell may be empty when some split of the blocks fits around it.
  // (A cell already known filled is never empty.)
  const canEmpty = sc.canEmpty;
  for (let c = 0; c < len; c++) {
    if (line[c] === FILLED) {
      canEmpty[c] = 0;
      continue;
    }
    let e = 0;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * S + c] && bwd[j * S + c + 1]) {
        e = 1;
        break;
      }
    }
    canEmpty[c] = e;
  }

  // A cell may be filled when some block can cover it: mark every feasible
  // block placement with a difference array, then sweep it.
  const mark = sc.mark;
  for (let i = 0; i <= len; i++) mark[i] = 0;
  for (let j = 0; j < k; j++) {
    const blen = clue[j];
    for (let s = 0; s + blen <= len; s++) {
      if (!noEmpty(s, s + blen)) continue;
      let left;
      if (j === 0) left = fwd[s] ? 1 : 0;
      else left = s >= 1 && line[s - 1] !== FILLED && fwd[j * S + s - 1] ? 1 : 0;
      if (!left) continue;
      const e = s + blen;
      let right;
      if (j === k - 1) right = bwd[k * S + e] ? 1 : 0;
      else right = e < len && line[e] !== FILLED && bwd[(j + 1) * S + e + 1] ? 1 : 0;
      if (!right) continue;
      mark[s]++;
      mark[e]--;
    }
  }

  let run = 0;
  for (let c = 0; c < len; c++) {
    run += mark[c];
    const f = run > 0;
    const e = canEmpty[c] === 1;
    if (!f && !e) return false;
    out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Propagation
// ---------------------------------------------------------------------------

// Line solving to a fixed point on `grid` (changed in place). Returns
// 'solved', 'stuck', 'contradiction' or 'over' (the work limit was hit).
// `limit` is an absolute value of workUsed; `ctx` carries the shared
// scratch and the reusable per-line output buffers.
//
// `seed` says which lines may have changed since this grid was last at a
// fixed point, so a call that follows a single change re-solves only the
// lines that change can touch, instead of the whole grid — this is what
// makes probing affordable (a trial touches one cell, so it re-solves one
// row and one column, not all of them):
//   null        every line (a fresh grid, or changes all over it)
//   { y, x }    that row and that column (one cell changed)
//   { row: y }  that row and every column (a whole row was set)
//   { col: x }  that column and every row (a whole column was set)
function propagate(grid, puzzle, ctx, limit, seed = null) {
  const { width: W, height: H, rows, cols } = puzzle;
  const { sc, rowOut, colOut } = ctx;
  const dirtyR = new Uint8Array(H);
  const dirtyC = new Uint8Array(W);
  if (seed === null) {
    dirtyR.fill(1);
    dirtyC.fill(1);
  } else if (seed.y !== undefined) {
    dirtyR[seed.y] = 1;
    dirtyC[seed.x] = 1;
  } else if (seed.row !== undefined) {
    dirtyR[seed.row] = 1;
    dirtyC.fill(1);
  } else {
    dirtyR.fill(1);
    dirtyC[seed.col] = 1;
  }
  for (;;) {
    let moved = false;
    for (let y = 0; y < H; y++) {
      if (!dirtyR[y]) continue;
      dirtyR[y] = 0;
      const base = y * W;
      let unk = false;
      for (let x = 0; x < W; x++) {
        if (grid[base + x] === UNKNOWN) {
          unk = true;
          break;
        }
      }
      if (!unk) continue;
      if (++workUsed > limit) return 'over';
      ctx.lineBuf.set(grid.subarray(base, base + W));
      if (!solveLine(ctx.lineBuf, W, rows[y], rowOut, sc)) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== UNKNOWN && rowOut[x] !== grid[base + x]) {
          grid[base + x] = rowOut[x];
          dirtyC[x] = 1;
          moved = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!dirtyC[x]) continue;
      dirtyC[x] = 0;
      let unk = false;
      for (let y = 0; y < H; y++) {
        if (grid[y * W + x] === UNKNOWN) {
          unk = true;
          break;
        }
      }
      if (!unk) continue;
      if (++workUsed > limit) return 'over';
      for (let y = 0; y < H; y++) ctx.lineBuf[y] = grid[y * W + x];
      if (!solveLine(ctx.lineBuf, H, cols[x], colOut, sc)) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== UNKNOWN && colOut[y] !== grid[y * W + x]) {
          grid[y * W + x] = colOut[y];
          dirtyR[y] = 1;
          moved = true;
        }
      }
    }
    if (!moved) break;
  }
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] === UNKNOWN) return 'stuck';
  }
  return verify(puzzle, grid) ? 'solved' : 'contradiction';
}

// ---------------------------------------------------------------------------
// Probing
// ---------------------------------------------------------------------------

// Probing on `grid` (changed in place): propagate, then try every unknown
// cell both ways. A value whose trial contradicts is ruled out, so the
// other value — and everything its propagation forced — is adopted. When
// both trials stall, the cells they agree on are forced either way, so
// they are adopted too. Passes repeat until a full pass changes nothing.
// Returns 'solved', 'stuck', 'contradiction' or 'over' (the work limit).
//
// Probing on `grid` (changed in place). The grid must already be at a
// Probing on `grid` (changed in place): propagate to a fixed point, then
// try every unknown cell both ways. A value whose trial contradicts is
// ruled out, so the other value — and everything its propagation forced —
// is adopted. When both trials stall, the cells they agree on are forced
// either way, so they are adopted too. Passes repeat until a full pass
// changes nothing. Returns 'solved', 'stuck', 'contradiction' or 'over'
// (the work limit). Probing stops early ('stuck') once it has spent
// PROBE_CAP work units in this call, so a nearly-blank grid cannot eat
// the whole budget in one node.
function probe(grid, puzzle, ctx, limit, seed = null) {
  const probeStart = workUsed;
  const st = propagate(grid, puzzle, ctx, limit, seed);
  if (st !== 'stuck') return st;
  const { width: W } = puzzle;
  for (;;) {
    let moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      if (workUsed >= limit || workUsed - probeStart >= PROBE_CAP) return 'stuck';
      const y = (cell / W) | 0;
      const x = cell % W;
      const g1 = grid.slice();
      g1[cell] = FILLED;
      const s1 = propagate(g1, puzzle, ctx, limit, { y, x });
      if (s1 === 'solved') {
        grid.set(g1);
        return 'solved';
      }
      if (s1 === 'over') return 'over';
      const g2 = grid.slice();
      g2[cell] = EMPTY;
      const s2 = propagate(g2, puzzle, ctx, limit, { y, x });
      if (s2 === 'solved') {
        grid.set(g2);
        return 'solved';
      }
      if (s2 === 'over') return 'over';
      if (s1 === 'contradiction' && s2 === 'contradiction') return 'contradiction';
      if (s1 === 'contradiction') {
        grid.set(g2);
        moved = true;
      } else if (s2 === 'contradiction') {
        grid.set(g1);
        moved = true;
      } else {
        // Both trials stall: keep the cells they agree on.
        let changed = false;
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && g1[i] !== UNKNOWN && g1[i] === g2[i]) {
            grid[i] = g1[i];
            changed = true;
          }
        }
        if (changed) {
          moved = true;
          const s = propagate(grid, puzzle, ctx, limit);
          if (s !== 'stuck') return s;
        }
      }
    }
    if (!moved) return 'stuck';
  }
}

// ---------------------------------------------------------------------------
// Branching
// ---------------------------------------------------------------------------

// The line with the fewest unknown cells (rows first on ties, then lowest
// index — deterministic). A line with few unknowns has few consistent
// placements, which is what makes it the cheapest line to branch on.
function pickLine(grid, puzzle) {
  const { width: W, height: H } = puzzle;
  let best = null;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    const base = y * W;
    for (let x = 0; x < W; x++) {
      if (grid[base + x] === UNKNOWN) {
        n++;
        if (first < 0) first = base + x;
      }
    }
    if (n > 0 && (!best || n < best.unknowns)) {
      best = { isRow: true, idx: y, unknowns: n, first };
    }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && (!best || n < best.unknowns)) {
      best = { isRow: false, idx: x, unknowns: n, first };
    }
  }
  return best;
}

// Every consistent placement of one line, as full line assignments, or null
// when there are more than `cap` of them (the caller then branches on a
// single cell instead). The walk prunes with the known cells: the gap
// before a block holds no filled cell, a block holds no empty cell, and the
// separator after a block is not filled — so every partial placement it
// follows can still be completed.
function enumPlacements(grid, puzzle, br, cap) {
  const { width: W, height: H } = puzzle;
  const len = br.isRow ? W : H;
  const clue = br.isRow ? puzzle.rows[br.idx] : puzzle.cols[br.idx];
  const start = br.isRow ? br.idx * W : br.idx;
  const step = br.isRow ? 1 : W;
  const line = new Int8Array(len);
  for (let i = 0; i < len; i++) line[i] = grid[start + i * step];
  const k = clue.length;
  const suf = new Int32Array(k + 1);
  for (let j = k - 1; j >= 0; j--) suf[j] = suf[j + 1] + clue[j];
  const results = [];
  const work = new Int8Array(len);

  const gen = (j, pos) => {
    if (results.length > cap) return;
    if (j === k) {
      for (let i = pos; i < len; i++) if (line[i] === FILLED) return;
      for (let i = pos; i < len; i++) work[i] = EMPTY;
      workUsed++;
      results.push(work.slice());
      return;
    }
    // The blocks still to place need at least this much room.
    if (pos + (suf[j] + (k - 1 - j)) > len) return;
    const blen = clue[j];
    for (let s = pos; s + blen <= len; s++) {
      if (results.length > cap) return;
      // The gap before this block holds a filled cell: no later start can
      // cover it either, so this branch is dead.
      if (s > pos && line[s - 1] === FILLED) break;
      let bad = false;
      for (let i = s; i < s + blen; i++) {
        if (line[i] === EMPTY) {
          bad = true;
          break;
        }
      }
      if (bad) continue;
      // The separator after the block must not be filled.
      if (s + blen < len && line[s + blen] === FILLED) continue;
      // The blocks after this one still have to fit; later starts only
      // leave less room, so this prunes the rest of the loop too.
      if (j + 1 < k) {
        const after = s + blen + 1;
        if (after + (suf[j + 1] + (k - j - 2)) > len) break;
      }
      for (let i = pos; i < s; i++) work[i] = EMPTY;
      for (let i = s; i < s + blen; i++) work[i] = FILLED;
      if (s + blen < len) work[s + blen] = EMPTY;
      gen(j + 1, s + blen + 1);
    }
  };
  gen(0, 0);
  return results.length > cap ? null : results;
}

function applyLine(grid, puzzle, br, placement) {
  const { width: W } = puzzle;
  if (br.isRow) {
    const base = br.idx * W;
    for (let x = 0; x < placement.length; x++) grid[base + x] = placement[x];
  } else {
    for (let y = 0; y < placement.length; y++) grid[y * W + br.idx] = placement[y];
  }
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

function search(grid, puzzle, ctx, limit, depth, seed = null) {
  nodesUsed++;
  // Settle the node by probing (propagation, then trial-and-error on every
  // undecided cell). Probing at every node is what keeps the tree small:
  // the medium puzzles solve in a handful of nodes this way, while
  // probing only at the root leaves them wandering for thousands of nodes.
  const status = probe(grid, puzzle, ctx, limit, seed);
  if (status === 'solved') return grid;
  if (status !== 'stuck') return null;
  if (depth >= MAX_DEPTH) return null;
  const br = pickLine(grid, puzzle);
  if (!br) return null;
  const placements = enumPlacements(grid, puzzle, br, PLACEMENT_CAP);
  if (placements) {
    for (const p of placements) {
      const g = grid.slice();
      applyLine(g, puzzle, br, p);
      const r = search(g, puzzle, ctx, limit, depth + 1,
        br.isRow ? { row: br.idx } : { col: br.idx });
      if (r) return r;
      if (workUsed >= limit) return null;
    }
    return null;
  }
  // Too many placements to enumerate: branch on one cell of the line.
  const { width: W } = puzzle;
  const y = (br.first / W) | 0;
  const x = br.first % W;
  for (const v of [FILLED, EMPTY]) {
    const g = grid.slice();
    g[br.first] = v;
    const r = search(g, puzzle, ctx, limit, depth + 1, { y, x });
    if (r) return r;
    if (workUsed >= limit) return null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ctx = {
    sc: new LineScratch(128),
    rowOut: new Int8Array(128),
    colOut: new Int8Array(128),
    lineBuf: new Int8Array(128),
  };
  const ids = readdirSync(I).sort();
  for (const id of ids) {
    const puzzle = parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
    const area = puzzle.width * puzzle.height;
    const pcap = Math.min(PER_PUZZLE_BASE + area * PER_PUZZLE_PER_CELL, PER_PUZZLE_HARD_CAP);
    const limit = Math.min(workUsed + pcap, GLOBAL_CAP);
    const startWork = workUsed;
    const grid = new Int8Array(area);
    nodesUsed = 0;
    const solved = search(grid, puzzle, ctx, limit, 0);
    if (DEBUG) {
      const out = solved ?? grid;
      const unknowns = out.reduce((n, v) => n + (v === UNKNOWN ? 1 : 0), 0);
      console.error(
        `${id} ${puzzle.width}x${puzzle.height} solved=${solved ? 'yes' : 'no'} ` +
          `work=${workUsed - startWork} nodes=${nodesUsed} unknowns=${unknowns} total=${workUsed}`,
      );
    }
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, solved ?? grid));
  }
}

// Run only when executed directly, not when imported (importing lets a
// test harness use the solver's pieces without solving a set).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

export { UNKNOWN, FILLED, EMPTY, parsePuzzle, solveLine, LineScratch, propagate, probe, search };
