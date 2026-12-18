import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { toast } from "@/components/kumo/toast";
import {
	tediEmailAddressesQueryOptions,
	tediEmailInboxQueryOptions,
	tediEmailThreadQueryOptions,
	tediEmailTrustedRecipientsQueryOptions,
} from "@/lib/query-options/tedis";
import { AddressCard } from "./mailbox-address-card";
import { InboxCard } from "./mailbox-inbox";
import { TrustedRecipientsCard } from "./mailbox-trusted-recipients";
import { TediMailboxReply } from "./tedi-mailbox-reply";

const {
	createAddress,
	getAttachment,
	listAddresses,
	listInbox,
	listTrustedRecipients,
	mark,
	revokeTrustedRecipient,
} = vi.hoisted(() => ({
	createAddress: vi.fn(),
	getAttachment: vi.fn(),
	listAddresses: vi.fn(),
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
							createAddress,
							getAttachment,
							listAddresses,
							listInbox,
							listTrustedRecipients,
							mark,
							revokeTrustedRecipient,
							addTrustedRecipient: actual.osApi.tediEmail.addTrustedRecipient,
							deleteAddress: actual.osApi.tediEmail.deleteAddress,
							readThread: actual.osApi.tediEmail.readThread,
							replyEmail: actual.osApi.tediEmail.replyEmail,
							updateAddress: actual.osApi.tediEmail.updateAddress,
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

it("recreates a primary mailbox address while keeping the remaining alias", async () => {
	const tediId = "00000000-0000-4000-8000-000000000001";
	const alias = {
		id: "alias",
		organizationId: "test-org",
		tediId,
		address: "worker+invoices@tedix.tech",
		localPart: "worker+invoices",
		domain: "tedix.tech",
		kind: "plus",
		status: "active",
	} as const;
	const primary = {
		...alias,
		id: "new-primary",
		address: "worker@tedix.tech",
		localPart: "worker",
		kind: "primary",
	} as const;
	listAddresses
		.mockResolvedValueOnce({ addresses: [alias] })
		.mockResolvedValueOnce({ addresses: [primary, alias] });
	createAddress.mockResolvedValueOnce({ address: primary });

	function MailboxAddresses() {
		const { data } = useQuery(tediEmailAddressesQueryOptions(tediId));
		return (
			data && (
				<AddressCard tediId={tediId} slug="worker" addresses={data.addresses} />
			)
		);
	}

	const client = new QueryClient();
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const findButton = (label: string) =>
		Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === label,
		);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<MailboxAddresses />
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(findButton("Enable mailbox")?.disabled).toBe(false);
		});
		expect(container.textContent).toContain(alias.address);
		await act(async () => findButton("Enable mailbox")!.click());
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(findButton("Add plus alias")).toBeDefined();
		});
		expect(findButton("Enable mailbox")).toBeUndefined();
		expect(container.textContent).toContain(primary.address);
		expect(container.textContent).toContain(alias.address);
		expect(createAddress).toHaveBeenCalledExactlyOnceWith(
			{ tediId, address: primary.address, kind: "primary" },
			expect.anything(),
		);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		vi.unstubAllGlobals();
	}
});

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

it("loads older inbox threads without replacing the first page", async () => {
	const tediId = "00000000-0000-4000-8000-000000000001";
	const thread = (index: number) => ({
		id: `thread-${index}`,
		tediId,
		organizationId: "test-org",
		status: "open",
		subjectNorm: `Subject ${index}`,
		senderTrust: "trusted",
		unreadCount: 0,
		lastMessageAt: "2026-01-01T00:00:00Z",
		latestMessage: null,
	});
	listInbox.mockClear();
	listInbox
		.mockResolvedValueOnce({
			threads: Array.from({ length: 50 }, (_, index) => thread(index)),
			nextCursor: "older",
		})
		.mockResolvedValueOnce({ threads: [thread(50)], nextCursor: null });
	const client = new QueryClient();
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const olderButton = () =>
		Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent === "Show older threads",
		);
	const renderedThreads = () =>
		Array.from(container.querySelectorAll("[data-thread-id]"), (row) =>
			row.getAttribute("data-thread-id"),
		);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<InboxCard tediId={tediId} />
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(olderButton()).toBeDefined();
		});
		const firstPage = renderedThreads();
		expect(firstPage).toHaveLength(50);
		await act(async () => olderButton()!.click());
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(renderedThreads()).toEqual([...firstPage, "thread-50"]);
		});
		expect(listInbox).toHaveBeenNthCalledWith(
			2,
			{ tediId, status: "open", limit: 50, cursor: "older" },
			expect.anything(),
		);
		expect(olderButton()).toBeUndefined();
	} finally {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		vi.unstubAllGlobals();
	}
});

it("downloads a zero-byte attachment with its original filename", async () => {
	const tediId = "00000000-0000-4000-8000-000000000001";
	const threadId = "thread";
	const thread = {
		id: threadId,
		tediId,
		organizationId: "test-org",
		status: "open",
		subjectNorm: "Empty attachment",
		senderTrust: "trusted",
		unreadCount: 0,
		lastMessageAt: "2026-01-01T00:00:00Z",
	} as const;
	const message = {
		id: "message",
		threadId,
		tediId,
		organizationId: thread.organizationId,
		direction: "inbound" as const,
		status: "received" as const,
		subject: thread.subjectNorm,
		fromAddr: "sender@example.com",
		from: { email: "sender@example.com" },
		to: [],
		attachments: [
			{
				id: "attachment",
				messageId: "message",
				filename: "empty.txt",
				contentType: "text/plain",
				r2Key: "attachments/empty.txt",
				size: 0,
			},
		],
	};
	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity, retry: false } },
	});
	client.setQueryData(tediEmailInboxQueryOptions(tediId).queryKey, {
		pages: [
			{ threads: [{ ...thread, latestMessage: message }], nextCursor: null },
		],
		pageParams: [undefined],
	});
	client.setQueryData(tediEmailThreadQueryOptions(tediId, threadId).queryKey, {
		thread,
		messages: [message],
	});
	getAttachment.mockResolvedValueOnce({ contentBase64: "", truncated: false });
	const downloadError = vi.spyOn(toast, "error");
	const downloads: { url: string; filename: string }[] = [];
	const clickLink = vi
		.spyOn(HTMLAnchorElement.prototype, "click")
		.mockImplementation(function (this: HTMLAnchorElement) {
			downloads.push({ url: this.href, filename: this.download });
		});
	const createObjectURL = vi.fn((_blob: Blob) => "blob:empty-attachment");
	vi.stubGlobal(
		"URL",
		class extends URL {
			static createObjectURL = createObjectURL;
			static revokeObjectURL = vi.fn();
		},
	);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<InboxCard tediId={tediId} />
				</QueryClientProvider>,
			),
		);
		await act(async () =>
			container
				.querySelector<HTMLButtonElement>("[aria-expanded=false]")!
				.click(),
		);
		await act(async () =>
			container
				.querySelector<HTMLButtonElement>('[aria-label="Attachments"] button')!
				.click(),
		);
		expect(downloadError).not.toHaveBeenCalled();
		expect(downloads).toEqual([
			{ url: "blob:empty-attachment", filename: "empty.txt" },
		]);
		expect(createObjectURL.mock.calls[0]?.[0].size).toBe(0);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		clickLink.mockRestore();
		downloadError.mockRestore();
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
