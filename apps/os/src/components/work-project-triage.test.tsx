import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { osApi } from "@/lib/api";
import { WorkProjectTriage } from "./work-project-triage";

vi.mock("@/lib/api", () => ({
	osApi: { projects: { update: vi.fn(async () => ({})) } },
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: { authority: { role: "owner" } } }),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("shows a former lead's grant and revokes it on confirmation", async () => {
	const projectId = "11111111-1111-4111-8111-111111111111";
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);

	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkProjectTriage
						projectId={projectId}
						leadTediId="22222222-2222-4222-8222-222222222222"
						grant={{
							version: 1,
							tediId: "33333333-3333-4333-8333-333333333333",
							executors: ["any-local"],
						}}
					/>
				</QueryClientProvider>,
			),
		);

		expect(host.textContent).toContain("Another agent still holds");
		const revoke = host.querySelector("button");
		expect(revoke?.textContent).toBe("Revoke triage permission");
		await act(async () => revoke!.click());
		expect(osApi.projects.update).not.toHaveBeenCalled();

		const dialog = document.querySelector('[role="alertdialog"]');
		const confirm = [...(dialog?.querySelectorAll("button") ?? [])].find(
			(button) => button.textContent === "Revoke triage permission",
		);
		expect(confirm).toBeDefined();
		await act(async () => confirm!.click());
		expect(osApi.projects.update).toHaveBeenCalledExactlyOnceWith({
			id: projectId,
			workTriage: null,
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
