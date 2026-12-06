# PGlite worker-mode benchmark

CPU throttle: 4x · runs: 3 (median) · scale: 1

## storage: mem

| metric | main | stock | direct | batch |
|---|---:|---:|---:|---:|
| cold start → first query (ms) | 3867.4 | 1556.5 | 1511.9 | 1492.3 |
|   main thread frozen (ms) | 3629 | 0 | 0 | 0 |
| SELECT 1 p50 (ms) | 1.5 | 12.8 | 0.9 | 0.9 |
|   cross-thread messages sent per call | 0 | 14 | 1 | 1 |
| stream read p50 (ms) | 3.6 | 29.5 | 2.8 | 1 |
|   cross-thread messages sent per call | 0 | 35 | 4 | 1 |
| stream read p95 (ms) | 5.1 | 38 | 4.2 | 1.7 |
| 25 concurrent reads p50 (ms) | 83.9 | 757.6 | 56.8 | 15.1 |
| read all notes, ~400 KB, p50 (ms) | 12.8 | 35.9 | 7.2 | 4.3 |
|   longest main-thread freeze (ms) | 17 | 7 | 7 | 9 |
| 5 MB result p50 (ms) | 98.8 | 95.5 | 55.8 | 45.9 |
|   longest main-thread freeze (ms) | 134 | 40 | 38 | 35 |
| stream write p50 (ms) | 49.8 | 89.9 | 55.6 | 52.5 |
| stream write p95 (ms) | 68.8 | 113.4 | 73.1 | 62.8 |
|   longest main-thread freeze (ms) | 87 | 75 | 89 | 76 |
| 1000-blob replay transaction (ms) | 2029.1 | 22374.2 | 2140 | 468.6 |
|   longest main-thread freeze (ms) | 2030 | 26 | 14 | 17 |
| stream.sync() of 201 blobs (ms) | 437.9 | 4578.3 | 527.1 | 511.5 |
|   longest main-thread freeze (ms) | 438 | 63 | 72 | 57 |

## storage: enc

| metric | main | stock | direct | batch |
|---|---:|---:|---:|---:|
| cold start → first query (ms) | 4234.1 | 1780.3 | 1946.9 | 1696.9 |
|   main thread frozen (ms) | 3910 | 0 | 0 | 0 |
| warm start → first query (ms) | 2814.4 | 1208.7 | 970.7 | 1002.8 |
|   main thread frozen (ms) | 2239 | 0 | 0 | 0 |
| SELECT 1 p50 (ms) | 1.4 | 17.8 | 0.9 | 0.9 |
|   cross-thread messages sent per call | 0 | 14 | 1 | 1 |
| stream read p50 (ms) | 2.9 | 42.6 | 3.2 | 1.1 |
|   cross-thread messages sent per call | 0 | 35 | 4 | 1 |
| stream read p95 (ms) | 5.5 | 53.7 | 7.1 | 3.9 |
| 25 concurrent reads p50 (ms) | 61.7 | 1132.2 | 72.2 | 20.5 |
| read all notes, ~400 KB, p50 (ms) | 11.7 | 53.5 | 6.9 | 5.7 |
|   longest main-thread freeze (ms) | 16 | 9 | 9 | 9 |
| 5 MB result p50 (ms) | 83.6 | 123.9 | 47.7 | 50.8 |
|   longest main-thread freeze (ms) | 135 | 64 | 29 | 44 |
| stream write p50 (ms) | 48.7 | 136.6 | 56.9 | 58.9 |
| stream write p95 (ms) | 73.2 | 177.8 | 74.6 | 71.4 |
|   longest main-thread freeze (ms) | 145 | 101 | 112 | 80 |
| 1000-blob replay transaction (ms) | 1967.6 | 30944.8 | 2192.7 | 489.9 |
|   longest main-thread freeze (ms) | 1968 | 43 | 14 | 20 |
| stream.sync() of 201 blobs (ms) | 537.9 | 4589 | 468.9 | 555.4 |
|   longest main-thread freeze (ms) | 538 | 86 | 54 | 62 |
