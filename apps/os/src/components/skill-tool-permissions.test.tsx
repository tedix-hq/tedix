import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { SkillToolPermissions } from "./skill-tool-permissions";

const api = vi.hoisted(() => ({
	role: "admin",
	get: vi.fn(),
	listSkillToolConsents: vi.fn(),
	issueSkillToolConsent: vi.fn(),
	revokeSkillToolConsent: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: { skills: { get: api.get }, mcpGovernance: api },
}));
vi.mock("@/lib/use-tedi-names", () => ({
	useTediNames: () => ({ tedi: "Test tedi" }),
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: { authority: { role: api.role } } }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("uses the reviewed account and revision, refreshes after a decision, and switches to status only for a member", async () => {
	const skill = { id: "skill", revision: 3, tediId: "tedi" } as SkillEntry;
	const tool = {
		namespace: "files",
		method: "delete_file",
		appSlug: "org-files",
		toolId: "delete-file",
		title: "Delete a file",
		description: "Removes a file for good.",
		account: "Files · Shared",
		mountDigest: "mount",
		accountRevision: "account",
	};
	let allowed = false;
	api.listSkillToolConsents.mockImplementation(async () => ({
		data: [],
		tools: [
			{
				...tool,
				status: allowed ? "allowed" : "not_allowed",
				consentId: allowed ? "receipt" : null,
			},
		],
	}));
	api.issueSkillToolConsent.mockImplementation(async () => {
		allowed = true;
	});
	api.revokeSkillToolConsent.mockImplementation(async () => {
		allowed = false;
	});
	api.get.mockResolvedValue({
		toolStatuses: [
			{ namespace: "files", method: "delete_file", status: "ended" },
		],
	});
	const node = document.createElement("div");
	const root = createRoot(node);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const render = () =>
		act(() =>
			root.render(
				<QueryClientProvider client={client}>
					<SkillToolPermissions skill={skill} />
				</QueryClientProvider>,
			),
		);
	const button = () => node.querySelector("button");
	const waitForText = async (text: string) =>
		vi.waitFor(async () => {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(node.textContent).toContain(text);
		});
	try {
		render();
		await waitForText("Files · Shared");
		expect(node.textContent).toContain("Removes a file for good.");
		await act(async () => button()?.click());
		expect(api.issueSkillToolConsent).toHaveBeenCalledWith(
			expect.objectContaining({
				skillId: "skill",
				skillRevision: 3,
				tediId: "tedi",
				toolId: "delete-file",
				expectedMountDigest: "mount",
				expectedAccountRevision: "account",
			}),
		);
		await waitForText("Withdraw");
		await act(async () => button()?.click());
		expect(api.revokeSkillToolConsent).toHaveBeenCalledWith({ id: "receipt" });
		await waitForText("Asks each time");
		api.listSkillToolConsents.mockRejectedValueOnce(
			Object.assign(new Error("Refused"), { code: "FORBIDDEN" }),
		);
		await act(() => client.resetQueries());
		await waitForText("Could not load these permissions");
		expect(node.textContent).not.toContain("Ask an organization admin");
		api.role = "member";
		render();
		await waitForText("Permission ended");
		expect(button()).toBeNull();
		expect(node.textContent).toContain(
			"It can change or delete information in Files.",
		);
		expect(node.textContent).not.toContain("Files · Shared");
	} finally {
		act(() => root.unmount());
		client.clear();
	}
});
