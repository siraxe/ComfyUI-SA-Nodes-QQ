// Add Multi Guide for MiniMax H3 - guide slot grid on the classic canvas.
//
// The DOM widget body is a 2-column grid of image slots (3 rows by default;
// Add / Remove rows at the bottom, never below 2 rows). Each slot has a small
// header - X to clear the cell on the left, a crop button on the right that
// opens a Load Image 2 style crop editor over that cell's image. Clicking a
// cell opens the Load Image 2 image picker popover (same stylesheet and file
// list endpoint as Load Image 2) and fills the slot without a name label.
// Dropping image files on the node imports them: one fills the first empty
// cell, several reset the grid and fill it from the top left. A drop on one
// cell replaces that cell's image, keeping its crop and placements. Dragging
// a cell header onto another cell copies that cell's image and crop there
// (both cells reference the same input file); onto the timeline it places
// the image, as before; onto a Load Image 2 node it selects that image there.
// Dragging the selected image out of a Load Image 2 field and dropping it on
// a cell replaces that cell's image. Hovering a cell header grip and pressing
// Ctrl+V pastes a clipboard image into that cell.
//
// All cells are mirrored into the hidden guide_images STRING widget as a JSON
// list of {name, crop, frames} objects (plus an `open` flag on cells whose
// crop editor is active; backend-ignored UI state), which serializes with the
// workflow and feeds the backend.
import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import { H3Timeline } from "./timeline.js";
import { IMAGE_NAME_MIME } from "../image_load_2/image_picker.js";

const NODE_TYPE = "H3MultiGuide";
const INPUT_NODE_TYPE = "H3MultiGuideInput";
const SPLIT_NODE_TYPE = "H3SplitS2Guide";
const VALUES_WIDGET = "guide_images";
const FRAMES_WIDGET = "timeline_frames";
const BLEND_WIDGET = "timeline_blend";
const S2_WIDGET = "timeline_s2";
const FIT_WIDGET = "fit_mode";
const MATCH_WIDGET = "match";

const MIN_ROWS = 3;
const DEFAULT_ROWS = 3;
const HEADER_HEIGHT = 21;
const MIN_BODY_HEIGHT = 84;
// Tallest a grid row grows before extra node height goes to the timeline.
const MAX_ROW_HEIGHT = 220;
const ROW_GAP = 8;
const BUTTON_ROW_HEIGHT = 26;
const BODY_MARGIN = 20;
const COLUMN_WIDTH = 280;
// Room for the grid plus a usable timeline: 3x the slot panel (Power Load
// Video style clamp), plus a little extra for the header controls.
const MIN_NODE_WIDTH = COLUMN_WIDTH * 3 + 80;
// Header + a workable preview + the 64px track, so the timeline keeps its
// ground even when the slot grid is at its 2x2 default.
const TIMELINE_MIN_HEIGHT = 190;
const PANEL_MIN_WIDTH = 340;
const PANEL_MAX_HEIGHT = 560;
const VALUES_REFRESH_MS = 5000;

const IMAGE_ICON_SVG = `
<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"
     stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <rect x="3" y="4" width="18" height="16" rx="2"></rect>
    <circle cx="8.5" cy="9.5" r="1.5" fill="currentColor" stroke="none"></circle>
    <path d="M4 17l5-5 4 4 3-3 4 4"></path>
</svg>`;

const CROP_ICON_SVG = `
<svg viewBox="0 0 24 24" width="11" height="11" fill="none"
     stroke="currentColor" stroke-width="2"
     stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M6 2v14a2 2 0 0 0 2 2h14"></path>
    <path d="M18 22V8a2 2 0 0 0-2-2H2"></path>
</svg>`;

const DEFAULT_CROP = { x: 0.5, y: 0.5, w: 1.0, h: 1.0 };

/* ------------------------------------------------------------ helpers -- */

function displayName(raw) {
    const slash = String(raw ?? "").lastIndexOf("/");
    return slash >= 0 ? String(raw).slice(slash + 1) : String(raw ?? "");
}

function viewUrl(raw) {
    const params = new URLSearchParams({ filename: String(raw), type: "input" });
    return api.apiURL(`/view?${params}`);
}

function createImagePlaceholder() {
    const span = document.createElement("span");
    span.innerHTML = IMAGE_ICON_SVG;
    return span;
}

function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

function isImageFile(file) {
    const filename = file.name || "file";
    return (file.type && file.type.startsWith("image/")) ||
        /\.(png|jpe?g|webp|gif|bmp|tiff?|exr|avif)$/i.test(filename);
}

// Upload into the input folder and return the stored name (null on failure).
async function uploadImageFile(file) {
    try {
        const body = new FormData();
        body.append("image", file);
        body.append("type", "input");
        const response = await api.fetchApi("/upload/image", { method: "POST", body });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
        }
        const data = await response.json();
        return data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
    } catch (error) {
        console.error(`[SA-Nodes-QQ] ${NODE_TYPE}: upload failed`, error);
        return null;
    }
}

/* ------------------------------------------------------- image picker -- */

class GuideImagePicker {
    // Popover that fills whichever grid cell asked for it; anchored to a DOM
    // element for positioning.
    constructor(anchor, onPick) {
        this.anchor = anchor;
        this.onPick = onPick;
        this.values = [];
        this.sort = "date-desc";
        this.searchQuery = "";
        this.uploading = false;
        this.fileMeta = new Map();
        this.lastValuesRefreshAt = 0;
        this.isOpen = false;
        this.panel = null;
    }

