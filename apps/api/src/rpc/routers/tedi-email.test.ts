import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import {
	TediEmailAddressConflictError,
	TediEmailAddressInvalidError,
} from "@tedix/db/queries/tedi-email/addresses";
import { TediEmailTargetNotFoundError } from "@tedix/db/queries/tedi-email/threads";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
import { tediEmailContractRouter } from "./tedi-email";

const queries = vi.hoisted(() => ({
	address: vi.fn(),
	tedi: vi.fn(),
	activeSlug: vi.fn(),
	ingest: vi.fn(),
	outbound: vi.fn(),
	identity: vi.fn(),
	byHeader: vi.fn(),
	recordOutcome: vi.fn(),
	member: vi.fn(),
	recentCount: vi.fn(),
	mark: vi.fn(),
	validateToken: vi.fn(),
	createAddress: vi.fn(),
	addressById: vi.fn(),
	updateAddressStatus: vi.fn(),
	deleteAddress: vi.fn(),
	listTrusted: vi.fn(),
	addTrusted: vi.fn(),
	revokeTrusted: vi.fn(),
	thread: vi.fn(),
}));

vi.mock("@tedix/auth/jwt", async (importOriginal) => ({
	...(await importOriginal<object>()),
	validateToken: queries.validateToken,
}));
vi.mock("@tedix/db/queries/tedi-email/addresses", async (importOriginal) => ({
	...(await importOriginal<object>()),
	getActiveTediEmailAddressByAddress: queries.address,
	createTediEmailAddress: queries.createAddress,
	getTediEmailAddressById: queries.addressById,
	updateTediEmailAddressStatus: queries.updateAddressStatus,
	deleteTediEmailAddress: queries.deleteAddress,
}));
vi.mock("@tedix/db/queries/tedi-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediById: queries.tedi,
}));
vi.mock("@tedix/db/queries/tedi-slug-lookups", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/tedi-slug-lookups")
	>()),
	getActiveTediSlugById: queries.activeSlug,
}));
vi.mock("@tedix/db/queries/tedi-email/delivery", async (importOriginal) => ({
	...(await importOriginal<object>()),
	ingestInboundTediEmail: queries.ingest,
	createOutboundTediEmailMessage: queries.outbound,
}));
vi.mock("@tedix/db/queries/tedi-email/messages", async (importOriginal) => ({
	...(await importOriginal<object>()),
	getInboundTediEmailMessageIdentity: queries.identity,
	findUniqueInboundTediEmailMessageIdentityByHeader: queries.byHeader,
	countRecentInboundTediEmailMessages: queries.recentCount,
}));
vi.mock("@tedix/db/queries/member-reads", async (importOriginal) => ({
	...(await importOriginal<object>()),
	getActiveMemberByEmail: queries.member,
}));
vi.mock("@tedix/db/queries/tedi-email/threads", async (importOriginal) => ({
	...(await importOriginal<object>()),
	markTediEmail: queries.mark,
	getTediEmailThread: queries.thread,
}));
vi.mock(
	"@tedix/db/queries/tedi-email/trusted-recipients",
	async (importOriginal) => ({
		...(await importOriginal<object>()),
		listTediEmailTrustedRecipients: queries.listTrusted,
		addTediEmailTrustedRecipient: queries.addTrusted,
		revokeTediEmailTrustedRecipient: queries.revokeTrusted,
	}),
);
vi.mock("@tedix/db/queries/tedi-email/events", async (importOriginal) => ({
	...(await importOriginal<object>()),
	recordTediEmailOutcome: queries.recordOutcome,
}));

const ORG = "0b90b0e2-14da-4a34-bd35-a416ab604f25";
const OTHER_ORG = "7d0a4a7e-2d7f-4e42-9d7f-2d6f6c3f1a11";
const TEDI = "d3b0f0a2-51f6-4a7e-9a36-2a8f1f0b1f11";
const tediRow = { id: TEDI, organizationId: ORG, slug: "worker" };

