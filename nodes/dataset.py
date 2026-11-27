"""Dataset Pair Save (QQ)

Lets the user review a generated "before"/"after" pair and save it as a
dataset sample with one click.

Execution never writes into the output directory: the two current images are
written to ComfyUI's temp directory and returned to the frontend as UI
previews. The Save button in the node then calls /sa_dataset/save, which
copies the previews to:

    <directory>/<subdir>/<name>_0001.png          (after)
    <directory>/<subdir>/control/<name>_0001.png  (before)

If the optional "caption" string input is attached and non-empty, a
<directory>/<subdir>/<name>_0001.txt with the caption text is written next
to the main image as well.

With the "autosave" toggle enabled, the pair (and caption) is written
directly during graph execution - no Save button press needed - so a
queued batch is saved automatically.

The "after" input is optional: without it only the "before" image is
saved, directly as <name>_NNNN.png in the target folder (no control
copy and no control folder is created).

The numeric suffix is picked by scanning the existing files (both the main
and the control folder) so an existing pair is never overwritten.
"""

import os
import re
import shutil
import threading
import uuid

import numpy as np
import folder_paths
from PIL import Image

from aiohttp import web
from server import PromptServer


SAVE_ROUTE = "/sa_dataset/save"

_INVALID_FILENAME_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_SAVE_LOCK = threading.Lock()


def _sanitize_name(name):
    """Turn the user supplied name into a safe file name (without extension)."""
    name = os.path.basename(str(name or "").strip().replace("\\", "/"))
    if name.lower().endswith(".png"):
        name = name[:-4]
    name = _INVALID_FILENAME_CHARS.sub("_", name).strip(" .")
    return name or "image"


def _normalize_subdir_parts(subdir):
    """Split an optional sub folder into safe path components."""
    parts = []
    for part in str(subdir or "").replace("\\", "/").split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            raise ValueError("subdir must not contain '..'")
        cleaned = _INVALID_FILENAME_CHARS.sub("_", part).strip(" .")
        if cleaned:
            parts.append(cleaned)
    return parts


def _resolve_base_directory(directory):
    """Resolve the directory widget to an absolute path.

    Empty -> ComfyUI output directory. Relative paths are resolved against
    the output directory. Missing folders are created when saving.
    """
    directory = str(directory or "").strip()
    if not directory:
        directory = folder_paths.get_output_directory()
    directory = os.path.expanduser(directory)
    if not os.path.isabs(directory):
        directory = os.path.join(folder_paths.get_output_directory(), directory)
    return os.path.abspath(directory)


def _is_within(root, path):
    try:
        root = os.path.abspath(root)
        path = os.path.abspath(path)
        return os.path.commonpath([root, path]) == root
    except ValueError:
        return False


def _resolve_temp_preview(info):
    """Resolve a UI image descriptor back to a file inside the temp folder."""
    if not isinstance(info, dict):
        raise ValueError("missing preview image info")
    if str(info.get("type", "temp")) != "temp":
        raise ValueError("only temp preview images can be saved")

    filename = os.path.basename(str(info.get("filename", "") or "").replace("\\", "/"))
    subfolder = str(info.get("subfolder", "") or "")
    temp_root = folder_paths.get_temp_directory()
    path = os.path.abspath(os.path.join(temp_root, subfolder, filename))

    if not filename or not _is_within(temp_root, path) or not os.path.isfile(path):
        raise ValueError("preview image not found")
    return path


def _next_index(folders, name):
    """Return the first free _NNNN suffix by scanning the target folders."""
    pattern = re.compile(rf"^{re.escape(name)}_(\d+)\.png$", re.IGNORECASE)
    max_index = 0
    for folder in folders:
        try:
            entries = os.listdir(folder)
        except FileNotFoundError:
            continue
        for entry in entries:
            match = pattern.match(entry)
            if match:
                max_index = max(max_index, int(match.group(1)))
    return max_index + 1