    open() {
        if (this.isOpen) return;
        this.isOpen = true;

        const panel = document.createElement("div");
        panel.className = "qq-image-picker__panel";
        panel.style.visibility = "hidden";
        panel.innerHTML = `
            <div class="qq-image-picker__toolbar">
                <input class="qq-image-picker__search" type="text"
                       placeholder="Search images..." spellcheck="false" />
                <select class="qq-image-picker__select" title="Sort">
                    <option value="date-desc">Latest</option>
                    <option value="name-asc">Name A-Z</option>
                    <option value="name-desc">Name Z-A</option>
                    <option value="date-asc">Oldest</option>
                    <option value="default">Filename order</option>
                </select>
                <button type="button" class="qq-image-picker__icon-btn"
                        data-action="refresh" title="Refresh imported files">&#8635;</button>
                <button type="button" class="qq-image-picker__upload"
                        data-action="upload" title="Upload an image">Upload</button>
                <input class="qq-image-picker__file" type="file" accept="image/*,.exr" hidden />
            </div>
            <div class="qq-image-picker__status" hidden></div>
            <div class="qq-image-picker__list qq-image-picker__list--grid"></div>
            <div class="qq-image-picker__empty" hidden>No imported images found.</div>`;

        this.panel = panel;
        this.searchEl = panel.querySelector(".qq-image-picker__search");
        this.sortEl = panel.querySelector(".qq-image-picker__select");
        this.listEl = panel.querySelector(".qq-image-picker__list");
        this.emptyEl = panel.querySelector(".qq-image-picker__empty");
        this.statusEl = panel.querySelector(".qq-image-picker__status");
        this.fileEl = panel.querySelector(".qq-image-picker__file");

        this.searchEl.addEventListener("input", () => {
            this.searchQuery = this.searchEl.value;
            this.renderList();
        });
        this.searchEl.addEventListener("keydown", (event) => {
            if (event.key === "Escape") {
                event.stopPropagation();
                this.close();
            } else if (event.key === "Enter") {
                event.preventDefault();
                this.listEl?.querySelector(".qq-image-picker__item")?.click();
            }
        });

        this.sortEl.value = this.sort;
        this.sortEl.addEventListener("change", () => {
            this.sort = this.sortEl.value;
            this.renderList();
        });

        panel.addEventListener("click", (event) => {
            const button = event.target instanceof Element
                ? event.target.closest("[data-action]")
                : null;
            if (!button) return;
            if (button.dataset.action === "refresh") void this.refreshValues(true);
            else if (button.dataset.action === "upload") this.fileEl.click();
        });

        this.fileEl.addEventListener("change", () => {
            const file = this.fileEl.files?.[0];
            this.fileEl.value = "";
            if (file) void this.upload(file);
        });

        document.body.appendChild(panel);

        this.renderList();
        this.positionPanel();
        panel.style.visibility = "";

        this.searchEl.focus();
        this.searchEl.select();

        this._outsideHandler = (event) => {
            if (!this.isOpen) return;
            if (panel.contains(event.target)) return;
            this.close();
        };
        document.addEventListener("pointerdown", this._outsideHandler, true);

        this._keyHandler = (event) => {
            if (event.key === "Escape") this.close();
        };
        document.addEventListener("keydown", this._keyHandler, true);

        this._wheelHandler = () => this.close();
        app.canvas?.canvas?.addEventListener("wheel", this._wheelHandler, { passive: true });

        void this.refreshValues();
    }

    close() {
        if (!this.isOpen) return;
        this.isOpen = false;

        if (this._outsideHandler) {
            document.removeEventListener("pointerdown", this._outsideHandler, true);
        }
        if (this._keyHandler) {
            document.removeEventListener("keydown", this._keyHandler, true);
        }
        const canvasEl = app.canvas?.canvas;
        if (canvasEl && this._wheelHandler) {
            canvasEl.removeEventListener("wheel", this._wheelHandler);
        }

        this._outsideHandler = null;
        this._keyHandler = null;
        this._wheelHandler = null;

        this.panel?.remove();
        this.panel = null;
        this.listEl = null;
        this.emptyEl = null;
        this.statusEl = null;
        this.searchEl = null;
        this.sortEl = null;
        this.fileEl = null;
    }

    positionPanel() {
        if (!this.panel) return;

        const rect = this.anchor.getBoundingClientRect();
        const maxWidth = Math.max(180, window.innerWidth - 16);
        const width = Math.min(Math.max(PANEL_MIN_WIDTH, rect.width), maxWidth);
        const spaceBelow = window.innerHeight - 20 - rect.bottom;
        const spaceAbove = rect.top - 20;
        const openAbove = spaceAbove > spaceBelow;

        this.panel.style.width = `${width}px`;
        this.panel.style.maxHeight = `${Math.min(
            PANEL_MAX_HEIGHT,
            Math.max(180, openAbove ? spaceAbove : spaceBelow)
        )}px`;
        this.panel.style.left = `${clamp(rect.left, 8, window.innerWidth - width - 8)}px`;

        const height = this.panel.getBoundingClientRect().height;
        let top = openAbove ? rect.top - height - 6 : rect.bottom + 12;
        top = clamp(top, 160, window.innerHeight - height - 10);
        this.panel.style.top = `${top}px`;
    }

    setStatus(text, isError = false) {
        if (!this.statusEl) return;
        this.statusEl.hidden = !text;
        this.statusEl.textContent = text || "";
        this.statusEl.classList.toggle("is-error", !!isError);
    }

    renderList() {
        if (!this.panel || !this.listEl) return;

        const values = this.filteredValues();
        const scrollTop = this.listEl.scrollTop;
        this.listEl.replaceChildren();

        this.emptyEl.hidden = values.length > 0;
        this.listEl.style.display = values.length > 0 ? "" : "none";

        for (const value of values) {
            this.listEl.appendChild(this.createItem(value));
        }
        this.listEl.scrollTop = scrollTop;
    }

    createItem(value) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "qq-image-picker__item";
        item.title = value;

        const thumb = document.createElement("span");
        thumb.className = "qq-image-picker__item-thumb";

        const img = document.createElement("img");
        img.alt = "";
        img.draggable = false;
        img.loading = "lazy";
        img.decoding = "async";
        img.src = viewUrl(value);
        img.addEventListener("error", () => {
            img.remove();
            thumb.replaceChildren(createImagePlaceholder());
        });
        thumb.appendChild(img);

        const name = document.createElement("span");
        name.className = "qq-image-picker__item-name";
        name.textContent = displayName(value);

