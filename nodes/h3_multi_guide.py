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

Each guide is cropped/rotated once, then encoded per stage: positive against
the stage-1 latent, and positive_s2 against the optional latent_s2 (hires
second stage). Without latent_s2, positive_s2 passes the incoming positive
through unchanged, skipping the second encode.
"""

import json
import math

import node_helpers
from comfy_api.latest import io
from comfy_extras.nodes_minimax_h3 import _empty_av_latent

from .h3_masked_guide import _read_av_latent, _resize
from .image_load_2 import LoadImage2

__all__ = ["H3MultiGuide", "H3MultiGuideInput"]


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
                     float(crop.get("w", 1.0)), float(crop.get("h", 1.0)),
                     float(crop.get("r", 0.0))),
            "frames": frames,
        })
    return entries


def _with_keyframes(positive, guides, vae, samples, crop="center"):
    """Append the guide keyframes, resolved against one stage's latent."""
    video, _, frame_count, still = _read_av_latent(samples)
    height = video.shape[3] * 16
    width = video.shape[4] * 16
    keyframes = list(positive[0][1].get("minimax_keyframes", []))
    for placed_frame, image in guides:
        frame = 0 if still else min(max(placed_frame - 1, 0), frame_count - 1)
        if image.shape[-3:-1] != (height, width):
            image = _resize(image, width, height, crop)
        keyframes.append({
            "resolved_frame_index": frame,
            "latent": vae.encode(image),
        })
    return node_helpers.conditioning_set_values(positive, {"minimax_keyframes": keyframes})


class H3MultiGuide(io.ComfyNode):
    """Anchor several single-frame image guides, evenly spread over the video."""

    DISPLAY_NAME = "Add Multi Guide for MiniMax H3 (QQ)"

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="H3MultiGuide",
            display_name="Add Multi Guide for MiniMax H3 (QQ)",
            category="QQ/conditioning/minimax",
            description="Anchor multiple images from the input folder as guides on the MiniMax H3 video. The slot grid on the node selects the images and sets a crop area per slot; each image is anchored at its own frame.",
            inputs=[
                io.Dict.Input("mg_in",
                              tooltip="Dictionary from H3 Multi Guide Input: positive, latent, vae, and optionally latent_s2/positive_s2/use_s2."),
                io.String.Input("guide_images", default="",
                                tooltip="Grid slots as a JSON list of {name, crop} objects. Driven and hidden by the node's slot grid UI."),
                io.Int.Input("timeline_frames", default=124, min=22, max=991, step=17,
                             tooltip="Timeline length from the node's timeline header, on the MiniMax H3 22 + 17k frame grid. Timeline UI state; consumed once frame placement moves to the timeline."),
                io.Int.Input("timeline_blend", default=1, min=1, step=1,
                             tooltip="Preview blend width from the node's timeline header: frames faded on each side of an anchor. Timeline UI state; not consumed at execution."),
                io.Combo.Input("timeline_s2", options=["All", "F", "L", "FL"], default="All",
                               tooltip="Which guides get encoded for positive_s2: all placed, only the first, only the last, or first+last. Timeline UI state."),
            ],
            outputs=[
                io.Conditioning.Output(display_name="positive"),
                io.Conditioning.Output(display_name="positive_s2"),
                io.Image.Output(display_name="image_s2",
                                tooltip="The first guide framed for the s2 stage: after crop and rotation, resized to the s2 frame. Empty when stage 2 is off or no guide is placed."),
            ],
        )

    @classmethod
    def execute(cls, mg_in, guide_images="", timeline_frames=124, timeline_blend=1,
                timeline_s2="All") -> io.NodeOutput:
        positive = mg_in["positive"]
        latent = mg_in["latent"]
        vae = mg_in.get("vae")
        latent_s2 = mg_in.get("latent_s2")

        entries = _read_cells(guide_images)
        if not entries:
            return io.NodeOutput(positive, mg_in.get("positive_s2", positive), None)
        if vae is None:
            raise ValueError("anchoring guide frames needs the vae in mg_in")

        # Frame fallback for old workflows comes from the stage-1 latent.
        _, _, frame_count, _ = _read_av_latent(latent["samples"])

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

        # Crop/rotate each guide once; both stages share the pixels.
        loader = LoadImage2()
        guides = []
        for entry, placed_frame in placed:
            crop_x, crop_y, crop_w, crop_h, crop_r = entry["crop"]
            # crop only engages when the cell's box differs from full frame
            crop_active = any(abs(value - default) > 1e-6 for value, default in (
                (crop_x, 0.5), (crop_y, 0.5), (crop_w, 1.0), (crop_h, 1.0), (crop_r, 0.0)))
            image, _, _ = loader.load_image(
                entry["name"], crop_active, crop_x, crop_y, crop_w, crop_h, crop_r)
            guides.append((placed_frame, image[:1]))

        positive_s2 = mg_in.get("positive_s2", positive)
        image_s2 = None
        if latent_s2 is not None and mg_in.get("use_s2", True):
            # Anchor the framing on the second stage: each guide is resized to
            # the s2 frame first, and stage 1 scales that exact picture down,
            # so both stages share one framing at any aspect or MP difference.
            video, _, _, _ = _read_av_latent(latent_s2["samples"])
            s2_width = video.shape[4] * 16
            s2_height = video.shape[3] * 16
            canonical = [(pf, _resize(image, s2_width, s2_height, "center"))
                         for pf, image in guides]
            image_s2 = canonical[0][1]
            if timeline_s2 == "F":
                s2_guides = canonical[:1]
            elif timeline_s2 == "L":
                s2_guides = canonical[-1:]
            elif timeline_s2 == "FL":
                # first+last; with one or two guides that is simply all of them
                s2_guides = canonical if len(canonical) <= 2 else canonical[:1] + canonical[-1:]
            else:
                s2_guides = canonical
            positive_s2 = _with_keyframes(positive_s2, s2_guides, vae,
                                          latent_s2["samples"], crop="disabled")
            positive = _with_keyframes(positive, canonical, vae,
                                       latent["samples"], crop="disabled")
        else:
            positive = _with_keyframes(positive, guides, vae, latent["samples"])
        return io.NodeOutput(positive, positive_s2, image_s2)


