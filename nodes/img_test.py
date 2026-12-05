"""Random Image Collage.

Packs up to four images into one square canvas, in four passes:

1. **Equal megapixels** - every image gets the same pixel budget
   (``size ** 2 / N``), so each one ends up with a similar pixel count.
2. **Proportional fit** - a single multiplier is applied to *all* images (same
   factor, so relative sizes stay equal). The largest multiplier for which the
   whole set still packs is found by binary search, and packing is a hard
   constraint: overlap is checked with exact integer rectangle intersection and
   is never allowed.
3. **Growth** - each image is then offered a uniform resize of up to 20%
   (``GROWTH_FACTORS``) to swallow leftover empty space. Input images are never
   cropped: a growth only counts if the enlarged rectangle fits entirely inside
   the canvas and clear of every neighbour.
4. **Output trim** - finally the *canvas* is cropped, not the pictures. Each of
   the four sides is measured for empty pixels and cropped by exactly that much,
   so the output is the bounding box of the placed images. That can be
   non-square: a 1024 request whose right 200 columns hold nothing comes back as
   824x1024. Nothing is ever cut into an image.

Speed notes: with at most four images the overlap test is a handful of integer
comparisons. Candidate positions are anchored to canvas edges and to the edges
of already placed images (where valid packings actually live) instead of being
sampled blindly, the compactness score runs on a 256x256 occupancy grid used for
scoring only, and each image is resized at most once in the final composite.
"""

import math

import numpy as np
import torch
from PIL import Image

import comfy.model_management

MAX_RESOLUTION = 8192

# Grid used only for scoring placements; the overlap constraint is exact.
GRID = 256
# Random candidate positions per image, on top of the edge-anchored ones.
RANDOM_CANDIDATES = 120
# Placement orders/scoring modes tried for each multiplier in the search.
ATTEMPTS = 6
# Binary search resolution for the proportional multiplier.
SEARCH_STEPS = 10
# Bounds of the proportional multiplier search.
MAX_SCALE = 1.0
MIN_SCALE = 0.1
# Growth pass: uniform resize factors tried per image, largest first.
GROWTH_FACTORS = (1.20, 1.12, 1.06)
# Growth rounds; stops early when a round improves nothing.
GROWTH_ROUNDS = 2



