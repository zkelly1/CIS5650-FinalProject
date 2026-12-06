# WebGPU Calligraphy

**University of Pennsylvania, CIS 5650 · GPU Programming and Architecture · Final Project**

[Zachary Kelly](https://github.com/zkelly1) · [Shan Shan Wu](https://github.com/popi-x) · [Darrel Dsouza](https://github.com/darreld081)

![A landscape painted in the application, from the first wash to a rotating view of the finished sheet](media/landscape-drawing.gif)

## Overview

WebGPU Calligraphy lets you paint both faces of a sheet of paper and watch the ink move after you lift the brush. A wet wash spreads across fibers and seeps through the sheet. A dry bristle brush leaves gaps along folds. Turn the paper over to see how much pigment made it through before it settled.

We built the editor in TypeScript and the brush, ink transport and paper renderer in WGSL. The default sheet has 512 × 512 cells across eight depth layers. Two GPU buffers alternate between the current state and the next, so neighboring cells read the same state during a simulation step.

## Build and run

With Node.js 22.12+ and pnpm installed, run:

```sh
pnpm install
pnpm dev
```

Open the localhost URL in a WebGPU-capable browser. Drag to draw, Shift-drag or right-drag to rotate, scroll to zoom, and press **R** with the canvas focused to reset the view. Run `pnpm build` for the type-checked production build.

## Brushes and paper contact

Choose a round brush for a continuous mark or a bristle brush for individual strands. The five style presets set the radius, water load and drying behavior. Try **Soft Wash** for a broad background, then switch to **Fine Detail** for lettering. On crumpled paper, origami and cardboard, increasing dryness picks out the raised parts of the surface.

![Bristle strokes on different paper surfaces](media/bristle-paper-demo.gif)

## Color mixing

Each deposit adds three channels of optical absorption. Water carries those channels with the mobile pigment. When pigment settles, its color stays in the paper. In the overlap below, cyan absorbs red light and yellow absorbs blue, leaving green. Repeated passes deepen the mark.

![Cyan, magenta and yellow washes overlap on the sheet](media/color-mixing-demo.gif)

## Seepage and surface drips

The back face displays pigment in the last simulation layer. We drew identical waves on three sheets and advanced each by four simulated seconds. The back held **10.39%** of the pigment at 0.06 mm, **4.27%** at 0.15 mm and **0%** at 0.60 mm. Changing thickness starts a fresh sheet. [Seepage measurements](performance/seepage-results.json)

![Identical strokes on three paper thicknesses, followed by a rotation to inspect the reverse face](media/paper-seepage-demo.gif)

Drips move excess surface water and pigment toward the bottom of the hanging sheet. The threshold sets how much water the paper can hold before a run starts. Try **Flowing Ink**, set drip speed to **0.8**, and hold the brush in one spot.

![A blue deposit grows and runs down the paper after the brush lifts](media/surface-drips.gif)

## Wet-tile simulation

The GPU divides the sheet into 8 × 8 columns spanning all eight layers. A brush deposit wakes the tiles it touches. Each substep compacts active flags into a list for an indirect dispatch. Wet boundaries wake neighboring tiles so ink can cross into them. Once a region dries, its settled marks stay visible and its tiles drop out of the update.

![The orange overlay follows wet ink and disappears as the sheet dries](media/wet-tiles-demo.gif)

## Undo, replay and session files

The editor records stroke samples, material changes and elapsed simulation steps. Undo can recover the state before a stroke or a clear, including how far the ink had spread. Draw from an earlier point to start a new history. The timeline replays at 0.25× to 4× speed. Export a compressed `.ink.gz` session to save a drawing and import it to continue at the saved position.

![A drawing is exported, the paper is cleared, and the saved session restores its strokes](media/session-save.gif)

## Project development timeline

| Dates in 2026 | Branch or stage | What we built |
| --- | --- | --- |
| Oct 28 | Project scaffold | Defined the ink and paper model, milestones and evaluation plan in the [pitch](admin/WebGPU_Calligraphy_Pitch.md). |
| Nov 9–14 | Milestone 1 | Built the first drawable sheet, GPU deposition, spreading, drying and settling. Added fiber roughness, camera controls and the first timing baseline. [Milestone 1 slides](admin/milestones/Milestone_1_Presentation.pptx) |
| Nov 14–19 | `milestone-2` | Added RGB absorption, eight-layer seepage, brush presets, bristles and textured paper. Recorded the landscape and multilingual demos and tested the cost of the larger state. [Milestone 2 slides](admin/milestones/Milestone_2_Presentation.pptx) |
| Nov 29–30 | `milestone-3` | Added branching history, session files, playback and surface drips. Fixed cardboard loading and reconstructed the origami contact map. [Milestone 3 slides](admin/milestones/Milestone_3_Presentation.pptx) |
| Dec 5–6 | `main` | Integrated Milestone 3, added wet-tile dispatch and its dense reference path, polished drawing controls and measured both paths on matching inputs. [Final presentation](https://docs.google.com/presentation/d/1CcPdiDnqX4Hq_KKHVkAFq-ofU2TXGb27LT9cU6T41NI/edit?usp=drivesdk) |

## Performance evaluation

### When do wet tiles help?

We timed one simulation update on an NVIDIA GeForce RTX 3070 in headless Chrome 158. Both paths ran the same 512 × 512 × 8 sheet at 0.15 mm. The dense reference sent every tile through the same dispatch pipeline. We warmed up for 30 updates and measured the next 120 with GPU timestamps, including compaction and transport. The two paths produced identical final state hashes for each workload. [Raw samples and settings](performance/final-tiles.json)

| Workload | Wet tiles, median / p95 | All tiles, median / p95 |
| --- | ---: | ---: |
| One dot | 0.036 / 0.043 ms | 2.021 / 2.103 ms |
| 32 horizontal strokes | 2.029 / 2.117 ms | 2.008 / 2.089 ms |

For one dot, the GPU update was about **56× faster** because most of the sheet stayed idle. With strokes covering the sheet, the median difference was only 0.021 ms and favored the dense path. These timings cover the simulation pass. Drawing, rendering and presentation add work to a displayed frame.

### What did color and depth cost?

| Historical workload | Grid | State buffers | Median GPU update |
| --- | --- | ---: | ---: |
| Milestone 1, wet scalar simulation | 1024 × 1024 × 1 | 32 MiB | 0.148 ms |
| Milestone 2, default sheet | 512 × 512 × 8 | 192 MiB | 1.980 ms |
| Milestone 2, matched surface resolution | 1024 × 1024 × 8 | 768 MiB | 8.956 ms |

At the same eight-layer depth, doubling both surface dimensions quadrupled state memory and raised median update time about 4.5×. Milestone 1 also differed in state layout, substeps and browser version. The reports document the hardware, workloads and timing boundaries. [Milestone 1 baseline](performance/Milestone1_Baseline.md) · [Milestone 2 default grid](performance/Milestone2_Benchmarks.md) · [Milestone 2 matched resolution](performance/Milestone2_Benchmarks_1024.md)

### Reproducing the checks

Start Vite with `pnpm dev --port 5181` and set `TEST_URL` to `http://127.0.0.1:5181` before running the browser checks with installed Google Chrome. Run `pnpm test:tiles` to compare the wet-tile and dense GPU buffers at boundaries and after drying. Run `node tests/validate-drip.mjs` for surface transport and `node tests/validate-history.mjs` for undo, replay and imported sessions.

### References

- [Beer–Lambert law](https://goldbook.iupac.org/terms/view/B00626) and [sRGB conversion](https://www.w3.org/TR/css-color-4/#color-conversion-code) underlie the transparent-ink color model.
- [Curtis et al., Computer-Generated Watercolor](https://grail.cs.washington.edu/wp-content/uploads/2015/08/curtis-1997-cgw.pdf) informed the separation of mobile and deposited pigment.
- [Oliver et al., A diffusion approach for modelling penetration of aqueous liquids into paper](https://doi.org/10.1016/0927-7757(94)80120-7) provides context for the depth model. Our diffusion coefficient and material controls are artistic parameters.
