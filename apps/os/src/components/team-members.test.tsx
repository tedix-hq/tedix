import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Permission } from "@tedix/auth/rbac-definitions";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/kumo/tooltip";
import { MEMBERS_PAGE_SIZE } from "@/lib/query-options/admin";
import { TeamMembersPanel } from "./team-members";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const {
	listMembers,
	inviteMember,
	removeMember,
	removalPreview,
	permissions,
	refetch,
} = vi.hoisted(() => ({
	permissions: ["team:read", "team:manage"] as Permission[],
	refetch: vi.fn(),
	listMembers: vi.fn(),
	inviteMember: vi.fn(),
	removeMember: vi.fn(),
	removalPreview: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		members: {
			listMembers,
			inviteMember,
			removeMember,
			removalPreview,
			listRemovals: vi.fn(),
			getRemoval: vi.fn(),
			getMember: vi.fn(),
		},
	},
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		refetch,
		data: {
			organization: { id: "org-1", type: "team" },
			authority: { permissions, role: "admin" },
		},
	}),
}));
vi.mock("@/lib/use-os-identity", () => ({
	useOsIdentity: () => ({ email: "admin@example.com" }),
}));
vi.mock("@/components/membership-reconciliation-summary", () => ({
	MembershipReconciliationSummary: () => null,
}));

