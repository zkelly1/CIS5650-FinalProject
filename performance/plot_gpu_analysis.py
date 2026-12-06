#!/usr/bin/env python3
"""Generate presentation-ready GPU performance charts and Markdown summary tables."""
import argparse
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt


STAGE_COLORS = {
    "bristle": "#e07a5f",
    "deposit": "#f2cc8f",
    "compact": "#81b29a",
    "simulate": "#3d405b",
    "render": "#5fa8d3",
}
STAGE_LABELS = {
    "bristle": "Bristle Brush",
    "deposit": "Round Deposit",
    "compact": "Tile Compact",
    "simulate": "Ink Simulate",
    "render": "3D Paper Render",
}


def setup_style():
    plt.rcParams.update({
        "figure.dpi": 180,
        "axes.spines.top": False,
        "axes.spines.right": False,
        "axes.grid": True,
        "grid.alpha": 0.25,
        "font.size": 10,
        "axes.titlesize": 12,
        "axes.titleweight": "bold",
    })


def plot_figure1_stage_breakdown(test2, out_path: Path):
    labels = [c["label"] for c in test2]
    y = list(range(len(labels)))
    fig, ax = plt.subplots(figsize=(10.5, 4.8))

    left = [0.0] * len(labels)
    for stage in ["bristle", "deposit", "compact", "simulate", "render"]:
        vals = [c["summary"]["stages"][stage]["median"] for c in test2]
        if any(v > 1e-4 for v in vals):
            ax.barh(y, vals, left=left, height=0.58, color=STAGE_COLORS[stage], label=STAGE_LABELS[stage])
            left = [l + v for l, v in zip(left, vals)]

    for i, c in enumerate(test2):
        total = c["summary"]["totalGpu"]["median"]
        p95 = c["summary"]["totalGpu"]["p95"]
        ax.text(max(left[i], total) + 0.12, i, f"{total:.2f} ms (p95 {p95:.2f})", va="center", fontsize=8.5)

    ax.axvline(16.67, color="#c1121f", linestyle="--", linewidth=1.4, label="60 FPS Budget (16.67 ms)")
    ax.set_yticks(y)
    ax.set_yticklabels(labels)
    ax.invert_yaxis()
    ax.set_xlabel("GPU Frame Time (ms, median)")
    ax.set_title("Per-Stage GPU Pipeline Breakdown Across Stress Scenarios")
    xmax = max([c["summary"]["totalGpu"]["p95"] for c in test2] + [17.5]) * 1.18
    ax.set_xlim(0, xmax)
    ax.legend(loc="lower right", frameon=True, fontsize=8.5)
    fig.tight_layout()
    fig.savefig(out_path)
    plt.close(fig)


def plot_figure2_wet_tile_scaling(test1, out_path: Path):
    fig, (ax_ms, ax_sp) = plt.subplots(1, 2, figsize=(11.5, 4.5))
    styles = {
        (512, False): ("#2a9d8f", "o", "-", "512 Sparse"),
        (512, True): ("#2a9d8f", "s", "--", "512 Dense"),
        (1024, False): ("#e76f51", "o", "-", "1024 Sparse"),
        (1024, True): ("#e76f51", "s", "--", "1024 Dense"),
    }

    for grid in [512, 1024]:
        for dense in [False, True]:
            rows = sorted(
                [r for r in test1 if r["grid"] == grid and r["dense"] == dense],
                key=lambda r: r["targetCoverage"],
            )
            if not rows:
                continue
            xs = [r["targetCoverage"] * 100 for r in rows]
            ys = [r["summary"]["stages"]["compact"]["median"] + r["summary"]["stages"]["simulate"]["median"] for r in rows]
            color, marker, ls, lbl = styles[(grid, dense)]
            ax_ms.plot(xs, ys, color=color, marker=marker, linestyle=ls, linewidth=2, label=lbl)

        sparse_rows = {round(r["targetCoverage"] * 100): r for r in test1 if r["grid"] == grid and not r["dense"]}
        dense_rows = {round(r["targetCoverage"] * 100): r for r in test1 if r["grid"] == grid and r["dense"]}
        common = sorted(set(sparse_rows) & set(dense_rows))
        if common:
            xs = [sparse_rows[k]["summary"]["activeFraction"] * 100 for k in common]
            speedups = []
            for k in common:
                sp = sparse_rows[k]["summary"]["stages"]["compact"]["median"] + sparse_rows[k]["summary"]["stages"]["simulate"]["median"]
                dn = dense_rows[k]["summary"]["stages"]["compact"]["median"] + dense_rows[k]["summary"]["stages"]["simulate"]["median"]
                speedups.append(dn / sp if sp > 0 else 0)
            color = "#2a9d8f" if grid == 512 else "#e76f51"
            ax_sp.plot(xs, speedups, color=color, marker="o", linewidth=2, label=f"{grid}×{grid}×8")

    ax_ms.set_xlabel("Target Wet Coverage (%)")
    ax_ms.set_ylabel("Simulation GPU Time: Compact + Simulate (ms)")
    ax_ms.set_title("Wet-Tile Scaling: Sparse vs. Dense")
    ax_ms.legend(frameon=True, fontsize=8.5)

    ax_sp.axhline(1.0, color="#6c757d", linestyle=":", linewidth=1.3, label="1.0× Break-Even")
    ax_sp.set_xlabel("Actual Active Tiles (%)")
    ax_sp.set_ylabel("Simulation Speedup (Dense / Sparse)")
    ax_sp.set_title("Wet-Tile Compaction Speedup")
    ax_sp.legend(frameon=True, fontsize=8.5)

    fig.tight_layout()
    fig.savefig(out_path)
    plt.close(fig)


