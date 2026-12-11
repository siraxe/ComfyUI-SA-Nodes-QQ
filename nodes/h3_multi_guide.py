"""Add Multi Guide for MiniMax H3.

Fork of the core MiniMaxH3AddGuide (comfy_extras/nodes_minimax_h3.py) that
picks its guide images from the input folder through a node-side slot grid UI
(web/h3_multi_guide/) instead of image input sockets. The grid cells arrive
through the guide_images STRING widget as a JSON list of {name, crop, frames}
objects (filled in and hidden by the JS UI), so the selection survives
workflow save/load like any widget. Crop is the Load Image 2 crop box:
normalized center + size, applied per cell through LoadImage2. `frames` holds
the 1-based timeline positions the cell's image was dropped at; the same
image may anchor several frames, and cells without a placement sit in the
pool and are not anchored. With nothing placed yet, the images fall back to
an even spread over the video (pre-timeline workflows).
"""

import json

import node_helpers
from comfy_api.latest import io

from .h3_masked_guide import _read_av_latent, _resize
from .image_load_2 import LoadImage2

__all__ = ["H3MultiGuide"]


def _read_cells(guide_images):
    try:
        cells = json.loads(guide_images)
    except (ValueError, TypeError):
        raise ValueError("guide_images does not hold a valid JSON list of slots")
    if not isinstance(cells, list):
        raise ValueError("guide_images does not hold a valid JSON list of slots")
    entries = []
    for cell in cells:
        if not isinstance(cell, dict):
            raise ValueError("guide_images slots must be objects with name and crop")
        name = str(cell.get("name") or "")
        if not name:
            continue
        crop = cell.get("crop") or {}
        frames = cell.get("frames")
        if not isinstance(frames, list):
            frames = []
        frames = [int(f) for f in frames if isinstance(f, (int, float)) and f >= 1]
        if not frames:
            # pre-multi-placement workflows stored a single frame
            legacy = cell.get("frame")
            if isinstance(legacy, (int, float)) and legacy >= 1:
                frames = [int(legacy)]
        entries.append({
            "name": name,
            "crop": (float(crop.get("x", 0.5)), float(crop.get("y", 0.5)),
                     float(crop.get("w", 1.0)), float(crop.get("h", 1.0))),
            "frames": frames,
        })
    return entries


class H3MultiGuide(io.ComfyNode):
    """Anchor several single-frame image guides, evenly spread over the video."""

    DISPLAY_NAME = "Add Multi Guide for MiniMax H3"

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="H3MultiGuide",
            display_name="Add Multi Guide for MiniMax H3",
            category="QQ/conditioning/minimax",
            description="Anchor multiple images from the input folder as guides on the MiniMax H3 video. The slot grid on the node selects the images and sets a crop area per slot; each image is anchored at its own frame.",
            inputs=[
                io.Conditioning.Input("positive"),
                io.Latent.Input("latent", tooltip="MiniMax H3 AV latent."),
                io.Vae.Input("vae", tooltip="Video VAE, needed when at least one slot has an image."),
                io.String.Input("guide_images", default="",
                                tooltip="Grid slots as a JSON list of {name, crop} objects. Driven and hidden by the node's slot grid UI."),
                io.Int.Input("timeline_frames", default=124, min=22, max=991, step=17,
                             tooltip="Timeline length from the node's timeline header, on the MiniMax H3 22 + 17k frame grid. Timeline UI state; consumed once frame placement moves to the timeline."),
                io.Int.Input("timeline_blend", default=1, min=1, step=1,
                             tooltip="Preview blend width from the node's timeline header: frames faded on each side of an anchor. Timeline UI state; not consumed at execution."),
            ],
            outputs=[io.Conditioning.Output(display_name="positive")],
        )

    @classmethod
    def execute(cls, positive, latent, vae=None, guide_images="", timeline_frames=124,
                timeline_blend=1) -> io.NodeOutput:
        entries = _read_cells(guide_images)
        if not entries:
            return io.NodeOutput(positive)
        if vae is None:
            raise ValueError("anchoring guide frames needs the vae input")

        video, _, frame_count, still = _read_av_latent(latent["samples"])
        height = video.shape[3] * 16
        width = video.shape[4] * 16

        placed = [(entry, f) for entry in entries for f in entry["frames"]]
        if placed:
            # timeline placement is the source of truth; pool images without a
            # placement are ignored. Anchors must ascend for the model.
            placed.sort(key=lambda pair: pair[1])
        else:
            # nothing placed yet: fall back to an even spread (old workflows)
            n = len(entries)
            for i, entry in enumerate(entries):
                entry["frames"] = [1 if n == 1 else round(i * (frame_count - 1) / (n - 1)) + 1]
            placed = [(entry, entry["frames"][0]) for entry in entries]

        loader = LoadImage2()
        keyframes = list(positive[0][1].get("minimax_keyframes", []))
        for entry, placed_frame in placed:
            frame = 0 if still else min(max(placed_frame - 1, 0), frame_count - 1)
            crop_x, crop_y, crop_w, crop_h = entry["crop"]
            # crop only engages when the cell's box differs from full frame
            crop_active = any(abs(value - default) > 1e-6 for value, default in (
                (crop_x, 0.5), (crop_y, 0.5), (crop_w, 1.0), (crop_h, 1.0)))
            image, _, _ = loader.load_image(entry["name"], crop_active, crop_x, crop_y, crop_w, crop_h)
            keyframes.append({
                "resolved_frame_index": frame,
                "latent": vae.encode(_resize(image[:1], width, height, "center")),
            })

        positive = node_helpers.conditioning_set_values(positive, {"minimax_keyframes": keyframes})
        return io.NodeOutput(positive)