def _save_pair_files(out_dir, control_dir, name, before_src, after_src=None, caption=None):
    """Copy the sample into out_dir under a free numeric suffix.

    With after_src:  before_src -> control/<stem>.png, after_src -> <stem>.png
    Without after_src (single mode): before_src -> <stem>.png directly, no
    control copy and the control folder is not created.
    Optional caption -> <stem>.txt next to the main image (outside control/).

    Returns (stem, index, main_dst, before_dst_or_None, caption_dst_or_None).
    """
    with _SAVE_LOCK:
        single = after_src is None
        os.makedirs(out_dir, exist_ok=True)
        if not single:
            os.makedirs(control_dir, exist_ok=True)

        folders = [out_dir] if single else [out_dir, control_dir]
        index = _next_index(folders, name)
        while True:
            stem = f"{name}_{index:04d}"
            main_dst = os.path.join(out_dir, stem + ".png")
            if single:
                targets = [main_dst]
                before_dst = None
            else:
                before_dst = os.path.join(control_dir, stem + ".png")
                targets = [before_dst, main_dst]
            if not any(os.path.exists(p) for p in targets):
                break
            index += 1

        if single:
            shutil.copyfile(before_src, main_dst)
        else:
            shutil.copyfile(before_src, before_dst)
            shutil.copyfile(after_src, main_dst)

        # Optional caption -> .txt next to the main image (outside control/).
        caption_dst = None
        if isinstance(caption, str) and caption.strip():
            caption_dst = os.path.join(out_dir, stem + ".txt")
            with open(caption_dst, "w", encoding="utf-8") as fh:
                fh.write(caption)

    return stem, index, main_dst, before_dst, caption_dst


def _tensor_to_pil(image):
    """Convert a ComfyUI IMAGE tensor ([B,H,W,C], 0..1) to PIL."""
    if hasattr(image, "detach"):
        image = image.detach().cpu()
    if hasattr(image, "numpy"):
        image = image.numpy()

    arr = np.asarray(image)
    if arr.ndim == 4:
        arr = arr[0]  # first image of the batch
    if arr.ndim == 2:
        arr = np.stack([arr] * 3, axis=-1)
    if arr.ndim != 3 or arr.shape[-1] not in (1, 3, 4):
        raise ValueError(f"unsupported image shape: {arr.shape}")
    if arr.shape[-1] == 1:
        arr = np.repeat(arr, 3, axis=-1)

    arr = np.clip(arr.astype(np.float32) * 255.0, 0, 255).astype(np.uint8)
    mode = "RGBA" if arr.shape[-1] == 4 else "RGB"
    return Image.fromarray(arr, mode=mode)


def _relative_display_path(path, base):
    try:
        return os.path.relpath(path, base).replace("\\", "/")
    except ValueError:
        return path.replace("\\", "/")


class DatasetPairSave:
    """Preview a before/after pair and save it into a dataset folder on demand.

    The node has no outputs: it is an OUTPUT_NODE, so the graph still runs it
    like a Save/Preview node, but nothing is written to the output folder
    until the Save button in the node's UI is pressed.
    """

    OUTPUT_NODE = True
    RETURN_TYPES = ()
    RETURN_NAMES = ()
    FUNCTION = "preview_pair"
    CATEGORY = "WanVideoWrapper_QQ/dataset"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "directory": ("STRING", {
                    "default": folder_paths.get_output_directory(),
                    "multiline": False,
                    "tooltip": "Base directory (defaults to ComfyUI's output folder). "
                               "Relative paths are resolved against the output folder.",
                }),
                "subdir": ("STRING", {
                    "default": "",
                    "multiline": False,
                    "tooltip": "Optional sub folder created inside 'directory'. "
                               "Leave empty to save directly in 'directory'; nested "
                               "paths like 'set_a/portraits' are allowed.",
                }),
                "name": ("STRING", {
                    "default": "image",
                    "multiline": False,
                    "tooltip": "Base file name. A _0001, _0002, ... suffix is added "
                               "automatically by scanning the target folders.",
                }),
                "autosave": ("BOOLEAN", {
                    "default": False,
                    "tooltip": "When enabled, every queued run is written to the "
                               "dataset folder immediately (no Save button press), "
                               "which allows unattended batch saving.",
                }),
                "before": ("IMAGE",),
            },
            "optional": {
                "after": ("IMAGE",),
                "caption": ("STRING", {
                    "default": "",
                    "multiline": True,
                    "tooltip": "Optional caption text. When connected and non-empty, "
                               "pressing Save also writes a .txt file with the same "
                               "name as the main image, next to it.",
                }),
            },
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        # Always refresh the temp previews on every queue.
        return float("nan")

    def preview_pair(self, directory, subdir, name, before, after=None, caption=None, autosave=False):
        temp_dir = folder_paths.get_temp_directory()
        os.makedirs(temp_dir, exist_ok=True)

        token = uuid.uuid4().hex[:12]
        before_info = self._write_preview(before, temp_dir, f"sa_dataset_{token}_before.png", "before")
        after_info = None
        if after is not None:
            after_info = self._write_preview(after, temp_dir, f"sa_dataset_{token}_after.png", "after")

        # Send the caption along with the previews so the frontend's Save
        # button can pass it back to /sa_dataset/save (captured at queue
        # time, consistent with the images). It is embedded in the image
        # info dict as well, so it survives even if the browser runs a
        # cached extension script that doesn't forward the "caption" ui key.
        caption_text = str(caption or "")
        if caption_text:
            before_info["caption"] = caption_text

        ui = {
            "dataset_images": [info for info in (before_info, after_info) if info],
            "caption": caption_text,
        }

        if autosave:
            try:
                base_dir = _resolve_base_directory(directory)
                subdir_parts = _normalize_subdir_parts(subdir)
                safe_name = _sanitize_name(name)
                out_dir = os.path.join(base_dir, *subdir_parts)
                control_dir = os.path.join(out_dir, "control")
                stem, index, main_dst, before_dst, caption_dst = _save_pair_files(
                    out_dir, control_dir, safe_name,
                    os.path.join(temp_dir, before_info["filename"]),
                    after_src=os.path.join(temp_dir, after_info["filename"]) if after_info else None,
                    caption=caption,
                )
                ui["autosave_result"] = {
                    "name": stem,
                    "directory": base_dir,
                    "after": _relative_display_path(main_dst, base_dir),
                    "before": _relative_display_path(before_dst, base_dir) if before_dst else None,
                    "caption": _relative_display_path(caption_dst, base_dir) if caption_dst else None,
                }
            except Exception as exc:
                ui["autosave_error"] = str(exc)

        return {"ui": ui}

    @staticmethod
    def _write_preview(image, temp_dir, filename, role):
        _tensor_to_pil(image).save(os.path.join(temp_dir, filename), format="PNG")
        return {
            "filename": filename,
            "subfolder": "",
            "type": "temp",
            "role": role,
        }


