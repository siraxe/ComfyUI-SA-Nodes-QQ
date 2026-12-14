"""
SAM3 Masker - Point-click masking using the native ComfyUI SAM3 model.

Loads sam3_int8_conv.safetensors from models/detection (downloads it on first use
if missing) via comfy.sd and runs the same point-prompt segmentation path as the
core SAM3 Detect node.
"""
from typing import List

import folder_paths
import numpy as np
import torch
from PIL import Image

import comfy.model_management
import comfy.sd
import comfy.utils

SAM3_FILE = "sam3_int8_conv.safetensors"
SAM3_URL = "https://huggingface.co/siraxe/Exo2Ego_comfy/resolve/main/models/detection/sam3_int8_conv.safetensors"

# SAM decoder refinement passes (0 = raw point-prompt logits). Measured on real frames:
# mask-prompt refinement passes fragment the mask (4 -> 44 -> 163 connected components),
# so point-click prediction uses the raw decoder output.
REFINE_ITERATIONS = 1

# Cached comfy MODEL, kept across requests so the weights load once
_model = None


def _model_path():
    return folder_paths.get_full_path("detection", SAM3_FILE)


def _download_model() -> str:
    import os

    dst_dir = folder_paths.get_folder_paths("detection")[0]
    os.makedirs(dst_dir, exist_ok=True)
    dst = os.path.join(dst_dir, SAM3_FILE)
    print(f"[SAM3] Downloading {SAM3_URL} to {dst}")
    torch.hub.download_url_to_file(SAM3_URL, dst + ".part")
    os.replace(dst + ".part", dst)
    return dst


def _load_model():
    global _model
    if _model is None:
        path = _model_path()
        if path is None:
            path = _download_model()
        model = comfy.sd.load_diffusion_model(path)
        if model is None:
            raise RuntimeError(f"Failed to load SAM3 model from {path}")
        _model = model
    return _model


def predict_from_points(image, point_coords: List[List[float]], point_labels: List[int]):
    """
    Predict a mask from point prompts.

    Args:
        image: PIL Image or numpy array [H, W, C] in RGB format
        point_coords: List of [x, y] pixel coordinates
        point_labels: List of 1 (foreground) or 0 (background)

    Returns:
        mask: [H, W] numpy array (binary mask)
        score: float confidence
    """
    model = _load_model()
    comfy.model_management.load_model_gpu(model)
    device = comfy.model_management.get_torch_device()
    dtype = model.model.get_dtype()
    sam3_model = model.model.diffusion_model

    if isinstance(image, Image.Image):
        image = np.array(image)
    if image.shape[-1] == 4:
        image = image[:, :, :3]
    height, width = image.shape[:2]

    img = torch.from_numpy(image).float().div(255.0).unsqueeze(0)  # [1, H, W, C]
    frame = comfy.utils.common_upscale(img[..., :3].movedim(-1, 1), 1008, 1008, "bilinear", crop="disabled")
    frame = frame.to(device=device, dtype=dtype)

    coords = [[p[0] / width * 1008, p[1] / height * 1008] for p in point_coords]
    point_inputs = {
        "point_coords": torch.tensor([coords], dtype=dtype, device=device),
        "point_labels": torch.tensor([point_labels], dtype=torch.int32, device=device),
    }

    mask_logit = sam3_model.forward_segment(frame, point_inputs=point_inputs)
    for _ in range(max(0, REFINE_ITERATIONS - 1)):
        mask_logit = sam3_model.forward_segment(frame, mask_inputs=mask_logit)

    mask = torch.nn.functional.interpolate(mask_logit, size=(height, width), mode="bilinear", align_corners=False)
    score = float(torch.sigmoid(mask).max().item())
    return (mask[0, 0] > 0).cpu().numpy(), score
