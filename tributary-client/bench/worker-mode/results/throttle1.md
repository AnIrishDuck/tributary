# PGlite worker-mode benchmark

CPU throttle: 1x · runs: 1 (median) · scale: 1

## storage: mem

| metric | main | stock | direct | batch |
|---|---:|---:|---:|---:|
| cold start → first query (ms) | 1105.9 | 1197.1 | 1151.4 | 1120.8 |
|   main thread frozen (ms) | 882 | 0 | 0 | 0 |
| SELECT 1 p50 (ms) | 0.2 | 3.8 | 0.3 | 0.3 |
| stream read p50 (ms) | 0.5 | 7.5 | 0.9 | 0.6 |
| stream read p95 (ms) | 1.1 | 9 | 1.2 | 0.9 |
| 25 concurrent reads p50 (ms) | 12.9 | 198.4 | 20.5 | 13.1 |
| big read p50 (ms) | 2.2 | 10.5 | 3.3 | 2.7 |
|   main thread frozen, 10 reads (ms) | 0 | 0 | 0 | 0 |
| stream write p50 (ms) | 13 | 25.7 | 10.5 | 11.3 |
| stream write p95 (ms) | 19.7 | 32.8 | 14.9 | 16.6 |
|   main thread frozen, all writes (ms) | 2672 | 0 | 0 | 0 |
| sync replay total (ms) | 102.2 | 1147.1 | 154.9 | 169.8 |
|   main thread frozen (ms) | 52 | 0 | 0 | 0 |
|   longest single freeze (ms) | 102 | 14 | 14 | 14 |
