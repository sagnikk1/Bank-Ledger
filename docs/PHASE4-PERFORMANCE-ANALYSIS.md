# Phase 4 Performance Analysis

## Result

No comparable before-and-after benchmark data exists in this repository. The repository has functional and integration tests, but no performance benchmark harness, saved pre-optimization measurements, or controlled workload results. Those tests establish exercised behavior, not production performance or reliability. Therefore no improvement percentages can be calculated without inventing a baseline.

All entries below are **NOT MEASURED**. This is intentional: current-only measurements cannot establish improvement, and test pass counts are not production reliability rates.

## Before-and-after comparison

For lower-is-better measurements:

`Improvement (%) = ((Before - After) / Before) × 100`

For higher-is-better measurements:

`Improvement (%) = ((After - Before) / Before) × 100`

| Metric | Before | After | Improvement | Measurement definition |
|---|---:|---:|---:|---|
| API latency | NOT MEASURED | NOT MEASURED | NOT MEASURED | Same endpoint mix; report mean and median response time |
| p95 latency | NOT MEASURED | NOT MEASURED | NOT MEASURED | 95th percentile response time under the same load |
| p99 latency | NOT MEASURED | NOT MEASURED | NOT MEASURED | 99th percentile response time under the same load |
| Request throughput | NOT MEASURED | NOT MEASURED | NOT MEASURED | Successful completed requests per second at the same concurrency |
| MongoDB query execution time | NOT MEASURED | NOT MEASURED | NOT MEASURED | Same query shape, dataset, indexes, server and cache state; record explain execution time |
| Background job throughput | NOT MEASURED | NOT MEASURED | NOT MEASURED | Successfully completed jobs per second with the same worker concurrency and job mix |
| Error rate | NOT MEASURED | NOT MEASURED | NOT MEASURED | Failed requests divided by all requests in the workload; report both rates and denominator |
| CPU utilization | NOT MEASURED | NOT MEASURED | NOT MEASURED | Mean and peak process/container CPU over the same steady-state interval |
| Memory utilization | NOT MEASURED | NOT MEASURED | NOT MEASURED | Mean and peak process/container RSS over the same interval |
| Transaction success rate | NOT MEASURED | NOT MEASURED | NOT MEASURED | Completed valid transfer attempts divided by all valid transfer attempts; report count and denominator |
| Idempotency correctness | NOT MEASURED | NOT MEASURED | NOT MEASURED | Correct outcomes (one persisted transaction for each same-key/same-payload group, conflicts for changed payloads, and expected replay responses) divided by all defined idempotency cases |
| Reconciliation accuracy | NOT MEASURED | NOT MEASURED | NOT MEASURED | `(TP + TN) / (TP + TN + FP + FN)` over a labelled fixture containing clean and deliberately inconsistent financial records |

For CPU and memory, the lower-is-better formula applies to comparable utilization values. For reliability percentages, use the higher-is-better formula only when both measurements use the same workload and ground-truth labels.

## Sample calculations (illustrative only)

These numbers are examples of the arithmetic and are **not measurements from this project**.

- Latency example: Before `200 ms`, After `150 ms`; `((200 - 150) / 200) × 100 = 25%` reduction.
- Throughput example: Before `100 requests/s`, After `120 requests/s`; `((120 - 100) / 100) × 100 = 20%` improvement.
- Error-rate example: Before `2%`, After `1%`; relative reduction is `((2 - 1) / 2) × 100 = 50%`. The absolute change is 1 percentage point. Both underlying request counts must also be reported.

## CV-ready comparison

| Area | Evidence-based achievement available now |
|---|---|
| API/query latency and throughput | No quantified claim; no comparable baseline or controlled benchmark |
| Background processing | No throughput claim; functional retry/idempotency tests are not throughput benchmarks |
| Financial correctness and reliability | No production-rate claim; integration tests are functional checks without a representative labelled workload denominator |
| CPU and memory | No utilization claim; no paired measurements |

Do not convert passing test suites into performance or production-reliability claims. To produce comparable figures, run a recorded baseline and post-change load test against the same isolated deployment shape, database size/indexes, request/job mix, concurrency, warm-up, duration, and resource limits; retain raw samples and denominators for both runs.
