import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { useCanvasWorkpieceEditor } from "./use-canvas-workpiece-editor";

const { attachOutputEditor, toastWarning, toastDismiss } = vi.hoisted(() => ({
	attachOutputEditor: vi.fn(),
	toastWarning: vi.fn(),
	toastDismiss: vi.fn(),
}));

vi.mock("@/lib/output-editor-attach", () => ({
	attachOutputEditor,
	outputEditorKind: () => "document",
}));
vi.mock("@/components/kumo/toast", () => ({
	toast: { warning: toastWarning, dismiss: toastDismiss },
}));
vi.mock("@/lib/query-options/workspaces", () => ({
	outputDetailQueryOptions: (id: string) => ({
		queryKey: ["output", id],
		queryFn: async () => ({}),
	}),
}));
vi.mock("@/components/canvas-workpiece-view-menu", () => ({
	CanvasWorkpieceViewMenu: () => null,
	canvasWorkpieceModeOptions: () => [],
}));
vi.mock("@/components/kumo/segmented-control", () => ({
	SegmentedControl: () => null,
}));

let root: Root | undefined;
afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	vi.clearAllMocks();
});

it("tells the person why a file opened read-only and retries the attach", async () => {
	attachOutputEditor.mockRejectedValueOnce(new Error("No build access."));
	attachOutputEditor.mockResolvedValueOnce("gadget-1");
	const queryClient = {
		fetchQuery: async () => ({}),
	} as never;
	const props = {
		queryClient,
		canvasSearch: {},
		selectedDoc: { type: "output", id: "out-1" },
		setSelectedDoc: vi.fn(),
		openedDocs: [{ type: "output", id: "out-1" }],
		phone: false,
		workpieceMode: "workpiece",
		mountedRef: { current: true },
		openedDocsRef: { current: [{ type: "output", id: "out-1" }] },
		writeCanvasSearch: vi.fn(),
		updateOpenedDocs: vi.fn(),
		workspaceId: "ws-1",
		operationalContext: { isPending: false },
		canAttachEditor: true,
		outputs: { data: { items: [{ id: "out-1", status: "active" }] } },
		mediaFiles: new Map(),
		outputEditors: new Map(),
		outputEditorsReady: true,
		selectedHasOperations: false,
		selectedDraftCount: 0,
		selectedAppDataVisible: false,
		selectedMediaKind: undefined,
		selectedOutputKind: "document",
		selectWorkpieceMode: vi.fn(),
	} as unknown as Parameters<typeof useCanvasWorkpieceEditor>[0];
	function Host() {
		useCanvasWorkpieceEditor(props);
		return null;
	}
	const container = document.createElement("div");
	root = createRoot(container);
	await act(async () => {
		root?.render(createElement(Host));
	});

	expect(attachOutputEditor).toHaveBeenCalledTimes(1);
	expect(toastWarning).toHaveBeenCalledTimes(1);
	const [title, options] = toastWarning.mock.calls[0] as [
		string,
		{
			description: string;
			actions: { children: string; onClick: () => void }[];
		},
	];
	expect(title).toBe("This file opened read-only");
	expect(options.description).toBe("No build access.");

	await act(async () => {
		options.actions[0]?.onClick();
	});
	expect(attachOutputEditor).toHaveBeenCalledTimes(2);
});
