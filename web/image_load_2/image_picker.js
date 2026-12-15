/**
 * Nodes 2.0 style image picker for Load Image 2 (QQ), rendered on the classic
 * LiteGraph canvas.
 *
 * Replicates the Nodes 2.0 image widget for a Load Image node (always the
 * imported/input folder - no "All / Imported / Generated" split):
 *   - field with the selected thumbnail + filename
 *   - popover with search, sorting, grid/list toggle, refresh and upload
 *   - click an image to select it; uploads land in the input folder
 *   - drop an image on the field or anywhere on the node to upload it
 *   - click-hold and drag the field to drop its image on an Add Multi Guide
 *     slot (or another Load Image 2 node); a dragged Add Multi Guide cell
 *     header dropped on the node selects that image here
 *
 * The hidden native combo widget stays the source of truth (workflow
 * serialization + backend execution). The thumbnail in the field is the only
 * image preview on the classic canvas: the node preview there follows
 * execution output, not the widget value.
 */
import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";

export const NODE_TYPE = "LoadImage2";
// Drag payload carrying an input image name between the Load Image 2 field and
// Add Multi Guide slots.
export const IMAGE_NAME_MIME = "text/qq-image-name";

const FIELD_HEIGHT = 34;
const MARGIN = 10;
// _arrangeWidgets() adds 4px to the widget height and the DOM overlay
// subtracts 2 * margin, so this produces exactly FIELD_HEIGHT visible pixels.
const LAYOUT_HEIGHT = FIELD_HEIGHT + MARGIN * 2 - 4;

const PANEL_MIN_WIDTH = 340;
const PANEL_MAX_HEIGHT = 560;
const VALUES_REFRESH_MS = 5000;
// The frontend's canvas preview widget; the crop box is drawn over its image.
const PREVIEW_WIDGET_NAME = "$$canvas-image-preview";

const IMAGE_ICON_SVG = `
<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"
     stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <rect x="3" y="4" width="18" height="16" rx="2"></rect>
    <circle cx="8.5" cy="9.5" r="1.5" fill="currentColor" stroke="none"></circle>
    <path d="M4 17l5-5 4 4 3-3 4 4"></path>
</svg>`;

/* ------------------------------------------------------------ helpers -- */

function parseWidgetValue(raw) {
    let value = raw == null ? "" : String(raw);
    let folder = "input";

    const annotated = value.match(/\s*\[(input|output|temp)\]\s*$/i);
    if (annotated) {
        folder = annotated[1].toLowerCase();
        value = value.slice(0, annotated.index);
    }

    const slash = value.lastIndexOf("/");
    return {
        folder,
        filename: slash >= 0 ? value.slice(slash + 1) : value,
        subfolder: slash >= 0 ? value.slice(0, slash) : "",
    };
}

function viewUrl(raw) {
    const { folder, filename, subfolder } = parseWidgetValue(raw);
    const params = new URLSearchParams({ filename, type: folder });
    if (subfolder) params.set("subfolder", subfolder);
    return api.apiURL(`/view?${params}`);
}

function displayName(raw) {
    return parseWidgetValue(raw).filename || String(raw ?? "");
}

function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

function createImagePlaceholder() {
    const span = document.createElement("span");
    span.innerHTML = IMAGE_ICON_SVG;
    return span;
}

/* ------------------------------------------------------- picker class -- */

class ImagePicker {
    constructor(node, combo) {
        this.node = node;
        this.combo = combo;

        this.isOpen = false;
        this.panel = null;
        this.layout = "grid";
        this.sort = "date-desc";
        this.searchQuery = "";
        this.uploading = false;
        // name -> { mtime, size } from /qq_load_image_2/files
        this.fileMeta = new Map();
        this.lastValuesRefreshAt = 0;

        // Crop applied to the node output (source file stays untouched).
        // Values are normalized center + size, mirrored into the hidden
        // crop_* widgets for workflow serialization and backend execution.
        // While active, the crop box is drawn over the node's image preview
        // area (below this field) and edited right there.
        this.cropEnabled = !!this.cropWidget("crop_enabled")?.value;
        this.crop = {
            x: this.cropWidget("crop_x")?.value ?? 0.5,
            y: this.cropWidget("crop_y")?.value ?? 0.5,
            width: this.cropWidget("crop_w")?.value ?? 1.0,
            height: this.cropWidget("crop_h")?.value ?? 1.0,
        };
        this.cropActive = false;
        this._cropDrag = null;
        this._cropRect = null;
        this._cropCursorSet = false;
        this._cropKeyHandler = null;
        this._cropMouseDownHandler = null;
        this._cropMouseMoveHandler = null;
        this._cropMouseUpHandler = null;

        this._outsideHandler = null;
        this._keyHandler = null;
        this._wheelHandler = null;
        this._resizeHandler = null;

        this.root = document.createElement("div");
        this.root.className = "qq-image-picker";
        this.root.innerHTML = `
            <div class="qq-image-picker__field" tabindex="0" role="button"
                 aria-haspopup="dialog" title="Choose an image">
                <button type="button" class="qq-image-picker__nav"
                        data-nav="-1" title="Previous image">&#9664;</button>
                <span class="qq-image-picker__thumb"></span>
                <span class="qq-image-picker__name qq-image-picker__name--empty"></span>
                <button type="button" class="qq-image-picker__nav"
                        data-nav="1" title="Next image">&#9654;</button>
                <button type="button" class="qq-image-picker__nav qq-image-picker__cropbtn"
                        data-crop title="Crop output image">
                    <svg viewBox="0 0 24 24" width="13" height="13" fill="none"
                         stroke="currentColor" stroke-width="2"
                         stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="M6 2v14a2 2 0 0 0 2 2h14"></path>
                        <path d="M18 22V8a2 2 0 0 0-2-2H2"></path>
                    </svg>
                </button>
            </div>`;

        this.fieldEl = this.root.querySelector(".qq-image-picker__field");
        this.thumbEl = this.root.querySelector(".qq-image-picker__thumb");
        this.nameEl = this.root.querySelector(".qq-image-picker__name");

        this.fieldEl.addEventListener("click", (event) => {
            event.stopPropagation();
            this.toggle();
        });
        this.fieldEl.addEventListener("keydown", (event) => {
            // Only the field itself toggles; Enter/Space on the nav buttons
            // must trigger the buttons, not the dropdown.
            if (event.target !== this.fieldEl) return;
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                this.toggle();
            }
        });

