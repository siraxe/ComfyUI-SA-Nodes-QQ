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

H3SplitS2Guide post-processes the positive_s2 output: it splits the timeline
into overlapping chunks (chunk length = frames / split_to rounded up to the
model's 5 + 17k frame grid, 124 / 2 -> 73) and returns every chunk's
conditioning with the already encoded keyframes re-indexed to chunk-local
frames, without re-encoding anything, plus their s2g_out specs of frame ranges
on both latent streams. H3SeparateAVLatent applies that spec to the s2 AV latent,
cutting the video stream by token range and the audio stream by its shared
time axis, again without decoding. H3BlendAVLatents merges two overlapping
chunk latents back into one latent, crossfading the overlap in latent space
for a single downstream decode.
"""

import json
import math
import bisect

import torch
import torch.nn.functional as F

import comfy.utils
import node_helpers
from comfy_api.latest import io
from comfy_extras.nodes_minimax_h3 import _empty_av_latent
from comfy.ldm.minimax.model import FRAME_PER_TOKEN, FRAME_RESCALE

from .h3_masked_guide import _read_av_latent, _resize
from .image_load_2 import LoadImage2

__all__ = ["H3MultiGuide", "H3MultiGuideInput", "H3SplitS2Guide",
           "H3SeparateAVLatent", "H3BlendAVLatents"]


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


def _resize_guide(image, width, height, fit_mode):
    """Fit a guide into the frame: Crop center-crops to fill it; Expand scales
    the guide proportionally into the frame, centered, and repeats its outer
    pixel row/column to fill the empty sides."""
    if fit_mode != "Expand":
        return _resize(image, width, height, "center")
    samples = image[..., :3].movedim(-1, 1)
    _, _, src_h, src_w = samples.shape
    scale = min(width / src_w, height / src_h)
    fit_w = max(1, min(width, round(src_w * scale)))
    fit_h = max(1, min(height, round(src_h * scale)))
    samples = comfy.utils.common_upscale(samples, fit_w, fit_h, "lanczos", "disabled")
    left = (width - fit_w) // 2
    top = (height - fit_h) // 2
    samples = F.pad(samples, (left, width - fit_w - left, top, height - fit_h - top), mode="replicate")
    return samples.movedim(1, -1)


def _with_keyframes(positive, guides, vae, samples, crop="center", fit_mode=None):
    """Append the guide keyframes, resolved against one stage's latent."""
    video, _, frame_count, still = _read_av_latent(samples)
    height = video.shape[3] * 16
    width = video.shape[4] * 16
    keyframes = list(positive[0][1].get("minimax_keyframes", []))
    for placed_frame, image in guides:
        frame = 0 if still else min(max(placed_frame - 1, 0), frame_count - 1)
        if image.shape[-3:-1] != (height, width):
            if fit_mode is not None:
                image = _resize_guide(image, width, height, fit_mode)
            else:
                image = _resize(image, width, height, crop)
        keyframes.append({
            "resolved_frame_index": frame,
            "latent": vae.encode(image),
        })
    return node_helpers.conditioning_set_values(positive, {"minimax_keyframes": keyframes})


class H3MultiGuide(io.ComfyNode):
    """Anchor several single-frame image guides, evenly spread over the video."""

    DISPLAY_NAME = "Add Multi Guide for MiniMax H3"

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="H3MultiGuide",
            display_name="Add Multi Guide for MiniMax H3 (QQ)",
            category="QQ/conditioning/minimax",
            description="Anchor multiple images from the input folder as guides on the MiniMax H3 video. The slot grid on the node selects the images and sets a crop area per slot; each image is anchored at its own frame.",
            inputs=[
                io.Dict.Input("mg_in",
                              tooltip="Dictionary from H3 Multi Guide Input: positive, latent, vae, and optionally latent_s2/positive_s2/use_s2. positive/positive_s2 are ignored when conditioning/conditioning_s2 are connected."),
                io.Conditioning.Input("conditioning", optional=True,
                                      tooltip="Base conditioning to anchor the guides on, like the positive input of Add Guide for MiniMax H3. Leave unconnected to use positive from mg_in."),
                io.Conditioning.Input("conditioning_s2", optional=True,
                                      tooltip="Base stage-2 conditioning to anchor the s2 guides on. Leave unconnected to use positive_s2 from mg_in."),
                io.String.Input("guide_images", default="",
                                tooltip="Grid slots as a JSON list of {name, crop} objects. Driven and hidden by the node's slot grid UI."),
                io.Int.Input("timeline_frames", default=124, min=22, max=991, step=17,
                             tooltip="Timeline length from the node's timeline header, on the MiniMax H3 22 + 17k frame grid. Used by match to scale guide placements to the actual video length."),
                io.Int.Input("timeline_blend", default=1, min=1, step=1,
                             tooltip="Preview blend width from the node's timeline header: frames faded on each side of an anchor. Timeline UI state; not consumed at execution."),
                io.Combo.Input("timeline_s2", options=["All", "F", "L", "FL"], default="All",
                               tooltip="Which guides get encoded for positive_s2: all placed, only the first, only the last, or first+last. Timeline UI state."),
                io.Combo.Input("fit_mode", options=["Crop", "Expand"], default="Crop",
                               tooltip="How guides whose aspect ratio differs from the video frame are fitted: Crop center-crops to fill the frame; Expand scales the guide proportionally into the frame, centered, and repeats its outer pixel row/column to fill the empty sides."),
                io.Boolean.Input("match", default=False,
                                 tooltip="Stretch/squash the placed guide frames from timeline_frames to the actual video length from mg_in before encoding. Off: frame placements are used as placed."),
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
                timeline_s2="All", match=False, conditioning=None, conditioning_s2=None,
                fit_mode="Crop") -> io.NodeOutput:
        positive = conditioning if conditioning is not None else mg_in["positive"]
        latent = mg_in["latent"]
        vae = mg_in.get("vae")
        latent_s2 = mg_in.get("latent_s2")
        positive_s2 = conditioning_s2 if conditioning_s2 is not None else mg_in.get("positive_s2", positive)

        entries = _read_cells(guide_images)
        if not entries:
            return io.NodeOutput(positive, positive_s2, None)
        if vae is None:
            raise ValueError("anchoring guide frames needs the vae in mg_in")

        # Frame fallback for old workflows comes from the stage-1 latent.
        _, _, frame_count, _ = _read_av_latent(latent["samples"])

        placed = [(entry, f) for entry in entries for f in entry["frames"]]
        if placed:
            if match and timeline_frames > 0 and timeline_frames != frame_count:
                # Same stretch/squash as the timeline header's buttons, applied
                # only for encoding: the widget keeps its timeline placements.
                ratio = frame_count / timeline_frames
                taken = set()
                scaled = []
                for entry, frame in placed:
                    frame = min(max(int(math.floor(frame * ratio + 0.5)), 1), frame_count)
                    if frame in taken:
                        continue
                    taken.add(frame)
                    scaled.append((entry, frame))
                placed = scaled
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

        image_s2 = None
        if latent_s2 is not None and mg_in.get("use_s2", True):
            # Anchor the framing on the second stage: each guide is resized to
            # the s2 frame first, and stage 1 scales that exact picture down,
            # so both stages share one framing at any aspect or MP difference.
            video, _, s2_frames, _ = _read_av_latent(latent_s2["samples"])
            s2_width = video.shape[4] * 16
            s2_height = video.shape[3] * 16
            canonical = [(pf, _resize_guide(image, s2_width, s2_height, fit_mode))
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
            positive = _with_keyframes(positive, guides, vae, latent["samples"], fit_mode=fit_mode)
        return io.NodeOutput(positive, positive_s2, image_s2)

    @classmethod
    def fingerprint_inputs(cls, guide_images="", timeline_s2="All", match=False,
                           timeline_frames=124, fit_mode="Crop", **kwargs):
        # Only the placed guides shape the output: grid layout, empty and pool
        # cells, and the blend UI state must not bust the cache. Same
        # placement rules as execute.
        entries = _read_cells(guide_images)
        placed = [(entry["name"], entry["crop"], frame)
                  for entry in entries for frame in entry["frames"]]
        if placed:
            placed.sort(key=lambda item: item[2])
        else:
            # Nothing placed: the even-spread fallback reads every pool entry,
            # in cell order.
            placed = [(entry["name"], entry["crop"]) for entry in entries]
        return (timeline_s2, fit_mode, match, timeline_frames if match else None, placed)


def _mp_size(width, height, mp):
    """Image size scaled to mp megapixels, aspect kept, sides rounded to 32."""
    scale = math.sqrt(mp * 1_000_000 / (width * height))
    return tuple(max(32, round(side * scale / 32) * 32) for side in (width, height))


class H3MultiGuideInput(io.ComfyNode):
    """Replaces MiniMax H3 Image to Video for the multi-guide pipeline: sizes
    both stages from the width/height aspect, builds the empty latents and the
    prompt conditioning, and packs everything into mg_out."""

    DISPLAY_NAME = "H3 Multi Guide Input"

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="H3MultiGuideInput",
            display_name="H3 Multi Guide Input (QQ)",
            category="QQ/conditioning/minimax",
            inputs=[
                io.Clip.Input("clip"),
                io.Vae.Input("vae"),
                io.Int.Input("width", default=1344, min=32, max=16384, step=32,
                             tooltip="Base width; stage 1 rescales it to s1_mp megapixels when s1_use_rescale is on, otherwise it is used as the stage-1 latent size directly."),
                io.Int.Input("height", default=768, min=32, max=16384, step=32,
                             tooltip="Base height; stage 1 rescales it to s1_mp megapixels when s1_use_rescale is on, otherwise it is used as the stage-1 latent size directly."),
                io.String.Input("prompt", default="", multiline=True, dynamic_prompts=True),
                io.Int.Input("length", default=124, min=5, max=3600, step=17,
                             tooltip="Frame count at 24 fps, snapped up to the model's 17k+5 grid (124 = ~5s)."),
                io.Boolean.Input("s1_use_rescale", default=True,
                                 tooltip="Scale width/height to s1_mp megapixels (aspect kept, sides rounded to 32). False: stage 1 uses width/height directly."),
                io.Float.Input("s1_mp", default=0.5, min=0.1, max=6.0, step=0.1,
                               tooltip="Stage 1 resolution in megapixels; aspect kept, sides rounded to 32. Ignored when s1_use_rescale is off."),
                io.Float.Input("s2_mp", default=1.0, min=0.1, max=6.0, step=0.1,
                               tooltip="Stage 2 resolution in megapixels (aspect of the stage-1 latent); sides rounded to 32."),
                io.Boolean.Input("use_s2", default=True,
                                 tooltip="False: mg_out only carries the stage-1 latent and conditioning."),
            ],
            outputs=[
                io.Dict.Output(display_name="mg_out"),
                io.Latent.Output(display_name="latent",
                                 tooltip="The stage-1 latent, for wiring samplers or previews directly."),
                io.Int.Output(display_name="width_s1",
                              tooltip="Stage-1 latent width in pixels, after the s1_use_rescale sizing."),
                io.Int.Output(display_name="height_s1",
                              tooltip="Stage-1 latent height in pixels, after the s1_use_rescale sizing."),
            ],
        )

    @classmethod
    def execute(cls, clip, vae, width, height, prompt, length, s1_use_rescale, s1_mp, s2_mp, use_s2) -> io.NodeOutput:
        if s1_use_rescale:
            s1_width, s1_height = _mp_size(width, height, s1_mp)
        else:
            s1_width, s1_height = width, height
        latent, _ = _empty_av_latent(s1_width, s1_height, length)
        positive = clip.encode_from_tokens_scheduled(clip.tokenize(prompt))

        out = {
            "clip": clip, "vae": vae, "width": width, "height": height,
            "s1_use_rescale": s1_use_rescale, "prompt": prompt,
            "length": length, "s1_mp": s1_mp, "s2_mp": s2_mp, "use_s2": use_s2,
            "positive": positive, "latent": latent,
        }
        if use_s2:
            # Same prompt-only conditioning object; the guide node appends
            # each stage's keyframes without mutating this one.
            s2_width, s2_height = _mp_size(s1_width, s1_height, s2_mp)
            out["latent_s2"] = _empty_av_latent(s2_width, s2_height, length)[0]
            out["positive_s2"] = positive
        return io.NodeOutput(out, latent, s1_width, s1_height)


def _part_frames(frame_count, parts):
    """Chunk length tiling frame_count with parts overlapping parts: the
    smallest 5 + 17k chunk whose uniform overlap is a valid 17k + 5 clip,
    preferring a 22 frame overlap for strong part continuation (124 / 2 ->
    73 overlapping by 22, 158 / 3 -> 90 overlapping by 56). Without a real
    split that reaches 22 it falls back to a 5 frame overlap, then to the
    plain per-part minimum."""
    if parts == 1:
        return 5 + 17 * max(0, math.ceil((frame_count - 5) / 17))
    for overlap_target in (22, 5):
        wanted = math.ceil((frame_count + (parts - 1) * overlap_target) / parts)
        chunk = 5 + 17 * max(0, math.ceil((wanted - 5) / 17))
        while chunk < frame_count:
            overlap, rest = divmod(parts * chunk - frame_count, parts - 1)
            if rest == 0 and overlap >= overlap_target and (overlap - 5) % 17 == 0:
                return chunk
            chunk += 17
    part = math.ceil(frame_count / parts)
    return 5 + 17 * max(0, math.ceil((part - 5) / 17))


def _chunk_starts(s2_frames, chunk, split_to):
    # Start on the 17-frame token period: a mid-token start would snap the
    # actual latent slice to another frame than the conditioning assumes.
    # Chunk lengths are 17k + 5, so a snapped start ends on a boundary
    # too. The last part pins to the exact end instead; with a grid
    # s2_frames (17k + 5) its start is a multiple of 17 anyway.
    if split_to > 1:
        step = (s2_frames - chunk) // (split_to - 1)
        starts = [p * step // 17 * 17 for p in range(split_to - 1)] + [s2_frames - chunk]
        if any(next_start >= prev_start + chunk for prev_start, next_start in zip(starts, starts[1:])):
            raise ValueError(
                "split_to {} cannot cover {} frames with overlapping {} frame chunks; use fewer parts".format(
                    split_to, s2_frames, chunk))
        return starts
    return [0]


def _chunk_output(positive_s2, s2_frames, chunk, starts, part):
    """One chunk's re-indexed conditioning, its s2g spec, and its overlap
    with the previous part. The keyframe encodings are reused, nothing is
    re-encoded."""
    split_to = len(starts)
    start = starts[part]
    kept = []
    for keyframe in positive_s2[0][1].get("minimax_keyframes", []):
        index = keyframe["resolved_frame_index"]
        if start <= index < start + chunk:
            kept.append({**keyframe, "resolved_frame_index": index - start})

    # The chunk's slice ranges on both latent streams: video tokens cover
    # pixel frames on the 1 + 4*4k token grid, audio latent frames run at
    # FRAME_RESCALE per pixel frame on the shared time axis.
    end = start + chunk
    offsets = [0]
    while offsets[-1] < end:
        offsets.append(offsets[-1] + FRAME_PER_TOKEN[(len(offsets) - 1) % 5])
    spec = {
        "s2_frames": s2_frames, "split_to": split_to, "select": part + 1,
        "chunk": chunk,
        "overlap_prev": [start, starts[part - 1] + chunk] if part > 0 else None,
        "overlap_next": [starts[part + 1], end] if part + 1 < split_to else None,
        "video_frames": [start, end],
        "video_tokens": [bisect.bisect_right(offsets, start) - 1, bisect.bisect_left(offsets, end)],
        "audio_frames": [round(start * FRAME_RESCALE), round(end * FRAME_RESCALE)],
    }
    overlap = starts[part - 1] + chunk - start if part > 0 else 0
    cond = node_helpers.conditioning_set_values(positive_s2, {"minimax_keyframes": kept})
    return cond, spec, overlap


class H3SplitS2Guide(io.ComfyNode):
    """Splits the multi-guide s2 conditioning into all of its overlapping
    chunk conditionings at once, for loop- or list-driven multi-pass hires
    stages, reusing the keyframes already encoded by H3MultiGuide."""

    DISPLAY_NAME = "Split S2 Guide H3"

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="H3SplitS2Guide",
            display_name="Split S2 Guide H3 (QQ)",
            category="QQ/conditioning/minimax",
            description="Split the Add Multi Guide s2 timeline into split_to overlapping chunks (chunk length = frames / split_to rounded up to the model's 5 + 17k frame grid, 124 / 2 -> 73; chunk starts snap to the 17-frame latent token period) and return every chunk at once. The s2g_out dict carries one s2g spec per chunk under chunks, the matching re-indexed chunk conditionings under positive_s2_p, and each chunk's overlap with the previous part under overlap. Feed spec i with conditioning i to Separate AV Latent H3 and the sampler; blend consecutive chunk videos using the overlap values, nothing is re-encoded.",
            inputs=[
                io.Conditioning.Input("positive_s2",
                                      tooltip="s2 conditioning from Add Multi Guide for MiniMax H3, keyframes still on the full-length frame grid."),
                io.Int.Input("s2_frames", default=124, min=5, max=3600, step=17,
                             tooltip="Frame count of the s2 latent. Read only to set the chunk length and offsets; the latent itself is not needed here."),
                io.Int.Input("split_to", default=2, min=1, max=12, step=1,
                             tooltip="How many overlapping chunks to split the video into."),
            ],
            outputs=[
                io.Dict.Output(display_name="s2g_out",
                              tooltip="Split spec for every chunk: chunks is the list of per-chunk s2g specs, positive_s2_p the matching chunk conditionings, overlap each chunk's shared-frame count with the previous part (0 on the first)."),
            ],
        )

    @classmethod
    def execute(cls, positive_s2, s2_frames=124, split_to=2) -> io.NodeOutput:
        split_to = max(1, int(split_to))
        chunk = min(_part_frames(s2_frames, split_to), s2_frames)
        starts = _chunk_starts(s2_frames, chunk, split_to)
        chunks, specs, overlaps = [], [], []
        for part in range(split_to):
            cond, spec, overlap = _chunk_output(positive_s2, s2_frames, chunk, starts, part)
            chunks.append(cond)
            specs.append(spec)
            overlaps.append(overlap)
        s2g_out = {"s2_frames": s2_frames, "split_to": split_to, "chunk": chunk,
                   "chunks": specs, "positive_s2_p": chunks, "overlap": overlaps}
        return io.NodeOutput(s2g_out)


class H3SeparateAVLatent(io.ComfyNode):
    """Splits a MiniMax H3 AV latent into its video and audio streams,
    sliced to a chunk when given a Split S2 Guide s2g spec."""

    DISPLAY_NAME = "Separate AV Latent H3"

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="H3SeparateAVLatent",
            display_name="Separate AV Latent H3 (QQ)",
            category="QQ/conditioning/minimax",
            description="Split a MiniMax H3 AV latent into its video and audio streams without decoding. With a Split S2 Guide s2g_in spec, both streams are sliced to the selected chunk (video by latent token range, audio by its shared-time-axis frame range); without one, the streams pass through whole.",
            inputs=[
                io.Latent.Input("av_input",
                                tooltip="MiniMax H3 AV latent (nested video + audio)."),
                io.Dict.Input("s2g_in", optional=True,
                              tooltip="s2g_out from Split S2 Guide H3: video_tokens and audio_frames select the chunk slice. Omit or empty to pass the whole streams through."),
            ],
            outputs=[
                io.Latent.Output(display_name="video",
                                 tooltip="The video stream [B, 24, T, h, w], sliced to the chunk when s2g_in carries ranges."),
                io.Latent.Output(display_name="audio",
                                 tooltip="The audio stream [B, 32, 2, t], sliced to the matching time span when s2g_in carries ranges."),
            ],
        )

    @classmethod
    def execute(cls, av_input, s2g_in=None) -> io.NodeOutput:
        samples = av_input["samples"]
        if not samples.is_nested or len(samples.tensors) != 2:
            raise ValueError("Separate AV Latent H3 expects a MiniMax H3 AV latent")
        video, audio = samples.tensors
        spec = s2g_in or {}
        t0, t1 = spec.get("video_tokens", (0, video.shape[2]))
        a0, a1 = spec.get("audio_frames", (0, audio.shape[-1]))
        return io.NodeOutput(
            {"samples": video[:, :, t0:min(t1, video.shape[2])].clone()},
            {"samples": audio[..., a0:min(a1, audio.shape[-1])].clone()})