function context(overrides: Partial<BaseContext> = {}): BaseContext {
	return {
		db: {} as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		url: new URL("https://api.tedix.test/rpc/tediEmail"),
		...overrides,
	} as BaseContext;
}
function clientFor(overrides?: Partial<BaseContext>) {
	return createRouterClient(tediEmailContractRouter, {
		context: context(overrides),
	});
}
function userContext(permissions: string[], organizationId = ORG) {
	return context({
		authType: "user",
		organizationId,
		user: { sub: "user-1", permissions, roles: [] },
	} as Partial<BaseContext>);
}
const user = (permissions: string[], organizationId = ORG) =>
	clientFor(userContext(permissions, organizationId));
/** A real tedi JWT strategy run: withAuth resolves authType "tedi" from the token. */
function tediJwt(scopes: string[]) {
	queries.validateToken.mockResolvedValue({
		sub: "key-1",
		entityType: "tedi",
		tediId: TEDI,
		descopeUserId: "descope-user-1",
		tedixRuntimeApiScopes: scopes,
	});
	return clientFor({
		headers: new Headers({ Authorization: "Bearer tedi-token" }),
		organizationId: ORG,
	});
}
const service = (headers: Record<string, string> = {}) =>
	clientFor({
		headers: new Headers({ "X-Service-Binding": "true", ...headers }),
	});
async function rejectsWith(call: Promise<unknown>, code: string) {
	await expect(call).rejects.toMatchObject({ code });
}

beforeEach(() => {
	vi.resetAllMocks();
	queries.tedi.mockResolvedValue(tediRow);
});

it("uses the same parsed HTML fallback for the sent and stored plain text", async () => {
	queries.activeSlug.mockResolvedValue(tediRow.slug);
	queries.outbound.mockResolvedValue({
		thread: { id: "thread-1" },
		message: { id: "message-1" },
	});
	const send = vi.fn().mockResolvedValue({ messageId: "provider-message-1" });
	const sender = clientFor({
		...userContext(["integrations:manage"]),
		env: { ENVIRONMENT: "test", EMAIL: { send } } as CloudflareEnv,
	});
	const html =
		'<p title="two > one">Hello &amp; welcome</p>' +
		"<SCRIPT>hidden script text</SCRIPT >" +
		"<style>hidden style text</style >" +
		"<p>See you soon.</p>";
	const text = "Hello & welcome See you soon.";

	await sender.sendEmail({
		tediId: TEDI,
		to: [{ email: "recipient@example.com" }],
		subject: "Hello",
		html,
	});

	expect(send).toHaveBeenCalledWith(expect.objectContaining({ html, text }));
	expect(queries.outbound).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({ textBody: text }),
	);
});

