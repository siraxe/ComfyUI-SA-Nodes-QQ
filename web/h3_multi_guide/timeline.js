// Frame timeline for Add Multi Guide for MiniMax H3.
//
// Lives in the node's stretching right column. Visual style follows Power
// Load Video's timeline (dark rounded container, cyan playhead, frame dots,
// play/pause, "cur/total" counter) as a plain DOM canvas. The header on the
// left edits the timeline length in frames, snapped to the MiniMax H3 clip
// grid (22 + 17k, so 22, 39, ... 991). Later, grid cell headers will drag
// guide images onto this track.
import { api } from "../../../scripts/api.js";

const FRAME_STEP = 17;
const MIN_FRAMES = 22;
// 22 + 17*57: the largest 17k+5 length under 1000.
const MAX_FRAMES = 991;
const DEFAULT_FRAMES = 124;
// Which guides get encoded for positive_s2: all, first, last, first+last.
const S2_MODES = ["All", "F", "L", "FL"];
// How guides whose aspect differs from the video frame are fitted.
const FIT_MODES = ["Crop", "Expand"];
const PLAYBACK_FPS = 24;
const THUMB_SIZE = 20;

const CYAN = "#2cc6ff";

function viewUrl(name) {
    const params = new URLSearchParams({ filename: String(name), type: "input" });
    return api.apiURL(`/view?${params}`);
}

