# LoRA rank resizing machinery, kept in sync with ComfyUI-KJNodes' LoraReduceRank
# (kohya sd-scripts resize_lora.py based). Self-contained so QQ nodes do not
# depend on KJNodes being installed.

import torch
import comfy.model_management
import comfy.utils
import logging
from tqdm import tqdm
import numpy as np

device = comfy.model_management.get_torch_device()

# Convert LoRA to different rank approximation (should only be used to go to lower rank)
# This code is based off the extract_lora_from_models.py file which is based on https://github.com/cloneofsimo/lora/blob/develop/lora_diffusion/cli_svd.py
# Thanks to cloneofsimo

# This version is based on
# https://github.com/kohya-ss/sd-scripts/blob/main/networks/resize_lora.py

MIN_SV = 1e-6

LORA_DOWN_UP_FORMATS = [
    ("lora_down", "lora_up"),  # sd-scripts LoRA
    ("lora_A", "lora_B"),  # PEFT LoRA
    ("down", "up"),  # ControlLoRA
]

# ─── Layer classification (borrowed from resize_lora.py, H3-style) ─────────

LAYER_PATTERNS = {
    "attn":    ["attn."],
    "mlp":     ["mlp.", "ffn."],
    "adaln":   ["adaln_proj", "adaln_t_table"],
    "final":   ["final_layer"],
    "tr":      ["token_refiner"],
    "patch":   ["patch_proj"],
}

ALL_CATEGORIES = list(LAYER_PATTERNS.keys()) + ["other"]


def classify_layer(base_name: str) -> str:
    """Normalize both sides to dots and match patterns. Handles kohya
    underscore-flattened names (lora_unet_blocks_0_mlp_fc1) and PEFT
    dot names (blocks.0.mlp.fc1) uniformly."""
    name = base_name.lower().replace("_", ".")  # normalize kohya underscores
    for category, patterns in LAYER_PATTERNS.items():
        for p in patterns:
            if p.replace("_", ".") in name:
                return category
    return "other"

# Indexing functions
def index_sv_cumulative(S, target):
    original_sum = float(torch.sum(S))
    cumulative_sums = torch.cumsum(S, dim=0) / original_sum
    index = int(torch.searchsorted(cumulative_sums, target)) + 1
    index = max(1, min(index, len(S) - 1))

    return index


def index_sv_fro(S, target):
    S_squared = S.pow(2)
    S_fro_sq = float(torch.sum(S_squared))
    sum_S_squared = torch.cumsum(S_squared, dim=0) / S_fro_sq
    index = int(torch.searchsorted(sum_S_squared, target**2)) + 1
    index = max(1, min(index, len(S) - 1))

    return index


def index_sv_ratio(S, target):
    max_sv = S[0]
    min_sv = max_sv / target
    index = int(torch.sum(S > min_sv).item())
    index = max(1, min(index, len(S) - 1))

    return index


def index_sv_knee(S, sensitivity=1.0):
    """Find the knee/elbow point in the singular value curve.
    Uses the Kneedle method: normalizes the curve to [0,1] on both axes,
    then finds the point with maximum distance from a reference line.

    sensitivity controls the aggressiveness:
      1.0 = standard knee point
      < 1.0 = more aggressive (lower rank), e.g. 0.5 roughly halves the knee rank
      > 1.0 = more conservative (higher rank)
    The reference line tilts based on sensitivity: at lower values,
    the line favors keeping fewer singular values."""
    n = len(S)
    if n <= 2:
        return 1

    S_np = S.cpu().float().numpy()

    # Normalize x and y to [0, 1]
    x = np.linspace(0, 1, n)
    y = (S_np - S_np[-1]) / (S_np[0] - S_np[-1] + 1e-10)

    # Reference line from (0, 1) to (1, 1-sensitivity)
    # At sensitivity=1.0: line goes (0,1)->(1,0), standard kneedle
    # At sensitivity=0.5: line goes (0,1)->(1,0.5), steeper = more aggressive
    y_line = 1.0 - sensitivity * x

    # Signed distance: positive means curve is above the line (keep)
    distances = y - y_line

    # Find the point of maximum positive distance
    index = int(np.argmax(distances))
    index = max(1, min(index, n - 1))
    return index