def plot_figure3_session_lifecycle(test3, out_path: Path):
    sp_frames = test3["sparse"]["frames"]
    dn_frames = test3["dense"]["frames"]
    t = [f["timeSec"] for f in sp_frames]
    sp_ms = [f["totalGpuMs"] for f in sp_frames]
    dn_ms = [f["totalGpuMs"] for f in dn_frames]
    active_pct = [(f["activeTiles"] / f["tileCount"]) * 100 for f in sp_frames]

    fig, ax1 = plt.subplots(figsize=(10.5, 4.6))
    ax1.plot(t, dn_ms, color="#d62828", linewidth=1.8, alpha=0.85, label="Dense (Wet-Tile Disabled)")
    ax1.plot(t, sp_ms, color="#0077b6", linewidth=2.0, label="Sparse (Wet-Tile Enabled)")
    ax1.fill_between(t, sp_ms, dn_ms, where=[d > s for s, d in zip(sp_ms, dn_ms)], color="#90e0ef", alpha=0.32, label="GPU Time Saved")
    ax1.axhline(16.67, color="#6c757d", linestyle="--", linewidth=1.1, label="60 FPS Budget (16.67 ms)")

    # Phase markers: 0-2s draw, 2-4s spread/drip, 4-6s dry
    ax1.axvline(2.0, color="#adb5bd", linestyle=":", linewidth=1)
    ax1.axvline(4.0, color="#adb5bd", linestyle=":", linewidth=1)
    ymax = max(max(dn_ms), max(sp_ms)) * 1.18
    ax1.set_ylim(0, ymax)
    ax1.text(1.0, ymax * 0.93, "Drawing (512 Bristles)", ha="center", fontsize=8.5, color="#495057")
    ax1.text(3.0, ymax * 0.93, "Spreading & Drips", ha="center", fontsize=8.5, color="#495057")
    ax1.text(5.0, ymax * 0.93, "Drying", ha="center", fontsize=8.5, color="#495057")

    ax1.set_xlabel("Simulated Time (seconds)")
    ax1.set_ylabel("Total GPU Frame Time (ms)")
    saved_ms = test3["gpuTimeSavedMs"]
    saved_pct = test3["gpuTimeSavedPct"]
    ax1.set_title(f"6-Second Calligraphy Lifecycle ({test3['grid']}×{test3['grid']}×8) — {saved_pct:.1f}% GPU Time Saved ({saved_ms:.0f} ms)")

    ax2 = ax1.twinx()
    ax2.spines["right"].set_visible(True)
    ax2.plot(t, active_pct, color="#2a9d8f", linestyle="--", linewidth=1.4, alpha=0.85, label="Active Wet Tiles (%)")
    ax2.set_ylabel("Active Wet Tiles (%)", color="#2a9d8f")
    ax2.set_ylim(0, max(max(active_pct) * 1.25, 10))
    ax2.grid(False)

    h1, l1 = ax1.get_legend_handles_labels()
    h2, l2 = ax2.get_legend_handles_labels()
    ax1.legend(h1 + h2, l1 + l2, loc="upper right", frameon=True, fontsize=8)

    fig.tight_layout()
    fig.savefig(out_path)
    plt.close(fig)