        item.append(thumb, name);
        item.title = `${value}\nShift+click: delete permanently`;
        // Shift+mousedown would otherwise extend the text selection / move
        // focus, which scrolls the page once the deleted item is re-rendered.
        item.addEventListener("mousedown", (event) => {
            if (event.shiftKey) event.preventDefault();
        });
        item.addEventListener("click", (event) => {
            if (event.shiftKey) {
                void this.deleteValue(value);
                return;
            }
            this.onPick(value);
            this.close();
        });
        return item;
    }

    /** Shift+click: delete the file behind a list entry from the input folder
     *  permanently (no recycle bin), same as the Load Image 2 picker. Cells
     *  holding the image keep their name and will error at execution. */
    async deleteValue(value) {
        try {
            const response = await api.fetchApi(
                `/qq_load_image_2/files?name=${encodeURIComponent(value)}`,
                { method: "DELETE" }
            );
            if (!response.ok) {
                const data = await response.json().catch(() => ({}));
                throw new Error(data.error ?? `HTTP ${response.status}`);
            }

            this.values = this.values.filter((candidate) => candidate !== value);
            this.fileMeta.delete(value);

            this.renderList();
            this.setStatus(`Deleted ${displayName(value)}`);
            window.setTimeout(() => this.setStatus(""), 1500);
        } catch (error) {
            console.error(`[SA-Nodes-QQ] ${NODE_TYPE}: delete failed`, error);
            this.setStatus(`Delete failed: ${error.message ?? error}`, true);
        }
    }

    filteredValues() {
        let values = this.values;

        const query = this.searchQuery.trim().toLowerCase();
        if (query) {
            const keywords = query.split(/\s+/).filter(Boolean);
            values = values.filter((value) => {
                const haystack = value.toLowerCase();
                return keywords.every((keyword) => haystack.includes(keyword));
            });
        }

        if (this.sort === "name-asc" || this.sort === "name-desc") {
            const direction = this.sort === "name-asc" ? 1 : -1;
            values = [...values].sort(
                (a, b) => direction * a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" })
            );
        } else if (this.sort === "date-desc" || this.sort === "date-asc") {
            const direction = this.sort === "date-asc" ? 1 : -1;
            const stamp = (value) => this.fileMeta.get(value)?.mtime ?? 0;
            values = [...values].sort((a, b) => direction * (stamp(a) - stamp(b)));
        }

        return values;
    }

    async refreshValues(force = false) {
        const now = Date.now();
        if (!force && now - this.lastValuesRefreshAt < VALUES_REFRESH_MS) return;
        this.lastValuesRefreshAt = now;

        try {
            const response = await api.fetchApi("/qq_load_image_2/files", { cache: "no-store" });
            if (!response.ok) return;
            const data = await response.json();
            if (!Array.isArray(data?.files)) return;
            this.fileMeta = new Map(data.files.map((file) => [String(file.name), file]));
            this.values = data.files.map((file) => String(file.name));
        } catch (error) {
            console.warn(`[SA-Nodes-QQ] ${NODE_TYPE}: could not read the image list`, error);
        }

        if (this.isOpen) {
            this.renderList();
            this.positionPanel();
        }
    }

    async upload(file) {
        if (this.uploading) return;

        const filename = file.name || "file";
        const looksLikeImage =
            (file.type && file.type.startsWith("image/")) ||
            /\.(png|jpe?g|webp|gif|bmp|tiff?|exr|avif)$/i.test(filename);
        if (!looksLikeImage) {
            this.setStatus(`"${filename}" is not an image file.`, true);
            return;
        }

        this.uploading = true;
        this.setStatus("Uploading...");

        try {
            const body = new FormData();
            body.append("image", file);
            body.append("type", "input");

            const response = await api.fetchApi("/upload/image", { method: "POST", body });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
            }

            const data = await response.json();
            const uploaded = data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
            if (!this.values.includes(uploaded)) this.values.push(uploaded);

            this.onPick(uploaded);
            this.renderList();
            void this.refreshValues(true);
            this.setStatus(`Uploaded ${data.name}`);
            window.setTimeout(() => this.setStatus(""), 1500);
        } catch (error) {
            console.error(`[SA-Nodes-QQ] ${NODE_TYPE}: upload failed`, error);
            this.setStatus(`Upload failed: ${error.message ?? error}`, true);
        } finally {
            this.uploading = false;
        }
    }
}

/* ------------------------------------------------------------ grid ----- */

class GuideGrid {
    constructor(node) {
        this.node = node;
        this.rows = DEFAULT_ROWS;
        // One entry per cell, reading order: { name, crop, frames }.
        // frames holds the 1-based timeline placements; an image may sit at
        // several frames at once. Empty list = unassigned pool image that the
        // backend ignores.
        this.cells = Array.from({ length: DEFAULT_ROWS * 2 }, () => ({
            name: "",
            crop: { ...DEFAULT_CROP },
            frames: [],
        }));
        // Highest frame the timeline currently allows.
        this.maxFrames = null;
        // Fired after any change that affects the timeline markers.
        this.onChange = null;
        // Fired on shift+click of a placed cell's grip: jump the playhead to
        // the image's first placement.
        this.onLocate = null;

        // Cells with an active crop preview; several can be on at once, so a
        // preview stays visible while another cell's crop is edited.
        this.croppingCells = new Set();
        this._cropBoxes = new Map(); // cell index -> { box, body, img, rect }
        this._cropDrag = null;
        this._cropKeyHandler = null;
        this._cropMoveHandler = null;
        this._cropUpHandler = null;

        this.root = document.createElement("div");
        this.root.className = "qq-multi-guide";

        this.gridEl = document.createElement("div");
        this.gridEl.className = "qq-multi-guide__grid";
        this.root.appendChild(this.gridEl);
        // Cells resize with the node; keep open crop boxes on the image.
        this._gridResize = new ResizeObserver(() => this.refreshCropBoxes());
        this._gridResize.observe(this.gridEl);

        const buttons = document.createElement("div");
        buttons.className = "qq-multi-guide__buttons";

        this.removeBtn = document.createElement("button");
        this.removeBtn.type = "button";
        this.removeBtn.className = "qq-multi-guide__rowbtn";
        this.removeBtn.textContent = "Remove";
        this.removeBtn.title = "Remove the bottom row";
        this.removeBtn.addEventListener("click", () => this.removeRow());

        this.addBtn = document.createElement("button");
        this.addBtn.type = "button";
        this.addBtn.className = "qq-multi-guide__rowbtn";
        this.addBtn.textContent = "Add";
        this.addBtn.title = "Add a row";
        this.addBtn.addEventListener("click", () => this.addRow());

        buttons.append(this.removeBtn, this.addBtn);
        this.root.appendChild(buttons);

        this.picker = new GuideImagePicker(this.root, (value) => {
            if (this.pickCell == null) return;
            this.setCellImage(this.pickCell, value);
        });
        this.pickCell = null;
        // Index of the cell whose header grip is under the mouse; the Ctrl+V
        // paste target.
        this.hoverGrip = null;
        // Paste a clipboard image into the hovered grip's cell, like dropping
        // a file on it. Capture phase so the canvas never sees the paste; a
        // no-image clipboard falls through to normal paste behavior.
        this._pasteHandler = (event) => {
            if (this.hoverGrip == null) return;
            if (event.target instanceof HTMLElement
                && event.target.matches("input, textarea, [contenteditable]")) return;
            const item = [...(event.clipboardData?.items ?? [])]
                .find((candidate) => candidate.type.startsWith("image/"));
            const file = item?.getAsFile();
            if (!file) return;
            event.preventDefault();
            event.stopPropagation();
            void this.importFileToCell(file, this.hoverGrip);
        };
        document.addEventListener("paste", this._pasteHandler, true);

        this.renderCells();
    }

    /* ----------------------------------------------------- cells ------- */

    renderCells() {
        this.gridEl.replaceChildren(...this.cells.map((_, i) => this.createCell(i)));
        this.gridEl.style.maxHeight = `${this.rows * MAX_ROW_HEIGHT + (this.rows - 1) * ROW_GAP}px`;
        this.removeBtn.disabled = this.rows <= MIN_ROWS;
        this.syncCropOverlays();
        this.syncWidget();
    }

