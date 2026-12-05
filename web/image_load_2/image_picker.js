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
 *
 * The hidden native combo widget stays the source of truth (workflow
 * serialization + backend execution). The thumbnail in the field is the only
 * image preview on the classic canvas: the node preview there follows
 * execution output, not the widget value.
 */
import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";

export const NODE_TYPE = "LoadImage2";

const FIELD_HEIGHT = 34;
const MARGIN = 10;
// _arrangeWidgets() adds 4px to the widget height and the DOM overlay
// subtracts 2 * margin, so this produces exactly FIELD_HEIGHT visible pixels.
const LAYOUT_HEIGHT = FIELD_HEIGHT + MARGIN * 2 - 4;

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
        this.sort = "default";
        this.searchQuery = "";
        this.uploading = false;
        // name -> { mtime, ctime, size } from /qq_load_image_2/files
        this.fileMeta = new Map();
        this.lastValuesRefreshAt = 0;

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
        this._nodeDragOver = (event) => {
            if (this.isDropOnNode(event)) event.preventDefault();
        };
        this._nodeDrop = (event) => {
            if (!this.isDropOnNode(event)) return;
            const file = event.dataTransfer?.files?.[0];
            if (!file) return;
            event.preventDefault();
            event.stopPropagation();
            // The app's own drop handler never sees this event, so reset the
            // drag-over highlight it would have cleared.
            app.dragOverNode = null;
            this.fieldEl.classList.remove("is-drop-target");
            void this.upload(file);
        };
        document.addEventListener("dragover", this._nodeDragOver, true);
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
        this.fieldEl.title = raw || "Choose an image";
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
        this.node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
        this.refresh();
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
                    <option value="default">Default</option>
                    <option value="name-asc">Name A-Z</option>
                    <option value="name-desc">Name Z-A</option>
                    <option value="date-desc">Latest</option>
                    <option value="created-desc">Newest</option>
                    <option value="date-asc">Oldest</option>
                </select>
                <button type="button" class="qq-image-picker__icon-btn"
                        data-action="layout" title="Toggle grid/list">&#9638;</button>
                <button type="button" class="qq-image-picker__icon-btn"
                        data-action="refresh" title="Refresh imported files">&#8635;</button>
                <button type="button" class="qq-image-picker__upload"
                        data-action="upload" title="Upload an image">Upload</button>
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
        document.removeEventListener("dragover", this._nodeDragOver, true);
        document.removeEventListener("drop", this._nodeDrop, true);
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
        } else if (
            this.sort === "date-desc" ||
            this.sort === "date-asc" ||
            this.sort === "created-desc"
        ) {
            // Latest / Oldest use the modification time, Newest uses the
            // creation time (st_ctime, which is creation time on Windows).
            const field = this.sort === "created-desc" ? "ctime" : "mtime";
            const direction = this.sort === "date-asc" ? 1 : -1;
            const stamp = (value) => {
                const time = this.fileMeta.get(value)?.[field];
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
        name.textContent = missing
            ? `${displayName(value)} (missing)`
            : this.layout === "list"
                ? value
                : displayName(value);

        item.append(thumb, name);
        item.addEventListener("click", () => {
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

        // Timestamps for the Latest / Newest / Oldest sort modes.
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

    // The native combo is hidden on the classic canvas, where the custom picker
    // takes over; it stays alive for workflow serialization and value
    // restoration. With Nodes 2.0 enabled the native (Vue) image widget must be
    // visible instead, so the hidden flag follows the renderer setting.
    const settings = app.ui?.settings;
    const applyRendererMode = (vueNodesEnabled) => {
        combo.hidden = !vueNodesEnabled;
        if (vueNodesEnabled) picker.close();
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
