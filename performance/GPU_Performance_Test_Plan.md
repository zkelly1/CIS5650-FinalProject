# GPU Performance Analysis Test Plan — WebGPU Calligraphy

A streamlined, high-signal GPU profiling plan for **WebGPU Calligraphy** on **Thunder Compute**, designed for a short technical presentation (3 core charts + 1 optional Nsight Systems timeline).

> [!IMPORTANT]
> **Why not Nsight Compute (`ncu`)?** `ncu` only profiles CUDA/OptiX kernels and does not support WebGPU/Vulkan shaders. Instead, we combine **in-app WebGPU per-pass `timestamp-query` instrumentation** (exact nanosecond per-stage GPU timings) with **NVIDIA Nsight Systems (`nsys`)** tracing Chrome/Dawn's Vulkan backend.

---

## 1. Recommended Thunder Compute GPU

- **Rent: 1× NVIDIA RTX A6000** (48 GB GDDR6, 768 GB/s, Ampere GA102, ~$0.35/hr; base 6–8 vCPUs, 100 GB disk).
  - **Why**: Full **Vulkan graphics + compute** hardware (needed because the app runs both compute passes and the `paper.wgsl` 3D render pass), plenty of VRAM for `1024×1024×8` (768 MiB), full `nsys` Ampere support, and best cost/performance on Thunder Compute.
  - **Backup**: **NVIDIA L40 / L40S** (also full graphics + compute).
  - **Avoid A100 / H100**: Compute-only datacenter GPUs without hardware graphics pipelines; Chrome WebGPU often fails or falls back to CPU SwiftShader rendering.

---

## 2. Profiling Software (2 Core Tools)

1. **WebGPU `timestamp-query` (via Playwright + headless Chrome on Vulkan)** — *Primary measurement tool*
   - Expand `GPUQuerySet` to time each pass individually:
     - **Deposition**: `deposit.wgsl` (round) or `bristle-update` + `bristle-deposit` + `bristle-resolve`
     - **Compaction**: `compact.wgsl` (summed across substeps)
     - **Simulation**: `simulate.wgsl` (indirect dispatch, summed across substeps)
     - **Rendering**: `paper.wgsl` (3D fragment/vertex pass)
   - Zero profiler overhead, deterministic `?test` replay, 30 warmup + 120 measured frames per case.
2. **NVIDIA Nsight Systems (`nsys`)** — *Targeted timeline & hardware check*
   - `nsys profile --trace=vulkan,osrt --gpu-metrics-devices=all` on just **2 captures** (15–20 frames each) to confirm Vulkan pass ordering, check for inter-pass GPU bubbles, and sample SM/DRAM utilization.
   - *(Fallback: if the VM restricts GPU PMU counters, run `--trace=vulkan,osrt` without `--gpu-metrics-devices`.)*

---

## 3. Core Test Suite (3 High-Insight Scenarios)

### Test 1: Wet-Tile Optimization Scaling — Sparse vs. Dense
- **Question answered**: *How much faster is wet-tile stream compaction, what does `compact.wgsl` cost, and when does it break even?*
- **Matrix**:
  - Wet coverage: **~5%** (single stroke), **~25%** (typical calligraphy), **~75%** (heavy wash), **100%** (full-sheet flood).
  - Mode: **Sparse (wet-tile enabled)** vs. **Dense (`?test&dense`, wet-tile disabled)**.
  - Grid: **`512×512×8`** (4,096 tiles, 192 MiB) and **`1024×1024×8`** (16,384 tiles, 768 MiB).
- **Note**: Because `?test&dense` still runs `compact.wgsl`, timing `compact` and `simulate` separately cleanly isolates compaction overhead vs. simulation savings.

### Test 2: Pipeline Stage Bottleneck Stress
- **Question answered**: *Where is GPU time spent in each stage, and which feature actually bottlenecks the frame?*
- **4 targeted configs** (all timed per-stage):
  1. **Baseline**: `512×512×8`, round brush, `0.15 mm`, `drip = 0`, ~25% wet (Sparse).
  2. **Max Bristle Stress**: `512×512×8`, **1024 bristles** (`MAX_BRISTLES`), `bristleRadius = 3.0`, active fast sweep + heavy overlap (stresses `bristle-update`, atomic `bristle-deposit`, and `bristle-resolve`).
  3. **Substep Explosion**: `512×512×8`, **thin paper (`0.05 mm`) + max drip (`drip = 1.0`)**, ~25% wet — run in **Sparse vs. Dense** (stresses repeated `compact` → `simulate` passes per frame).
  4. **High-Res Stress**: **`1024×1024×8`**, `0.15 mm`, ~25% wet — run in **Sparse vs. Dense** (stresses DRAM bandwidth and tests 60 FPS headroom).

