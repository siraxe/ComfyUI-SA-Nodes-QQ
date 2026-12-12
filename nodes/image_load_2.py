"""Load Image 2 (QQ).

The core ``LoadImage`` node (nodes.py) registered under its own node type, with
two additions: a STRING output carrying the selected file's name without
extension (the output of the retired ``LoadImageExtra`` node), and a Nodes 2.0
style image picker on the classic canvas (``web/image_load_2/``).

The picker only lists the ``input`` folder ("imported"), so there is no
All/Imported/Generated split, and it renders its own thumbnail of the selected
file. With Nodes 2.0 enabled it hides itself (``surfaces.vueNode``) and the
native Vue image widget is used instead.

The hidden native COMBO widget stays the source of truth for workflow
serialization and backend execution.
"""

import asyncio
import math
import os
import subprocess
import sys

import torch
import folder_paths
from aiohttp import web
from comfy_api.latest import ComfyAPI, io
from nodes import LoadImage
from server import PromptServer

__all__ = ["LoadImage2"]

IMAGE_LIST_ROUTE = "/qq_load_image_2/files"
IMAGE_OPEN_DIR_ROUTE = "/qq_load_image_2/open_dir"


def _rotate_crop(image, mask, crop_x, crop_y, crop_w, crop_h, angle):
    """Sample the crop box rotated by angle (degrees) around its center, so the
    output is the upright view of the tilted region; black outside the image."""
    height, width = image.shape[-3:-1]
    theta = math.radians(angle)
    cos_a, sin_a = math.cos(theta), math.sin(theta)
    half_w = crop_w * width / 2
    half_h = crop_h * height / 2
    out_w = max(1, int(round(crop_w * width)))
    out_h = max(1, int(round(crop_h * height)))
    grid_theta = torch.tensor(
        [[2 * cos_a * half_w / width, -2 * sin_a * half_h / width, 2 * crop_x - 1 + 1 / width],
         [2 * sin_a * half_w / height, 2 * cos_a * half_h / height, 2 * crop_y - 1 + 1 / height]],
        dtype=torch.float32, device=image.device,
    ).unsqueeze(0).expand(image.shape[0], 2, 3)
    grid = torch.nn.functional.affine_grid(
        grid_theta, (image.shape[0], 1, out_h, out_w), align_corners=False,
    ).to(dtype=image.dtype)
    rotated = torch.nn.functional.grid_sample(
        image.permute(0, 3, 1, 2), grid, padding_mode="zeros", align_corners=False,
    ).permute(0, 2, 3, 1)
    if mask.shape[-2:] == (height, width):
        mask = torch.nn.functional.grid_sample(
            mask.unsqueeze(1), grid, padding_mode="zeros", align_corners=False,
        ).squeeze(1)
    return rotated, mask


def _input_image_names():
    input_dir = folder_paths.get_input_directory()
    files = [f for f in os.listdir(input_dir) if os.path.isfile(os.path.join(input_dir, f))]
    return sorted(folder_paths.filter_files_content_types(files, ["image"]))


