# Image fixtures

One small image of each type the image library accepts, made once with `sharp` 0.34.4 outside the
repository (it is not a dependency): a two-color picture, so each one decodes to a real image.

| File | Type | Size | Chunk or box read for the size |
|---|---|---|---|
| `image.png` | PNG | 5×3 | `IHDR` |
| `image.jpg` | JPEG | 5×3 | `SOF0` |
| `image.gif` | GIF | 5×3 | logical screen |
| `image.webp` | WebP, lossy | 5×3 | `VP8 ` |
| `image-lossless.webp` | WebP, lossless | 5×3 | `VP8L` |
| `image-alpha.webp` | WebP, with alpha | 7×4 | `VP8X` |
| `image.avif` | AVIF | 5×3 | `meta` › `iprp` › `ipco` › `ispe` |
| `photo.png` | PNG | 64×48 | `IHDR`; served by the smoke test's HTTP endpoint |