class ImageCollageRandom:
    """Collage of up to four equally sized (in pixels) images, no overlap."""

    @classmethod
    def INPUT_TYPES(s):
        return {"required": {
                        "image_1": ("IMAGE",),
                        "size": ("INT", {"default": 512, "min": 128, "max": MAX_RESOLUTION, "step": 128}),
                        "seed": ("INT", {"default": 0, "min": 0, "max": 0xffffffffffffffff,
                                         "control_after_generate": True}),
                    },
                "optional": {
                        "image_2": ("IMAGE",),
                        "image_3": ("IMAGE",),
                        "image_4": ("IMAGE",),
                    },
                }

    CATEGORY = "image"
    ESSENTIALS_CATEGORY = "Basics"
    SEARCH_ALIASES = ["collage", "random collage", "image packing", "image mosaic"]

    NODE_KEY = "ImageCollageRandom"
    DISPLAY_NAME = "Random Image Collage"

    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "collage"

    def collage(self, image_1, size=512, seed=0, image_2=None, image_3=None, image_4=None):
        images = []
        for tensor in (image_1, image_2, image_3, image_4):
            if tensor is not None:
                images.extend(_tensor_to_pil(tensor))
        if not images:
            raise ValueError("Random Image Collage: no input images were given.")

        rng = np.random.default_rng(seed)
        images = [im for im in images if im.width > 0 and im.height > 0]
        if not images:
            raise ValueError("Random Image Collage: input images had no pixels.")

        # Same pixel budget for every image -> similar megapixel size.
        target_area = (size * size) / len(images)
        scales = [math.sqrt(target_area / (im.width * im.height)) for im in images]

        # A few placement orders and scoring modes are tried per multiplier: a
        # single greedy pass is often the only thing stopping a larger set from
        # packing, and the portfolio is far cheaper than a real packer.
        attempts = []
        for _ in range(ATTEMPTS):
            attempts.append(([int(i) for i in rng.permutation(len(images))], int(rng.integers(0, 3))))

        packed = None
        lo, hi = MIN_SCALE, MAX_SCALE
        # Binary search the largest proportional multiplier that still packs.
        for _ in range(SEARCH_STEPS):
            mid = (lo + hi) / 2.0
            attempt = None
            for order, mode in attempts:
                attempt = _pack(images, scales, mid, size, order, mode, rng)
                if attempt is not None:
                    break
            if attempt is None:
                hi = mid
            else:
                lo = mid
                packed = attempt
        if packed is None:
            # Nothing packed even at MIN_SCALE (extreme aspect ratios); place as
            # many as fit and skip the rest rather than stacking them.
            packed = _pack(images, scales, MIN_SCALE, size, list(range(len(images))), 1, rng) or []

        # Grow what we can into the remaining empty space. Input images are only
        # ever resized, never cropped.
        packed = _grow(images, packed, size, rng)

        canvas = Image.new("RGB", (size, size), (0, 0, 0))
        # Sizes come straight from the passes above, so what was proven
        # non-overlapping is exactly what gets pasted.
        for item in packed:
            image = images[item["index"]]
            piece = image.resize((item["w"], item["h"]), Image.BILINEAR)
            mask = piece.getchannel("A") if piece.mode == "RGBA" else None
            canvas.paste(piece.convert("RGB"), (item["x"], item["y"]), mask)

        canvas = _trim_canvas(canvas, [_rect(item) for item in packed])

        array = np.asarray(canvas, dtype=np.float32) / 255.0
        tensor = torch.from_numpy(array)[None].to(
            device=comfy.model_management.intermediate_device(),
            dtype=comfy.model_management.intermediate_dtype(),
        )
        return (tensor,)


def _tensor_to_pil(tensor):
    """[B, H, W, C] float 0..1 -> list of PIL images (RGB, or RGBA when C == 4)."""
    if tensor.dim() == 2:
        tensor = tensor[None, :, :, None]
    array = (tensor.detach().float().cpu().numpy() * 255.0).round().clip(0, 255).astype(np.uint8)
    out = []
    for frame in array:
        if frame.shape[2] == 4:
            out.append(Image.fromarray(frame, "RGBA"))
        else:
            out.append(Image.fromarray(frame[:, :, :3], "RGB"))
    return out


def _dims(image, scale, size):
    """Integer pixel size for an image at ``scale``, never exceeding the canvas."""
    scale = min(scale, size / image.width, size / image.height)
    return max(1, int(image.width * scale)), max(1, int(image.height * scale))


def _overlaps(a, b):
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    return ax < bx + bw and bx < ax + aw and ay < by + bh and by < ay + ah


def _rect(item):
    return (item["x"], item["y"], item["w"], item["h"])


def _candidates(placed, w, h, size, rng):
    """Candidate top-left corners: canvas corners, edges flush with placed
    images, and random samples."""
    xs = {0, size - w}
    ys = {0, size - h}
    for (px, py, pw, ph) in placed:
        for value in (px, px + pw, px - w, size - w):
            if 0 <= value <= size - w:
                xs.add(int(value))
        for value in (py, py + ph, py - h, size - h):
            if 0 <= value <= size - h:
                ys.add(int(value))
    xs = sorted(xs)
    ys = sorted(ys)
    out = [(x, y) for x in xs for y in ys]
    n = RANDOM_CANDIDATES
    rx = rng.integers(0, size - w + 1, n) if size >= w else np.zeros(n, dtype=int)
    ry = rng.integers(0, size - h + 1, n) if size >= h else np.zeros(n, dtype=int)
    out.extend(zip(rx.tolist(), ry.tolist()))
    return out


