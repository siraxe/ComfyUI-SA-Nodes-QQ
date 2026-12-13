import { app } from "../../scripts/app.js";

// Classic dark node look for the QQ loop-pipeline nodes that ship without
// their own UI extension; same palette as the h3_multi_guide nodes.
const GRAY_NODE_TYPES = new Set([
    "H3SplitS2GuideV2",
    "SamplerH3Looped",
    "H3ListDecode",
]);

app.registerExtension({
    name: "SA.QQNodeColors",

    nodeCreated(node) {
        if (GRAY_NODE_TYPES.has(node.comfyClass ?? node.type)) {
            node.color = "#333333";
            node.bgcolor = "#353535";
        }
    },
});
