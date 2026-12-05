// Load Image 2 (QQ) - registers the classic-mode Nodes 2.0 style image picker.
//
// The picker itself lives in image_picker.js / image_picker.css so it can be
// edited independently. It is only rendered on the classic (base) canvas via
// the DOM widget overlay; with Nodes 2.0 enabled the native Vue image widget
// is used instead (the vueNode: "never" surface hides the custom one).
import { app } from "../../../scripts/app.js";
import { installImagePicker } from "./image_picker.js";

const NODE_TYPE = "LoadImage2";

app.registerExtension({
    name: "SA.LoadImage2",

    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_TYPE) return;

        const imageInput = nodeData.input?.required?.image;
        if (!Array.isArray(imageInput)) return;

        const options = (imageInput[1] = imageInput[1] ?? {});

        // Same option the core Load Image node sets, which turns on the image
        // dropdown in Nodes 2.0.
        options.image_upload = true;
    },

    async nodeCreated(node) {
        if ((node.comfyClass ?? node.type) !== NODE_TYPE) return;
        try {
            installImagePicker(node);
        } catch (error) {
            console.error("[SA-Nodes-QQ] LoadImage2: failed to install image picker", error);
        }
    },
});