export class H3Timeline {
    // onFrames(frames) fires whenever the length changes, for widget syncing.
    // setMarkers()/onDrop place guide images: markers are {cell, frame, name},
    // onDrop(cell, frame, shift) applies the placement rules in the grid.
    constructor(onFrames) {
        this.onFrames = onFrames;
        this.frames = DEFAULT_FRAMES;
        this.current = 1;
        this.isPlaying = false;
        this._raf = null;
        this._lastTime = 0;
        this._scrubbing = false;
        this._playHover = false;
        this.markers = [];
        // Cells anchored nearest the playhead, pushed to the grid on change.
        this.onActiveCells = null;
        this._activeCellsKey = "";
        // {frame, name} preview while dragging a marker or hovering a drop.
        this._ghost = null;
        this._markerDrag = null;
        this._thumbs = new Map(); // name -> HTMLImageElement

        this.root = document.createElement("div");
        this.root.className = "qq-multi-timeline";

        const header = document.createElement("div");
        header.className = "qq-multi-timeline__header";

        this.decBtn = document.createElement("button");
        this.decBtn.type = "button";
        this.decBtn.className = "qq-multi-guide__btn";
        this.decBtn.innerHTML = "&#8722;"; // minus
        this.decBtn.title = `Shorter by ${FRAME_STEP} frames`;
        this.decBtn.addEventListener("click", () => this.stepFrames(-1));

        this.input = document.createElement("input");
        this.input.type = "text";
        this.input.className = "qq-multi-timeline__frames";
        this.input.spellcheck = false;
        this.input.title = `Frames (${MIN_FRAMES} + ${FRAME_STEP}k)`;
        this.input.value = String(this.frames);
        this.input.addEventListener("change", () => this.setFrames(this.readInput()));
        this.input.addEventListener("keydown", (event) => {
            if (event.key === "Enter") {
                event.preventDefault();
                this.input.blur();
            }
        });

        this.incBtn = document.createElement("button");
        this.incBtn.type = "button";
        this.incBtn.className = "qq-multi-guide__btn";
        this.incBtn.innerHTML = "&#43;"; // plus
        this.incBtn.title = `Longer by ${FRAME_STEP} frames`;
        this.incBtn.addEventListener("click", () => this.stepFrames(1));

        this.orientation = "horizontal";
        this.orientBtn = document.createElement("button");
        this.orientBtn.type = "button";
        this.orientBtn.className = "qq-multi-timeline__orient qq-multi-timeline__hv";
        this.orientBtn.title = "Which side of the inserted images the video canvas follows";
        this.orientBtn.addEventListener("click", () => this.toggleOrientation());
        this._updateOrientBtn();

        // Squash/stretch: +/-17 frames like the stepper, but the timeline
        // scales around its start, dragging the placed images with it.
        this.squashBtn = document.createElement("button");
        this.squashBtn.type = "button";
        this.squashBtn.className = "qq-multi-timeline__orient";
        this.squashBtn.textContent = "< Squash";
        this.squashBtn.title = `Shorter by ${FRAME_STEP} frames, scaling the placed images from the start`;
        this.squashBtn.addEventListener("click", () => this.onStretch?.(-1));

        this.stretchBtn = document.createElement("button");
        this.stretchBtn.type = "button";
        this.stretchBtn.className = "qq-multi-timeline__orient";
        this.stretchBtn.textContent = "Stretch >";
        this.stretchBtn.title = `Longer by ${FRAME_STEP} frames, scaling the placed images from the start`;
        this.stretchBtn.addEventListener("click", () => this.onStretch?.(1));

        // Preview blend width: frames blended on each side of an anchor;
        // first step sits at 80% opacity, each further step halves it.
        this.blend = 1;
        this.blendInput = document.createElement("input");
        this.blendInput.type = "number";
        this.blendInput.min = "1";
        this.blendInput.step = "1";
        this.blendInput.value = "1";
        this.blendInput.className = "qq-multi-timeline__frames qq-multi-timeline__blend";
        this.blendInput.title = "Frames blended on each side of an anchor in the preview: 80% opacity at the first step, easing to 20% at the blend edge";
        this.blendInput.addEventListener("change", () => this.setBlend(this.blendInput.value));

        // s2 guide selection: all placed guides, only the first, only the
        // last, or first+last.
        this.s2Mode = "All";
        this.s2Label = document.createElement("span");
        this.s2Label.className = "qq-multi-timeline__label";
        this.s2Label.textContent = "s2:";
        this.s2Btn = document.createElement("button");
        this.s2Btn.type = "button";
        this.s2Btn.className = "qq-multi-timeline__orient qq-multi-timeline__s2";
        this.s2Btn.title = "Which guides are encoded for positive_s2: all, only the first, only the last, or first+last";
        this.s2Btn.addEventListener("click", () => {
            const next = S2_MODES[(S2_MODES.indexOf(this.s2Mode) + 1) % S2_MODES.length];
            this.setS2Mode(next);
        });
        this._updateS2Btn();

        // Fit: crop fills the video frame, expand fits inside it and repeats
        // the outer pixels to fill the empty sides.
        this.fitMode = "Crop";
        this.fitBtn = document.createElement("button");
        this.fitBtn.type = "button";
        this.fitBtn.className = "qq-multi-timeline__orient qq-multi-timeline__fit";
        this.fitBtn.title = "How guides with a different aspect ratio than the video are fitted: Crop center-crops to fill the frame; Expand scales the guide proportionally into the frame and repeats its outer pixel row/column to fill the empty sides";
        this.fitBtn.addEventListener("click", () => {
            const next = FIT_MODES[(FIT_MODES.indexOf(this.fitMode) + 1) % FIT_MODES.length];
            this.setFitMode(next);
        });
        this._updateFitBtn();

        // Match: stretch/squash placed guides to the actual video length when encoding.
        this.match = false;
        this.matchLabel = document.createElement("span");
        this.matchLabel.className = "qq-multi-timeline__label";
        this.matchLabel.textContent = "match:";
        this.matchBtn = document.createElement("button");
        this.matchBtn.type = "button";
        this.matchBtn.className = "qq-multi-timeline__orient qq-multi-timeline__match";
        this.matchBtn.title = "Stretch/squash placed guides from the timeline length to the actual video length from the input latent when encoding";
        this.matchBtn.addEventListener("click", () => this.setMatch(!this.match));
        this._updateMatchBtn();

        header.append(this.decBtn, this.input, this.incBtn, this.orientBtn, this.squashBtn, this.stretchBtn, this.blendInput, this.s2Label, this.s2Btn, this.fitBtn, this.matchLabel, this.matchBtn);

        this.preview = document.createElement("canvas");
        this.preview.className = "qq-multi-timeline__preview";

        this.canvas = document.createElement("canvas");
        this.canvas.className = "qq-multi-timeline__canvas";
        this.canvas.addEventListener("pointerdown", (event) => this.onPointerDown(event));
        this.canvas.addEventListener("pointermove", (event) => this.onPointerMove(event));
        this.canvas.addEventListener("pointerup", (event) => this.onPointerUp(event));
        this.canvas.addEventListener("pointerleave", () => {
            this._playHover = false;
            this.draw();
        });
        // Drop target for header drags from the slot grid.
        this.canvas.addEventListener("dragover", (event) => this.onDragOver(event));
        this.canvas.addEventListener("dragleave", () => {
            if (this._markerDrag == null) this._ghost = null;
            this.draw();
        });
        this.canvas.addEventListener("drop", (event) => this.onDropEvent(event));
        // Dropping a dragged guide on the preview instead removes its placement.
        this.preview.addEventListener("dragover", (event) => {
            if (![...(event.dataTransfer?.types ?? [])].includes("text/qq-guide-cell")) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
        });
        this.preview.addEventListener("drop", (event) => {
            const raw = event.dataTransfer?.getData("text/qq-guide-cell");
            if (!raw) return;
            event.preventDefault();
            this._ghost = null;
            const cell = parseInt(raw, 10);
            if (Number.isFinite(cell)) this.onDelete?.(cell);
            this.draw();
        });
        // Shift+Space toggles playback for the selected node, like Power Load Video.
        this._spaceHandler = (event) => {
            if ((event.key === " " || event.code === "Space") && event.shiftKey) {
                if (event.target instanceof HTMLElement && event.target.matches("input, textarea")) return;
                if (this.isSelectedNode && !this.isSelectedNode()) return;
                event.preventDefault();
                event.stopPropagation();
                this.togglePlay();
            }
        };
        document.addEventListener("keydown", this._spaceHandler, true);

        this.root.append(header, this.preview, this.canvas);

        this._observer = new ResizeObserver(() => this.draw());
        this._observer.observe(this.preview);
        this._observer.observe(this.canvas);

        this.draw();
    }

