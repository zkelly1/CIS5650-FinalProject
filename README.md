# WebGPU Calligraphy

**University of Pennsylvania, CIS 5650 · GPU Programming and Architecture · Final Project**

[Zachary Kelly](https://github.com/zkelly1) · [Shan Shan Wu](https://github.com/popi-x) · [Darrel Dsouza](https://github.com/darreld081)

![A landscape painted in the application, from the first wash to a rotating view of the finished sheet](media/landscape-drawing.gif)

## Overview

We built a WebGPU calligraphy editor that lets you draw on either side of a sheet of paper. The landscape above uses the same brushes and paper simulation as the editor. After a stroke, water keeps spreading and carries some of the pigment with it. You can rotate the finished drawing to see where the ink reached the back.

The editor runs in TypeScript. The WGSL shaders handle brush contact, move water and pigment through the sheet, and render the paper. Our default grid is 512 × 512 with eight layers through the thickness. Each simulation step reads from one GPU buffer and writes to the other.

## Build and run

From the repository root, run the following with Node.js 22.12 or newer and pnpm installed.

```sh
pnpm install
pnpm dev
```

Open the localhost URL in a WebGPU-capable browser. Drag to draw, Shift-drag or right-drag to rotate, scroll to zoom, and press **R** with the canvas focused to reset the view. Run `pnpm build` for the type-checked production build.

## Brushes and paper contact

The round brush lays down a continuous stroke. The bristle brush deposits ink along individual strands. The difference is easiest to see with a dry brush on origami paper. The bristles catch the raised folds and leave gaps in the valleys. Crumpled paper and cardboard each use their own height map for the same contact test.

The five brush presets change the radius, water load and drying settings. **Soft Wash** gives a wide stroke for a background. **Fine Detail** uses a smaller radius for lettering.

![Bristle strokes on different paper surfaces](media/bristle-paper-demo.gif)

## Color mixing

Where the cyan and yellow strokes cross in the demo, the paper looks green. Cyan absorbs red light and yellow absorbs blue, so green still comes through. We store the absorption for each RGB channel alongside the pigment. It moves with the wet ink and stays in place once the pigment settles. Drawing over the same spot adds more absorption and darkens the stroke.

![Cyan, magenta and yellow washes overlap on the sheet](media/color-mixing-demo.gif)

## Seepage and surface drips

We drew the same waves on three sheets and let the simulation run for four seconds. At 0.06 mm, **10.39%** of the pigment reached the back layer. At 0.15 mm that dropped to **4.27%**, and at 0.60 mm the back was still blank. When the sheet rotates in the GIF, the back shows the pigment in that outer layer. Changing the thickness clears the drawing. [Seepage measurements](performance/seepage-results.json)

![Identical strokes on three paper thicknesses, followed by a rotation to inspect the reverse face](media/paper-seepage-demo.gif)

For the drip below, we held a wet brush in one spot. Once the water built up past the drip threshold, it ran down the sheet and pulled some blue pigment with it. To try it in the editor, select **Flowing Ink** and set drip speed to **0.8**.

![A blue deposit grows and runs down the paper after the brush lifts](media/surface-drips.gif)

## Wet-tile simulation

Each tile covers 8 × 8 cells on the surface and extends through all eight layers. A stroke marks the tiles it touches. Before each substep the GPU compacts the flags into a list and issues an indirect dispatch for those tiles. When water reaches a tile edge, the neighboring tile gets added so the stroke can keep spreading.

The orange overlay below shows which tiles will run next. As the stroke dries, the orange disappears but the ink stays on the page.

![The orange overlay follows wet ink and disappears as the sheet dries](media/wet-tiles-demo.gif)

## Undo, replay and session files

Undo restores the paper to the step before the last action. This matters for wet ink. If you wait for a stroke to spread before adding a second stroke, undoing the second one keeps the spread from that wait. We record the brush samples, material changes and simulation steps needed to replay the drawing.

You can scrub through a session or replay it at 0.25× to 4× speed. Drawing from an earlier point replaces the strokes that followed it. Export saves the history and current position in an `.ink.gz` file. In the demo we clear the paper, then import the file to get the drawing back.

![A drawing is exported, the paper is cleared, and the saved session restores its strokes](media/session-save.gif)

## Project development timeline

| Dates in 2026 | Branch or stage | What we built |
| --- | --- | --- |
| Oct 28 | Project scaffold | Defined the ink and paper model, milestones and evaluation plan in the [pitch](admin/WebGPU_Calligraphy_Pitch.md). |
| Nov 9–14 | Milestone 1 | Got a single stroke drawing, spreading and drying on the GPU. Added fiber roughness, camera controls and the first timing baseline. [Milestone 1 slides](admin/milestones/Milestone_1_Presentation.pptx) |
| Nov 14–19 | `milestone-2` | Added RGB absorption, eight-layer seepage, brush presets, bristles and textured paper. Recorded the landscape and multilingual demos and timed the eight-layer simulation. [Milestone 2 slides](admin/milestones/Milestone_2_Presentation.pptx) |
| Nov 29–30 | `milestone-3` | Added branching history, session files, playback and surface drips. Fixed cardboard loading and reconstructed the origami contact map. [Milestone 3 slides](admin/milestones/Milestone_3_Presentation.pptx) |
| Dec 5–6 | `main` | Merged Milestone 3 and updated the drawing controls. Added wet tiles and ran the same strokes through both the wet-tile and full-grid versions. [Final presentation](https://docs.google.com/presentation/d/1CcPdiDnqX4Hq_KKHVkAFq-ofU2TXGb27LT9cU6T41NI/edit?usp=drivesdk) |

## Performance evaluation

### Wet tiles vs. the full grid

We tested two cases on an NVIDIA GeForce RTX 3070 in headless Chrome 158. One dot leaves most of the sheet dry. The other case has 32 horizontal strokes across the sheet. For each case we ran the same input twice on the 512 × 512 × 8 grid at 0.15 mm, once with wet tiles enabled and once with every tile active.

The table gives the median and 95th percentile over 120 updates after 30 warmups. The GPU timestamps include tile compaction and ink transport. We also compared the final simulation buffers. Their hashes matched for both inputs. [Raw samples and settings](performance/final-tiles.json)

| Workload | Wet tiles, median / p95 | All tiles, median / p95 |
| --- | ---: | ---: |
| One dot | 0.036 / 0.043 ms | 2.021 / 2.103 ms |
| 32 horizontal strokes | 2.029 / 2.117 ms | 2.008 / 2.089 ms |

With one dot, skipping the dry tiles brought the median update down from 2.021 ms to 0.036 ms, about **56× faster**. With 32 strokes, there was little dry paper to skip. Updating every tile was actually 0.021 ms faster in that run. A displayed frame also includes brush deposition and rendering, which we timed separately in the milestone benchmarks.

### Grid size and paper depth

| Historical workload | Grid | State buffers | Median GPU update |
| --- | --- | ---: | ---: |
| Milestone 1, wet scalar simulation | 1024 × 1024 × 1 | 32 MiB | 0.148 ms |
| Milestone 2, default sheet | 512 × 512 × 8 | 192 MiB | 1.980 ms |
| Milestone 2, matched surface resolution | 1024 × 1024 × 8 | 768 MiB | 8.956 ms |

The two Milestone 2 runs use the same eight layers. Going from 512 to 1024 cells per side took four times the buffer memory and about 4.5× as long per update. The Milestone 1 number is our original single-layer baseline. By Milestone 2 we had also added RGB absorption and stability substeps, and Chrome had changed versions. [Milestone 1 baseline](performance/Milestone1_Baseline.md) · [Milestone 2 default grid](performance/Milestone2_Benchmarks.md) · [Milestone 2 matched resolution](performance/Milestone2_Benchmarks_1024.md)

### Reproducing the checks

Start Vite with `pnpm dev --port 5181`. With Google Chrome installed, run these checks in a second PowerShell window.

```powershell
$env:TEST_URL = 'http://127.0.0.1:5181'
pnpm test:tiles
node tests/validate-drip.mjs
node tests/validate-history.mjs
```

The tile test compares the wet-tile and full-grid buffers at tile boundaries and after the paper dries. The drip test checks how far wet ink travels. The history test checks undo, replay and importing a saved session.

### References

- [Beer–Lambert law](https://goldbook.iupac.org/terms/view/B00626) and [sRGB conversion](https://www.w3.org/TR/css-color-4/#color-conversion-code) underlie the transparent-ink color model.
- [Curtis et al., Computer-Generated Watercolor](https://grail.cs.washington.edu/wp-content/uploads/2015/08/curtis-1997-cgw.pdf) informed the separation of mobile and deposited pigment.
- [Oliver et al., A diffusion approach for modelling penetration of aqueous liquids into paper](https://doi.org/10.1016/0927-7757(94)80120-7) provides context for the depth model. Our diffusion coefficient and material controls are artistic parameters.