# Modified from Kohaku-blueleaf's extract/merge functions
def _svd_extract(weight_2d, lora_rank, dynamic_method, dynamic_param, device, scale=1, min_sv_ratio=0.0, rank_floor=1):
    """Shared SVD extraction for both linear and conv weights.
    Dynamic mode: single full SVD (need all singular values for rank selection).
    Disabled mode: svd_lowrank only (rank is known, much faster for large matrices)."""
    weight_2d = weight_2d.to(device)
    if weight_2d.dtype != torch.float32:
        weight_2d = weight_2d.float()

    if dynamic_method and dynamic_method != "disabled":
        # Full SVD: we need all singular values for dynamic rank selection,
        # and we reuse U/Vh directly — one SVD, no wasted work
        U, S, Vh = torch.linalg.svd(weight_2d, full_matrices=False)
        param_dict = rank_resize(S, lora_rank, dynamic_method, dynamic_param, scale, rank_floor=rank_floor)
        lora_rank = param_dict["new_rank"]
        U = U[:, :lora_rank]
        S = S[:lora_rank]
        Vh = Vh[:lora_rank, :]
    else:
        # Randomized lowrank SVD: only compute top-k, much faster when rank << min(m,n)
        U, S, V = torch.svd_lowrank(weight_2d, q=lora_rank, niter=7)
        Vh = V.t()
        param_dict = {"new_rank": lora_rank, "new_alpha": float(scale * lora_rank)}
        del V

    # Noise floor: zero out singular values below a ratio of the max (borrowed from resize_lora.py)
    if min_sv_ratio > 0.0 and S.numel() > 0:
        S = S.clone()
        S[S < S[0] * min_sv_ratio] = 0.0

    sqrt_S = torch.diag(torch.sqrt(S))
    U = U @ sqrt_S
    Vh = sqrt_S @ Vh

    return U, Vh, param_dict


def extract_conv(weight, lora_rank, dynamic_method, dynamic_param, device, scale=1, min_sv_ratio=0.0, rank_floor=1):
    out_size, in_size, kernel_size, _ = weight.size()

    U, Vh, param_dict = _svd_extract(
        weight.reshape(out_size, -1), lora_rank, dynamic_method, dynamic_param, device, scale, min_sv_ratio=min_sv_ratio, rank_floor=rank_floor
    )
    lora_rank = param_dict["new_rank"]

    param_dict["lora_down"] = Vh.reshape(lora_rank, in_size, kernel_size, kernel_size).cpu()
    param_dict["lora_up"] = U.reshape(out_size, lora_rank, 1, 1).cpu()
    del U, Vh, weight
    return param_dict


def extract_linear(weight, lora_rank, dynamic_method, dynamic_param, device, scale=1, min_sv_ratio=0.0, rank_floor=1):
    out_size, in_size = weight.size()

    U, Vh, param_dict = _svd_extract(
        weight, lora_rank, dynamic_method, dynamic_param, device, scale, min_sv_ratio=min_sv_ratio, rank_floor=rank_floor
    )
    lora_rank = param_dict["new_rank"]

    param_dict["lora_down"] = Vh.reshape(lora_rank, in_size).cpu()
    param_dict["lora_up"] = U.reshape(out_size, lora_rank).cpu()
    del U, Vh, weight
    return param_dict