def _mp_size(width, height, mp):
    """Image size scaled to mp megapixels, aspect kept, sides rounded to 32."""
    scale = math.sqrt(mp * 1_000_000 / (width * height))
    return tuple(max(32, round(side * scale / 32) * 32) for side in (width, height))


class H3MultiGuideInput(io.ComfyNode):
    """Replaces MiniMax H3 Image to Video for the multi-guide pipeline: sizes
    both stages from the input image, builds the empty latents and the prompt
    conditioning, and packs everything into mg_out."""

    DISPLAY_NAME = "H3 Multi Guide Input (QQ)"

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="H3MultiGuideInput",
            display_name="H3 Multi Guide Input (QQ)",
            category="QQ/conditioning/minimax",
            inputs=[
                io.Clip.Input("clip"),
                io.Vae.Input("vae"),
                io.Image.Input("image"),
                io.String.Input("prompt", default="", multiline=True, dynamic_prompts=True),
                io.Int.Input("length", default=124, min=5, max=3600, step=17,
                             tooltip="Frame count at 24 fps, snapped up to the model's 17k+5 grid (124 = ~5s)."),
                io.Float.Input("s1_mp", default=0.5, min=0.1, max=6.0, step=0.1,
                               tooltip="Stage 1 resolution in megapixels; aspect kept, sides rounded to 32."),
                io.Float.Input("s2_mp", default=1.0, min=0.1, max=6.0, step=0.1,
                               tooltip="Stage 2 resolution in megapixels; aspect kept, sides rounded to 32."),
                io.Boolean.Input("use_s2", default=True,
                                 tooltip="False: mg_out only carries the stage-1 latent and conditioning."),
            ],
            outputs=[
                io.Dict.Output(display_name="mg_out"),
                io.Latent.Output(display_name="latent",
                                 tooltip="The stage-1 latent, for wiring samplers or previews directly."),
            ],
        )

    @classmethod
    def execute(cls, clip, vae, image, prompt, length, s1_mp, s2_mp, use_s2) -> io.NodeOutput:
        height, width = image.shape[-3:-1]
        s1_width, s1_height = _mp_size(width, height, s1_mp)
        latent, _ = _empty_av_latent(s1_width, s1_height, length)
        positive = clip.encode_from_tokens_scheduled(clip.tokenize(prompt))

        out = {
            "clip": clip, "vae": vae, "image": image, "prompt": prompt,
            "length": length, "s1_mp": s1_mp, "s2_mp": s2_mp, "use_s2": use_s2,
            "positive": positive, "latent": latent,
        }
        if use_s2:
            # Same prompt-only conditioning object; the guide node appends
            # each stage's keyframes without mutating this one.
            s2_width, s2_height = _mp_size(width, height, s2_mp)
            out["latent_s2"] = _empty_av_latent(s2_width, s2_height, length)[0]
            out["positive_s2"] = positive
        return io.NodeOutput(out, latent)