    // Size a canvas backing store to its CSS size at device resolution and
    // return a 2d context working in CSS pixels.
    _prepare(canvas) {
        const dpr = window.devicePixelRatio || 1;
        const w = Math.max(1, Math.round(canvas.clientWidth));
        const h = Math.max(1, Math.round(canvas.clientHeight));
        if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
            canvas.width = w * dpr;
            canvas.height = h * dpr;
        }
        const ctx = canvas.getContext("2d");
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        return ctx;
    }

    /* ------------------------------------------------------ length ----- */

    snap(frames) {
        const k = Math.round((frames - MIN_FRAMES) / FRAME_STEP);
        return Math.min(MAX_FRAMES, Math.max(MIN_FRAMES, MIN_FRAMES + k * FRAME_STEP));
    }

    readInput() {
        const value = parseInt(this.input.value, 10);
        return Number.isFinite(value) ? this.snap(value) : this.frames;
    }

    stepFrames(direction) {
        this.setFrames(this.frames + direction * FRAME_STEP);
    }

    setFrames(frames, sync = true) {
        frames = this.snap(frames);
        if (frames === this.frames) {
            this.input.value = String(this.frames);
            return;
        }
        this.frames = frames;
        this.current = Math.min(this.current, frames);
        this.input.value = String(this.frames);
        if (sync) this.onFrames?.(this.frames);
        this.draw();
    }

    setBlend(blend) {
        blend = Math.max(1, Math.round(Number(blend) || 1));
        if (blend !== this.blend) {
            this.blend = blend;
            this.onBlend?.(blend);
            this.draw();
        }
        this.blendInput.value = String(this.blend);
    }

    setS2Mode(mode) {
        if (!S2_MODES.includes(mode)) mode = "All";
        if (mode !== this.s2Mode) {
            this.s2Mode = mode;
            this.onS2Mode?.(mode);
        }
        this._updateS2Btn();
    }

    _updateS2Btn() {
        this.s2Btn.textContent = this.s2Mode;
        this.s2Btn.dataset.orientation = "horizontal";
    }

    setFitMode(mode, sync = true) {
        if (!FIT_MODES.includes(mode)) mode = "Crop";
        if (mode !== this.fitMode) {
            this.fitMode = mode;
            if (sync) this.onFit?.(mode);
        }
        this._updateFitBtn();
    }

    _updateFitBtn() {
        this.fitBtn.textContent = this.fitMode;
        this.fitBtn.dataset.fit = this.fitMode;
    }

    setMatch(match, sync = true) {
        match = !!match;
        if (match !== this.match) {
            this.match = match;
            if (sync) this.onMatch?.(match);
        }
        this._updateMatchBtn();
    }

    _updateMatchBtn() {
        this.matchBtn.textContent = this.match ? "True" : "False";
        this.matchBtn.dataset.match = String(this.match);
    }

    toggleOrientation() {
        this.orientation = this.orientation === "horizontal" ? "vertical" : "horizontal";
        this._updateOrientBtn();
        this.draw();
    }

    _updateOrientBtn() {
        this.orientBtn.textContent = this.orientation === "horizontal" ? "H" : "V";
        this.orientBtn.dataset.orientation = this.orientation;
    }

    /* ----------------------------------------------------- markers ----- */

    setMarkers(markers) {
        this.markers = markers;
        for (const marker of markers) {
            if (!this._thumbs.has(marker.name)) {
                const img = new Image();
                img.src = viewUrl(marker.name);
                img.onload = () => this.draw();
                this._thumbs.set(marker.name, img);
            }
        }
        this.draw();
    }

    _thumb(name) {
        const img = this._thumbs.get(name);
        return img?.complete && img.naturalWidth ? img : null;
    }

    // Cells whose anchor is nearest the playhead; ties keep every cell at
    // that distance.
    nearestCells() {
        const current = Math.floor(this.current);
        let best = Infinity;
        const cells = [];
        for (const marker of this.markers) {
            const distance = Math.abs(marker.frame - current);
            if (distance > best) continue;
            if (distance < best) {
                best = distance;
                cells.length = 0;
            }
            if (!cells.includes(marker.cell)) cells.push(marker.cell);
        }
        return cells;
    }

    // Source rect a marker's crop resolves to on its cached thumb, or null
    // when the crop covers the full frame unrotated.
    markerSource(marker) {
        const crop = marker.crop;
        const angle = ((Number(crop?.r) || 0) * Math.PI) / 180;
        if (!crop || (crop.w >= 1 && crop.h >= 1
            && Math.abs(crop.x - 0.5) < 1e-6 && Math.abs(crop.y - 0.5) < 1e-6
            && !angle)) {
            return null;
        }
        const img = this._thumb(marker.name);
        if (!img) return null;
        return {
            sx: (crop.x - crop.w / 2) * img.naturalWidth,
            sy: (crop.y - crop.h / 2) * img.naturalHeight,
            sw: crop.w * img.naturalWidth,
            sh: crop.h * img.naturalHeight,
            cx: crop.x * img.naturalWidth,
            cy: crop.y * img.naturalHeight,
            angle,
        };
    }

    frameX(frame, layout) {
        return layout.trackX + ((frame - 1) / Math.max(1, this.frames - 1)) * layout.trackWidth;
    }

    frameAt(x, layout) {
        const ratio = Math.min(1, Math.max(0, (x - layout.trackX) / layout.trackWidth));
        return Math.round(ratio * (this.frames - 1)) + 1;
    }

    markerRect(marker, layout) {
        const x = this.frameX(marker.frame, layout);
        return {
            x: Math.min(Math.max(x - THUMB_SIZE / 2, layout.trackX - 8), layout.trackEnd - THUMB_SIZE + 8),
            y: layout.midY - THUMB_SIZE - 6,
            w: THUMB_SIZE,
            h: THUMB_SIZE,
        };
    }

    markerAt(x, y) {
        const layout = this.layout();
        for (const marker of this.markers) {
            const rect = this.markerRect(marker, layout);
            if (x >= rect.x - 2 && x <= rect.x + rect.w + 2 && y >= rect.y - 2 && y <= rect.y + rect.h + 2) {
                return marker;
            }
        }
        return null;
    }

    onDragOver(event) {
        if (![...(event.dataTransfer?.types ?? [])].includes("text/qq-guide-cell")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        this._ghost = { frame: this.frameAt(this.canvasX(event), this.layout()), name: null };
        this.draw();
    }

    onDropEvent(event) {
        const raw = event.dataTransfer?.getData("text/qq-guide-cell");
        if (!raw) return;
        event.preventDefault();
        const cell = parseInt(raw, 10);
        const frame = this.frameAt(this.canvasX(event), this.layout());
        this._ghost = null;
        if (Number.isFinite(cell)) this.onDrop?.(cell, frame, event.shiftKey);
        this.draw();
    }

    drawThumb(ctx, rect, name, ghost) {
        ctx.save();
        if (ghost) ctx.globalAlpha = 0.6;
        ctx.fillStyle = "#111";
        ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
        const img = name ? this._thumb(name) : null;
        if (img) {
            const scale = Math.max(rect.w / img.naturalWidth, rect.h / img.naturalHeight);
            const sw = rect.w / scale;
            const sh = rect.h / scale;
            ctx.drawImage(
                img,
                (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2, sw, sh,
                rect.x, rect.y, rect.w, rect.h
            );
        }
        ctx.strokeStyle = ghost ? CYAN : "#888";
        ctx.lineWidth = 1.5;
        ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, rect.w - 1, rect.h - 1);
        ctx.restore();
    }

    /* ---------------------------------------------------- playback ----- */

    togglePlay() {
        this.isPlaying = !this.isPlaying;
        if (this.isPlaying) {
            this._lastTime = performance.now();
            this._animate();
        } else if (this._raf) {
            cancelAnimationFrame(this._raf);
            this._raf = null;
        }
        this.draw();
    }

    _animate() {
        const loop = (now) => {
            if (!this.isPlaying) {
                this._raf = null;
                return;
            }
            const advanced = ((now - this._lastTime) / 1000) * PLAYBACK_FPS;
            this._lastTime = now;
            this.current = ((this.current - 1 + advanced) % this.frames) + 1;
            this.draw();
            this._raf = requestAnimationFrame(loop);
        };
        this._raf = requestAnimationFrame(loop);
    }

    stop() {
        this.isPlaying = false;
        if (this._raf) {
            cancelAnimationFrame(this._raf);
            this._raf = null;
        }
    }

    /* ------------------------------------------------------ canvas ----- */

    onPointerDown(event) {
        const x = this.canvasX(event);
        const layout = this.layout();
        const marker = this.markerAt(x, this.canvasY(event));
        if (marker && event.shiftKey) {
            // Shift+drag a placed marker to move it along the track; drag it
            // up over the preview and release to remove that placement.
            this._markerDrag = marker.cell;
            this._markerDragName = marker.name;
            this._markerDragFromFrame = marker.frame;
            this._ghost = { frame: marker.frame, name: marker.name };
            this.canvas.setPointerCapture(event.pointerId);
            this.draw();
            return;
        }
        if (marker) {
            this.current = marker.frame;
            this.draw();
            return;
        }
        if (x < layout.playEnd) {
            this.togglePlay();
            return;
        }
        this._scrubbing = true;
        this.canvas.setPointerCapture(event.pointerId);
        this.scrubTo(x, layout);
    }

    onPointerMove(event) {
        const layout = this.layout();
        if (this._markerDrag != null) {
            // Above the track the ghost disappears; that's the delete zone.
            const up = event.clientY < this.canvas.getBoundingClientRect().top;
            this._ghost = up ? null : {
                frame: this.frameAt(this.canvasX(event), layout),
                name: this._markerDragName,
            };
            this.draw();
            return;
        }
        if (this._scrubbing) {
            this.scrubTo(this.canvasX(event), layout);
            return;
        }
        const hover = this.canvasX(event) < layout.playEnd;
        if (hover !== this._playHover) {
            this._playHover = hover;
            this.draw();
        }
    }

    onPointerUp(event) {
        if (this._markerDrag != null) {
            const cell = this._markerDrag;
            const fromFrame = this._markerDragFromFrame;
            const frame = this._ghost?.frame;
            const shift = event.shiftKey;
            const releasedAbove = event.clientY < this.canvas.getBoundingClientRect().top;
            this._markerDrag = null;
            this._markerDragName = null;
            this._markerDragFromFrame = null;
            this._ghost = null;
            this.canvas.releasePointerCapture(event.pointerId);
            if (releasedAbove) this.onDelete?.(cell, fromFrame);
            else if (frame) this.onDrop?.(cell, frame, shift, fromFrame);
            this.draw();
            return;
        }
        if (this._scrubbing) {
            this._scrubbing = false;
            this.canvas.releasePointerCapture(event.pointerId);
        }
    }

    // The DOM widget overlay is CSS-scaled by the canvas zoom, so screen
    // deltas must be mapped back into the canvas's layout pixels.
    canvasX(event) {
        const rect = this.canvas.getBoundingClientRect();
        return (event.clientX - rect.left) * (this.canvas.clientWidth / Math.max(1, rect.width));
    }

    canvasY(event) {
        const rect = this.canvas.getBoundingClientRect();
        return (event.clientY - rect.top) * (this.canvas.clientHeight / Math.max(1, rect.height));
    }

    scrubTo(x, layout) {
        const ratio = Math.min(1, Math.max(0, (x - layout.trackX) / layout.trackWidth));
        const frame = Math.round(ratio * (this.frames - 1)) + 1;
        if (frame !== Math.floor(this.current)) {
            this.current = frame;
            this.draw();
        }
    }

    // Canvas geometry shared by draw and hit testing.
    layout() {
        const width = this.canvas.clientWidth;
        const height = this.canvas.clientHeight;
        const container = { x: 2, y: 2, w: width - 4, h: height - 4 };
        const playSize = Math.min(22, container.h - 8);
        const pad = 8;
        const ctx = this.canvas.getContext("2d");
        ctx.font = `${Math.max(14, playSize * 0.8)}px Sans-Serif`;
        const counterWidth = ctx.measureText("999/999").width + 8;
        const trackX = container.x + pad + playSize + 10;
        const trackWidth = Math.max(10, container.w - pad * 2 - playSize - 20 - counterWidth);
        const trackEnd = trackX + trackWidth;
        return {
            width,
            height,
            container,
            playX: container.x + pad,
            playEnd: container.x + pad + playSize + 4,
            playSize,
            midY: container.y + container.h / 2,
            trackX,
            trackWidth,
            trackEnd,
            counterX: trackEnd + 10,
        };
    }

    draw() {
        const canvas = this.canvas;
        const ctx = this._prepare(canvas);

        const layout = this.layout();
        const { container, midY } = layout;

        // Rounded container, same look as Power Load Video's timeline.
        ctx.fillStyle = "#1a1a1a";
        ctx.strokeStyle = "#555";
        ctx.lineWidth = 1;
        ctx.beginPath();
        if (ctx.roundRect) {
            ctx.roundRect(container.x, container.y, container.w, container.h, [6]);
        } else {
            const r = 6;
            ctx.moveTo(container.x + r, container.y);
            ctx.arcTo(container.x + container.w, container.y, container.x + container.w, container.y + container.h, r);
            ctx.arcTo(container.x + container.w, container.y + container.h, container.x, container.y + container.h, r);
            ctx.arcTo(container.x, container.y + container.h, container.x, container.y, r);
            ctx.arcTo(container.x, container.y, container.x + container.w, container.y, r);
        }
        ctx.fill();
        ctx.stroke();

        // Play / pause icon.
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle = this.isPlaying || this._playHover ? CYAN : "#ddd";
        ctx.font = `${Math.max(14, layout.playSize * 0.8)}px Sans-Serif`;
        ctx.fillText(this.isPlaying ? "⏸" : "▶", layout.playX + layout.playSize / 2, midY);

        // Track line + frame dots.
        ctx.strokeStyle = "#444";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(layout.trackX, midY);
        ctx.lineTo(layout.trackEnd, midY);
        ctx.stroke();

        ctx.fillStyle = "#777";
        const markerCount = Math.min(this.frames, 100);
        for (let i = 0; i < markerCount; i++) {
            const x = markerCount > 1
                ? layout.trackX + (i / (markerCount - 1)) * layout.trackWidth
                : layout.trackX;
            ctx.beginPath();
            ctx.arc(x, midY, i % 5 === 0 ? 2 : 1, 0, Math.PI * 2);
            ctx.fill();
        }

        // Playhead.
        const progress = this.frames > 1 ? (Math.floor(this.current) - 1) / (this.frames - 1) : 0;
        const headX = layout.trackX + progress * layout.trackWidth;
        const halfW = Math.max(3, 4);
        const halfH = Math.max(8, layout.playSize * 0.35);
        ctx.fillStyle = CYAN;
        ctx.strokeStyle = "#000";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.rect(headX - halfW, midY - halfH, halfW * 2, halfH * 2);
        ctx.fill();
        ctx.stroke();

        // Guide markers: thumbnails sitting on the track with a stem at their
        // frame, plus the drop/move ghost while one is being dragged.
        ctx.strokeStyle = "#888";
        ctx.lineWidth = 1;
        for (const marker of this.markers) {
            const rect = this.markerRect(marker, layout);
            const cx = this.frameX(marker.frame, layout);
            ctx.beginPath();
            ctx.moveTo(cx, rect.y + rect.h);
            ctx.lineTo(cx, midY);
            ctx.stroke();
            this.drawThumb(ctx, rect, marker.name, false);
        }
        if (this._ghost) {
            const ghost = { frame: this._ghost.frame, name: this._ghost.name };
            const rect = this.markerRect(ghost, layout);
            this.drawThumb(ctx, rect, ghost.name, true);
        }

        // Small frame number under the track for every thumbnail (and the
        // ghost, in cyan), so placements can be read off the track directly.
        ctx.font = "9px Sans-Serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const labelY = midY + layout.playSize * 0.6 + 6;
        const labelX = (frame) => Math.max(layout.trackX, Math.min(frame, layout.trackEnd));
        for (const marker of this.markers) {
            ctx.fillStyle = "#999";
            ctx.fillText(String(marker.frame), labelX(this.frameX(marker.frame, layout)), labelY);
        }
        if (this._ghost) {
            ctx.fillStyle = CYAN;
            ctx.fillText(String(this._ghost.frame), labelX(this.frameX(this._ghost.frame, layout)), labelY);
        }

        // Frame counter.
        ctx.textAlign = "left";
        ctx.fillStyle = "#ddd";
        ctx.font = `${Math.max(14, layout.playSize * 0.8)}px Sans-Serif`;
        ctx.fillText(`${Math.floor(this.current)}/${this.frames}`, layout.counterX, midY);

        const cells = this.nearestCells();
        const key = cells.join(",");
        if (key !== this._activeCellsKey) {
            this._activeCellsKey = key;
            this.onActiveCells?.(cells);
        }

        this.drawPreview();
    }

    /* ----------------------------------------------------- preview ----- */

    // Aspect preference: horizontal mode follows the inserted image with the
    // largest width, vertical mode the one with the largest height; everything
    // else snaps to it contain-fit (never stretched). null until one decodes.
    stageAspect() {
        let best = null;
        for (const marker of this.markers) {
            const img = this._thumb(marker.name);
            if (!img) continue;
            const src = this.markerSource(marker);
            const w = src ? src.sw : img.naturalWidth;
            const h = src ? src.sh : img.naturalHeight;
            const key = this.orientation === "vertical" ? h : w;
            if (!best || key > best.key) {
                best = { key, aspect: w / h };
            }
        }
        return best?.aspect ?? null;
    }

    drawPreview() {
        const preview = this.preview;
        const ctx = this._prepare(preview);
        const w = preview.clientWidth;
        const h = preview.clientHeight;

        const aspect = this.stageAspect();
        if (!aspect) {
            ctx.fillStyle = "#555";
            ctx.font = "12px Sans-Serif";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText("Place images on the timeline to see the composition", w / 2, h / 2);
            return;
        }

        // The stage: the biggest image's aspect, contain-fit into the canvas.
        let sw = w - 8;
        let sh = sw / aspect;
        if (sh > h - 8) {
            sh = h - 8;
            sw = sh * aspect;
        }
        const sx = (w - sw) / 2;
        const sy = (h - sh) / 2;

        ctx.fillStyle = "#161616";
        ctx.strokeStyle = "#555";
        ctx.lineWidth = 1;
        ctx.fillRect(sx, sy, sw, sh);
        ctx.strokeRect(sx + 0.5, sy + 0.5, sw - 1, sh - 1);

        // Each inserted frame shows around its anchor only: 80% one frame out,
        // easing toward 20% at the blend edge, so wide blends stay visible;
        // everything else leaves the stage filled with the back color.
        const current = Math.floor(this.current);
        const active = this.markers
            .filter((marker) => Math.abs(marker.frame - current) <= this.blend)
            .sort((a, b) => a.frame - b.frame);
        for (const marker of active) {
            const img = this._thumb(marker.name);
            if (!img) continue;
            const distance = Math.abs(marker.frame - current);
            ctx.globalAlpha = distance === 0 ? 1
                : 0.8 * 0.25 ** ((distance - 1) / Math.max(1, this.blend - 1));
            // The crop region is what the backend encodes; blit just that
            // sub-rectangle of the cached thumb, contain-fit like the rest.
            const src = this.markerSource(marker);
            if (src && src.angle) {
                // Tilted crop: the stage shows the region upright, so rotate
                // the image by -angle, scaled so the crop rect fills the stage.
                const k = sw / src.sw;
                ctx.save();
                ctx.beginPath();
                ctx.rect(sx, sy, sw, sh);
                ctx.clip();
                ctx.translate(sx + sw / 2, sy + sh / 2);
                ctx.rotate(-src.angle);
                ctx.scale(k, k);
                ctx.drawImage(img, -src.cx, -src.cy);
                ctx.restore();
                continue;
            }
            const iw = src ? src.sw : img.naturalWidth;
            const ih = src ? src.sh : img.naturalHeight;
            const scale = Math.min(sw / iw, sh / ih);
            const dw = iw * scale;
            const dh = ih * scale;
            const dx = sx + (sw - dw) / 2;
            const dy = sy + (sh - dh) / 2;
            if (src) ctx.drawImage(img, src.sx, src.sy, src.sw, src.sh, dx, dy, dw, dh);
            else ctx.drawImage(img, dx, dy, dw, dh);
        }
        ctx.globalAlpha = 1;
    }

    destroy() {
        this.stop();
        this._observer.disconnect();
        document.removeEventListener("keydown", this._spaceHandler, true);
        this.root.remove();
    }
}