@PromptServer.instance.routes.post(SAVE_ROUTE)
async def sa_dataset_save(request):
    """Copy the last previewed before/after pair into the dataset folder.

    Request JSON:
        {
            "directory": "...",
            "subdir": "...",
            "name": "...",
            "before": {"filename": "...", "subfolder": "", "type": "temp"},
            "after":  {"filename": "...", "subfolder": "", "type": "temp"},
            "caption": "optional caption text (written as <name>.txt)"
        }

    "after" is optional: without it only the "before" image is saved,
    directly as <name>.png in the target folder (no control copy).
    """
    try:
        data = await request.json()
    except Exception:
        return web.json_response({"error": "invalid JSON"}, status=400)

    try:
        before_src = _resolve_temp_preview(data.get("before"))
        after_info = data.get("after")
        after_src = _resolve_temp_preview(after_info) if after_info else None

        base_dir = _resolve_base_directory(data.get("directory"))
        subdir_parts = _normalize_subdir_parts(data.get("subdir"))
        name = _sanitize_name(data.get("name"))

        out_dir = os.path.join(base_dir, *subdir_parts)
        control_dir = os.path.join(out_dir, "control")

        # Caption sent as a top-level field by the current frontend; also
        # accept it embedded in the "before" image info (older/cached
        # frontend scripts forward that dict untouched).
        caption = data.get("caption")
        if not (isinstance(caption, str) and caption.strip()):
            before_info = data.get("before")
            if isinstance(before_info, dict):
                caption = before_info.get("caption")

        stem, index, main_dst, before_dst, caption_dst = _save_pair_files(
            out_dir, control_dir, name, before_src, after_src=after_src,
            caption=caption)

        response = {
            "success": True,
            "name": stem,
            "index": index,
            "directory": base_dir,
            "after": _relative_display_path(main_dst, base_dir),
            "single": after_src is None,
        }
        if before_dst:
            response["before"] = _relative_display_path(before_dst, base_dir)
        if caption_dst:
            response["caption"] = _relative_display_path(caption_dst, base_dir)
        return web.json_response(response)
    except Exception as exc:
        return web.json_response({"error": str(exc)}, status=400)


NODE_CLASS_MAPPINGS = {
    "DatasetPairSave": DatasetPairSave,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "DatasetPairSave": "Dataset Pair Save (QQ)",
}