it("clears the address error on edit and shows an alert if the member list refresh fails", async () => {
	listMembers
		.mockResolvedValueOnce({ data: [], pagination: { total: 0 } })
		.mockRejectedValue(new Error("Failed to fetch"));
	inviteMember.mockResolvedValue({ data: { email: "new@example.com" } });

	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<TooltipProvider>
						<TeamMembersPanel page={1} onPageChange={vi.fn()} />
					</TooltipProvider>
				</QueryClientProvider>,
			);
		});
		const inviteButton = await vi.waitFor(async () => {
			await act(async () => {});
			const button = [...host.querySelectorAll("button")].find(
				(item) => item.textContent?.trim() === "Invite member",
			);
			expect(button).toBeDefined();
			return button!;
		});
		await act(async () => inviteButton.click());

		const input =
			document.querySelector<HTMLInputElement>("#invite-recipients")!;
		const dialog = input.closest('[role="dialog"]')!;
		const submit = dialog.querySelector<HTMLButtonElement>('[type="submit"]')!;
		const editAddress = (address: string) =>
			act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)!.set!.call(input, address);
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});

		await editAddress("not-an-address");
		await act(async () => submit.click());
		expect(dialog.textContent).toContain("Check this address: not-an-address");
		expect(inviteMember).not.toHaveBeenCalled();

		await editAddress("new@example.com");
		expect(dialog.querySelector('[role="alert"]')).toBeNull();
		await act(async () => submit.click());

		await vi.waitFor(async () => {
			await act(async () => {});
			const alert = document.querySelector('[role="dialog"] [role="alert"]');
			expect(alert?.textContent).toMatch(/sent.*refresh/i);
		});
		expect(inviteMember).toHaveBeenCalledTimes(1);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it.each([
	{ status: "active", action: "Remove member", partial: false },
	{ status: "active", action: "Remove member", partial: true },
	{ status: "invited", action: "Withdraw invitation", partial: false },
])(
	"$action returns to the first page when the last row on page two is gone (partial: $partial)",
	async ({ status, action, partial }) => {
		const firstMember = {
			id: "first-member",
			email: "first@example.com",
			role: "member",
			status: "active",
		};
		const lastMember = {
			...firstMember,
			id: "last-member",
			email: "last@example.com",
			status,
			invitedAt: "2020-01-01 00:00:00",
		};
		listMembers.mockReset().mockImplementation(async ({ offset }) => {
			const removed = removeMember.mock.calls.length > 0;
			return {
				data: offset === 0 ? [firstMember] : removed ? [] : [lastMember],
				pagination: { total: MEMBERS_PAGE_SIZE + (removed ? 0 : 1) },
			};
		});
		removeMember.mockReset().mockResolvedValue({});
		removalPreview.mockResolvedValue({
			counts: {
				openTasks: 0,
				privateWorkspaces: 0,
				privateFiles: 0,
				tedis: 0,
				connections: 0,
				shareLinks: 0,
				repeatingTasks: 0,
			},
			items: { transfers: [], needsAccount: [] },
			recipients: [],
			blockedByRepeatingTasks: false,
			reviewedInventory: "empty-inventory",
			uncheckedScheduleHosts: partial
				? [{ slug: "offline-tedi", reason: "The runtime returned HTTP 404" }]
				: [],
		});

		const onFiltersChange = vi.fn();
		function MembersWithPagination() {
			const [page, setPage] = useState(2);
			return (
				<TeamMembersPanel
					page={page}
					onPageChange={setPage}
					onFiltersChange={onFiltersChange}
				/>
			);
		}

		const client = new QueryClient();
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<TooltipProvider>
							<MembersWithPagination />
						</TooltipProvider>
					</QueryClientProvider>,
				);
			});

			const actionButton = await vi.waitFor(async () => {
				await act(async () => {});
				const button = host.querySelector<HTMLButtonElement>(
					status === "invited"
						? '[aria-label="Withdraw invitation for last@example.com"]'
						: '[aria-label="Actions for last@example.com"]',
				);
				expect(button).not.toBeNull();
				return button!;
			});
			await act(async () => actionButton.click());
			if (status === "active") {
				const remove = [
					...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
				].find((item) => item.textContent?.trim() === action);
				await act(async () => remove!.click());
			}
			expect(removeMember).not.toHaveBeenCalled();
			const confirm = await vi.waitFor(async () => {
				await act(async () => {});
				const button = [
					...document.querySelectorAll<HTMLButtonElement>(
						'[role="alertdialog"] button',
					),
				].find((item) => item.textContent?.trim() === action);
				expect(button?.disabled).toBe(partial);
				if (partial)
					expect(
						button?.closest('[role="alertdialog"]')?.textContent,
					).toContain("offline-tedi: The runtime returned HTTP 404");
				return button!;
			});
			if (partial) {
				const dialog = confirm.closest('[role="alertdialog"]');
				expect(dialog?.textContent).toContain("Could not be checked");
				const acknowledge = dialog?.querySelector<HTMLInputElement>(
					'input[type="checkbox"]',
				);
				expect(acknowledge).toBeTruthy();
				await act(async () => acknowledge!.click());
				expect(confirm.disabled).toBe(false);
			}
			await act(async () => confirm!.click());

			await vi.waitFor(async () => {
				await act(async () => {});
				expect(host.textContent).toContain(firstMember.email);
			});
			const findRecord = [...host.querySelectorAll("button")].find(
				(button) => button.textContent?.trim() === "Find removal record",
			);
			if (status === "invited") {
				expect(findRecord).toBeUndefined();
			} else {
				expect(findRecord).toBeDefined();
				await act(async () => findRecord!.click());
				expect(onFiltersChange).toHaveBeenCalledWith({
					q: lastMember.email,
					status: "removed",
					role: undefined,
				});
			}
			expect(removeMember).toHaveBeenCalledWith({
				organizationId: "org-1",
				memberId: lastMember.id,
				...(partial
					? {
							acceptUncheckedScheduleHosts: true,
							reviewedInventory: "empty-inventory",
						}
					: {}),
			});
		} finally {
			await act(async () => root.unmount());
			client.clear();
			host.remove();
		}
	},
);