describe("inbound email mailbox acknowledgement", () => {
	const input = {
		from: { email: "sender@example.com" },
		to: { email: "worker@tedix.tech" },
		subject: "Mailbox persistence",
		body: "Please review this message.",
	};
	const authPass = {
		dkim: "pass" as const,
		dmarc: "pass" as const,
		spf: "pass" as const,
		dkimDomain: "example.com",
		dmarcDomain: "example.com",
	};
	const mailbox = { tediId: TEDI, organizationId: ORG };
	const thread = { ...mailbox, threadId: "thread-1" };

	beforeEach(() => {
		queries.address.mockImplementation(async (_db, address: string) =>
			address === input.to.email ? mailbox : null,
		);
		queries.recentCount.mockResolvedValue(0);
		queries.ingest.mockResolvedValue({
			thread: { id: thread.threadId },
			message: { id: "message-1" },
		});
	});

	it("acknowledges persisted mail from a stranger as untrusted but delivered", async () => {
		await expect(service().inboundEmail(input)).resolves.toEqual({
			delivered: true,
			threadId: "thread-1",
			messageId: "message-1",
			senderTrust: "untrusted",
			ingressDecision: "deliver",
		});
		expect(queries.ingest).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				...mailbox,
				textBody: input.body,
				senderTrust: "untrusted",
			}),
		);
		expect(queries.mark).not.toHaveBeenCalled();
	});

	it("does not deliver to a tedi without an active address", async () => {
		queries.address.mockResolvedValue(null);
		queries.activeSlug.mockResolvedValue(tediRow.slug);
		await expect(
			service().inboundEmail({ ...input, slug: tediRow.slug }),
		).resolves.toEqual({ delivered: false });
		expect(queries.ingest).not.toHaveBeenCalled();
	});

	it("passes mail authentication and organization membership into the trust decision", async () => {
		queries.member.mockResolvedValue({ id: "member-1", status: "active" });
		const receiver = service();
		await expect(receiver.inboundEmail(input)).resolves.toMatchObject({
			senderTrust: "untrusted",
		});
		await expect(
			receiver.inboundEmail({ ...input, authResults: authPass }),
		).resolves.toMatchObject({ senderTrust: "trusted" });
		expect(queries.member).toHaveBeenCalledWith(
			expect.anything(),
			ORG,
			input.from.email,
		);
	});

	it("trusts a same-organization tedi address, not one from another tenant", async () => {
		const rows: Record<string, { organizationId: string }> = {
			[input.to.email]: mailbox,
			"peer@tedix.tech": { organizationId: ORG },
			"foreign@tedix.tech": { organizationId: OTHER_ORG },
		};
		queries.address.mockImplementation(
			async (_db, address: string) => rows[address] ?? null,
		);
		const authResults = {
			...authPass,
			dkimDomain: "tedix.tech",
			dmarcDomain: "tedix.tech",
		};
		const receiver = service();
		for (const [email, senderTrust] of [
			["peer@tedix.tech", "trusted"],
			["foreign@tedix.tech", "untrusted"],
		]) {
			await expect(
				receiver.inboundEmail({ ...input, from: { email }, authResults }),
			).resolves.toMatchObject({ senderTrust });
		}
	});

	it("keeps quarantined mail in the mailbox and marks the stored thread as spam", async () => {
		await expect(
			service().inboundEmail({ ...input, spamScore: 7.5 }),
		).resolves.toMatchObject({
			delivered: true,
			ingressDecision: "quarantine",
		});
		expect(queries.mark).toHaveBeenCalledWith(expect.anything(), {
			...thread,
			spam: true,
		});
	});

	it("uses the mailbox allowlist when counting mail toward the quarantine limit", async () => {
		queries.address.mockImplementation(async (_db, address: string) =>
			address === input.to.email
				? {
						...mailbox,
						routingPolicy: { allowedSenders: ["@Trusted.Example"] },
					}
				: null,
		);
		queries.recentCount.mockResolvedValue(21);
		await expect(service().inboundEmail(input)).resolves.toMatchObject({
			ingressDecision: "quarantine",
		});
		expect(queries.recentCount).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				...mailbox,
				excludeFromAddrs: ["@trusted.example"],
			}),
		);
	});

	it("propagates storage failure instead of acknowledging delivery", async () => {
		queries.ingest.mockRejectedValue(new Error("mailbox storage unavailable"));
		await expect(service().inboundEmail(input)).rejects.toThrow(
			"mailbox storage unavailable",
		);
	});
});

describe("email mark failures", () => {
	const target = {
		tediId: TEDI,
		threadId: "22222222-2222-4222-8222-222222222222",
		read: true,
	};

	const notFound = "Email message or thread not found";
	const internal = [
		"INTERNAL_SERVER_ERROR",
		500,
		"Internal Server Error",
	] as const;
	it.each([
		[new TediEmailTargetNotFoundError(), "NOT_FOUND", 404, notFound],
		// Same text as the 404, but a plain Error: classify by type, not message.
		[new Error(notFound), ...internal],
	] as [Error, string, number, string][])(
		'serializes "%s" as %s %i',
		async (failure, code, status, message) => {
			queries.mark.mockRejectedValue(failure);
			const result = await new RPCHandler(tediEmailContractRouter).handle(
				new Request("https://api.tedix.test/mark", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ json: target }),
				}),
				{ context: userContext(["tedis:update"]) },
			);
			expect(result.response?.status).toBe(status);
			expect(await result.response?.json()).toMatchObject({
				json: { code, message },
			});
		},
	);
});