    /** Attach/detach the per-cell crop previews to match croppingCells. */
    syncCropOverlays() {
        for (const [index, entry] of [...this._cropBoxes]) {
            if (!this.croppingCells.has(index) || !this.cells[index]?.name
                || !this.gridEl.children[index]?.contains(entry.box)) {
                entry.box.remove();
                this._cropBoxes.delete(index);
            }
        }
        for (const index of this.croppingCells) {
            if (this.cells[index]?.name && !this._cropBoxes.has(index)) {
                this.attachCropBox(index);
            }
        }
    }

    createCell(index) {
        const cell = this.cells[index];

        const header = document.createElement("div");
        header.className = "qq-multi-guide__cell-header";

        const clearBtn = document.createElement("button");
        clearBtn.type = "button";
        clearBtn.className = "qq-multi-guide__btn";
        clearBtn.innerHTML = "&#10005;"; // small X
        clearBtn.title = "Remove the image from this slot";
        clearBtn.disabled = !cell.name;
        clearBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            this.setCellImage(index, "");
        });

        const cropBtn = document.createElement("button");
        cropBtn.type = "button";
        cropBtn.className = "qq-multi-guide__btn";
        cropBtn.innerHTML = CROP_ICON_SVG;
        cropBtn.title = "Adjust the crop area for this slot";
        cropBtn.disabled = !cell.name;
        cropBtn.dataset.crop = String(index);
        cropBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            this.toggleCrop(index);
        });

        header.append(clearBtn, this.createGrip(cell, index), cropBtn);

        const body = document.createElement("div");
        body.className = "qq-multi-guide__body";
        body.title = "Choose an image";
        body.addEventListener("click", () => {
            if (this.croppingCells.has(index)) return;
            // The popover opens under this cell (or above it when there is
            // more space there).
            this.picker.anchor = body;
            this.pickCell = index;
            this.picker.open();
        });
        // Drop target for a dragged cell header (copies that cell's image here)
        // or a selected image dragged out of a Load Image 2 field.
        body.addEventListener("dragover", (event) => {
            const types = [...(event.dataTransfer?.types ?? [])];
            if (!types.includes("text/qq-guide-cell") && !types.includes(IMAGE_NAME_MIME)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
            body.classList.add("is-drop-target");
        });
        body.addEventListener("dragleave", () => body.classList.remove("is-drop-target"));
        body.addEventListener("drop", (event) => {
            body.classList.remove("is-drop-target");
            const raw = event.dataTransfer?.getData("text/qq-guide-cell");
            if (raw) {
                event.preventDefault();
                event.stopPropagation();
                const source = parseInt(raw, 10);
                if (Number.isFinite(source) && source !== index) this.copyCellTo(source, index);
                return;
            }
            const name = event.dataTransfer?.getData(IMAGE_NAME_MIME);
            if (!name) return;
            event.preventDefault();
            event.stopPropagation();
            this.setCellImage(index, name);
        });
        this.fillCellBody(body, cell);

        const el = document.createElement("div");
        el.className = "qq-multi-guide__cell";
        if (this.croppingCells.has(index)) {
            el.classList.add("is-cropping");
            cropBtn.classList.add("is-active");
        }
        el.append(header, body);
        return el;
    }

    fillCellBody(body, cell) {
        body.replaceChildren();
        if (cell.name) {
            const img = document.createElement("img");
            img.alt = "";
            img.draggable = false;
            img.loading = "lazy";
            img.src = viewUrl(cell.name);
            body.appendChild(img);
        } else {
            body.appendChild(createImagePlaceholder());
        }
    }

    /** The header zone between X and the crop button is the drag source for
     *  placing this cell's image on the timeline; hovered, it is also the
     *  Ctrl+V paste target. */
    createGrip(cell, index) {
        const grip = document.createElement("div");
        grip.className = "qq-multi-guide__grip";
        grip.title = cell.name
            ? "Drag to the timeline, another cell, or a Load Image 2 node; Ctrl+V: paste a clipboard image here; Shift+click: jump the playhead to its first placement"
            : "Ctrl+V: paste a clipboard image into this cell";
        grip.addEventListener("pointerenter", () => { this.hoverGrip = index; });
        grip.addEventListener("pointerleave", () => {
            if (this.hoverGrip === index) this.hoverGrip = null;
        });
        if (!cell.name) return grip;

        grip.addEventListener("click", (event) => {
            if (event.shiftKey && cell.frames.length) this.onLocate?.(Math.min(...cell.frames));
        });
        grip.draggable = true;
        grip.addEventListener("dragstart", (event) => {
            event.dataTransfer?.setData("text/qq-guide-cell", String(index));
            event.dataTransfer?.setData(IMAGE_NAME_MIME, cell.name);
            if (event.dataTransfer) event.dataTransfer.effectAllowed = "copy";
        });
        return grip;
    }

    setCellImage(index, value) {
        this.cells[index].name = value;
        if (!value) {
            this.cells[index].crop = { ...DEFAULT_CROP };
            this.cells[index].frames = [];
            delete this.cells[index].open;
            this.croppingCells.delete(index);
        }
        const cellEl = this.gridEl.children[index];
        if (cellEl) {
            const fresh = this.createCell(index);
            this.gridEl.replaceChild(fresh, cellEl);
        }
        this.syncCropOverlays();
        this.syncWidget();
        this.onChange?.();
    }

    /** A cell header dropped on another cell copies the source image and its
     *  crop there; both cells reference the same input file. The target keeps
     *  its timeline placements, like a file drop. */
    copyCellTo(source, target) {
        const from = this.cells[source];
        if (!from?.name) return;
        const cell = this.cells[target];
        cell.name = from.name;
        cell.crop = { ...from.crop };
        const cellEl = this.gridEl.children[target];
        if (cellEl) {
            const fresh = this.createCell(target);
            this.gridEl.replaceChild(fresh, cellEl);
        }
        this.syncCropOverlays();
        this.syncWidget();
        this.onChange?.();
    }

    addRow() {
        for (let i = 0; i < 2; i++) {
            this.cells.push({ name: "", crop: { ...DEFAULT_CROP }, frames: [] });
        }
        this.rows++;
        this.resize();
        this.renderCells();
    }

    removeRow() {
        if (this.rows <= MIN_ROWS) return;
        this.cells.length = (this.rows - 1) * 2;
        this.rows--;
        this.resize();
        this.renderCells();
    }

    resize() {
        this.node.expandToFitContent?.();
        this.node.setDirtyCanvas?.(true, true);
    }

    bodyHeight() {
        return this.rows * (HEADER_HEIGHT + MIN_BODY_HEIGHT)
            + (this.rows - 1) * ROW_GAP
            + ROW_GAP
            + BUTTON_ROW_HEIGHT
            + BODY_MARGIN;
    }

    /* ------------------------------------------------- serialization --- */

    syncWidget() {
        const widget = this.node.widgets?.find((w) => w.name === VALUES_WIDGET);
        if (!widget) return;
        const next = JSON.stringify(this.cells);
        if (widget.value === next) return;
        const old = widget.value;
        widget.value = next;
        widget.callback?.(next);
        this.node.onWidgetChanged?.(VALUES_WIDGET, next, old, widget);
    }

    restore(cells) {
        if (!Array.isArray(cells)) return;
        this.cells = cells.map((cell) => {
            let frames = Array.isArray(cell?.frames)
                ? cell.frames.map(Number).filter((f) => Number.isFinite(f) && f >= 1).map(Math.round)
                : [];
            if (!frames.length) {
                // pre-multi-placement workflows stored a single frame
                const legacy = Number(cell?.frame);
                if (Number.isFinite(legacy) && legacy >= 1) frames = [Math.round(legacy)];
            }
            const crop = {
                x: Number(cell?.crop?.x ?? DEFAULT_CROP.x),
                y: Number(cell?.crop?.y ?? DEFAULT_CROP.y),
                w: Number(cell?.crop?.w ?? DEFAULT_CROP.w),
                h: Number(cell?.crop?.h ?? DEFAULT_CROP.h),
            };
            const rotation = Number(cell?.crop?.r ?? 0);
            if (rotation) crop.r = rotation;
            return {
                name: typeof cell?.name === "string" ? cell.name : "",
                crop,
                frames,
                ...(cell?.open === true ? { open: true } : {}),
            };
        });
        this.rows = Math.max(MIN_ROWS, Math.ceil(this.cells.length / 2));
        while (this.cells.length < this.rows * 2) {
            this.cells.push({ name: "", crop: { ...DEFAULT_CROP }, frames: [] });
        }
        this.croppingCells = new Set();
        this.cells.forEach((cell, i) => {
            if (cell.open) this.croppingCells.add(i);
        });
        this.renderCells();
        if (this.croppingCells.size) this.attachCropListeners();
        this.resize();
        this.onChange?.();
    }

    /* ------------------------------------------------- placement ------- */

    assignedMarkers() {
        const markers = [];
        this.cells.forEach((cell, index) => {
            for (const frame of cell.frames) {
                markers.push({ cell: index, frame, name: cell.name, crop: { ...cell.crop } });
            }
        });
        return markers;
    }

    // The placement (cell, index-in-cell) currently sitting at a frame, if any.
    placementAt(frame) {
        for (let i = 0; i < this.cells.length; i++) {
            const idx = this.cells[i].frames.indexOf(frame);
            if (idx !== -1) return [i, idx];
        }
        return null;
    }

    /** Header grips of the cells anchored nearest the playhead turn blue. */
    setActiveCells(cells) {
        const active = new Set(cells);
        this.gridEl.querySelectorAll(".qq-multi-guide__grip.is-active")
            .forEach((grip) => grip.classList.remove("is-active"));
        for (const index of active) {
            this.gridEl.children[index]?.querySelector(".qq-multi-guide__grip")
                ?.classList.add("is-active");
        }
    }

    /** Drop/move rules, one placement per frame:
     *  - plain drop: add a placement; a drop onto an occupied frame evicts
     *    that placement only (the image stays in its grid cell).
     *  - fromFrame set (shift+drag of a placed marker): move; shift-dropping
     *    onto another placement swaps the two frames. */
    placeCell(cellIndex, frame, shift, fromFrame = null) {
        const source = this.cells[cellIndex];
        if (!source?.name) return;
        frame = Math.round(frame);
        if (this.maxFrames != null) frame = Math.min(frame, this.maxFrames);
        if (frame < 1) return;

        if (fromFrame != null) {
            const idx = source.frames.indexOf(Math.round(fromFrame));
            if (idx === -1) return;
            const occupant = this.placementAt(frame);
            if (occupant) {
                const [occCell, occIdx] = occupant;
                if (shift && !(occCell === cellIndex && occIdx === idx)) {
                    this.cells[occCell].frames[occIdx] = Math.round(fromFrame);
                } else if (occCell !== cellIndex || occIdx !== idx) {
                    this.cells[occCell].frames.splice(occIdx, 1);
                }
            }
            source.frames[idx] = frame;
        } else {
            const occupant = this.placementAt(frame);
            if (occupant) {
                const [occCell, occIdx] = occupant;
                if (occCell !== cellIndex) this.cells[occCell].frames.splice(occIdx, 1);
            }
            if (!source.frames.includes(frame)) source.frames.push(frame);
        }
        this.syncWidget();
        this.onChange?.();
    }

    /** Stretch/squash the timeline around its start: every placement scales
     *  by newLen/oldLen. When squashing lands two placements on the same
     *  frame, the one in front (earlier frame) is kept. */
    rescalePlacements(oldLen, newLen) {
        const ratio = newLen / oldLen;
        const taken = new Set();
        for (const cell of this.cells) {
            const scaled = cell.frames
                .map((frame) => Math.max(1, Math.min(newLen, Math.round(frame * ratio))))
                .sort((a, b) => a - b);
            const deduped = [];
            for (const frame of scaled) {
                if (taken.has(frame)) continue;
                taken.add(frame);
                deduped.push(frame);
            }
            cell.frames = deduped;
        }
        this.syncWidget();
        this.onChange?.();
    }

    /** Timeline got shorter: pull placements that fell off the end back in. */
    clampFrames(max) {        this.maxFrames = max;
        let changed = false;
        for (const cell of this.cells) {
            const clamped = cell.frames.map((frame) => {
                if (frame > max) {
                    changed = true;
                    return max;
                }
                return frame;
            });
            if (clamped.some((frame, i) => frame !== cell.frames[i])) cell.frames = clamped;
        }
        if (changed) {
            this.syncWidget();
            this.onChange?.();
        }
    }

    /** Dragged up onto the preview canvas: with fromFrame, just that placement
     *  is removed (marker drag); without it, all of the image's placements
     *  leave the timeline (grip drop) and it stays a pool entry in its cell. */
    unassignCell(cellIndex, fromFrame = null) {
        const cell = this.cells[cellIndex];
        if (!cell?.frames.length) return;
        if (fromFrame != null) {
            const idx = cell.frames.indexOf(Math.round(fromFrame));
            if (idx === -1) return;
            cell.frames.splice(idx, 1);
        } else {
            cell.frames = [];
        }
        this.syncWidget();
        this.onChange?.();
    }

    /** Single file dropped on one cell: replace that cell's image, keeping
     *  its crop area and timeline placements. */
    async importFileToCell(file, index) {
        const name = await uploadImageFile(file);
        if (!name) return;
        this.cells[index].name = name;
        this.renderCells();
        this.syncWidget();
        this.onChange?.();
    }

    /** Files dropped on the node: a single image fills the first empty cell;
     *  several images reset the grid, grow rows if needed, and fill the cells
     *  from the top left in drop order. A drop on a taken cell replaces that
     *  cell's image instead. */
    async importFiles(files) {
        const images = [...files].filter(isImageFile);
        if (!images.length) return;

        if (images.length === 1) {
            const name = await uploadImageFile(images[0]);
            if (!name) return;
            let idx = this.cells.findIndex((cell) => !cell.name);
            if (idx === -1) {
                this.addRow();
                idx = this.rows * 2 - 2;
            }
            this.setCellImage(idx, name);
            return;
        }

        const names = [];
        for (const file of images) {
            names.push(await uploadImageFile(file));
        }
        this.rows = Math.max(this.rows, Math.ceil(names.length / 2));
        this.cells = Array.from({ length: this.rows * 2 }, () => ({
            name: "",
            crop: { ...DEFAULT_CROP },
            frames: [],
        }));
        names.forEach((name, i) => {
            if (name) this.cells[i].name = name;
        });
        this.resize();
        this.renderCells();
        this.onChange?.();
    }

    /* ------------------------------------------------- crop editing ---- */

    toggleCrop(index) {
        if (this.croppingCells.has(index)) {
            this.croppingCells.delete(index);
            const el = this.gridEl.children[index];
            el?.classList.remove("is-cropping");
            el?.querySelector("[data-crop]")?.classList.remove("is-active");
            this.syncCropOverlays();
            if (!this.croppingCells.size) this.detachCropListeners();
            this.syncWidget();
        } else {
            if (!this.cells[index]?.name) return;
            this.croppingCells.add(index);
            this.cells[index].open = true;
            const el = this.gridEl.children[index];
            el?.classList.add("is-cropping");
            el?.querySelector("[data-crop]")?.classList.add("is-active");
            this.syncCropOverlays();
            this.attachCropListeners();
            this.syncWidget();
        }
    }

    exitCropMode(keep) {
        if (!this.croppingCells.size) return;
        for (const index of this.croppingCells) delete this.cells[index].open;
        this.croppingCells.clear();
        this._cropDrag = null;
        for (const el of this.gridEl.children) {
            el.classList.remove("is-cropping");
            el.querySelector("[data-crop]")?.classList.remove("is-active");
        }
        this.syncCropOverlays();
        this.detachCropListeners();
        if (keep) this.syncWidget();
    }

    attachCropListeners() {
        if (this._cropMoveHandler) return;
        this._cropMoveHandler = (event) => {
            if (this._cropDrag) this.cropDragMove(event);
        };
        this._cropUpHandler = () => {
            if (!this._cropDrag) return;
            this._cropDrag = null;
            // Persist the drag result even when crop mode stays open.
            this.syncWidget();
        };
        this._cropKeyHandler = (event) => {
            if (event.key === "Escape") {
                event.stopPropagation();
                this.exitCropMode(true);
            }
        };
        document.addEventListener("pointermove", this._cropMoveHandler);
        document.addEventListener("pointerup", this._cropUpHandler);
        document.addEventListener("keydown", this._cropKeyHandler, true);
    }

    detachCropListeners() {
        if (this._cropMoveHandler) {
            document.removeEventListener("pointermove", this._cropMoveHandler);
            this._cropMoveHandler = null;
        }
        if (this._cropUpHandler) {
            document.removeEventListener("pointerup", this._cropUpHandler);
            this._cropUpHandler = null;
        }
        if (this._cropKeyHandler) {
            document.removeEventListener("keydown", this._cropKeyHandler, true);
            this._cropKeyHandler = null;
        }
    }

    /** Crop preview for one cell: a bordered box whose giant box-shadow dims
     *  the rest of the image (clipped by the body, so the header stays clear). */
    attachCropBox(index) {
        const cellEl = this.gridEl.children[index];
        const body = cellEl?.querySelector(".qq-multi-guide__body");
        const img = body?.querySelector("img");
        if (!body || !img) return;
        if (!img.naturalWidth) {
            // Thumbnails load lazily; retry once the image is decoded.
            img.addEventListener("load", () => {
                if (this.croppingCells.has(index) && !this._cropBoxes.has(index)) {
                    this.attachCropBox(index);
                }
            }, { once: true });
            return;
        }

        const box = document.createElement("div");
        box.className = "qq-multi-guide__cropbox";
        for (const corner of ["nw", "ne", "se", "sw"]) {
            const handle = document.createElement("div");
            handle.className = `qq-multi-guide__handle qq-multi-guide__handle--${corner}`;
            handle.dataset.handle = corner;
            box.appendChild(handle);
        }
        box.addEventListener("pointerdown", (event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            const handle = event.target instanceof Element
                ? event.target.closest("[data-handle]")
                : null;
            this._cropDrag = {
                cell: index,
                type: handle ? handle.dataset.handle : "move",
                initial: { ...this.cells[index].crop },
                // Raw start position: clamping here would snap the box on the
                // first move when a handle sits past the image edge.
                start: this.cropPosFromEvent(index, event, true),
            };
        });
        // Dragging from outside the box rotates it around its center.
        body.addEventListener("pointerdown", (event) => {
            if (event.button !== 0) return;
            if (event.target instanceof Element
                && event.target.closest(".qq-multi-guide__cropbox")) return;
            event.preventDefault();
            const crop = this.cells[index].crop;
            const pos = this.cropPosFromEvent(index, event, true);
            const entry = this._cropBoxes.get(index);
            const center = {
                x: entry.rect.x + crop.x * entry.rect.w,
                y: entry.rect.y + crop.y * entry.rect.h,
            };
            const px = entry.rect.x + pos.x * entry.rect.w;
            const py = entry.rect.y + pos.y * entry.rect.h;
            this._cropDrag = {
                cell: index,
                type: "rotate",
                initial: { ...crop },
                center,
                startAngle: Math.atan2(py - center.y, px - center.x),
            };
        });
        body.appendChild(box);
        this._cropBoxes.set(index, { box, body, img, rect: this.cropContentRect(body, img) });
        this.updateCropBox(index);
    }

    /** Image content rect inside the body (letterboxed by object-fit: contain),
     *  recomputed on use so node resizes never leave a stale mapping. */
    cropContentRect(body, img) {
        const scale = Math.min(
            body.clientWidth / img.naturalWidth,
            body.clientHeight / img.naturalHeight
        );
        const w = img.naturalWidth * scale;
        const h = img.naturalHeight * scale;
        return { x: (body.clientWidth - w) / 2, y: (body.clientHeight - h) / 2, w, h };
    }

    cropPosFromEvent(index, event, raw = false) {
        const entry = this._cropBoxes.get(index);
        if (!entry) return { x: 0, y: 0 };
        const bounds = entry.body.getBoundingClientRect();
        const rect = this.cropContentRect(entry.body, entry.img);
        entry.rect = rect;
        // The DOM widget is transform-scaled with the canvas zoom, so screen
        // px must come back to layout px before mapping into image coords.
        const scale = bounds.width / entry.body.clientWidth || 1;
        let x = ((event.clientX - bounds.left) / scale - rect.x) / rect.w;
        let y = ((event.clientY - bounds.top) / scale - rect.y) / rect.h;
        if (!raw) {
            x = clamp(x, 0, 1);
            y = clamp(y, 0, 1);
        }
        return { x, y };
    }

    cropDragMove(event) {
        const drag = this._cropDrag;
        if (!drag) return;
        const crop = this.cells[drag.cell].crop;
        // Rotation needs the raw position; the others clamp against the image.
        const pos = this.cropPosFromEvent(drag.cell, event, drag.type === "rotate");
        const init = drag.initial;
        const halfW = init.w / 2;
        const halfH = init.h / 2;

        if (drag.type === "rotate") {
            const entry = this._cropBoxes.get(drag.cell);
            const px = entry.rect.x + pos.x * entry.rect.w;
            const py = entry.rect.y + pos.y * entry.rect.h;
            let angle = (init.r ?? 0)
                + (Math.atan2(py - drag.center.y, px - drag.center.x) - drag.startAngle) * 180 / Math.PI;
            if (event.shiftKey) {
                // Near a right angle (10deg), lock to it.
                const right = Math.round(angle / 90) * 90;
                if (Math.abs(angle - right) <= 10) angle = right;
            }
            crop.r = ((angle % 360) + 540) % 360 - 180;
        } else if (drag.type === "move") {
            crop.x = clamp(init.x + pos.x - drag.start.x, halfW, 1 - halfW);
            crop.y = clamp(init.y + pos.y - drag.start.y, halfH, 1 - halfH);
        } else {
            // The opposite corner stays fixed; the dragged one follows the mouse.
            let oppX, oppY;
            switch (drag.type) {
                case "nw": oppX = init.x + halfW; oppY = init.y + halfH; break;
                case "ne": oppX = init.x - halfW; oppY = init.y + halfH; break;
                case "se": oppX = init.x - halfW; oppY = init.y - halfH; break;
                case "sw": oppX = init.x + halfW; oppY = init.y - halfH; break;
            }
            crop.x = (oppX + pos.x) / 2;
            crop.y = (oppY + pos.y) / 2;
            crop.w = clamp(Math.abs(pos.x - oppX), 0.05, 1);
            crop.h = clamp(Math.abs(pos.y - oppY), 0.05, 1);
        }
        this.updateCropBox(drag.cell);
        this.onChange?.();
    }

    updateCropBox(index) {
        const entry = this._cropBoxes.get(index);
        if (!entry) return;
        const crop = this.cells[index].crop;
        const rect = entry.rect;
        entry.box.style.left = `${rect.x + (crop.x - crop.w / 2) * rect.w}px`;
        entry.box.style.top = `${rect.y + (crop.y - crop.h / 2) * rect.h}px`;
        entry.box.style.width = `${crop.w * rect.w}px`;
        entry.box.style.height = `${crop.h * rect.h}px`;
        entry.box.style.transform = crop.r ? `rotate(${crop.r}deg)` : "";
    }

    refreshCropBoxes() {
        for (const [index, entry] of this._cropBoxes) {
            if (!entry.img.isConnected) continue;
            entry.rect = this.cropContentRect(entry.body, entry.img);
            this.updateCropBox(index);
        }
    }

    destroy() {
        this.exitCropMode(false);
        this._gridResize.disconnect();
        this.picker.close();
        document.removeEventListener("paste", this._pasteHandler);
        this.root.remove();
    }
}