def extract_linear_factored(lora_down, lora_up, lora_rank, dynamic_method, dynamic_param, device, scale=1, min_sv_ratio=0.0, rank_floor=1):
    """SVD of lora_up @ lora_down without materializing the product.

    up @ down == Qu @ (Ru @ Rd.T) @ Qd.T, so the singular values of the merged
    weight are those of the small rank x rank core. Exact, and peak memory is the
    two thin QRs instead of out_size x in_size.
    """
    down = lora_down.to(device).float()
    up = lora_up.to(device).float()
    out_size, in_size = up.shape[0], down.shape[1]

    Qu, Ru = torch.linalg.qr(up)
    Qd, Rd = torch.linalg.qr(down.transpose(0, 1))
    U, S, Vh = torch.linalg.svd(Ru @ Rd.transpose(0, 1), full_matrices=False)

    if min_sv_ratio > 0.0 and S.numel() > 0:
        S = S.clone()
        S[S < S[0] * min_sv_ratio] = 0.0

    if dynamic_method and dynamic_method != "disabled":
        param_dict = rank_resize(S, lora_rank, dynamic_method, dynamic_param, scale, rank_floor=rank_floor)
        lora_rank = param_dict["new_rank"]
    else:
        lora_rank = min(lora_rank, S.numel())
        param_dict = {"new_rank": lora_rank, "new_alpha": float(scale * lora_rank)}

    sqrt_S = torch.sqrt(S[:lora_rank])
    U = (Qu @ U[:, :lora_rank]) * sqrt_S
    Vh = sqrt_S.unsqueeze(1) * (Vh[:lora_rank] @ Qd.transpose(0, 1))

    param_dict["lora_down"] = Vh.reshape(lora_rank, in_size).cpu()
    param_dict["lora_up"] = U.reshape(out_size, lora_rank).cpu()
    del U, S, Vh, Qu, Ru, Qd, Rd, up, down
    return param_dict


def merge_conv(lora_down, lora_up, device):
    in_rank, in_size, kernel_size, k_ = lora_down.shape
    out_size, out_rank, _, _ = lora_up.shape
    assert in_rank == out_rank and kernel_size == k_, f"rank {in_rank} {out_rank} or kernel {kernel_size} {k_} mismatch"

    lora_down = lora_down.to(device)
    lora_up = lora_up.to(device)

    merged = lora_up.reshape(out_size, -1) @ lora_down.reshape(in_rank, -1)
    weight = merged.reshape(out_size, in_size, kernel_size, kernel_size)
    del lora_up, lora_down
    return weight


def merge_linear(lora_down, lora_up, device):
    in_rank, in_size = lora_down.shape
    out_size, out_rank = lora_up.shape
    assert in_rank == out_rank, f"rank {in_rank} {out_rank} mismatch"

    lora_down = lora_down.to(device)
    lora_up = lora_up.to(device)

    weight = lora_up @ lora_down
    del lora_up, lora_down
    return weight


def merge_conv3d(lora_down, lora_up, device):
    in_rank, in_size, kD, kH, kW = lora_down.shape
    out_size, out_rank, _, _, _ = lora_up.shape
    assert in_rank == out_rank, f"rank {in_rank} {out_rank} mismatch"

    lora_down = lora_down.to(device)
    lora_up = lora_up.to(device)

    merged = lora_up.reshape(out_size, -1) @ lora_down.reshape(in_rank, -1)
    weight = merged.reshape(out_size, in_size, kD, kH, kW)
    del lora_up, lora_down
    return weight


def extract_conv3d(weight, lora_rank, dynamic_method, dynamic_param, device, scale=1, min_sv_ratio=0.0, rank_floor=1):
    out_size, in_size, kD, kH, kW = weight.size()

    U, Vh, param_dict = _svd_extract(
        weight.reshape(out_size, -1), lora_rank, dynamic_method, dynamic_param, device, scale, min_sv_ratio=min_sv_ratio, rank_floor=rank_floor
    )
    lora_rank = param_dict["new_rank"]

    param_dict["lora_down"] = Vh.reshape(lora_rank, in_size, kD, kH, kW).cpu()
    param_dict["lora_up"] = U.reshape(out_size, lora_rank, 1, 1, 1).cpu()
    del U, Vh, weight
    return param_dict


# Calculate new rank