def _av_streams(av):
    """The (video, audio) tensors of a MiniMax H3 AV latent."""
    samples = av["samples"]
    if not samples.is_nested or len(samples.tensors) != 2:
        raise ValueError("this node expects a MiniMax H3 AV latent")
    return samples.tensors


class H3BlendAVLatents(io.ComfyNode):
    """Merges two overlapping MiniMax H3 chunk latents into one latent,
    LTX Linear-transition style: the shared frames crossfade in latent space
    over the overlap's tokens, everything else stays bit-identical, and the
    merged video stream is returned for a single downstream decode. The AV
    latents' audio streams are ignored."""

    DISPLAY_NAME = "Blend AV Latents H3"

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="H3BlendAVLatents",
            display_name="Blend AV Latents H3 (QQ)",
            category="QQ/conditioning/minimax",
            description="Merge two overlapping MiniMax H3 chunk latents into one latent, like LTX Linear transition with overlap but counting the overlap in pixel frames (22 -> 7 tokens, no guessing). The overlap crossfades in latent space; decode the output once with a standard VAE Decode. Feed overlap_frames from the overlap list in Split S2 Guide H3's s2g_out.",
            inputs=[
                io.Latent.Input("av_a", tooltip="First chunk AV latent, the earlier part of the video; only its video stream is used."),
                io.Latent.Input("av_b", tooltip="Second chunk AV latent, the later part; its first overlap_frames overlap chunk A's tail. Only its video stream is used."),
                io.Int.Input("overlap_frames", default=22, min=1, max=2048, step=1,
                             tooltip="Pixel frames the two chunks share; the last ones of A fade into the first ones of B over the matching latent tokens."),
                io.Combo.Input("blend_mode", options=["linear", "norm_lerp", "slerp", "smoothstep", "norm_smoothstep"], default="linear",
                               tooltip="Crossfade math over the shared tokens: plain linear ramp; norm_lerp restores the magnitude the linear average loses mid-fade (no soft dip); slerp moves along the arc between tokens instead of the chord; smoothstep only reshapes the ramp timing; norm_smoothstep combines both."),
            ],
            outputs=[
                io.Latent.Output(display_name="latent",
                                tooltip="The merged video stream: chunk A, the crossfade, then chunk B. Decode it once with a standard VAE Decode."),
            ],
        )

    @classmethod
    def execute(cls, av_a, av_b, overlap_frames=22, blend_mode="linear") -> io.NodeOutput:
        video_a = _av_streams(av_a)[0]
        video_b = _av_streams(av_b)[0]
        if video_a.shape[0] != video_b.shape[0] or video_a.shape[1:] != video_b.shape[1:]:
            raise ValueError("the two chunk latents do not share the same video latent shape {} vs {}".format(
                tuple(video_a.shape), tuple(video_b.shape)))

        # The overlap in video latent tokens: tokens intersecting the first
        # overlap_frames of chunk B's period-aligned frame range.
        tok_a, tok_b = video_a.shape[2], video_b.shape[2]
        offsets = [0]
        while offsets[-1] < overlap_frames:
            offsets.append(offsets[-1] + FRAME_PER_TOKEN[(len(offsets) - 1) % 5])
        overlap = min(bisect.bisect_left(offsets, overlap_frames), tok_a, tok_b)
        tail_a = video_a[:, :, tok_a - overlap:]
        head_b = video_b[:, :, :overlap]
        alpha = (torch.arange(1, overlap + 1, device=video_a.device, dtype=video_a.dtype) / (overlap + 1)).view(1, 1, overlap, 1, 1)
        if blend_mode in ("smoothstep", "norm_smoothstep"):
            alpha = alpha * alpha * (3.0 - 2.0 * alpha)
        blended = tail_a * (1.0 - alpha) + head_b * alpha
        if blend_mode in ("norm_lerp", "norm_smoothstep"):
            # the linear average loses magnitude mid-fade; scale it to the
            # interpolated token norm so the middle keeps its energy
            norm = (1.0 - alpha) * torch.linalg.vector_norm(tail_a, dim=1, keepdim=True) \
                + alpha * torch.linalg.vector_norm(head_b, dim=1, keepdim=True)
            blended = blended * norm / torch.linalg.vector_norm(blended, dim=1, keepdim=True).clamp(min=1e-6)
        elif blend_mode == "slerp":
            na = tail_a / torch.linalg.vector_norm(tail_a, dim=1, keepdim=True).clamp(min=1e-6)
            nb = head_b / torch.linalg.vector_norm(head_b, dim=1, keepdim=True).clamp(min=1e-6)
            omega = torch.acos((na * nb).sum(dim=1, keepdim=True).clamp(-1.0 + 1e-6, 1.0 - 1e-6))
            s = omega.sin().clamp(min=1e-4)
            arc = (1.0 - alpha) * omega / s * tail_a + alpha * omega / s * head_b
            blended = torch.where(s > 1e-4, arc, blended)
        merged = torch.cat([video_a[:, :, :tok_a - overlap], blended, video_b[:, :, overlap:]], dim=2)
        return io.NodeOutput({"samples": merged})
