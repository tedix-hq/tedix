import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { tediEmailTrustedRecipientsQueryOptions } from "@/lib/query-options/tedis";
import { InboxCard } from "./mailbox-inbox";
import { TrustedRecipientsCard } from "./mailbox-trusted-recipients";
import { TediMailboxReply } from "./tedi-mailbox-reply";

const { listInbox, listTrustedRecipients, mark, revokeTrustedRecipient } =
	vi.hoisted(() => ({
		listInbox: vi.fn(),
		listTrustedRecipients: vi.fn(),
		mark: vi.fn(),
		revokeTrustedRecipient: vi.fn(),
	}));

vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) =>
				key === "tediEmail"
					? {
							listInbox,
							listTrustedRecipients,
							mark,
							revokeTrustedRecipient,
							addTrustedRecipient: actual.osApi.tediEmail.addTrustedRecipient,
							replyEmail: actual.osApi.tediEmail.replyEmail,
						}
					: Reflect.get(target, key),
		}),
	};
});

vi.mock("@/lib/use-os-preferences", async (original) => ({
	...(await original<typeof import("@/lib/use-os-preferences")>()),
	useOsOperationalContext: () => ({
		data: {
			authority: { permissions: ["integrations:manage", "settings:manage"] },
		},
	}),
}));

it("keeps inbox actions enabled on other threads while an archive is pending", async () => {
	const tediId = "00000000-0000-4000-8000-000000000001";
	const first = Promise.withResolvers<{
		ok: boolean;
		threadId: string;
		unreadCount: number;
	}>();
	const second = Promise.withResolvers<{
		ok: boolean;
		threadId: string;
		unreadCount: number;
	}>();
	mark.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
	listInbox.mockResolvedValue({
		threads: ["first", "second"].map((id) => ({
			id,
			tediId,
			organizationId: "test-org",
			subjectNorm: id,
			lastMessageAt: "2026-01-01T00:00:00Z",
			status: "open",
			unreadCount: 1,
			senderTrust: "trusted",
			latestMessage: null,
		})),
		nextCursor: null,
	});
	const client = new QueryClient();
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const actions = (id: string) =>
		Array.from(
			container.querySelectorAll<HTMLButtonElement>(
				`[data-thread-id="${id}"] button:not([aria-expanded])`,
			),
		);
	const expectDisabled = (firstBusy: boolean, secondBusy: boolean) =>
		vi.waitFor(async () => {
			await act(async () => {});
			expect(actions("first").map((button) => button.disabled)).toEqual(
				Array(3).fill(firstBusy),
			);
			expect(actions("second").map((button) => button.disabled)).toEqual(
				Array(3).fill(secondBusy),
			);
		});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<InboxCard tediId={tediId} />
				</QueryClientProvider>,
			),
		);
		await expectDisabled(false, false);
		const archive = (id: string) =>
			act(async () =>
				actions(id)
					.find((button) => button.textContent === "Archive")!
					.click(),
			);
		await archive("first");
		await expectDisabled(true, false);
		await archive("second");
		await expectDisabled(true, true);
		second.resolve({ ok: true, threadId: "second", unreadCount: 1 });
		await expectDisabled(true, false);
		first.resolve({ ok: true, threadId: "first", unreadCount: 1 });
		await expectDisabled(false, false);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		vi.unstubAllGlobals();
	}
});

it("shows a trust placeholder until the reply recipient check resolves", async () => {
	const tediId = "00000000-0000-4000-8000-000000000001";
	const result = Promise.withResolvers<{ recipients: [] }>();
	listTrustedRecipients.mockReturnValueOnce(result.promise);
	const client = new QueryClient();
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<TediMailboxReply
						tediId={tediId}
						threadId="thread"
						messages={[
							{
								direction: "inbound",
								from: { email: "recipient@example.com" },
								to: [],
							},
						]}
					/>
				</QueryClientProvider>,
			),
		);
		await act(async () => container.querySelector("button")!.click());
		const placeholder = () =>
			container.querySelector('[aria-label="Checking recipient trust"]');
		const notice = () => container.querySelector('[data-testid="reply-trust"]');
		expect(placeholder()).not.toBeNull();
		expect(notice()).toBeNull();

		result.resolve({ recipients: [] });
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(notice()?.textContent).toContain("Not a trusted recipient");
		});
		expect(placeholder()).toBeNull();
	} finally {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		vi.unstubAllGlobals();
	}
});

it("keeps a trusted recipient on Cancel and revokes it only after confirmation", async () => {
	const tediId = "00000000-0000-4000-8000-000000000001";
	const recipient = {
		id: "00000000-0000-4000-8000-000000000002",
		organizationId: "test-org",
		tediId,
		address: "recipient@example.com",
		createdBy: "test-user",
		createdAt: "2026-01-01T00:00:00Z",
		revokedAt: null,
		revokedBy: null,
	};
	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity, retry: false } },
	});
	client.setQueryData(tediEmailTrustedRecipientsQueryOptions(tediId).queryKey, {
		recipients: [recipient],
	});
	listTrustedRecipients.mockResolvedValue({ recipients: [] });
	revokeTrustedRecipient.mockResolvedValue({ recipient });
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<TrustedRecipientsCard tediId={tediId} />
				</QueryClientProvider>,
			),
		);
		const trigger = container.querySelector<HTMLButtonElement>(
			`[aria-label="Revoke ${recipient.address}"]`,
		)!;
		await act(async () => trigger.click());
		const dialog = () => document.querySelector('[role="alertdialog"]');
		expect(dialog()?.textContent).toContain(`Revoke ${recipient.address}?`);
		expect(dialog()?.textContent).toContain(
			"Emails to this address will need approval again.",
		);
		expect(revokeTrustedRecipient).not.toHaveBeenCalled();

		const choose = (label: string) =>
			act(async () =>
				Array.from(dialog()!.querySelectorAll("button"))
					.find((button) => button.textContent === label)!
					.click(),
			);
		await choose("Cancel");
		expect(dialog()).toBeNull();
		expect(container.textContent).toContain(recipient.address);
		expect(revokeTrustedRecipient).not.toHaveBeenCalled();

		await act(async () => trigger.click());
		await choose("Revoke");
		expect(revokeTrustedRecipient).toHaveBeenCalledExactlyOnceWith(
			{ tediId, recipientId: recipient.id },
			expect.anything(),
		);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		vi.unstubAllGlobals();
	}
});
