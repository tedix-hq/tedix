import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { WorkspaceFormDialog } from "./workspace-form-dialog";

vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: undefined }),
}));
vi.mock("./workspace-icon-field", () => ({ WorkspaceIconField: () => null }));
vi.mock("./workspace-chats-field", () => ({ WorkspaceChatsField: () => null }));
vi.mock("./workspace-default-tedi-field", () => ({
	WorkspaceDefaultTediField: () => null,
}));
vi.mock("./workspace-agent-access-field", () => ({
	WorkspaceAgentAccessField: () => null,
}));

// Blank fields here would erase the description when the person saves.
it("opens with the workspace's own name and description", async () => {
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const workspace = {
		id: "workspace-1",
		name: "Finance ops",
		description: "Invoices",
	} as OsWorkspace;
	const render = () =>
		act(async () =>
			root.render(
				<QueryClientProvider client={new QueryClient()}>
					<WorkspaceFormDialog
						mode="edit"
						open
						workspace={workspace}
						onOpenChange={() => {}}
						onSaved={() => {}}
					/>
				</QueryClientProvider>,
			),
		);
	try {
		await render();
		await render();
		expect(document.querySelector("input")?.value).toBe("Finance ops");
		expect(document.querySelector("textarea")?.value).toBe("Invoices");
	} finally {
		act(() => root.unmount());
		host.remove();
	}
});
