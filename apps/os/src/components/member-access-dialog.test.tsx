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

it("shows a scopes skeleton and lets an admin recover from a failed load", async () => {
	loadMember.mockResolvedValueOnce({ data: listedMember });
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
		const scopes = await vi.waitFor(() => {
			const section = document.querySelector(
				'[aria-label="Capability scopes"]',
			);
			assert(section);
			return section;
		});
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

it("keeps Save disabled after loading overrides that differ from the list row", async () => {
	const load = Promise.withResolvers<void>();
	loadMember.mockImplementationOnce(async () => {
		await load.promise;
		return { data: { ...listedMember, customPermissions: ["billing:read"] } };
	});
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});

	await withAccessDialog(client, null, async () => {
		await act(async () => load.resolve());
		const override = (permission: string) => {
			const checkbox = [
				...document.querySelectorAll<HTMLButtonElement>('[role="checkbox"]'),
			].find((checkbox) =>
				checkbox.closest("label")?.textContent?.includes(permission),
			);
			assert(checkbox, `Expected a checkbox for ${permission}`);
			return checkbox;
		};
		const save = await vi.waitFor(() => {
			const button = [
				...document.querySelectorAll<HTMLButtonElement>(
					'[role="dialog"] button',
				),
			].find((button) => button.textContent === "Save permissions");
			assert(button);
			expect(override("billing:read").getAttribute("aria-checked")).toBe(
				"true",
			);
			return button;
		});
		expect(override("apps:create").getAttribute("aria-checked")).toBe("false");
		expect(save.disabled).toBe(true);

		const input = override("apps:create")
			.closest("label")
			?.querySelector<HTMLInputElement>('input[type="checkbox"]');
		assert(input);
		await act(async () => input.click());
		expect(save.disabled).toBe(false);
	});
});

it("shows a member loading state and retries a failed request before enabling editing", async () => {
	const load = Promise.withResolvers<void>();
	loadMember
		.mockImplementationOnce(async () => {
			await load.promise;
			throw new Error("Member unavailable");
		})
		.mockResolvedValueOnce({ data: listedMember });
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
		expect(
			dialog.querySelector('[role="status"][data-slot="skeleton"]'),
		).not.toBeNull();
		expect(dialog.querySelector('[role="checkbox"]')).toBeNull();

		await act(async () => load.resolve());
		const retry = await vi.waitFor(() => {
			const button = [
				...dialog.querySelectorAll<HTMLButtonElement>(
					'[data-slot="load-error"] button',
				),
			].find((button) => button.textContent === "Retry");
			assert(button);
			return button;
		});
		expect(dialog.querySelector('[role="checkbox"]')).toBeNull();
		await act(async () => retry.click());
		await vi.waitFor(() => {
			expect(dialog.querySelector('[role="checkbox"]')).not.toBeNull();
		});
		expect(dialog.querySelector('[data-slot="load-error"]')).toBeNull();
	});
});
