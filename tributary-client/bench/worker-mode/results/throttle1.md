# PGlite worker-mode benchmark

CPU throttle: 1x · runs: 1 (median) · scale: 1

## storage: enc

| metric | main | direct |
|---|---:|---:|
| cold start → first query (ms) | 1265.6 | 1700.8 |
|   main thread frozen (ms) | 941 | 0 |
| warm start → first query (ms) | 832.1 | 885.3 |
|   main thread frozen (ms) | 350 | 0 |
| SELECT 1 p50 (ms) | 0.2 | 0.5 |
|   cross-thread messages sent per call | 0 | 1 |
| stream read p50 (ms) | 0.6 | 0.9 |
|   cross-thread messages sent per call | 0 | 4 |
| stream read p95 (ms) | 1 | 1.8 |
| 25 concurrent reads p50 (ms) | 14.2 | 25.2 |
| read all notes, ~400 KB, p50 (ms) | 2.3 | 3.5 |
|   longest main-thread freeze (ms) | 12 | 5 |
| 5 MB result p50 (ms) | 17.8 | 35.3 |
|   longest main-thread freeze (ms) | 23 | 12 |
| stream write p50 (ms) | 12 | 17 |
| stream write p95 (ms) | 18.6 | 29 |
|   longest main-thread freeze (ms) | 25 | 27 |
| 1000-blob replay transaction (ms) | 433.5 | 813.7 |
|   longest main-thread freeze (ms) | 434 | 6 |
| stream.sync() of 201 blobs (ms) | 97 | 309.2 |
|   longest main-thread freeze (ms) | 97 | 16 |
