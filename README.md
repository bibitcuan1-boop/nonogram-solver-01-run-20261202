# Nonogram Solver

A deterministic nonogram solver for the make.fun
`nonogram-solver-01-run-20261202` bounty. Node 22, standard library only,
no network, no installed dependencies.

## How it runs

```
node /bot/main.ts
```

It reads `/input/i001..i010/puzzle.txt` and writes
`/output/<id>/solution.txt` for each — one line per row, `#` filled and `.`
empty, exactly the puzzle width. Every puzzle is answered in the stated
format, solved or not, so a set always scores what it solved.

## How it solves

- **Exact line solving.** For each row and column, a forward/backward
  dynamic program over the clue's blocks finds every cell that is filled
  in all consistent placements, and every cell that is empty in all of
  them. Cells forced either way are set; a line with no consistent
  placement is a contradiction.
- **Propagation to a fixed point.** Solved lines mark their perpendicular
  lines dirty, so a change in one row re-solves only the columns it
  touches (and vice versa). A call that follows a single change re-solves
  one row and one column, not the whole grid.
- **Probing.** At every search node, each undecided cell is tried both
  ways with propagation. A value that contradicts is ruled out, so the
  other value — and everything its propagation forced — is adopted. When
  both trials stall, the cells they agree on are forced either way and
  are adopted too. Probing is what keeps the search tree small: the
  medium puzzles solve in a handful of nodes this way.
- **Backtracking.** The search branches on the line with the fewest
  unknown cells and tries its consistent placements (most-constrained
  first); if a line has too many placements to enumerate, it branches on
  one cell of that line instead.

## Budget and determinism

The whole set has one 60-second wall budget, so the solver never reads
the clock and never rolls unseeded dice. Work is counted in units — one
line solved, one placement generated — and each puzzle gets a fixed
allowance scaled to its area, capped at 120,000 units. That cap is a
measured choice: the medium puzzles solve well inside it, while the
60–70 puzzles do not solve even at ten times it (the reference solver
itself burns a 2,000,000-unit budget on the practice 61×66 without
solving), so spending more on them only burns the wall budget. Two runs
produce byte-identical output.

## Practice results

Practice set, `grade-local` (process driver), Node 24:

| puzzle | size | result | work |
| ------ | ---- | ------ | ---- |
| i001 | 22×17 | solved | 128 |
| i002 | 23×20 | solved | 638 |
| i003 | 30×24 | solved | 265 |
| i004 | 26×21 | solved | 235 |
| i005 | 44×43 | solved | 79,559 |
| i006 | 49×40 | solved | 8,682 |
| i007 | 61×66 | unsolved (cap) | 150,001 |
| i008 | 60×67 | unsolved (cap) | 150,001 |
| i009 | 65×69 | unsolved (cap) | 150,001 |
| i010 | 65×68 | unsolved (cap) | 150,025 |

Score **600,000 / 1,000,000** (house baseline line-guess 1.0.0 scores
200,000 on the same set), wall **~21s** worst case of the 60s budget.

## Files

- `main.ts` — the whole solver.
- `LICENSE` — MIT.
