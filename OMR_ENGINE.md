# Photo OMR Computer Vision Engine (`omr_service`)

## Pipeline Stages (`omr_service/omr_engine.py`)

1. **Multi-Format Decoding (`decode_input_bytes`)**:
   - Raster images (`JPG`, `JPEG`, `PNG`, `WebP`) via `cv2.imdecode`.
   - `PDF` files via PyMuPDF (`pymupdf`) rendered at 180 DPI.
   - Rejects empty or malformed byte streams with `ValueError` (`HTTP 400`).

2. **Fiducial Detection & 4-Point Homography (`align_and_warp_sheet`)**:
   - Locates 4 concentric square bullseye markers (`FIDUCIAL_CENTERS`) via `cv2.findContours(..., RETR_TREE)` by verifying parent -> child -> grandchild contour hierarchy.
   - **Fallback**: Uses Canny edge detection + morphological closing + 4-vertex `approxPolyDP` document boundary detection, followed by a second-pass fiducial refinement.
   - Warps sheet into canonical `1240 x 1754` coordinates via `cv2.getPerspectiveTransform` + `cv2.warpPerspective`.

3. **Automatic Orientation Detection (`_orient_upright`)**:
   - Checks the asymmetric Top-Left anchor bar (`ORIENTATION_ANCHOR_BOX`) across `0°`, `90°`, `180°`, and `270°` rotations and locks upright orientation.

4. **Illumination Normalization (`normalize_illumination`)**:
   - Blends `min(B, G, R)` with grayscale luminance (`0.55 * min_rgb + 0.45 * gray`) so blue ink, black ink, and dark pencil all register strongly.
   - Divides out uneven shadow/lighting gradients using a `39x39` elliptical morphological closing background estimate (`cv2.divide`), followed by CLAHE and `55x55` Gaussian adaptive thresholding.

5. **Interior Pixel Bubble Analysis (`_measure_bubble_fill`)**:
   - Samples strictly inside `0.65 * r` (excluding the printed circle border).
   - Measures fill ratio against the local surrounding paper annulus `[1.28*r, 1.65*r]` (`0.55 * fill_pixels + 0.45 * contrast_norm`).

6. **Classification & Confidence**:
   - `ANSWERED`: Single option >= `fill_threshold` (`0.45`), margin >= `ambiguous_delta` (`0.14`), confidence >= `confidence_threshold` (`0.58`).
   - `BLANK`: All options < `blank_threshold` (`0.22`).
   - `MULTIPLE_MARKED`: Two or more options >= `fill_threshold`.
   - `AMBIGUOUS`: Partial fill between `blank_threshold` and `fill_threshold`, or competing option within `ambiguous_delta`.
   - `LOW_CONFIDENCE`: Single marked bubble whose confidence falls below `confidence_threshold`.
