import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { tediEmailAddressesQueryOptions } from "@/lib/query-options/tedis";
import { AddressCard } from "./mailbox-address-card";
import { InboxCard } from "./mailbox-inbox";
import { SenderPolicyCard } from "./mailbox-sender-policy";
import { TrustedRecipientsCard } from "./mailbox-trusted-recipients";
import { TediMailboxReply } from "./tedi-mailbox-reply";

const email = vi.hoisted(() => ({
	createAddress: vi.fn(),
	fileAttachments: vi.fn(),
	getAttachment: vi.fn(),
	listAddresses: vi.fn(),
	listInbox: vi.fn(),
	listTrustedRecipients: vi.fn(),
	mark: vi.fn(),
	proposeFiling: vi.fn(),
	readThread: vi.fn(),
	revokeTrustedRecipient: vi.fn(),
	setFilingAutomatic: vi.fn(),
	updateAddress: vi.fn(),
}));

vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) =>
				key === "tediEmail"
					? {
							addTrustedRecipient: target.tediEmail.addTrustedRecipient,
							deleteAddress: target.tediEmail.deleteAddress,
							replyEmail: target.tediEmail.replyEmail,
							...email,
						}
					: Reflect.get(target, key),
		}),
	};
});

vi.mock("@/lib/use-os-preferences", async (original) => ({
	...(await original<typeof import("@/lib/use-os-preferences")>()),
	useOsOperationalContext: () => ({
		data: {
			authority: {
				permissions: ["integrations:manage", "settings:manage", "tedis:update"],
			},
		},
	}),
}));

const tediId = "00000000-0000-4000-8000-000000000001";
const mailbox = { tediId, organizationId: "test-org" };
const timestamp = "2026-01-01T00:00:00Z";
const recipient = {
	...mailbox,
	id: "00000000-0000-4000-8000-000000000002",
	address: "recipient@example.com",
	createdBy: "test-user",
	createdAt: timestamp,
	revokedAt: null,
	revokedBy: null,
};

function inboxThread(id: string, subject: string) {
	return {
		...mailbox,
		id,
		subjectNorm: subject,
		status: "open",
		lastMessageAt: timestamp,
		unreadCount: 0,
		senderTrust: "trusted",
		latestMessage: null,
	} as const;
}

let client: QueryClient;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	for (const mock of Object.values(email)) mock.mockReset();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	container = document.body.appendChild(document.createElement("div"));
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	client.clear();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function render(element: ReactNode) {
	return act(async () =>
		root.render(
			<QueryClientProvider client={client}>{element}</QueryClientProvider>,
		),
	);
}

function button(label: string, scope: ParentNode = container) {
	return Array.from(scope.querySelectorAll("button")).find(
		(node) => node.textContent?.trim() === label,
	);
}

function waitFor(assertion: () => void) {
	return vi.waitFor(async () => {
		await act(async () => {});
		assertion();
	});
}