it("shows item details and the selected new owner before confirmation", async () => {
	listMembers.mockReset().mockResolvedValue({
		data: [
			{
				id: "departing-member",
				email: "departing@example.com",
				role: "member",
				status: "active",
			},
		],
		pagination: { total: 1 },
	});
	removalPreview.mockResolvedValue({
		counts: { openTasks: 1 },
		items: {
			transfers: [
				{ kind: "task", id: "task-1", title: "Review the launch checklist" },
				{ kind: "file", hiddenCount: 2 },
			],
			needsAccount: [
				{ kind: "connection", id: "account-1", title: "Studio billing" },
			],
		},
		recipients: [
			{
				memberId: "recipient-member",
				name: "Jamie Rivera",
				email: "jamie@example.com",
			},
		],
		blockedByRepeatingTasks: false,
		reviewedInventory: "handover-inventory",
	});

	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<TooltipProvider>
						<TeamMembersPanel page={1} onPageChange={vi.fn()} />
					</TooltipProvider>
				</QueryClientProvider>,
			);
		});
		const actions = await vi.waitFor(async () => {
			await act(async () => {});
			const button = host.querySelector<HTMLButtonElement>(
				'[aria-label="Actions for departing@example.com"]',
			);
			expect(button).not.toBeNull();
			return button!;
		});
		await act(async () => actions.click());
		const remove = [
			...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
		].find((item) => item.textContent?.trim() === "Remove member");
		await act(async () => remove!.click());
		const ownerField = await vi.waitFor(async () => {
			await act(async () => {});
			const field = document.querySelector<HTMLElement>(
				'[role="alertdialog"] [role="combobox"]',
			);
			expect(field).not.toBeNull();
			return field!;
		});

		await act(async () => ownerField.click());
		const option = document.querySelector<HTMLElement>('[role="option"]');
		await act(async () => option!.click());

		expect(ownerField.textContent).toBe("Jamie Rivera (jamie@example.com)");
		const dialog = ownerField.closest('[role="alertdialog"]');
		expect(
			dialog?.querySelector('[aria-label="Transfers"]')?.textContent,
		).toContain("Review the launch checklist");
		expect(
			dialog?.querySelector('[aria-label="Transfers"]')?.textContent,
		).toContain("2 files · Names hidden");
		expect(
			dialog?.querySelector('[aria-label="Needs a new account"]')?.textContent,
		).toContain("Studio billing");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("separates member read, management, and platform diagnostic access", async () => {
	const client = new QueryClient();
	const host = document.createElement("div");
	const root = createRoot(host);
	const render = () =>
		act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<TooltipProvider>
						<TeamMembersPanel inviting page={1} onPageChange={vi.fn()} />
					</TooltipProvider>
				</QueryClientProvider>,
			),
		);
	try {
		listMembers.mockReset().mockResolvedValue({
			data: [
				{
					id: "owner",
					email: "admin@example.com",
					role: "owner",
					status: "active",
				},
				{
					id: "teammate",
					email: "teammate@example.com",
					role: "member",
					status: "invited",
					invitedAt: "2020-01-01T00:00:00Z",
				},
			],
			pagination: { total: 2 },
		});
		permissions.length = 0;
		await render();
		expect(listMembers).not.toHaveBeenCalled();
		expect(host.textContent).toContain("Member list restricted");
		refetch.mockImplementationOnce(() => permissions.push("team:read"));
		const check = Array.from(host.querySelectorAll("button")).find(
			(button) => button.textContent === "Check access",
		);
		await act(async () => check?.click());
		expect(refetch).toHaveBeenCalledOnce();
		await render();
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(listMembers).toHaveBeenCalledOnce();
			expect(host.textContent).toContain("admin@example.com");
			expect(host.textContent).toContain("teammate@example.com");
		});
		expect(document.querySelector("#invite-recipients")).toBeNull();
		expect(host.textContent).not.toContain("Invite member");
		expect(
			host.querySelector('[aria-label="Send again to teammate@example.com"]'),
		).toBeNull();
		expect(
			host.querySelector(
				'[aria-label="Withdraw invitation for teammate@example.com"]',
			),
		).toBeNull();

		permissions.push("team:manage");
		await render();
		expect(host.textContent).toContain("Invite member");
		expect(host.textContent).toMatch(/Still open.*days old/);
		expect(
			host.querySelector('[aria-label="Send again to teammate@example.com"]'),
		).not.toBeNull();
		expect(host.textContent).not.toContain("Membership check");

		permissions.push("platform:admin");
		await render();
		expect(host.textContent).toContain("Membership check");
	} finally {
		permissions.splice(0, permissions.length, "team:read", "team:manage");
		await act(async () => root.unmount());
		client.clear();
	}
});
