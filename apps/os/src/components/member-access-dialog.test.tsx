import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { MemberAccessDialog } from "./member-access-dialog";

it("shows the permission save error inside the access dialog", async () => {
	const error = new Error("You cannot change this member’s permissions.");
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<MemberAccessDialog
						member={{
							id: "member",
							email: "member@example.test",
							name: null,
							role: "member",
							customPermissions: null,
						}}
						organizationId="organization"
						canManage
						isSaving={false}
						error={error}
						onClose={vi.fn()}
						onSave={vi.fn()}
					/>
				</QueryClientProvider>,
			),
		);
		expect(
			document.querySelector('[role="dialog"] [role="alert"]')?.textContent,
		).toContain(error.message);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		client.clear();
		vi.unstubAllGlobals();
	}
});