def _grid(placed, size):
    """Occupancy grid built from the exact placed rectangles (scoring only)."""
    grid = np.zeros((GRID, GRID), dtype=bool)
    for (x, y, w, h) in placed:
        x0 = int(x * GRID / size)
        y0 = int(y * GRID / size)
        x1 = max(x0 + 1, int(math.ceil((x + w) * GRID / size)))
        y1 = max(y0 + 1, int(math.ceil((y + h) * GRID / size)))
        grid[max(0, y0):min(GRID, y1), max(0, x0):min(GRID, x1)] = True
    return grid


def _contact(grid, x, y, w, h, size):
    """Fraction of the rectangle's border touching the canvas edge or other images."""
    x0 = int(x * GRID / size)
    y0 = int(y * GRID / size)
    x1 = max(x0 + 1, int(math.ceil((x + w) * GRID / size)))
    y1 = max(y0 + 1, int(math.ceil((y + h) * GRID / size)))
    hits = 0
    if y0 > 0:
        hits += int(grid[y0 - 1, x0:x1].sum())
    if y1 < GRID:
        hits += int(grid[y1, x0:x1].sum())
    if x0 > 0:
        hits += int(grid[y0:y1, x0 - 1].sum())
    if x1 < GRID:
        hits += int(grid[y0:y1, x1].sum())
    length = 2 * (x1 - x0) + 2 * (y1 - y0)
    return hits / length if length else 0.0


def _pack(images, scales, multiplier, size, order, mode, rng):
    """Try to place every image at ``scale * multiplier`` without overlap.

    ``mode`` picks the placement preference: 0 = hug borders/other images
    (compact), 1 = fill from the top left, 2 = random. Returns a list of layout
    items ``{"index", "x", "y", "w", "h"}`` or ``None`` if any image has no free
    slot.
    """
    placed = []
    result = []
    for idx in order:
        image = images[idx]
        scale = min(scales[idx] * multiplier, size / image.width, size / image.height)
        w, h = _dims(image, scale, size)
        if w > size or h > size:
            return None

        grid = _grid(placed, size)
        best = None
        best_score = -1e18
        for (x, y) in _candidates(placed, w, h, size, rng):
            rect = (x, y, w, h)
            if any(_overlaps(rect, other) for other in placed):
                continue
            if mode == 0:
                score = _contact(grid, x, y, w, h, size)
            elif mode == 1:
                score = 1.0 - (y / size) - 0.5 * (x / size)
            else:
                score = float(rng.random())
            if score > best_score:
                best_score = score
                best = rect
        if best is None:
            return None
        placed.append(best)
        result.append({"index": idx, "x": best[0], "y": best[1], "w": w, "h": h})
    return result


def _grow(images, layout, size, rng):
    """Second pass: enlarge images into the leftover empty space.

    An enlargement only counts when the whole enlarged rectangle lands inside the
    canvas and clear of every neighbour - input images are resized, never cropped.
    Runs until a full round improves nothing.
    """
    order = [int(i) for i in rng.permutation(len(layout))]
    done = set()
    for _ in range(GROWTH_ROUNDS):
        improved = False
        for position in order:
            if position in done:
                continue
            item = layout[position]
            others = [_rect(other) for other in layout if other is not item]
            grown = _best_growth(item, others, size)
            if grown is not None:
                layout[position] = grown
                done.add(position)
                improved = True
        if not improved:
            break
    return layout