        // Previous / next image without opening the dropdown.
        for (const button of this.root.querySelectorAll("[data-nav]")) {
            button.addEventListener("click", (event) => {
                event.stopPropagation();
                this.step(Number(button.dataset.nav));
            });
        }

        // Crop overlay toggle (crop applies to the node output, not the file).
        this.root.querySelector("[data-crop]").addEventListener("click", (event) => {
            event.stopPropagation();
            this.toggleCrop();
        });

        // Click-hold the field and drag to drop its image on an Add Multi Guide
        // slot (or another Load Image 2 node). The field only becomes draggable
        // for a press outside the nav/crop buttons, so those still click.
        this.fieldEl.addEventListener("pointerdown", (event) => {
            if (event.button !== 0) return;
            if (event.target instanceof Element && event.target.closest("button")) return;
            this.fieldEl.draggable = !!this.value && !this.combo.computedDisabled;
        });
        this.fieldEl.addEventListener("dragstart", (event) => {
            const { filename, subfolder } = parseWidgetValue(this.value);
            const name = subfolder ? `${subfolder}/${filename}` : filename;
            if (!name) {
                event.preventDefault();
                return;
            }
            event.dataTransfer?.setData(IMAGE_NAME_MIME, name);
            if (event.dataTransfer) event.dataTransfer.effectAllowed = "copy";
            this.close();
        });
        this.fieldEl.addEventListener("dragend", () => {
            this.fieldEl.draggable = false;
        });
        this._fieldDragReset = () => {
            this.fieldEl.draggable = false;
        };
        document.addEventListener("pointerup", this._fieldDragReset, true);
        document.addEventListener("pointercancel", this._fieldDragReset, true);

        // Drag & drop an image straight onto the field (Nodes 2.0 parity).
        this.fieldEl.addEventListener("dragover", (event) => {
            event.preventDefault();
            this.fieldEl.classList.add("is-drop-target");
        });
        this.fieldEl.addEventListener("dragleave", () => {
            this.fieldEl.classList.remove("is-drop-target");
        });
        this.fieldEl.addEventListener("drop", (event) => {
            event.preventDefault();
            event.stopPropagation();
            this.fieldEl.classList.remove("is-drop-target");
            const file = event.dataTransfer?.files?.[0];
            if (!file) return;
            if (!this.isOpen) this.open();
            void this.upload(file);
        });

        // A drop anywhere on the node uploads the image, like the core Load
        // Image node. The app's own drop routing only reaches the node when
        // the event lands on bare canvas, so catch the rest (preview area,
        // widget gaps) in the capture phase and route them through upload().
        // A dragged Add Multi Guide cell header carries the image name instead
        // and selects that image on this node.
        this._nodeDragOver = (event) => {
            if (!this.isDropOnNode(event)) return;
            if ([...(event.dataTransfer?.types ?? [])].includes(IMAGE_NAME_MIME)) {
                event.preventDefault();
                event.dataTransfer.dropEffect = "copy";
                this.fieldEl.classList.add("is-drop-target");
                return;
            }
            event.preventDefault();
        };
        this._nodeDragLeave = (event) => {
            if (!this.isDropOnNode(event)) {
                this.fieldEl.classList.remove("is-drop-target");
            }
        };
        this._nodeDrop = (event) => {
            if (!this.isDropOnNode(event)) return;
            this.fieldEl.classList.remove("is-drop-target");
            const name = event.dataTransfer?.getData(IMAGE_NAME_MIME);
            if (name) {
                event.preventDefault();
                event.stopPropagation();
                app.dragOverNode = null;
                this.dropImageName(name);
                return;
            }
            const file = event.dataTransfer?.files?.[0];
            if (!file) return;
            event.preventDefault();
            event.stopPropagation();
            // The app's own drop handler never sees this event, so reset the
            // drag-over highlight it would have cleared.
            app.dragOverNode = null;
            void this.upload(file);
        };
        document.addEventListener("dragover", this._nodeDragOver, true);
        document.addEventListener("dragleave", this._nodeDragLeave, true);
        document.addEventListener("drop", this._nodeDrop, true);

