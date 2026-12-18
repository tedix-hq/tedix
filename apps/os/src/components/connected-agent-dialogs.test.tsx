import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import { AgentWorkPermissionsDialog } from "./connected-agent-dialogs";

it("labels the selected Work scope when the granted project is missing", async () => {
	const client = new QueryClient();
	const container = document.createElement("div");
	const root = createRoot(container);
	const projectId = "3243474e-8df7-4ad3-a4b0-f93fabe27101";
	document.body.append(container);

	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<AgentWorkPermissionsDialog
						organizationId="test-org"
						agent={{
							id: "test-agent",
							key: "test-agent",
							displayName: "Test agent",
							status: "active",
							workManagement: {
								scope: "project",
								projectId,
								actions: ["specification"],
							},
						}}
						projects={[]}
						onOpenChange={() => {}}
					/>
				</QueryClientProvider>,
			),
		);

		const scope = document.querySelector(
			'[role="combobox"][aria-label="Work scope for Test agent"]',
		);
		expect(scope?.getAttribute("aria-expanded")).toBe("false");
		expect(scope?.textContent).toBe("Project no longer available");
	} finally {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
	}
});
