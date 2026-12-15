"""SamplerCustomAdvanced wired for the MiniMax H3 multi-guide chunk pipeline.

SamplerH3Looped replaces the BasicGuider + Separate AV Latent H3 pair: it takes
the model and the Split S2 Guide H3 s2g_out directly, slices the full s2 AV
latent to each chunk's video/audio ranges inside the node, and samples every
chunk in one loop. Each part after the first pins its head to the previous
part's already sampled overlap frames: the tail tokens are cut on the model's
token grid (chunk starts snap to 17-frame token boundaries, so the cuts are
exact) and injected as a guide clip at frame 0 of the chunk's conditioning.
The injected clip always wins over chunk guides that collide with it: guides
inside the overlap and within one 17-frame grid step past it are dropped from
that part's conditioning. The injection reuses the sampled latent directly —
the MiniMax H3 video latent format is unscaled, so sampled tokens are exactly
what keyframe cond latents expect; no decode or re-encode.

The loop_out dict carries every part's sampled AV latent plus the overlap list;
H3ListDecode decodes the parts and merges them in pixel space (each part's
overlap head is already pinned to the previous part's tail, so frames are
simply concatenated).
"""

import bisect

import torch

import comfy.model_management
import comfy.nested_tensor
import comfy.sample
import comfy.utils
import latent_preview
import node_helpers
from comfy.ldm.minimax.model import FRAME_PER_TOKEN
from comfy_api.latest import io
from comfy_extras.nodes_custom_sampler import Guider_Basic

__all__ = ["SamplerH3Looped", "H3ListDecode"]


def _frames_to_tokens(frames):
    """Video latent tokens covering `frames` pixel frames from 0."""
    offsets = [0]
    while offsets[-1] < frames:
        offsets.append(offsets[-1] + FRAME_PER_TOKEN[(len(offsets) - 1) % 5])
    return bisect.bisect_left(offsets, frames)


def _slice_av_latent(av, spec):
    """The full AV latent cut to one chunk's video/audio ranges."""
    samples = av["samples"]
    if not samples.is_nested or len(samples.tensors) != 2:
        raise ValueError("Sampler H3 Looped expects a MiniMax H3 AV latent")
    video, audio = samples.tensors
    t0, t1 = spec.get("video_tokens", (0, video.shape[2]))
    a0, a1 = spec.get("audio_frames", (0, audio.shape[-1]))
    chunk = av.copy()
    chunk["samples"] = comfy.nested_tensor.NestedTensor([
        video[:, :, t0:min(t1, video.shape[2])].clone(),
        audio[..., a0:min(a1, audio.shape[-1])].clone()])
    return chunk