def write_markdown_summary(data, out_path: Path, peak_bw_gbs: float):
    lines = ["# GPU Performance Analysis Summary", ""]
    lines.append(f"- **Date**: {data.get('date', 'N/A')}")
    lines.append(f"- **Commit**: `{data.get('commit', 'N/A')}`")
    lines.append(f"- **Browser**: {data.get('browser', 'N/A')}")
    if data.get("nvidiaSmiBefore"):
        lines.append(f"- **GPU (`nvidia-smi`)**: `{data['nvidiaSmiBefore']}`")
    lines.append("")

    if "test2" in data:
        lines.append("## Test 2: Per-Stage GPU Pipeline Breakdown (Median / p95 ms)")
        lines.append("")
        lines.append("| Scenario | Active Tiles | Bristle | Deposit | Compact | Simulate | Render | Total GPU (p50 / p95) | Sim BW (GB/s, % peak) |")
        lines.append("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
        for c in data["test2"]:
            s = c["summary"]["stages"]
            tot = c["summary"]["totalGpu"]
            bw = c["summary"]["effectiveBandwidthGBs"]
            bw_pct = (bw / peak_bw_gbs * 100) if peak_bw_gbs > 0 else 0
            lines.append(
                f"| {c['label']} | {c['summary']['activeFraction']*100:.1f}% | "
                f"{s['bristle']['median']:.3f} | {s['deposit']['median']:.3f} | {s['compact']['median']:.3f} | "
                f"{s['simulate']['median']:.3f} | {s['render']['median']:.3f} | "
                f"**{tot['median']:.3f} / {tot['p95']:.3f}** | {bw:.1f} ({bw_pct:.1f}%) |"
            )
        lines.append("")

    if "test1" in data:
        lines.append("## Test 1: Wet-Tile Scaling (Sparse vs. Dense)")
        lines.append("")
        lines.append("| Grid | Target Wet | Actual Wet | Sparse Sim (ms) | Dense Sim (ms) | Compact (ms) | Sim Speedup | Frame Speedup |")
        lines.append("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
        for grid in [512, 1024]:
            sp_map = {round(r["targetCoverage"] * 100): r for r in data["test1"] if r["grid"] == grid and not r["dense"]}
            dn_map = {round(r["targetCoverage"] * 100): r for r in data["test1"] if r["grid"] == grid and r["dense"]}
            for k in sorted(set(sp_map) & set(dn_map)):
                sp, dn = sp_map[k], dn_map[k]
                sp_cmp = sp["summary"]["stages"]["compact"]["median"]
                sp_sim = sp_cmp + sp["summary"]["stages"]["simulate"]["median"]
                dn_sim = dn["summary"]["stages"]["compact"]["median"] + dn["summary"]["stages"]["simulate"]["median"]
                sp_tot = sp["summary"]["totalGpu"]["median"]
                dn_tot = dn["summary"]["totalGpu"]["median"]
                sim_speedup = dn_sim / sp_sim if sp_sim > 0 else 0
                frm_speedup = dn_tot / sp_tot if sp_tot > 0 else 0
                lines.append(
                    f"| {grid}×{grid}×8 | {k}% | {sp['summary']['activeFraction']*100:.1f}% | "
                    f"{sp_sim:.3f} | {dn_sim:.3f} | {sp_cmp:.3f} | **{sim_speedup:.2f}×** | **{frm_speedup:.2f}×** |"
                )
        lines.append("")

    if "test3" in data:
        t3 = data["test3"]
        lines.append(f"## Test 3: 6-Second Calligraphy Lifecycle ({t3['grid']}×{t3['grid']}×8)")
        lines.append("")
        lines.append(f"- **Sparse cumulative GPU time**: {t3['sparse']['cumulativeGpuMs']:.1f} ms (median {t3['sparse']['totalGpuSummary']['median']:.3f} ms/frame)")
        lines.append(f"- **Dense cumulative GPU time**: {t3['dense']['cumulativeGpuMs']:.1f} ms (median {t3['dense']['totalGpuSummary']['median']:.3f} ms/frame)")
        lines.append(f"- **Total GPU time saved**: **{t3['gpuTimeSavedMs']:.1f} ms ({t3['gpuTimeSavedPct']:.1f}%)**")
        lines.append(f"- **Peak → End active tiles (Sparse)**: {t3['sparse']['peakActivePct']:.1f}% → {t3['sparse']['endActivePct']:.1f}%")
        lines.append(f"- **Sparse vs. Dense final pigment relative diff**: `{t3['pigmentRelDiff']:.2e}`")
        lines.append("")

    out_path.write_text("\n".join(lines), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description="Plot WebGPU Calligraphy GPU performance results.")
    parser.add_argument("--input", required=True, help="Path to gpu-profile.json")
    parser.add_argument("--out-dir", required=True, help="Output directory for PNG charts and summary Markdown")
    parser.add_argument("--peak-bw", type=float, default=768.0, help="GPU peak DRAM bandwidth in GB/s (default: 768 for RTX A6000)")
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    data = json.loads(Path(args.input).read_text(encoding="utf-8"))

    setup_style()
    if "test2" in data and data["test2"]:
        plot_figure1_stage_breakdown(data["test2"], out_dir / "figure1_stage_breakdown.png")
    if "test1" in data and data["test1"]:
        plot_figure2_wet_tile_scaling(data["test1"], out_dir / "figure2_wet_tile_scaling.png")
    if "test3" in data and data["test3"]:
        plot_figure3_session_lifecycle(data["test3"], out_dir / "figure3_session_lifecycle.png")

    write_markdown_summary(data, out_dir / "GPU_Performance_Summary.md", args.peak_bw)
    print(f"Generated charts and summary in {out_dir}")


if __name__ == "__main__":
    main()