describe("email outcome receipts", () => {
	const messageId = "22222222-2222-4222-8222-222222222222";
	const message = {
		id: messageId,
		threadId: "thread-1",
		tediId: TEDI,
		organizationId: ORG,
	};
	const dispatch = {
		kind: "worker_dispatch" as const,
		messageId,
		result: "skipped" as const,
		elapsedMs: 0,
	};

	beforeEach(() => {
		queries.identity.mockResolvedValue(message);
		queries.byHeader.mockResolvedValue({ status: "found", message });
		queries.recordOutcome.mockResolvedValue({
			id: "receipt-1",
			duplicate: false,
		});
	});

	it("rejects non-service callers before an outcome lookup", async () => {
		await rejectsWith(clientFor().recordOutcome(dispatch), "UNAUTHORIZED");
		expect(queries.identity).not.toHaveBeenCalled();
		expect(queries.recordOutcome).not.toHaveBeenCalled();
	});

	it("records a worker observation against an existing inbound message only", async () => {
		const recorder = service();
		await expect(recorder.recordOutcome(dispatch)).resolves.toMatchObject({
			messageId,
		});
		expect(queries.recordOutcome).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ message }),
		);
		queries.identity.mockResolvedValue(null);
		await rejectsWith(recorder.recordOutcome(dispatch), "NOT_FOUND");
		expect(queries.recordOutcome).toHaveBeenCalledTimes(1);
	});

	it("scopes runtime header resolution and fails closed on missing or ambiguous mail", async () => {
		const observation = {
			kind: "runtime_turn" as const,
			tediId: TEDI,
			messageIdHeader: "<source@example.org>",
			runId: "run-1",
			result: "completed" as const,
			elapsedMs: 123,
			replied: false,
		};
		const recorder = service();
		await recorder.recordOutcome(observation);
		expect(queries.byHeader).toHaveBeenCalledWith(expect.anything(), {
			tediId: TEDI,
			messageIdHeader: observation.messageIdHeader,
		});
		queries.byHeader.mockResolvedValue({ status: "ambiguous" });
		await rejectsWith(recorder.recordOutcome(observation), "CONFLICT");
		queries.byHeader.mockResolvedValue({ status: "missing" });
		await rejectsWith(recorder.recordOutcome(observation), "NOT_FOUND");
		expect(queries.recordOutcome).toHaveBeenCalledTimes(1);
	});
});