class SamplerH3Looped(io.ComfyNode):
    """Loops the s2 chunks through one node: guide-pinned continuation sampling."""

    DISPLAY_NAME = "Sampler H3 Looped"

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="SamplerH3Looped",
            display_name="Sampler H3 Looped (QQ)",
            category="QQ/sampling/minimax",
            description="SamplerCustomAdvanced for the multi-guide chunk pipeline: the guider is built internally from s2g_in's chunk conditioning (BasicGuider replaced), the full s2 AV latent is sliced to each chunk's video/audio ranges inside the node (Separate AV Latent H3 replaced), and every chunk from Split S2 Guide H3 is sampled in one loop. Each part after the first injects the previous part's already sampled overlap frames as a guide clip at frame 0, so parts continue where the previous one stopped; chunk guides colliding with the injected clip (inside it or within one 17-frame grid step past it) are dropped so the clip wins. loop_out hands the per-part latents and overlap list to List Decode H3.",
            inputs=[
                io.Model.Input("model"),
                io.Dict.Input("s2g_in",
                              tooltip="s2g_out from Split S2 Guide H3: its chunks, positive_s2_p and overlap lists drive the loop."),
                io.Latent.Input("latent",
                                tooltip="The full s2 MiniMax H3 AV latent; sliced to each chunk internally."),
                io.Noise.Input("noise"),
                io.Sampler.Input("sampler"),
                io.Sigmas.Input("sigmas"),
            ],
            outputs=[
                io.Latent.Output(display_name="output",
                                 tooltip="The first part's chunk latent, for decoding or debugging the loop's first pass in isolation."),
                io.Dict.Output(display_name="loop_out",
                               tooltip="latents: every part's sampled AV latent. overlaps: frames each part shares with the previous one. overlap_clips: debug log of each injected head clip (part, frames, tokens, latent). Feed it to List Decode H3."),
            ],
        )

    @classmethod
    def execute(cls, model, s2g_in, latent, noise, sampler, sigmas) -> io.NodeOutput:
        specs = s2g_in["chunks"]
        conds = s2g_in["positive_s2_p"]
        overlaps = s2g_in["overlap"]
        samples = latent["samples"]
        if not samples.is_nested or len(samples.tensors) != 2:
            raise ValueError("Sampler H3 Looped expects a MiniMax H3 AV latent")

        parts = []
        first_out = None
        prev_video = None
        clip_logs = []
        keyframe_logs = []
        for part, spec in enumerate(specs):
            positive = conds[part]
            guider = Guider_Basic(model)
            if part > 0:
                # pin the chunk's head to the previous part's sampled overlap
                # tail, injected as a guide clip anchored at frame 0; the
                # overlap boundary is a token boundary, so the cut is exact
                overlap_frames = overlaps[part]
                ov_tokens = _frames_to_tokens(overlap_frames)
                keyframes = list(positive[0][1].get("minimax_keyframes", []))
                # the clip wins: drop chunk guides inside it or within one
                # 17-frame grid step past its end, where the model would
                # otherwise blend into them across the unpinned gap
                collision_frames = overlap_frames + 17
                keyframes = [kf for kf in keyframes if kf["resolved_frame_index"] >= collision_frames]
                clip_start = prev_video.shape[2] - ov_tokens
                clip_latent = prev_video[:, :, clip_start:].clone()
                keyframes.append({"resolved_frame_index": 0, "latent": clip_latent})
                clip_logs.append({"part": part, "frames": overlap_frames, "tokens": ov_tokens,
                                  "latent": clip_latent})
                positive = node_helpers.conditioning_set_values(positive, {"minimax_keyframes": keyframes})
            keyframe_logs.append([{"frame": kf["resolved_frame_index"],
                                   "tokens": kf["latent"].shape[2] if kf.get("latent") is not None else 0}
                                  for kf in positive[0][1].get("minimax_keyframes", [])])
            guider.set_conds(positive)

            chunk_latent = _slice_av_latent(latent, spec)
            latent_image = comfy.sample.fix_empty_latent_channels(
                guider.model_patcher, chunk_latent["samples"],
                chunk_latent.get("downscale_ratio_spacial", None),
                chunk_latent.get("downscale_ratio_temporal", None))
            chunk_latent["samples"] = latent_image

            callback = latent_preview.prepare_callback(guider.model_patcher, sigmas.shape[-1] - 1, {})
            disable_pbar = not comfy.utils.PROGRESS_BAR_ENABLED
            sampled = guider.sample(noise.generate_noise(chunk_latent), latent_image, sampler, sigmas,
                                    denoise_mask=chunk_latent.get("noise_mask", None), callback=callback,
                                    disable_pbar=disable_pbar, seed=noise.seed)
            sampled = sampled.to(comfy.model_management.intermediate_device())
            parts.append({"samples": sampled})
            if part == 0:
                first_out = {"samples": sampled}
            prev_video = sampled.tensors[0] if sampled.is_nested else sampled

        loop_out = {"latents": parts, "overlaps": list(overlaps),
                    "overlap_clips": clip_logs, "keyframes": keyframe_logs,
                    "chunk": specs[0]["chunk"], "s2_frames": specs[0]["s2_frames"],
                    "split_to": len(specs)}
        return io.NodeOutput(first_out, loop_out)


class H3ListDecode(io.ComfyNode):
    """Decodes the looped parts and merges them into one image batch."""

    DISPLAY_NAME = "List Decode H3"

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="H3ListDecode",
            display_name="List Decode H3 (QQ)",
            category="QQ/video/minimax",
            description="Decode every part from Sampler H3 Looped's loop_out and merge them into one video: each part's first overlap frames repeat the previous part's tail (they were guide-pinned to it during sampling), so the merge is a plain frame concatenation.",
            inputs=[
                io.Vae.Input("vae", tooltip="Video VAE, matching the one the parts were conditioned with."),
                io.Dict.Input("loop_in",
                              tooltip="loop_out from Sampler H3 Looped: latents list and overlaps list."),
            ],
            outputs=[
                io.Image.Output(display_name="images",
                                tooltip="All parts merged: part 1 whole, every following part minus its overlap head, decoded one part at a time."),
            ],
        )

    @classmethod
    def execute(cls, vae, loop_in) -> io.NodeOutput:
        overlaps = loop_in["overlaps"]
        images = []
        for index, av in enumerate(loop_in["latents"]):
            video = av["samples"]
            if video.is_nested:
                video = video.tensors[0]
            frames = vae.decode(video)
            if len(frames.shape) == 5:  # video VAEs decode [B,T,H,W,C]; flatten to frames
                frames = frames.reshape(-1, frames.shape[-3], frames.shape[-2], frames.shape[-1])
            if index > 0:
                frames = frames[overlaps[index]:]
            images.append(frames)
        return io.NodeOutput(torch.cat(images, dim=0))
