import { app } from "../../scripts/app.js";

// Classic dark node look for every node registered by this pack.
const PACK_MODULE = "custom_nodes.ComfyUI-SA-Nodes-QQ";
const packNodeTypes = new Set();

app.registerExtension({
    name: "SA.QQNodeColors",

    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.python_module === PACK_MODULE) {
            packNodeTypes.add(nodeData.name);
        }
    },

    nodeCreated(node) {
        if (!packNodeTypes.has(node.comfyClass ?? node.type)) return;
        // Re-apply on a microtask so extensions loaded after this one (for
        // example, those recoloring by node name prefix) cannot override it.
        const paint = () => {
            node.color = "#333333";
            node.bgcolor = "#353535";
        };
        paint();
        queueMicrotask(paint);
    },
});