describe("tenant self-serve mailbox addresses", () => {
	const ADDRESS_ID = "53146845-24c0-4e89-b681-9309a98156a3";
	const orgAdmin = (organizationId = ORG) =>
		user(["tedis:update"], organizationId);
	const create = {
		tediId: TEDI,
		address: "Worker@Tedix.tech",
		kind: "primary" as const,
	};
	const row = {
		id: ADDRESS_ID,
		organizationId: ORG,
		tediId: TEDI,
		address: "worker@tedix.tech",
		localPart: "worker",
		domain: "tedix.tech",
		kind: "primary",
		status: "active",
		routingPolicy: null,
	};
	const target = { tediId: TEDI, addressId: ADDRESS_ID };

	beforeEach(() => {
		queries.createAddress.mockResolvedValue(row);
		queries.addressById.mockResolvedValue(row);
		queries.updateAddressStatus.mockResolvedValue(row);
		queries.deleteAddress.mockResolvedValue({
			id: ADDRESS_ID,
			address: row.address,
		});
	});

	it("activates an admin's own primary and plus addresses by default", async () => {
		const admin = orgAdmin();
		for (const input of [
			create,
			{
				...create,
				address: "worker+billing@tedix.tech",
				kind: "plus" as const,
			},
		]) {
			await admin.createAddress(input);
			expect(queries.createAddress).toHaveBeenLastCalledWith(
				expect.anything(),
				expect.objectContaining({
					...input,
					address: input.address.toLowerCase(),
					organizationId: ORG,
					status: "active",
				}),
			);
		}
	});

	it("rejects a local part that is not the tedi slug, a bad plus tag, or a foreign domain", async () => {
		const admin = orgAdmin();
		for (const [address, kind] of [
			["other@tedix.tech", "primary"],
			["worker+Bad_Tag@tedix.tech", "plus"],
			["other+tag@tedix.tech", "plus"],
			["worker@example.com", "primary"],
		] as const) {
			await rejectsWith(
				admin.createAddress({ ...create, address, kind }),
				"BAD_REQUEST",
			);
		}
		expect(queries.createAddress).not.toHaveBeenCalled();
	});

	it("maps a duplicate to CONFLICT, a malformed address to BAD_REQUEST, and rethrows other failures", async () => {
		const admin = orgAdmin();
		queries.createAddress.mockRejectedValueOnce(
			new TediEmailAddressConflictError(create.address),
		);
		await rejectsWith(admin.createAddress(create), "CONFLICT");
		queries.createAddress.mockRejectedValueOnce(
			new TediEmailAddressInvalidError(),
		);
		await rejectsWith(admin.createAddress(create), "BAD_REQUEST");
		const unexpected = new Error("connection lost");
		queries.createAddress.mockRejectedValueOnce(unexpected);
		await expect(admin.createAddress(create)).rejects.toBe(unexpected);
	});

	it("keeps custom-domain activation behind platform authority", async () => {
		const admin = orgAdmin();
		const custom = {
			...create,
			address: "worker@example.com",
			kind: "custom_domain" as const,
		};
		await rejectsWith(
			admin.createAddress({ ...custom, status: "active" }),
			"FORBIDDEN",
		);
		expect(queries.createAddress).not.toHaveBeenCalled();
		await admin.createAddress(custom);
		expect(queries.createAddress).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ status: "reserved" }),
		);

		queries.addressById.mockResolvedValue({
			...row,
			...custom,
			domain: "example.com",
		});
		await rejectsWith(
			admin.updateAddress({ ...target, status: "active" }),
			"FORBIDDEN",
		);
		await rejectsWith(admin.deleteAddress(target), "FORBIDDEN");
		expect(queries.updateAddressStatus).not.toHaveBeenCalled();
		expect(queries.deleteAddress).not.toHaveBeenCalled();
	});

	it("keeps a tedi JWT on reserved and out of mailbox administration", async () => {
		const tedi = tediJwt(["mcp:messaging.write"]);
		await tedi.createAddress({ ...create, status: "active" });
		expect(queries.createAddress).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ status: "reserved" }),
		);
		await rejectsWith(
			tedi.updateAddress({ ...target, status: "paused" }),
			"FORBIDDEN",
		);
		await rejectsWith(tedi.deleteAddress(target), "FORBIDDEN");
	});

	it("validates and lowercases the routing policy and refuses a move back to reserved", async () => {
		const admin = orgAdmin();
		await rejectsWith(
			admin.updateAddress({
				...target,
				routingPolicy: { allowedSenders: ["not-an-email"] },
			}),
			"BAD_REQUEST",
		);
		await rejectsWith(
			admin.updateAddress({ ...target, status: "reserved" }),
			"BAD_REQUEST",
		);
		expect(queries.updateAddressStatus).not.toHaveBeenCalled();
		await admin.updateAddress({
			...target,
			status: "paused",
			routingPolicy: { allowedSenders: [" Alice@Example.com "] },
		});
		expect(queries.updateAddressStatus).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				status: "paused",
				routingPolicy: { allowedSenders: ["alice@example.com"] },
			}),
		);
	});

	it("deletes an own shared-domain address", async () => {
		await orgAdmin().deleteAddress(target);
		expect(queries.deleteAddress).toHaveBeenCalledWith(expect.anything(), {
			id: ADDRESS_ID,
			tediId: TEDI,
			organizationId: ORG,
		});
	});

	it("denies a caller from another organization and one without tedis:update", async () => {
		const outsider = orgAdmin(OTHER_ORG);
		await rejectsWith(outsider.createAddress(create), "FORBIDDEN");
		await rejectsWith(
			outsider.updateAddress({ ...target, status: "active" }),
			"FORBIDDEN",
		);
		await rejectsWith(outsider.deleteAddress(target), "FORBIDDEN");
		await rejectsWith(user(["tedis:read"]).createAddress(create), "FORBIDDEN");
		expect(queries.createAddress).not.toHaveBeenCalled();
		expect(queries.updateAddressStatus).not.toHaveBeenCalled();
		expect(queries.deleteAddress).not.toHaveBeenCalled();
	});
});