        this.refresh();
    }

    /** True when the topmost node under the pointer is this picker's node. */
    isDropOnNode(event) {
        const canvas = app.canvas;
        if (!canvas?.canvas || !this.node.graph) return false;
        const rect = canvas.canvas.getBoundingClientRect();
        const ds = canvas.ds;
        const x = (event.clientX - rect.left) / ds.scale - ds.offset[0];
        const y = (event.clientY - rect.top) / ds.scale - ds.offset[1];
        return canvas.graph.getNodeOnPos(x, y) === this.node;
    }

    /* ------------------------------------------------------ state ------ */

    get value() {
        return this.combo.value == null ? "" : String(this.combo.value);
    }

    get values() {
        const values = this.combo.options?.values;
        return Array.isArray(values) ? values.map(String) : [];
    }

    refresh() {
        const raw = this.value;
        const disabled = !!this.combo.computedDisabled;

        this.nameEl.textContent = raw ? displayName(raw) : "Select an image";
        this.nameEl.classList.toggle("qq-image-picker__name--empty", !raw);
        this.fieldEl.title = raw ? `${raw}\nDrag onto an Add Multi Guide slot` : "Choose an image";
        // The widget is disabled while the image input is driven by a link.
        this.fieldEl.classList.toggle("is-disabled", disabled);

        this.thumbEl.replaceChildren();
        if (raw) {
            const img = document.createElement("img");
            img.alt = "";
            img.draggable = false;
            img.loading = "lazy";
            img.src = viewUrl(raw);
            img.addEventListener("error", () => {
                img.remove();
                this.thumbEl.replaceChildren(createImagePlaceholder());
            });
            this.thumbEl.appendChild(img);
        } else {
            this.thumbEl.appendChild(createImagePlaceholder());
        }
    }

    setValue(value) {
        const oldValue = this.combo.value;
        this.combo.value = value;

        // The callback the renderer installed on the combo (the Nodes 2.0 image
        // widget pushes the new value into the node output store from here).
        try {
            this.combo.callback?.(value);
        } catch (error) {
            console.error("[SA-Nodes-QQ] image picker callback failed", error);
        }

        this.node.onWidgetChanged?.(this.combo.name, value, oldValue, this.combo);
        // The crop editor stays open across image switches; the crop is
        // relative, so it keeps applying to whatever image is selected. The
        // preview widget is rebuilt for the new image, so rebind to it.
        if (this.cropActive) {
            window.setTimeout(() => {
                if (!this.cropActive) return;
                const preview = this.node.widgets?.find(
                    (widget) => widget.name === PREVIEW_WIDGET_NAME
                );
                if (preview) this.bindCropToPreview(preview);
                this.node.setDirtyCanvas?.(true, false);
            }, 250);
        }
        this.node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
        this.refresh();
    }

    /** A dragged guide slot dropped on the node selects that image here. */
    dropImageName(name) {
        if (!name || this.combo.computedDisabled || name === this.value) return;
        const values = this.combo.options?.values;
        if (Array.isArray(values) && !values.includes(name)) {
            values.push(name);
        }
        this.setValue(name);
    }

    /**
     * Cycle to the previous (-1) or next (+1) image without opening the
     * dropdown. Uses the current sort order and wraps around at the ends.
     */
    step(direction) {
        const values = this.filteredValues(false);
        if (!values.length) return;

        const current = this.value;
        let index = values.indexOf(current);
        if (index === -1) {
            // Unknown/empty value: next starts at the first, prev at the last.
            index = direction > 0 ? -1 : 0;
        }
        const nextIndex = (index + direction + values.length) % values.length;

        this.setValue(values[nextIndex]);
        if (this.isOpen) {
            this.renderList();
            this.scrollToSelectedItem();
        }
    }

    /* ------------------------------------------------------ panel ------ */

    toggle() {
        if (this.isOpen) this.close();
        else this.open();
    }

    open() {
        if (this.isOpen || !this.root.isConnected) return;
        if (this.combo.computedDisabled) return;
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
                        data-action="layout" title="Toggle grid/list">&#9638;</button>
                <button type="button" class="qq-image-picker__icon-btn"
                        data-action="refresh" title="Refresh imported files">&#8635;</button>
                <button type="button" class="qq-image-picker__upload"
                        data-action="upload" title="Upload an image">Upload</button>
                <button type="button" class="qq-image-picker__icon-btn"
                        data-action="open-dir" title="Open the image folder">&#128194;</button>
                <input class="qq-image-picker__file" type="file"
                       accept="image/*,.exr" hidden />
            </div>
            <div class="qq-image-picker__status" hidden></div>
            <div class="qq-image-picker__list"></div>
            <div class="qq-image-picker__empty" hidden>No imported images found.</div>`;

        this.panel = panel;
        this.searchEl = panel.querySelector(".qq-image-picker__search");
        this.sortEl = panel.querySelector(".qq-image-picker__select");
        this.listEl = panel.querySelector(".qq-image-picker__list");
        this.emptyEl = panel.querySelector(".qq-image-picker__empty");
        this.statusEl = panel.querySelector(".qq-image-picker__status");
        this.fileEl = panel.querySelector(".qq-image-picker__file");
        this.layoutBtn = panel.querySelector("[data-action=layout]");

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
                const first =
                    this.listEl?.querySelector(".qq-image-picker__item:not(.is-missing)") ??
                    this.listEl?.querySelector(".qq-image-picker__item");
                first?.click();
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
            const action = button.dataset.action;
            if (action === "layout") this.toggleLayout();
            else if (action === "refresh") void this.refreshValues(true);
            else if (action === "upload") this.fileEl.click();
            else if (action === "open-dir") void this.openInputDir();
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
        this.scrollToSelectedItem();

        this._outsideHandler = (event) => {
            if (!this.isOpen) return;
            if (panel.contains(event.target) || this.root.contains(event.target)) {
                return;
            }
            this.close();
        };
        document.addEventListener("pointerdown", this._outsideHandler, true);

        this._keyHandler = (event) => {
            if (event.key === "Escape") this.close();
        };
        document.addEventListener("keydown", this._keyHandler, true);

        this._resizeHandler = () => {
            if (this.isOpen) this.positionPanel();
        };
        window.addEventListener("resize", this._resizeHandler);

        const canvasEl = app.canvas?.canvas;
        if (canvasEl) {
            this._wheelHandler = () => this.close();
            canvasEl.addEventListener("wheel", this._wheelHandler, { passive: true });
        }

        // Pull in files that were added to the input folder since the page
        // loaded (throttled).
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
        if (this._resizeHandler) {
            window.removeEventListener("resize", this._resizeHandler);
        }
        const canvasEl = app.canvas?.canvas;
        if (canvasEl && this._wheelHandler) {
            canvasEl.removeEventListener("wheel", this._wheelHandler);
        }

        this._outsideHandler = null;
        this._keyHandler = null;
        this._resizeHandler = null;
        this._wheelHandler = null;

        this.panel?.remove();
        this.panel = null;
        this.listEl = null;
        this.emptyEl = null;
        this.statusEl = null;
        this.searchEl = null;
        this.sortEl = null;
        this.fileEl = null;
        this.layoutBtn = null;
    }

    destroy() {
        this.close();
        this.closeCropOverlay(false);
        document.removeEventListener("dragover", this._nodeDragOver, true);
        document.removeEventListener("dragleave", this._nodeDragLeave, true);
        document.removeEventListener("drop", this._nodeDrop, true);
        document.removeEventListener("pointerup", this._fieldDragReset, true);
        document.removeEventListener("pointercancel", this._fieldDragReset, true);
        this.root.remove();
    }

    positionPanel() {
        if (!this.panel) return;

        const rect = this.fieldEl.getBoundingClientRect();
        const maxWidth = Math.max(180, window.innerWidth - 16);
        const width = Math.min(Math.max(PANEL_MIN_WIDTH, rect.width), maxWidth);
        const spaceBelow = window.innerHeight - 20 - rect.bottom;
        const spaceAbove = rect.top - 20;
        const openAbove = spaceAbove > spaceBelow;

        this.panel.style.width = `${width}px`;
        // Cap the height to the space on the side it opens on so the popup
        // stays next to the node instead of drifting to a screen edge.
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

    toggleLayout() {
        this.layout = this.layout === "grid" ? "list" : "grid";
        if (this.layoutBtn) {
            this.layoutBtn.innerHTML = this.layout === "grid" ? "&#9638;" : "&#9776;";
            this.layoutBtn.title =
                this.layout === "grid" ? "Switch to list view" : "Switch to grid view";
        }
        this.renderList();
    }

    setStatus(text, isError = false) {
        if (!this.statusEl) return;
        this.statusEl.hidden = !text;
        this.statusEl.textContent = text || "";
        this.statusEl.classList.toggle("is-error", !!isError);
    }

    /* ------------------------------------------------------ render ----- */

    filteredValues(includeSearch = true) {
        let values = this.values;

        const query = includeSearch ? this.searchQuery.trim().toLowerCase() : "";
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
                (a, b) =>
                    direction * a.localeCompare(b, undefined, {
                        numeric: true,
                        sensitivity: "base",
                    })
            );
        } else if (this.sort === "date-desc" || this.sort === "date-asc") {
            const direction = this.sort === "date-asc" ? 1 : -1;
            const stamp = (value) => {
                const time = this.fileMeta.get(value)?.mtime;
                return Number.isFinite(time) ? time : 0;
            };
            values = [...values].sort(
                (a, b) => direction * (stamp(a) - stamp(b))
            );
        }

        return values;
    }

    renderList() {
        if (!this.panel || !this.listEl) return;

        const current = this.value;
        const allValues = this.values;
        const values = this.filteredValues();

        this.listEl.className = `qq-image-picker__list qq-image-picker__list--${this.layout}`;
        const scrollTop = this.listEl.scrollTop;
        this.listEl.replaceChildren();

        const items = [];
        // Only flag the value as missing when it is gone from the folder, not
        // when it is simply filtered out by the current search.
        if (current && !allValues.includes(current)) {
            items.push({ value: current, missing: true });
        }
        for (const value of values) {
            items.push({ value, missing: false });
        }

        this.emptyEl.hidden = items.length > 0;
        this.listEl.style.display = items.length > 0 ? "" : "none";

        for (const item of items) {
            this.listEl.appendChild(this.createItem(item, item.value === current));
        }
        this.listEl.scrollTop = scrollTop;
    }

    /**
     * Delete the file behind a list entry from the input folder permanently
     * (shift+click, no recycle bin). Removes it from the combo list and, when
     * it was the selected image, steps to the next one.
     */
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

            const values = this.combo.options?.values;
            if (Array.isArray(values)) {
                const index = values.indexOf(value);
                if (index !== -1) values.splice(index, 1);
            }
            this.fileMeta.delete(value);

            if (this.value === value) {
                this.setValue(this.filteredValues(false)[0] ?? "");
            }

            this.renderList();
            this.setStatus(`Deleted ${displayName(value)}`);
            window.setTimeout(() => this.setStatus(""), 1500);
        } catch (error) {
            console.error(`[SA-Nodes-QQ] ${NODE_TYPE}: delete failed`, error);
            this.setStatus(`Delete failed: ${error.message ?? error}`, true);
        }
    }

    /** Ask the backend to open the input folder in the OS file manager. */
    async openInputDir() {
        try {
            const response = await api.fetchApi("/qq_load_image_2/open_dir", {
                method: "POST",
            });
            if (!response.ok) {
                const data = await response.json().catch(() => ({}));
                throw new Error(data.error ?? `HTTP ${response.status}`);
            }
        } catch (error) {
            this.setStatus(`Could not open folder: ${error.message ?? error}`, true);
        }
    }

    /* -------------------------------------------------------- crop ------ */

    cropWidget(name) {
        return this.node.widgets?.find((widget) => widget.name === name);
    }

    syncCropToWidgets() {
        const set = (name, value) => {
            const widget = this.cropWidget(name);
            if (widget) widget.value = value;
        };
        set("crop_enabled", this.cropEnabled);
        set("crop_x", this.crop.x);
        set("crop_y", this.crop.y);
        set("crop_w", this.crop.width);
        set("crop_h", this.crop.height);
    }

    /** Crop button: on/off for the output crop; on starts the node overlay. */
    toggleCrop() {
        if (this.cropActive) {
            this.closeCropOverlay(true);
        } else if (this.value) {
            this.cropEnabled = true;
            this.syncCropToWidgets();
            this.openCropOverlay();
        } else {
            this.setStatus("Select an image first.", true);
        }
    }

    openCropOverlay() {
        if (this.cropActive) return;
        const preview = this.node.widgets?.find(
            (widget) => widget.name === PREVIEW_WIDGET_NAME
        );
        if (!preview || !this.node.imgs?.length) {
            this.setStatus("Run the node once so the image preview shows.", true);
            return;
        }
        this.cropActive = true;
        this.root.querySelector("[data-crop]")?.classList.add("is-active");
        this.bindCropToPreview(preview);

        // Escape deactivates the crop; clicking the canvas around the box
        // leaves the crop applied and only drops the editor.
        this._cropKeyHandler = (event) => {
            if (event.key === "Escape") {
                event.stopPropagation();
                this.closeCropOverlay(true);
            }
        };
        document.addEventListener("keydown", this._cropKeyHandler, true);
        this.attachCropMouse();
        this.node.setDirtyCanvas?.(true, false);
    }

    /** Chain the preview widget's draw: it owns the image rect (drawn in a
     *  microtask after the image itself lands on the canvas) and the exact
     *  geometry the frontend uses for its preview. */
    bindCropToPreview(preview) {
        if (preview.__qqCropBound) return;
        preview.__qqCropBound = true;
        const pickerRef = this;
        const originalDrawWidget = preview.drawWidget;
        preview.drawWidget = function (ctx, info) {
            originalDrawWidget?.call(this, ctx, info);
            if (!pickerRef.cropActive) return;
            const rect = pickerRef.computeCropRect(this, info);
            if (!rect) return;
            pickerRef._cropRect = rect;
            const transform = ctx.getTransform();
            queueMicrotask(() => {
                if (!pickerRef.cropActive) return;
                ctx.save();
                ctx.setTransform(transform);
                pickerRef.drawCropOverlay(ctx, rect);
                ctx.restore();
            });
        };
    }

    closeCropOverlay(disable) {
        if (this._cropKeyHandler) {
            document.removeEventListener("keydown", this._cropKeyHandler, true);
            this._cropKeyHandler = null;
        }
        this.detachCropMouse();
        this.cropActive = false;
        this._cropDrag = null;
        this._cropRect = null;
        const canvasEl = app.canvas?.canvas;
        if (canvasEl && this._cropCursorSet) canvasEl.style.cursor = "";
        this._cropCursorSet = false;
        if (disable) {
            this.cropEnabled = false;
            this.syncCropToWidgets();
        }
        this.root.querySelector("[data-crop]")?.classList.toggle("is-active", this.cropEnabled);
        this.node.setDirtyCanvas?.(true, true);
    }

    /* Crop pointer handling runs in the document capture phase so a drag over
       the crop box consumes the event before LiteGraph turns it into a node
       drag or a widget click. The canvas pipeline uses pointer events, so
       those are the ones that must be stopped. */

    attachCropMouse() {
        this._cropMouseDownHandler = (event) => {
            if (event.button !== 0 || event.target !== app.canvas?.canvas) return;
            const rect = this._cropRect;
            if (!rect) return;
            const pos = this.nodePosFromEvent(event);
            const x = pos[0] - rect.x;
            const y = pos[1] - rect.y;
            if (x < 0 || y < 0 || x > rect.w || y > rect.h) return;
            const hit = this.cropHitTest(x, y);
            if (!hit) return;
            event.preventDefault();
            event.stopPropagation();
            this._cropDrag = { type: hit, initial: { ...this.crop }, start: { x, y } };
        };
        this._cropMouseMoveHandler = (event) => {
            if (this._cropDrag) {
                event.preventDefault();
                event.stopPropagation();
                this.cropDragMove(event);
            } else {
                this.updateCropCursor(event);
            }
        };
        this._cropMouseUpHandler = (event) => {
            if (!this._cropDrag) return;
            event.preventDefault();
            event.stopPropagation();
            this._cropDrag = null;
            this.syncCropToWidgets();
        };
        document.addEventListener("pointerdown", this._cropMouseDownHandler, true);
        document.addEventListener("pointermove", this._cropMouseMoveHandler, true);
        document.addEventListener("pointerup", this._cropMouseUpHandler, true);
    }

    detachCropMouse() {
        if (this._cropMouseDownHandler) {
            document.removeEventListener("pointerdown", this._cropMouseDownHandler, true);
            this._cropMouseDownHandler = null;
        }
        if (this._cropMouseMoveHandler) {
            document.removeEventListener("pointermove", this._cropMouseMoveHandler, true);
            this._cropMouseMoveHandler = null;
        }
        if (this._cropMouseUpHandler) {
            document.removeEventListener("pointerup", this._cropMouseUpHandler, true);
            this._cropMouseUpHandler = null;
        }
    }

    nodePosFromEvent(event) {
        const canvas = app.canvas;
        const canvasEl = canvas?.canvas;
        if (!canvasEl) return [0, 0];
        const rect = canvasEl.getBoundingClientRect();
        const ds = canvas.ds;
        return [
            (event.clientX - rect.left) / ds.scale - ds.offset[0] - this.node.pos[0],
            (event.clientY - rect.top) / ds.scale - ds.offset[1] - this.node.pos[1],
        ];
    }

    cropHitTest(x, y) {
        const rect = this._cropRect;
        const left = (this.crop.x - this.crop.width / 2) * rect.w;
        const top = (this.crop.y - this.crop.height / 2) * rect.h;
        const right = left + this.crop.width * rect.w;
        const bottom = top + this.crop.height * rect.h;
        const handle = 12;

        for (const [name, cx, cy] of [
            ["topLeft", left, top],
            ["topRight", right, top],
            ["bottomRight", right, bottom],
            ["bottomLeft", left, bottom],
        ]) {
            if (Math.abs(x - cx) <= handle && Math.abs(y - cy) <= handle) {
                return name;
            }
        }
        return x >= left && x <= right && y >= top && y <= bottom ? "move" : null;
    }

    updateCropCursor(event) {
        const canvasEl = app.canvas?.canvas;
        if (!canvasEl || event.target !== canvasEl || !this._cropRect) return;
        const pos = this.nodePosFromEvent(event);
        const x = pos[0] - this._cropRect.x;
        const y = pos[1] - this._cropRect.y;
        const inside = x >= 0 && y >= 0 && x <= this._cropRect.w && y <= this._cropRect.h;
        if (!inside) {
            // Clear only a cursor we set ourselves; never fight LiteGraph's
            // own resize cursors on the node edges.
            if (this._cropCursorSet) {
                canvasEl.style.cursor = "";
                this._cropCursorSet = false;
            }
            return;
        }
        const hit = this.cropHitTest(x, y);
        const cursor = hit === "move"
            ? "move"
            : hit
                ? (hit === "topLeft" || hit === "bottomRight" ? "nwse-resize" : "nesw-resize")
                : "crosshair";
        canvasEl.style.cursor = cursor;
        this._cropCursorSet = true;
    }

    cropDragMove(event) {
        const rect = this._cropRect;
        const drag = this._cropDrag;
        if (!rect || !drag) return;
        const pos = this.nodePosFromEvent(event);
        const x = clamp(pos[0] - rect.x, 0, rect.w);
        const y = clamp(pos[1] - rect.y, 0, rect.h);
        const init = drag.initial;
        const halfW = init.width / 2;
        const halfH = init.height / 2;

        if (drag.type === "move") {
            const dx = (x - drag.start.x) / rect.w;
            const dy = (y - drag.start.y) / rect.h;
            this.crop.x = clamp(init.x + dx, halfW, 1 - halfW);
            this.crop.y = clamp(init.y + dy, halfH, 1 - halfH);
        } else {
            // The opposite corner stays fixed; the dragged one follows the mouse.
            let oppX, oppY;
            switch (drag.type) {
                case "topLeft":     oppX = init.x + halfW; oppY = init.y + halfH; break;
                case "topRight":    oppX = init.x - halfW; oppY = init.y + halfH; break;
                case "bottomRight": oppX = init.x - halfW; oppY = init.y - halfH; break;
                case "bottomLeft":  oppX = init.x + halfW; oppY = init.y - halfH; break;
            }
            const px = x / rect.w;
            const py = y / rect.h;
            this.crop.x = (oppX + px) / 2;
            this.crop.y = (oppY + py) / 2;
            this.crop.width = clamp(Math.abs(px - oppX), 0.05, 1);
            this.crop.height = clamp(Math.abs(py - oppY), 0.05, 1);
        }

        this.node.setDirtyCanvas?.(true, true);
    }

    /** Dim outside the crop box + handles, drawn over the preview image. The
     *  rect matches the frontend's preview fit exactly (single image path of
     *  its renderPreview). */
    computeCropRect(widget, info) {
        const img = this.node.imgs?.[0];
        if (!img?.naturalWidth || !img.naturalHeight) return null;
        const availW = info.width;
        const availH = (widget.computedHeight ?? 0) -
            (app.ui?.settings?.getSettingValue?.("Comfy.Node.AllowImageSizeDraw") ? 15 : 0);
        if (availW <= 0 || availH <= 0) return null;
        const scale = Math.min(availW / img.naturalWidth, availH / img.naturalHeight, 1);
        const w = img.naturalWidth * scale;
        const h = img.naturalHeight * scale;
        return { x: (availW - w) / 2, y: widget.y + (availH - h) / 2, w, h };
    }

    drawCropOverlay(ctx, rect) {
        const left = rect.x + (this.crop.x - this.crop.width / 2) * rect.w;
        const top = rect.y + (this.crop.y - this.crop.height / 2) * rect.h;
        const boxW = this.crop.width * rect.w;
        const boxH = this.crop.height * rect.h;

        // Dim the area outside the crop box; the inside stays clear.
        ctx.fillStyle = "rgba(53, 53, 53, 0.7)";
        ctx.fillRect(rect.x, rect.y, rect.w, top - rect.y);
        ctx.fillRect(rect.x, top, left - rect.x, boxH);
        ctx.fillRect(left + boxW, top, rect.x + rect.w - left - boxW, boxH);
        ctx.fillRect(rect.x, top + boxH, rect.w, rect.y + rect.h - top - boxH);

        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 1.5;
        ctx.strokeRect(left, top, boxW, boxH);

        // Corner handles + center point, same look as the video crop box.
        const handle = 8;
        ctx.fillStyle = "#fff";
        ctx.strokeStyle = "#000";
        ctx.lineWidth = 1;
        for (const [cx, cy] of [
            [left, top], [left + boxW, top],
            [left + boxW, top + boxH], [left, top + boxH],
        ]) {
            ctx.fillRect(cx - handle / 2, cy - handle / 2, handle, handle);
            ctx.strokeRect(cx - handle / 2, cy - handle / 2, handle, handle);
        }
        ctx.beginPath();
        ctx.arc(left + boxW / 2, top + boxH / 2, 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
    }

    /** Scroll the selected thumbnail into view within the list. */
    scrollToSelectedItem() {
        this.listEl
            ?.querySelector(".qq-image-picker__item.is-selected")
            ?.scrollIntoView({ block: "nearest" });
    }

    createItem({ value, missing }, selected) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "qq-image-picker__item";
        if (missing) item.classList.add("is-missing");
        if (selected) item.classList.add("is-selected");
        item.title = missing
            ? value
            : `${value}\nShift+click: delete permanently`;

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
        name.textContent = missing
            ? `${displayName(value)} (missing)`
            : this.layout === "list"
                ? value
                : displayName(value);

        item.append(thumb, name);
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
            this.setValue(value);
            this.close();
        });
        return item;
    }

    /* ------------------------------------------------------ values ----- */

    async refreshValues(force = false) {
        const now = Date.now();
        if (!force && now - this.lastValuesRefreshAt < VALUES_REFRESH_MS) return;
        this.lastValuesRefreshAt = now;

        const [infoResult, metaResult] = await Promise.allSettled([
            api.fetchApi(`/object_info/${NODE_TYPE}`, { cache: "no-store" }),
            api.fetchApi("/qq_load_image_2/files", { cache: "no-store" }),
        ]);

        // Timestamps for the Latest / Oldest sort modes.
        if (metaResult.status === "fulfilled" && metaResult.value.ok) {
            try {
                const data = await metaResult.value.json();
                if (Array.isArray(data?.files)) {
                    this.fileMeta = new Map(
                        data.files.map((file) => [String(file.name), file])
                    );
                }
            } catch (error) {
                console.warn(
                    `[SA-Nodes-QQ] ${NODE_TYPE}: could not read file metadata`,
                    error
                );
            }
        }

        // Names list (kept authoritative through object_info).
        if (infoResult.status === "fulfilled" && infoResult.value.ok) {
            try {
                const data = await infoResult.value.json();
                const files = data?.[NODE_TYPE]?.input?.required?.image?.[0];
                if (Array.isArray(files)) {
                    this.combo.options = this.combo.options ?? {};
                    this.combo.options.values = files.map(String);
                }
            } catch (error) {
                console.warn(
                    `[SA-Nodes-QQ] ${NODE_TYPE}: could not refresh input files`,
                    error
                );
            }
        }

        if (this.isOpen) {
            this.renderList();
            this.positionPanel();
            this.scrollToSelectedItem();
        }
    }

    /* ------------------------------------------------------ upload ----- */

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

            const response = await api.fetchApi("/upload/image", {
                method: "POST",
                body,
            });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
            }

            const data = await response.json();
            const uploaded = data.subfolder ? `${data.subfolder}/${data.name}` : data.name;

            const values = this.combo.options?.values;
            if (Array.isArray(values) && !values.includes(uploaded)) {
                values.push(uploaded);
            }

            this.setValue(uploaded);
            this.renderList();
            this.scrollToSelectedItem();
            // Pick up the new file's timestamp for the date sort modes.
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

/* -------------------------------------------------------- actions ----- */

const MASK_EDITOR_COMMAND = "Comfy.MaskEditor.OpenMaskEditor";
// PrimeIcons glyphs (rendered by LGraphButton in the title bar).
const PI_PENCIL = String.fromCharCode(0xe942); // pi-pencil
const PI_DOWNLOAD = String.fromCharCode(0xe956); // pi-download

function openMaskEditorForNode(node) {
    const command = app.extensionManager?.command;
    if (!command?.execute) {
        console.warn("[SA-Nodes-QQ] Mask Editor command is not available");
        return;
    }
    try {
        // The command operates on the current canvas selection.
        app.canvas?.selectNode?.(node);
        app.canvas?.bringToFront?.(node);
        Promise.resolve(command.execute(MASK_EDITOR_COMMAND)).catch((error) => {
            console.error("[SA-Nodes-QQ] Failed to open the Mask Editor", error);
        });
    } catch (error) {
        console.error("[SA-Nodes-QQ] Failed to open the Mask Editor", error);
    }
}

async function downloadCurrentImage(picker) {
    const value = picker.value;
    if (!value) return;

    const url = viewUrl(value);
    const filename = displayName(value) || "image.png";

    try {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const blob = await response.blob();
        const objectUrl = URL.createObjectURL(blob);
        try {
            const anchor = document.createElement("a");
            anchor.href = objectUrl;
            anchor.download = filename;
            anchor.style.display = "none";
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
        } finally {
            window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
        }
    } catch (error) {
        console.error("[SA-Nodes-QQ] Image download failed", error);
    }
}

/**
 * Adds the two Nodes 2.0 style action icons to the node title bar
 * (classic canvas only - the Vue renderer draws its own preview buttons):
 *   - Edit or mask image  -> opens the Mask Editor for this node
 *   - Download            -> saves the currently selected image
 */
function installTitleButtons(node, picker) {
    if (typeof node.addTitleButton !== "function") return;

    // Title buttons are positioned right-to-left: the first added is the
    // rightmost one, so add Download first to get [Edit][Download].
    node.addTitleButton({
        name: "qq_download_image",
        text: PI_DOWNLOAD,
        fontSize: 16,
        xOffset: -8,
        yOffset: 0,
    });
    node.addTitleButton({
        name: "qq_edit_mask",
        text: PI_PENCIL,
        fontSize: 16,
        xOffset: -8,
        yOffset: 0,
    });

    const originalOnTitleButtonClick = node.onTitleButtonClick;
    node.onTitleButtonClick = function (button, canvas) {
        if (button?.name === "qq_edit_mask") {
            openMaskEditorForNode(this);
            return;
        }
        if (button?.name === "qq_download_image") {
            void downloadCurrentImage(picker);
            return;
        }
        return originalOnTitleButtonClick?.apply(this, [button, canvas]);
    };
}

/* -------------------------------------------------------- install ----- */

function ensureStyles() {
    if (document.querySelector("link[data-qq-image-picker]")) return;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = new URL("./image_picker.css", import.meta.url).href;
    link.dataset.qqImagePicker = "1";
    document.head.appendChild(link);
}

export function installImagePicker(node) {
    if (node.__qqImagePickerInstalled) return;

    const combo = node.widgets?.find((widget) => widget.name === "image");
    if (!combo) return;
    node.__qqImagePickerInstalled = true;

    ensureStyles();

    const picker = new ImagePicker(node, combo);
    installTitleButtons(node, picker);

    // The picker's crop overlay drives the crop_* widgets; hide their native
    // controls on the classic canvas.
    for (const name of ["crop_enabled", "crop_x", "crop_y", "crop_w", "crop_h", "crop_angle"]) {
        const widget = node.widgets.find((candidate) => candidate.name === name);
        if (widget) {
            widget.computeSize = () => [0, 0];
            widget.hidden = true;
        }
    }

    // The native combo is hidden on the classic canvas, where the custom picker
    // takes over; it stays alive for workflow serialization and value
    // restoration. With Nodes 2.0 enabled the native (Vue) image widget must be
    // visible instead, so the hidden flag follows the renderer setting.
    const settings = app.ui?.settings;
    const applyRendererMode = (vueNodesEnabled) => {
        combo.hidden = !vueNodesEnabled;
        if (vueNodesEnabled) {
            picker.close();
            picker.closeCropOverlay(false);
        }
        node.setDirtyCanvas?.(true, false);
    };
    const readVueNodesEnabled = () => {
        try {
            return !!settings?.getSettingValue?.("Comfy.VueNodes.Enabled");
        } catch {
            return false;
        }
    };
    const onRendererModeChange = (event) => {
        applyRendererMode(!!event.detail?.value);
    };

    applyRendererMode(readVueNodesEnabled());
    if (settings?.addEventListener) {
        settings.addEventListener(
            "Comfy.VueNodes.Enabled.change",
            onRendererModeChange
        );
    }

    const domWidget = node.addDOMWidget("image_picker", "qq_image_picker", picker.root, {
        serialize: false,
        hideOnZoom: false,
        margin: MARGIN,
        surfaces: { canvas: "shown", vueNode: "never", panel: "never" },
        getMinHeight: () => LAYOUT_HEIGHT,
        getMaxHeight: () => LAYOUT_HEIGHT,
    });
    domWidget.serialize = false;
    domWidget.options.serialize = false;
    domWidget.computeSize = (width) => [width ?? 0, LAYOUT_HEIGHT];

    // addDOMWidget does not expand the node itself; make room for the picker
    // right away instead of waiting for the first canvas layout pass.
    node.expandToFitContent?.();
    node.setDirtyCanvas?.(true, true);

    // Chain whatever callback the renderer installed on the combo so the field
    // also follows value changes that do not go through picker.setValue().
    const originalCallback = combo.callback;
    combo.callback = function (...args) {
        const result = originalCallback?.apply(this, args);
        picker.refresh();
        return result;
    };

    const originalOnConfigure = node.onConfigure;
    node.onConfigure = function (...args) {
        const result = originalOnConfigure?.apply(this, args);
        picker.refresh();
        return result;
    };

    const originalOnRemoved = node.onRemoved;
    node.onRemoved = function (...args) {
        picker.destroy();
        settings?.removeEventListener?.(
            "Comfy.VueNodes.Enabled.change",
            onRendererModeChange
        );
        originalOnRemoved?.apply(this, args);
    };

    node.__qqImagePicker = picker;
    requestAnimationFrame(() => {
        picker.refresh();
        void picker.refreshValues();
    });
}
