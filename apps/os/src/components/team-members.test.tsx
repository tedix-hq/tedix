import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/kumo/tooltip";
import { TeamMembersPanel } from "./team-members";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const { listMembers, inviteMember } = vi.hoisted(() => ({
	listMembers: vi.fn(),
	inviteMember: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: { members: { listMembers, inviteMember, getMember: vi.fn() } },
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: {
			organization: { id: "org-1", type: "team" },
			authority: { permissions: ["team:manage"] },
		},
	}),
}));
vi.mock("@/lib/use-os-identity", () => ({
	useOsIdentity: () => ({ email: "admin@example.com" }),
}));
vi.mock("@/components/membership-reconciliation-summary", () => ({
	MembershipReconciliationSummary: () => null,
}));

it("keeps the invite dialog open and shows an alert when the member list refresh fails", async () => {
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
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(input, "new@example.com");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			const submit = input
				.closest('[role="dialog"]')!
				.querySelector<HTMLButtonElement>('[type="submit"]')!;
			expect(submit.getAttribute("form")).toBe(input.closest("form")?.id);
			input.closest("form")!.requestSubmit();
		});

		await vi.waitFor(async () => {
			await act(async () => {});
			const alert = document.querySelector('[role="dialog"] [role="alert"]');
			expect(alert?.textContent).toContain(
				"Invitations were sent but the member list could not be refreshed.",
			);
		});
		expect(inviteMember).toHaveBeenCalledTimes(1);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
