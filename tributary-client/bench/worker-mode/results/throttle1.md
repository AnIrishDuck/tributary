# PGlite worker-mode benchmark

CPU throttle: 1x · runs: 3 (median) · scale: 1

## storage: mem

| metric | main | stock | direct | batch |
|---|---:|---:|---:|---:|
| cold start → first query (ms) | 1218.4 | 1392.5 | 1198.4 | 1272.9 |
|   main thread frozen (ms) | 972 | 0 | 0 | 0 |
| SELECT 1 p50 (ms) | 0.3 | 4.9 | 0.4 | 0.6 |
|   cross-thread messages sent per call | 0 | 14 | 1 | 1 |
| stream read p50 (ms) | 0.6 | 8.1 | 0.9 | 0.7 |
|   cross-thread messages sent per call | 0 | 35 | 4 | 1 |
| stream read p95 (ms) | 1 | 10.8 | 1.4 | 1.1 |
| 25 concurrent reads p50 (ms) | 14.9 | 198.9 | 21.7 | 14.1 |
| read all notes, ~400 KB, p50 (ms) | 2.5 | 12.6 | 3 | 2.9 |
|   longest main-thread freeze (ms) | 7 | 4 | 5 | 4 |
| 5 MB result p50 (ms) | 20.2 | 50.9 | 28.7 | 28 |
|   longest main-thread freeze (ms) | 54 | 16 | 11 | 9 |
| stream write p50 (ms) | 12.5 | 25.6 | 11.8 | 13.9 |
| stream write p95 (ms) | 16.9 | 35.2 | 16.4 | 20 |
|   longest main-thread freeze (ms) | 24 | 23 | 22 | 26 |
| 1000-blob replay transaction (ms) | 440 | 5602.4 | 719.6 | 421.1 |
|   longest main-thread freeze (ms) | 440 | 9 | 5 | 4 |
| stream.sync() of 201 blobs (ms) | 105 | 1159.5 | 178 | 170.1 |
|   longest main-thread freeze (ms) | 105 | 16 | 16 | 14 |

## storage: enc

| metric | main | stock | direct | batch |
|---|---:|---:|---:|---:|
| cold start → first query (ms) | 1166.1 | 1481.3 | 1566 | 1481.8 |
|   main thread frozen (ms) | 889 | 0 | 0 | 0 |
| warm start → first query (ms) | 728.5 | 1035.1 | 847.5 | 793.6 |
|   main thread frozen (ms) | 282 | 0 | 0 | 0 |
| SELECT 1 p50 (ms) | 0.3 | 6.7 | 0.4 | 0.4 |
|   cross-thread messages sent per call | 0 | 14 | 1 | 1 |
| stream read p50 (ms) | 0.5 | 16.7 | 1.2 | 0.7 |
|   cross-thread messages sent per call | 0 | 35 | 4 | 1 |
| stream read p95 (ms) | 1 | 25 | 2.4 | 1.2 |
| 25 concurrent reads p50 (ms) | 12.4 | 330.4 | 25.7 | 16.3 |
| read all notes, ~400 KB, p50 (ms) | 2.2 | 17.3 | 3.3 | 3 |
|   longest main-thread freeze (ms) | 8 | 4 | 4 | 4 |
| 5 MB result p50 (ms) | 17.1 | 50.1 | 32.9 | 31.2 |
|   longest main-thread freeze (ms) | 41 | 11 | 18 | 10 |
| stream write p50 (ms) | 11.9 | 45 | 19.6 | 17.2 |
| stream write p95 (ms) | 15.2 | 57.5 | 30.9 | 28.8 |
|   longest main-thread freeze (ms) | 19 | 19 | 28 | 30 |
| 1000-blob replay transaction (ms) | 434 | 11619.2 | 891.9 | 432.5 |
|   longest main-thread freeze (ms) | 434 | 10 | 6 | 4 |
| stream.sync() of 201 blobs (ms) | 93.3 | 1680.1 | 189.5 | 172.6 |
|   longest main-thread freeze (ms) | 93 | 18 | 13 | 14 |
