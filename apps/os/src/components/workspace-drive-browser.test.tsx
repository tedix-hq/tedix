import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspaces";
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

const resources = vi.hoisted(() => ({
	listDriveFiles: vi.fn(),
	readDriveFile: vi.fn(),
	readPdf: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	OS_API_URL: `${window.location.origin}/api`,
	osApi: { osWorkspaces: { resources } },
}));
import { WorkspaceDriveBrowser } from "./workspace-drive-browser";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const RESOURCE_ID = "22222222-2222-4222-8222-222222222222";
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
let client: QueryClient;

const resource = (resourceType: "file" | "folder"): OsWorkspaceResource =>
	({
		id: RESOURCE_ID,
		workspaceId: WORKSPACE_ID,
		providerId: "google-drive",
		resourceType,
		providerResourceId: "drive-id",
		name: resourceType === "folder" ? "Research folder" : "Report.pdf",
		status: "active",
	}) as OsWorkspaceResource;

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 8; tick++)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}
async function show(value: OsWorkspaceResource) {
	act(() => {
		root.render(
			<QueryClientProvider client={client}>
				<WorkspaceDriveBrowser
					workspaceId={WORKSPACE_ID}
					resource={value}
					open
					onOpenChange={vi.fn()}
				/>
			</QueryClientProvider>,
		);
	});
	await flush();
}

beforeEach(() => {
	vi.clearAllMocks();
	container = document.createElement("div");
	document.body.append(container);
	client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	root = createRoot(container);
});
afterEach(() => {
	act(() => root.unmount());
	client.clear();
	container.remove();
});

describe("WorkspaceDriveBrowser", () => {
	it("lists a folder's files and previews a chosen text file", async () => {
		const notes = {
			id: "notes-1",
			name: "notes.txt",
			mimeType: "text/plain",
			modifiedTime: null,
			version: "3",
		};
		resources.listDriveFiles.mockResolvedValue({
			items: [
				notes,
				{
					...notes,
					id: "sub-1",
					name: "Archive",
					mimeType: "application/vnd.google-apps.folder",
				},
			],
			nextPageToken: null,
		});
		resources.readDriveFile.mockResolvedValue({
			read: {
				resourceId: RESOURCE_ID,
				file: notes,
				contentMimeType: "text/plain",
				encoding: "base64",
				data: btoa("Quarterly notes"),
				byteOffset: 0,
				byteLength: 15,
				nextByteOffset: null,
			},
		});
		await show(resource("folder"));

		const text = () => document.body.textContent ?? "";
		expect(text()).toContain("notes.txt");
		expect(text()).toContain("Archive");
		const buttons = [...document.body.querySelectorAll("button")];
		expect(
			buttons.find((b) => b.textContent?.includes("Archive"))?.disabled,
		).toBe(true);

		act(() => {
			buttons.find((b) => b.textContent?.includes("notes.txt"))!.click();
		});
		await flush();

		expect(resources.readDriveFile).toHaveBeenCalledWith(
			{ workspaceId: WORKSPACE_ID, resourceId: RESOURCE_ID, fileId: "notes-1" },
			expect.anything(),
		);
		expect(
			document.body.querySelector("[data-drive-text-preview]")?.textContent,
		).toContain("Quarterly notes");
	});

	it("reads an attached PDF page by page", async () => {
		resources.readDriveFile.mockResolvedValue({
			read: {
				resourceId: RESOURCE_ID,
				file: {
					id: "drive-id",
					name: "Report.pdf",
					mimeType: "application/pdf",
					modifiedTime: null,
					version: "1",
				},
				contentMimeType: "application/pdf",
				encoding: "base64",
				data: "",
				byteOffset: 0,
				byteLength: 0,
				nextByteOffset: 8192,
			},
		});
		resources.readPdf.mockResolvedValue({
			pdf: {
				totalPages: 2,
				hasMorePages: true,
				pages: [
					{
						page: 1,
						text: "Findings summary",
						truncated: false,
						nextCharOffset: null,
					},
				],
			},
		});
		await show(resource("file"));

		expect(
			document.body.querySelector("[data-drive-pdf-preview]")?.textContent,
		).toContain("Findings summary");
		expect(document.body.textContent).toContain("Page 1 of 2");
	});
});
