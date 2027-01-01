import type { DocClientBridge } from "./doc-client-types";
import type { Editor } from "./doc-engine";

export function mountDocWorkspaceFiles(options: {
	bridge: DocClientBridge;
	workspaceId: string;
	editor: Editor | undefined;
	destroyed: boolean;
	visitor: boolean;
	root: HTMLElement;
	page: HTMLElement;
	toolbar: HTMLElement;
	run: () => ReturnType<Editor["chain"]>;
	say: (text: string, error?: boolean) => void;
}) {
	const { bridge, workspaceId, visitor, root, page, toolbar, run, say } =
		options;
	async function chooseWorkspaceFile() {
		if (!options.editor?.isEditable) return;
		try {
			const file = await bridge.call<
				{ resourceId: string; name: string } | string | null
			>("doc.pickWorkspaceFile", { includeName: true });
			if (!file || options.destroyed || !options.editor.isEditable) return;
			run()
				.insertContent({
					type: "workspaceFile",
					attrs: {
						workspaceId,
						...(typeof file === "string" ? { resourceId: file } : file),
					},
				})
				.run();
		} catch {
			say("Workspace files could not be opened.", true);
		}
	}

	// Only slot geometry and references leave the editor. The host owns the viewer
	// and reads the media through the signed workspace-file endpoint.
	let fileFrame = 0;
	let lastFileLayout = "";
	let nextSlot = 0;
	const fileSlots = new WeakMap<HTMLElement, number>();
	function reportFileSlots() {
		if (visitor || options.destroyed || fileFrame) return;
		fileFrame = requestAnimationFrame(() => {
			fileFrame = 0;
			const top = Math.max(0, toolbar.getBoundingClientRect().bottom);
			const slots = [];
			for (const node of page.querySelectorAll<HTMLElement>(
				"[data-doc-workspace-file]",
			)) {
				if (
					node.dataset.workspaceId !== workspaceId ||
					!node.dataset.resourceId
				)
					continue;
				const rect = node.getBoundingClientRect();
				if (
					rect.width <= 0 ||
					rect.height <= 0 ||
					rect.bottom <= top ||
					rect.top >= innerHeight
				)
					continue;
				if (!fileSlots.has(node)) fileSlots.set(node, ++nextSlot);
				slots.push({
					id: fileSlots.get(node),
					resourceId: node.dataset.resourceId,
					x: Math.round(rect.x),
					y: Math.round(rect.y),
					width: Math.round(rect.width),
					height: Math.round(rect.height),
				});
				if (slots.length === 24) break;
			}
			if (!slots.length && !lastFileLayout) return;
			const layout = {
				slots,
				top: Math.round(top),
				hidden: !!root.querySelector(
					".doc-menu:not([hidden]), .doc-link:not([hidden])",
				),
			};
			const serialized = JSON.stringify(layout);
			if (serialized === lastFileLayout) return;
			lastFileLayout = slots.length ? serialized : "";
			void bridge.call("doc.fileSlots", layout).catch(() => undefined);
		});
	}
	let fileMutations: MutationObserver | null;
	let fileResize: ResizeObserver | null;

	function observe() {
		fileMutations = visitor ? null : new MutationObserver(reportFileSlots);
		fileMutations?.observe(root, {
			subtree: true,
			childList: true,
			attributes: true,
			attributeFilter: ["hidden", "data-resource-id"],
		});
		fileResize =
			!visitor && typeof ResizeObserver !== "undefined"
				? new ResizeObserver(reportFileSlots)
				: null;
		fileResize?.observe(page);
	}

	return {
		chooseWorkspaceFile,
		observe,
		reportFileSlots,
		stop() {
			cancelAnimationFrame(fileFrame);
			fileMutations?.disconnect();
			fileResize?.disconnect();
		},
	};
}
