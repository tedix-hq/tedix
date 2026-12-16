import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { WorkspaceIconField } from "./workspace-icon-field";

const workspaces = vi.hoisted(() => ({
	setIcon: vi.fn(),
	removeIcon: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ osApi: { osWorkspaces: { workspaces } } }));

const workspace = {
	id: "workspace-example",
	name: "Example workspace",
	iconUrl: "/icon.png",
} as OsWorkspace;
const serverMessage = "Unexpected server response";
let client: QueryClient;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function button(label: string, scope: ParentNode = document) {
	const match = Array.from(scope.querySelectorAll("button")).find(
		(button) => button.textContent?.trim() === label,
	);
	if (!match) throw new Error(`Missing button: ${label}`);
	return match;
}

function confirmation() {
	const dialog = document.querySelector('[role="alertdialog"]');
	if (!dialog) throw new Error("Missing removal confirmation");
	return dialog;
}

beforeEach(async () => {
	vi.resetAllMocks();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	client = new QueryClient();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<WorkspaceIconField workspace={workspace} />
			</QueryClientProvider>,
		);
	});
});

afterEach(() => {
	act(() => root.unmount());
	client.clear();
	host.remove();
	vi.unstubAllGlobals();
});

it("only requests removal after confirmation and offers a retry with plain text on failure", async () => {
	workspaces.removeIcon
		.mockRejectedValueOnce(new Error(serverMessage))
		.mockResolvedValueOnce({});

	await act(async () => button("Remove", host).click());
	expect(confirmation().textContent).toContain("Remove the workspace icon?");
	expect(workspaces.removeIcon).not.toHaveBeenCalled();

	await act(async () => button("Cancel", confirmation()).click());
	expect(workspaces.removeIcon).not.toHaveBeenCalled();

	await act(async () => button("Remove", host).click());
	await act(async () => {
		button("Remove icon", confirmation()).click();
		await vi.waitFor(() => expect(workspaces.removeIcon).toHaveBeenCalled());
	});
	await vi.waitFor(() => {
		expect(confirmation().textContent).toContain(
			"The icon could not be removed.",
		);
	});
	expect(confirmation().textContent).not.toContain(serverMessage);
	expect(workspaces.removeIcon).toHaveBeenCalledExactlyOnceWith({
		workspaceId: workspace.id,
	});

	await act(async () => button("Try again", confirmation()).click());
	await vi.waitFor(() => {
		expect(document.querySelector('[role="alertdialog"]')).toBeNull();
	});
	expect(workspaces.removeIcon).toHaveBeenCalledTimes(2);
});

it("shows plain text when the upload request fails", async () => {
	workspaces.setIcon.mockRejectedValue(new Error(serverMessage));
	const input = host.querySelector('input[type="file"]');
	if (!input) throw new Error("Missing icon upload input");
	const file = new File(["icon"], "icon.png", { type: "image/png" });
	Object.defineProperty(input, "files", { value: [file] });

	await act(async () =>
		input.dispatchEvent(new Event("change", { bubbles: true })),
	);
	await vi.waitFor(() => {
		expect(host.textContent).toContain("The icon could not be uploaded.");
	});
	expect(workspaces.setIcon).toHaveBeenCalledExactlyOnceWith({
		workspaceId: workspace.id,
		contentType: "image/png",
		fileData: "aWNvbg==",
	});
	expect(host.textContent).not.toContain(serverMessage);
});
