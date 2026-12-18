import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
	AgentDisableDialog,
	AgentWorkPermissionsDialog,
	type ConnectedAgent,
} from "./connected-agent-dialogs";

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

it("discards the disable reason when cancelling before opening for another agent", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	const client = new QueryClient();
	function Harness() {
		const [agent, setAgent] = useState<ConnectedAgent | null>(null);
		return (
			<>
				{["A", "B"].map((id) => (
					<button
						key={id}
						onClick={() =>
							setAgent({
								id,
								key: id,
								displayName: `Agent ${id}`,
								status: "active",
							})
						}
					>
						{id}
					</button>
				))}
				<AgentDisableDialog
					organizationId="test-org"
					agent={agent}
					onOpenChange={(open) => {
						if (!open) setAgent(null);
					}}
				/>
			</>
		);
	}
	const button = (label: string) =>
		[...document.querySelectorAll("button")].find(
			(node) => node.textContent === label,
		)!;
	const reason = () =>
		document.querySelector<HTMLTextAreaElement>(
			'textarea[aria-label="Reason for disabling"]',
		)!;

	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<Harness />
				</QueryClientProvider>,
			),
		);
		await act(async () => button("A").click());
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)!.set!.call(reason(), "Only applies to agent A");
			reason().dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(button("Disable agent").disabled).toBe(false);
		await act(async () => button("Cancel").click());
		await act(async () => button("B").click());
		expect(document.body.textContent).toContain("Disable Agent B?");
		expect(reason().value).toBe("");
		expect(button("Disable agent").disabled).toBe(true);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		vi.unstubAllGlobals();
	}
});
