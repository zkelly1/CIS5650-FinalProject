"""Rebuild origami's contact-height asset from its supplied tangent normals.

Run with Python + numpy, scipy, Pillow. Solve the least-squares gradient
integration problem with free (Neumann) boundaries, rather than treating
brightness or the normal's blue channel as surface height.
"""
from pathlib import Path
import numpy as np
from PIL import Image
from scipy.fft import dctn, idctn

folder = Path(__file__).resolve().parents[1] / 'paper' / 'origami'
normal = np.asarray(Image.open(folder / 'paper-7-origami-NORM.png'), dtype=np.float64) / 127.5 - 1
# Image rows point down, but these normal maps use +Y up.
gx = -normal[..., 0] / np.maximum(normal[..., 2], .05)
gy = normal[..., 1] / np.maximum(normal[..., 2], .05)
# Remove the quantization-induced overall tilt; the sheet's plane is flat.
gx -= gx.mean()
gy -= gy.mean()
dx = .5 * (gx[:, :-1] + gx[:, 1:])
dy = .5 * (gy[:-1, :] + gy[1:, :])
rhs = np.zeros_like(gx)
rhs[:, :-1] -= dx
rhs[:, 1:] += dx
rhs[:-1, :] -= dy
rhs[1:, :] += dy
h, w = rhs.shape
eigenvalues = (2 - 2 * np.cos(np.pi * np.arange(h) / h))[:, None] + (2 - 2 * np.cos(np.pi * np.arange(w) / w))[None, :]
eigenvalues[0, 0] = 1
coefficients = dctn(rhs, type=2, norm='ortho') / eigenvalues
coefficients[0, 0] = 0
height = idctn(coefficients, type=2, norm='ortho')
# Runtime normalizes contact height using percentiles. Keep the full range here.
pixels = np.rint((height - height.min()) / np.ptp(height) * 255).astype(np.uint8)
Image.fromarray(pixels).save(folder / 'paper-7-origami-DISP.png')
print('Reconstructed origami height; gradient correlations:',
      np.corrcoef(np.diff(height, axis=1).ravel(), dx.ravel())[0, 1],
      np.corrcoef(np.diff(height, axis=0).ravel(), dy.ravel())[0, 1])
