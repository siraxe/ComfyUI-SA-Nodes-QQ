import inspect
import sys
import re

# Import everything from the nodes directory
from .nodes.nodes import *
from .nodes.power_loaders import *
from .nodes.decode_overlap import *

from .nodes.power_load_video import *
from .nodes.audio import *
from .nodes.power_compare_video import *
from .nodes.chain_edit_video import *
from .nodes.power_spline_editor import *
from .nodes.prepare_refs import *
from .nodes.video_inpaint import *
from .nodes.matanyone2 import *

from .nodes.lora_extract_v2 import *
from .nodes.lora_merge_ltx import *
from .nodes.lora_change import *
from .nodes.lora_combine import *
from .nodes.lora_text import *
from .nodes.math_nodes import *

from .nodes.draw_shapes import *
from .nodes.draw_joints import *
from .nodes.draw_image import *

from .nodes.image_nodes import *
from .nodes.image_nodes_extra import *
from .nodes.image_load_2 import *
from .nodes.image_to_video import *
from .nodes.img_test import *
from .nodes.video_nodes_extra import *
from .nodes.video_experimental import *
from .nodes.wan_first_middle_last import *

from .nodes.vace_utils import *
from .nodes.cache_samples import *
from .nodes.text import *
from .nodes.h3_text import *
from .nodes.h3_masked_guide import *
from .nodes.h3_multi_guide import *
from .nodes.h3_looped_sampler import *
from .nodes.power_crop_image import *
from .nodes.samplers_experimental import *
from .nodes.frames import *
from .nodes.masks import *
from .nodes.groups import *
from .nodes.any_switch import *
from .nodes.seed import *
from .nodes.dataset import *


# Import API endpoints to register routes
from . import api
from .utility.wanvid_api import routes_model_info
from .nodes import trigger_ref_refresh  # Register PrepareRefs backend trigger endpoint

NODE_CONFIG = {}


def to_display_name(name):
    # Split CamelCase/PascalCase into words
    s1 = re.sub('(.)([A-Z][a-z]+)', r'\1 \2', name)
    s2 = re.sub('([a-z0-9])([A-Z])', r'\1 \2', s1)
    return s2


def with_qq_suffix(name):
    return name if name.endswith(" (QQ)") else f"{name} (QQ)"

# Dynamically populate NODE_CONFIG from imported classes
current_module = sys.modules[__name__]
for name, obj in inspect.getmembers(current_module):
    if inspect.isclass(obj):
        module_name = getattr(obj, '__module__', '')
        # Check if the class is defined in one of the modules within the .nodes package or ATI package
        if module_name.startswith(__name__ + '.nodes') or module_name.startswith(__name__ + '.ATI'):
            # --- ADDED CHECK: Exclude classes with "Math" in the name ---
            if "Math" in obj.__name__:
                continue # Skip this class
            # --- END ADDED CHECK ---

            # Basic check for ComfyUI node structure (customize if needed)
            # Support both old-style (INPUT_TYPES/FUNCTION/CATEGORY) and new-style (define_schema/execute) nodes
            is_old_style = hasattr(obj, 'INPUT_TYPES') and hasattr(obj, 'FUNCTION') and hasattr(obj, 'CATEGORY')
            is_new_style = hasattr(obj, 'define_schema') and hasattr(obj, 'execute')
            is_comfy_node = is_old_style or is_new_style
            if is_comfy_node:
                class_name = obj.__name__
                # Allow a node to register under a different key (e.g. to avoid
                # clashing with another pack that already uses the class name).
                node_key = getattr(obj, 'NODE_KEY', class_name)
                # Use explicit Node.DISPLAY_NAME if available, otherwise generate one
                display_name = getattr(obj, 'DISPLAY_NAME', None) or to_display_name(class_name)
                NODE_CONFIG[node_key] = {"class": obj, "name": with_qq_suffix(display_name)}
                
def generate_node_mappings(node_config):
    node_class_mappings = {}
    node_display_name_mappings = {}

    for node_name, node_info in node_config.items():
        node_class_mappings[node_name] = node_info["class"]
        node_display_name_mappings[node_name] = node_info.get("name", node_info["class"].__name__)

    return node_class_mappings, node_display_name_mappings

NODE_CLASS_MAPPINGS, NODE_DISPLAY_NAME_MAPPINGS = generate_node_mappings(NODE_CONFIG)

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]

WEB_DIRECTORY = "./web"

# protovis / svg-path-properties / marked / purify, loaded on demand by the
# spline editor and graph draw extensions. web_async sits next to web/, so the
# automatic /extensions/ static route does not cover it.
from aiohttp import web
from pathlib import Path
from server import PromptServer

PromptServer.instance.app.add_routes([
    web.static("/web_async", (Path(__file__).parent.absolute() / "web_async").as_posix(), append_version=True)
])
