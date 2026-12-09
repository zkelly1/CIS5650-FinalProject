# CIS5650 Final Project WebGPU Calligraphy

[Launch WebGPU Calligraphy](https://zkelly1.github.io/CIS5650-FinalProject/) in a browser with WebGPU support.

**University of Pennsylvania, CIS 5650 GPU Programming and Architecture · Final Project**

*Authors: [Zachary Kelly](https://github.com/zkelly1), [Shanshan Wu](https://github.com/popi-x), and [Darrel Dsouza](https://github.com/darreld081)*

![Brush strokes build a mountain lake and the project title. The sheet turns, and thank-you messages in English, Chinese running script, and Russian cursive are drawn above the clone command.](media/gifs/github-welcome.webp)

[Overview](#overview) · [Repository overview](#repository-overview) · [Features](#features) · [Performance](#performance-evaluation) · [Usage](#usage)

## Overview

WebGPU Calligraphy is a browser-based drawing and painting editor, allowing the user to interactively paint on a variety of canvases with a large array of tunable parameters manipulating how ink spreads onto the page. Changing the water load, ink color, and paper thickness lets the user control how a stroke looks when it first touches the page and how it changes as it dries. A wet brush leaves ink that spreads through the paper fibers, mixes with nearby colors, and can seep through to the other side. A dry bristle brush picks up the texture of the paper, leaving gaps where the brush passes over a fold. Both sides of the sheet can be painted, and the drawing can be saved and replayed from the first stroke.

The editor and simulation both run in the browser. We used TypeScript for the canvas, brush and paper controls, undo history, and session playback. TypeScript also schedules the GPU work through WebGPU. Our WGSL compute shaders handle brush contact and move water and pigment through a 512 × 512 grid with eight layers of paper. They update only the wet regions and the neighboring cells the ink can reach. A render shader combines the pigment on the visible face with the paper’s color and surface texture.

### Repository overview

| Location | What to look for |
| --- | --- |
| [Main editor](src/main.ts) | Device setup, drawing input and the frame loop |
| [Brushes](src/brushes/) | Brush presets and the bristle update, deposit and resolve passes |
| [Simulation](src/simulation/) | Ink state, RGB absorption, wet-tile compaction and transport through the sheet |
| [Paper rendering](src/paper/) | Camera coordinates, material loading, texture mipmaps and the paper shader |
| [Paper textures](src/paperTextures/) | Diffuse, normal and displacement maps grouped by sheet |
| [UI](src/ui/) | Color picker and bristle controls |
| [Drawing history and playback](src/session-history.ts) | Undo, replay and session import/export |
| [Performance](performance/) | Benchmark settings, measurements and raw captures |
| [Media](media/) | Still images, animated demos and the welcome drawing’s replay file |
| [Project materials](admin/) | Original pitch, milestone presentations, and the [final presentation (.pptx)](admin/Final_Presentation.pptx) |

## Features

### Ink

#### Spreading and drying

A moving brush leaves a continuous stroke of water and pigment. Water carries loose pigment into the surrounding paper fibers, softening the edges even after the brush lifts. As the paper dries and the pigment settles, the edges stop spreading.

**Diffusion** controls how quickly water spreads, **Drying** controls how quickly the paper loses water, and **Settling** controls how quickly pigment binds to the fibers. With faster settling, more color stays along the original brush path.

![A continuous ink stroke spreading and drying in the editor](media/gifs/ink-stroke.webp)

#### Color mixing and layering

We store absorption in three color channels and move it with the wet pigment. When wet strokes overlap, water carries their pigments together. Each pigment absorbs some of the red, green, and blue light reflected by the paper. The mix takes its color from how much of each pigment reaches the overlap, so a dense stroke has a stronger influence than a light wash.

Once pigment settles, it stays in the fibers. A second pass with the same ink builds up pigment and darkens the stroke. A different ink laid over the first absorbs a different balance of light, changing the hue while the underlying stroke still shows through.

![Cyan, magenta and yellow washes overlap on the sheet](media/gifs/color-mixing-demo.webp)

#### Surface drips

A wet stroke can bleed outward through the fibers or run down the surface of the sheet. A drip starts when a patch of paper holds more surface water than its fibers can retain. Gravity pulls the excess downward, carrying pigment that is still suspended in the water. Small variations in the height of the paper bend the path of the drip, and pigment that settles along the way leaves a streak as the paper dries.

**Water load** controls how much water the brush adds with each pass. Going back over a wet mark can build up enough water to start a drip. **Gravity / Drips** controls how quickly that pooled water runs down the sheet.

![Wet ink pooling and running down the surface of the paper](media/gifs/surface-drips.webp)

### Brushes

#### Brush presets

A brush preset sets the width of a stroke, how much water it deposits, and how quickly the mark dries. A broad, wet brush covers an area with a wash. A narrow brush with less water keeps edges sharper for details and lettering. The settings can be adjusted individually after choosing a preset.

| Preset | Radius | Where we use it |
| --- | ---: | --- |
| Round Brush | 8 | A starting point for everyday strokes |
| Soft Wash | 18 | Broad, wet areas such as the landscape background |
| Fine Detail | 2 | Narrow branches and lettering |
| Dry Ink | 4 | Broken marks that pick up the paper texture |
| Flowing Ink | 10 | Wet edges, feathering and surface drips |

![A landscape painted in stages with different brush presets](media/gifs/landscape-drawing.webp)

#### Bristle contact and ink depletion

The round brush lays down a continuous mark. With the bristle tip enabled, each hair carries its own ink. Increasing pressure spreads the hairs apart, while increasing depletion makes a long stroke break into finer lines as the hairs run dry. Lifting the brush refills the tip for the next stroke. [Bristle count comparison](media/images/bristle-counts.png) · [Ink depletion comparison](media/images/bristle-depletion.png)

![Bristle strokes breaking up as the brush moves across textured paper](media/gifs/bristle-paper-demo.webp)

### Paper

#### Paper texture and roughness

Paper texture affects both where the brush makes contact and where wet ink travels. A dry brush catches raised fibers and leaves gaps in the valleys. With a wetter brush, local differences in spreading and absorption give the edge of a stroke an uneven outline. The same brush settings produce different marks on plain paper, crumpled paper, origami, and cardboard.

![Close-up of the edge of a stroke on rough paper](media/gifs/ink-line-with-paper-rougness-closeup.webp)

Each textured paper has three maps. The diffuse map supplies its base color, the normal map catches the light as you rotate it, and the displacement map tells the brush where the surface is raised. We scale displacement values between the 2nd and 98th brightness percentiles to the full fiber range so a low-contrast scan can still produce distinct marks.

#### Thickness and seepage

Water can carry pigment through the thickness of the sheet as well as along its surface. The simulation divides every sheet into eight layers. On thinner paper, those layers sit closer together, so ink can reach the reverse face sooner. On thicker paper, more pigment settles before it gets that far. Changing the thickness starts a fresh sheet.

After four seconds, **10.38%** of the pigment from the same wave pattern had reached the back layer of a 0.06 mm sheet, compared with **4.24%** at 0.15 mm and **less than 0.01%** at 0.60 mm.

![Identical strokes on three paper thicknesses, followed by a rotation to inspect the reverse face](media/gifs/paper-seepage-demo.webp)

| 0.06 mm · 10.38% on the back | 0.15 mm · 4.24% | 0.60 mm · <0.01% |
| --- | --- | --- |
| ![Thin sheet with visible ink on the back](media/images/seepage-back-0.06.png) | ![Medium sheet with lighter marks](media/images/seepage-back-0.15.png) | ![Thick sheet with a blank reverse](media/images/seepage-back-0.6.png) |

#### Drawing on both sides

Each face shows the pigment in its outermost layer. Turning the sheet over reveals whatever has soaked through, and drawing on that face deposits fresh ink there directly. A thin sheet lets a mark show on both sides. A thicker sheet makes it easier to draw a different image on each face. Shift-drag to rotate between them.

| Painted face | Reverse face |
| --- | --- |
| ![Landscape painted on the front of the sheet](media/images/landscape-final.png) | ![Ink visible on the reverse of the landscape](media/images/landscape-reverse.png) |

[Watch the two-sided drawing replay](media/gifs/github-welcome.webp)

### Undo, redo, and replay

The editor records brush input, changes to the brush and paper, and the simulation steps between edits. **Undo** moves back to the start of the last action. **Redo** reapplies the recorded action and its timing. If a wet stroke had already spread before you drew the next one, undoing that second stroke brings back the first one at the same stage of drying.

![Undo removes the amber stroke, redo restores it, and drawing green after undo creates a new branch.](media/gifs/branching-history.webp)

The white ring marks the current state. At **S3** the paper holds cyan, magenta, and amber strokes. Undo returns to **S2**, and redo restores the amber stroke. If you draw green at **S2**, the new **S3′** replaces the amber stroke in the recorded future.

Drag the timeline to inspect any point in the drawing, or press **Play** to watch it at 0.25× to 4× speed. Drawing from an earlier point replaces the later actions with the new strokes.

### Import and export

**Export session** saves the initial settings, recorded inputs, simulation steps, and current timeline position in a compressed `.ink.gz` file. **Import session** restores that drawing at the saved position, so you can keep painting or replay it from the beginning.

![Exporting a session, clearing the sheet, and importing the drawing again](media/gifs/session-save.webp)

## Performance evaluation

### Wet-tile simulation

A small brush outline leaves most of the sheet dry. We divide the sheet into 8 × 8-cell tiles that extend through all eight layers. The GPU updates only the tiles touched by wet ink. When ink reaches the edge of a tile, the GPU also updates the tile next to it so the ink can keep spreading.

Add `?tiles` to the editor URL and draw a short stroke. Orange marks the tiles scheduled for the next update. When a tile dries, the overlay disappears and the settled ink stays on the page.

![The orange overlay follows wet ink and disappears as the sheet dries](media/gifs/wet-tiles-demo.webp)

*Orange tiles contain moving ink or border a wet edge. The dark stroke remains visible after its tiles go idle.* [Annotated GPU pass diagram](media/images/tile-flowchart.png)

### Wet tiles vs. the full grid

We kept drawing with the round brush on two sheets. The first started with a small oval outline. The second started with a wash of 32 horizontal strokes spanning 94% of the sheet width. Each frame added a moving brush segment, advanced the simulation, and rendered the sheet. We ran both workloads with wet tiles enabled and with all tiles active. The final simulation buffers matched for each workload.

We measured GPU time per drawing frame on an NVIDIA GeForce RTX 3070 in headless Chrome 158.0.8127.108, using a 512 × 512 × 8 sheet at 0.15 mm. The system ran Windows 11 Pro on an AMD Ryzen 7 3700X with 32 GiB of RAM. Each case used 30 warmup frames followed by 120 timed frames. [Raw samples and settings](performance/final-drawing-frames.json)

![Median GPU drawing-frame time for a small outline and a 32-stroke wash](media/images/wet-tile-timings.png)

| Workload | Wet tiles, median / p95 | All tiles, median / p95 |
| --- | ---: | ---: |
| Small outline | 0.33 / 0.39 ms | 2.10 / 2.36 ms |
| 32-stroke wash | 2.10 / 2.36 ms | 2.03 / 2.36 ms |

Skipping dry tiles cut median frame time from 2.10 ms to 0.33 ms on the small outline, a **6.4× speedup**. The wash left little dry paper to skip. Both modes took about 2 ms per frame, with all tiles slightly faster in that run.

### Grid size and paper depth

| Benchmark | Grid | State buffers | Median GPU update |
| --- | --- | ---: | ---: |
| Milestone 1, wet scalar simulation | 1024 × 1024 × 1 | 32 MiB | 0.148 ms |
| Milestone 2, default sheet | 512 × 512 × 8 | 192 MiB | 1.980 ms |
| Milestone 2, matched surface resolution | 1024 × 1024 × 8 | 768 MiB | 8.956 ms |

## References

- The welcome drawing uses the [GitHub mark distributed by Simple Icons](https://simpleicons.org/?q=github).
- [Beer–Lambert law](https://goldbook.iupac.org/terms/view/B00626) and [sRGB conversion](https://www.w3.org/TR/css-color-4/#color-conversion-code) underlie the transparent-ink color model.
- [Curtis et al., Computer-Generated Watercolor](https://grail.cs.washington.edu/wp-content/uploads/2015/08/curtis-1997-cgw.pdf) informed the separation of mobile and deposited pigment.
- [Oliver et al., A diffusion approach for modelling penetration of aqueous liquids into paper](https://doi.org/10.1016/0927-7757(94)80120-7) provides context for the depth model. Our diffusion coefficient and material controls are artistic parameters.

## Usage

Download and extract the source ZIP, or use the GitHub CLI command in the drawing. With Node.js 22.12 or newer and pnpm installed, open the project directory and run the following commands.

```sh
pnpm install
pnpm dev
```

Open the localhost URL printed by Vite in a WebGPU-capable browser. For a production build, run `pnpm build` and then `pnpm preview` to serve the result locally.

| Input | Action |
| --- | --- |
| Drag on the sheet | Paint on the face pointing toward you |
| Shift-drag or right-drag | Rotate the sheet to inspect the stroke or paint on the reverse |
| Scroll | Zoom in or out |
| Arrow keys / R, with the canvas focused | Rotate in small increments / reset the view |
| Ctrl/Cmd+Z / Ctrl/Cmd+Shift+Z | Undo / redo |

To replay the welcome drawing, open the file with **Import session**, then press **Play**. [Welcome drawing (.ink.gz)](media/github-welcome.ink.gz)
