import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("@/components/kumo/toast", () => ({ toast: toasts }));

const resources = vi.hoisted(() => ({
	requestFileUpload: vi.fn(),
	confirmFileUpload: vi.fn(),
	list: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	OS_API_URL: `${window.location.origin}/api`,
	osApi: {
		osWorkspaces: { resources, outputs: { list: vi.fn(), library: vi.fn() } },
		osShares: { shares: { list: vi.fn() } },
	},
}));
import { useWorkspaceFileUploads } from "./workspace-file-upload";
import { WorkspaceOutputsPanel } from "./workspace-outputs-panel";
import type { WorkspaceOutputsPanelItem } from "./workspace-outputs-model";
import { canvasOutputsQueryOptions } from "@/lib/query-options/workspaces";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
let client: QueryClient;

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick++)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}
beforeEach(() => {
	vi.clearAllMocks();
	resources.confirmFileUpload.mockResolvedValue({
		outputId: "output-1",
		resource: { name: "sample.txt" },
	});
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json({ partNumber: 1, etag: "part-etag" })),
	);
	container = document.createElement("div");
	document.body.append(container);
	client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	root = createRoot(container);
});
afterEach(() => {
	act(() => root.unmount());
	client.clear();
	container.remove();
	vi.unstubAllGlobals();
});

describe("WorkspaceFileUpload", () => {
	it("hides the empty prompt while saving and restores Upload after a failure", async () => {
		const confirmation = Promise.withResolvers<never>();
		const refreshedFiles = Promise.withResolvers<WorkspaceOutputsPanelItem[]>();
		resources.requestFileUpload.mockResolvedValue({
			resourceId: "resource-1",
			partSize: 4,
			parts: [{ partNumber: 1, size: 4, url: "/upload" }],
		});
		resources.confirmFileUpload.mockReturnValueOnce(confirmation.promise);
		const queryFn = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockReturnValue(refreshedFiles.promise);
		function FilesPanel() {
			const files = useQuery<WorkspaceOutputsPanelItem[]>({
				queryKey: canvasOutputsQueryOptions(WORKSPACE_ID).queryKey,
				queryFn,
			});
			return (
				<WorkspaceOutputsPanel
					expanded
					canAuthorWorkspace
					workspaceId={WORKSPACE_ID}
					items={files.data ?? []}
					loading={files.isPending}
					error={files.isError}
					selectedDoc={null}
					onSelect={vi.fn()}
					onBrowseLibrary={vi.fn()}
					onOpenWork={vi.fn()}
					onOpenAgents={vi.fn()}
				/>
			);
		}
		act(() => {
			root.render(
				<QueryClientProvider client={client}>
					<FilesPanel />
				</QueryClientProvider>,
			);
		});
		await flush();
		const empty = () =>
			container.querySelector("[data-workspace-outputs-empty]");
		const picker = container.querySelector<HTMLInputElement>(
			'input[aria-label="Upload workspace files"]',
		)!;
		const chooseFile = () => {
			Object.defineProperty(picker, "files", {
				configurable: true,
				value: [new File(["demo"], "sample.txt", { type: "text/plain" })],
			});
			act(() => picker.dispatchEvent(new Event("change", { bubbles: true })));
		};
		expect(empty()).not.toBeNull();
		chooseFile();
		await flush();
		expect(container.textContent).toContain("sample.txtSaving…");
		expect(empty()).toBeNull();

		confirmation.reject(new Error("The file could not be saved."));
		await flush();
		expect(toasts.error).toHaveBeenCalledWith("Could not upload sample.txt", {
			description: "The file could not be saved.",
		});
		// What failed stays listed with its reason until someone acts on it.
		expect(container.textContent).toContain(
			"sample.txtThe file could not be saved.Retry",
		);
		const uploadButton = Array.from(empty()!.querySelectorAll("button")).find(
			(button) => button.textContent === "Upload",
		);
		const openPicker = vi.spyOn(picker, "click");
		act(() => uploadButton!.click());
		expect(openPicker).toHaveBeenCalledOnce();
		act(() =>
			container
				.querySelector<HTMLButtonElement>(
					'[aria-label="Upload sample.txt again"]',
				)!
				.click(),
		);
		await flush();
		expect(toasts.success).toHaveBeenCalledWith("Uploaded sample.txt");
		expect(empty()).toBeNull();

		refreshedFiles.resolve([
			{
				key: "output:output-1",
				doc: { type: "output", id: "output-1" },
				title: "sample.txt",
				kind: "document",
				kindLabel: "Document",
				updatedAt: new Date().toISOString(),
			},
		]);
		await flush();
		expect(container.querySelector('[aria-label="File uploads"]')).toBeNull();
		expect(
			container.querySelector('[aria-label="Files"]')?.textContent,
		).toContain("sample.txt");
		expect(empty()).toBeNull();
	});

	it("keeps the rest of a drop queued when the active file is cancelled", async () => {
		const part = { partNumber: 1, size: 4, url: "/upload" };
		resources.requestFileUpload.mockImplementation(async ({ filename }) => ({
			resourceId: filename,
			partSize: 4,
			parts: [part],
		}));
		const put = vi.mocked(fetch);
		// Four upload at a time; the fifth waits for a free place.
		for (let place = 0; place < 4; place++)
			put.mockImplementationOnce((_url, options) => {
				const signal = options!.signal!;
				return new Promise<Response>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason));
				});
			});
		function DropTarget() {
			const upload = useWorkspaceFileUploads(WORKSPACE_ID);
			return <div {...upload.dropHandlers}>{upload.progress}</div>;
		}
		act(() => {
			root.render(
				<QueryClientProvider client={client}>
					<DropTarget />
				</QueryClientProvider>,
			);
		});
		const drop = new Event("drop", { bubbles: true, cancelable: true });
		Object.defineProperty(drop, "dataTransfer", {
			value: {
				types: ["Files"],
				files: ["first.txt", "second.txt", "third.txt", "4.txt", "5.txt"].map(
					(name) => new File(["demo"], name),
				),
			},
		});
		act(() => {
			container.firstElementChild!.dispatchEvent(drop);
		});
		await flush();
		expect(drop.defaultPrevented).toBe(true);
		expect(container.textContent).toContain("first.txtUploading 0%");
		expect(container.textContent).toContain("5.txtQueued");
		act(() => {
			container
				.querySelector<HTMLButtonElement>(
					'[aria-label="Cancel upload of first.txt"]',
				)!
				.click();
		});
		await flush();
		expect(put.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
		expect(
			resources.confirmFileUpload.mock.calls.map(([input]) => input.resourceId),
		).toEqual(["5.txt"]);
		expect(toasts.error).not.toHaveBeenCalled();
	});
});