def rank_resize(S, rank, dynamic_method, dynamic_param, scale=1, rank_floor=1):
    param_dict = {}

    if dynamic_method == "sv_ratio":
        # Calculate new dim and alpha based off ratio
        new_rank = index_sv_ratio(S, dynamic_param) + 1
        new_alpha = float(scale * new_rank)

    elif dynamic_method == "sv_cumulative":
        # Calculate new dim and alpha based off cumulative sum
        new_rank = index_sv_cumulative(S, dynamic_param) + 1
        new_alpha = float(scale * new_rank)

    elif dynamic_method == "sv_fro":
        # Calculate new dim and alpha based off sqrt sum of squares
        new_rank = index_sv_fro(S, dynamic_param) + 1
        new_alpha = float(scale * new_rank)

    elif dynamic_method == "sv_knee":
        # Knee/elbow detection in singular value curve
        new_rank = index_sv_knee(S, dynamic_param) + 1
        new_alpha = float(scale * new_rank)
    else:
        new_rank = rank
        new_alpha = float(scale * new_rank)

    if S[0] <= MIN_SV:  # Zero matrix, set dim to 1
        new_rank = 1
        new_alpha = float(scale * new_rank)
    elif new_rank > rank:  # cap max rank at rank
        new_rank = rank
        new_alpha = float(scale * new_rank)

    # Rank floor: never collapse below this rank for dynamic modes (borrowed from resize_lora.py)
    if dynamic_method and dynamic_method != "disabled" and rank_floor > 1:
        new_rank = max(new_rank, rank_floor)
        new_alpha = float(scale * new_rank)

    # Calculate resize info
    s_sum = torch.sum(torch.abs(S))
    s_rank = torch.sum(torch.abs(S[:new_rank]))

    S_squared = S.pow(2)
    s_fro = torch.sqrt(torch.sum(S_squared))
    s_red_fro = torch.sqrt(torch.sum(S_squared[:new_rank]))
    fro_percent = float(s_red_fro / s_fro)

    param_dict["new_rank"] = new_rank
    param_dict["new_alpha"] = new_alpha
    param_dict["sum_retained"] = (s_rank) / s_sum
    param_dict["fro_retained"] = fro_percent
    param_dict["max_ratio"] = S[0] / S[new_rank - 1]

    return param_dict


