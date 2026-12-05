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
import os

import folder_paths
from aiohttp import web
from comfy_api.latest import ComfyAPI, io
from nodes import LoadImage
from server import PromptServer

__all__ = ["LoadImage2"]

IMAGE_LIST_ROUTE = "/qq_load_image_2/files"


def _input_image_names():
    input_dir = folder_paths.get_input_directory()
    files = [f for f in os.listdir(input_dir) if os.path.isfile(os.path.join(input_dir, f))]
    return sorted(folder_paths.filter_files_content_types(files, ["image"]))


class LoadImage2(LoadImage):
    """Core Load Image plus the name output of the old Load Image Extra node."""

    @classmethod
    def INPUT_TYPES(s):
        return {"required":
                    {"image": (_input_image_names(), {"image_upload": True})},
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

    def load_image(self, image):
        out_image, out_mask = super().load_image(image)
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
            # On Windows st_ctime is the creation time, so the picker can sort
            # "newest added" separately from "most recently modified".
            "ctime": stat.st_ctime,
            "size": stat.st_size,
        })
    return web.json_response({"files": files})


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