def _best_growth(item, others, size):
    """Largest uniform resize (capped by ``GROWTH_FACTORS``) that fits entirely
    in free space, or ``None`` to keep the current placement."""
    x, y, w, h = item["x"], item["y"], item["w"], item["h"]
    best = None
    best_area = w * h

    for factor in GROWTH_FACTORS:
        full_w = max(1, int(round(w * factor)))
        full_h = max(1, int(round(h * factor)))
        if full_w > size or full_h > size:
            continue

        # Align the enlarged image with the current one, then try growing away
        # from each of its corners.
        origins = {(x, y), (x + w - full_w, y), (x, y + h - full_h), (x + w - full_w, y + h - full_h)}
        for (fx, fy) in origins:
            corners = ((fx, fy, 1, 1), (fx + full_w, fy, -1, 1),
                       (fx, fy + full_h, 1, -1), (fx + full_w, fy + full_h, -1, -1))
            for (ax, ay, sx, sy) in corners:
                rect = _free_rect(fx, fy, full_w, full_h, ax, ay, sx, sy, others, size)
                if rect is None:
                    continue
                # The whole enlarged rectangle has to fit: no trimming allowed.
                if rect[2] < full_w or rect[3] < full_h:
                    continue
                if rect[2] * rect[3] > best_area:
                    best_area = rect[2] * rect[3]
                    best = {"index": item["index"], "x": rect[0], "y": rect[1],
                            "w": rect[2], "h": rect[3]}
    return best


def _content_box(rects):
    """Bounding box of the placed images as (x0, y0, x1, y1)."""
    x0 = min(r[0] for r in rects)
    y0 = min(r[1] for r in rects)
    x1 = max(r[0] + r[2] for r in rects)
    y1 = max(r[1] + r[3] for r in rects)
    return x0, y0, x1, y1


def _trim_canvas(canvas, rects):
    """Crop the empty border off the canvas, side by side.

    Each of the four sides is trimmed by however much of it holds no pixels, so
    the output is exactly the bounding box of the placed images. The result can
    be non-square - that is the point. Images are never cut.
    """
    if not rects:
        return canvas

    width, height = canvas.size
    x0, y0, x1, y1 = _content_box(rects)
    if (x0, y0, x1, y1) == (0, 0, width, height):
        return canvas
    return canvas.crop((x0, y0, x1, y1))


def _point_free(x, y, others, size):
    if x < 0 or y < 0 or x >= size or y >= size:
        return False
    return not any(ox <= x < ox + ow and oy <= y < oy + oh for (ox, oy, ow, oh) in others)


def _free_rect(fx, fy, fw, fh, ax, ay, sx, sy, others, size):
    """Largest rectangle inside (fx, fy, fw, fh) with one corner at the anchor
    (ax, ay), growing in the (sx, sy) directions, that stays on the canvas and
    clear of every other image.

    Candidate edges are the rectangle's own edges, the canvas edges and the edges
    of the neighbours, so a result is always snapped flush against whatever it
    runs into - that is what keeps the collage tidy.
    """
    if not _point_free(ax, ay, others, size):
        return None

    xs = {fx, fx + fw, 0, size}
    ys = {fy, fy + fh, 0, size}
    for (ox, oy, ow, oh) in others:
        xs.add(ox)
        xs.add(ox + ow)
        ys.add(oy)
        ys.add(oy + oh)

    best = None
    best_area = 0
    for x in xs:
        if (sx > 0 and x < ax) or (sx < 0 and x > ax):
            continue
        rw = abs(x - ax)
        if rw <= 0:
            continue
        if min(ax, x) < fx or max(ax, x) > fx + fw:
            continue
        for y in ys:
            if (sy > 0 and y < ay) or (sy < 0 and y > ay):
                continue
            rh = abs(y - ay)
            if rh <= 0:
                continue
            if min(ay, y) < fy or max(ay, y) > fy + fh:
                continue
            rect = (min(ax, x), min(ay, y), rw, rh)
            # Safety net: the visible rectangle must always stay on the canvas.
            if rect[0] < 0 or rect[1] < 0 or rect[0] + rw > size or rect[1] + rh > size:
                continue
            if any(_overlaps(rect, other) for other in others):
                continue
            if rw * rh > best_area:
                best_area = rw * rh
                best = rect
    return best
