import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const { getFile } = vi.hoisted(() => ({ getFile: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: {},
	createOsInspectionApi: () => ({
		osWorkspaces: {
			workspaces: {
				get: async () => ({ workspace: { name: "Inspected workspace" } }),
			},
			outputs: {
				list: async () => ({
					items: [
						{
							id: "file-1",
							title: "Quarterly notes",
							kind: "document",
							updatedAt: "2026-12-01T10:00:00Z",
						},
					],
				}),
				get: getFile,
			},
		},
	}),
}));

import { WorkspaceInspectionPage } from "./workspace-inspection-page";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const privacyMessage = "This file cannot be shown.";
const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	host.remove();
	getFile.mockReset();
});

function findButton(label: string) {
	return [...host.querySelectorAll("button")].find((button) =>
		button.textContent?.includes(label),
	);
}

async function waitForView(assertion: () => void) {
	await vi.waitFor(
		async () => {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			assertion();
		},
		{ timeout: 5000 },
	);
}

async function openFile() {
	client = new QueryClient();
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkspaceInspectionPage workspaceId="workspace-1" />
			</QueryClientProvider>,
		),
	);
	await waitForView(() => expect(findButton("Quarterly notes")).toBeDefined());
	await act(async () => findButton("Quarterly notes")!.click());
}

it.each(["FORBIDDEN", "NOT_FOUND"])(
	"shows the privacy message without Retry for %s",
	async (code) => {
		getFile.mockRejectedValueOnce(Object.assign(new Error(code), { code }));
		await openFile();
		await waitForView(() => expect(host.textContent).toContain(privacyMessage));
		expect(findButton("Retry")).toBeUndefined();
	},
);

it.each([
	[
		"server failure",
		Object.assign(new Error("Internal Server Error"), {
			code: "INTERNAL_SERVER_ERROR",
			status: 500,
		}),
	],
	["network failure", new TypeError("Failed to fetch")],
])("can retry the selected file after a %s", async (_label, error) => {
	getFile.mockRejectedValueOnce(error).mockResolvedValueOnce({
		output: { title: "Quarterly notes" },
		currentRevision: {
			content: {
				kind: "document",
				richText: {
					type: "doc",
					content: [
						{
							type: "paragraph",
							content: [{ type: "text", text: "Notes loaded" }],
						},
					],
				},
			},
		},
	});
	await openFile();
	await waitForView(() =>
		expect(host.textContent).toContain("This file could not be loaded"),
	);
	expect(host.textContent).not.toContain(privacyMessage);
	expect(findButton("Retry")).toBeDefined();
	await act(async () => findButton("Retry")!.click());
	await waitForView(() => expect(host.textContent).toContain("Notes loaded"));
	expect(getFile.mock.calls.map(([input]) => input)).toEqual([
		{ outputId: "file-1" },
		{ outputId: "file-1" },
	]);
});