/* -------------------------------------------------------- install ----- */

function ensureStyles() {
    for (const [attr, url] of [
        ["data-qq-multi-guide", new URL("./guide_grid.css", import.meta.url).href],
        ["data-qq-image-picker", new URL("../image_load_2/image_picker.css", import.meta.url).href],
    ]) {
        if (document.querySelector(`link[${attr}]`)) continue;
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = url;
        link.setAttribute(attr, "1");
        document.head.appendChild(link);
    }
}

function readSelection(node) {
    const widget = node.widgets?.find((w) => w.name === VALUES_WIDGET);
    if (!widget?.value) return null;
    try {
        return JSON.parse(String(widget.value));
    } catch {
        return null;
    }
}

function readFrames(node) {
    const widget = node.widgets?.find((w) => w.name === FRAMES_WIDGET);
    const value = Number(widget?.value);
    return Number.isFinite(value) ? value : null;
}

function readBlend(node) {
    const widget = node.widgets?.find((w) => w.name === BLEND_WIDGET);
    const value = Number(widget?.value);
    return Number.isFinite(value) ? value : null;
}

function readS2Mode(node) {
    const widget = node.widgets?.find((w) => w.name === S2_WIDGET);
    return typeof widget?.value === "string" && widget.value ? widget.value : null;
}

