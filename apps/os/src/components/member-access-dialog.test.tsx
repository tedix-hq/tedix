import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Member } from "@tedix/api-contract/schemas/organization";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { assert, expect, it, vi } from "vite-plus/test";
import {
	capabilityScopesQueryOptions,
	memberQueryOptions,
} from "@/lib/query-options/admin";
import { MemberAccessDialog } from "./member-access-dialog";

const { loadMember, loadScopes } = vi.hoisted(() => ({
	loadMember: vi.fn(),
	loadScopes: vi.fn(),
}));

const listedMember: Member = {
	id: "member",
	organizationId: "organization",
	descopeUserId: "test-user",
	email: "member@example.test",
	name: null,
	avatarUrl: null,
	role: "member",
	customPermissions: ["apps:create"],
	status: null,
	invitedAt: null,
	invitedBy: null,
	inviteAcceptedAt: null,
	lastActiveAt: null,
	createdAt: null,
	updatedAt: null,
};

vi.mock("@/lib/query-options/admin", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/query-options/admin")>();
	return {
		...actual,
		memberQueryOptions: (
			input: Parameters<typeof actual.memberQueryOptions>[0],
		) => ({
			...actual.memberQueryOptions(input),
			queryFn: loadMember,
		}),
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
	client.setQueryDefaults(
		memberQueryOptions({
			organizationId: "organization",
			memberId: listedMember.id,
		}).queryKey,
		{ enabled: true },
	);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<MemberAccessDialog
						member={listedMember}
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
	loadMember.mockResolvedValueOnce({ data: listedMember });
	const error = new Error("You cannot change this member’s permissions.");
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	await withAccessDialog(client, error, () =>
		vi.waitFor(() => {
			expect(
				document.querySelector('[role="dialog"] [role="alert"]')?.textContent,
			).toContain(error.message);
		}),
	);
});

async function retryLoad(container: Element, label = "Try again") {
	const retry = await vi.waitFor(() => {
		const button = [...container.querySelectorAll("button")].find(
			(button) => button.textContent === label,
		);
		assert(button);
		return button;
	});
	await act(async () => retry.click());
}

it("shows granted scopes after retrying a failed load", async () => {
	loadMember.mockResolvedValueOnce({ data: listedMember });
	const grant = {
		scope: "mcp:apps.write",
		label: "Manage apps",
		description: "Create apps",
	};
	const initialLoad = Promise.withResolvers<void>();
	loadScopes
		.mockImplementationOnce(async () => {
			await initialLoad.promise;
			throw new Error("Scopes unavailable");
		})
		.mockResolvedValueOnce({ data: [grant] });
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false, retry: false } },
	});
	client.setQueryDefaults(
		capabilityScopesQueryOptions("organization").queryKey,
		{ enabled: true },
	);

	await withAccessDialog(client, null, async () => {
		const scopes = await vi.waitFor(() => {
			const section = document.querySelector(
				'[aria-label="Access for connected apps and agents"]',
			);
			assert(section);
			return section;
		});
		expect(scopes.querySelector('[role="status"]')).not.toBeNull();

		await act(async () => initialLoad.resolve());
		await retryLoad(scopes, "Try again");
		await vi.waitFor(() => {
			expect(scopes.textContent).toContain(grant.description);
		});
		expect(scopes.querySelector('[data-slot="load-error"]')).toBeNull();
	});
});

it("blocks editing cached permissions and treats fresh overrides after retry as unchanged", async () => {
	const load = Promise.withResolvers<void>();
	loadMember
		.mockImplementationOnce(async () => {
			await load.promise;
			throw new Error("Member unavailable");
		})
		.mockResolvedValueOnce({
			data: { ...listedMember, customPermissions: ["billing:read"] },
		});
	const client = new QueryClient({
		defaultOptions: {
			queries: { enabled: false, retry: false, staleTime: Infinity },
		},
	});
	client.setQueryData(
		memberQueryOptions({
			organizationId: "organization",
			memberId: listedMember.id,
		}).queryKey,
		{ data: listedMember },
	);

	await withAccessDialog(client, null, async () => {
		const dialog = document.querySelector('[role="dialog"]');
		assert(dialog);
		expect(dialog.querySelector('[role="status"]')).not.toBeNull();
		expect(dialog.querySelector('[role="checkbox"]')).toBeNull();

		await act(async () => load.resolve());
		await vi.waitFor(() => {
			expect(dialog.querySelector('[data-slot="load-error"]')).not.toBeNull();
		});
		expect(dialog.querySelector('[role="checkbox"]')).toBeNull();
		await retryLoad(dialog);
		const override = (permission: string) => {
			const checkbox = [...dialog.querySelectorAll('[role="checkbox"]')].find(
				(checkbox) =>
					checkbox.closest("label")?.textContent?.includes(permission),
			);
			assert(checkbox, `Expected a checkbox for ${permission}`);
			return checkbox;
		};
		const save = await vi.waitFor(() => {
			const button = [...dialog.querySelectorAll("button")].find(
				(button) => button.textContent === "Save permissions",
			);
			assert(button);
			expect(override("billing:read").getAttribute("aria-checked")).toBe(
				"true",
			);
			return button;
		});
		expect(dialog.querySelector('[data-slot="load-error"]')).toBeNull();
		const apps = override("apps:create");
		expect(apps.getAttribute("aria-checked")).toBe("false");
		expect(save.disabled).toBe(true);
		const input = apps
			.closest("label")
			?.querySelector<HTMLInputElement>('input[type="checkbox"]');
		assert(input);
		await act(async () => input.click());
		expect(save.disabled).toBe(false);
	});
});
