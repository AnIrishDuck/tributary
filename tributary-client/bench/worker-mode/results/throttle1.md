# PGlite worker-mode benchmark

CPU throttle: 1x · runs: 3 (median) · scale: 1

## storage: mem

| metric | main | stock | tributary |
|---|---:|---:|---:|
| cold start → first query (ms) | 1538.7 | 1600.4 | 1635.3 |
|   main thread frozen (ms) | 1237 | 0 | 0 |
| SELECT 1 p50 (ms) | 0.3 | 4.5 | – |
|   cross-thread messages sent per call | 0 | 14 | – |
| stream read p50 (ms) | 0.8 | 10.4 | 1 |
|   cross-thread messages sent per call | 0 | 35 | 1 |
| stream read p95 (ms) | 1.4 | 15 | 1.7 |
| 25 concurrent reads p50 (ms) | 18.4 | 259.3 | 22.9 |
| read all notes, ~400 KB, p50 (ms) | 3 | 15.3 | 4.1 |
|   longest main-thread freeze (ms) | 7 | 6 | 5 |
| 5 MB result p50 (ms) | 26.4 | 85.9 | 41.9 |
|   longest main-thread freeze (ms) | 59 | 23 | 12 |
| stream write p50 (ms) | 15.5 | 31.7 | 16.8 |
| stream write p95 (ms) | 21.3 | 42.5 | 24.5 |
|   longest main-thread freeze (ms) | 25 | 25 | 6 |
| 1000-blob replay transaction driven from the tab (ms) | 625.3 | 7532.5 | – |
|   longest main-thread freeze (ms) | 625 | 9 | – |
| stream.sync() of 201 blobs (ms) | 134 | 1788.6 | 153 |
|   longest main-thread freeze (ms) | 134 | 23 | 6 |

## storage: enc

| metric | main | stock | tributary |
|---|---:|---:|---:|
| cold start → first query (ms) | 1540.5 | 2164.9 | 1739.7 |
|   main thread frozen (ms) | 1200 | 0 | 0 |
| warm start → first query (ms) | 997 | 1288.3 | 1172.7 |
|   main thread frozen (ms) | 497 | 0 | 0 |
| SELECT 1 p50 (ms) | 0.3 | 9.4 | – |
|   cross-thread messages sent per call | 0 | 14 | – |
| stream read p50 (ms) | 0.8 | 22.8 | 1.2 |
|   cross-thread messages sent per call | 0 | 35 | 1 |
| stream read p95 (ms) | 1.5 | 32.2 | 2.7 |
| 25 concurrent reads p50 (ms) | 17.8 | 542.8 | 23.1 |
| read all notes, ~400 KB, p50 (ms) | 3 | 27.4 | 4 |
|   longest main-thread freeze (ms) | 7 | 5 | 6 |
| 5 MB result p50 (ms) | 29.2 | 87 | 50.8 |
|   longest main-thread freeze (ms) | 47 | 29 | 14 |
| stream write p50 (ms) | 15.1 | 63.4 | 17.9 |
| stream write p95 (ms) | 20.3 | 84.7 | 26.1 |
|   longest main-thread freeze (ms) | 33 | 40 | 9 |
| 1000-blob replay transaction driven from the tab (ms) | 611.1 | 16419.6 | – |
|   longest main-thread freeze (ms) | 611 | 10 | – |
| stream.sync() of 201 blobs (ms) | 138.5 | 1811.5 | 149 |
|   longest main-thread freeze (ms) | 139 | 23 | 8 |
