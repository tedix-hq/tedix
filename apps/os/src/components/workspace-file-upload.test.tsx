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

const toasts = vi.hoisted(() => ({
	success: vi.fn(),
	error: vi.fn(),
	message: vi.fn(),
	dismiss: vi.fn(),
}));
vi.mock("@/components/kumo/toast", () => ({ toast: toasts }));

const resources = vi.hoisted(() => ({
	requestFileUpload: vi.fn(),
	confirmFileUpload: vi.fn(),
	list: vi.fn(),
}));
const outputs = vi.hoisted(() => ({
	list: vi.fn(),
	library: vi.fn(),
	archive: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	OS_API_URL: `${window.location.origin}/api`,
	osApi: {
		osWorkspaces: { resources, outputs },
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
	resources.list.mockResolvedValue({ items: [], truncated: false });
	outputs.list.mockResolvedValue({ items: [], truncated: false });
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
		defaultOptions: {
			queries: { retry: false, staleTime: 30_000 },
			mutations: { retry: false },
		},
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
		const refreshedFiles = Promise.withResolvers<{
			items: WorkspaceOutputsPanelItem[];
		}>();
		resources.requestFileUpload.mockResolvedValue({
			resourceId: "resource-1",
			partSize: 4,
			parts: [{ partNumber: 1, size: 4, url: "/upload" }],
		});
		resources.confirmFileUpload.mockReturnValueOnce(confirmation.promise);
		const queryFn = vi
			.fn()
			.mockResolvedValueOnce({ items: [] })
			.mockReturnValue(refreshedFiles.promise);
		function FilesPanel() {
			const files = useQuery<{ items: WorkspaceOutputsPanelItem[] }>({
				queryKey: canvasOutputsQueryOptions(WORKSPACE_ID).queryKey,
				queryFn,
			});
			return (
				<WorkspaceOutputsPanel
					expanded
					canAuthorWorkspace
					workspaceId={WORKSPACE_ID}
					items={files.data?.items ?? []}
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
		const [message, { actions }] = toasts.success.mock.calls[0]!;
		expect(message).toBe("Uploaded sample.txt");
		expect(empty()).toBeNull();

		// Undo archives what this upload added, by ID, and nothing else.
		outputs.archive.mockResolvedValue({ output: { id: "output-1" } });
		act(() => actions[0].onClick());
		await flush();
		expect(outputs.archive.mock.calls).toEqual([[{ outputId: "output-1" }]]);

		refreshedFiles.resolve({
			items: [
				{
					key: "output:output-1",
					doc: { type: "output", id: "output-1" },
					title: "sample.txt",
					kind: "document",
					kindLabel: "Document",
					updatedAt: new Date().toISOString(),
				},
			],
		});
		await flush();
		expect(container.querySelector('[aria-label="File uploads"]')).toBeNull();
		expect(
			container.querySelector('[aria-label="Files"]')?.textContent,
		).toContain("sample.txt");
		expect(empty()).toBeNull();
	});

	it.each([
		["New version", true],
		["Keep both", false],
	] as const)(
		"asks once for a batch and applies %s only to same-folder matches",
		async (label, replace) => {
			outputs.list.mockResolvedValue({
				truncated: false,
				items: [
					{ id: "first", title: "rules.pdf", status: "active" },
					{ id: "second", title: "manual.pdf", status: "active" },
					{
						id: "elsewhere",
						title: "budget.pdf",
						status: "active",
						folderPath: "Plans",
					},
				],
			});
			resources.list.mockResolvedValue({
				truncated: false,
				items: ["first", "second", "elsewhere"].map((id) => ({
					id,
					providerId: "tedix",
					resourceType: "file",
					providerResourceId: id,
					metadata: { mimeType: "application/pdf" },
				})),
			});
			resources.requestFileUpload.mockImplementation(async ({ filename }) => ({
				resourceId: filename,
				partSize: 4,
				parts: [{ partNumber: 1, size: 4, url: "/upload" }],
			}));
			function Picker() {
				return useWorkspaceFileUploads(WORKSPACE_ID).picker;
			}
			act(() =>
				root.render(
					<QueryClientProvider client={client}>
						<Picker />
					</QueryClientProvider>,
				),
			);
			const picker = container.querySelector<HTMLInputElement>(
				'[aria-label="Upload workspace files"]',
			)!;
			Object.defineProperty(picker, "files", {
				value: ["rules.pdf", "manual.pdf", "budget.pdf"].map(
					(name) => new File(["demo"], name),
				),
			});
			act(() => picker.dispatchEvent(new Event("change", { bubbles: true })));
			await flush();
			expect(resources.requestFileUpload).not.toHaveBeenCalled();
			const button = [...document.querySelectorAll("button")].filter(
				(item) => item.textContent === label,
			);
			expect(button).toHaveLength(1);
			act(() => button[0]!.click());
			await flush();
			expect(
				resources.requestFileUpload.mock.calls.map(([input]) => [
					input.filename,
					input.versionOfOutputId,
				]),
			).toEqual([
				["rules.pdf", replace ? "first" : undefined],
				["manual.pdf", replace ? "second" : undefined],
				["budget.pdf", undefined],
			]);
		},
	);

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
		// Settle the uploads left open, so they do not hold the page.
		act(() => {
			[...container.querySelectorAll("button")]
				.find((button) => button.textContent === "Cancel all")
				?.click();
		});
		await flush();
	});

	it("keeps Undo to one folder when two upload at the same time", async () => {
		resources.requestFileUpload.mockImplementation(async ({ filename }) => ({
			resourceId: filename,
			partSize: 4,
			parts: [{ partNumber: 1, size: 4, url: "/upload" }],
		}));
		const saved = (name: string) => ({
			outputId: `output-${name}`,
			resource: { name },
		});
		const slow = Promise.withResolvers<ReturnType<typeof saved>>();
		let refuse = true;
		resources.confirmFileUpload.mockImplementation(async ({ resourceId }) => {
			if (resourceId === "keep-1.txt") return slow.promise;
			if (refuse && resourceId.endsWith("-bad.txt")) throw new Error("No.");
			return saved(resourceId);
		});
		function Files() {
			const upload = useWorkspaceFileUploads(WORKSPACE_ID);
			return (
				<>
					{upload.picker}
					{upload.progress}
				</>
			);
		}
		act(() =>
			root.render(
				<QueryClientProvider client={client}>
					<Files />
				</QueryClientProvider>,
			),
		);
		const picker = container.querySelector<HTMLInputElement>(
			'[aria-label="Upload a folder of files"]',
		)!;
		const choose = async (folder: string, names: string[]) => {
			Object.defineProperty(picker, "files", {
				configurable: true,
				value: names.map((name) =>
					Object.defineProperty(
						new File(["demo"], name),
						"webkitRelativePath",
						{
							value: `${folder}/${name}`,
						},
					),
				),
			});
			act(() => picker.dispatchEvent(new Event("change", { bubbles: true })));
			await flush();
		};
		const messages = () => toasts.success.mock.calls.map(([title]) => title);
		await choose("Keep", ["keep-1.txt", "keep-2.txt", "keep-bad.txt"]);
		await choose("Wrong", ["wrong-1.txt", "wrong-2.txt", "wrong-bad.txt"]);
		// The second folder is done while the first still uploads.
		expect(messages()).toEqual(["Uploaded 2 files to Wrong"]);
		slow.resolve(saved("keep-1.txt"));
		await flush();
		expect(messages()[1]).toBe("Uploaded 2 files to Keep");

		outputs.archive.mockResolvedValue({ results: [] });
		act(() => toasts.success.mock.calls[0]![1].actions[0].onClick());
		await flush();
		expect(JSON.stringify(outputs.archive.mock.calls)).toContain("wrong-1");
		expect(JSON.stringify(outputs.archive.mock.calls)).not.toContain("keep-");

		// Trying both folders' failures again must not join them either.
		refuse = false;
		act(() =>
			[...container.querySelectorAll("button")]
				.find((button) => button.textContent === "Try failed uploads again")!
				.click(),
		);
		await flush();
		expect(messages().slice(2).sort()).toEqual([
			"Uploaded keep-bad.txt",
			"Uploaded wrong-bad.txt",
		]);
	});

	it("saves the same upload again when the connection returns", async () => {
		resources.requestFileUpload.mockResolvedValue({
			resourceId: "resource-1",
			partSize: 4,
			parts: [{ partNumber: 1, size: 4, url: "/upload" }],
		});
		resources.confirmFileUpload.mockRejectedValueOnce(
			new TypeError("Failed to fetch"),
		);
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
			value: { types: ["Files"], files: [new File(["demo"], "sample.txt")] },
		});
		act(() => {
			container.firstElementChild!.dispatchEvent(drop);
		});
		await flush();
		expect(container.textContent).toContain("Waiting for connection…");
		// Closing the page now would forget the file.
		const leave = () => {
			const event = new Event("beforeunload", { cancelable: true });
			window.dispatchEvent(event);
			return event.defaultPrevented;
		};
		expect(leave()).toBe(true);
		act(() => {
			window.dispatchEvent(new Event("online"));
		});
		await flush();
		expect(leave()).toBe(false);
		// A second request would leave a second copy of the file.
		expect(resources.requestFileUpload).toHaveBeenCalledOnce();
		expect(resources.confirmFileUpload.mock.calls[1]).toEqual(
			resources.confirmFileUpload.mock.calls[0],
		);
	});
});
