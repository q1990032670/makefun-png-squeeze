# PNG Squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/q1990032670/makefun-png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/q1990032670/makefun-png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG recompressor for 1280×720 screenshots. `main.ts` (Node 22, no dependencies) reads `/input/<id>/image.png` and writes the smallest lossless PNG it can to `/output/<id>/image.png`, answering all 8 instances of a set in one run.

## How it squeezes

- **Colour-type and palette reduction** — ≤256-colour images become paletted (four palette orders tried: by count, by luminance, by first appearance, and a greedy nearest-colour walk); grey images drop to grey or grey+alpha; a single transparent colour is keyed by `tRNS` instead of an alpha channel.
- **Per-row filter selection** — every row is tried under all five PNG filters and the winner is picked by fixed filter, minimum-sum, fewest-distinct-pairs, or brute force (real level-4 deflate cost against the previous 32 KiB), all built in a single pass over the rows.
- **Screening that ranks like the final** — candidates are screened with zlib level 6 (level 1 mis-ranks: it favours brute/minsum over unfiltered rows, which win at level 9); the best two per form are re-screened at level 9.
- **A built-in optimal-parsing DEFLATE** — a zopfli-style compressor written from scratch in this file: hash-chain match search with Pareto-optimal length/distance candidates, dynamic-programming parse, length-limited Huffman codes, and a fixed-vs-dynamic block choice per 128 KiB block. The final stream is the smallest of zlib level 9 (default and filtered strategies) and this compressor. Deterministic: no clock, no randomness, no network; two runs produce byte-identical outputs.

## Local results (practice set)

| instance | theme | bytes | points (of 1000) |
| --- | --- | --- | --- |
| i001 | flat | 12,496 | 718 |
| i002 | rich | 52,273 | 700 |
| i003 | alpha | 98,890 | 722 |
| i004 | grey | 104,267 | 704 |
| i005 | flat | 16,552 | 742 |
| i006 | rich | 161,193 | 753 |
| i007 | alpha | 60,890 | 702 |
| i008 | grey | 24,900 | 714 |

Practice score **719,635** (house baseline fixed-paeth 1.0.0 scores 420,399 on the same set). Runtime ~28 s for the set of 8, inside the 60 s wall — round 2 trades ~2.4k points for a ~1.5× speed margin (shorter match-search chains with a good-match early exit, and an 8 KiB cap on the brute-force filter trial's dictionary) after the round-1 entry timed out on a slower grading machine.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

It reads every `<id>/image.png` under the input directory and writes the recompressed PNG to the same `<id>` under the output directory, creating directories as needed.