### Test 3: Realistic 6-Second Calligraphy Session (Sparse vs. Dense Lifecycle)
- **Question answered**: *How does wet-tile optimization behave in real interactive use as ink is drawn, spreads, and dries?*
- **Workload**: One deterministic 6-second (360-frame) session run identically in **Sparse** and **Dense**:
  - **0–2 s**: Active 512-bristle strokes with drips (`drip = 0.6`).
  - **2–4 s**: Spreading, seepage, and dripping.
  - **4–6 s**: Drying (active wet tiles shrink toward 0%).

---

## 4. Key Metrics to Collect (Presentation-Ready)

Keep the reported metrics tight and directly tied to the slides:

1. **Per-Stage GPU Time (ms & % share)**: Median (p50) and p95 for `Deposition / Bristles`, `Compact`, `Simulate`, `Render`, and `Total GPU Frame`.
2. **Wet-Tile Speedup & Overhead**:
   - Simulation speedup: `Dense_sim_ms / (Sparse_compact_ms + Sparse_sim_ms)`
   - End-to-end frame speedup: `Dense_total_ms / Sparse_total_ms`
   - Compaction cost (`compact_ms` & % of sim time) and **total GPU time saved** across the 6 s session (Test 3).
3. **60 FPS Budget Headroom**: Total GPU frame time vs. `16.67 ms` target (plus wall-clock submission gap `wall_ms - gpu_ms`).
4. **Memory Bandwidth Utilization (GB/s)**: Achieved effective bandwidth of `simulate.wgsl` (`96 B/cell` compulsory read+write × active cells × substeps / `simulate_s`) vs. RTX A6000's **768 GB/s** peak — proves whether simulation is memory-bandwidth-bound.
5. **Correctness & Provenance**: GPU model, driver, Chrome version, `git` SHA, `invalid === 0`, pigment drift `< 1e-4`, and Sparse vs. Dense output parity.

---

## 5. Presentation Visuals (3 Slides / Figures + 1 Optional Timeline)

1. **Figure 1 — Pipeline Stage Breakdown (Test 2)**:
   - Stacked horizontal bar chart showing exact GPU ms per stage across the 4 stress configs (with Sparse vs. Dense pairs on Substep Explosion and 1024 High-Res) and a vertical **`16.67 ms` (60 FPS)** reference line.
2. **Figure 2 — Wet-Tile Speedup Curve (Test 1)**:
   - GPU simulation time (ms) and **Speedup (`Dense / Sparse`)** vs. **% Wet Coverage (5% → 100%)** for `512` and `1024`, highlighting the break-even point and negligible compaction overhead.
3. **Figure 3 — Real Session Lifecycle: Sparse vs. Dense (Test 3)**:
   - Time-series plot over 6 seconds comparing **Sparse vs. Dense GPU frame time (ms)** overlaid with **Active Tiles (%)**, with a headline callout for **total GPU time saved**.
4. **Optional / Appendix — Nsight Systems Vulkan Timeline**:
   - 1 annotated `nsys` screenshot comparing a single `1024` frame in **Sparse (25% wet)** vs. **Dense**, visually confirming the shorter GPU compute bar and clean pass scheduling.

---

## 6. Execution Checklist (Thunder Compute)

1. **Pre-flight**: Verify `nvidia-smi` (RTX A6000), headless Chrome Vulkan WebGPU + `timestamp-query`, and `nsys --version`.
2. **Run Playwright Suite**: Execute Tests 1–3 without `nsys` attached → save JSON to `performance/thundercompute-a6000.json`.
3. **Run 2 `nsys` Captures**: Capture 15–20 frames of `1024 Sparse (25% wet)` and `1024 Dense` → download `.nsys-rep` locally for the timeline screenshot.
4. **Generate Charts & Summary Table**: Run a Python (`matplotlib`) script to output the 3 presentation PNGs and a compact Markdown summary table.