def resize_lora_model(lora_sd, new_rank, save_dtype, device, dynamic_method, dynamic_param, verbose,
                      category_filter=None, category_mode="exclude", rank_multipliers=None,
                      min_sv_ratio=0.0, rank_floor=1, alpha_scale=1.0):
    """resize_lora_model with borrowed extras from resize_lora.py:
    - category_filter/category_mode: drop entire modules by layer category (pruning)
    - rank_multipliers: per-category rank scaling, e.g. {"mlp": 0.5, "adaln": 0.25}
    - min_sv_ratio: zero singular values below this ratio of the max (noise floor)
    - rank_floor: dynamic modes never collapse below this rank
    - alpha_scale: multiplies every output alpha (bakes a strength change into the file;
      also applied to passthrough modules so the scale is uniform)
    """
    max_old_rank = None
    new_alpha = None
    verbose_str = "\n"
    fro_list = []
    rank_list = []
    fid_list = []
    dropped_by_cat = {}
    passthrough_count = 0
    rank_multipliers = rank_multipliers or {}

    if dynamic_method:
        logging.info(f"Dynamically determining new alphas and dims based off {dynamic_method}: {dynamic_param}, max rank is {new_rank}")

    lora_down_weight = None
    lora_up_weight = None

    o_lora_sd = lora_sd.copy()
    block_down_name = None
    block_up_name = None

    total_keys = len([k for k in lora_sd if k.endswith(".weight")])

    pbar = comfy.utils.ProgressBar(total_keys)
    for key, value in tqdm(lora_sd.items(), leave=True, desc="Resizing LoRA weights"):
        key_parts = key.split(".")
        block_down_name = None
        for _format in LORA_DOWN_UP_FORMATS:
            # Currently we only match lora_down_name in the last two parts of key
            # because ("down", "up") are general words and may appear in block_down_name
            if len(key_parts) >= 2 and _format[0] == key_parts[-2]:
                block_down_name = ".".join(key_parts[:-2])
                lora_down_name = "." + _format[0]
                lora_up_name = "." + _format[1]
                weight_name = "." + key_parts[-1]
                break
            if len(key_parts) >= 1 and _format[0] == key_parts[-1]:
                block_down_name = ".".join(key_parts[:-1])
                lora_down_name = "." + _format[0]
                lora_up_name = "." + _format[1]
                weight_name = ""
                break

        if block_down_name is None:
            # This parameter is not lora_down
            continue

        # Now weight_name can be ".weight" or ""
        # Find corresponding lora_up and alpha
        block_up_name = block_down_name
        lora_down_weight = value
        lora_up_weight = lora_sd.get(block_up_name + lora_up_name + weight_name, None)
        lora_alpha = lora_sd.get(block_down_name + ".alpha", None)

        weights_loaded = lora_down_weight is not None and lora_up_weight is not None

        if weights_loaded:

            conv2d = len(lora_down_weight.size()) == 4
            conv3d = len(lora_down_weight.size()) == 5
            old_rank = lora_down_weight.size()[0]
            max_old_rank = max(max_old_rank or 0, old_rank)

            # ── Category filter: drop modules entirely (pruning) ──
            category = classify_layer(block_down_name)
            if category_filter is not None:
                keep = (category in category_filter) if category_mode == "include" else (category not in category_filter)
                if not keep:
                    dropped_by_cat[category] = dropped_by_cat.get(category, 0) + 1
                    for rm_key in (
                        block_down_name + lora_down_name + weight_name,
                        block_up_name + lora_up_name + weight_name,
                        block_down_name + ".alpha",
                    ):
                        o_lora_sd.pop(rm_key, None)
                    if verbose:
                        tqdm.write(f"DROPPED: {block_down_name} [{category}] (category filter)")
                    pbar.update(1)
                    continue

            # ── Short-circuit: nothing to do if target rank >= old rank (borrowed from resize_lora.py) ──
            # Uses the per-category effective rank, so a multiplier can still force a reduction here
            cat_mul = rank_multipliers.get(category, 1.0)
            new_rank_eff = max(1, round(new_rank * cat_mul))
            if dynamic_method == "disabled" and min_sv_ratio <= 0.0 and new_rank_eff >= old_rank:
                passthrough_count += 1
                rank_list.append(old_rank)
                if alpha_scale != 1.0:
                    akey = block_down_name + ".alpha"
                    a = o_lora_sd.get(akey, None)
                    if isinstance(a, torch.Tensor):
                        o_lora_sd[akey] = (a.to(torch.float32) * alpha_scale).to(save_dtype)
                pbar.update(1)
                continue

            # Skip if merged weight would be too large (>100k elements in any dimension)
            if conv2d:
                in_rank, in_size, kernel_size, _ = lora_down_weight.shape
                out_size, out_rank, _, _ = lora_up_weight.shape
                merged_size = out_size * in_size * kernel_size * kernel_size
            elif conv3d:
                in_rank, in_size, kD, kH, kW = lora_down_weight.shape
                out_size, out_rank, _, _, _ = lora_up_weight.shape
                merged_size = out_size * in_size * kD * kH * kW
            else:
                in_rank, in_size = lora_down_weight.shape
                out_size, out_rank = lora_up_weight.shape
                merged_size = out_size * in_size

            # Linear layers of any size go through the factored path; conv still needs the merge
            if merged_size > 100_000_000 and (conv2d or conv3d):
                logging.warning(f"Skipping {block_down_name}: merged weight too large ({merged_size:,} elements)")
                tqdm.write(f"SKIPPED: {block_down_name} - too large ({merged_size:,} elements)")
                if alpha_scale != 1.0:
                    akey = block_down_name + ".alpha"
                    a = o_lora_sd.get(akey, None)
                    if isinstance(a, torch.Tensor):
                        o_lora_sd[akey] = (a.to(torch.float32) * alpha_scale).to(save_dtype)
                pbar.update(1)
                continue

            if lora_alpha is None:
                scale = 1.0
            else:
                scale = lora_alpha / old_rank

            # Per-category rank ceiling (borrowed from resize_lora.py) — computed above,
            # before the short-circuit, so multipliers can force reductions there too

            # old delta for the fidelity check (up @ down works for linear, conv2d and conv3d alike)
            old_delta_2d = None
            if verbose:
                try:
                    up_old = lora_up_weight.to(device).float()
                    down_old = lora_down_weight.to(device).float()
                    old_delta_2d = (up_old.reshape(up_old.shape[0], -1) @ down_old.reshape(down_old.shape[0], -1)).flatten()
                except Exception:
                    old_delta_2d = None

            if conv2d:
                full_weight_matrix = merge_conv(lora_down_weight, lora_up_weight, device)
                param_dict = extract_conv(full_weight_matrix, new_rank_eff, dynamic_method, dynamic_param, device, scale, min_sv_ratio=min_sv_ratio, rank_floor=rank_floor)
            elif conv3d:
                full_weight_matrix = merge_conv3d(lora_down_weight, lora_up_weight, device)
                param_dict = extract_conv3d(full_weight_matrix, new_rank_eff, dynamic_method, dynamic_param, device, scale, min_sv_ratio=min_sv_ratio, rank_floor=rank_floor)
            elif merged_size > 100_000_000:
                param_dict = extract_linear_factored(lora_down_weight, lora_up_weight, new_rank_eff, dynamic_method, dynamic_param, device, scale, min_sv_ratio=min_sv_ratio, rank_floor=rank_floor)
            else:
                full_weight_matrix = merge_linear(lora_down_weight, lora_up_weight, device)
                param_dict = extract_linear(full_weight_matrix, new_rank_eff, dynamic_method, dynamic_param, device, scale, min_sv_ratio=min_sv_ratio, rank_floor=rank_floor)

            if verbose and "fro_retained" in param_dict:
                max_ratio = param_dict["max_ratio"]
                sum_retained = param_dict["sum_retained"]
                fro_retained = param_dict["fro_retained"]
                if not np.isnan(fro_retained):
                    fro_list.append(float(fro_retained))
                log_str = f"{block_down_name:75} | sum(S) retained: {sum_retained:.1%}, fro retained: {fro_retained:.1%}, max(S) ratio: {max_ratio:0.1f}, new dim: {param_dict['new_rank']}"
                tqdm.write(log_str)
                verbose_str += log_str

            # Fidelity check: cosine similarity between original and resized delta (borrowed from resize_lora.py)
            fidelity = -1.0
            if verbose and old_delta_2d is not None:
                try:
                    up_new = param_dict["lora_up"].to(device).float()
                    down_new = param_dict["lora_down"].to(device).float()
                    new_delta_2d = (up_new.reshape(up_new.shape[0], -1) @ down_new.reshape(down_new.shape[0], -1)).flatten()
                    if new_delta_2d.shape == old_delta_2d.shape:
                        fidelity = float(torch.nn.functional.cosine_similarity(old_delta_2d.unsqueeze(0), new_delta_2d.unsqueeze(0)).item())
                        if not np.isnan(fidelity):
                            fid_list.append(fidelity)
                        log_str = f", fidelity: {fidelity:.4f}"
                        tqdm.write(log_str)
                        verbose_str += log_str
                except Exception:
                    fidelity = -1.0

            if verbose and dynamic_method:
                verbose_str += f", dynamic | dim: {param_dict['new_rank']}, alpha: {param_dict['new_alpha']}\n"
            else:
                verbose_str += "\n"

            new_alpha = param_dict["new_alpha"]
            o_lora_sd[block_down_name + lora_down_name + weight_name] = param_dict["lora_down"].to(save_dtype).contiguous()
            o_lora_sd[block_up_name + lora_up_name + weight_name] = param_dict["lora_up"].to(save_dtype).contiguous()
            o_lora_sd[block_down_name + ".alpha"] = torch.tensor(param_dict["new_alpha"] * alpha_scale).to(save_dtype)

            block_down_name = None
            block_up_name = None
            lora_down_weight = None
            lora_up_weight = None
            weights_loaded = False
            rank_list.append(param_dict["new_rank"])
            del param_dict
        pbar.update(1)

    if verbose and fro_list:
        logging.info(f"Average Frobenius norm retention: {np.mean(fro_list):.2%} | std: {np.std(fro_list):0.3f}")
    if verbose and fid_list:
        logging.info(f"Average fidelity (cosine): {np.mean(fid_list):.4f} | min: {np.min(fid_list):.4f}")
        low_fid = [f for f in fid_list if f < 0.85]
        if low_fid:
            logging.warning(f"{len(low_fid)} modules with fidelity < 0.85 (character-loss risk) — consider higher rank or looser energy threshold")
    if verbose and dropped_by_cat:
        dropped_str = ", ".join(f"{cat}: {n}" for cat, n in sorted(dropped_by_cat.items()))
        logging.info(f"Dropped {sum(dropped_by_cat.values())} modules by category filter ({category_mode}): {dropped_str}")
    if verbose and passthrough_count:
        logging.info(f"{passthrough_count} modules passed through unchanged (target rank >= existing rank)")
    return o_lora_sd, max_old_rank, new_alpha, rank_list