function readMatch(node) {
    const widget = node.widgets?.find((w) => w.name === MATCH_WIDGET);
    return widget ? Boolean(widget.value) : null;
}

function readFitMode(node) {
    const widget = node.widgets?.find((w) => w.name === FIT_WIDGET);
    return typeof widget?.value === "string" && widget.value ? widget.value : null;
}

app.registerExtension({
    name: "SA.H3MultiGuide",

    async nodeCreated(node) {
        const type = node.comfyClass ?? node.type;
        if (type === INPUT_NODE_TYPE || type === SPLIT_NODE_TYPE) return;
        if (type !== NODE_TYPE) return;
        ensureStyles();

        // Enforce the minimum width at creation and on every resize.
        if ((node.size?.[0] ?? 0) < MIN_NODE_WIDTH) node.size[0] = MIN_NODE_WIDTH;
        const originalOnResize = node.onResize;
        node.onResize = function (size) {
            if (size[0] < MIN_NODE_WIDTH) size[0] = MIN_NODE_WIDTH;
            originalOnResize?.call(this, size);
        };

        const grid = new GuideGrid(node);
        const saved = readSelection(node);
        if (saved) grid.restore(saved);
        else grid.syncWidget();

        // The guide_images and timeline controls are driven by the UI; hide
        // their native controls on the classic canvas.
        for (const name of [VALUES_WIDGET, FRAMES_WIDGET, BLEND_WIDGET, S2_WIDGET, FIT_WIDGET, MATCH_WIDGET]) {
            const widget = node.widgets?.find((w) => w.name === name);
            if (widget) {
                widget.computeSize = () => [0, 0];
                widget.hidden = true;
            }
        }

        // Column 1: the slot grid at a fixed width; column 2 stretches with
        // the node and holds the frame timeline.
        const body = document.createElement("div");
        body.style.display = "flex";
        body.style.gap = "8px";
        body.style.width = "100%";
        body.style.height = "100%";

        const col1 = document.createElement("div");
        col1.style.flex = `0 0 ${COLUMN_WIDTH}px`;
        col1.style.minWidth = "0";
        col1.appendChild(grid.root);

        const timeline = new H3Timeline((frames) => {
            grid.clampFrames(frames);
            const widget = node.widgets?.find((w) => w.name === FRAMES_WIDGET);
            if (widget) widget.value = frames;
        });
        timeline.onBlend = (blend) => {
            const widget = node.widgets?.find((w) => w.name === BLEND_WIDGET);
            if (widget) widget.value = blend;
        };
        timeline.setBlend(readBlend(node) ?? 1);
        timeline.onS2Mode = (mode) => {
            const widget = node.widgets?.find((w) => w.name === S2_WIDGET);
            if (widget) widget.value = mode;
        };
        timeline.setS2Mode(readS2Mode(node) ?? "All");
        timeline.onFit = (mode) => {
            const widget = node.widgets?.find((w) => w.name === FIT_WIDGET);
            if (widget) widget.value = mode;
        };
        timeline.setFitMode(readFitMode(node) ?? "Crop");
        timeline.onMatch = (match) => {
            const widget = node.widgets?.find((w) => w.name === MATCH_WIDGET);
            if (widget) widget.value = match;
        };
        timeline.setMatch(readMatch(node) ?? false);
        timeline.onDrop = (cellIndex, frame, shift, fromFrame) => grid.placeCell(cellIndex, frame, shift, fromFrame);
        timeline.onActiveCells = (cells) => grid.setActiveCells(cells);
        grid.onLocate = (frame) => {
            timeline.current = frame;
            timeline.draw();
        };
        timeline.onDelete = (cellIndex, fromFrame) => grid.unassignCell(cellIndex, fromFrame);
        timeline.onStretch = (direction) => {
            const oldLen = timeline.frames;
            const newLen = timeline.snap(oldLen + direction * 17);
            if (newLen === oldLen) return;
            grid.rescalePlacements(oldLen, newLen);
            timeline.setFrames(newLen);
        };
        timeline.isSelectedNode = () => !!node.selected;
        grid.onChange = () => timeline.setMarkers(grid.assignedMarkers());
        grid.maxFrames = timeline.frames;
        grid.onChange();
        const col2 = document.createElement("div");
        col2.style.flex = "1 1 auto";
        col2.style.minWidth = "0";
        col2.appendChild(timeline.root);

        body.append(col1, col2);

        // Growable DOM widget: minHeight holds the layout together, and the
        // frontend gives it every bit of extra node height, so the timeline
        // stays pinned to the node's bottom edge and its preview grows with
        // the node.
        const domWidget = node.addDOMWidget("multi_guide_ui", "qq_multi_guide", body, {
            serialize: false,
            hideOnZoom: false,
            margin: 10,
            surfaces: { canvas: "shown", vueNode: "never", panel: "never" },
            getMinHeight: () => Math.max(grid.bodyHeight(), TIMELINE_MIN_HEIGHT),
        });
        domWidget.serialize = false;
        domWidget.options.serialize = false;

        node.expandToFitContent?.();
        node.setDirtyCanvas?.(true, true);

        // Drop image files anywhere on this node to import them (Load Image 2
        // behavior). Runs in the document capture phase so ComfyUI's own drop
        // routing never sees the files. Cell-header drags carry the
        // qq-guide-cell mime instead and fall through to the timeline's own
        // drop targets, which stop them earlier in the DOM.
        const isDropOnNode = (event) => {
            const canvas = app.canvas;
            if (!canvas?.canvas || !node.graph) return false;
            const rect = canvas.canvas.getBoundingClientRect();
            const ds = canvas.ds;
            const x = (event.clientX - rect.left) / ds.scale - ds.offset[0];
            const y = (event.clientY - rect.top) / ds.scale - ds.offset[1];
            return canvas.graph.getNodeOnPos(x, y) === node;
        };
        const nodeDragOver = (event) => {
            if (isDropOnNode(event)) event.preventDefault();
        };
        const nodeDrop = (event) => {
            if (!isDropOnNode(event)) return;
            const files = [...(event.dataTransfer?.files ?? [])].filter(isImageFile);
            if (!files.length) return;
            event.preventDefault();
            event.stopPropagation();
            app.dragOverNode = null;
            const cellEl = event.target instanceof Element
                ? event.target.closest(".qq-multi-guide__cell")
                : null;
            const index = cellEl ? [...grid.gridEl.children].indexOf(cellEl) : -1;
            if (index >= 0) {
                void grid.importFileToCell(files[0], index);
                return;
            }
            void grid.importFiles(files);
        };
        document.addEventListener("dragover", nodeDragOver, true);
        document.addEventListener("drop", nodeDrop, true);

        const originalOnConfigure = node.onConfigure;
        node.onConfigure = function (...args) {
            const result = originalOnConfigure?.apply(this, args);
            if (this.size[0] < MIN_NODE_WIDTH) this.size[0] = MIN_NODE_WIDTH;
            const restored = readSelection(this);
            if (restored) grid.restore(restored);
            const frames = readFrames(this);
            if (frames) {
                timeline.setFrames(frames, false);
                // setFrames synced nothing, so update the placement ceiling here.
                grid.clampFrames(timeline.frames);
            }
            const blend = readBlend(this);
            if (blend != null) timeline.setBlend(blend);
            const s2Mode = readS2Mode(this);
            if (s2Mode != null) timeline.setS2Mode(s2Mode);
            const fitMode = readFitMode(this);
            if (fitMode != null) timeline.setFitMode(fitMode);
            const match = readMatch(this);
            if (match != null) timeline.setMatch(match);
            return result;
        };

        const originalOnRemoved = node.onRemoved;
        node.onRemoved = function (...args) {
            document.removeEventListener("dragover", nodeDragOver, true);
            document.removeEventListener("drop", nodeDrop, true);
            grid.destroy();
            timeline.destroy();
            originalOnRemoved?.apply(this, args);
        };

        node.__qqMultiGuideGrid = grid;
    },
});