describe("trusted email recipients", () => {
	const RECIPIENT_ID = "6f1c9d0e-8b8a-4c34-9c55-0a7f0c5b2d10";
	const THREAD = "a2a4c4b8-1f0e-4bb1-8f43-5d6f4f8f0b33";
	const PARTNER = "partner-agent@mail.example.com";
	const row = {
		tediId: TEDI,
		address: PARTNER,
		revokedAt: null,
	};
	const trustService = (organizationId = ORG) =>
		service({ "X-Tedix-Org-Id": organizationId });
	const threadFrom = (from: string) => ({
		id: THREAD,
		messages: [
			{
				id: "m-1",
				direction: "inbound",
				from: { email: from },
				subject: "Hello",
			},
		],
	});
	const sendCheck = { tediId: TEDI, actingTediId: TEDI, kind: "send" as const };
	const replyCheck = { ...sendCheck, kind: "reply" as const, threadId: THREAD };

	beforeEach(() => {
		queries.activeSlug.mockResolvedValue(tediRow.slug);
		queries.listTrusted.mockResolvedValue([row]);
	});

	it("stores one audit row per successful trusted recipient change", async () => {
		const storage = await vi.importActual<
			typeof import("@tedix/db/queries/tedi-email/trusted-recipients")
		>("@tedix/db/queries/tedi-email/trusted-recipients");
		queries.addTrusted.mockImplementation(storage.addTediEmailTrustedRecipient);
		queries.listTrusted.mockImplementation(
			storage.listTediEmailTrustedRecipients,
		);
		queries.revokeTrusted.mockImplementation(
			storage.revokeTediEmailTrustedRecipient,
		);

		const core = await migratedCoreFixture();
		await seedCoreOrganizations(core.db, ORG);
		await seedCoreTedi(core.db, ORG, TEDI);
		const admin = clientFor({
			...userContext(["settings:manage"]),
			db: core.db,
		});
		const input = { tediId: TEDI, address: PARTNER };
		const { recipient } = await admin.addTrustedRecipient(input);
		await admin.addTrustedRecipient(input);
		await expect(
			admin.listTrustedRecipients({ tediId: TEDI }),
		).resolves.toEqual({
			recipients: [recipient],
		});
		const revoke = { tediId: TEDI, recipientId: recipient.id };
		await admin.revokeTrustedRecipient(revoke);
		await rejectsWith(admin.revokeTrustedRecipient(revoke), "NOT_FOUND");

		const added = {
			organization_id: ORG,
			actor_id: "user-1",
			actor_type: "user",
			action: "tedi.email_trusted_recipient.added",
			resource_type: "tedi_email_trusted_recipient",
			resource_id: recipient.id,
			tedi_id: TEDI,
		};
		const { rows } = await core.engine.query(
			`SELECT organization_id, actor_id, actor_type, action, resource_type,
				resource_id, metadata->>'tediId' AS tedi_id
			FROM audit_events ORDER BY "timestamp", action`,
		);
		expect(rows).toEqual([
			added,
			{ ...added, action: "tedi.email_trusted_recipient.revoked" },
		]);
	});

	it("refuses members without settings:manage", async () => {
		const member = user(["tedis:read", "tedis:update"]);
		for (const call of [
			member.addTrustedRecipient({ tediId: TEDI, address: PARTNER }),
			member.listTrustedRecipients({ tediId: TEDI }),
			member.revokeTrustedRecipient({
				tediId: TEDI,
				recipientId: RECIPIENT_ID,
			}),
		]) {
			await rejectsWith(call, "FORBIDDEN");
		}
		expect(queries.listTrusted).not.toHaveBeenCalled();
		expect(queries.addTrusted).not.toHaveBeenCalled();
		expect(queries.revokeTrusted).not.toHaveBeenCalled();
	});

	it("refuses a tedi managing its own trusted recipients and an admin of another organization", async () => {
		const tedi = tediJwt([
			"mcp:messaging.read",
			"mcp:messaging.write",
			"mcp:messaging.admin",
		]);
		for (const caller of [tedi, user(["settings:manage"], OTHER_ORG)]) {
			await rejectsWith(
				caller.addTrustedRecipient({ tediId: TEDI, address: PARTNER }),
				"FORBIDDEN",
			);
		}
		expect(queries.addTrusted).not.toHaveBeenCalled();
	});

	it("rejects wildcards and domains", async () => {
		const admin = user(["settings:manage"]);
		for (const address of ["*@mail.example.com", "mail.example.com"]) {
			await rejectsWith(
				admin.addTrustedRecipient({ tediId: TEDI, address }),
				"BAD_REQUEST",
			);
		}
		expect(queries.addTrusted).not.toHaveBeenCalled();
	});

	it("resolves a send from the caller organization's stored list only", async () => {
		const send = { ...sendCheck, to: [PARTNER] };
		const resolver = trustService();
		await rejectsWith(
			trustService(OTHER_ORG).resolveTrustedRecipientSend(send),
			"FORBIDDEN",
		);
		expect(queries.listTrusted).not.toHaveBeenCalled();
		await expect(
			resolver.resolveTrustedRecipientSend(send),
		).resolves.toMatchObject({
			trusted: true,
			addresses: [PARTNER],
		});
		for (const check of [
			{ ...send, bcc: ["someone@example.com"] },
			{ ...send, actingTediId: "another-tedi" },
		]) {
			await expect(
				resolver.resolveTrustedRecipientSend(check),
			).resolves.toMatchObject({ trusted: false });
		}
		expect(queries.listTrusted).toHaveBeenCalledWith(expect.anything(), {
			organizationId: ORG,
			tediId: TEDI,
		});
	});

	it("resolves a reply's recipient from the stored thread", async () => {
		queries.thread.mockResolvedValue(threadFrom(PARTNER));
		await expect(
			trustService().resolveTrustedRecipientSend(replyCheck),
		).resolves.toMatchObject({ trusted: true, addresses: [PARTNER] });
		expect(queries.thread).toHaveBeenCalledWith(expect.anything(), {
			threadId: THREAD,
			tediId: TEDI,
			organizationId: ORG,
		});
	});

	it("re-checks the stored list at send and reply time when trustedRecipientsOnly is set", async () => {
		const sender = user(["integrations:manage"]);
		const send = () =>
			sender.sendEmail({
				tediId: TEDI,
				to: [{ email: PARTNER }],
				subject: "Hello",
				text: "Hi",
				trustedRecipientsOnly: true,
			});
		// Past the trust check, the missing EMAIL binding is the next refusal.
		await expect(send()).rejects.toThrow("EMAIL binding unavailable");
		queries.listTrusted.mockResolvedValue([]);
		await rejectsWith(send(), "FORBIDDEN");

		queries.thread.mockResolvedValue(threadFrom(PARTNER));
		await rejectsWith(
			sender.replyEmail({
				tediId: TEDI,
				threadId: THREAD,
				text: "Hi",
				trustedRecipientsOnly: true,
			}),
			"FORBIDDEN",
		);
	});
});
