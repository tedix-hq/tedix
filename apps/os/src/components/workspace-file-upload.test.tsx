import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
	},
}));
import { useWorkspaceFileUploads } from "./workspace-file-upload";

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
		vi
			.fn()
			.mockResolvedValue(
				new Response(JSON.stringify({ partNumber: 1, etag: "part-etag" })),
			),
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
	it("keeps the rest of a drop queued when the active file is cancelled", async () => {
		const part = { partNumber: 1, size: 4, url: "/upload" };
		resources.requestFileUpload.mockImplementation(async ({ filename }) => ({
			resourceId: filename,
			partSize: 4,
			parts: [part],
		}));
		const put = vi.mocked(fetch);
		put
			.mockImplementationOnce((_url, options) => {
				const signal = options!.signal!;
				return new Promise<Response>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason));
				});
			})
			.mockImplementation(async () =>
				Response.json({ partNumber: 1, etag: "part-etag" }),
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
			value: {
				types: ["Files"],
				files: ["first.txt", "second.txt", "third.txt"].map(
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
		expect(container.textContent).toContain("second.txtQueued");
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
		).toEqual(["second.txt", "third.txt"]);
		expect(toasts.error).not.toHaveBeenCalled();
	});
});