class LoadImage2(LoadImage):
    """Core Load Image plus the name output of the old Load Image Extra node."""

    @classmethod
    def INPUT_TYPES(s):
        return {"required":
                    {"image": (_input_image_names(), {"image_upload": True}),
                     # Crop box, normalized center + size, driven by the picker's
                     # crop overlay (the native widgets for these are hidden).
                     "crop_enabled": ("BOOLEAN", {"default": False}),
                     "crop_x": ("FLOAT", {"default": 0.5, "min": 0, "max": 1, "step": 0.01}),
                     "crop_y": ("FLOAT", {"default": 0.5, "min": 0, "max": 1, "step": 0.01}),
                     "crop_w": ("FLOAT", {"default": 1.0, "min": 0.05, "max": 1, "step": 0.01}),
                     "crop_h": ("FLOAT", {"default": 1.0, "min": 0.05, "max": 1, "step": 0.01}),
                     "crop_angle": ("FLOAT", {"default": 0.0, "min": -180.0, "max": 180.0, "step": 0.1}),
                    },
                }

    CATEGORY = "image"
    ESSENTIALS_CATEGORY = "Basics"
    SEARCH_ALIASES = ["load image 2", "load image qq", "import image", "image input", "upload image", "read image", "image loader"]

    # Registered under this key by the pack's __init__.py (the class name is the
    # default, so NODE_KEY is only here to make the key explicit).
    NODE_KEY = "LoadImage2"
    DISPLAY_NAME = "Load Image 2 (QQ)"

    RETURN_TYPES = ("IMAGE", "MASK", "STRING")
    RETURN_NAMES = ("IMAGE", "MASK", "name")

    # IS_CHANGED is called with every widget input as a kwarg; the inherited
    # core signature only accepts `image`, which would raise and mark the node
    # always-changed (NaN fingerprint). Crop values are part of the input
    # signature separately, so only the file needs to be fingerprinted here.
    @classmethod
    def IS_CHANGED(s, image, crop_enabled=False, crop_x=0.5, crop_y=0.5, crop_w=1.0, crop_h=1.0, crop_angle=0.0):
        return super().IS_CHANGED(image)

    def load_image(self, image, crop_enabled=False, crop_x=0.5, crop_y=0.5, crop_w=1.0, crop_h=1.0, crop_angle=0.0):
        out_image, out_mask = super().load_image(image)
        if crop_enabled:
            height, width = out_image.shape[-3:-1]
            if abs(crop_angle) > 1e-6:
                out_image, out_mask = _rotate_crop(
                    out_image, out_mask, crop_x, crop_y, crop_w, crop_h, crop_angle)
            else:
                left = max(0, int(round((crop_x - crop_w / 2) * width)))
                top = max(0, int(round((crop_y - crop_h / 2) * height)))
                right = min(width, int(round((crop_x + crop_w / 2) * width)))
                bottom = min(height, int(round((crop_y + crop_h / 2) * height)))
                out_image = out_image[..., top:bottom, left:right, :]
                # Real masks share the image dimensions; the no-alpha placeholder
                # mask is small and unrelated, so it is left alone.
                if out_mask.shape[-2:] == (height, width):
                    out_mask = out_mask[..., top:bottom, left:right]
        return (out_image, out_mask, os.path.splitext(os.path.basename(image))[0])


# Timestamps for the picker's Latest / Newest / Oldest sort modes; the combo
# list served through object_info only carries names.
@PromptServer.instance.routes.get(IMAGE_LIST_ROUTE)
async def qq_load_image_2_files(request):
    input_dir = folder_paths.get_input_directory()
    files = []
    for name in _input_image_names():
        stat = os.stat(os.path.join(input_dir, name))
        files.append({
            "name": name,
            "mtime": stat.st_mtime,
            "size": stat.st_size,
        })
    return web.json_response({"files": files})


# Shift+click in the picker deletes the file from the input folder permanently
# (no recycle bin). Only top-level input files are deletable, matching the list
# served above; the name is reduced to a basename so path escapes are impossible.
@PromptServer.instance.routes.delete(IMAGE_LIST_ROUTE)
async def qq_load_image_2_delete(request):
    name = os.path.basename(request.query.get("name") or "")
    if not name:
        return web.json_response({"error": "No file name given"}, status=400)

    path = os.path.join(folder_paths.get_input_directory(), name)
    if not os.path.isfile(path):
        return web.json_response({"error": f"File not found: {name}"}, status=404)

    try:
        os.remove(path)
    except OSError as e:
        return web.json_response({"error": f"Could not delete {name}: {e}"}, status=500)
    return web.json_response({"deleted": name})


# Open the picker's image directory in the OS file manager.
@PromptServer.instance.routes.post(IMAGE_OPEN_DIR_ROUTE)
async def qq_load_image_2_open_dir(request):
    input_dir = folder_paths.get_input_directory()
    if sys.platform == "win32":
        os.startfile(input_dir)
    else:
        subprocess.Popen(["open" if sys.platform == "darwin" else "xdg-open", input_dir])
    return web.json_response({"opened": input_dir})


# The old "Load Image Extra" node was retired in favour of LoadImage2, which now
# also outputs the image name. Register a replacement so existing workflows that
# still reference it keep working.
async def _register_load_image_extra_replacement():
    await ComfyAPI().node_replacement.register(
        io.NodeReplace(
            new_node_id="LoadImage2",
            old_node_id="LoadImageExtra",
            old_widget_ids=["image"],
            input_mapping=[{"new_id": "image", "old_id": "image"}],
            output_mapping=[{"new_idx": i, "old_idx": i} for i in range(3)],
        )
    )


# Custom nodes are imported while ComfyUI's event loop is already running, so
# queue the registration for when control returns to it.
asyncio.get_running_loop().create_task(_register_load_image_extra_replacement())