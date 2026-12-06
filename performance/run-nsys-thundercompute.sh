#!/usr/bin/env bash
# Automated GPU performance profiling & Nsight Systems capture script for Thunder Compute (Linux).
# Usage: bash performance/run-nsys-thundercompute.sh [output-tag]
set -euo pipefail

TAG="${1:-thundercompute-$(date +%Y%m%d-%H%M)}"
OUT_DIR="performance/runs/${TAG}"
PORT="${BENCH_PORT:-5189}"
URL="http://127.0.0.1:${PORT}"

mkdir -p "${OUT_DIR}"

echo "=== 1. Pre-flight environment check ==="
if command -v nvidia-smi >/dev/null 2>&1; then
  nvidia-smi | tee "${OUT_DIR}/nvidia-smi.txt"
else
  echo "WARNING: nvidia-smi not found."
fi

if command -v vulkaninfo >/dev/null 2>&1; then
  vulkaninfo --summary > "${OUT_DIR}/vulkaninfo.txt" 2>&1 || true
  grep -E "GPU[0-9]|deviceName|driverInfo" "${OUT_DIR}/vulkaninfo.txt" || true
fi

HAS_NSYS=0
if command -v nsys >/dev/null 2>&1; then
  HAS_NSYS=1
  nsys --version | tee "${OUT_DIR}/nsys-version.txt"
else
  echo "WARNING: nsys (Nsight Systems) not found in PATH; skipping nsys captures."
fi

echo ""
echo "=== 2. Build & start local Vite preview server on port ${PORT} ==="
pnpm build
pnpm preview --port "${PORT}" --strictPort > "${OUT_DIR}/vite.log" 2>&1 &
SERVER_PID=$!
cleanup() {
  if kill -0 "${SERVER_PID}" >/dev/null 2>&1; then
    kill "${SERVER_PID}" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

for _ in $(seq 1 30); do
  if curl -sSf "${URL}" >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

echo ""
echo "=== 3. Clean Playwright GPU timestamp suite (no profiler overhead) ==="
node tests/benchmark-gpu-plan.mjs \
  --url "${URL}" \
  --out "${OUT_DIR}/gpu-profile.json"

if [ "${HAS_NSYS}" -eq 1 ]; then
  echo ""
  echo "=== 4. Targeted Nsight Systems captures (1024 Sparse 25% vs Dense) ==="
  GPU_METRICS_FLAG=""
  if nsys profile --help 2>&1 | grep -q "gpu-metrics-devices"; then
    # Quick probe to check whether VM hypervisor allows GPU PMU counters.
    if nsys profile --trace=none --gpu-metrics-devices=all -o "${OUT_DIR}/pmu-probe" --force-overwrite=true true >/dev/null 2>&1; then
      GPU_METRICS_FLAG="--gpu-metrics-devices=all"
      rm -f "${OUT_DIR}/pmu-probe.nsys-rep" "${OUT_DIR}/pmu-probe.sqlite"
      echo "GPU hardware PMU metrics enabled (--gpu-metrics-devices=all)."
    else
      echo "NOTE: GPU hardware PMU counters restricted by VM; capturing Vulkan + OSRT timeline only."
    fi
  fi

  for MODE in nsys-sparse nsys-dense; do
    echo "Capturing ${MODE}..."
    NSYS_CAPTURE=1 nsys profile \
      --trace=vulkan,osrt \
      ${GPU_METRICS_FLAG} \
      --sample=none \
      --force-overwrite=true \
      -o "${OUT_DIR}/${MODE}" \
      node tests/benchmark-gpu-plan.mjs \
        --url "${URL}" \
        --only "${MODE}" \
        --warmup 15 \
        --samples 20 \
        --nsys-flags \
        --out "${OUT_DIR}/${MODE}.json"

    nsys stats --report vulkan_api_sum --format csv "${OUT_DIR}/${MODE}.nsys-rep" > "${OUT_DIR}/${MODE}-vulkan-api.csv" 2>/dev/null || true
    nsys stats --report vulkan_gpu_workload_sum --format csv "${OUT_DIR}/${MODE}.nsys-rep" > "${OUT_DIR}/${MODE}-vulkan-gpu.csv" 2>/dev/null || true
  done
fi

echo ""
echo "=== 5. Generate presentation charts & Markdown summary ==="
if command -v python3 >/dev/null 2>&1; then
  python3 performance/plot_gpu_analysis.py \
    --input "${OUT_DIR}/gpu-profile.json" \
    --out-dir "${OUT_DIR}" || echo "WARNING: Chart generation failed (install matplotlib if missing)."
fi

echo ""
echo "Done! All outputs saved under: ${OUT_DIR}"
