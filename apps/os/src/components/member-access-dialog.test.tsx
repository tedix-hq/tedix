import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { assert, expect, it, vi } from "vite-plus/test";
import { capabilityScopesQueryOptions } from "@/lib/query-options/admin";
import { MemberAccessDialog } from "./member-access-dialog";

const loadScopes = vi.hoisted(() => vi.fn());

vi.mock("@/lib/query-options/admin", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/query-options/admin")>();
	return {
		...actual,
		capabilityScopesQueryOptions: (organizationId: string) => ({
			...actual.capabilityScopesQueryOptions(organizationId),
			queryFn: loadScopes,
		}),
	};
});

async function withAccessDialog(
	client: QueryClient,
	error: unknown,
	check: () => void | Promise<void>,
) {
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
		await check();
	} finally {
		await act(async () => root.unmount());
		host.remove();
		client.clear();
		vi.unstubAllGlobals();
	}
}

it("shows the permission save error inside the access dialog", async () => {
	const error = new Error("You cannot change this member’s permissions.");
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	await withAccessDialog(client, error, () => {
		expect(
			document.querySelector('[role="dialog"] [role="alert"]')?.textContent,
		).toContain(error.message);
	});
});

it("shows a scopes skeleton and lets an admin recover from a failed load", async () => {
	const initialLoad = Promise.withResolvers<void>();
	loadScopes
		.mockImplementationOnce(async () => {
			await initialLoad.promise;
			throw new Error("Scopes unavailable");
		})
		.mockResolvedValueOnce({ data: [] });
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false, retry: false } },
	});
	client.setQueryDefaults(
		capabilityScopesQueryOptions("organization").queryKey,
		{ enabled: true },
	);

	await withAccessDialog(client, null, async () => {
		const scopes = document.querySelector('[aria-label="Capability scopes"]');
		assert(scopes);
		expect(
			scopes.querySelector('[role="status"][data-slot="skeleton"]'),
		).not.toBeNull();
		expect(loadScopes).toHaveBeenCalledTimes(1);

		await act(async () => initialLoad.resolve());
		const retry = await vi.waitFor(() => {
			const button = [
				...scopes.querySelectorAll<HTMLButtonElement>(
					'[data-slot="load-error"] button',
				),
			].find((button) => button.textContent === "Retry");
			assert(button, "Expected a Retry button in the scopes load error");
			return button;
		});
		await act(async () => retry.click());

		await vi.waitFor(() => {
			expect(scopes.textContent).toContain(
				"These permissions grant no capability scopes.",
			);
		});
		expect(loadScopes).toHaveBeenCalledTimes(2);
		expect(scopes.querySelector('[data-slot="load-error"]')).toBeNull();
	});
});