it("recreates a primary mailbox address while keeping the remaining alias", async () => {
	const alias = {
		...mailbox,
		id: "alias",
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
	email.listAddresses
		.mockResolvedValueOnce({ addresses: [alias] })
		.mockResolvedValue({ addresses: [primary, alias] });
	email.createAddress.mockResolvedValue({ address: primary });

	function MailboxAddresses() {
		const { data } = useQuery(tediEmailAddressesQueryOptions(tediId));
		return (
			data && (
				<AddressCard tediId={tediId} slug="worker" addresses={data.addresses} />
			)
		);
	}

	await render(<MailboxAddresses />);
	await waitFor(() => expect(button("Enable mailbox")?.disabled).toBe(false));
	await act(async () => button("Enable mailbox")!.click());
	await waitFor(() => {
		expect(container.textContent).toContain(primary.address);
		expect(container.textContent).toContain(alias.address);
	});
	expect(email.createAddress).toHaveBeenCalledExactlyOnceWith(
		{ tediId, address: primary.address, kind: "primary" },
		expect.anything(),
	);
});

it("keeps restricted support intake when the sender policy saves", async () => {
	const address = {
		...mailbox,
		id: "support",
		address: "support@tedix.tech",
		localPart: "support",
		domain: "tedix.tech",
		kind: "primary",
		status: "active",
		routingPolicy: {
			allowedSenders: ["@example.com"],
			supportIntake: true,
			source: "support-setup",
		},
	} as const;
	email.updateAddress.mockResolvedValue({ address });

	await render(<SenderPolicyCard tediId={tediId} address={address as never} />);
	await act(async () => button("Save")!.click());
	await waitFor(() =>
		expect(email.updateAddress).toHaveBeenCalledExactlyOnceWith(
			{
				tediId,
				addressId: address.id,
				routingPolicy: {
					allowedSenders: ["@example.com"],
					untrustedSenders: "deliver",
					spamThreshold: 5,
					source: "support-setup",
					supportIntake: true,
				},
			},
			expect.anything(),
		),
	);
});

it("keeps pending archive actions scoped to their own threads", async () => {
	const first = Promise.withResolvers<{ threadId: string }>();
	const second = Promise.withResolvers<{ threadId: string }>();
	email.mark
		.mockReturnValueOnce(first.promise)
		.mockReturnValueOnce(second.promise);
	email.listInbox.mockResolvedValue({
		threads: [inboxThread("first", "First"), inboxThread("second", "Second")],
		nextCursor: null,
	});
	const archive = (id: string) =>
		button("Archive", container.querySelector(`[data-thread-id="${id}"]`)!);
	const expectArchives = (firstDisabled: boolean, secondDisabled: boolean) =>
		waitFor(() => {
			expect(archive("first")?.disabled).toBe(firstDisabled);
			expect(archive("second")?.disabled).toBe(secondDisabled);
		});

	await render(<InboxCard tediId={tediId} />);
	await waitFor(() => expect(container.textContent).toContain("First"));
	await act(async () => archive("first")!.click());
	await expectArchives(true, false);
	await act(async () => archive("second")!.click());
	await expectArchives(true, true);
	second.resolve({ threadId: "second" });
	await expectArchives(true, false);
	first.resolve({ threadId: "first" });
	await expectArchives(false, false);
});

it("appends older threads and flags an unverified sender in the thread list", async () => {
	const recent = inboxThread("recent", "Recent message");
	const older = {
		...inboxThread("older", "Older message"),
		senderTrust: "untrusted",
	};
	email.listInbox.mockImplementation(async ({ cursor }) =>
		cursor === "older"
			? { threads: [older], nextCursor: null }
			: { threads: [recent], nextCursor: "older" },
	);
	const rows = () =>
		Array.from(container.querySelectorAll('[aria-label="Inbox threads"] > li'));

	await render(<InboxCard tediId={tediId} />);
	await waitFor(() =>
		expect(rows()[0]?.textContent).toContain("Recent message"),
	);
	await act(async () => button("Show older threads")!.click());
	await waitFor(() => {
		const threads = rows();
		expect(threads).toHaveLength(2);
		expect(threads[0]?.textContent).toContain("Recent message");
		expect(threads[0]?.textContent).not.toContain("Unverified sender");
		expect(threads[1]?.textContent).toContain("Older message");
		expect(threads[1]?.textContent).toContain("Unverified sender");
		expect(button("Show older threads")).toBeUndefined();
	});
});

it("downloads a zero-byte attachment with its original filename", async () => {
	const thread = inboxThread("thread", "Empty attachment");
	email.listInbox.mockResolvedValue({ threads: [thread], nextCursor: null });
	email.readThread.mockResolvedValue({
		thread,
		messages: [
			{
				id: "message",
				direction: "inbound",
				from: { email: recipient.address },
				to: [],
				attachments: [
					{
						id: "attachment",
						filename: "empty.txt",
						r2Key: "empty.txt",
						size: 0,
					},
				],
			},
		],
	});
	email.proposeFiling.mockResolvedValue({
		filings: [],
		workspaces: [],
		senders: [],
	});
	email.getAttachment.mockResolvedValue({
		contentBase64: "",
		truncated: false,
	});
	const downloads: { url: string; filename: string }[] = [];
	vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
		this: HTMLAnchorElement,
	) {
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
	const threadToggle = () =>
		container.querySelector<HTMLButtonElement>("button[aria-expanded=false]");

	await render(<InboxCard tediId={tediId} />);
	await waitFor(() => expect(threadToggle()).not.toBeNull());
	await act(async () => threadToggle()!.click());
	await waitFor(() => expect(button("Download")?.disabled).toBe(false));
	await act(async () => button("Download")!.click());
	await waitFor(() =>
		expect(downloads).toEqual([
			{ url: "blob:empty-attachment", filename: "empty.txt" },
		]),
	);
	expect(createObjectURL.mock.calls[0]?.[0].size).toBe(0);
});

it("keeps a reply draft while the recipient trust badge loads", async () => {
	const trust = Promise.withResolvers<{ recipients: (typeof recipient)[] }>();
	email.listTrustedRecipients.mockReturnValue(trust.promise);
	await render(
		<TediMailboxReply
			tediId={tediId}
			threadId="thread"
			messages={[
				{ direction: "inbound", from: { email: recipient.address }, to: [] },
			]}
		/>,
	);
	await act(async () => button("Reply")!.click());
	const draft = () => container.querySelector("textarea")!;
	const notice = () => container.querySelector('[data-testid="reply-trust"]');
	expect(
		container.querySelector('[aria-label="Checking recipient trust"]'),
	).not.toBeNull();
	expect(notice()).toBeNull();
	expect(button("Send reply")?.disabled).toBe(true);
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!.call(draft(), "Thanks for the update.");
		draft().dispatchEvent(new Event("input", { bubbles: true }));
	});
	trust.resolve({ recipients: [recipient] });
	await waitFor(() =>
		expect(notice()?.textContent).toContain("Trusted recipient"),
	);
	expect(draft().value).toBe("Thanks for the update.");
	expect(button("Send reply")?.disabled).toBe(false);
});

it("keeps a trusted recipient on Cancel and revokes it only after confirmation", async () => {
	email.listTrustedRecipients
		.mockResolvedValueOnce({ recipients: [recipient] })
		.mockResolvedValue({ recipients: [] });
	email.revokeTrustedRecipient.mockResolvedValue({ recipient });
	const trigger = () =>
		container.querySelector<HTMLButtonElement>(
			`[aria-label="Revoke ${recipient.address}"]`,
		);
	const choose = (label: string) =>
		act(async () =>
			button(label, document.querySelector('[role="alertdialog"]')!)!.click(),
		);

	await render(<TrustedRecipientsCard tediId={tediId} />);
	await waitFor(() => expect(trigger()).not.toBeNull());
	await act(async () => trigger()!.click());
	await choose("Cancel");
	expect(email.revokeTrustedRecipient).not.toHaveBeenCalled();
	await act(async () => trigger()!.click());
	await choose("Revoke");
	expect(email.revokeTrustedRecipient).toHaveBeenCalledExactlyOnceWith(
		{ tediId, recipientId: recipient.id },
		expect.anything(),
	);
});
